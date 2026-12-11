// The project file contract (plan §5.2). The same strict schema and invariant check run when a file is
// loaded and before every write, so nothing invalid reaches memory or disk.
import { z } from "zod";

// The page's content-security policy forbids eval. zod probes for it while building schemas, and the browser reports
// that probe as a violation even though zod catches it; jitless skips the probe. The server keeps zod's faster path.
if (typeof document !== "undefined") z.config({ jitless: true });

export type Id = string; // "d3" | "n12" | "e7": server-assigned, unique in the project, never reused

// boundary: on a page that opens a block, one of that block's neighbours on the page above, so the reader sees where
// the inside connects to the outside. Its label always repeats the neighbour's (`of`).
export const KINDS = ["start", "end", "process", "decision", "note", "group", "boundary"] as const;
/** The kinds a person adds from the page; boundary blocks follow from the page above. */
export const PLACEABLE = KINDS.filter((k) => k !== "boundary");
/** The blocks that may name the part that performs them (by): a flow's trigger, its steps and its decisions. */
export const STEPS: ReadonlySet<(typeof KINDS)[number]> = new Set(["start", "process", "decision"]);

// Field schemas, shared with the edit ops so an op accepts exactly what a file may hold.
export const label = z.string().min(1).max(200);
export const text = z.string().max(10_000);
export const item = z.string().max(500);
export const metaKey = z.string().min(1).max(100).refine((k) => k !== "__proto__", "reserved key");
export const coord = z.number().int();
export const size = z.number().int().positive();
export const direction = z.enum(["LR", "TB"]);
// What a page's arrows mean. flow: steps in order (an arrow reads "then"). map: parts and their relationships (an
// arrow names what its source does to its target). Absent in older files: the arrows are then described neutrally.
export const reading = z.enum(["flow", "map"]);
export const kind = z.enum(KINDS);
const id = (prefixes: string, example: string) =>
  z.string().regex(new RegExp(`^[${prefixes}][1-9][0-9]*$`), `expected an id like ${example}`);
const diagramId = id("d", "d3");
const nodeId = id("n", "n12");
const line = z.number().int().positive();

/**
 * Where a claim can be checked: a file under the project's source folder, optionally a line range and a name that
 * must appear in it. The server reads the file (at the recorded revision when there is one) and refuses a citation
 * that does not hold.
 */
