import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBatch } from "./ops.ts";
import type { Fail } from "./ops.ts";
import { checkProject, usedIn } from "../shared/model.ts";
import type { ProjectFile } from "../shared/model.ts";

const empty = (): ProjectFile => ({
  format: 1, name: "Procurement", root: "d1", seq: 1, nextId: 2,
  diagrams: [{ id: "d1", title: "Purchase Order", direction: "LR", layout: "auto", version: 1, nodes: [], edges: [] }],
});
const versionsOf = (p: ProjectFile) => Object.fromEntries(p.diagrams.map((d) => [d.id, d.version]));

/** A batch that must succeed; its project must pass the same check as a file load. */
const run = (p: ProjectFile, ops: unknown[], expected: Record<string, number> = versionsOf(p)) => {
  const r = applyBatch(p, { expected, ops });
  assert.ok(r.ok, r.ok ? "" : `${r.code}: ${r.message}`);
  const c = checkProject(r.project);
  assert.ok(c.ok, c.ok ? "" : c.problems.join("\n"));
  return r;
};
/** A batch that must fail and leave the project exactly as it was. */
const failed = (p: ProjectFile, ops: unknown[], expected: Record<string, number> = versionsOf(p)): Fail => {
  const before = structuredClone(p);
  const r = applyBatch(p, { expected, ops });
  assert.ok(!r.ok, "the batch should have failed");
  assert.deepEqual(p, before, "a failed batch must not touch the project");
  return r;
};

/** Purchase Order whose "Validate budget" block opens Budget Validation (d2), shared with Change Order and Work Order. */
const procurement = () =>
  run(empty(), [
    { op: "add_diagram", ref: "$bv", title: "Budget Validation" },
    { op: "add_diagram", ref: "$co", title: "Change Order" },
    { op: "add_diagram", ref: "$wo", title: "Work Order" },
    { op: "add_node", ref: "$s", diagram: "d1", kind: "start", label: "Start" },
    { op: "add_node", ref: "$b", diagram: "d1", kind: "process", label: "Validate budget", link: "$bv" },
    { op: "add_node", ref: "$e", diagram: "d1", kind: "end", label: "Approved" },
    { op: "add_edge", from: "$s", to: "$b" },
    { op: "add_edge", from: "$b", to: "$e", label: "ok" },
    { op: "add_node", ref: "$cob", diagram: "d1", kind: "process", label: "Change order", link: "$co" },
    { op: "add_node", ref: "$wob", diagram: "d1", kind: "process", label: "Work order", link: "$wo" },
    { op: "add_node", diagram: "$co", kind: "process", label: "Validate budget", link: "$bv" },
    { op: "add_node", diagram: "$wo", kind: "process", label: "Validate budget", link: "$bv" },
    { op: "add_node", ref: "$check", diagram: "$bv", kind: "decision", label: "Within budget?" },
  ]);
const nodeOf = (p: ProjectFile, id: string) => p.diagrams.flatMap((d) => d.nodes).find((n) => n.id === id)!;

test("a batch builds a linked, shared flow; $refs name the new items", () => {
  const r = procurement();
  assert.deepEqual(r.refs, { $bv: "d2", $co: "d3", $wo: "d4", $s: "n5", $b: "n6", $e: "n7", $cob: "n10", $wob: "n11", $check: "n14" });
  assert.equal(r.project.seq, 2);
  assert.equal(r.project.nextId, 15);
  assert.deepEqual(r.project.diagrams.map((d) => d.version), [2, 2, 2, 2]);
  assert.deepEqual(usedIn(r.project, "d2").map((u) => u.node), ["n6", "n12", "n13"]);
  assert.deepEqual(r.detached, []);
  assert.match(r.summary, /Purchase Order \(d1\): \+5 nodes \+2 edges/);
  assert.match(r.summary, /Budget Validation \(d2\): new \+1 node/);
});

