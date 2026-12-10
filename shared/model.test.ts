import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProject, outline, parseProject, paths, search, serialize, usedIn } from "./model.ts";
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
