// What a reader is shown and told, worked out from a diagram and never stored in it: where a page opens, which
// connections surround a block, and how one connection is put into words.
import { nodeSize } from "./model.ts";
import type { Diagram, Edge, Id, Node } from "./model.ts";

/** Background work the author confirmed: the arrow's label begins with "Later". It is drawn dashed. */
// ponytail: read from the label's first word; give edges a field of their own if a label ever has to say it another way.
export const isLater = (label?: string) => /^later\b/i.test(label?.trim() ?? "");

export interface Box { x: number; y: number; w: number; h: number }

/** Every node's box in diagram coordinates (a grouped node's x/y are relative to its group). */
export function boxes(d: Diagram): Map<Id, Box> {
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  return new Map(
    d.nodes.map((n) => {
      const g = n.group === undefined ? undefined : byId.get(n.group);
      const { w, h } = nodeSize(n);
      return [n.id, { x: n.x + (g?.x ?? 0), y: n.y + (g?.y ?? 0), w, h }];
    }),
  );
}

// Labels are designed for zoom 1: 13 px in a block, 12 px on a connection. A page never opens smaller than that.
export const READABLE = 1;
const LARGEST = 1.25; // a small diagram is not blown up further
const MARGIN = 32;
const BEFORE = 60; // shown ahead of the trigger: a group's title, an arrow coming in
/** About the canvas beside the reading panel on a 1366 × 768 screen: what layout advice is judged against. */
export const LAPTOP = { w: 1000, h: 600 };

export interface Opening { x: number; y: number; zoom: number; fit: number; whole: boolean }

/**
 * Where a page opens on a canvas of w × h px. The whole diagram, when it fits at a readable size. Otherwise its
 * trigger (the start blocks; without any, the blocks nothing leads to) at full size, with the rest a pan away.
 * `fit` is the zoom the whole diagram would need.
 */
export function opening(d: Diagram, w: number, h: number): Opening {
  const all = boxes(d);
  if (!all.size) return { x: 0, y: 0, zoom: READABLE, fit: READABLE, whole: true };
  const bounds = (ids: Id[]) => {
    const bs = ids.map((id) => all.get(id)!);
    const [x0, y0] = [Math.min(...bs.map((b) => b.x)), Math.min(...bs.map((b) => b.y))];
    return { x0, y0, x1: Math.max(...bs.map((b) => b.x + b.w)), y1: Math.max(...bs.map((b) => b.y + b.h)) };
  };
  const b = bounds([...all.keys()]);
  const fit = Math.min((w - 2 * MARGIN) / (b.x1 - b.x0), (h - 2 * MARGIN) / (b.y1 - b.y0));
  const zoom = fit >= READABLE ? Math.min(fit, LARGEST) : READABLE;
  const blocks = d.nodes.filter((n) => n.kind !== "group");
  const entered = new Set(d.edges.map((e) => e.to));
  const comesIn = (n: Node) => n.kind === "boundary" && !entered.has(n.id) && d.edges.some((e) => e.from === n.id);
  const starts = [blocks.filter((n) => n.kind === "start"), blocks.filter(comesIn), blocks.filter((n) => !entered.has(n.id)), d.nodes].find((list) => list.length)!;
  const f = bounds(starts.map((n) => n.id));
  // One axis. An extent that fits is centred. Else the trigger goes to the leading edge along the flow, and to the
  // middle across it; the view never runs past either end of the diagram.
  const place = (view: number, b0: number, b1: number, f0: number, f1: number, along: boolean) => {
    const span = (b1 - b0) * zoom;
    if (span <= view - 2 * MARGIN) return (view - span) / 2 - b0 * zoom;
    const lead = along || (f1 - f0) * zoom > view - 2 * MARGIN;
    const at = lead ? MARGIN - Math.max(b0, f0 - BEFORE) * zoom : view / 2 - ((f0 + f1) / 2) * zoom;
    return Math.min(MARGIN - b0 * zoom, Math.max(view - MARGIN - b1 * zoom, at));
  };
  const tb = d.direction === "TB";
  return { x: Math.round(place(w, b.x0, b.x1, f.x0, f.x1, !tb)), y: Math.round(place(h, b.y0, b.y1, f.y0, f.y1, tb)), zoom, fit, whole: fit >= READABLE };
}

export interface Link { edge: Edge; node: Node } // a connection of the selected block, and the block at its other end

/** The connections into and out of one block of this diagram, in file order: this occurrence's neighbours. */
export function around(d: Diagram, id: Id): { incoming: Link[]; outgoing: Link[] } {
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const links = (edges: Edge[], end: "from" | "to") => edges.flatMap((edge) => (byId.has(edge[end]) ? [{ edge, node: byId.get(edge[end])! }] : []));
  return { incoming: links(d.edges.filter((e) => e.to === id), "from"), outgoing: links(d.edges.filter((e) => e.from === id), "to") };
}

/** The panel's headings for a block's connections, by what the page says its arrows mean. */
export function headings(d: Diagram, n: Node): { incoming: string; outgoing: string } {
  if (d.type === "flow") return { incoming: "Comes from", outgoing: n.kind === "decision" ? "Answers and where they lead" : "What happens next" };
  if (d.type === "map") return { incoming: "Incoming relationships", outgoing: "Outgoing relationships" };
  return { incoming: "Connected from", outgoing: "Connected to" }; // not said: nothing more is claimed
}

/** The words beside a neighbour: the arrow's own label, or what its absence means on this kind of page. */
export function caption(d: Diagram, e: Edge, outgoing: boolean): string | undefined {
  if (e.label) return e.label;
  if (d.type === "map") return "relationship not documented";
  if (d.type !== "flow" || !outgoing) return undefined;
  return d.nodes.find((n) => n.id === e.from)?.kind === "decision" ? "no condition recorded" : "Then";
}

/** One connection as a plain sentence. It restates recorded facts only: the two ends, the label, and the page's type. */
export function sentence(d: Diagram, e: Edge): string {
  const node = (id: Id) => d.nodes.find((n) => n.id === id);
  const [a, b] = [e.from, e.to].map((id) => `“${node(id)?.label ?? id}”`);
  if (d.type === "map")
    return e.label
      ? `${a} has a recorded relationship to ${b}: “${e.label}”. On a map an arrow names a relationship; it does not say that one thing happens after the other.`
      : `${a} points to ${b}. What it does to it has not been documented.`;
  if (d.type !== "flow")
    return e.label
      ? `Connection recorded from ${a} to ${b}, labelled “${e.label}”. This page does not say whether its arrows show an order or a relationship.`
      : "Connection recorded. Its purpose has not been documented.";
  const said = e.label ? ` The arrow says: “${e.label}”.` : "";
  // A boundary block is a part outside the opened block, not a step of this page: an arrow to or from it is a hand-over.
  const [from, to] = [node(e.from), node(e.to)];
  if (from?.kind === "boundary" || to?.kind === "boundary") {
    const when = isLater(e.label) ? ", later, in the background" : "";
    return from?.kind === "boundary"
      ? `This block starts when ${a}, from outside it, comes in${when}: the first step here is ${b}.${said}`
      : `${a} hands over to ${b}, outside this block${when}.${said}`;
  }
  if (isLater(e.label)) return `${b} does not follow at once: it starts later, in the background, after ${a}.${said}`;
  if (node(e.from)?.kind === "decision")
    return e.label ? `If the answer to ${a} is “${e.label}”, the next step is ${b}.` : `One outcome of ${a} leads to ${b}. Its condition has not been recorded.`;
  return `After ${a}, the next step is ${b}.${said}`;
}