test("a page's type is set when it is added or updated, cleared with null, and anything else is refused", () => {
  const r = run(empty(), [{ op: "add_diagram", ref: "$m", title: "Parts", type: "map" }, { op: "update_diagram", id: "d1", type: "flow" }]);
  assert.deepEqual(r.project.diagrams.map((d) => d.type), ["flow", "map"]);
  const cleared = run(r.project, [{ op: "update_diagram", id: "d1", type: null }, { op: "update_diagram", id: "d2", title: "The parts" }]);
  assert.deepEqual(cleared.project.diagrams.map((d) => [d.title, d.type]), [["Purchase Order", undefined], ["The parts", "map"]]);
  assert.ok(!("type" in cleared.project.diagrams[0]), "cleared means absent, as in an older file");
  assert.match(failed(empty(), [{ op: "update_diagram", id: "d1", type: "tree" }]).message, /type/);
});

test("the caller's project is never modified, even by a successful batch", () => {
  const { project } = procurement();
  const before = structuredClone(project);
  run(project, [
    { op: "update_node", id: "n6", label: "Check budget" },
    { op: "remove_node", id: "n14" },
    { op: "update_diagram", id: "d2", title: "BV" },
  ]);
  assert.deepEqual(project, before);
});

test("an undefined or doubly defined $ref fails the batch, naming the op", () => {
  assert.match(failed(empty(), [{ op: "add_edge", from: "$a", to: "$b" }]).message, /^ops\[0\] \(add_edge\): \$a is not defined/);
  const twice = [{ op: "add_diagram", ref: "$x", title: "A" }, { op: "add_diagram", ref: "$x", title: "B" }];
  assert.match(failed(empty(), twice).message, /^ops\[1\] .*\$x is defined twice/);
});

test("the first failing op cancels the whole batch", () => {
  const { project } = procurement();
  const r = failed(project, [
    { op: "update_node", id: "n5", label: "Begin" },
    { op: "add_node", diagram: "d1", kind: "process", label: "Notify" },
    { op: "add_edge", from: "n5", to: "n7" },
    { op: "remove_edge", id: "e9" },
    { op: "update_diagram", id: "d1", title: "PO" },
    { op: "update_node", id: "n99", label: "nope" },
  ]);
  assert.equal(r.code, "NOT_FOUND");
  assert.match(r.message, /^ops\[5\] \(update_node\): node n99 does not exist\. Nothing was saved\.$/);
});

test("read before write: a changed diagram needs the version that was read; a stale one is a CONFLICT", () => {
  const { project } = procurement();
  const rename = [{ op: "update_node", id: "n5", label: "Begin" }];
  const missing = failed(project, [{ op: "update_node", id: "n14", label: "x" }], { d1: 2 });
  assert.equal(missing.code, "INVALID");
  assert.match(missing.message, /this changes d2: read it first/);
  const stale = failed(project, rename, { d1: 1 });
  assert.equal(stale.code, "CONFLICT");
  assert.deepEqual(stale.stale, [{ diagram: "d1", expected: 1, current: 2 }]);
  assert.equal(failed(project, rename, { d1: 2, d2: 1 }).code, "CONFLICT", "a stale read is a conflict even if the batch does not change it");
  assert.match(failed(project, rename, { d1: 2, d77: 1 }).message, /d77 no longer exists/);
  const fresh = run(project, [{ op: "add_diagram", ref: "$n", title: "New" }, { op: "add_node", diagram: "$n", kind: "start", label: "S" }], {});
  assert.deepEqual(fresh.detached, ["d15"], "a new diagram no block links to is reported");
});

test("removing a block keeps its internal diagram and reports what the root no longer reaches", () => {
  const { project } = procurement();
  const r = run(project, [{ op: "remove_node", id: "n10" }]);
  assert.ok(r.project.diagrams.some((d) => d.id === "d3"));
  assert.deepEqual(r.detached, ["d3"]);
  assert.deepEqual(r.diagrams.find((c) => c.id === "d1")?.removed, ["n10"]);
});