export const evidence = z.strictObject({
  file: z.string().min(1).max(300),
  lines: z.tuple([line, line]).optional(),
  symbol: z.string().min(1).max(200).optional(),
});
export type Evidence = z.infer<typeof evidence>;
export const evidenceList = z.array(evidence).min(1).max(10);
/** The code a design or an existing system is drawn from. Absent: a new design, drawn from the conversation. */
export const source = z.strictObject({ root: z.string().min(1).max(500), revision: z.string().min(4).max(64).optional() });
export type Source = z.infer<typeof source>;
const unsure = z.strictObject({ item: id("ne", "n12 or e7").optional(), note: item });
/** What the author confirmed after reading its own page back: kept for as long as the page says the same thing. */
const ReviewSchema = z.strictObject({
  fingerprint: z.string().min(1).max(40),
  walkthrough: z.string().min(1).max(4000),
  revision: z.string().max(64).optional(),
  unsure: z.array(unsure).max(50).optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

const NodeSchema = z.strictObject({
  id: nodeId,
  kind,
  label,
  x: coord, // top-left; relative to the group when grouped
  y: coord,
  w: size.optional(), // groups only: other sizes follow from kind and label
  h: size.optional(),
  group: nodeId.optional(),
  link: diagramId.optional(), // strong: this block's internal diagram
  refs: z.array(id("dn", "d3 or n12")).optional(), // weak: "see also"
  description: text.optional(),
  rules: z.array(item).optional(),
  inputs: z.array(item).optional(),
  outputs: z.array(item).optional(),
  meta: z.record(metaKey, item).optional(),
  evidence: evidenceList.optional(),
  unknown: item.optional(), // what the source or the conversation does not show about it
  of: nodeId.optional(), // boundary only: the block on the page above that it stands for
  by: nodeId.optional(), // a step only: the part that performs it, a process block on a map page
});

const EdgeSchema = z.strictObject({
  id: id("e", "e7"),
  from: nodeId,
  to: nodeId,
  label: label.optional(),
  evidence: evidenceList.optional(),
  unknown: item.optional(),
});

const DiagramSchema = z.strictObject({
  id: diagramId,
  title: label,
  description: text.optional(),
  type: reading.optional(),
  reference: z.literal(true).optional(), // a deliberately dense page: the size limit does not apply
  direction,
  layout: z.enum(["auto", "manual"]), // manual once anything was placed by hand
  version: z.number().int().nonnegative(), // seq of this diagram's last change
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
  review: ReviewSchema.optional(),
});

const ProjectSchema = z.strictObject({
  format: z.literal(1),
  name: label,
  description: text.optional(),
  source: source.optional(),
  root: diagramId,
  seq: z.number().int().nonnegative(), // last committed change; only goes up
  nextId: z.number().int().positive(), // one counter for d/n/e; never goes down
  diagrams: z.array(DiagramSchema).min(1),
});

export type Node = z.infer<typeof NodeSchema>;
export type Edge = z.infer<typeof EdgeSchema>;
export type Diagram = z.infer<typeof DiagramSchema>;
export type ProjectFile = z.infer<typeof ProjectSchema>;
export type Check = { ok: true; project: ProjectFile } | { ok: false; problems: string[] };

export const serialize = (p: ProjectFile) => JSON.stringify(p, null, 2) + "\n";

/** zod issues as "diagrams[0].nodes[3]: message" lines. */
export function issues(error: z.ZodError): string[] {
  const at = (path: PropertyKey[]) =>
    path.map((p, i) => (typeof p === "number" ? `[${p}]` : `${i ? "." : ""}${String(p)}`)).join("") || "(top level)";
  return error.issues.slice(0, 20).map((i) => `${at(i.path)}: ${i.message}`);
}

/** Strict shape, then the invariants. Returns zod's output, whose keys follow the schema: files round-trip byte for byte. */
export function checkProject(value: unknown): Check {
  const format = (value as { format?: unknown } | null)?.format;
  if (typeof format === "number" && format > 1)
    return { ok: false, problems: [`format ${format} was written by a newer version of this app; this version reads format 1`] };
  const r = ProjectSchema.safeParse(value);
  if (!r.success) return { ok: false, problems: issues(r.error) };
  const problems = checkInvariants(r.data);
  return problems.length ? { ok: false, problems } : { ok: true, project: r.data };
}

export function parseProject(json: string): Check {
  let value: unknown;
  try {
    value = JSON.parse(json.replace(/^﻿/, "")); // Windows tools (PowerShell 5.1's utf8) may prepend a byte-order mark
  } catch (e) {
    return { ok: false, problems: [`not valid JSON: ${(e as Error).message}`] };
  }
  return checkProject(value);
}

/** The rules a schema cannot express. Messages name ids: that is what the agent and a person editing the file both see. */
export function checkInvariants(p: ProjectFile): string[] {
  const out: string[] = [];
  const diagrams = new Map<Id, Diagram["type"]>();
  const nodes = new Map<Id, { diagram: Id; kind: Node["kind"] }>();
  const ids = new Set<Id>();
  let max = 0;
  const claim = (x: Id) => {
    if (ids.has(x)) out.push(`duplicate id ${x}`);
    ids.add(x);
    max = Math.max(max, Number(x.slice(1)));
  };
  for (const d of p.diagrams) {
    claim(d.id);
    diagrams.set(d.id, d.type);
    if (d.version > p.seq) out.push(`${d.id}: version ${d.version} is newer than the project seq ${p.seq}`);
    for (const n of d.nodes) {
      claim(n.id);
      nodes.set(n.id, { diagram: d.id, kind: n.kind });
    }
    for (const e of d.edges) claim(e.id);
  }
  if (p.nextId <= max) out.push(`nextId ${p.nextId} must be greater than every id number (the highest is ${max})`);
  if (!diagrams.has(p.root)) out.push(`root ${p.root} does not exist`);

  for (const d of p.diagrams) {
    for (const n of d.nodes) {
      const at = `${n.id} (in ${d.id})`;
      if (n.link !== undefined) {
        if (n.kind !== "process" && n.kind !== "decision")
          out.push(`${at}: only process and decision blocks can have an internal diagram (link)`);
        if (n.link === d.id) out.push(`${at}: a block cannot link to its own diagram`);
        else if (!diagrams.has(n.link)) out.push(`${at}: link ${n.link} does not exist`);
      }
      if (n.kind === "boundary") {
        if (n.of === undefined) out.push(`${at}: a boundary block needs of: the block on the page above that it stands for`);
        else if (!nodes.has(n.of) || nodes.get(n.of)!.diagram === d.id) out.push(`${at}: of ${n.of} is not a block on another page`);
        else if (nodes.get(n.of)!.kind === "boundary" || nodes.get(n.of)!.kind === "group") out.push(`${at}: of ${n.of} must be an ordinary block, not a ${nodes.get(n.of)!.kind}`);
        if (n.group !== undefined) out.push(`${at}: a boundary block stands outside every group`);
      } else if (n.of !== undefined) out.push(`${at}: only a boundary block has of`);
      if (n.by !== undefined) {
        if (!STEPS.has(n.kind)) out.push(`${at}: only start, process and decision blocks have by (the part that performs a step), not a ${n.kind}`);
        const part = nodes.get(n.by);
        if (!part) out.push(`${at}: by ${n.by} does not exist`);
        else if (part.diagram === d.id) out.push(`${at}: by ${n.by} is on the same page: by names a part on a map page`);
        else if (part.kind !== "process") out.push(`${at}: by ${n.by} is a ${part.kind} block: by names a part, a process block on a map page`);
        else if (diagrams.get(part.diagram) !== "map") out.push(`${at}: by ${n.by} is on ${part.diagram}, which is not a map: by names a part, a process block on a map page`);
      }
      if (n.group !== undefined) {
        const g = nodes.get(n.group);
        if (n.kind === "group") out.push(`${at}: groups cannot be nested`);
        else if (!g || g.diagram !== d.id || g.kind !== "group") out.push(`${at}: group ${n.group} is not a group in ${d.id}`);
      }
      for (const r of n.refs ?? []) if (!diagrams.has(r) && !nodes.has(r)) out.push(`${at}: ref ${r} does not exist`);
      const sized = n.w !== undefined || n.h !== undefined;
      if (n.kind === "group" && (n.w === undefined || n.h === undefined)) out.push(`${at}: a group needs w and h`);
      if (n.kind !== "group" && sized) out.push(`${at}: only groups have w and h (other sizes follow from kind and label)`);
    }
    for (const e of d.edges) {
      const at = `${e.id} (in ${d.id})`;
      for (const end of new Set([e.from, e.to])) {
        const n = nodes.get(end);
        if (!n || n.diagram !== d.id) out.push(`${at}: ${end} is not a node in ${d.id}`);
        else if (n.kind === "group") out.push(`${at}: an edge cannot connect to a group (${end})`);
      }
      if (e.from === e.to) out.push(`${at}: an edge cannot connect a node to itself`);
    }
  }
  return out;
}

/** Blocks whose internal diagram is `diagram`: its parents, computed rather than stored. */
export const usedIn = (p: ProjectFile, diagram: Id) =>
  p.diagrams.flatMap((d) =>
    d.nodes.filter((n) => n.link === diagram).map((n) => ({ node: n.id, label: n.label, diagram: d.id })),
  );

// Structure and behaviour, joined: a map's blocks are parts, and each step of a flow names the part that performs it
// (by). What follows is worked out from the file, never stored.

/** The part a page shows the inside of: the one block opening it, when that block is a part on a map page. */
export function pagePart(p: ProjectFile, diagram: Id): Node | undefined {
  const users = usedIn(p, diagram);
  if (diagram === p.root || users.length !== 1) return undefined;
  const above = p.diagrams.find((d) => d.id === users[0].diagram)!;
  return above.type === "map" ? above.nodes.find((n) => n.id === users[0].node) : undefined;
}

/** The steps a part performs, with the page each is on, in file order. */
export const performs = (p: ProjectFile, part: Id) =>
  p.diagrams.flatMap((d) => d.nodes.filter((n) => n.by === part).map((n) => ({ node: n.id, label: n.label, diagram: d.id, title: d.title })));

/** The journeys: flow pages that a part on a map opens, each with that part. */
export const journeys = (p: ProjectFile) =>
  p.diagrams.flatMap((d) => {
    const part = d.type === "flow" ? pagePart(p, d.id) : undefined;
    return part ? [{ diagram: d.id, title: d.title, part: part.id, label: part.label }] : [];
  });

/** Whether there is a part for a step to name: a process block on a map page. */
export const hasParts = (p: ProjectFile) => p.diagrams.some((d) => d.type === "map" && d.nodes.some((n) => n.kind === "process"));

/** Shortest block path from the root to each diagram it reaches (root → []). Unreachable diagrams are absent. */
export function paths(p: ProjectFile): Map<Id, Id[]> {
  const byId = new Map(p.diagrams.map((d) => [d.id, d]));
  const out = new Map<Id, Id[]>([[p.root, []]]);
  // A Map iterator also visits entries added while iterating, which makes this a breadth-first search.
  for (const [d, path] of out)
    for (const n of byId.get(d)?.nodes ?? [])
      if (n.link && byId.has(n.link) && !out.has(n.link)) out.set(n.link, [...path, n.id]);
  return out;
}

export interface Outline { diagram: Id; title: string; via?: Id; see?: true; cycle?: true; children?: Outline[] }

/**
 * The link structure as trees. Each diagram is expanded once: a repeat is {see}, an ancestor on the current
 * path is {cycle}. So shared diagrams and cycles end after O(links) entries, with no depth limit needed.
 */
export function outline(p: ProjectFile): { root: Outline; detached: Outline[] } {
  const byId = new Map(p.diagrams.map((d) => [d.id, d]));
  const expanded = new Set<Id>();
  const path = new Set<Id>();
  const visit = (d: Id, via?: Id): Outline => {
    const diagram = byId.get(d)!;
    const o: Outline = via ? { diagram: d, title: diagram.title, via } : { diagram: d, title: diagram.title };
    if (path.has(d)) return { ...o, cycle: true };
    if (expanded.has(d)) return { ...o, see: true };
    expanded.add(d);
    path.add(d);
    const children = diagram.nodes.filter((n) => n.link && byId.has(n.link)).map((n) => visit(n.link!, n.id));
    path.delete(d);
    return children.length ? { ...o, children } : o;
  };
  const root = visit(p.root);
  // Diagrams the root does not reach: the unlinked ones first, then any that only link among themselves.
  const linked = new Set(p.diagrams.flatMap((d) => d.nodes.map((n) => n.link)));
  const detached: Outline[] = [];
  for (const unlinkedOnly of [true, false])
    for (const d of p.diagrams) if (!expanded.has(d.id) && !(unlinkedOnly && linked.has(d.id))) detached.push(visit(d.id));
  return { root, detached };
}

// A node's size follows from its kind and label alone, so the server lays out without a browser and the UI draws
// exactly these lines in this box (M0: 19 of 19 realistic labels fit). Groups keep their own w and h.
const SIZE = {
  process: { w: 200, chars: 24, maxLines: 4, minH: 48, padY: 12 },
  decision: { w: 220, chars: 16, maxLines: 3, minH: 110, padY: 34 },
  start: { w: 140, chars: 16, maxLines: 2, minH: 40, padY: 10 },
  end: { w: 140, chars: 16, maxLines: 2, minH: 40, padY: 10 },
  note: { w: 200, chars: 26, maxLines: 6, minH: 48, padY: 10 },
  boundary: { w: 160, chars: 20, maxLines: 2, minH: 40, padY: 10 },
};
export const LINE_HEIGHT = 18;

/** Word-wrapped label lines; a label longer than maxLines ends in "…" (cut). Words longer than a line are split. */
export function wrapLabel(label: string, chars: number, maxLines: number): { lines: string[]; cut: boolean } {
  const words = label.trim().split(/\s+/).flatMap((w) => (w.length <= chars ? [w] : w.match(new RegExp(`.{1,${chars}}`, "gu"))!));
  const lines: string[] = [];
  for (const w of words) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + w.length <= chars) lines[lines.length - 1] = `${last} ${w}`;
    else lines.push(w);
  }
  if (lines.length <= maxLines) return { lines, cut: false };
  lines.length = maxLines;
  lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, chars - 1)}…`;
  return { lines, cut: true };
}

export function nodeSize(n: Pick<Node, "kind" | "label" | "w" | "h">): { w: number; h: number; lines: string[]; cut: boolean } {
  if (n.kind === "group") return { w: n.w ?? 400, h: n.h ?? 240, lines: [n.label], cut: false };
  const s = SIZE[n.kind];
  const { lines, cut } = wrapLabel(n.label, s.chars, s.maxLines);
  return { w: s.w, h: Math.max(s.minH, s.padY * 2 + lines.length * LINE_HEIGHT), lines, cut };
}

export interface Hit { id: Id; kind: "diagram" | Node["kind"]; label: string; diagram?: Id }

/**
 * Diagrams and nodes whose text holds every word of the query, ignoring case. A match in the title or label ranks
 * first, then file order. Edge labels are not searched: "yes" and "no" would only add noise.
 */
export function search(p: ProjectFile, query: string, limit = 50): { hits: Hit[]; more: boolean } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { hits: [], more: false };
  const all = (s: string) => words.every((w) => s.includes(w));
  const found: { rank: number; hit: Hit }[] = [];
  const consider = (hit: Hit, rest: (string | undefined)[]) => {
    const head = hit.label.toLowerCase();
    if (all(head)) found.push({ rank: 0, hit });
    else if (all([head, ...rest].join(" ").toLowerCase())) found.push({ rank: 1, hit });
  };
  for (const d of p.diagrams) {
    consider({ id: d.id, kind: "diagram", label: d.title }, [d.description]);
    for (const n of d.nodes) {
      if (n.kind === "boundary") continue; // it repeats a block of the page above, which is found there
      const rest = [n.description, ...(n.rules ?? []), ...(n.inputs ?? []), ...(n.outputs ?? []), ...Object.entries(n.meta ?? {}).flat()];
      consider({ id: n.id, kind: n.kind, label: n.label, diagram: d.id }, rest);
    }
  }
  found.sort((a, b) => a.rank - b.rank); // stable: file order within a rank
  return { hits: found.slice(0, limit).map((f) => f.hit), more: found.length > limit };
}

/** A diagram's address in the UI: the block path from the root (#/po/n4/n9), or #/po/~d7 when the root does not reach it. */
export function viewHash(project: string, p: ProjectFile, diagram: Id, ways = paths(p)): string {
  const blocks = ways.get(diagram);
  return `#/${project}${blocks ? blocks.map((b) => `/${b}`).join("") : `/~${diagram}`}`;
}

