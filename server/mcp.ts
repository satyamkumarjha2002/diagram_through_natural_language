// The 11 MCP tools (plan §5.4, plus get_item, show, review_page and confirm_page). The data rules live in ops.ts and
// store.ts; this file only translates MCP calls and shapes the replies. Nothing here refuses an edit for what a diagram
// says: the assistant verifies its own pages, and the automatic checks (rules.ts, evidence.ts) reach it as hints. Conventions follow GOD's Viveka server (D:\Viveka\src\api\mcp.ts).
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { direction, doer, fingerprint, fullId, journeys, label, locate, nodeSize, outline, pagePart, parseFullId, paths, performs, reviewState, search, usedIn, viewHash } from "../shared/model.ts";
import type { Diagram, Evidence, Id, Node, ProjectFile } from "../shared/model.ts";
import { around, sentence } from "../shared/read.ts";
import { openSource, parseCitations, verify } from "./evidence.ts";
import { advise, GUIDE } from "./guide.ts";
import { lint } from "./layout.ts";
import { Batch, fail } from "./ops.ts";
import { blocksOf, findings, gaps, problemsOf } from "./rules.ts";
import type { Fail } from "./ops.ts";
import type { Store } from "./store.ts";

// Clients reliably show the model the first ~512 characters; a test holds it to that. So this carries what must hold
// before any tool is called (one level at a time, and verify before showing); the guide has the rest.
export const INSTRUCTIONS =
  "The user learns or designs a system with you, one level at a time, and decides from your diagrams: a wrong one " +
  "misleads them. New system: draw ONE small overview, then stop. Draw deeper only when they ask to open a block. " +
  "Verify every page yourself before you show it: read the code behind each block and arrow, review_page, fix, " +
  "confirm_page, and say what you could not verify. Pasted ID (project/e7): get_item. get_project gives the outline " +
  "and guide: follow it. On CONFLICT re-read.";

const ONE_LEVEL = "One level at a time: draw nothing deeper until the user asks to open a block.";
const READ_BACK = "verify it before you tell the user about it: review_page, read the code behind every block and arrow, fix what does not hold, then confirm_page.";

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
async function view(p: ProjectFile, d: Diagram, withLayout: boolean) {
  const names = new Map<Id, Record<string, string>>();
  for (const x of p.diagrams) {
    names.set(x.id, { id: x.id, title: x.title });
    for (const n of x.nodes) names.set(n.id, { id: n.id, label: n.label, diagram: x.id });
  }
  const { nodes, edges, review, ...about } = d;
  return {
    ...about,
    review: reviewState(d),
    ...(review && { walkthrough: review.walkthrough }),
    path: pather(p)(d.id),
    used_in: usedIn(p, d.id),
    nodes: nodes.map(({ x, y, w, h, link, refs, of, by, ...n }) => ({
      ...n,
      ...(withLayout && { x, y, w: nodeSize({ ...n, w, h }).w, h: nodeSize({ ...n, w, h }).h }),
      ...(link && { link: { id: link, title: names.get(link)!.title, used_in: usedIn(p, link).length } }),
      ...(refs && { refs: refs.map((r) => names.get(r)!) }),
      ...(of && { of: names.get(of)! }),
      ...(by && { by: names.get(by)! }),
    })),
    edges,
    ...(withLayout && { lint: lint(d) }),
    noticed: await noticed(p, d),
    advice: advise(p, d),
  };
}

/** The boundary blocks a page opened from block `n` needs: one per neighbour on n's page, by direction. */
function opensWith(p: ProjectFile, d: Diagram, n: Node) {
  const named = (id: Id) => {
    const x = d.nodes.find((m) => m.id === id)!;
    const real = x.kind === "boundary" && x.of ? x.of : x.id;
    return { of: real, label: x.label };
  };
  const ends = (ids: Id[]) => [...new Map(ids.filter((id) => d.nodes.find((m) => m.id === id)?.kind !== "note").map((id) => [named(id).of, named(id)])).values()];
  return {
    from: ends(d.edges.filter((e) => e.to === n.id).map((e) => e.from)),
    to: ends(d.edges.filter((e) => e.from === n.id).map((e) => e.to)),
  };
}

/**
 * What the automatic checks find on a page: a broken page rule, a layer that does not match the block it opens, a
 * missing description or citation, what may be wrong (findings), and every citation that does not hold at the
 * recorded revision. Hints for the assistant's own verification: nothing is refused for them.
 */
