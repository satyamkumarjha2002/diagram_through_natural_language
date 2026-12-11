// The rules that make a page reliable to read, checked by the workspace itself (rules.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectFile } from "../shared/model.ts";
import { applyBatch } from "./ops.ts";
import { findings, gaps, layerProblems, pageProblems } from "./rules.ts";

const empty = (): ProjectFile => ({
  format: 1, name: "Inspections", root: "d1", seq: 1, nextId: 2,
  diagrams: [{ id: "d1", title: "Inspections", direction: "LR", layout: "auto", version: 1, nodes: [], edges: [] }],
});
function build(ops: unknown[], from = empty()): ProjectFile {
  const r = applyBatch(from, { expected: Object.fromEntries(from.diagrams.map((d) => [d.id, d.version])), ops });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.project;
}
const page = (p: ProjectFile, id = "d1") => p.diagrams.find((d) => d.id === id)!;
const keys = (list: { key: string }[]) => list.map((x) => x.key).sort();
const block = (ref: string, kind: string, label: string, more = {}, diagram = "d1") => ({ op: "add_node", ref, diagram, kind, label, description: "Says what it does.", ...more });

/** The overview: Caller → API → Workers → Storage, a map. */
const overview = () =>
  build([
    { op: "update_diagram", id: "d1", type: "map", description: "What the parts are." },
    block("$c", "process", "Caller"),
    block("$a", "process", "Inspection API"),
    block("$w", "process", "Detection workers"),
    block("$s", "process", "Image storage"),
    { op: "add_edge", from: "$c", to: "$a", label: "sends inspection requests to" },
    { op: "add_edge", from: "$a", to: "$w", label: "Later: queues jobs for" },
    { op: "add_edge", from: "$w", to: "$s", label: "reads images from" },
  ]);
// ids: Caller n2, API n3, Workers n4, Storage n5; edges e6, e7, e8.

test("an untyped page is asked only what its arrows mean", () => {
  const p = build([block("$a", "start", "Begin"), block("$b", "decision", "Go on")]);
  assert.deepEqual(keys(pageProblems(page(p))), ["type:d1"]);
});

test("a map shows parts: a journey block or an unlabelled arrow on it is a problem", () => {
  const p = build([block("$t", "start", "Request arrives"), { op: "add_edge", from: "$t", to: "n2" }], overview());
  assert.deepEqual(keys(pageProblems(page(p))), ["map-kind:n9", "map-label:e10"]);
  assert.match(pageProblems(page(p))[0].message, /is a start block on a map: .*Caller \(outside this repo\)/);
  assert.deepEqual(pageProblems(page(overview())), [], "the overview as drawn is fine");
});

test("a page holds 2 to 8 blocks, unless it says it is a dense reference page", () => {
  const one = build([{ op: "update_diagram", id: "d1", type: "flow" }, block("$a", "start", "Begin")]);
  assert.match(pageProblems(page(one)).map((x) => x.message).join("\n"), /d1 has 1 block: a page explains something only with at least 2/);
  const nine = Array.from({ length: 9 }, (_, i) => block(`$n${i}`, "process", `Part ${i}`));
  const big = build([{ op: "update_diagram", id: "d1", type: "map" }, ...nine]);
  assert.match(pageProblems(page(big)).map((x) => x.message).join("\n"), /d1 has 9 blocks: a page shows one level, 2 to 8 blocks.*reference: true/);
  assert.deepEqual(pageProblems(page(build([{ op: "update_diagram", id: "d1", reference: true }], big))), []);
});

test("a flow starts at a trigger, asks its decisions as questions with every outcome labelled, and leaves nothing hanging or unreachable", () => {
  const p = build([
    { op: "update_diagram", id: "d1", type: "flow" },
    block("$a", "process", "Check the request"),
    block("$d", "decision", "Check the budget"),
    block("$y", "end", "Approved"),
    block("$x", "process", "Archive it"),
    block("$z", "process", "Orphan step"),
    { op: "add_edge", from: "$a", to: "$d" },
    { op: "add_edge", from: "$d", to: "$y" },
    { op: "add_edge", from: "$z", to: "$x" },
  ]);
  assert.deepEqual(keys(pageProblems(page(p))), ["dead-end:n5", "outcome-label:e8", "outcomes:n3", "question:n3", "trigger:d1"]);
  const fixed = build(
    [
      block("$s", "start", "Employee sends a request"),
      { op: "add_edge", from: "$s", to: "n2" },
      { op: "update_node", id: "n3", label: "Within budget?" },
      { op: "update_edge", id: "e8", label: "yes" },
      { op: "update_node", id: "n5", kind: "end", label: "Request archived" },
      { op: "add_edge", from: "n3", to: "n5", label: "no" },
    ],
    p,
  );
  assert.deepEqual(keys(pageProblems(page(fixed))), ["unreached:n6"], "once there is a trigger, a block it cannot reach is named");
});

