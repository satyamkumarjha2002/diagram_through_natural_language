// Layout through the store, as agents and the UI trigger it: auto diagrams laid out whole and tidily, hand-placed
// ones never moved, groups holding their children, and the time an edit with layout takes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { nodeSize } from "../shared/model.ts";
import type { Diagram, Id, ProjectFile } from "../shared/model.ts";
import { layoutAll, lint } from "./layout.ts";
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