/**
 * The ID a person copies from the page and pastes to an assistant: the project's id, a slash, and the item's id
 * ("constra-ai/e45"). Both halves are assigned once and never change, so it survives a rename of the item or the project.
 */
export const fullId = (project: string, id: Id) => `${project}/${id}`;

export function parseFullId(text: string): { project: string; id: Id } | undefined {
  const m = /^([a-z0-9][a-z0-9-]{0,39})\/([dne][1-9][0-9]*)$/.exec(text.trim());
  return m ? { project: m[1], id: m[2] } : undefined;
}

/** Where an id lives: the diagram itself, or the block or arrow with the diagram that holds it. */
export function locate(p: ProjectFile, id: Id): { diagram: Diagram; node?: Node; edge?: Edge } | undefined {
  for (const diagram of p.diagrams) {
    if (diagram.id === id) return { diagram };
    const node = diagram.nodes.find((n) => n.id === id);
    if (node) return { diagram, node };
    const edge = diagram.edges.find((e) => e.id === id);
    if (edge) return { diagram, edge };
  }
}

/** The part that performs a step (its by), and the map page that part is on. */
export function doer(p: ProjectFile, n: Pick<Node, "by">): { part: Node; page: Diagram } | undefined {
  const at = n.by === undefined ? undefined : locate(p, n.by);
  return at?.node && { part: at.node, page: at.diagram };
}

