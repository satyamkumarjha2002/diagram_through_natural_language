// What the workspace can notice about a page by itself. None of it refuses anything: it reaches the assistant as hints
// (noticed, in mcp.ts) for its own verification, because the assistant, not the workspace, answers for a page.
//  - problems: a page that breaks one usually misleads its reader (a journey on a map, a decision with an unlabelled
//    outcome, a layer that does not match the block it opens).
//  - gaps: what a page still lacks (a description, a citation).
//  - findings: what may be wrong and only a reader can tell (a description that names a block no arrow reaches).
// Every item has a stable key.
import { hasParts, pagePart, usedIn } from "../shared/model.ts";
import type { Diagram, Id, Node, ProjectFile } from "../shared/model.ts";

export interface Problem { key: string; page: Id; message: string }

const MOST = 8;
const FEWEST = 2;
const name = (n: Node) => `${n.id} "${n.label}"`;
/** The blocks a reader counts: not groups, notes, or the boundary blocks that stand for the page above. */
export const blocksOf = (d: Diagram) => d.nodes.filter((n) => n.kind !== "group" && n.kind !== "note" && n.kind !== "boundary");

/** One page's own rules: what its type promises the reader. */
export function pageProblems(d: Diagram): Problem[] {
  const out: Problem[] = [];
  const add = (key: string, message: string) => out.push({ key, page: d.id, message });
  if (!d.type) {
    add(`type:${d.id}`, `${d.id} does not say what its arrows mean: update_diagram type "flow" (steps in the order they happen) or "map" (parts and what each does to the others)`);
    return out;
  }
  const blocks = blocksOf(d);
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const leaving = (n: Node) => d.edges.filter((e) => e.from === n.id);
  const entering = (n: Node) => d.edges.filter((e) => e.to === n.id);
  if (!d.reference && blocks.length < FEWEST)
    add(`size:${d.id}`, `${d.id} has ${blocks.length} block${blocks.length === 1 ? "" : "s"}: a page explains something only with at least ${FEWEST}. Draw its steps or parts`);
  if (!d.reference && blocks.length > MOST)
    add(`size:${d.id}`, `${d.id} has ${blocks.length} blocks: a page shows one level, ${FEWEST} to ${MOST} blocks. Fold the rest into the key ones (the user opens a block to see inside it), or set reference: true for a deliberately dense reference page`);

  if (d.type === "map") {
    for (const n of blocks)
      if (n.kind === "start" || n.kind === "end" || n.kind === "decision")
        add(`map-kind:${n.id}`, `${name(n)} is a ${n.kind} block on a map: a map shows parts and what they do to each other, not a journey. Make it a process block (a caller outside the system is a part too: "Caller (outside this repo)"), or draw the journey on a flow page`);
    for (const n of blocks)
      if (n.by !== undefined)
        add(`map-by:${n.id}`, `${name(n)} names a part that performs it (by), but on a map a block is a part, not a step: remove by, or draw the step on a flow page`);
    for (const e of d.edges)
      if (!e.label) add(`map-label:${e.id}`, `${e.id} (${byId.get(e.from)?.label} → ${byId.get(e.to)?.label}) has no label: on a map an arrow says what its source does to its target ("writes results to")`);
  }

  if (d.type === "flow") {
    const triggers = d.nodes.filter((n) => n.kind === "start" || (n.kind === "boundary" && leaving(n).length));
    if (blocks.length && !triggers.length)
      add(`trigger:${d.id}`, `${d.id} has no trigger: begin with a start block naming who or what starts it (or, on a page that opens a block, the boundary block it comes from)`);
    for (const n of blocks) {
      const exits = leaving(n);
      if (n.kind === "decision") {
        if (!n.label.trim().endsWith("?")) add(`question:${n.id}`, `${name(n)} is a decision: word it as a question ("Token valid?")`);
        if (exits.length < 2) add(`outcomes:${n.id}`, `${name(n)} shows ${exits.length ? "one outcome" : "no outcome"}: show every alternative on this page, even when the detailed checks live in a child`);
        for (const e of exits) if (!e.label) add(`outcome-label:${e.id}`, `${e.id}, an outcome of ${name(n)}, has no label: say which answer leads there ("yes", "token expired")`);
      } else if (n.kind === "process" && !exits.length && n.link === undefined)
        add(`dead-end:${n.id}`, `nothing follows ${name(n)}: add what happens next, or make it an end block naming a result someone can observe`);
      if (n.kind === "start" && entering(n).length) add(`start-entered:${n.id}`, `${name(n)} is a start, but an arrow leads into it: a trigger is where the flow begins`);
    }
    if (triggers.length) {
      const seen = new Set(triggers.map((n) => n.id));
      for (const id of seen) for (const e of d.edges) if (e.from === id) seen.add(e.to); // a Set visits what is added while iterating
      for (const n of blocks)
        if (!seen.has(n.id)) add(`unreached:${n.id}`, `${name(n)} cannot be reached from the trigger: connect it to the step that leads to it, or remove it`);
    }
  }

  for (const n of d.nodes.filter((x) => x.kind === "boundary"))
    if (!leaving(n).length && !entering(n).length) add(`boundary-idle:${n.id}`, `${name(n)} stands for a block of the page above but has no arrow: connect it to the step it hands to or receives from`);
  for (const e of d.edges)
    if (byId.get(e.from)?.kind === "boundary" && byId.get(e.to)?.kind === "boundary")
      add(`boundary-edge:${e.id}`, `${e.id} joins two boundary blocks: what passes between them belongs to the page above`);
  return out;
}

