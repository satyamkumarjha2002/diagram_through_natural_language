// The 7 MCP tools (plan §5.4). The rules live in ops.ts and store.ts; this file only translates MCP calls and
// shapes the replies. Conventions follow GOD's Viveka server (D:\Viveka\src\api\mcp.ts).
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { direction, label, nodeSize, outline, paths, search, usedIn, viewHash } from "../shared/model.ts";
import type { Diagram, Id, ProjectFile } from "../shared/model.ts";
import { lint } from "./layout.ts";
import { Batch, fail } from "./ops.ts";
import type { Fail } from "./ops.ts";
import type { Store } from "./store.ts";

// Clients reliably show the model the first ~512 characters; a test holds it to that.
export const INSTRUCTIONS =
  "A project holds diagrams; a block (node) opens its internal diagram via node.link. One diagram can be linked from many " +
  "blocks (reuse: search before creating) and links may form cycles. Read before writing: get_project for the outline, " +
  "get_diagram for nodes, edges and version. The user edits too; never rely on earlier conversation. Put related changes in " +
  "one edit call with the versions you read and $refs for new items. If a call fails nothing is saved; on CONFLICT re-read and re-plan.";

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const ACTOR = "agent"; // the change log's name for any MCP client
const NOT_SAVED = "NOT SAVED";
const NOT_READ = "Could not read";

type Result = { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown>; isError?: true }; // a type, not an interface: the SDK needs it indexable

