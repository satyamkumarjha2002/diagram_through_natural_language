import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProject, fingerprint, fullId, locate, outline, parseFullId, parseProject, paths, reviewState, search, serialize, usedIn } from "./model.ts";
import type { Check, Id, Node, Outline, ProjectFile } from "./model.ts";

/** A small valid project using every kind of field: link, refs, group, sizes, lists, meta. */
const sample = (): ProjectFile => ({
  format: 1, name: "Procurement", root: "d1", seq: 3, nextId: 20,
  diagrams: [
    {
      id: "d1", title: "Purchase Order", direction: "LR", layout: "auto", version: 3,
      nodes: [
        { id: "n2", kind: "start", label: "Start", x: 0, y: 0 },
        { id: "n3", kind: "process", label: "Validate budget", x: 200, y: 0, link: "d4", refs: ["d4", "n9"], rules: ["amount ≤ remaining budget"], meta: { owner: "finance" } },
        { id: "n5", kind: "group", label: "Approval", x: 400, y: 0, w: 400, h: 240 },
        { id: "n6", kind: "decision", label: "Approved?", x: 16, y: 32, group: "n5" },
        { id: "n10", kind: "end", label: "Done", x: 900, y: 0 },
      ],
      edges: [
        { id: "e7", from: "n2", to: "n3" },
        { id: "e8", from: "n3", to: "n6", label: "within budget" },
        { id: "e11", from: "n6", to: "n10", label: "yes" },
      ],
    },
    {
      id: "d4", title: "Budget Validation", direction: "TB", layout: "manual", version: 2,
      nodes: [{ id: "n9", kind: "note", label: "Checks the remaining budget", x: 5, y: 5 }], edges: [],
    },
  ],
});

const valid = (r: Check) => {
  assert.ok(r.ok, r.ok ? "" : r.problems.join("\n"));
  return r.project;
};

test("the sample project is valid", () => {
  valid(checkProject(sample()));
});

test("a page's type is optional: a file without it saves back unchanged, one with it keeps it", () => {
  const typed = sample();
  typed.diagrams[0].type = "flow";
  typed.diagrams[1].type = "map";
  const text = serialize(valid(checkProject(typed)));
  assert.ok(text.includes('"type": "flow"') && text.includes('"type": "map"'));
  assert.equal(serialize(valid(parseProject(text))), text);
  assert.ok(!serialize(valid(checkProject(sample()))).includes('"type"'), "older files gain no field");
});

test("a saved file loads and saves back byte for byte, whatever key order it was built in", () => {
  const text = serialize(valid(checkProject(sample())));
  assert.equal(serialize(valid(parseProject(text))), text);
  assert.equal(serialize(valid(parseProject(`﻿${text}`))), text, "a byte-order mark is ignored");
  const shuffled = sample();
  shuffled.diagrams[0].nodes[1] = Object.fromEntries(Object.entries(shuffled.diagrams[0].nodes[1]).reverse()) as Node;
  assert.equal(serialize(valid(checkProject(shuffled))), text);
});