test("a page opened from a block shows each of that block's neighbours as a boundary block, and nothing the page above does not show", () => {
  // Open "Detection workers" (n4): the API leads into it, it leads to storage.
  const opened = build(
    [
      { op: "add_diagram", ref: "$in", title: "Detection workers", type: "flow", description: "What a worker does with a job." },
      { op: "update_node", id: "n4", link: "$in" },
      block("$f", "process", "Fetch the images", {}, "$in"),
      block("$r", "end", "Defects recorded", {}, "$in"),
      { op: "add_edge", from: "$f", to: "$r" },
    ],
    overview(),
  );
  const d = opened.diagrams.at(-1)!.id;
  assert.deepEqual(keys(layerProblems(opened)), [`layer-in:${d}:n3`, `layer-out:${d}:n5`]);
  assert.match(layerProblems(opened)[0].message, /opens n4 "Detection workers" \(on d1\), where "Inspection API" leads into it: add a boundary block of n3/);

  const matched = build(
    [
      { op: "add_node", ref: "$api", diagram: d, kind: "boundary", of: "n3" },
      { op: "add_node", ref: "$st", diagram: d, kind: "boundary", of: "n5" },
      { op: "add_edge", from: "$api", to: "n10", label: "Later: a job arrives" },
      { op: "add_edge", from: "n10", to: "$st", label: "reads images from" },
    ],
    opened,
  );
  assert.deepEqual(layerProblems(matched), []);
  assert.deepEqual(pageProblems(page(matched, d)), [], "the boundary block it comes from is the flow's trigger");
  assert.deepEqual(page(matched, d).nodes.filter((n) => n.kind === "boundary").map((n) => n.label), ["Inspection API", "Image storage"], "labelled after the blocks they stand for");

  // Something new connects inside: the caller is not a neighbour of the workers on the page above.
  const leak = build([{ op: "add_node", ref: "$c", diagram: d, kind: "boundary", of: "n2" }, { op: "add_edge", from: "$c", to: "n10", label: "sends a retry" }], matched);
  assert.deepEqual(keys(layerProblems(leak)), [`layer-extra-in:${d}:n2`]);
  assert.match(layerProblems(leak)[0].message, /add that arrow on d1 too, in the same edit, or remove it here/);
  const told = build([{ op: "add_edge", from: "n2", to: "n4", label: "retries jobs through" }], leak);
  assert.deepEqual(layerProblems(told), [], "drawing it on the page above as well matches the layers again");

  // A page shared by two blocks is a reference, not one block's inside: it is not held to either.
  const shared = build([block("$o", "process", "Other block", { link: d }), { op: "add_edge", from: "$o", to: "n3", label: "calls" }], opened);
  assert.deepEqual(layerProblems(shared), []);
});

test("a boundary block of the page above stands, one level down, for its own block", () => {
  const two = build(
    [
      { op: "add_diagram", ref: "$in", title: "Detection workers", type: "flow" },
      { op: "update_node", id: "n4", link: "$in" },
      { op: "add_node", ref: "$api", diagram: "$in", kind: "boundary", of: "n3" },
      block("$f", "process", "Fetch the images", {}, "$in"),
      { op: "add_edge", from: "$api", to: "$f" },
    ],
    overview(),
  );
  const d = two.diagrams.at(-1)!.id;
  const three = build(
    [
      { op: "add_diagram", ref: "$deep", title: "Fetch the images", type: "flow" },
      { op: "update_node", id: "n11", link: "$deep" },
      { op: "add_node", ref: "$b", diagram: "$deep", kind: "boundary", of: "n3" },
      block("$g", "end", "Images in memory", {}, "$deep"),
      { op: "add_edge", from: "$b", to: "$g" },
    ],
    two,
  );
  const deep = three.diagrams.at(-1)!.id;
  assert.deepEqual(layerProblems(three).filter((x) => x.page === deep), [], `${deep}'s boundary of n3 matches the boundary of n3 on ${d}`);
});

test("with a source, every block and every arrow that claims more than 'then' cites code or says what the code does not show", () => {
  const p = build([{ op: "update_project", source: { root: "C:/repo" } }], overview());
  assert.deepEqual(keys(gaps(p, page(p))), ["evidence:e6", "evidence:e7", "evidence:e8", "evidence:n2", "evidence:n3", "evidence:n4", "evidence:n5"]);
  const cited = build(
    [
      { op: "update_node", id: "n2", unknown: "Who calls the API is not in this repo" },
      ...["n3", "n4", "n5"].map((id) => ({ op: "update_node", id, evidence: [{ file: "app.py" }] })),
      ...["e6", "e7", "e8"].map((id) => ({ op: "update_edge", id, evidence: [{ file: "app.py", lines: [1, 2] }] })),
    ],
    p,
  );
  assert.deepEqual(gaps(cited, page(cited)), []);
  assert.deepEqual(keys(gaps(overview(), page(overview()))), [], "a new design needs no citations");
  const bare = build([{ op: "update_diagram", id: "d1", type: "map" }]);
  assert.deepEqual(keys(gaps(bare, page(bare))), ["purpose:d1"], "a page is asked for its purpose");
});

test("findings: a description naming a block no arrow reaches, an arrow carrying both directions, two blocks of one name", () => {
  const p = build(
    [
      { op: "update_node", id: "n5", description: "Holds the images. The Inspection API resumes the job when a batch lands here." },
      { op: "update_edge", id: "e8", label: "sends images, gets results back" },
      block("$dup", "process", "Caller"),
    ],
    overview(),
  );
  assert.deepEqual(keys(findings(page(p))), ["mentions:n5:n3", "same-label:n2:n9", "two-way:e8"]);
});

