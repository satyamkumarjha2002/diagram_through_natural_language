// Positions (plan §5.5). An auto diagram is laid out whole by ELK after every change, so it stays tidy and the same
// content always gets the same picture. In a hand-placed (manual) diagram nothing already placed ever moves: only
// new nodes are placed, next to their neighbours, where they overlap nothing.
import ElkModule from "elkjs/lib/elk.bundled.js";
import type { ELK, ElkNode } from "elkjs/lib/elk-api.js";
import { nodeSize } from "../shared/model.ts";
import type { Diagram, Id, Node } from "../shared/model.ts";
import type { Applied } from "./ops.ts";

// elkjs is CommonJS: Node gives a default import its module.exports, the constructor, which its types don't describe.
const elk: ELK = new (ElkModule as unknown as new () => ELK)();
const GAP = 48; // between nodes of a layer
const LAYER_GAP = 64; // between layers
const CLEAR = 16; // the least space kept around a node placed by hand-placement rules
const PAD = { top: 40, left: 24, bottom: 24, right: 24 }; // inside a group: room for its title
const OPTIONS = {
  "elk.algorithm": "layered",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN", // groups and the edges into them are laid out together
  "elk.spacing.nodeNode": String(GAP),
  "elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
  "elk.randomSeed": "1",
};

/** Lays out the diagrams a batch changed, and warns about labels it made too long to show. */
export async function settle(r: Applied): Promise<string[]> {
  const warnings: string[] = [];
  for (const change of r.diagrams) {
    const d = r.project.diagrams.find((x) => x.id === change.id);
    if (!d) continue; // removed by the batch
    if (d.layout === "auto") await layoutAll(d);
    else {
      const fresh = r.unplaced.filter((id) => d.nodes.some((n) => n.id === id));
      if (fresh.length) {
        const was = new Set(lint(d));
        placeNew(d, fresh);
        warnings.push(`${d.id} has hand-placed positions, so only ${fresh.join(", ")} were placed, next to their neighbours; arrange ${d.id} to tidy it (that discards the hand-placed positions)`);
        // A new node overlaps nothing, but a group that grew to hold one can reach a neighbour: nothing placed may move.
        for (const line of lint(d)) if (line.endsWith("overlap") && !was.has(line)) warnings.push(`${line}: move them apart, or arrange ${d.id}`);
      }
    }
    const touched = new Set([...change.added, ...change.updated]);
    for (const n of d.nodes)
      if (touched.has(n.id) && nodeSize(n).cut) warnings.push(`${n.id} "${n.label}" is too long to show in full: shorten the label and put the rest in description`);
  }
  return warnings;
}

/** ELK's layered layout for the whole diagram. Only x/y (and a group's w/h) are kept, rounded: never ELK's own fields. */
export async function layoutAll(d: Diagram): Promise<void> {
  const padding = `[top=${PAD.top},left=${PAD.left},bottom=${PAD.bottom},right=${PAD.right}]`;
  const children = (group?: Id): ElkNode[] =>
    d.nodes
      .filter((n) => n.group === group)
      .map((n) => {
        const inner = n.kind === "group" ? children(n.id) : [];
        if (inner.length) return { id: n.id, children: inner, layoutOptions: { "elk.padding": padding } };
        const { w, h } = nodeSize(n);
        return { id: n.id, width: w, height: h };
      });
  const out = await elk.layout({
    id: "root",
    layoutOptions: { ...OPTIONS, "elk.direction": d.direction === "TB" ? "DOWN" : "RIGHT" },
    children: children(undefined),
    // Edge labels are sized so the layers leave room for them; edge routes are not kept (the UI draws its own).
    edges: d.edges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to], labels: e.label ? [{ text: e.label, width: Math.min(e.label.length, 40) * 7 + 12, height: 18 }] : [] })),
  });
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const copy = (list: ElkNode[] = []) => {
    for (const c of list) {
      const n = byId.get(c.id)!;
      n.x = Math.round(c.x ?? 0);
      n.y = Math.round(c.y ?? 0);
      if (n.kind === "group") Object.assign(n, { w: Math.round(c.width ?? n.w!), h: Math.round(c.height ?? n.h!) });
      copy(c.children);
    }
  };
  copy(out.children);
}

/**
 * Places new nodes in a hand-placed diagram and moves nothing else. A node goes between its placed neighbours (or one
 * layer after its predecessors, or before its successors). With no neighbours it goes after everything along the flow,
 * or, in a group, on a new row (a new column top to bottom) under the group's children. Then it steps sideways until
 * it overlaps no other node. A group grows to hold a new child.
 */
