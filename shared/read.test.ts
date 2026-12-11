import { test } from "node:test";
import assert from "node:assert/strict";
import type { Diagram, Node } from "./model.ts";
import { around, caption, headings, isLater, opening, READABLE, sentence } from "./read.ts";

const node = (id: string, kind: Node["kind"], label: string, x: number, y: number): Node => ({ id, kind, label, x, y });

/** A request that is scheduled: one answer goes back to the caller at once, the work starts later. */
const flow = (type?: Diagram["type"]): Diagram => ({
  id: "d1", title: "What happens to a request?", ...(type && { type }), direction: "TB", layout: "auto", version: 1,
  nodes: [
    node("n1", "start", "Request arrives", 30, 0),
    node("n2", "process", "Schedule the work", 0, 104),
    node("n3", "end", "Caller receives a status", 0, 216),
    node("n4", "decision", "Result ready now?", 260, 216),
    node("n5", "end", "Result is stored", 300, 390),
  ],
  edges: [
    { id: "e1", from: "n1", to: "n2" },
    { id: "e2", from: "n2", to: "n3", label: "Returns the status" },
    { id: "e3", from: "n2", to: "n4", label: "Later: the queue delivers it" },
    { id: "e4", from: "n4", to: "n5", label: "yes" },
    { id: "e5", from: "n4", to: "n3" },
  ],
});

test("a page that fits opens whole, never below the readable size and not blown up", () => {
  const o = opening(flow(), 1000, 600);
  assert.equal(o.whole, true);
  assert.ok(o.zoom >= READABLE && o.zoom <= 1.25, `zoom ${o.zoom}`);
  // The diagram (480 × 430) is centred on the canvas.
  assert.deepEqual([o.x, o.y], [Math.round((1000 - 480 * o.zoom) / 2), Math.round((600 - 430 * o.zoom) / 2)]);
});

test("a page too big to read whole opens at full size on its trigger, with the rest a pan away", () => {
  const tall = flow();
  tall.nodes.push(node("n9", "end", "Far below", 0, 3000));
  const o = opening(tall, 1000, 600);
  assert.equal(o.whole, false);
  assert.equal(o.zoom, READABLE, "labels stay at their designed size");
  assert.ok(o.fit < 0.25, `the whole page would need ${o.fit}`);
  const start = { x: 30 * o.zoom + o.x, y: 0 * o.zoom + o.y };
  assert.ok(start.y >= 0 && start.y < 120, `the start block is at the top of the canvas (y ${start.y})`);
  assert.ok(start.x >= 0 && start.x + 140 <= 1000, "and inside it sideways");

  const wide: Diagram = { ...flow(), direction: "LR", nodes: [node("n1", "start", "Go", 0, 200), node("n2", "process", "Far right", 5000, 200), node("n3", "note", "Far down", 0, 2000)], edges: [{ id: "e1", from: "n1", to: "n2" }] };
  const w = opening(wide, 1000, 600);
  assert.equal(w.zoom, READABLE);
  assert.ok(w.x > 0 && w.x < 120, `left to right: the start is at the left edge (x ${w.x})`);
  assert.ok(200 + w.y > 0 && 240 + w.y < 600, "and inside the canvas vertically");
});

test("without a start block the trigger is whatever nothing leads to; an empty page opens at the readable size", () => {
  const d = flow();
  d.nodes[0].kind = "process";
  d.nodes.push(node("n9", "end", "Far below", 0, 3000));
  d.edges.push({ id: "e9", from: "n5", to: "n9" });
  const o = opening(d, 1000, 600);
  assert.ok(o.y > 0 && o.y < 120, "n1 has no incoming arrow, so the page opens on it");
  assert.deepEqual(opening({ ...d, nodes: [], edges: [] }, 1000, 600), { x: 0, y: 0, zoom: READABLE, fit: READABLE, whole: true });
});

test("Later is read from the start of an arrow's label only", () => {
  assert.deepEqual(["Later: the queue delivers it", "later, via Cloud Tasks", " LATER"].map(isLater), [true, true, true]);
  assert.deepEqual(["yes", "see later", "Laterally", undefined, ""].map(isLater), [false, false, false, false, false]);
});