/** Diagrams the root no longer reaches, or new ones it never reached: they need a block to link them, or removal. */
export function newlyDetached(before: ProjectFile, after: ProjectFile): Id[] {
  const was = paths(before);
  const now = paths(after);
  const old = new Set(before.diagrams.map((d) => d.id));
  return after.diagrams.filter((d) => !now.has(d.id) && (was.has(d.id) || !old.has(d.id))).map((d) => d.id);
}

/**
 * What a page says, as a short hash: everything a reader is told, and nothing about where things stand. Moving a
 * block or opening it keeps it; changing a word, an arrow or a citation changes it. A review holds the fingerprint it
 * confirmed.
 */
export function fingerprint(d: Diagram): string {
  const said = {
    title: d.title, description: d.description, type: d.type, reference: d.reference,
    nodes: d.nodes.map(({ x, y, w, h, link, ...n }) => n), // a link is a way in, not a claim: opening a block keeps its page checked
    edges: d.edges,
  };
  const json = JSON.stringify(said);
  // Two 32-bit FNV-1a passes with different seeds: no crypto needed, the page runs it too.
  const pass = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < json.length; i++) h = Math.imul(h ^ json.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, "0");
  };
  return pass(0x811c9dc5) + pass(0x01234567);
}

/** checked: the author read this page back and confirmed it as it is now. changed: confirmed once, changed since. draft: never confirmed. */
export type ReviewState = "checked" | "changed" | "draft";
export const reviewState = (d: Diagram): ReviewState => (!d.review ? "draft" : d.review.fingerprint === fingerprint(d) ? "checked" : "changed");
