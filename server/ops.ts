// An edit is a batch of ops applied in order to a copy of the project. The first op that fails cancels the
// whole batch, and the caller's project object is never modified: a failed batch changes nothing.
import { z } from "zod";
import { checkInvariants, coord, direction, evidenceList, issues, item, kind, label, metaKey, newlyDetached, reading, size, source, text, usedIn } from "../shared/model.ts";
import type { Diagram, Edge, Id, Node, ProjectFile } from "../shared/model.ts";

export type Code = "INVALID" | "NOT_FOUND" | "CONFLICT" | "IN_USE" | "CORRUPT" | "UNAVAILABLE";
export interface Fail { ok: false; code: Code; message: string; [extra: string]: unknown }
export const fail = (code: Code, message: string, extra: Record<string, unknown> = {}): Fail => ({ ...extra, ok: false, code, message });

const GROUP = { w: 400, h: 240 }; // a new group's size until layout (M3) fits it to its children

// The descriptions below reach the agent: the MCP tool publishes these schemas as its input JSON Schema.
const ref = z
  .string()
  .regex(/^\$\w{1,40}$/, "a $ref looks like $name")
  .describe('A name for the new item, like "$bv": later ops of this batch can use it wherever an id goes.');
const id = z.string().min(1).max(50).describe("An id like d3, n12 or e7, or a $ref defined by an earlier op of this batch.");
const clearable = <T extends z.ZodType>(s: T) => s.nullable().optional(); // null removes the field
const content = {
  description: clearable(text).describe("What it does and why."),
  rules: clearable(z.array(item)).describe("The rules it applies."),
  inputs: clearable(z.array(item)).describe("What it takes in."),
  outputs: clearable(z.array(item)).describe("What it produces."),
  meta: clearable(z.record(metaKey, item)).describe("Other facts, as key/value text."),
  evidence: clearable(evidenceList).describe(
    'Where the source shows this: [{file, lines: [from, to], symbol}], file relative to the project\'s source root. The server opens the file (at the recorded revision) and refuses a citation that does not hold: a file that is not there, lines past its end, a symbol not in those lines.',
  ),
  unknown: clearable(item).describe('What the source (or the conversation) does not show about it, said plainly: "Which service sends these requests is not in this repo".'),
  link: clearable(id).describe("The block's internal diagram (process and decision blocks only). Many blocks may link one diagram. null unlinks."),
  group: clearable(id).describe("The group node, in the same diagram, that contains this node. null takes it out."),
  refs: clearable(z.array(id)).describe("See-also links to other diagrams or nodes. A removed target is dropped from here."),
  by: clearable(id).describe(
    "A step on a flow (start, process or decision blocks only): the part that performs it, a process block on a map page, such as the part this page opens or another part when that one does the step (\"Find defects\" by Gemini client). null clears it. Removing the part clears it.",
  ),
  x: coord.optional().describe("Position in px. Leave positions to the layout: setting one marks the diagram as hand-placed."),
  y: coord.optional(),
  w: size.optional().describe("Width of a group in px."),
  h: size.optional().describe("Height of a group in px."),
};
const nodeKind = kind.describe(
  "start, end, process, decision, note (a comment), group (a container that other nodes join with group), or boundary (on a page that opens a block: one of that block's neighbours on the page above, named by of; its label follows that block).",
);
const of = clearable(id).describe("boundary only: the block on the page above that this boundary block stands for, one of the opened block's neighbours.");
const edgeFacts = {
  evidence: content.evidence,
  unknown: content.unknown,
};
const dense = clearable(z.literal(true)).describe("true: a deliberately dense reference page; the 8-block limit does not apply. null clears it.");
const pageType = clearable(reading).describe(
  'What the page\'s arrows mean. "flow": steps in the order they happen (an unlabelled arrow reads "then"). "map": parts and their relationships (label each arrow with what its source does to its target). Unset, the reader is only told that things are connected.',
);