test("a block's neighbours are this diagram's own arrows, in and out", () => {
  const a = around(flow("flow"), "n2");
  assert.deepEqual(a.incoming.map((l) => [l.edge.id, l.node.label]), [["e1", "Request arrives"]]);
  assert.deepEqual(a.outgoing.map((l) => [l.edge.id, l.node.label]), [["e2", "Caller receives a status"], ["e3", "Result ready now?"]]);
  assert.deepEqual(around(flow(), "n1").incoming, []);
});

test("headings and captions claim only what the page's type supports", () => {
  const [f, m, none] = [flow("flow"), flow("map"), flow()];
  const at = (d: Diagram, id: string) => headings(d, d.nodes.find((n) => n.id === id)!);
  assert.deepEqual(at(f, "n2"), { incoming: "Comes from", outgoing: "What happens next" });
  assert.equal(at(f, "n4").outgoing, "Answers and where they lead");
  assert.deepEqual(at(m, "n2"), { incoming: "Incoming relationships", outgoing: "Outgoing relationships" });
  assert.deepEqual(at(none, "n4"), { incoming: "Connected from", outgoing: "Connected to" });

  const edge = (d: Diagram, id: string) => d.edges.find((e) => e.id === id)!;
  assert.equal(caption(f, edge(f, "e1"), true), "Then", "plain sequence");
  assert.equal(caption(f, edge(f, "e1"), false), undefined, "nothing to add to a predecessor");
  assert.equal(caption(f, edge(f, "e4"), true), "yes");
  assert.equal(caption(f, edge(f, "e5"), true), "no condition recorded", "an unlabelled decision outcome is not called Then");
  assert.equal(caption(m, edge(m, "e1"), true), "relationship not documented");
  assert.equal(caption(none, edge(none, "e1"), true), undefined, "an older page: the arrow is only a connection");
});

test("a connection is put in one sentence from its ends, its label and the page's type, and nothing else", () => {
  const say = (type: Diagram["type"], id: string) => {
    const d = flow(type);
    return sentence(d, d.edges.find((e) => e.id === id)!);
  };
  assert.equal(say("flow", "e1"), "After “Request arrives”, the next step is “Schedule the work”.");
  assert.equal(say("flow", "e2"), "After “Schedule the work”, the next step is “Caller receives a status”. The arrow says: “Returns the status”.");
  assert.equal(say("flow", "e3"), "“Result ready now?” does not follow at once: it starts later, in the background, after “Schedule the work”. The arrow says: “Later: the queue delivers it”.");
  assert.equal(say("flow", "e4"), "If the answer to “Result ready now?” is “yes”, the next step is “Result is stored”.");
  assert.equal(say("flow", "e5"), "One outcome of “Result ready now?” leads to “Caller receives a status”. Its condition has not been recorded.");
  assert.match(say("map", "e2"), /^“Schedule the work” has a recorded relationship to “Caller receives a status”: “Returns the status”\./);
  assert.equal(say("map", "e1"), "“Request arrives” points to “Schedule the work”. What it does to it has not been documented.");
  assert.equal(say(undefined, "e1"), "Connection recorded. Its purpose has not been documented.");
  assert.match(say(undefined, "e4"), /^Connection recorded from “Result ready now\?” to “Result is stored”, labelled “yes”\./);
});

test("an arrow to or from a boundary block reads as a hand-over across the block's edge, not as a next step", () => {
  const d: Diagram = {
    id: "d2", title: "Dedup service", type: "flow", direction: "TB", layout: "auto", version: 1,
    nodes: [
      { ...node("n1", "boundary", "Detection pipelines", 0, 0), of: "n9" },
      node("n2", "process", "Log the groups", 0, 100),
      { ...node("n3", "boundary", "Storage", 0, 200), of: "n8" },
    ],
    edges: [
      { id: "e1", from: "n1", to: "n2", label: "Later: sends suspect defects to" },
      { id: "e2", from: "n2", to: "n3", label: "writes the groups to" },
    ],
  };
  assert.equal(sentence(d, d.edges[0]), "This block starts when “Detection pipelines”, from outside it, comes in, later, in the background: the first step here is “Log the groups”. The arrow says: “Later: sends suspect defects to”.");
  assert.equal(sentence(d, d.edges[1]), "“Log the groups” hands over to “Storage”, outside this block. The arrow says: “writes the groups to”.");
});
