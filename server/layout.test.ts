// Layout through the store, as agents and the UI trigger it: auto diagrams laid out whole and tidily, hand-placed
// ones never moved, groups holding their children, and the time an edit with layout takes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { nodeSize } from "../shared/model.ts";
import type { Diagram, Id, ProjectFile } from "../shared/model.ts";
import { layoutAll, lint, routes } from "./layout.ts";
import type { Route } from "./layout.ts";
import { openStore } from "./store.ts";
import type { Store } from "./store.ts";

let dir: string;
let store: Store;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "dw-layout-"));
  store = await openStore(dir);
});
after(() => rm(dir, { recursive: true, force: true }));

type Json = any; // store results, checked field by field below

async function read(project: string): Promise<ProjectFile> {
  const r = await store.get(project);
  assert.ok(r.ok);
  return r.project;
}
const diagram = (p: ProjectFile, id: Id) => p.diagrams.find((d) => d.id === id)!;
async function edit(project: string, input: unknown): Promise<Json> {
  const r: Json = await store.edit(project, input, "test");
  assert.equal(r.ok, true, r.message);
  return r;
}
/** Boxes in diagram coordinates (a grouped node's x/y are relative to its group). */
function boxes(d: Diagram) {
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  return new Map(
    d.nodes.map((n) => {
      const g = n.group ? byId.get(n.group)! : undefined;
      const s = nodeSize(n);
      return [n.id, { x: n.x + (g?.x ?? 0), y: n.y + (g?.y ?? 0), w: s.w, h: s.h }];
    }),
  );
}
const centre = (b: { x: number; y: number; w: number; h: number }) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const positions = (d: Diagram) => d.nodes.map((n) => [n.id, n.x, n.y, n.w, n.h]);

/** A purchase-order flow: 12 nodes, a decision with two branches, a group of two approvals, a note. */
async function flow(name: string) {
  const { id } = (await store.create(name, "test")) as Json;
  const node = (ref: string, kind: string, label: string, group?: string) => ({ op: "add_node", ref, diagram: "d1", kind, label, ...(group && { group }) });
  const edge = (from: string, to: string, label?: string) => ({ op: "add_edge", from, to, ...(label && { label }) });
  const r = await edit(id, {
    expected: { d1: 1 },
    ops: [
      node("$s", "start", "Start"),
      node("$a", "process", "Receive purchase request"),
      node("$b", "decision", "Within budget?"),
      node("$g", "group", "Approval"),
      node("$c", "process", "Manager approval", "$g"),
      node("$d", "process", "Finance approval", "$g"),
      node("$e", "process", "Send PO to vendor"),
      node("$h", "end", "End"),
      node("$f", "process", "Reject PO"),
      node("$i", "process", "Notify requester"),
      node("$j", "end", "Rejected"),
      node("$n", "note", "Budget is checked against committed and actual spend"),
      edge("$s", "$a"), edge("$a", "$b"), edge("$b", "$c", "yes"), edge("$c", "$d"), edge("$d", "$e"), edge("$e", "$h"),
      edge("$b", "$f", "no"), edge("$f", "$i"), edge("$i", "$j"),
    ],
  });
  return { id, refs: r.refs as Record<string, Id> };
}

test("auto layout: a 12-node flow with a decision and a group is tidy, flows left to right, and is the same every time", async () => {
  const { id, refs } = await flow("Tidy");
  const d = diagram(await read(id), "d1");
  assert.deepEqual(lint(d), [], "no overlaps, no child outside its group, no cut label");
  const b = boxes(d);
  for (const e of d.edges) assert.ok(centre(b.get(e.from)!).x < centre(b.get(e.to)!).x, `${e.from} → ${e.to} runs left to right`);
  const g = d.nodes.find((n) => n.id === refs.$g)!;
  for (const c of d.nodes.filter((n) => n.group === g.id)) assert.ok(c.x >= 24 && c.y >= 40, "children sit inside the group's padding");
  assert.ok(d.nodes.every((n) => Number.isInteger(n.x) && Number.isInteger(n.y)), "whole-number positions");

  const again = structuredClone(d);
  for (const n of again.nodes) Object.assign(n, { x: 0, y: 0 });
  await layoutAll(again);
  assert.deepEqual(positions(again), positions(d), "the same content gets the same picture");
});