const Op = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("update_project"),
    name: label.optional(),
    description: clearable(text),
    source: clearable(source).describe(
      "The code this project is drawn from: {root: the absolute path of the repository folder, revision: the commit drawn from (git rev-parse HEAD)}. With a source, every claim is checked against that code. null: a new design, drawn from the conversation.",
    ),
  }),
  z.strictObject({ op: z.literal("add_diagram"), ref: ref.optional(), title: label, description: clearable(text), type: pageType, reference: dense, direction: direction.optional() }),
  z.strictObject({ op: z.literal("update_diagram"), id, title: label.optional(), description: clearable(text), type: pageType, reference: dense, direction: direction.optional() }),
  z.strictObject({ op: z.literal("remove_diagram"), id }),
  z.strictObject({ op: z.literal("set_root"), id }),
  z.strictObject({
    op: z.literal("add_node"),
    ref: ref.optional(),
    diagram: id,
    kind: nodeKind,
    label: label.optional().describe("Required, except on a boundary block: that one takes the label of the block it stands for."),
    of,
    ...content,
  }),
  z.strictObject({ op: z.literal("update_node"), id, kind: nodeKind.optional(), label: label.optional(), of, ...content }),
  z.strictObject({ op: z.literal("remove_node"), id }),
  z.strictObject({ op: z.literal("add_edge"), ref: ref.optional(), from: id, to: id, label: clearable(label), ...edgeFacts }),
  z.strictObject({ op: z.literal("update_edge"), id, from: id.optional(), to: id.optional(), label: clearable(label), ...edgeFacts }),
  z.strictObject({ op: z.literal("remove_edge"), id }),
  z.strictObject({
    op: z.literal("arrange"),
    diagram: id,
    discard_manual: z.boolean().optional().describe("Needed when the diagram has hand-placed positions: arrange discards them."),
  }),
]);
// Not offered to anyone: only the workspace records a review, after checking it (confirm_page in mcp.ts).
const SetReview = z.strictObject({
  op: z.literal("set_review"),
  id,
  review: z.strictObject({
    fingerprint: z.string(),
    walkthrough: z.string(),
    revision: z.string().optional(),
    unsure: z.array(z.strictObject({ item: z.string().optional(), note: z.string() })).optional(),
  }),
});
const Internal = z.discriminatedUnion("op", [...Op.options, SetReview]);
type Op = z.infer<typeof Internal>;

const batchOf = <T extends z.ZodType>(op: T) =>
  z.strictObject({
    expected: z
      .record(z.string().regex(/^d[1-9][0-9]*$/, "expected is keyed by diagram id"), z.number().int().nonnegative())
      .optional()
      .describe("The version, from get_diagram, of every existing diagram the ops change. If one changed since, nothing is saved (CONFLICT)."),
    ops: z.array(op).min(1).max(200).describe("Applied in order; all are saved, or none."),
    summary: z.string().min(1).max(500).optional().describe("One line saying what changed and why, for the change log and the user."),
  });
export const Batch = batchOf(Op);
const InternalBatch = batchOf(Internal);

export interface DiagramChange { id: Id; title: string; status: "added" | "changed" | "removed"; added: Id[]; updated: Id[]; removed: Id[] }
export interface Applied {
  ok: true;
  project: ProjectFile; // seq + 1; every changed diagram is at version seq
  changed: Id[]; // diagrams added, changed or removed: what an undo restores
  refs: Record<string, Id>; // "$bv" → "d9"
  diagrams: DiagramChange[];
  detached: Id[]; // diagrams the root no longer reaches
  unplaced: Id[]; // nodes added without x or y: layout.ts places them
  warnings: string[];
  summary: string;
}

