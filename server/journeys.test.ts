// Structure and behaviour, joined: maps name the parts, and every step of a journey names the part that performs it
// (by). The format, the edit ops, the worked-out views (who performs a step, what a part performs, which journeys
// exist) and the hints an agent gets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkProject, doer, fingerprint, journeys, pagePart, parseProject, performs, serialize } from "../shared/model.ts";
import type { ProjectFile } from "../shared/model.ts";
import { applyBatch } from "./ops.ts";
import type { Applied, Fail } from "./ops.ts";
import { allProblems, gaps, layerProblems, pageProblems, problemsOf, rootProblems } from "./rules.ts";

const empty = (): ProjectFile => ({
  format: 1, name: "Aisha", root: "d1", seq: 1, nextId: 2,
  diagrams: [{ id: "d1", title: "Aisha", direction: "LR", layout: "auto", version: 1, nodes: [], edges: [] }],
});
const versions = (p: ProjectFile) => Object.fromEntries(p.diagrams.map((d) => [d.id, d.version]));
function run(p: ProjectFile, ops: unknown[]): Applied {
  const r = applyBatch(p, { expected: versions(p), ops });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r;
}
function refused(p: ProjectFile, ops: unknown[]): Fail {
  const r = applyBatch(p, { expected: versions(p), ops });
  assert.ok(!r.ok, "the batch should have been refused");
  return r;
}
const block = (ref: string, diagram: string, kind: string, label: string, more = {}) => ({ op: "add_node", ref, diagram, kind, label, description: "Says what it does.", ...more });
const page = (p: ProjectFile, id: string) => p.diagrams.find((d) => d.id === id)!;
const keys = (list: { key: string }[]) => list.map((x) => x.key).sort();

/**
 * The constra-ai shape, small: a context map; the service's map of parts inside its block; and the defect check, a
 * journey inside Defect detection whose steps each name their part. Returns the project and the ids by name.
 */
function aisha() {
  const r = run(empty(), [
    { op: "update_diagram", id: "d1", type: "map", description: "Who uses the service and what it talks to." },
    block("$constra", "d1", "process", "Constra"),
    block("$aisha", "d1", "process", "Aisha service"),
    block("$gemini", "d1", "process", "Gemini"),
    { op: "add_edge", from: "$constra", to: "$aisha", label: "sends tours to" },
    { op: "add_edge", from: "$aisha", to: "$gemini", label: "asks to find defects" },
    // Inside the service: its parts, with its two neighbours as boundary blocks.
    { op: "add_diagram", ref: "$parts", title: "Aisha service", type: "map", description: "The parts of the service." },
    { op: "update_node", id: "$aisha", link: "$parts" },
    { op: "add_node", ref: "$bc", diagram: "$parts", kind: "boundary", of: "$constra" },
    { op: "add_node", ref: "$bg", diagram: "$parts", kind: "boundary", of: "$gemini" },
    block("$defects", "$parts", "process", "Defect detection"),
    block("$queue", "$parts", "process", "Task queue"),
    block("$client", "$parts", "process", "Gemini client"),
    { op: "add_edge", from: "$bc", to: "$defects", label: "sends tours to" },
    { op: "add_edge", from: "$defects", to: "$queue", label: "queues checks on" },
    { op: "add_edge", from: "$queue", to: "$defects", label: "Later: delivers checks to" },
    { op: "add_edge", from: "$defects", to: "$client", label: "asks to find defects" },
    { op: "add_edge", from: "$client", to: "$bg", label: "calls" },
    // The journey inside Defect detection: its neighbours appear as the steps they perform, not as boundary blocks.
    { op: "add_diagram", ref: "$check", title: "How a defect check runs", type: "flow", description: "From a tour to the defects found." },
    { op: "update_node", id: "$defects", link: "$check" },
    block("$sent", "$check", "start", "Constra sends a tour", { by: "$constra" }),
    block("$enqueue", "$check", "process", "Queue the defect check", { by: "$defects" }),
    block("$deliver", "$check", "process", "Deliver the check later", { by: "$queue" }),
    block("$find", "$check", "process", "Find defects in the photos", { by: "$client" }),
    block("$any", "$check", "decision", "Any defects?", { by: "$defects" }),
    block("$found", "$check", "end", "Defects recorded"),
    block("$none", "$check", "end", "Nothing to report"),
    { op: "add_edge", from: "$sent", to: "$enqueue" },
    { op: "add_edge", from: "$enqueue", to: "$deliver" },
    { op: "add_edge", from: "$deliver", to: "$find", label: "Later: the queue delivers the check" },
    { op: "add_edge", from: "$find", to: "$any" },
    { op: "add_edge", from: "$any", to: "$found", label: "yes" },
    { op: "add_edge", from: "$any", to: "$none", label: "no" },
  ]);
  return { p: r.project, id: r.refs };
}