/** The block a boundary block stands for: a boundary of the page above stands, in turn, for its own block. */
const real = (p: ProjectFile, id: Id): Id => {
  const n = p.diagrams.flatMap((d) => d.nodes).find((x) => x.id === id);
  return n?.kind === "boundary" && n.of ? n.of : id;
};

/**
 * Each layer explains the block it opens. For a page opened from exactly one block (a shared page or a link back up
 * the path is a reference, not a refinement): every arrow into or out of that block on the page above appears inside
 * as an arrow from or to a boundary block, or from or to a step that neighbour performs (by), and nothing connects
 * inside that the page above does not show. When the block is a part on a map, a step performed by another part needs
 * that part to be one of its neighbours there: a journey uses only the relationships its map shows.
 */
export function layerProblems(p: ProjectFile): Problem[] {
  const out: Problem[] = [];
  const byId = new Map(p.diagrams.map((d) => [d.id, d]));
  const labelOf = new Map(p.diagrams.flatMap((d) => d.nodes.map((n) => [n.id, n.label] as const)));
  for (const above of p.diagrams)
    for (const b of above.nodes) {
      const d = b.link === undefined ? undefined : byId.get(b.link);
      if (!d || d.id === p.root || usedIn(p, d.id).length !== 1) continue;
      const add = (key: string, message: string) => out.push({ key, page: d.id, message });
      const kindOf = (id: Id) => above.nodes.find((n) => n.id === id)?.kind;
      const neighbours = (ids: Id[]) => [...new Set(ids.filter((id) => kindOf(id) !== "note").map((id) => real(p, id)))];
      const into = neighbours(above.edges.filter((e) => e.to === b.id).map((e) => e.from));
      const outOf = neighbours(above.edges.filter((e) => e.from === b.id).map((e) => e.to));
      const bounds = d.nodes.filter((n) => n.kind === "boundary");
      const done = d.nodes.filter((n) => n.by !== undefined); // steps that name the part performing them
      const from = (n: Node) => d.edges.some((e) => e.from === n.id);
      const to = (n: Node) => d.edges.some((e) => e.to === n.id);
      // A neighbour shows on this page as its boundary block, or as a step it performs.
      const shown = (x: Id, way: (n: Node) => boolean) => bounds.some((n) => n.of === x && way(n)) || done.some((n) => n.by === x && way(n));
      const opened = `${d.id} opens ${b.id} "${b.label}" (on ${above.id})`;
      for (const x of into)
        if (!shown(x, from))
          add(`layer-in:${d.id}:${x}`, `${opened}, where "${labelOf.get(x)}" leads into it: add a boundary block of ${x} on ${d.id}, with an arrow from it to the step that receives what comes in (or a step ${x} performs, by, leading into the page)`);
      for (const y of outOf)
        if (!shown(y, to))
          add(`layer-out:${d.id}:${y}`, `${opened}, which leads to "${labelOf.get(y)}": add a boundary block of ${y} on ${d.id}, with an arrow to it from the step that hands over (or a step ${y} performs, by, that the page leads to)`);
      if (above.type === "map")
        for (const n of done)
          if (n.by !== b.id && !into.includes(n.by!) && !outOf.includes(n.by!))
            add(`layer-by:${d.id}:${n.id}`, `on ${d.id}, ${name(n)} is performed by "${labelOf.get(n.by!)}" (${n.by}), but on ${above.id} ${b.id} "${b.label}" has no arrow to or from it: add that relationship on ${above.id} too, in the same edit, or name the part that does perform the step`);
      for (const n of bounds) {
        if (from(n) && !into.includes(n.of!))
          add(`layer-extra-in:${d.id}:${n.of}`, `on ${d.id}, "${n.label}" (${n.id}) leads into the page, but on ${above.id} nothing leads from "${n.label}" into ${b.id} "${b.label}": add that arrow on ${above.id} too, in the same edit, or remove it here`);
        if (to(n) && !outOf.includes(n.of!))
          add(`layer-extra-out:${d.id}:${n.of}`, `on ${d.id}, the page hands over to "${n.label}" (${n.id}), but on ${above.id} ${b.id} "${b.label}" has no arrow to "${n.label}": add that arrow on ${above.id} too, in the same edit, or remove it here`);
      }
    }
  return out;
}