test("auto layout: top to bottom runs every edge downwards", async () => {
  const { id } = await flow("Downwards");
  await edit(id, { expected: { d1: 2 }, ops: [{ op: "update_diagram", id: "d1", direction: "TB" }] });
  const d = diagram(await read(id), "d1");
  const b = boxes(d);
  for (const e of d.edges) assert.ok(centre(b.get(e.from)!).y < centre(b.get(e.to)!).y, `${e.from} → ${e.to} runs downwards`);
  assert.deepEqual(lint(d), []);
});

test("hand-placed: an insert between two nodes moves nothing else and lands where it overlaps nothing", async () => {
  const { id, refs } = await flow("By hand");
  let d = diagram(await read(id), "d1");
  const a = d.nodes.find((n) => n.id === refs.$a)!;
  const moved = await edit(id, { expected: { d1: 2 }, ops: [{ op: "update_node", id: refs.$a, x: a.x, y: a.y - 120 }] });
  assert.deepEqual(moved.versions, { d1: 3 });
  d = diagram(await read(id), "d1");
  assert.equal(d.layout, "manual", "an explicit position makes the diagram hand-placed");
  const before = positions(d);

  const inAB = d.edges.find((e) => e.from === refs.$a && e.to === refs.$b)!;
  const r = await edit(id, {
    expected: { d1: 3 },
    ops: [
      { op: "add_node", ref: "$k", diagram: "d1", kind: "process", label: "Check budget code" },
      { op: "remove_edge", id: inAB.id },
      { op: "add_edge", from: refs.$a, to: "$k" },
      { op: "add_edge", from: "$k", to: refs.$b },
    ],
  });
  const k = r.refs.$k as Id;
  assert.match(r.warnings.join("\n"), new RegExp(`only ${k} were placed`));
  d = diagram(await read(id), "d1");
  assert.deepEqual(positions(d).filter(([n]) => n !== k), before, "every node placed before keeps its x, y, w and h");
  assert.deepEqual(lint(d).filter((l) => l.includes(k)), [], "the new node overlaps nothing");
  const b = boxes(d);
  const [ca, ck, cb] = [refs.$a, k, refs.$b].map((x) => centre(b.get(x)!));
  assert.ok(ca.x <= ck.x && ck.x <= cb.x, "it sits between its neighbours along the flow");
});

test("hand-placed: a group grows to hold a new child, and arrange brings back the auto layout only when told to", async () => {
  const { id, refs } = await flow("Grow");
  let d = diagram(await read(id), "d1");
  const g = d.nodes.find((n) => n.id === refs.$g)!;
  await edit(id, { expected: { d1: 2 }, ops: [{ op: "update_node", id: refs.$g, x: g.x, y: g.y + 40 }] });
  d = diagram(await read(id), "d1");
  const before = positions(d).filter(([n]) => n !== refs.$g);
  const size = { w: d.nodes.find((n) => n.id === refs.$g)!.w!, h: d.nodes.find((n) => n.id === refs.$g)!.h! };

  const r = await edit(id, { expected: { d1: 3 }, ops: [{ op: "add_node", ref: "$x", diagram: "d1", kind: "process", label: "Director approval", group: refs.$g }] });
  d = diagram(await read(id), "d1");
  const grown = d.nodes.find((n) => n.id === refs.$g)!;
  assert.ok(grown.w! >= size.w && grown.h! >= size.h && grown.w! * grown.h! > size.w * size.h, "the group grew");
  assert.deepEqual(positions(d).filter(([n]) => n !== refs.$g && n !== r.refs.$x), before, "nothing else moved");
  assert.deepEqual(lint(d).filter((l) => l.includes(r.refs.$x)), [], "the new child is inside its group and overlaps nothing");
  // Growing can push the group over a neighbour (here it reaches Reject PO): that is reported, never fixed by moving it.
  const overlaps = lint(d).filter((l) => l.endsWith("overlap"));
  assert.ok(overlaps.length, "this layout puts a neighbour under the group");
  for (const l of overlaps) assert.ok(r.warnings.includes(`${l}: move them apart, or arrange d1`), `${l} is reported`);

  const refused: Json = await store.edit(id, { expected: { d1: 4 }, ops: [{ op: "arrange", diagram: "d1" }] }, "test");
  assert.equal(refused.code, "INVALID", "arrange on a hand-placed diagram needs discard_manual");
  await edit(id, { expected: { d1: 4 }, ops: [{ op: "arrange", diagram: "d1", discard_manual: true }] });
  d = diagram(await read(id), "d1");
  assert.equal(d.layout, "auto");
  assert.deepEqual(lint(d), []);
});