test("the root and linked diagrams cannot be removed; unlinking and removing in one batch works", () => {
  const { project } = procurement();
  assert.equal(failed(project, [{ op: "remove_diagram", id: "d1" }]).code, "IN_USE");
  const shared = failed(project, [{ op: "remove_diagram", id: "d2" }]);
  assert.equal(shared.code, "IN_USE");
  assert.match(shared.message, /n6 "Validate budget" in d1, n12 "Validate budget" in d3, n13 "Validate budget" in d4/);
  const r = run(project, [
    { op: "update_node", id: "n6", link: null },
    { op: "update_node", id: "n12", link: null },
    { op: "update_node", id: "n13", link: null },
    { op: "remove_diagram", id: "d2" },
  ]);
  assert.ok(!r.project.diagrams.some((d) => d.id === "d2"));
  assert.equal(r.diagrams.find((c) => c.id === "d2")?.status, "removed");
  assert.equal(nodeOf(r.project, "n6").link, undefined);
});

test("a shared diagram survives the removal of one of its parents", () => {
  const { project } = procurement();
  const r = run(project, [{ op: "remove_node", id: "n12" }]);
  assert.deepEqual(usedIn(r.project, "d2").map((u) => u.node), ["n6", "n13"]);
  assert.deepEqual(r.detached, []);
});

test("weak refs to removed items are dropped and reported; that side effect needs no version", () => {
  const { project } = procurement();
  const withRefs = run(project, [{ op: "update_node", id: "n7", refs: ["d3", "n14", "d3"] }]).project;
  assert.deepEqual(nodeOf(withRefs, "n7").refs, ["d3", "n14"], "duplicates are dropped");
  const r = run(withRefs, [{ op: "remove_node", id: "n14" }], { d2: versionsOf(withRefs).d2 });
  assert.deepEqual(nodeOf(r.project, "n7").refs, ["d3"]);
  assert.match(r.warnings.join("\n"), /n7 in d1 no longer refers to n14/);
  assert.deepEqual(r.diagrams.find((c) => c.id === "d1")?.updated, ["n7"]);
  const gone = run(r.project, [{ op: "update_node", id: "n10", link: null }, { op: "remove_diagram", id: "d3" }]);
  assert.equal(nodeOf(gone.project, "n7").refs, undefined, "the last ref removed removes the field");
});

test("ids are never reused, not even after a removal", () => {
  const { project } = procurement();
  const removed = run(project, [{ op: "remove_node", id: "n14" }]).project;
  const r = run(removed, [{ op: "add_node", ref: "$x", diagram: "d2", kind: "process", label: "Again" }]);
  assert.equal(r.refs.$x, "n15");
});

test("set_root grows the hierarchy upward", () => {
  const { project } = procurement();
  const r = run(project, [
    { op: "add_diagram", ref: "$top", title: "Procurement" },
    { op: "add_node", diagram: "$top", kind: "process", label: "Purchase order", link: "d1" },
    { op: "set_root", id: "$top" },
  ]);
  assert.equal(r.project.root, "d15");
  assert.deepEqual(r.detached, []);
  assert.match(r.summary, /root is now d15/);
});

test("a node changing group, or losing it, stays where it is on screen", () => {
  const { project } = procurement();
  const grouped = run(project, [
    { op: "add_node", ref: "$g", diagram: "d1", kind: "group", label: "Approval", x: 300, y: 100 },
    { op: "update_node", id: "n7", x: 350, y: 180 },
    { op: "update_node", id: "n7", group: "$g" },
  ]);
  const n7 = nodeOf(grouped.project, "n7");
  assert.deepEqual([n7.x, n7.y], [50, 80], "relative to the group");
  assert.equal(grouped.project.diagrams[0].layout, "manual");
  const ungrouped = run(grouped.project, [{ op: "remove_node", id: grouped.refs.$g }]);
  const after = nodeOf(ungrouped.project, "n7");
  assert.deepEqual([after.x, after.y, after.group], [350, 180, undefined]);
});

test("a node may change kind, but not to or from group, and never into an invalid state", () => {
  const { project } = procurement();
  assert.equal(nodeOf(run(project, [{ op: "update_node", id: "n6", kind: "decision" }]).project, "n6").link, "d2");
  assert.match(failed(project, [{ op: "update_node", id: "n6", kind: "group" }]).message, /cannot change kind to or from group/);
  assert.match(failed(project, [{ op: "update_node", id: "n6", kind: "note" }]).message, /^ops\[0\] .*only process and decision/);
});

