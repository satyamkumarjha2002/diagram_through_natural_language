// The advice an agent gets back for a diagram: each line names something a first-time reader would stumble on.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectFile } from "../shared/model.ts";
import { layoutAll } from "./layout.ts";
import { advise, GUIDE } from "./guide.ts";
import { applyBatch } from "./ops.ts";

const empty = (): ProjectFile => ({
  format: 1, name: "Purchasing", root: "d1", seq: 1, nextId: 2,
  diagrams: [{ id: "d1", title: "Purchase request", direction: "TB", layout: "auto", version: 1, nodes: [], edges: [] }],
});
function build(ops: unknown[], from = empty()): ProjectFile {
  const r = applyBatch(from, { expected: Object.fromEntries(from.diagrams.map((d) => [d.id, d.version])), ops });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.project;
}
const said = (p: ProjectFile, id = "d1") => advise(p, p.diagrams.find((d) => d.id === id)!).join("\n");
const node = (ref: string, kind: string, label: string, more = {}) => ({ op: "add_node", ref, diagram: "d1", kind, label, description: "Says what it does.", ...more });

test("a flow drawn by the rules gets no advice", () => {
  const p = build([
    { op: "update_diagram", id: "d1", type: "flow", description: "What happens to a purchase request?" },
    node("$s", "start", "Employee sends a request"),
    node("$d", "decision", "Within budget?"),
    node("$y", "end", "Request is approved"),
    node("$n", "end", "Request goes back for changes"),
    { op: "add_edge", from: "$s", to: "$d" },
    { op: "add_edge", from: "$d", to: "$y", label: "yes" },
    { op: "add_edge", from: "$d", to: "$n", label: "no" },
  ]);
  assert.equal(said(p), "");
});

test("advice keeps to what no rule refuses: words on a fork that is not a decision, and labels too long to show", () => {
  const p = build([
    { op: "update_diagram", id: "d1", type: "flow", description: "What happens to a request?" },
    node("$s", "start", "A request arrives"),
    node("$a", "process", "Schedule the work"),
    node("$b", "end", "Caller receives a status"),
    node("$c", "end", "Worker does the work"),
    { op: "add_edge", from: "$s", to: "$a" },
    { op: "add_edge", from: "$a", to: "$b" },
    { op: "add_edge", from: "$a", to: "$c", label: "Later: the queue delivers the request to the worker that inspects" },
  ]);
  const text = said(p);
  assert.match(text, /"Schedule the work" leads to 2 blocks and 1 of those arrows have no label/);
  assert.match(text, /e8: a label over 40 characters is cut short on the canvas/);
  assert.doesNotMatch(text, /start block|decision|arrows mean/, "what a rule checks is not repeated as advice");
});

test("an overview: a journey block may end its page, because its steps are inside", () => {
  const p = build([
    { op: "update_diagram", id: "d1", type: "flow", description: "What the system does, and where to start." },
    { op: "add_diagram", ref: "$j", title: "What happens to a purchase request?", type: "flow", description: "From request to decision." },
    { op: "add_node", diagram: "$j", kind: "start", label: "Employee sends a request", description: "Says what it does." },
    { op: "add_node", diagram: "$j", kind: "end", label: "Request is approved", description: "Says what it does." },
    node("$s", "start", "Employee sends a request"),
    node("$b", "process", "Handle the purchase request", { link: "$j" }),
    { op: "add_edge", from: "$s", to: "$b" },
  ]);
  assert.equal(said(p), "");
});

test("a deliberately dense reference page is told what the reader will see", async () => {
  const steps = Array.from({ length: 12 }, (_, i) => node(`$n${i}`, i ? "process" : "start", `Step ${i} of the long way`));
  const chain = Array.from({ length: 11 }, (_, i) => ({ op: "add_edge", from: `$n${i}`, to: `$n${i + 1}` }));
  const flow = build([{ op: "update_diagram", id: "d1", type: "flow", reference: true, description: "A long way." }, ...steps, ...chain]);
  await layoutAll(flow.diagrams[0]);
  assert.match(said(flow), /d1 is a reference page of 12 blocks: on a 1366 × 768 screen it opens on its trigger and the reader pans; the whole page fits only at \d+% \(\d+ px text\)/);
});

test("the guide names only fields and ops that exist, and stays short enough to send with every project read", () => {
  // Raised from 4500 when the guide gained structure and journeys (the context map, a journey per part, by on each step).
  assert.ok(GUIDE.length < 5200, `the guide is ${GUIDE.length} characters`);
  const ok = applyBatch(empty(), {
    expected: { d1: 1 },
    ops: [
      { op: "add_diagram", ref: "$c", title: "What happens when someone requests an inspection?", type: "flow" },
      { op: "update_diagram", id: "d1", type: "map" },
      { op: "add_node", ref: "$b", diagram: "d1", kind: "process", label: "Schedule image inspection", meta: { "original name": "Enqueue task/detect", source: "app.py:47" }, inputs: ["The request"], outputs: ["A status"], rules: ["A limit"] },
      { op: "update_node", id: "$b", link: "$c", refs: ["$c"] },
    ],
  });
  assert.ok(ok.ok, ok.ok ? "" : ok.message);
  for (const word of ["add_diagram", "update_node link", "get_diagram", "list_projects", "create_project", "search", "get_item", "show", 'type "map"', "inputs and outputs", "rules", "refs",
    "update_project with source", "evidence", "unknown", 'kind "boundary"', "opens_with", "review_page", "confirm_page", "reference: true", "by", "done_by", "performs"])
    assert.ok(GUIDE.includes(word), word);
  // The working order the user asked for: one overview, then one level per request, each page verified by the
  // assistant itself before the user gets it, and understanding checked in chat.
  // Structure and behaviour: the root is the context, parts open to journeys, every step names its part, order never turns a map into a flow.
  for (const rule of [/the context: type "map", the system as one block, the people who use it and the outside systems/, /a part that does a job opens to its journey/, /every step and decision gets by, the part that performs it/, /Never turn a map into a flow to show order/, /never the root/])
    assert.match(GUIDE, rule);
  for (const rule of [/Draw only the root diagram.*then stop/s, /One level deeper, only when asked/, /already has a link, show that diagram and draw nothing/, /Its page must be verified and confirmed first/, /Verify before you show/, /The workspace refuses nothing about what a page says: you are the check/, /answer in chat and change no diagram/])
    assert.match(GUIDE, rule);
});