test("hand-placed: turning the direction moves nothing and says so, unless the same batch arranges", async () => {
  const { id, refs } = await flow("Turn");
  const a = diagram(await read(id), "d1").nodes.find((n) => n.id === refs.$a)!;
  await edit(id, { expected: { d1: 2 }, ops: [{ op: "update_node", id: refs.$a, x: a.x, y: a.y - 120 }] });
  const before = positions(diagram(await read(id), "d1"));

  const turned = await edit(id, { expected: { d1: 3 }, ops: [{ op: "update_diagram", id: "d1", direction: "TB" }] });
  assert.match(turned.warnings.join("\n"), /d1 has hand-placed positions, so turning it moved nothing; arrange d1 with discard_manual to lay it out top to bottom/);
  assert.deepEqual(positions(diagram(await read(id), "d1")), before, "nothing moved");

  const both = await edit(id, { expected: { d1: 4 }, ops: [{ op: "update_diagram", id: "d1", direction: "LR" }, { op: "arrange", diagram: "d1", discard_manual: true }] });
  assert.ok(!both.warnings.some((w: string) => w.includes("turning it moved nothing")), "laid out in the same batch: no warning");
  const d = diagram(await read(id), "d1");
  assert.equal(d.layout, "auto");
  assert.deepEqual(lint(d), []);
});

test("routes: ELK's own edge routes belong to the saved coordinates, and a diagram that is not ELK's picture has none", async () => {
  const { id, refs } = await flow("Routes");
  const d = diagram(await read(id), "d1");
  const before = positions(d);
  const found = await routes(d);
  assert.ok(found, "an automatically laid out diagram has routes");
  assert.deepEqual(positions(d), before, "reading the routes moves nothing");
  const b = boxes(d);
  const onBorder = ([x, y]: [number, number], box: { x: number; y: number; w: number; h: number }) => {
    const inside = x >= box.x - 1 && x <= box.x + box.w + 1 && y >= box.y - 1 && y <= box.y + box.h + 1;
    const edge = Math.min(Math.abs(x - box.x), Math.abs(x - box.x - box.w), Math.abs(y - box.y), Math.abs(y - box.y - box.h)) <= 1;
    return inside && edge;
  };
  for (const e of d.edges) {
    const r: Route | undefined = found[e.id];
    assert.ok(r && r.points.length >= 2, `${e.id} is routed`);
    // Diagram coordinates throughout: the edge between the two approvals lies inside their group.
    assert.ok(onBorder(r.points[0], b.get(e.from)!), `${e.id} leaves the border of ${e.from}`);
    assert.ok(onBorder(r.points.at(-1)!, b.get(e.to)!), `${e.id} arrives on the border of ${e.to}`);
    for (const [i, [x, y]] of r.points.entries()) if (i) assert.ok(x === r.points[i - 1][0] || y === r.points[i - 1][1], `${e.id} runs along the axes`);
    assert.equal(r.label !== undefined, e.label !== undefined, `${e.id}: a label box exactly when there is a label`);
    // The layout left room for the label: its box touches no block.
    if (r.label) for (const [n, box] of b) if (d.nodes.find((x) => x.id === n)!.kind !== "group")
      assert.ok(r.label.x >= box.x + box.w || box.x >= r.label.x + r.label.w || r.label.y >= box.y + box.h || box.y >= r.label.y + r.label.h, `${e.id}'s label is clear of ${n}`);
  }
  assert.equal(await routes(d), found, "kept for this version of the diagram");

  // A file marked auto whose positions are not ELK's (edited by hand outside the app): no route is claimed for it.
  const shifted = structuredClone(d);
  shifted.nodes.find((n) => n.id === refs.$e)!.x += 10;
  assert.equal(await routes(shifted), undefined);

  // Hand-placed: no routes, and an edit gives the new version its own.
  const a = d.nodes.find((n) => n.id === refs.$a)!;
  await edit(id, { expected: { d1: d.version }, ops: [{ op: "update_node", id: refs.$a, x: a.x, y: a.y - 120 }] });
  const manual = diagram(await read(id), "d1");
  assert.equal(await routes(manual), undefined, "a hand-placed diagram is drawn between its nodes as they stand");
  await edit(id, { expected: { d1: manual.version }, ops: [{ op: "arrange", diagram: "d1", discard_manual: true }] });
  const again = diagram(await read(id), "d1");
  assert.deepEqual(await routes(again), found, "arranged again: the same picture, the same routes");
});