class OpError extends Error {
  code: Code;
  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

type Mark = "added" | "updated" | "removed";

/** Sets a field; null, "", [] and {} remove it, so files never hold empty values. */
function setOpt<T extends object>(o: T, key: keyof T & string, v: unknown) {
  if (v === undefined) return;
  const bag = o as Record<string, unknown>;
  if (v === null || v === "" || (typeof v === "object" && Object.keys(v).length === 0)) delete bag[key];
  else bag[key] = v;
}

/** `internal`: the workspace's own batch, which may also record a review (set_review). */
export function applyBatch(project: ProjectFile, input: unknown, internal = false): Applied | Fail {
  const parsed = (internal ? InternalBatch : Batch).safeParse(input);
  if (!parsed.success) return fail("INVALID", `${issues(parsed.error).join("; ")}. Nothing was saved.`);
  const { ops } = parsed.data;
  const expected = parsed.data.expected ?? {};

  // Every version the caller read must still be current: its plan was made from those reads.
  const stale = Object.entries(expected).flatMap(([d, version]) => {
    const current = project.diagrams.find((x) => x.id === d)?.version ?? null;
    return current === version ? [] : [{ diagram: d, expected: version, current }];
  });
  if (stale.length) {
    const what = stale.map((s) => (s.current === null ? `${s.diagram} no longer exists` : `${s.diagram} is at version ${s.current}, not ${s.expected}`));
    return fail("CONFLICT", `${what.join("; ")}: changed since you read it. Nothing was saved; re-read and re-plan.`, { stale });
  }

  const draft: ProjectFile = { ...project, diagrams: [...project.diagrams] };
  const where = new Map<Id, Id>(); // node or edge id → its diagram
  for (const d of project.diagrams) for (const x of [...d.nodes, ...d.edges]) where.set(x.id, d.id);
  const copied = new Set<Id>(); // diagrams this batch changes; each is copied before its first change
  const created = new Set<Id>();
  const refs: Record<string, Id> = {};
  const marks = new Map<Id, Record<Mark, Set<Id>>>();
  const warnings: string[] = [];
  const unplaced = new Set<Id>();
  const turned = new Set<Id>(); // diagrams whose direction this batch changes

  const resolve = (v: string): Id => {
    if (!v.startsWith("$")) return v;
    if (!Object.hasOwn(refs, v)) throw new OpError("INVALID", `${v} is not defined: an earlier add op must have ref "${v}"`);
    return refs[v];
  };
  const define = (r: string | undefined, x: Id) => {
    if (r === undefined) return;
    if (Object.hasOwn(refs, r)) throw new OpError("INVALID", `${r} is defined twice`);
    refs[r] = x;
  };
  const allocate = (prefix: "d" | "n" | "e") => `${prefix}${draft.nextId++}`;
  const mark = (d: Id, what: Mark, x: Id) => {
    let m = marks.get(d);
    if (!m) marks.set(d, (m = { added: new Set(), updated: new Set(), removed: new Set() }));
    if (what === "updated" && m.added.has(x)) return;
    if (what === "removed") {
      m.updated.delete(x);
      if (m.added.delete(x)) return; // added and removed by this batch: it never existed
    }
    m[what].add(x);
  };
  /** The batch's own copy of a diagram, safe to change. A diagram an op targets must be in expected. */
  const edit = (v: string, byOp = true): Diagram => {
    const d = resolve(v);
    const i = draft.diagrams.findIndex((x) => x.id === d);
    if (i < 0) throw new OpError("NOT_FOUND", `diagram ${d} does not exist`);
    if (byOp && !created.has(d) && !Object.hasOwn(expected, d))
      throw new OpError("INVALID", `this changes ${d}: read it first (get_diagram) and pass its version in expected`);
    if (!copied.has(d)) {
      draft.diagrams[i] = structuredClone(draft.diagrams[i]);
      copied.add(d);
    }
    return draft.diagrams[i];
  };
  const owner = (v: string, prefix: "n" | "e"): [Id, Id] => {
    const x = resolve(v);
    const d = x.startsWith(prefix) ? where.get(x) : undefined;
    if (d === undefined) throw new OpError("NOT_FOUND", `${prefix === "n" ? "node" : "edge"} ${x} does not exist`);
    return [x, d];
  };
  const node = (v: string) => {
    const [x, d] = owner(v, "n");
    const diagram = edit(d);
    return { d: diagram, n: diagram.nodes.find((n) => n.id === x)! };
  };
  const edge = (v: string) => {
    const [x, d] = owner(v, "e");
    const diagram = edit(d);
    return { d: diagram, e: diagram.edges.find((e) => e.id === x)! };
  };
  const endpoint = (v: string, d: Diagram): Id => {
    const [x, home] = owner(v, "n");
    if (home !== d.id) throw new OpError("INVALID", `${x} is in ${home}, not ${d.id}: an edge connects nodes of one diagram`);
    return x;
  };
  /** Grouped nodes keep x/y relative to their group: convert, so a node changing group stays where it is on screen. */
  const regroup = (d: Diagram, n: Node, target: Id | null) => {
    const at = (g: Id | null | undefined) => d.nodes.find((x) => x.id === g);
    const from = at(n.group);
    const to = at(target);
    n.x += (from?.x ?? 0) - (to?.x ?? 0);
    n.y += (from?.y ?? 0) - (to?.y ?? 0);
    setOpt(n, "group", target);
  };
  const fill = (d: Diagram, n: Node, op: Extract<Op, { op: "add_node" | "update_node" }>) => {
    for (const key of ["description", "rules", "inputs", "outputs", "meta", "evidence", "unknown"] as const) setOpt(n, key, op[key]);
    if (op.of !== undefined) setOpt(n, "of", op.of && resolve(op.of));
    if (op.link !== undefined) setOpt(n, "link", op.link && resolve(op.link));
    if (op.refs !== undefined) setOpt(n, "refs", op.refs && [...new Set(op.refs.map(resolve))]);
    if (op.by !== undefined) setOpt(n, "by", op.by && resolve(op.by));
    for (const key of ["x", "y", "w", "h"] as const) {
      const v = op[key];
      if (v === undefined) continue;
      n[key] = v;
      d.layout = "manual"; // placed on purpose: layout must not move it again
    }
  };
  /**
   * References never block a removal: a see-also (refs) or a step's performer (by) to a removed item is dropped, and
   * the caller is told. A step that loses its performer changes what its page says, so that page is a draft again.
   */
  const stripRefs = (gone: Set<Id>) => {
    for (const before of draft.diagrams) {
      if (!before.nodes.some((n) => n.refs?.some((r) => gone.has(r)) || (n.by !== undefined && gone.has(n.by)))) continue;
      const d = edit(before.id, false); // a side effect of the caller's op: no version needed
      for (const n of d.nodes) {
        const lost = n.refs?.filter((r) => gone.has(r)) ?? [];
        if (lost.length) {
          setOpt(n, "refs", n.refs!.filter((r) => !gone.has(r)));
          mark(d.id, "updated", n.id);
          warnings.push(`${n.id} in ${d.id} no longer refers to ${lost.join(", ")}`);
        }
        if (n.by !== undefined && gone.has(n.by)) {
          warnings.push(`${n.id} "${n.label}" in ${d.id} was performed by ${n.by}, which is gone: it no longer says which part performs it`);
          delete n.by;
          mark(d.id, "updated", n.id);
        }
      }
    }
  };

  /** A boundary block stands for a block of the page above: when that block goes, so does the boundary block, with its arrows. */
  const dropBoundaries = (gone: Set<Id>) => {
    const lost = new Set<Id>();
    for (const before of draft.diagrams) {
      if (!before.nodes.some((n) => n.kind === "boundary" && gone.has(n.of!))) continue;
      const d = edit(before.id, false); // a side effect of the caller's op: no version needed
      for (const n of d.nodes.filter((x) => x.kind === "boundary" && gone.has(x.of!))) {
        for (const e of d.edges.filter((e) => e.from === n.id || e.to === n.id)) {
          where.delete(e.id);
          mark(d.id, "removed", e.id);
        }
        d.edges = d.edges.filter((e) => e.from !== n.id && e.to !== n.id);
        d.nodes = d.nodes.filter((x) => x !== n);
        where.delete(n.id);
        mark(d.id, "removed", n.id);
        lost.add(n.id);
        warnings.push(`${n.id} in ${d.id} stood for ${n.of}, which is gone, so it was removed with its arrows`);
      }
    }
    if (lost.size) stripRefs(lost);
  };
  /** A boundary block's label is the label of the block it stands for, also after a rename. */
  const syncBoundaries = () => {
    const labels = new Map(draft.diagrams.flatMap((d) => d.nodes.map((n) => [n.id, n.label] as const)));
    for (const before of draft.diagrams) {
      if (!before.nodes.some((n) => n.kind === "boundary" && labels.has(n.of!) && labels.get(n.of!) !== n.label)) continue;
      const d = edit(before.id, false);
      for (const n of d.nodes)
        if (n.kind === "boundary" && labels.has(n.of!) && labels.get(n.of!) !== n.label) {
          n.label = labels.get(n.of!)!;
          mark(d.id, "updated", n.id);
        }
    }
  };

  const apply = (op: Op): void => {
    switch (op.op) {
      case "update_project": {
        if (op.name !== undefined) draft.name = op.name;
        setOpt(draft, "description", op.description);
        setOpt(draft, "source", op.source);
        break;
      }
      case "add_diagram": {
        const d: Diagram = { id: allocate("d"), title: op.title, direction: op.direction ?? "LR", layout: "auto", version: 0, nodes: [], edges: [] };
        setOpt(d, "description", op.description);
        setOpt(d, "type", op.type);
        setOpt(d, "reference", op.reference);
        draft.diagrams.push(d);
        created.add(d.id);
        copied.add(d.id);
        define(op.ref, d.id);
        break;
      }
      case "update_diagram": {
        const d = edit(op.id);
        if (op.title !== undefined) d.title = op.title;
        if (op.direction !== undefined && op.direction !== d.direction) turned.add(d.id);
        if (op.direction !== undefined) d.direction = op.direction;
        setOpt(d, "description", op.description);
        setOpt(d, "type", op.type);
        setOpt(d, "reference", op.reference);
        break;
      }
      case "set_review": {
        setOpt(edit(op.id), "review", op.review);
        break;
      }
      case "remove_diagram": {
        const d = edit(op.id);
        if (draft.root === d.id) throw new OpError("IN_USE", `${d.id} is the root diagram: set_root to another diagram first`);
        const users = usedIn(draft, d.id);
        if (users.length) {
          const list = users.map((u) => `${u.node} "${u.label}" in ${u.diagram}`).join(", ");
          throw new OpError("IN_USE", `${d.id} "${d.title}" is the internal diagram of ${list}: unlink them first, earlier in this batch (update_node with link: null)`);
        }
        draft.diagrams = draft.diagrams.filter((x) => x !== d);
        for (const x of [...d.nodes, ...d.edges]) where.delete(x.id);
        stripRefs(new Set([d.id, ...d.nodes.map((n) => n.id)]));
        dropBoundaries(new Set(d.nodes.map((n) => n.id)));
        break;
      }
      case "set_root": {
        const d = resolve(op.id);
        if (!draft.diagrams.some((x) => x.id === d)) throw new OpError("NOT_FOUND", `diagram ${d} does not exist`);
        draft.root = d;
        break;
      }
      case "add_node": {
        const d = edit(op.diagram);
        // A boundary block's label follows the block it stands for: syncBoundaries sets it once all ops have run.
        if (op.label === undefined && op.kind !== "boundary") throw new OpError("INVALID", "label is required");
        const n: Node = { id: allocate("n"), kind: op.kind, label: op.label ?? "…", x: 0, y: 0 }; // until layout places it
        if (op.x === undefined && op.y === undefined) unplaced.add(n.id);
        if (op.kind === "group") Object.assign(n, GROUP);
        setOpt(n, "group", op.group && resolve(op.group));
        fill(d, n, op);
        d.nodes.push(n);
        where.set(n.id, d.id);
        mark(d.id, "added", n.id);
        define(op.ref, n.id);
        break;
      }
      case "update_node": {
        const { d, n } = node(op.id);
        if (op.kind !== undefined && op.kind !== n.kind) {
          if (op.kind === "group" || n.kind === "group")
            throw new OpError("INVALID", `${n.id} cannot change kind to or from group: remove it and add a new node`);
          if (op.kind === "boundary" || n.kind === "boundary")
            throw new OpError("INVALID", `${n.id} cannot change kind to or from boundary: remove it and add a new node`);
          n.kind = op.kind;
        }
        if (op.label !== undefined) n.label = op.label;
        if (op.group !== undefined) regroup(d, n, op.group && resolve(op.group));
        fill(d, n, op);
        mark(d.id, "updated", n.id);
        break;
      }
      case "remove_node": {
        const { d, n } = node(op.id);
        for (const e of d.edges) {
          if (e.from !== n.id && e.to !== n.id) continue;
          where.delete(e.id);
          mark(d.id, "removed", e.id);
        }
        d.edges = d.edges.filter((e) => e.from !== n.id && e.to !== n.id);
        // Removing a group keeps its children where they are on screen.
        for (const c of d.nodes) {
          if (c.group !== n.id) continue;
          c.x += n.x;
          c.y += n.y;
          delete c.group;
          mark(d.id, "updated", c.id);
        }
        d.nodes = d.nodes.filter((x) => x !== n);
        where.delete(n.id);
        mark(d.id, "removed", n.id);
        stripRefs(new Set([n.id])); // its internal diagram (link) is kept; `detached` reports it if now unreachable
        dropBoundaries(new Set([n.id]));
        break;
      }
      case "add_edge": {
        const [from, home] = owner(op.from, "n");
        const d = edit(home);
        const e: Edge = { id: allocate("e"), from, to: endpoint(op.to, d) };
        setOpt(e, "label", op.label);
        setOpt(e, "evidence", op.evidence);
        setOpt(e, "unknown", op.unknown);
        d.edges.push(e);
        where.set(e.id, d.id);
        mark(d.id, "added", e.id);
        define(op.ref, e.id);
        break;
      }
      case "update_edge": {
        const { d, e } = edge(op.id);
        if (op.from !== undefined) e.from = endpoint(op.from, d);
        if (op.to !== undefined) e.to = endpoint(op.to, d);
        setOpt(e, "label", op.label);
        setOpt(e, "evidence", op.evidence);
        setOpt(e, "unknown", op.unknown);
        mark(d.id, "updated", e.id);
        break;
      }
      case "remove_edge": {
        const { d, e } = edge(op.id);
        d.edges = d.edges.filter((x) => x !== e);
        where.delete(e.id);
        mark(d.id, "removed", e.id);
        break;
      }
      case "arrange": {
        const d = edit(op.diagram);
        if (d.layout === "manual" && !op.discard_manual)
          throw new OpError("INVALID", `${d.id} has hand-placed positions and arrange discards them: pass discard_manual: true to confirm`);
        d.layout = "auto";
        break;
      }
    }
  };

  // Invariants hold after every op. A new boundary block is still labelled "…" between its op and the sync below:
  // the label is not an invariant, so nothing in between depends on it.
  for (const [i, op] of ops.entries()) {
    try {
      apply(op);
      // ponytail: whole-project check after every op, O(ops × size); check only the touched elements if big batches get slow.
      const problems = checkInvariants(draft);
      if (problems.length) throw new OpError("INVALID", problems.join("; "));
    } catch (e) {
      if (!(e instanceof OpError)) throw e;
      return fail(e.code, `ops[${i}] (${op.op}): ${e.message}. Nothing was saved.`);
    }
  }
  syncBoundaries();

  // Checked after all ops: an arrange later in the same batch does lay the turned diagram out.
  for (const d of draft.diagrams)
    if (turned.has(d.id) && d.layout === "manual")
      warnings.push(
        `${d.id} has hand-placed positions, so turning it moved nothing; arrange ${d.id} with discard_manual to lay it out ${d.direction === "TB" ? "top to bottom" : "left to right"} (that discards the hand-placed positions)`,
      );

  draft.seq = project.seq + 1;
  for (const d of draft.diagrams) if (copied.has(d.id)) d.version = draft.seq;
  const diagrams = [...copied].flatMap((d): DiagramChange[] => {
    const now = draft.diagrams.find((x) => x.id === d);
    if (!now && created.has(d)) return []; // added and removed by this batch
    const m = marks.get(d);
    const list = (w: Mark) => [...(m?.[w] ?? [])];
    const title = (now ?? project.diagrams.find((x) => x.id === d)!).title;
    const status = !now ? "removed" : created.has(d) ? "added" : "changed";
    return [{ id: d, title, status, added: list("added"), updated: list("updated"), removed: list("removed") }];
  });
  const notes: string[] = [];
  if (draft.root !== project.root) notes.push(`root is now ${draft.root}`);
  if (draft.name !== project.name || draft.description !== project.description) notes.push("project details changed");
  return {
    ok: true,
    project: draft,
    changed: [...copied],
    refs,
    diagrams,
    detached: newlyDetached(project, draft),
    unplaced: [...unplaced].filter((x) => where.has(x)), // not those the batch removed again
    warnings,
    summary: parsed.data.summary ?? describe(diagrams, notes),
  };
}

/** "Purchase Order (d1): +2 nodes +1 edge; Budget Validation (d9): new +3 nodes", for the change log and the UI. */
function describe(changes: DiagramChange[], notes: string[]): string {
  const sign = { added: "+", updated: "~", removed: "-" } as const;
  const counts = (c: DiagramChange) =>
    (["added", "updated", "removed"] as const).flatMap((w) =>
      (["node", "edge"] as const).flatMap((k) => {
        const n = c[w].filter((x) => x[0] === k[0]).length;
        return n ? [`${sign[w]}${n} ${k}${n > 1 ? "s" : ""}`] : [];
      }),
    );
  const parts = changes.map((c) => {
    const what = c.status === "removed" ? ["removed"] : [...(c.status === "added" ? ["new"] : []), ...counts(c)];
    return `${c.title} (${c.id}): ${what.join(" ") || "updated"}`;
  });
  return [...parts, ...notes].join("; ") || "no changes";
}