test("explicit positions make a diagram manual; arrange must be told to discard them", () => {
  const { project } = procurement();
  assert.equal(project.diagrams[0].layout, "auto");
  const manual = run(project, [{ op: "update_node", id: "n5", x: 10, y: 20 }]).project;
  assert.equal(manual.diagrams[0].layout, "manual");
  assert.match(failed(manual, [{ op: "arrange", diagram: "d1" }]).message, /discard_manual: true/);
  assert.equal(run(manual, [{ op: "arrange", diagram: "d1", discard_manual: true }]).project.diagrams[0].layout, "auto");
});

test("bad input is refused with the op and the reason", () => {
  const { project } = procurement();
  assert.match(failed(project, [{ op: "add_edge", from: "n5", to: "n14" }]).message, /n14 is in d2, not d1/);
  assert.match(failed(project, [{ op: "add_edge", from: "n5", to: "n5" }]).message, /to itself/);
  assert.match(failed(project, [{ op: "update_node", id: "n6", link: "d1" }]).message, /own diagram/);
  assert.match(failed(project, [{ op: "update_node", id: "n6", group: "n7" }]).message, /group n7 is not a group/);
  assert.match(failed(project, [{ op: "add_node", diagram: "d1", kind: "box", label: "x" }]).message, /ops\[0\]\.kind/);
  assert.match(failed(project, [{ op: "update_node", id: "n5", lable: "x" }]).message, /lable/);
  assert.match(failed(project, [{ op: "remove_edge", id: "n5" }]).message, /edge n5 does not exist/);
  assert.equal(failed(project, Array(201).fill({ op: "remove_edge", id: "e8" })).code, "INVALID");
});

test("a boundary block takes its label from the block it stands for, keeps it after a rename, and goes when that block goes", () => {
  const p = procurement().project;
  // Budget Validation (d2) is opened from "Validate budget" (n6) on d1, where Start (n5) leads into it.
  const r = run(p, [{ op: "add_node", ref: "$in", diagram: "d2", kind: "boundary", of: "n5" }, { op: "add_edge", from: "$in", to: "n14" }]);
  const b = r.refs.$in;
  assert.equal(nodeOf(r.project, b).label, "Start");
  const renamed = run(r.project, [{ op: "update_node", id: "n5", label: "Order placed" }], { d1: r.project.diagrams[0].version });
  assert.equal(nodeOf(renamed.project, b).label, "Order placed", "a rename on the page above reaches the boundary block, as a side effect needing no version");
  assert.ok(renamed.diagrams.some((c) => c.id === "d2" && c.updated.includes(b)));
  const gone = run(renamed.project, [{ op: "remove_node", id: "n5" }], { d1: renamed.project.diagrams[0].version });
  assert.equal(gone.project.diagrams.find((d) => d.id === "d2")!.nodes.some((n) => n.id === b), false);
  assert.equal(gone.project.diagrams.find((d) => d.id === "d2")!.edges.length, 0, "its arrows go with it");
  assert.match(gone.warnings.join("\n"), new RegExp(`${b} in d2 stood for n5, which is gone, so it was removed with its arrows`));
});

test("only a boundary block may leave out its label, and none changes kind to or from boundary", () => {
  const p = procurement().project;
  assert.match(failed(p, [{ op: "add_node", diagram: "d1", kind: "process" }]).message, /label is required/);
  assert.match(failed(p, [{ op: "add_node", diagram: "d2", kind: "boundary" }]).message, /a boundary block needs of/);
  assert.match(failed(p, [{ op: "update_node", id: "n14", kind: "boundary" }]).message, /cannot change kind to or from boundary/);
});

test("a review is recorded only by the workspace itself, never by a batch from outside", () => {
  const p = procurement().project;
  const review = { fingerprint: "x", walkthrough: "y" };
  assert.match(failed(p, [{ op: "set_review", id: "d2", review }]).message, /ops\[0\]\.op: Invalid discriminator/);
  const r = applyBatch(p, { expected: { d2: 2 }, ops: [{ op: "set_review", id: "d2", review }] }, true);
  assert.ok(r.ok && r.project.diagrams.find((d) => d.id === "d2")!.review?.walkthrough === "y");
});