test("a typed page is laid out for reading: rows closer, each label on its own arrow beside its source; untyped stays as saved", async () => {
  const { id, refs } = await flow("Reading layout");
  // An arrow that passes four layers: where its label goes is what a reader at the decision sees, or does not see.
  const first = diagram(await read(id), "d1");
  await edit(id, { expected: { d1: first.version }, ops: [{ op: "add_edge", from: refs.$b, to: refs.$h, label: "already ordered" }] });
  const legacy = diagram(await read(id), "d1");
  const span = (d: Diagram) => Math.max(...[...boxes(d).values()].map((b) => b.x + b.w)) - Math.min(...[...boxes(d).values()].map((b) => b.x));
  const long = legacy.edges.find((e) => e.label === "already ordered")!;
  // How far past the decision's right edge that arrow's label begins (this flow runs left to right).
  const away = (d: Diagram, r: Record<Id, Route>) => r[long.id].label!.x - (boxes(d).get(refs.$b)!.x + boxes(d).get(refs.$b)!.w);
  const old = (await routes(legacy))!;
  assert.ok(away(legacy, old) > 300, `untyped: the label is halfway along its arrow, ${away(legacy, old)} px from the decision`);

  await edit(id, { expected: { d1: legacy.version }, ops: [{ op: "update_diagram", id: "d1", type: "flow" }] });
  const typed = diagram(await read(id), "d1");
  const now = await routes(typed);
  assert.ok(now, "saying what the arrows mean lays the page out again, so its routes belong to its positions");
  assert.ok(span(typed) < span(legacy) - 100, `the flow is shorter: ${span(typed)} px against ${span(legacy)}`);
  assert.ok(away(typed, now) >= 0 && away(typed, now) <= 30, `the label is beside the decision: ${away(typed, now)} px`);
  const b = boxes(typed);
  for (const e of typed.edges) {
    const r = now[e.id];
    if (!r?.label) continue;
    const { x, y, w, h } = r.label;
    // The arrow's own line runs through the middle of its label, so the label can only be read as this arrow's.
    const through = r.points.some(([px, py], i) => i > 0 && py === r.points[i - 1][1] && Math.abs(py - (y + h / 2)) <= 1 && Math.min(px, r.points[i - 1][0]) <= x && Math.max(px, r.points[i - 1][0]) >= x + w);
    assert.ok(through, `${e.id} "${e.label}" lies on its own arrow`);
    // No other arrow crosses the label, and it covers no block.
    for (const o of typed.edges) if (o.id !== e.id)
      for (const [i, [px, py]] of now[o.id].points.entries()) if (i) {
        const [qx, qy] = now[o.id].points[i - 1];
        assert.ok(Math.max(px, qx) <= x || Math.min(px, qx) >= x + w || Math.max(py, qy) <= y || Math.min(py, qy) >= y + h, `${o.id} stays clear of the label of ${e.id}`);
      }
    for (const [n, box] of b) if (typed.nodes.find((v) => v.id === n)!.kind !== "group")
      assert.ok(x >= box.x + box.w || box.x >= x + w || y >= box.y + box.h || box.y >= y + h, `${e.id}'s label is clear of ${n}`);
  }
  assert.deepEqual(lint(typed), []);

  await edit(id, { expected: { d1: typed.version }, ops: [{ op: "update_diagram", id: "d1", type: null }] });
  assert.deepEqual(positions(diagram(await read(id), "d1")), positions(legacy), "without a type: the layout older files were saved with");
});