const broken: [string, (p: ProjectFile) => void, RegExp][] = [
  ["unknown field (a typo)", (p) => Object.assign(p.diagrams[0].nodes[0], { lable: "x" }), /Unrecognized key.*lable/],
  ["file from a newer version", (p) => Object.assign(p, { format: 2 }), /newer version/],
  ["unknown page type", (p) => Object.assign(p.diagrams[0], { type: "tree" }), /diagrams\[0\]\.type/],
  ["malformed id", (p) => (p.diagrams[0].nodes[0].id = "node2"), /expected an id like n12/],
  ["label too long", (p) => (p.diagrams[0].nodes[0].label = "x".repeat(201)), /nodes\[0\]\.label/],
  ["duplicate id", (p) => (p.diagrams[1].nodes[0].id = "n2"), /duplicate id n2/],
  ["nextId not above every id", (p) => (p.nextId = 11), /nextId 11 must be greater/],
  ["missing root", (p) => (p.root = "d99"), /root d99 does not exist/],
  ["version newer than seq", (p) => (p.diagrams[0].version = 4), /newer than the project seq/],
  ["edge to a missing node", (p) => (p.diagrams[0].edges[0].to = "n99"), /n99 is not a node in d1/],
  ["edge to another diagram", (p) => (p.diagrams[0].edges[0].to = "n9"), /n9 is not a node in d1/],
  ["edge to a group", (p) => (p.diagrams[0].edges[0].to = "n5"), /cannot connect to a group/],
  ["edge from a node to itself", (p) => (p.diagrams[0].edges[0].to = "n2"), /to itself/],
  ["link on a note", (p) => (p.diagrams[1].nodes[0].link = "d1"), /only process and decision/],
  ["link to a missing diagram", (p) => (p.diagrams[0].nodes[1].link = "d99"), /link d99 does not exist/],
  ["link to its own diagram", (p) => (p.diagrams[0].nodes[1].link = "d1"), /own diagram/],
  ["group that is not a group", (p) => (p.diagrams[0].nodes[3].group = "n3"), /group n3 is not a group in d1/],
  ["nested group", (p) => (p.diagrams[0].nodes[2].group = "n5"), /groups cannot be nested/],
  ["ref to nothing", (p) => (p.diagrams[0].nodes[1].refs = ["n99"]), /ref n99 does not exist/],
  ["size on a non-group", (p) => (p.diagrams[0].nodes[0].w = 10), /only groups have w and h/],
  ["group without size", (p) => delete p.diagrams[0].nodes[2].w, /a group needs w and h/],
  ["boundary without of", (p) => p.diagrams[1].nodes.push({ id: "n12", kind: "boundary", label: "Validate budget", x: 0, y: 0 }), /a boundary block needs of/],
  ["boundary of a block on its own page", (p) => p.diagrams[1].nodes.push({ id: "n12", kind: "boundary", label: "Checks", x: 0, y: 0, of: "n9" }), /of n9 is not a block on another page/],
  ["boundary of a group", (p) => p.diagrams[1].nodes.push({ id: "n12", kind: "boundary", label: "Approval", x: 0, y: 0, of: "n5" }), /must be an ordinary block, not a group/],
  ["of on an ordinary block", (p) => (p.diagrams[1].nodes[0].of = "n3"), /only a boundary block has of/],
  ["evidence without a file", (p) => (p.diagrams[0].nodes[1].evidence = [{ lines: [1, 2] } as never]), /evidence\[0\]\.file/],
  ["a source that is not a path", (p) => Object.assign(p, { source: { revision: "abc1234" } }), /source\.root/],
];
for (const [name, breakIt, message] of broken)
  test(`rejects: ${name}`, () => {
    const p = sample();
    breakIt(p);
    const r = checkProject(p);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.problems.join("\n"), message);
  });

test("rejects a file that is not JSON", () => {
  const r = parseProject("{ not json");
  assert.ok(!r.ok && /not valid JSON/.test(r.problems[0]));
});

/** Diagrams whose only nodes are blocks linking to the given diagrams. */
const graph = (links: Record<Id, Id[]>): ProjectFile => {
  let n = 100;
  return {
    format: 1, name: "g", root: "d1", seq: 1, nextId: 10_000,
    diagrams: Object.entries(links).map(([id, targets]) => ({
      id, title: id, direction: "LR" as const, layout: "auto" as const, version: 1, edges: [],
      nodes: targets.map((t) => ({ id: `n${n++}`, kind: "process" as const, label: `to ${t}`, x: 0, y: 0, link: t })),
    })),
  };
};
const show = (o: Outline): string =>
  `${o.diagram}${o.cycle ? "↺" : o.see ? "*" : ""}${o.children ? `(${o.children.map(show).join(" ")})` : ""}`;

test("outline: a cycle stops at the ancestor", () => {
  assert.equal(show(outline(graph({ d1: ["d2"], d2: ["d1"] })).root), "d1(d2(d1↺))");
  assert.equal(show(outline(graph({ d1: ["d2"], d2: ["d3"], d3: ["d1", "d2"] })).root), "d1(d2(d3(d1↺ d2↺)))");
});

test("outline: a shared diagram is expanded once, then referred to", () => {
  assert.equal(show(outline(graph({ d1: ["d2", "d3"], d2: ["d4"], d3: ["d4"], d4: [] })).root), "d1(d2(d4) d3(d4*))");
});

test("outline: diagrams the root does not reach are listed, unlinked ones first", () => {
  const o = outline(graph({ d1: [], d6: ["d7"], d7: ["d6"], d5: [] }));
  assert.deepEqual(o.detached.map(show), ["d5", "d6(d7(d6↺))"]);
});