async function noticed(p: ProjectFile, d: Diagram): Promise<string[]> {
  const out = [...problemsOf(p, d), ...gaps(p, d), ...findings(d)].map((x) => x.message);
  const cited = [...d.nodes, ...d.edges].filter((x) => x.evidence).map((x) => ({ at: x.id, evidence: x.evidence! }));
  if (!p.source) {
    if (cited.length) out.push(`${d.id} cites code, but the project has no source: update_project source {root: the repository's absolute path, revision: git rev-parse HEAD}`);
  } else {
    const broken = await openSource(p.source).problem();
    out.push(...(broken ? [broken] : await verify(p.source, cited)));
  }
  return out;
}

const STEPS =
  "You are the check: the workspace refuses nothing, and the user decides from this page. For every block and arrow, open the code it cites " +
  "and read enough around it (callers, callees, config) to know the claim is true: it exists, does what its description says, in this order " +
  "and direction, at once or later, carrying what its label says. For a new design, check it against what the user said. Then ask what this " +
  "level leaves out (another caller, outcome or failure path) and whether the page answers its question. noticed lists what the automatic " +
  "checks found: hints, usually real problems; you decide. Fix with edit and review_page again. When every item holds, confirm_page with your " +
  "walkthrough in plain words and a verdict for every id in confirm_with.items (checked: you verified it; unsure: say what you could not establish).";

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
const Item = z.strictObject({
  id: z.string().min(1).max(100).describe('An ID as the Copy button in the page gives it: the project id, a slash and the item id, like "constra-ai/e45" (d…: a diagram, n…: a block, e…: an arrow).'),
});
const Edit = z.strictObject({ project, ...Batch.shape });
const Page = z.strictObject({ project, diagram: z.string().min(1).max(50).describe("The page's diagram id, like d3.") });
const Confirm = z.strictObject({
  project,
  diagram: z.string().min(1).max(50).describe("The page's diagram id, like d3."),
  version: z.number().int().nonnegative().describe("The version review_page showed: a page that changed since is not confirmed."),
  walkthrough: z
    .string()
    .min(1)
    .max(4000)
    .describe("The page in your own plain words, as you will tell the user: what starts it (or what the parts are), what happens, how it ends, and what you are unsure of. It is shown beside the page."),
  items: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(20).describe("A block or arrow of the page: every id in review_page's confirm_with.items, once."),
        verdict: z.enum(["checked", "unsure"]).describe("checked: you read it against its code (a new design: against what the user said) and it holds. unsure: you could not establish it; say what in note."),
        note: z.string().min(1).max(500).optional().describe("For unsure: what you could not establish. The user sees it beside the page."),
      }),
    )
    .max(400),
});
const Undo = z.strictObject({
  project,
  seq: z.number().int().positive().describe("The change to reverse: get_project's undo.seq, or redo.seq with redo: true."),
  redo: z.boolean().optional().describe("true: redo the change an undo reversed."),
});

/** What an open page is asked to show: the address of a diagram, and the block or arrow to select there. */
export interface Shown { project: string; hash: string; select?: Id }

/** The project and the item that an ID names, or the failure to answer with. */
async function find(store: Store, id: string) {
  const at = parseFullId(id);
  if (!at)
    return fail("INVALID", `"${id}" is not an ID. One looks like constra-ai/e45: the project id, a slash, then the item id (d…, n… or e…). The Copy button in the page gives it.`);
  const r = await store.get(at.project);
  if (!r.ok) return r;
  const found = locate(r.project, at.id);
  if (!found) return fail("NOT_FOUND", `there is no ${at.id} in project ${at.project}: it was removed, or the ID was mistyped (an id is never given to another item)`);
  return { ok: true as const, project: at.project, p: r.project, ...found };
}

/**
 * `origin` is the app's own address (http://127.0.0.1:4800): replies carry `view`, the page showing a diagram.
 * `tell` asks every open page to show something and answers how many pages are listening.
 */