test("a typed page keeps its blocks in the order they were written", async () => {
  const { id } = (await store.create("Order", "test")) as Json;
  // Three independent choices, each with its own trigger, written in the order a reader should meet them.
  const names = ["Run paper trading", "Replay price history", "Check a strategy"];
  const ops = names.flatMap((label, i) => [
    { op: "add_node", ref: `$s${i}`, diagram: "d1", kind: "start", label: `Trigger ${i + 1}` },
    { op: "add_node", ref: `$p${i}`, diagram: "d1", kind: "process", label },
    { op: "add_edge", from: `$s${i}`, to: `$p${i}` },
  ]);
  await edit(id, { expected: { d1: 1 }, ops: [{ op: "update_diagram", id: "d1", type: "flow" }, ...ops] });
  const d = diagram(await read(id), "d1");
  const down = d.nodes.filter((n) => n.kind === "process").sort((a, b) => a.y - b.y).map((n) => n.label);
  assert.deepEqual(down, names);
});

test("a typed page with a loop keeps the written order: only the arrow that goes back runs against the flow", async () => {
  const node = (ref: string, kind: string, label: string, group?: string) => ({ op: "add_node", ref, diagram: "d1", kind, label, ...(group && { group }) });
  const edge = (from: string, to: string, label?: string) => ({ op: "add_edge", from, to, ...(label && { label }) });
  /** The labels of the arrows that end before they start, along the page's direction. */
  const against = async (name: string, type: string, ops: unknown[]) => {
    const { id } = (await store.create(name, "test")) as Json;
    await edit(id, { expected: { d1: 1 }, ops: [{ op: "update_diagram", id: "d1", type }, ...ops] });
    const d = diagram(await read(id), "d1");
    assert.deepEqual(lint(d), []);
    const b = boxes(d);
    const block = (n: Id) => d.nodes.find((x) => x.id === n)!.label;
    return d.edges.filter((e) => centre(b.get(e.to)!).x < centre(b.get(e.from)!).x).map((e) => e.label ?? `${block(e.from)} → ${block(e.to)}`);
  };
  // A loop leaves the layout a choice of which arrow to turn round. Left to chance, it turned "Send the request" →
  // "Answered?" round and drew the decision before the start.
  const retry = await against("Retry", "flow", [
    node("$a", "start", "Start"), node("$b", "process", "Send the request"), node("$c", "decision", "Answered?"), node("$d", "end", "Done"),
    edge("$a", "$b"), edge("$b", "$c"), edge("$c", "$d", "yes"), edge("$c", "$b", "no: try again"),
  ]);
  // Two loops through one block, as on an overview where a queue delivers the work later and a store answers.
  const rings = await against("Rings", "map", [
    node("$in", "start", "Request"), node("$gate", "process", "Gate"), node("$work", "process", "Worker"), node("$queue", "process", "Queue"), node("$store", "process", "Store"),
    edge("$in", "$gate"), edge("$gate", "$work", "lets it through"), edge("$work", "$queue", "queues the work"), edge("$queue", "$gate", "Later: delivers the work"),
    edge("$work", "$store", "saves the result"), edge("$store", "$work", "returns the saved result"),
  ]);
  // The shape of the overview this was first seen on. An area counts as one block where the loop is broken, so the
  // gate and "Checker" each have two more arrows out than in, and "Checker" was drawn before the gate.
  const area = await against("Area", "map", [
    node("$in", "start", "Request"), node("$gate", "process", "Gate"), node("$check", "process", "Checker"), node("$report", "process", "Reporter"), node("$chat", "process", "Chat"),
    node("$out", "group", "Outside"), node("$queue", "process", "Queue", "$out"), node("$model", "process", "Model", "$out"), node("$records", "process", "Records", "$out"),
    edge("$in", "$gate"), edge("$gate", "$check", "lets checks through"), edge("$gate", "$report", "lets reports through"), edge("$gate", "$chat", "lets messages through"),
    edge("$check", "$queue", "queues its work"), edge("$report", "$queue", "queues its work too"), edge("$queue", "$gate", "Later: delivers the work"),
    edge("$check", "$model", "sends images"), edge("$report", "$model", "sends stages"), edge("$chat", "$model", "asks"), edge("$check", "$records", "posts findings"),
  ]);
  assert.deepEqual({ retry, rings, area }, { retry: ["no: try again"], rings: ["Later: delivers the work", "returns the saved result"], area: ["Later: delivers the work"] });
});