test("outline: every diagram linking to every other still ends, after O(links) entries", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `d${i + 1}`);
  const o = outline(graph(Object.fromEntries(ids.map((d) => [d, ids.filter((x) => x !== d)]))));
  const all: Outline[] = [];
  const walk = (x: Outline) => (all.push(x), x.children?.forEach(walk));
  walk(o.root);
  assert.equal(all.filter((x) => !x.see && !x.cycle).length, 30);
  assert.equal(all.length, 1 + 30 * 29);
});

test("paths are the shortest block paths from the root; usedIn lists every parent", () => {
  const p = graph({ d1: ["d2", "d3"], d2: ["d4"], d3: ["d4"], d4: ["d1"] });
  assert.deepEqual(Object.fromEntries(paths(p)), { d1: [], d2: ["n100"], d3: ["n101"], d4: ["n100", "n102"] });
  assert.deepEqual(usedIn(p, "d4").map((u) => `${u.node}@${u.diagram}`), ["n102@d2", "n103@d3"]);
  assert.equal(paths(graph({ d1: [], d2: [] })).has("d2"), false);
});

test("an ID names one item of one project and reads back; locate finds the diagram, block or arrow", () => {
  const p = sample();
  assert.equal(fullId("procurement", "e8"), "procurement/e8");
  assert.deepEqual(parseFullId(" procurement/e8\n"), { project: "procurement", id: "e8" }, "as pasted, with space around it");
  for (const bad of ["e8", "procurement/", "procurement/x8", "Procurement/e8", "procurement/e08", "a/b/e8", "procurement e8", ""])
    assert.equal(parseFullId(bad), undefined, bad);
  const at = (id: Id) => {
    const f = locate(p, id);
    return f && [f.diagram.id, f.node?.label, f.edge?.label];
  };
  assert.deepEqual(at("d4"), ["d4", undefined, undefined]);
  assert.deepEqual(at("n6"), ["d1", "Approved?", undefined]);
  assert.deepEqual(at("n9"), ["d4", "Checks the remaining budget", undefined]);
  assert.deepEqual(at("e8"), ["d1", undefined, "within budget"]);
  assert.equal(at("n99"), undefined);
});

test("search: every word must match, ignoring case; title and label matches come first", () => {
  const ids = (q: string) => search(sample(), q).hits.map((h) => h.id);
  assert.deepEqual(ids("budget"), ["n3", "d4", "n9"]);
  assert.deepEqual(ids("BUDGET valid"), ["n3", "d4"]);
  assert.deepEqual(ids("budget finance"), ["n3"], "words may match in different fields (here: meta)");
  assert.deepEqual(ids("remaining"), ["n9", "n3"], "a label match outranks a rule match earlier in the file");
  assert.deepEqual(ids("   "), []);
  const capped = search(sample(), "e", 2);
  assert.equal(capped.hits.length, 2);
  assert.equal(capped.more, true);
  assert.deepEqual(search(sample(), "approval").hits[0], { id: "n5", kind: "group", label: "Approval", diagram: "d1" });
});

test("a boundary block, evidence, unknowns, a source and a review round-trip byte for byte", () => {
  const p = sample();
  p.source = { root: "C:/repo", revision: "3cfa381" };
  p.diagrams[1].nodes.push({ id: "n12", kind: "boundary", label: "Validate budget", x: 0, y: 0, of: "n3" });
  p.diagrams[0].nodes[1].evidence = [{ file: "budget.py", lines: [10, 24], symbol: "validate" }];
  p.diagrams[0].edges[1].unknown = "Who sets the budget is not in this repo";
  p.diagrams[1].review = { fingerprint: fingerprint(p.diagrams[1]), walkthrough: "A note on the budget check.", unsure: [{ item: "n9", note: "not sure" }] };
  const text = serialize(valid(checkProject(p)));
  assert.equal(serialize(valid(parseProject(text))), text);
});

test("a page's fingerprint follows what it says, not where things stand; a review is current only while they match", () => {
  const d = sample().diagrams[0];
  const was = fingerprint(d);
  assert.match(was, /^[0-9a-f]{16}$/);
  d.nodes[1].x += 300; // moved by hand
  d.version = 9;
  assert.equal(fingerprint(d), was, "positions and versions are not what a page says");
  assert.equal(reviewState(d), "draft");
  d.review = { fingerprint: was, walkthrough: "Read back." };
  assert.equal(reviewState(d), "checked");
  d.edges[1].label = "over budget";
  assert.notEqual(fingerprint(d), was);
  assert.equal(reviewState(d), "changed");
});