/**
 * The root is the page everyone opens first: the context. A dense root, or a flow in a project whose parts are drawn
 * on maps, buries the overview under detail that belongs a level down.
 */
export function rootProblems(p: ProjectFile): Problem[] {
  const d = p.diagrams.find((x) => x.id === p.root)!;
  const add = (key: string, why: string) => ({ key, page: d.id, message: `${d.id} is the root, the page every reader opens first, and ${why}: make it the context (type "map": the system as one block, who uses it, the outside systems it talks to); open the system block for its parts, and a part for its journey` });
  if (d.reference) return [add(`root-dense:${d.id}`, "it is marked reference, a dense page")];
  if (d.type === "flow" && hasParts(p)) return [add(`root-flow:${d.id}`, "it is a flow while the parts are drawn on maps: a journey belongs inside the part that runs it")];
  return [];
}

/** Every problem in the project: each page's own, each layer against the block it opens, and the root's. */
export const allProblems = (p: ProjectFile): Problem[] => [...p.diagrams.flatMap(pageProblems), ...layerProblems(p), ...rootProblems(p)];

/** The problems that make `d` unreliable: its own, and its match with the block it opens. */
export const problemsOf = (p: ProjectFile, d: Diagram): Problem[] => allProblems(p).filter((x) => x.page === d.id);

/** What a page still lacks: words for the reader and, for code, where each claim is shown. */
export function gaps(p: ProjectFile, d: Diagram): Problem[] {
  const out: Problem[] = [];
  const add = (key: string, message: string) => out.push({ key, page: d.id, message });
  if (!d.description) add(`purpose:${d.id}`, `${d.id} has no description: give the page its one question, or one sentence of purpose`);
  // Once the project draws its parts on maps, every step of a journey says which of them performs it.
  const parts = d.type === "flow" && hasParts(p);
  const own = parts ? pagePart(p, d.id) : undefined;
  for (const n of blocksOf(d)) {
    if (!n.description) add(`describe:${n.id}`, `${name(n)} has no description: say in ordinary words what it does and why`);
    if (parts && (n.kind === "process" || n.kind === "decision") && n.by === undefined)
      add(`by:${n.id}`, `${name(n)} does not say which part performs it: give by, a process block on a map page (${own ? `the part this page opens is ${own.id} "${own.label}"` : "a part from the project's maps"})`);
    if (p.source && !n.evidence && !n.unknown)
      add(`evidence:${n.id}`, `${name(n)} cites no code: give evidence (file, lines, symbol), or unknown saying what the code does not show`);
  }
  if (p.source) {
    const byId = new Map(d.nodes.map((n) => [n.id, n]));
    for (const e of d.edges) {
      // On a flow a plain arrow says only "then", which the two steps' own evidence shows. Any other arrow is a claim.
      if (e.evidence || e.unknown || (d.type === "flow" && !e.label)) continue;
      add(`evidence:${e.id}`, `${e.id} (${byId.get(e.from)?.label} → ${byId.get(e.to)?.label}${e.label ? `: "${e.label}"` : ""}) cites no code: give evidence, or unknown saying what the code does not show`);
    }
  }
  return out;
}

/** What may be wrong, for the author to look at again. */
export function findings(d: Diagram): Problem[] {
  const out: Problem[] = [];
  const add = (key: string, message: string) => out.push({ key, page: d.id, message });
  const shown = d.nodes.filter((n) => n.kind !== "group" && n.kind !== "note");
  const joined = (a: Id, b: Id) => d.edges.some((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));
  const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  for (const n of shown) {
    if (!n.description) continue;
    const said = words(n.description);
    for (const m of shown)
      if (m !== n && m.label.length >= 4 && said.includes(words(m.label)) && !joined(n.id, m.id))
        add(`mentions:${n.id}:${m.id}`, `${name(n)}'s description names "${m.label}", but no arrow joins them: if one acts on the other, draw that arrow`);
  }
  const seen = new Map<string, Node>();
  for (const n of blocksOf(d)) {
    const k = n.label.trim().toLowerCase();
    const first = seen.get(k);
    if (first) add(`same-label:${first.id}:${n.id}`, `${first.id} and ${n.id} are both "${n.label}": a reader cannot tell them apart`);
    else seen.set(k, n);
  }
  for (const e of d.edges)
    if (e.label && /\bback\b/i.test(e.label) && /\b(gets?|receives?|returns?|replies|answers?)\b/i.test(e.label))
      add(`two-way:${e.id}`, `${e.id} "${e.label}" seems to carry both directions: draw the way back as an arrow of its own`);
  return out;
}