test("a step names the part that performs it; the file keeps it and older files read and write back unchanged", () => {
  const { p, id } = aisha();
  const saved = checkProject(p); // what the store writes: the schema's key order
  assert.ok(saved.ok, saved.ok ? "" : saved.problems.join("\n"));
  const text = serialize(saved.project);
  assert.ok(text.includes(`"by": "${id.$client}"`));
  const again = parseProject(text);
  assert.ok(again.ok, again.ok ? "" : again.problems.join("\n"));
  assert.equal(serialize(again.project), text, "a file with by round-trips byte for byte");
  const old = empty();
  const read = checkProject(structuredClone(old));
  assert.ok(read.ok);
  assert.equal(serialize(read.project), serialize(old), "a file from before by gains nothing");
  assert.ok(!serialize(read.project).includes('"by"'));
});

test("only a step names a performer, and only a part can be one: a process block on another page, a map", () => {
  const { p, id } = aisha();
  const why = (ops: unknown[]) => refused(p, ops).message;
  assert.match(why([{ op: "update_node", id: id.$found, by: id.$defects }]), /only start, process and decision blocks have by .*not a end/);
  assert.match(why([{ op: "add_diagram", ref: "$f", title: "Another flow", type: "flow" }, block("$x", "$f", "process", "A step elsewhere"), { op: "update_node", id: id.$find, by: "$x" }]), /by n\d+ is on d\d+, which is not a map/);
  assert.match(why([{ op: "update_node", id: id.$find, by: id.$enqueue }]), /is on the same page/);
  assert.match(why([{ op: "update_node", id: id.$find, by: id.$bg }]), /is a boundary block: by names a part/);
  assert.match(why([{ op: "update_node", id: id.$find, by: "n999" }]), /by n999 does not exist/);
  assert.match(why([{ op: "update_node", id: id.$defects, by: id.$queue }]), /is on the same page/);
  // A map whose parts steps name stays a map until those steps name another part.
  assert.match(why([{ op: "update_diagram", id: id.$parts, type: "flow" }]), /which is not a map/);
  assert.match(why([{ op: "update_node", id: id.$client, kind: "decision" }]), /is a decision block: by names a part/);
  const cleared = run(p, [{ op: "update_node", id: id.$find, by: null }]).project;
  assert.equal(cleared.diagrams.flatMap((d) => d.nodes).find((n) => n.id === id.$find)!.by, undefined, "null clears it");
});

test("removing a part never fails for the steps it performs: they lose their performer, are told, and their page reads as changed", () => {
  const { p, id } = aisha();
  const before = fingerprint(page(p, id.$check));
  const r = run(p, [{ op: "remove_node", id: id.$client }]);
  assert.equal(r.project.diagrams.flatMap((d) => d.nodes).find((n) => n.id === id.$find)!.by, undefined);
  assert.ok(r.warnings.some((w) => w.includes(`${id.$find} "Find defects in the photos"`) && w.includes("no longer says which part performs it")), r.warnings.join("\n"));
  assert.ok(r.changed.includes(id.$check), "the journey is one of the pages the change touched");
  assert.notEqual(fingerprint(page(r.project, id.$check)), before, "what the journey says changed, so a confirmed page becomes a draft");
  // Removing the whole map (after unlinking it) clears every performer on it and keeps the one on the context map.
  const gone = run(p, [{ op: "update_node", id: id.$aisha, link: null }, { op: "remove_diagram", id: id.$parts }]).project;
  const left = page(gone, id.$check).nodes.filter((n) => n.by).map((n) => [n.label, n.by]);
  assert.deepEqual(left, [["Constra sends a tour", id.$constra]]);
});

test("worked out, never stored: who performs a step, what a part performs, the part a page opens, and the journeys", () => {
  const { p, id } = aisha();
  const step = page(p, id.$check).nodes.find((n) => n.id === id.$find)!;
  assert.deepEqual([doer(p, step)?.part.label, doer(p, step)?.page.id], ["Gemini client", id.$parts]);
  assert.equal(doer(p, page(p, id.$check).nodes.find((n) => n.id === id.$found)!), undefined, "an end names no performer");
  assert.deepEqual(performs(p, id.$client), [{ node: id.$find, label: "Find defects in the photos", diagram: id.$check, title: "How a defect check runs" }]);
  assert.deepEqual(performs(p, id.$defects).map((s) => s.label), ["Queue the defect check", "Any defects?"]);
  assert.equal(pagePart(p, id.$check)?.id, id.$defects);
  assert.equal(pagePart(p, id.$parts)?.id, id.$aisha);
  assert.equal(pagePart(p, "d1"), undefined, "the root opens no part");
  assert.deepEqual(journeys(p), [{ diagram: id.$check, title: "How a defect check runs", part: id.$defects, label: "Defect detection" }], "the map of parts is not a journey");
  // A page shared by two parts belongs to neither.
  const shared = run(p, [{ op: "update_node", id: id.$queue, link: id.$check }]).project;
  assert.equal(pagePart(shared, id.$check), undefined);
  assert.deepEqual(journeys(shared), []);
});