// Both forms carry everything: Claude Code shows the model structuredContent (M0), other clients may show only the text.
function reply(data: Record<string, unknown>, summary: string): Result {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data)}` }], structuredContent: data };
}
function failure(f: Fail, head: string): Result {
  return { content: [{ type: "text", text: `${head} (${f.code}): ${f.message}\n\n${JSON.stringify(f)}` }], structuredContent: f, isError: true };
}

/** Every tool runs inside this: timing, one log line without diagram content, and an error reply on any exception. */
function tool<A>(name: string, write: boolean, run: (args: A) => Promise<Result>) {
  return async (args: A): Promise<Result> => {
    const started = Date.now();
    let code = "OK";
    try {
      const result = await run(args);
      if (result.isError) code = String(result.structuredContent.code);
      return result;
    } catch (error) {
      code = "UNAVAILABLE";
      console.error(`${name} failed:`, error);
      // Not "NOT SAVED": a store change reaches memory only after its file is written, but this cannot prove where it stopped.
      const check = write ? "; get_project shows whether the change was saved" : "";
      return failure(fail("UNAVAILABLE", `unexpected error in the workspace (${String(error)}). Re-read before retrying${check}.`), "Error");
    } finally {
      console.log(JSON.stringify({ tool: name, actor: ACTOR, code, ms: Date.now() - started }));
    }
  };
}

/** "Purchase Order (d1) > Budget Validation (d9)": how the root reaches a diagram, or null when it does not. */
function pather(p: ProjectFile) {
  const ways = paths(p);
  const linkOf = new Map(p.diagrams.flatMap((d) => d.nodes.map((n) => [n.id, n.link] as const)));
  const titleOf = new Map(p.diagrams.map((d) => [d.id, d.title]));
  return (d: Id) => {
    const blocks = ways.get(d);
    return blocks ? [p.root, ...blocks.map((b) => linkOf.get(b)!)].map((x) => `${titleOf.get(x)} (${x})`).join(" > ") : null;
  };
}

/** A diagram as the agent sees it: links and refs named, where it sits in the project, and geometry only on request. */
function view(p: ProjectFile, d: Diagram, withLayout: boolean) {
  const names = new Map<Id, Record<string, string>>();
  for (const x of p.diagrams) {
    names.set(x.id, { id: x.id, title: x.title });
    for (const n of x.nodes) names.set(n.id, { id: n.id, label: n.label, diagram: x.id });
  }
  const { nodes, edges, ...about } = d;
  return {
    ...about,
    path: pather(p)(d.id),
    used_in: usedIn(p, d.id),
    nodes: nodes.map(({ x, y, w, h, link, refs, ...n }) => ({
      ...n,
      ...(withLayout && { x, y, w: nodeSize({ ...n, w, h }).w, h: nodeSize({ ...n, w, h }).h }),
      ...(link && { link: { id: link, title: names.get(link)!.title, used_in: usedIn(p, link).length } }),
      ...(refs && { refs: refs.map((r) => names.get(r)!) }),
    })),
    edges,
    ...(withLayout && { lint: lint(d) }),
  };
}

const project = z.string().min(1).max(40).describe("The project id, as list_projects or create_project gives it.");
const GetDiagram = z.strictObject({
  project,
  diagram: z.string().min(1).max(50).describe("The diagram id, like d3."),
  include_layout: z.boolean().optional().describe("Also each node's x, y, w, h (a grouped node's x/y are relative to its group) and lint: layout problems a person would see."),
});
const Search = z.strictObject({ project, query: z.string().min(1).max(200).describe("Words that must all appear, in any order; case is ignored.") });
const Create = z.strictObject({
  name: label.describe("The project name; its id is made from it."),
  direction: direction.optional().describe("The root diagram's direction: LR (left to right, the default) or TB (top to bottom)."),
});
const Edit = z.strictObject({ project, ...Batch.shape });
const Undo = z.strictObject({
  project,
  seq: z.number().int().positive().describe("The change to reverse: get_project's undo.seq, or redo.seq with redo: true."),
  redo: z.boolean().optional().describe("true: redo the change an undo reversed."),
});

/** `origin` is the app's own address (http://127.0.0.1:4800): replies carry `view`, the page showing a diagram. */
export function mcpServer(store: Store, origin: string) {
  const server = new McpServer({ name: "diagram-workspace", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  const page = (id: string, p: ProjectFile, d: Id) => `${origin}/${viewHash(id, p, d)}`;

  server.registerTool(
    "list_projects",
    { description: "All projects, with their ids. A project whose file cannot be read is listed with the reason.", inputSchema: z.strictObject({}), annotations: READ },
    tool("list_projects", false, async () => {
      const projects = await store.list();
      return reply({ projects }, projects.length ? `${projects.length} project(s): ${projects.map((p) => p.id).join(", ")}` : "No projects yet: create_project makes one.");
    }),
  );

  server.registerTool(
    "create_project",
    {
      description: "Create a project with an empty root diagram, d1, titled with its name. The result has the project id and d1's version, ready for edit.",
      inputSchema: Create,
      annotations: WRITE,
    },
    tool("create_project", true, async ({ name, direction }: z.infer<typeof Create>) => {
      const r = await store.create(name, ACTOR, direction);
      return r.ok ? reply(r, `Created project "${name}" (id ${r.id}); its root diagram d1 is empty, at version 1.`) : failure(r, NOT_SAVED);
    }),
  );

  server.registerTool(
    "get_project",
    {
      description:
        "Start here. The project's diagrams as an outline from the root: a block with an internal diagram leads to it " +
        "(a diagram shown earlier is marked see, a link back to an ancestor cycle). Also the diagrams the root does not reach (detached), " +
        "the latest changes by you, the user or another agent (since the app started), what undo and redo would reverse next, " +
        "and view: the address that shows the project in the browser.",
      inputSchema: z.strictObject({ project }),
      annotations: READ,
    },
    tool("get_project", false, async ({ project: id }: { project: string }) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_READ);
      const p = r.project;
      const o = outline(p);
      const away = o.detached.length ? `; ${o.detached.length} not reached from the root` : "";
      return reply(
        { id, name: p.name, description: p.description, root: p.root, seq: p.seq, outline: o.root, detached: o.detached, changes: r.changes, undo: r.undo, redo: r.redo, view: page(id, p, p.root) },
        `Project "${p.name}" (${id}) at change ${p.seq}: ${p.diagrams.length} diagram(s)${away}.`,
      );
    }),
  );

  server.registerTool(
    "get_diagram",
    {
      description:
        "One diagram: its version (edit needs it), its nodes with their details, its edges, the path from the root, and used_in: " +
        "the blocks whose internal diagram it is (more than one: it is shared, and a change shows in each). A node's link is its own " +
        "internal diagram, with the number of blocks using that one. Positions are left out unless include_layout. " +
        "view is the address that shows the diagram in the browser.",
      inputSchema: GetDiagram,
      annotations: READ,
    },
    tool("get_diagram", false, async ({ project: id, diagram, include_layout }: z.infer<typeof GetDiagram>) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_READ);
      const d = r.project.diagrams.find((x) => x.id === diagram);
      if (!d) return failure(fail("NOT_FOUND", `there is no diagram ${diagram} in ${id} (get_project lists them)`), NOT_READ);
      const v = { ...view(r.project, d, include_layout === true), view: page(id, r.project, d.id) };
      const problems = v.lint?.length ? `; layout: ${v.lint.length} problem(s)` : "";
      return reply(v, `Diagram ${d.id} "${d.title}" at version ${d.version}: ${d.nodes.length} node(s), ${d.edges.length} edge(s), used by ${v.used_in.length} block(s)${problems}.`);
    }),
  );

  server.registerTool(
    "search",
    {
      description:
        "Find diagrams and nodes whose title, label, description, rules, inputs, outputs or meta hold every word of the query. " +
        "Search before adding a diagram: an existing one can be reused by linking it. At most 50 hits, title and label matches first.",
      inputSchema: Search,
      annotations: READ,
    },
    tool("search", false, async ({ project: id, query }: z.infer<typeof Search>) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_READ);
      const found = search(r.project, query);
      const path = pather(r.project);
      const hits = found.hits.map((h) => ({ ...h, path: path(h.diagram ?? h.id) }));
      return reply({ hits, more: found.more }, hits.length ? `${hits.length}${found.more ? "+" : ""} found.` : `Nothing matches "${query}".`);
    }),
  );

  server.registerTool(
    "edit",
    {
      description:
        "Change a project: ops apply in order and are saved all together or not at all. The server gives new items their ids; " +
        'give an add op a ref ("$po") to use the new item in later ops of the same call. expected holds the version, from ' +
        "get_diagram, of each existing diagram the ops change. To give a block an internal diagram: add_diagram, then update_node " +
        "with link. To reuse a diagram, link its id from several blocks. remove_node keeps the block's internal diagram; " +
        "remove_diagram is refused while a block links it or it is the root. Layout places the nodes. The result has the new " +
        "versions, for further edits, and view: the address showing the first changed diagram.",
      inputSchema: Edit,
      annotations: { ...WRITE, destructiveHint: true },
    },
    tool("edit", true, async ({ project: id, ...batch }: z.infer<typeof Edit>) => {
      const r = await store.edit(id, batch, ACTOR);
      if (!r.ok) return failure(r, NOT_SAVED);
      const notes = [...r.warnings, ...(r.detached.length ? [`not reached from the root: ${r.detached.join(", ")} (link it from a block, or remove it)`] : [])];
      const shown = r.diagrams.find((c) => c.status !== "removed")?.id;
      const now = shown ? await store.get(id) : undefined;
      const result = now?.ok ? { ...r, view: page(id, now.project, shown!) } : r;
      return reply(result, `Saved change ${r.seq}: ${r.summary}${notes.length ? `\nNote: ${notes.join("; ")}` : ""}`);
    }),
  );

  server.registerTool(
    "undo",
    {
      description:
        "Reverse a change by its seq, which must be the one get_project shows under undo (or under redo, with redo: true): " +
        "a change nobody has seen is never undone. The reversal is itself a new change, with new versions.",
      inputSchema: Undo,
      annotations: { ...WRITE, destructiveHint: true },
    },
    tool("undo", true, async ({ project: id, seq, redo }: z.infer<typeof Undo>) => {
      const r = await store.undo(id, seq, ACTOR, redo);
      return r.ok ? reply(r, `Saved change ${r.seq}: ${r.summary}`) : failure(r, NOT_SAVED);
    }),
  );

  return server;
}