export function mcpServer(store: Store, origin: string, tell: (shown: Shown) => number) {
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
      description:
        "Create a project with an empty root diagram, d1, titled with its name: its overview. The result has the project id, d1's " +
        "version, ready for edit, and guide: how to work here, one level at a time. One project per system: if a project with this " +
        "name exists, the call is refused and names it; use that one.",
      inputSchema: Create,
      annotations: WRITE,
    },
    tool("create_project", true, async ({ name, direction }: z.infer<typeof Create>) => {
      const r = await store.create(name, ACTOR, direction);
      return r.ok
        ? reply({ ...r, guide: GUIDE }, `Created project "${name}" (id ${r.id}); its root diagram d1 is empty, at version 1. Read guide, draw the overview only, then stop.`)
        : failure(r, NOT_SAVED);
    }),
  );

  server.registerTool(
    "get_project",
    {
      description:
        "Start here. The project's diagrams as an outline from the root, its overview: a block with an internal diagram leads to it " +
        "(a diagram shown earlier is marked see, a link back to an ancestor cycle). Also the diagrams the root does not reach (detached), " +
        "journeys: each flow page a part on a map opens, with that part, " +
        "the latest changes by you, the user or another agent (since the app started), what undo and redo would reverse next, " +
        "view: the address that shows the project in the browser, and guide: how to work here, one level at a time. Read guide " +
        "before you draw or change anything.",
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
        { id, name: p.name, description: p.description, root: p.root, seq: p.seq, outline: o.root, detached: o.detached, journeys: journeys(p), changes: r.changes, undo: r.undo, redo: r.redo, view: page(id, p, p.root), guide: GUIDE },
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
        "advice lists what a first-time reader would stumble on here (an unlabelled decision outcome, a page too big to take in). " +
        "view is the address that shows the diagram in the browser.",
      inputSchema: GetDiagram,
      annotations: READ,
    },
    tool("get_diagram", false, async ({ project: id, diagram, include_layout }: z.infer<typeof GetDiagram>) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_READ);
      const d = r.project.diagrams.find((x) => x.id === diagram);
      if (!d) return failure(fail("NOT_FOUND", `there is no diagram ${diagram} in ${id} (get_project lists them)`), NOT_READ);
      const v = { ...(await view(r.project, d, include_layout === true)), view: page(id, r.project, d.id) };
      const problems = `${v.lint?.length ? `; layout: ${v.lint.length} problem(s)` : ""}${v.noticed.length ? `; noticed by the automatic checks: ${v.noticed.length}` : ""}${v.advice.length ? `; advice for the reader: ${v.advice.length} point(s)` : ""}`;
      return reply(v, `Diagram ${d.id} "${d.title}" at version ${d.version} (${v.review}): ${d.nodes.length} node(s), ${d.edges.length} edge(s), used by ${v.used_in.length} block(s)${problems}.`);
    }),
  );

  server.registerTool(
    "get_item",
    {
      description:
        "The one diagram, block or arrow with this ID, as the Copy button in the page gives it (constra-ai/e45). Use it when the user " +
        "pastes an ID and asks about that item: the ID alone is enough, no project or diagram is needed. A block comes with its page, " +
        "its arrows and the diagram it opens, if any; a step with done_by, the part that performs it; a part on a map with performs, " +
        "the steps it performs on every journey; an arrow with both of its ends in full and reads_as, how the page words it; " +
        "a diagram as get_diagram gives it. An ID stays the same when the item or the project is renamed.",
      inputSchema: Item,
      annotations: READ,
    },
    tool("get_item", false, async ({ id }: z.infer<typeof Item>) => {
      const f = await find(store, id);
      if (!f.ok) return failure(f, NOT_READ);
      const { p, diagram: d, node, edge } = f;
      const shown = await view(p, d, false);
      const about = { id: fullId(f.project, (node ?? edge ?? d).id), project: { id: f.project, name: p.name }, view: page(f.project, p, d.id) };
      const on = { id: d.id, title: d.title, type: d.type, version: d.version, review: shown.review, path: shown.path };
      const block = (x: Id) => shown.nodes.find((n) => n.id === x)!;
      if (node) {
        const { incoming, outgoing } = around(d, node.id);
        const arrows = {
          incoming: incoming.map((l) => ({ id: l.edge.id, label: l.edge.label, from: { id: l.node.id, label: l.node.label } })),
          outgoing: outgoing.map((l) => ({ id: l.edge.id, label: l.edge.label, to: { id: l.node.id, label: l.node.label } })),
        };
        const inside = node.link ? `it opens ${node.link}` : "it has no diagram inside yet";
        // What a page opened from this block must show as boundary blocks (the layer contract in rules.ts).
        const opens = node.kind === "process" || node.kind === "decision" ? { opens_with: opensWith(p, d, node) } : {};
        // Structure and behaviour: who performs a step, and which steps a part performs.
        const by = doer(p, node);
        const done = by && { done_by: { id: by.part.id, label: by.part.label, page: { id: by.page.id, title: by.page.title } } };
        const steps = d.type === "map" && node.kind === "process" ? performs(p, node.id) : [];
        const does = steps.length ? { performs: steps.map((s) => ({ id: s.node, label: s.label, page: { id: s.diagram, title: s.title } })) } : {};
        const who = by ? `; performed by ${by.part.id} "${by.part.label}"` : steps.length ? `; performs ${steps.length} step(s)` : "";
        return reply({ ...about, kind: "block", diagram: on, block: block(node.id), arrows, ...opens, ...done, ...does }, `Block ${node.id} "${node.label}" (${node.kind}) on "${d.title}" (${d.id}) of ${p.name}; ${inside}${who}.`);
      }
      if (edge) {
        const [from, to] = [block(edge.from), block(edge.to)];
        const said = edge.label ? `labelled "${edge.label}"` : "no label";
        return reply({ ...about, kind: "arrow", diagram: on, arrow: edge, from, to, reads_as: sentence(d, edge) }, `Arrow ${edge.id} on "${d.title}" (${d.id}) of ${p.name}: "${from.label}" to "${to.label}", ${said}.`);
      }
      return reply({ ...about, kind: "diagram", diagram: shown }, `Diagram ${d.id} "${d.title}" of ${p.name} at version ${d.version}: ${d.nodes.length} node(s), ${d.edges.length} edge(s).`);
    }),
  );

  server.registerTool(
    "show",
    {
      description:
        "Show an item in the user's open page of the workspace: a diagram's ID opens that page; a block's or an arrow's ID opens its " +
        "page with the item selected. Use it when the user asks to open a block that already has a diagram (show that diagram), or " +
        "to point at something you are talking about. It changes no data. A page with Follow off offers the user a button instead.",
      inputSchema: Item,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool("show", false, async ({ id }: z.infer<typeof Item>) => {
      const f = await find(store, id);
      if (!f.ok) return failure(f, NOT_READ);
      const hash = viewHash(f.project, f.p, f.diagram.id);
      const pages = tell({ project: f.project, hash, select: (f.node ?? f.edge)?.id });
      const address = `${origin}/${hash}`;
      const said = pages ? `Sent to ${pages} open page(s) of the workspace: the user sees it now.` : `No page of the workspace is open, so nothing was shown. Give the user this address: ${address}`;
      return reply({ shown: fullId(f.project, (f.node ?? f.edge ?? f.diagram).id), view: address, pages }, said);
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
        "with link. Keep to one level at a time: add one diagram per call, for the block the user asked to open. " +
        "To reuse a diagram, link its id from several blocks. remove_node keeps the block's internal diagram; " +
        "remove_diagram is refused while a block links it or it is the root. Layout places the nodes. The result has the new " +
        "versions, for further edits, view: the address showing the first changed diagram, drafts: each changed page that is not " +
        "confirmed, with noticed: what the automatic checks found on it (a broken page rule, a layer that does not match the block " +
        "it opens, a citation that does not hold), and advice: what a first-time reader would stumble on. These are hints for your " +
        "own verification: what a diagram says is never refused. A page you change is a draft until you verify it and confirm_page.",
      inputSchema: Edit,
      annotations: { ...WRITE, destructiveHint: true },
    },
    tool("edit", true, async ({ project: id, ...batch }: z.infer<typeof Edit>) => {
      const r = await store.edit(id, batch, ACTOR);
      if (!r.ok) return failure(r, NOT_SAVED);
      const notes = [...r.warnings, ...(r.detached.length ? [`not reached from the root: ${r.detached.join(", ")} (link it from a block, or remove it)`] : [])];
      const shown = r.diagrams.find((c) => c.status !== "removed")?.id;
      const now = shown ? await store.get(id) : undefined;
      const advice: Record<Id, string[]> = {};
      const drafts: Record<Id, { review: string; noticed: string[] }> = {};
      if (now?.ok)
        for (const d of now.project.diagrams) {
          if (!r.diagrams.some((c) => c.id === d.id)) continue;
          const points = advise(now.project, d);
          if (points.length) advice[d.id] = points;
          const state = reviewState(d);
          if (state !== "checked") drafts[d.id] = { review: state, noticed: await noticed(now.project, d) };
        }
      const points = Object.values(advice).flat().length;
      const pending = Object.keys(drafts);
      const hints = Object.values(drafts).flatMap((x) => x.noticed).length;
      const result = now?.ok ? { ...r, view: page(id, now.project, shown!), drafts, advice } : r;
      const said =
        `${notes.length ? `\nNote: ${notes.join("; ")}` : ""}` +
        `${pending.length ? `\nDraft${pending.length > 1 ? "s" : ""}: ${pending.join(", ")}. For each, ${READ_BACK}` : ""}` +
        `${hints ? `\nThe automatic checks noticed ${hints} point(s), under drafts: hints for your verification, usually real problems.` : ""}` +
        `${points ? `\nAdvice for the reader (saved anyway): ${points} point(s), under advice.` : ""}`;
      return reply(result, `Saved change ${r.seq}: ${r.summary}${said}\n${ONE_LEVEL}`);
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

  server.registerTool(
    "review_page",
    {
      description:
        "Verify a page before the user reads it: you are the check. It shows the page as a reader gets it: each block and arrow " +
        "in plain words, next to the code it cites (read from the source at the recorded revision), the page it opens from, " +
        "noticed (what the automatic checks found: broken page rules, a layer that does not match its block, missing " +
        "descriptions or citations, citations that do not hold, what may be wrong; hints, not verdicts), and confirm_with: what " +
        "confirm_page takes. Changes nothing.",
      inputSchema: Page,
      annotations: READ,
    },
    tool("review_page", false, async ({ project: id, diagram }: z.infer<typeof Page>) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_READ);
      const p = r.project;
      const d = p.diagrams.find((x) => x.id === diagram);
      if (!d) return failure(fail("NOT_FOUND", `there is no diagram ${diagram} in ${id} (get_project lists them)`), NOT_READ);
      const src = p.source ? openSource(p.source) : undefined;
      const broken = src ? await src.problem() : undefined;
      /** The code an item cites, read for the reviewer. A citation still written as text in meta.source is shown too, unchecked. */
      const code = async (at: Id, x: { evidence?: Evidence[]; meta?: Record<string, string> }) => {
        const own = x.evidence ?? [];
        const text = !own.length && x.meta?.source ? parseCitations(x.meta.source) : [];
        if (!src || broken || !(own.length + text.length)) return {};
        const shown = await Promise.all([...own, ...text].map((e) => src.show(e)));
        return { code: shown, ...(text.length && { cited_as_text: "meta.source, not checked on save: move it into evidence" }) };
      };
      /** Who performs a step, as the reviewer checks it against the code. */
      const said = (n: Node) => {
        const by = doer(p, n)!;
        const own = pagePart(p, d.id);
        return `${by.part.label} (${by.part.id}, a part on ${by.page.title})${own?.id === by.part.id ? ", the part this page opens" : ""}`;
      };
      /** The steps a part performs, on the journeys that name it. */
      const performed = (part: Id) => {
        const steps = performs(p, part);
        return steps.length ? { performs: steps.map((s) => `${s.label} (${s.node}, on ${s.title})`) } : {};
      };
      const blocks = [];
      for (const n of blocksOf(d)) {
        const { incoming, outgoing } = around(d, n.id);
        blocks.push({
          id: n.id, kind: n.kind, label: n.label, description: n.description, rules: n.rules, inputs: n.inputs, outputs: n.outputs, unknown: n.unknown,
          ...(n.link && { opens: n.link }),
          ...(n.by && { done_by: said(n) }),
          ...(d.type === "map" && n.kind === "process" && performed(n.id)),
          comes_from: incoming.map((l) => l.node.label),
          leads_to: outgoing.map((l) => sentence(d, l.edge)),
          ...(await code(n.id, n)),
        });
      }
      const arrows = [];
      for (const e of d.edges) arrows.push({ id: e.id, label: e.label, reads_as: sentence(d, e), unknown: e.unknown, ...(await code(e.id, e)) });
      const outside = d.nodes.filter((n) => n.kind === "boundary").map((n) => ({ id: n.id, label: n.label, stands_for: n.of }));
      const above = usedIn(p, d.id).map((u) => {
        const page = p.diagrams.find((x) => x.id === u.diagram)!;
        const block = page.nodes.find((n) => n.id === u.node)!;
        const { incoming, outgoing } = around(page, block.id);
        return { block: u.node, label: u.label, page: u.diagram, arrows: [...incoming, ...outgoing].map((l) => sentence(page, l.edge)) };
      });
      const hints = await noticed(p, d);
      const state = reviewState(d);
      const data = {
        page: { id: d.id, title: d.title, description: d.description, type: d.type, version: d.version, review: state, source: p.source ?? "a new design: check each item against what the user said" },
        how: STEPS,
        opened_from: above,
        blocks,
        arrows,
        outside,
        noticed: hints,
        confirm_with: { version: d.version, items: [...blocksOf(d).map((n) => n.id), ...d.edges.map((e) => e.id)] },
        view: page(id, p, d.id),
      };
      return reply(
        data,
        `Review of ${d.id} "${d.title}" at version ${d.version} (${state}): ${blocks.length} block(s), ${arrows.length} arrow(s); noticed by the automatic checks: ${hints.length}. ${STEPS}`,
      );
    }),
  );

  server.registerTool(
    "confirm_page",
    {
      description:
        "Record that you verified a page, after review_page, once every block and arrow holds. The page is then marked checked " +
        "by Claude, and your walkthrough and unsure notes are shown to the user beside it. Refused only when the page changed " +
        "since the version you reviewed. Then tell the user in chat what the page shows and what you could not verify. " +
        "Changing the page later makes it a draft again.",
      inputSchema: Confirm,
      annotations: { ...WRITE, idempotentHint: false },
    },
    tool("confirm_page", true, async ({ project: id, diagram, version, walkthrough, items }: z.infer<typeof Confirm>) => {
      const r = await store.get(id);
      if (!r.ok) return failure(r, NOT_SAVED);
      const p = r.project;
      const d = p.diagrams.find((x) => x.id === diagram);
      if (!d) return failure(fail("NOT_FOUND", `there is no diagram ${diagram} in ${id} (get_project lists them)`), NOT_SAVED);
      if (d.version !== version)
        return failure(fail("CONFLICT", `${d.id} is at version ${d.version}, not ${version}: it changed since you reviewed it. review_page again. Nothing was saved.`), NOT_SAVED);
      // Recorded as given: the verdicts are the assistant's. What it left out or the checks still notice is said back to it.
      const need = [...blocksOf(d).map((n) => n.id), ...d.edges.map((e) => e.id)];
      const missing = need.filter((x) => !items.some((it) => it.id === x));
      const hints = await noticed(p, d);
      const unsure = items.filter((it) => it.verdict === "unsure" && need.includes(it.id)).map((it) => ({ item: it.id, note: it.note ?? "no note given" }));
      const review = { fingerprint: fingerprint(d), walkthrough, ...(p.source?.revision && { revision: p.source.revision }), ...(unsure.length && { unsure }) };
      const saved = await store.edit(id, { expected: { [d.id]: version }, ops: [{ op: "set_review", id: d.id, review }], summary: `confirmed ${d.title} (${d.id}) after reading it back` }, ACTOR, true);
      if (!saved.ok) return failure(saved, NOT_SAVED);
      const left = [
        ...(missing.length ? [`you gave no verdict for ${missing.join(", ")}`] : []),
        ...(hints.length ? [`the automatic checks still notice ${hints.length} point(s), under noticed`] : []),
      ];
      const doubts = unsure.length ? `, and what you could not verify (${unsure.map((u) => u.item).join(", ")})` : "";
      return reply(
        { ...saved, confirmed: d.id, ...(missing.length && { no_verdict: missing }), ...(hints.length && { noticed: hints }), view: page(id, p, d.id) },
        `Confirmed ${d.id} "${d.title}" (change ${saved.seq}).` +
          (left.length ? ` Note: ${left.join("; ")}. If any of it is real, the page is wrong: fix it and confirm again before you hand it over.` : "") +
          ` Now hand it over: tell the user in chat what the page shows, from your walkthrough${doubts}, and that they can open any block. Then stop.`,
      );
    }),
  );

  return server;
}