export function placeNew(d: Diagram, ids: Id[]): void {
  const pending = new Set(ids);
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const tb = d.direction === "TB";
  const origin = (n: Node) => {
    const g = n.group === undefined ? undefined : byId.get(n.group);
    return { x: g?.x ?? 0, y: g?.y ?? 0 };
  };
  const box = (n: Node) => {
    const o = origin(n);
    return { x: o.x + n.x, y: o.y + n.y, ...nodeSize(n) }; // in diagram coordinates
  };
  const centre = (n: Node) => {
    const b = box(n);
    return { x: b.x + b.w / 2, y: b.y + b.h / 2, half: (tb ? b.h : b.w) / 2 };
  };
  const mean = (ps: { x: number; y: number }[]) => ({ x: ps.reduce((a, p) => a + p.x, 0) / ps.length, y: ps.reduce((a, p) => a + p.y, 0) / ps.length });

  for (const id of ids) {
    const n = byId.get(id)!;
    const { w, h } = nodeSize(n);
    const half = (tb ? h : w) / 2;
    const placed = (x: Id) => !pending.has(x) && byId.has(x);
    const preds = d.edges.filter((e) => e.to === id && placed(e.from)).map((e) => centre(byId.get(e.from)!));
    const succs = d.edges.filter((e) => e.from === id && placed(e.to)).map((e) => centre(byId.get(e.to)!));
    const siblings = d.nodes.filter((m) => m !== n && !pending.has(m.id) && m.group === n.group);
    const others = d.nodes.filter((m) => m !== n && !pending.has(m.id) && m.id !== n.group).map(box); // all it must not touch
    const o = origin(n);

    // The centre the node should have, in diagram coordinates.
    let c: { x: number; y: number };
    const step = (ps: typeof preds, sign: number) => {
      const m = mean(ps);
      const by = sign * (Math.max(...ps.map((p) => p.half)) + LAYER_GAP + half);
      return tb ? { x: m.x, y: m.y + by } : { x: m.x + by, y: m.y };
    };
    if (preds.length && succs.length) {
      const a = mean(preds);
      const b = mean(succs);
      c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    } else if (preds.length) c = step(preds, 1);
    else if (succs.length) c = step(succs, -1);
    else if (siblings.length) {
      const boxes = siblings.map(box);
      const left = Math.min(...boxes.map((b) => b.x));
      const top = Math.min(...boxes.map((b) => b.y));
      const right = Math.max(...boxes.map((b) => b.x + b.w));
      const bottom = Math.max(...boxes.map((b) => b.y + b.h));
      const below = tb !== Boolean(n.group); // top level: along the flow; in a group: across it, so the group grows sideways
      const gap = n.group ? GAP : LAYER_GAP;
      c = below ? { x: left + w / 2, y: bottom + gap + h / 2 } : { x: right + gap + w / 2, y: top + h / 2 };
    } else c = { x: o.x + (n.group ? PAD.left : 0) + w / 2, y: o.y + (n.group ? PAD.top : 0) + h / 2 };

    // Top-left in its own frame (relative to its group); kept inside the group's padding.
    let x = Math.round(c.x - w / 2 - o.x);
    let y = Math.round(c.y - h / 2 - o.y);
    if (n.group) {
      x = Math.max(x, PAD.left);
      y = Math.max(y, PAD.top);
    }
    const free = (x: number, y: number) =>
      others.every((b) => {
        const [ax, ay] = [o.x + x, o.y + y];
        return ax >= b.x + b.w + CLEAR || b.x >= ax + w + CLEAR || ay >= b.y + b.h + CLEAR || b.y >= ay + h + CLEAR;
      });
    // Sideways: 0, +1, -1, +2, -2 … node widths (top to bottom) or heights (left to right), never out of the group's top/left.
    const across = (tb ? w : h) + CLEAR;
    for (let k = 0; k < 200; k++) {
      const shift = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * across;
      const tx = tb ? x + shift : x;
      const ty = tb ? y : y + shift;
      if (n.group && (tx < PAD.left || ty < PAD.top)) continue;
      if (free(tx, ty)) {
        x = tx;
        y = ty;
        break;
      }
    }
    n.x = x;
    n.y = y;
    pending.delete(id);
    if (n.group) {
      const g = byId.get(n.group)!;
      Object.assign(g, { w: Math.max(g.w!, x + w + PAD.right), h: Math.max(g.h!, y + h + PAD.bottom) });
    }
  }
}

/** Layout problems a person would see: boxes overlapping, a node sticking out of its group, a label cut short. */
export function lint(d: Diagram): string[] {
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const boxes = d.nodes.map((n) => {
    const g = n.group === undefined ? undefined : byId.get(n.group);
    return { n, x: n.x + (g?.x ?? 0), y: n.y + (g?.y ?? 0), ...nodeSize(n) };
  });
  const out: string[] = [];
  // ponytail: every pair, O(n²); fine for diagrams people read (a few hundred nodes at most).
  for (const [i, a] of boxes.entries())
    for (const b of boxes.slice(i + 1)) {
      if (a.n.group === b.n.id || b.n.group === a.n.id) continue; // a group holds its own children
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${a.n.id} and ${b.n.id} overlap`);
    }
  for (const b of boxes) {
    const g = b.n.group === undefined ? undefined : byId.get(b.n.group);
    if (g && (b.n.x < 0 || b.n.y < 0 || b.n.x + b.w > g.w! || b.n.y + b.h > g.h!)) out.push(`${b.n.id} sticks out of its group ${g.id}`);
    if (b.cut) out.push(`${b.n.id}'s label is too long to show in full`);
  }
  return out;
}