test("the drawn shape satisfies every check: a step performed by a neighbour stands for that neighbour on the journey", () => {
  const { p, id } = aisha();
  assert.deepEqual(keys(allProblems(p)), []);
  assert.deepEqual(keys(gaps(p, page(p, id.$check))), []);
  // Without its performer, the queue no longer shows on the journey, in either direction, and the step is asked for one.
  const bare = run(p, [{ op: "update_node", id: id.$deliver, by: null }]).project;
  assert.deepEqual(keys(layerProblems(bare)), [`layer-in:${id.$check}:${id.$queue}`, `layer-out:${id.$check}:${id.$queue}`]);
  assert.match(layerProblems(bare)[0].message, /or a step n\d+ performs, by, leading into the page/);
  assert.deepEqual(keys(gaps(bare, page(bare, id.$check))), [`by:${id.$deliver}`]);
  assert.match(gaps(bare, page(bare, id.$check))[0].message, new RegExp(`does not say which part performs it: give by, .*the part this page opens is ${id.$defects} "Defect detection"`));
});

test("a journey uses only relationships its map shows: a step performed by a part that is no neighbour is noticed", () => {
  const { p, id } = aisha();
  // Gemini is reached through the Gemini client; Defect detection has no arrow to Gemini itself.
  const far = run(p, [{ op: "update_node", id: id.$find, by: id.$gemini }]).project;
  const found = problemsOf(far, page(far, id.$check));
  assert.deepEqual(keys(found), [`layer-by:${id.$check}:${id.$find}`, `layer-out:${id.$check}:${id.$client}`]);
  assert.match(found.find((x) => x.key.startsWith("layer-by"))!.message, /performed by "Gemini" .* has no arrow to or from it: add that relationship/);
});

test("a performer means nothing on a map, and the hint for a missing one waits until the project draws its parts on maps", () => {
  const { p, id } = aisha();
  const odd = page(p, id.$parts);
  odd.nodes.find((n) => n.id === id.$queue)!.by = id.$constra; // valid in the file, meaningless on a map
  assert.deepEqual(keys(pageProblems(odd)), [`map-by:${id.$queue}`]);
  // A flow in a project with no maps (every project drawn before parts existed) is not asked for performers.
  const flow = run(empty(), [
    { op: "update_diagram", id: "d1", type: "flow", description: "What happens to a request?" },
    block("$s", "d1", "start", "A request arrives"),
    block("$a", "d1", "process", "Check the request"),
    block("$e", "d1", "end", "Request answered"),
    { op: "add_edge", from: "$s", to: "$a" },
    { op: "add_edge", from: "$a", to: "$e" },
  ]).project;
  assert.deepEqual(keys(gaps(flow, page(flow, "d1"))), []);
  assert.deepEqual(keys(allProblems(flow)), []);
});

test("the root stays the context: a dense root, or a flow root beside maps of parts, is noticed", () => {
  const { p } = aisha();
  assert.deepEqual(rootProblems(p), []);
  const dense = run(p, [{ op: "update_diagram", id: "d1", reference: true }]).project;
  assert.deepEqual(keys(rootProblems(dense)), ["root-dense:d1"]);
  assert.match(rootProblems(dense)[0].message, /make it the context \(type "map": the system as one block/);
  // A flow root next to a map of parts: the journey belongs inside the part that runs it.
  const mixed = run(empty(), [
    { op: "update_diagram", id: "d1", type: "flow", description: "Steps." },
    block("$s", "d1", "start", "A tour arrives"),
    block("$a", "d1", "process", "Check the tour"),
    { op: "add_edge", from: "$s", to: "$a" },
    { op: "add_diagram", ref: "$m", title: "Parts", type: "map" },
    block("$x", "$m", "process", "Defect detection"),
    { op: "update_node", id: "$a", link: "$m" },
  ]).project;
  assert.deepEqual(keys(rootProblems(mixed)), ["root-flow:d1"]);
});