test("a label too long to show in full is reported, so the agent can shorten it", async () => {
  const { id } = (await store.create("Long", "test")) as Json;
  const long = "Validate the requester's delegated approval authority against the cost centre hierarchy and the purchase category limits for this fiscal year";
  const r = await edit(id, { expected: { d1: 1 }, ops: [{ op: "add_node", diagram: "d1", kind: "process", label: long }] });
  assert.match(r.warnings.join("\n"), /too long to show in full: shorten the label/);
  assert.match(lint(diagram(await read(id), "d1")).join("\n"), /label is too long/);
});

test("an edit on a 100-node diagram, layout and save included, stays well under the 300 ms target", async () => {
  const { id } = (await store.create("Big", "test")) as Json;
  const ops: Json[] = [];
  for (let i = 0; i < 100; i++) ops.push({ op: "add_node", ref: `$n${i}`, diagram: "d1", kind: i % 7 === 3 ? "decision" : "process", label: `Step ${i} of the big flow` });
  for (let i = 1; i < 100; i++) ops.push({ op: "add_edge", from: `$n${Math.floor((i - 1) / 2)}`, to: `$n${i}`, ...(i % 4 === 0 && { label: "yes" }) });
  const built = await edit(id, { expected: { d1: 1 }, ops }); // 199 ops: a batch holds at most 200
  const back: Json[] = [];
  for (let i = 10; i < 100; i += 3) back.push({ op: "add_edge", from: built.refs[`$n${i}`], to: built.refs[`$n${i - 7}`] }); // loops back
  const looped = await edit(id, { expected: { d1: built.versions.d1 }, ops: back });
  const edges = 99 + back.length;
  const times: number[] = [];
  let version = looped.versions.d1 as number;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    const r = await edit(id, { expected: { d1: version }, ops: [{ op: "add_node", diagram: "d1", kind: "process", label: `Late step ${i}` }] });
    times.push(performance.now() - t);
    version = r.versions.d1;
  }
  const median = times.sort((a, b) => a - b)[2];
  console.log(`edit + layout + save, 100+ nodes / ${edges} edges: median ${median.toFixed(0)} ms (${times.map((t) => t.toFixed(0)).join(", ")})`);
  assert.ok(median < 300, `median ${median.toFixed(0)} ms`);
  assert.deepEqual(lint(diagram(await read(id), "d1")), []);
});
