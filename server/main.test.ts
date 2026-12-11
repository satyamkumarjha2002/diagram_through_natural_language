// The HTTP surface on a real server (random port, temporary data folder): the guard, the REST API, the MCP tools
// through the official SDK client, and live events.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { GUIDE } from "./guide.ts";
import { start } from "./main.ts";
import { INSTRUCTIONS } from "./mcp.ts";

let app: Awaited<ReturnType<typeof start>>;
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "dw-main-"));
  app = await start({ port: 0, dir });
});
after(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

type Json = any; // parsed JSON from the server, checked by the assertions themselves

/** A request with exactly these headers: fetch would not let a test set Host. */
function raw(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Json }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: app.port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const api = (method: string, path: string, data?: unknown) =>
  data === undefined ? raw(method, path) : raw(method, path, { "content-type": "application/json" }, JSON.stringify(data));

async function until(done: () => boolean, ms = 1000) {
  for (const end = Date.now() + ms; !done(); await sleep(5)) if (Date.now() > end) throw new Error(`not within ${ms} ms`);
}

test("guard: Host, Origin, content type and size are checked before any route runs", async () => {
  const own = `http://127.0.0.1:${app.port}`;
  assert.equal((await raw("GET", "/api/projects")).status, 200);
  assert.equal((await raw("GET", "/api/projects", { origin: own })).status, 200);
  assert.equal((await raw("GET", "/api/projects", { host: `localhost:${app.port}`, origin: `http://localhost:${app.port}` })).status, 200);

  const refused: [string, Record<string, string>][] = [
    ["a rebinding name", { host: `evil.example:${app.port}` }],
    ["our address on another port", { host: `127.0.0.1:${app.port + 1}` }],
    ["a page on another local port", { origin: "http://localhost:3000" }],
    ["a sandboxed page", { origin: "null" }],
    ["https on our port", { origin: `https://127.0.0.1:${app.port}` }],
  ];
  for (const [what, headers] of refused) {
    for (const path of ["/api/projects", "/api/events", "/mcp"]) assert.equal((await raw("GET", path, headers)).status, 403, `${what}: GET ${path}`);
    const post = await raw("POST", "/mcp", { "content-type": "application/json", ...headers }, "{}");
    assert.equal(post.status, 403, `${what}: POST /mcp`);
  }

  assert.equal((await raw("POST", "/api/projects", { "content-type": "text/plain" }, '{"name":"x"}')).status, 415);
  assert.equal((await raw("POST", "/api/projects", {}, '{"name":"x"}')).status, 415, "no content type");
  assert.equal((await raw("POST", "/mcp", { "content-type": "application/x-www-form-urlencoded" }, "a=1")).status, 415);
  assert.equal((await raw("POST", "/api/projects", { "content-type": "application/json-seq" }, '{"name":"x"}')).status, 415);
  const big = JSON.stringify({ name: "x".repeat(2 * 1024 * 1024) });
  assert.equal((await raw("POST", "/api/projects", { "content-type": "application/json" }, big)).status, 413);
  assert.equal((await raw("POST", "/mcp", { "content-type": "application/json" }, big)).status, 413);

  const answer = await raw("GET", "/api/projects", { origin: own });
  assert.equal(answer.headers["access-control-allow-origin"], undefined, "no CORS headers");
  assert.equal(answer.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'");
  assert.equal(answer.headers["x-content-type-options"], "nosniff");
  assert.equal((await raw("GET", "/api/projects", { host: "evil.example" })).headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'");
  assert.deepEqual(answer.body.projects, [], "nothing refused above was created");
});

test("page: bundled in memory at start, served behind the same guard, and no address reaches a file", async () => {
  const page = await raw("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"]!, /^text\/html/);
  assert.match(page.body, /<script type="module" src="\/app\.js"><\/script>/);
  assert.equal(page.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'");
  const js = await raw("GET", "/app.js");
  assert.match(js.headers["content-type"]!, /^text\/javascript/);
  assert.ok(js.body.includes("/api/events"), "the page's own code is in the bundle");
  const css = await raw("GET", "/app.css");
  assert.match(css.headers["content-type"]!, /^text\/css/);
  assert.ok(css.body.includes(".react-flow") && css.body.includes(".box.decision"), "React Flow's styles and ours");
  assert.equal((await raw("GET", "/app.js", { host: `evil.example:${app.port}` })).status, 403);
  for (const path of ["/out/app.js", "/../package.json", "/ui/main.tsx", "/app.js.map"]) assert.equal((await raw("GET", path)).status, 404, path);
});

test("REST: create, read, edit, conflict and undo, with the status codes the UI relies on", async () => {
  const created = await api("POST", "/api/projects", { name: "Purchase Order" });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body, { ok: true, id: "purchase-order", root: "d1", versions: { d1: 1 } });
  const base = "/api/projects/purchase-order";
  assert.equal((await api("GET", base)).body.project.diagrams[0].version, 1);

  const edit = (expected: Record<string, number>, label: string) =>
    api("POST", `${base}/edit`, { expected, ops: [{ op: "add_node", diagram: "d1", kind: "process", label }] });
  const saved = await edit({ d1: 1 }, "Check budget");
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.seq, saved.body.versions], [2, { d1: 2 }]);

  const stale = await edit({ d1: 1 }, "Approve");
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "CONFLICT");
  assert.deepEqual(stale.body.changes_since, [{ seq: 2, actor: "user", summary: "Purchase Order (d1): +1 node" }]);

  assert.equal((await api("POST", `${base}/undo`, { seq: 1 })).status, 409, "undo names the change it reverses");
  const undone = await api("POST", `${base}/undo`, { seq: 2 });
  assert.deepEqual([undone.status, undone.body.seq, undone.body.summary], [200, 3, "undo 2: Purchase Order (d1): +1 node"]);
  const now = (await api("GET", base)).body;
  assert.deepEqual([now.project.diagrams[0].nodes, now.redo.seq], [[], 3]);

  const statuses: [string, Promise<{ status: number; body: Json }>, number, string][] = [
    ["unknown project", api("GET", "/api/projects/nope"), 404, "NOT_FOUND"],
    ["a Windows device name", api("GET", "/api/projects/con"), 404, "NOT_FOUND"],
    ["a path in the id", api("GET", "/api/projects/..%2F..%2Fsecret"), 404, "NOT_FOUND"],
    ["not JSON", raw("POST", `${base}/edit`, { "content-type": "application/json" }, "{oops"), 400, "INVALID"],
    ["an unknown field", api("POST", "/api/projects", { name: "X", colour: "red" }), 400, "INVALID"],
    ["a bad direction", api("POST", "/api/projects", { name: "X", direction: "RL" }), 400, "INVALID"],
    ["an empty batch", api("POST", `${base}/edit`, { ops: [] }), 400, "INVALID"],
    ["a removed root", api("POST", `${base}/edit`, { expected: { d1: 3 }, ops: [{ op: "remove_diagram", id: "d1" }] }), 409, "IN_USE"],
    ["nothing to undo", api("POST", "/api/projects", { name: "Fresh" }).then(() => api("POST", "/api/projects/fresh/undo", { seq: 1 })), 404, "NOT_FOUND"],
    ["an unknown route", api("GET", "/api/nothing"), 404, "NOT_FOUND"],
  ];
  for (const [what, pending, status, code] of statuses) {
    const r = await pending;
    assert.deepEqual([r.status, r.body.code], [status, code], what);
  }
});

test("MCP: eleven tools, honest annotations, short instructions, and the whole way through over HTTP: overview, read-back, one layer deeper", async () => {
  assert.ok(INSTRUCTIONS.length <= 512, `the instructions are ${INSTRUCTIONS.length} characters`);
  const client = new Client({ name: "main-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Json };
    return { error: r.isError === true, text: r.content[0].text, data: r.structuredContent };
  };
  try {
    assert.equal(client.getInstructions(), INSTRUCTIONS);
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), ["confirm_page", "create_project", "edit", "get_diagram", "get_item", "get_project", "list_projects", "review_page", "search", "show", "undo"]);
    for (const name of ["list_projects", "get_project", "get_diagram", "get_item", "search", "review_page"]) assert.equal(tools[name].annotations?.readOnlyHint, true, name);
    // show changes no data, but it does change what the user sees: it is not announced as read-only.
    for (const name of ["create_project", "edit", "undo", "show", "confirm_page"]) assert.equal(tools[name].annotations?.readOnlyHint, false, name);
    assert.deepEqual([tools.create_project, tools.edit, tools.undo, tools.show, tools.confirm_page].map((t) => t.annotations?.destructiveHint), [false, true, true, false, false]);
    assert.ok(JSON.stringify(tools.edit.inputSchema).includes("add_diagram"), "edit publishes its op schemas");
    assert.ok(!JSON.stringify(tools.edit.inputSchema).includes("set_review"), "only the workspace records a review");
    // The working rules reach a client in any repository: the instructions carry the ones that must hold before any
    // tool is called and name the guide, the tools that start a task say where it is, and the edit schema explains
    // the page type, citations and boundary blocks.
    assert.match(INSTRUCTIONS, /draw ONE small overview, then stop\. Draw deeper only when they ask to open a block/);
    assert.match(INSTRUCTIONS, /Verify every page yourself before you show it: read the code behind each block and arrow, review_page, fix, confirm_page/);
    assert.match(INSTRUCTIONS, /get_project gives the outline and guide/);
    for (const name of ["get_project", "create_project"]) assert.match(tools[name].description!, /guide: how to work here, one level at a time/, name);
    assert.match(tools.edit.description!, /add one diagram per call, for the block the user asked to open/);
    assert.match(tools.edit.description!, /hints for your own verification: what a diagram says is never refused/);
    for (const words of [/steps in the order they happen/, /refuses a citation that does not hold/, /boundary \(on a page that opens a block/]) assert.match(JSON.stringify(tools.edit.inputSchema), words);

    const made = await call("create_project", { name: "Change Order" });
    assert.equal(made.error, false, made.text);
    assert.equal(made.data.guide, GUIDE, "a new project comes with the rules");
    const id = made.data.id;

    const drawn = await call("edit", {
      project: id,
      expected: made.data.versions,
      summary: "Change order overview",
      ops: [
        { op: "update_diagram", id: "d1", type: "flow", description: "What happens to a change order?" },
        { op: "add_node", ref: "$start", diagram: "d1", kind: "start", label: "Start", description: "Someone asks for a change." },
        { op: "add_node", ref: "$check", diagram: "d1", kind: "process", label: "Budget Validation", description: "Checks the money is there." },
        { op: "add_node", ref: "$done", diagram: "d1", kind: "end", label: "Change approved", description: "The change goes ahead." },
        { op: "add_edge", from: "$start", to: "$check" },
        { op: "add_edge", from: "$check", to: "$done" },
      ],
    });
    assert.equal(drawn.error, false, drawn.text);
    assert.match(drawn.text, /^Saved change 2: Change order overview\nDraft: d1\. For each, verify it before you tell the user about it: review_page, read the code behind every block and arrow, fix what does not hold, then confirm_page\.\n/);
    assert.deepEqual(drawn.data.drafts, { d1: { review: "draft", noticed: [] } });
    const { $start, $check, $done } = drawn.data.refs;

    const bv = { op: "add_diagram", ref: "$bv", title: "Budget Validation", type: "flow", description: "How the budget is checked." };

    // Read back: every item in plain words, and what confirm_page needs.
    const review = await call("review_page", { project: id, diagram: "d1" });
    assert.equal(review.error, false, review.text);
    assert.match(review.text, /^Review of d1 "Change Order" at version 2 \(draft\): 3 block\(s\), 2 arrow\(s\); noticed by the automatic checks: 0\. You are the check/);
    assert.match(review.data.page.source, /a new design/);
    assert.deepEqual(review.data.blocks.find((b: Json) => b.id === $check).leads_to, ["After “Budget Validation”, the next step is “Change approved”."]);
    const items: string[] = review.data.confirm_with.items;
    assert.deepEqual(review.data.confirm_with, { version: 2, items });
    assert.equal(items.length, 5);
    const walkthrough = "A change order starts when someone asks for a change. Its budget is validated, and then the change is approved.";
    const verdicts = items.map((x) => (x === $check ? { id: x, verdict: "unsure", note: "The user has not said who approves the money." } : { id: x, verdict: "checked" }));
    const confirmed = await call("confirm_page", { project: id, diagram: "d1", version: 2, walkthrough, items: verdicts });
    assert.equal(confirmed.error, false, confirmed.text);
    assert.match(confirmed.text, new RegExp(`^Confirmed d1 "Change Order" \\(change 3\\)\\. Now hand it over: tell the user in chat what the page shows, from your walkthrough, and what you could not verify \\(${$check}\\)`));
    const stored = (await api("GET", `/api/projects/${id}`)).body.project.diagrams[0].review;
    assert.deepEqual([stored.walkthrough, stored.unsure], [walkthrough, [{ item: $check, note: "The user has not said who approves the money." }]]);

    // Now the block opens. Its page shows the block's neighbours on d1 as boundary blocks.
    const needs = (await call("get_item", { id: `${id}/${$check}` })).data.opens_with;
    assert.deepEqual(needs, { from: [{ of: $start, label: "Start" }], to: [{ of: $done, label: "Change approved" }] });
    const inside = [
      { op: "add_node", ref: "$q", diagram: "$bv", kind: "decision", label: "Within budget?", rules: ["the remaining budget covers the amount"], description: "Compares the amount with what is left." },
      { op: "add_node", ref: "$no", diagram: "$bv", kind: "end", label: "Sent back for changes", description: "The requester gets it back." },
      { op: "add_edge", from: "$q", to: "$no", label: "no" },
    ];
    const built = await call("edit", {
      project: id,
      expected: { d1: 3 },
      summary: "Budget Validation, inside its block",
      ops: [
        bv,
        { op: "update_node", id: $check, link: "$bv" },
        { op: "add_node", ref: "$in", diagram: "$bv", kind: "boundary", of: $start },
        { op: "add_node", ref: "$out", diagram: "$bv", kind: "boundary", of: $done },
        ...inside,
        { op: "add_edge", from: "$in", to: "$q" },
        { op: "add_edge", from: "$q", to: "$out", label: "yes" },
      ],
    });
    assert.equal(built.error, false, built.text);
    const { $bv, $in } = built.data.refs;
    assert.deepEqual(Object.keys(built.data.drafts), [$bv], "opening a block keeps the page it is on confirmed");

    const outline = (await call("get_project", { project: id })).data;
    assert.equal(outline.guide, GUIDE, "get_project carries the rules");
    assert.deepEqual(outline.outline, { diagram: "d1", title: "Change Order", children: [{ diagram: $bv, title: "Budget Validation", via: $check }] });
    assert.deepEqual(outline.changes.map((c: Json) => [c.seq, c.actor]), [[1, "agent"], [2, "agent"], [3, "agent"], [4, "agent"]]);

    const d1 = (await call("get_diagram", { project: id, diagram: "d1" })).data;
    assert.deepEqual([d1.version, d1.review, d1.walkthrough], [4, "checked", walkthrough]);
    const block = d1.nodes.find((n: Json) => n.id === $check);
    assert.deepEqual(block, { id: $check, kind: "process", label: "Budget Validation", description: "Checks the money is there.", link: { id: $bv, title: "Budget Validation", used_in: 1 } }, "no positions");
    const inner = (await call("get_diagram", { project: id, diagram: $bv })).data;
    assert.equal(inner.path, `Change Order (d1) > Budget Validation (${$bv})`);
    assert.deepEqual(inner.used_in, [{ node: $check, label: "Budget Validation", diagram: "d1" }]);
    assert.deepEqual(inner.nodes.find((n: Json) => n.id === $in), { id: $in, kind: "boundary", label: "Start", of: { id: $start, label: "Start", diagram: "d1" } });
    assert.equal(inner.review, "draft");
    // Each reply says where to look: the page for the project, the diagram (by its block path), the change.
    const site = `http://127.0.0.1:${app.port}/#/${id}`;
    assert.deepEqual([outline.view, d1.view, inner.view, built.data.view], [site, site, `${site}/${$check}`, `${site}/${$check}`]);
    assert.equal((await api("GET", `/api/projects/${id}`)).body.routes.d1[Object.keys((await api("GET", `/api/projects/${id}`)).body.routes.d1)[0]].points.length >= 2, true, "the page gets the layout's routes");
    const laid = (await call("get_diagram", { project: id, diagram: "d1", include_layout: true })).data;
    assert.deepEqual(laid.lint, [], "layout is clean");
    assert.deepEqual(Object.keys(laid.nodes.find((n: Json) => n.id === $check)).filter((k) => "xywh".includes(k)), ["x", "y", "w", "h"]);
    assert.deepEqual([laid.nodes.find((n: Json) => n.id === $check).w, laid.nodes.find((n: Json) => n.id === $check).h], [200, 48]);

    const found = (await call("search", { project: id, query: "REMAINING budget" })).data;
    assert.deepEqual(found.hits.map((h: Json) => [h.kind, h.label, h.path]), [["decision", "Within budget?", inner.path]]);

    // The user changed d1 after the agent read it: the agent's write is refused and told what happened since. The
    // user's change of wording makes the page a draft again.
    await api("POST", `/api/projects/${id}/edit`, { expected: { d1: 4 }, ops: [{ op: "update_node", id: $check, label: "Check budget" }] });
    assert.equal((await call("get_diagram", { project: id, diagram: "d1" })).data.review, "changed");
    assert.equal((await call("get_diagram", { project: id, diagram: $bv })).data.nodes.find((n: Json) => n.id === $in).label, "Start");
    const stale = await call("edit", { project: id, expected: { d1: 4 }, ops: [{ op: "remove_node", id: $check }] });
    assert.equal(stale.error, true);
    assert.match(stale.text, /^NOT SAVED \(CONFLICT\): d1 is at version 5, not 4/);
    assert.deepEqual(stale.data.changes_since.map((c: Json) => [c.seq, c.actor]), [[5, "user"]]);

    // A malformed op is refused by the SDK against the published schema, before the workspace sees it.
    const typo = await call("edit", { project: id, expected: { d1: 5 }, ops: [{ op: "add_node", diagram: "d1", kind: "box", label: "X" }] });
    assert.equal(typo.error, true);
    assert.match(typo.text, /ops\.0\.kind/);

    // Undo the user's change, by its seq; then the redo is offered, and the page says what it said when confirmed.
    assert.match((await call("undo", { project: id, seq: 2 })).text, /^NOT SAVED \(CONFLICT\): undo would now reverse change 5/);
    const undone = await call("undo", { project: id, seq: 5 });
    assert.equal(undone.error, false, undone.text);
    const after = (await call("get_project", { project: id })).data;
    assert.deepEqual([after.redo.seq, after.undo.seq], [6, 4]);
    assert.equal((await call("get_diagram", { project: id, diagram: "d1" })).data.review, "checked");

    assert.match((await call("get_diagram", { project: id, diagram: "d99" })).text, /^Could not read \(NOT_FOUND\): there is no diagram d99/);
    assert.match((await call("review_page", { project: id, diagram: "d99" })).text, /^Could not read \(NOT_FOUND\)/);
    assert.match((await call("get_project", { project: "nope" })).text, /^Could not read \(NOT_FOUND\)/);
    assert.deepEqual((await call("list_projects", {})).data.projects.find((p: Json) => p.id === id), { id, name: "Change Order", diagrams: 2, seq: 6 });
  } finally {
    await client.close();
  }
});

test("MCP: drawn from code: review shows the code beside each claim, and a citation that does not hold is saved but noticed", async () => {
  const repo = await mkdtemp(join(tmpdir(), "dw-repo-"));
  await writeFile(join(repo, "app.py"), ["def receive(req):", "    queue.put(req)", "    return 'scheduled'", "", "def work(job):", "    detect(job)"].join("\n") + "\n");
  const client = new Client({ name: "code-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Json };
    return { error: r.isError === true, text: r.content[0].text, data: r.structuredContent };
  };
  try {
    const id = (await call("create_project", { name: "Inspector" })).data.id;
    const drawn = await call("edit", {
      project: id,
      expected: { d1: 1 },
      ops: [
        { op: "update_project", source: { root: repo }, description: "Schedules image inspections and runs them later." },
        { op: "update_diagram", id: "d1", type: "map", description: "The parts of the inspector." },
        { op: "add_node", ref: "$api", diagram: "d1", kind: "process", label: "Inspection API", description: "Takes a request and queues it.", evidence: [{ file: "app.py", lines: [5, 6], symbol: "receive" }] },
        { op: "add_node", ref: "$w", diagram: "d1", kind: "process", label: "Worker", description: "Runs detection on a queued job.", evidence: [{ file: "app.py", lines: [5, 6], symbol: "work" }] },
        { op: "add_node", ref: "$r", diagram: "d1", kind: "process", label: "Results store", description: "Holds what the Worker found.", unknown: "Where results are stored is not in this repo" },
        { op: "add_node", ref: "$t", diagram: "d1", kind: "start", label: "Request arrives", unknown: "The caller is not in this repo" },
        { op: "add_edge", from: "$api", to: "$w", label: "Later: queues jobs for", evidence: [{ file: "app.py", lines: [2, 2], symbol: "queue.put" }] },
      ],
    });
    // Saved as drawn: what the checks found comes back as hints for the assistant's own verification.
    assert.equal(drawn.error, false, drawn.text);
    assert.match(drawn.text, /\nThe automatic checks noticed \d+ point\(s\), under drafts: hints for your verification/);
    const { $api, $w, $r, $t } = drawn.data.refs;
    const hints = drawn.data.drafts.d1.noticed.join("\n");
    assert.match(hints, new RegExp(`${$api}: app\\.py:5-6 \\(receive\\): "receive" is not in lines 5-6; it appears at line 1`));
    assert.match(hints, /"Request arrives" is a start block on a map/);

    // The assistant fixes what it found to be wrong; what is left is its to judge.
    const fixed = await call("edit", { project: id, expected: { d1: 2 }, ops: [{ op: "update_node", id: $api, evidence: [{ file: "app.py", lines: [1, 3], symbol: "receive" }] }, { op: "remove_node", id: $t }] });
    assert.equal(fixed.error, false, fixed.text);
    const review = (await call("review_page", { project: id, diagram: "d1" })).data;
    assert.deepEqual(review.noticed, [`${$r} "Results store"'s description names "Worker", but no arrow joins them: if one acts on the other, draw that arrow`]);
    assert.deepEqual(review.blocks.find((b: Json) => b.id === $api).code, [{ cite: "app.py:1-3 (receive)", holds: true, code: "1  def receive(req):\n2      queue.put(req)\n3      return 'scheduled'" }]);
    assert.equal(review.blocks.find((b: Json) => b.id === $r).unknown, "Where results are stored is not in this repo");
    const items = review.confirm_with.items.map((x: string) => (x === $r ? { id: x, verdict: "unsure", note: "How results reach the store is not in this repo." } : { id: x, verdict: "checked" }));
    const walkthrough = "The Inspection API takes a request and queues it; later a Worker runs detection on the job. Where results go is not in this repo.";
    const ok = await call("confirm_page", { project: id, diagram: "d1", version: review.page.version, walkthrough, items });
    assert.equal(ok.error, false, ok.text);
    assert.match(ok.text, /Note: the automatic checks still notice 1 point\(s\), under noticed\. If any of it is real, the page is wrong: fix it and confirm again before you hand it over\./);
    const page = (await call("get_diagram", { project: id, diagram: "d1" })).data;
    assert.deepEqual([page.review, page.walkthrough], ["checked", walkthrough]);

    // The code moved on: the citations no longer hold. An edit is still saved, and says so.
    await writeFile(join(repo, "app.py"), "def work(job):\n    detect(job)\n");
    const changed = await call("edit", { project: id, expected: { d1: page.version }, ops: [{ op: "update_node", id: $w, description: "Runs detection on each queued job." }] });
    assert.equal(changed.error, false, changed.text);
    assert.equal(changed.data.drafts.d1.review, "changed");
    const now = changed.data.drafts.d1.noticed.join("\n");
    assert.match(now, /app\.py:1-3 \(receive\): app\.py has 2 lines, so lines 1-3 are not in it/);
    assert.match(now, /app\.py:5-6 \(work\): app\.py has 2 lines/);
    assert.match(now, /e\d+: app\.py:2 \(queue\.put\): "queue\.put" does not appear in app\.py/);
  } finally {
    await client.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("MCP: what a page says is never refused: a rule break, a layer without its context, a page opened from a draft, a partial confirmation are saved and said back", async () => {
  const client = new Client({ name: "loose-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Json };
    return { error: r.isError === true, text: r.content[0].text, data: r.structuredContent };
  };
  try {
    const id = (await call("create_project", { name: "Loose Ends" })).data.id;
    const loose = await call("edit", {
      project: id,
      expected: { d1: 1 },
      ops: [
        { op: "update_diagram", id: "d1", type: "flow" },
        { op: "add_node", ref: "$q", diagram: "d1", kind: "decision", label: "Check the budget" },
        { op: "add_node", ref: "$x", diagram: "d1", kind: "end", label: "Done" },
        { op: "add_edge", from: "$q", to: "$x" },
      ],
    });
    assert.equal(loose.error, false, loose.text);
    const { $q, $x } = loose.data.refs;
    const said = loose.data.drafts.d1.noticed.join("\n");
    for (const why of [/d1 has no trigger/, /"Check the budget" is a decision: word it as a question/, /"Check the budget" shows one outcome/, /an outcome of n\d+ "Check the budget", has no label/]) assert.match(said, why);

    // A block opened from a page that is still a draft, without the boundary blocks its page needs: saved, and noticed.
    const opened = await call("edit", {
      project: id,
      expected: { d1: 2 },
      ops: [
        { op: "add_diagram", ref: "$in", title: "Check the budget", type: "flow" },
        { op: "update_node", id: $q, link: "$in" },
        { op: "add_node", ref: "$s", diagram: "$in", kind: "start", label: "Begin" },
        { op: "add_node", ref: "$e", diagram: "$in", kind: "end", label: "Checked" },
        { op: "add_edge", from: "$s", to: "$e" },
      ],
    });
    assert.equal(opened.error, false, opened.text);
    const $in = opened.data.refs.$in;
    assert.deepEqual(Object.keys(opened.data.drafts).sort(), ["d1", $in].sort());
    assert.match(opened.data.drafts[$in].noticed.join("\n"), new RegExp(`which leads to "Done": add a boundary block of ${$x}`));

    // A partial confirmation is recorded as given; what it left out is said back.
    const v = (await call("review_page", { project: id, diagram: "d1" })).data.page.version;
    const partial = await call("confirm_page", { project: id, diagram: "d1", version: v, walkthrough: "A budget check, then done.", items: [{ id: $q, verdict: "unsure" }] });
    assert.equal(partial.error, false, partial.text);
    assert.match(partial.text, new RegExp(`^Confirmed d1 "Loose Ends" \\(change 4\\)\\. Note: you gave no verdict for ${$x}, e\\d+; the automatic checks still notice \\d+ point\\(s\\), under noticed\\.`));
    assert.deepEqual(partial.data.no_verdict.length, 2);
    const stored = (await api("GET", `/api/projects/${id}`)).body.project.diagrams[0].review;
    assert.deepEqual(stored.unsure, [{ item: $q, note: "no note given" }]);

    // The one refusal: confirming a version that is not the page's any more.
    const stale = await call("confirm_page", { project: id, diagram: "d1", version: v, walkthrough: "Again.", items: [] });
    assert.equal(stale.error, true);
    assert.match(stale.text, /^NOT SAVED \(CONFLICT\): d1 is at version \d+, not \d+: it changed since you reviewed it/);
  } finally {
    await client.close();
  }
});

test("MCP: structure and journeys: a context map, its parts, a journey whose steps name their parts, read both ways", async () => {
  const client = new Client({ name: "journey-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Json };
    return { error: r.isError === true, text: r.content[0].text, data: r.structuredContent };
  };
  try {
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    assert.match(JSON.stringify(tools.edit.inputSchema), /the part that performs it, a process block on a map page/, "edit explains by");
    assert.match(tools.get_project.description!, /journeys: each flow page a part on a map opens/);
    assert.match(tools.get_item.description!, /a step with done_by, the part that performs it; a part on a map with performs/);
    const made = await call("create_project", { name: "Tour Checks" });
    const id = made.data.id;
    const add = (ref: string, diagram: string, kind: string, label: string, more = {}) => ({ op: "add_node", ref, diagram, kind, label, description: "Says what it does.", ...more });
    const drawn = await call("edit", {
      project: id,
      expected: made.data.versions,
      ops: [
        { op: "update_diagram", id: "d1", type: "map", description: "Who sends tours, and what checks them." },
        add("$constra", "d1", "process", "Constra"),
        add("$svc", "d1", "process", "Check service"),
        { op: "add_edge", from: "$constra", to: "$svc", label: "sends tours to" },
        { op: "add_diagram", ref: "$parts", title: "Check service", type: "map", description: "Its parts." },
        { op: "update_node", id: "$svc", link: "$parts" },
        { op: "add_node", ref: "$bc", diagram: "$parts", kind: "boundary", of: "$constra" },
        add("$defects", "$parts", "process", "Defect detection"),
        add("$client", "$parts", "process", "Gemini client"),
        { op: "add_edge", from: "$bc", to: "$defects", label: "sends tours to" },
        { op: "add_edge", from: "$defects", to: "$client", label: "asks to find defects" },
        { op: "add_diagram", ref: "$check", title: "How a defect check runs", type: "flow", description: "From a tour to its defects." },
        { op: "update_node", id: "$defects", link: "$check" },
        add("$sent", "$check", "start", "Constra sends a tour", { by: "$constra" }),
        add("$find", "$check", "process", "Find defects in the photos", { by: "$client" }),
        add("$post", "$check", "process", "Record the defects"),
        add("$done", "$check", "end", "Defects recorded"),
        { op: "add_edge", from: "$sent", to: "$find" },
        { op: "add_edge", from: "$find", to: "$post" },
        { op: "add_edge", from: "$post", to: "$done" },
      ],
    });
    assert.equal(drawn.error, false, drawn.text);
    const r = drawn.data.refs;
    // The save reply asks for the one step that names no part, and suggests the part the page opens.
    assert.ok(drawn.data.drafts[r.$check].noticed.some((x: string) => x.includes(`${r.$post} "Record the defects" does not say which part performs it`) && x.includes(`the part this page opens is ${r.$defects} "Defect detection"`)), JSON.stringify(drawn.data.drafts[r.$check]));

    const project = await call("get_project", { project: id });
    assert.deepEqual(project.data.journeys, [{ diagram: r.$check, title: "How a defect check runs", part: r.$defects, label: "Defect detection" }]);

    const step = await call("get_item", { id: `${id}/${r.$find}` });
    assert.deepEqual(step.data.done_by, { id: r.$client, label: "Gemini client", page: { id: r.$parts, title: "Check service" } });
    assert.match(step.text, new RegExp(`performed by ${r.$client} "Gemini client"`));
    assert.deepEqual(step.data.block.by, { id: r.$client, label: "Gemini client", diagram: r.$parts }, "a node's by is named, like link and of");
    const part = await call("get_item", { id: `${id}/${r.$client}` });
    assert.deepEqual(part.data.performs, [{ id: r.$find, label: "Find defects in the photos", page: { id: r.$check, title: "How a defect check runs" } }]);

    const review = await call("review_page", { project: id, diagram: r.$check });
    const said = Object.fromEntries(review.data.blocks.map((b: Json) => [b.label, b.done_by]));
    assert.deepEqual(said, {
      "Constra sends a tour": "Constra (" + r.$constra + ", a part on Tour Checks)",
      "Find defects in the photos": "Gemini client (" + r.$client + ", a part on Check service)",
      "Record the defects": undefined,
      "Defects recorded": undefined,
    });
    const map = await call("review_page", { project: id, diagram: r.$parts });
    assert.deepEqual(map.data.blocks.find((b: Json) => b.label === "Gemini client").performs, [`Find defects in the photos (${r.$find}, on How a defect check runs)`]);

    // Naming the page's own part: the reviewer is told so.
    const fixed = await call("edit", { project: id, expected: { [r.$check]: drawn.data.versions[r.$check] }, ops: [{ op: "update_node", id: r.$post, by: r.$defects }] });
    assert.equal(fixed.error, false, fixed.text);
    assert.deepEqual(fixed.data.drafts[r.$check].noticed, []);
    const again = await call("review_page", { project: id, diagram: r.$check });
    assert.equal(again.data.blocks.find((b: Json) => b.label === "Record the defects").done_by, `Defect detection (${r.$defects}, a part on Check service), the part this page opens`);
  } finally {
    await client.close();
  }
});

test("MCP: an ID alone finds its diagram, block or arrow and survives renames; several diagrams in one call are saved; one project per name; show reaches an open page", async () => {
  const client = new Client({ name: "id-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Json };
    return { error: r.isError === true, text: r.content[0].text, data: r.structuredContent };
  };
  const site = `http://127.0.0.1:${app.port}`;
  try {
    const id = (await call("create_project", { name: "Gate Keeper" })).data.id;
    const built = await call("edit", {
      project: id,
      expected: { d1: 1 },
      ops: [
        { op: "update_diagram", id: "d1", type: "map" },
        { op: "add_node", ref: "$a", diagram: "d1", kind: "process", label: "Auth Gate", description: "Lets a request in or turns it away." },
        { op: "add_node", ref: "$b", diagram: "d1", kind: "process", label: "Detection" },
        { op: "add_edge", ref: "$e", from: "$a", to: "$b", label: "passes allowed requests to" },
      ],
    });
    assert.equal(built.error, false, built.text);
    assert.match(built.text, /\nOne level at a time: draw nothing deeper until the user asks to open a block\.\n\n\{/, "every save reply ends its summary with the rule");
    const { $a, $b, $e } = built.data.refs;

    // The arrow, from its ID alone: its two ends in full, its page, its project, and how the page words it.
    const arrow = await call("get_item", { id: `${id}/${$e}` });
    assert.equal(arrow.error, false, arrow.text);
    assert.match(arrow.text, new RegExp(`^Arrow ${$e} on "Gate Keeper" \\(d1\\) of Gate Keeper: "Auth Gate" to "Detection", labelled "passes allowed requests to"\\.`));
    assert.deepEqual([arrow.data.kind, arrow.data.id, arrow.data.project], ["arrow", `${id}/${$e}`, { id, name: "Gate Keeper" }]);
    assert.deepEqual(arrow.data.arrow, { id: $e, from: $a, to: $b, label: "passes allowed requests to" });
    assert.deepEqual(arrow.data.from, { id: $a, kind: "process", label: "Auth Gate", description: "Lets a request in or turns it away." });
    assert.equal(arrow.data.to.label, "Detection");
    assert.match(arrow.data.reads_as, /“Auth Gate” has a recorded relationship to “Detection”: “passes allowed requests to”/);
    assert.deepEqual(arrow.data.diagram, { id: "d1", title: "Gate Keeper", type: "map", version: 2, review: "draft", path: "Gate Keeper (d1)" });
    assert.equal(arrow.data.view, `${site}/#/${id}`);

    const block = (await call("get_item", { id: ` ${id}/${$a} ` })).data;
    assert.deepEqual([block.kind, block.id, block.block.label], ["block", `${id}/${$a}`, "Auth Gate"]);
    assert.deepEqual(block.arrows, { incoming: [], outgoing: [{ id: $e, label: "passes allowed requests to", to: { id: $b, label: "Detection" } }] });
    const diagram = (await call("get_item", { id: `${id}/d1` })).data;
    assert.deepEqual([diagram.kind, diagram.diagram.nodes.length, diagram.diagram.edges.length, diagram.diagram.version], ["diagram", 2, 1, 2]);

    // Renaming the block, the diagram and the project changes none of the IDs.
    const renamed = await call("edit", {
      project: id,
      expected: { d1: 2 },
      ops: [{ op: "update_node", id: $a, label: "Front door" }, { op: "update_diagram", id: "d1", title: "The whole thing" }, { op: "update_project", name: "Renamed" }],
    });
    assert.equal(renamed.error, false, renamed.text);
    const after = (await call("get_item", { id: `${id}/${$e}` })).data;
    assert.deepEqual([after.from.label, after.diagram.title, after.project], ["Front door", "The whole thing", { id, name: "Renamed" }]);

    // What is not an ID, or names nothing, says so.
    assert.match((await call("get_item", { id: $e })).text, /^Could not read \(INVALID\): "e\d+" is not an ID\. One looks like constra-ai\/e45/);
    assert.match((await call("get_item", { id: `${id}/e999` })).text, /^Could not read \(NOT_FOUND\): there is no e999 in project gate-keeper/);
    assert.match((await call("get_item", { id: "nope/e1" })).text, /^Could not read \(NOT_FOUND\): there is no project "nope"/);

    // One level at a time is the assistant's to keep: a call that adds two diagrams is saved like any other.
    const two = await call("edit", { project: id, expected: { d1: 3 }, ops: [{ op: "add_diagram", title: "A" }, { op: "add_diagram", title: "B" }] });
    assert.equal(two.error, false, two.text);
    assert.equal(two.data.diagrams.filter((c: Json) => c.status === "added").length, 2);
    const one = await call("edit", { project: id, expected: { d1: 3 }, ops: [{ op: "add_diagram", ref: "$in", title: "Front door" }, { op: "update_node", id: $a, link: "$in" }] });
    assert.equal(one.error, false, one.text);
    const child = one.data.refs.$in;

    // One project per name, also through MCP: the refusal names the project to use.
    const again = await call("create_project", { name: "renamed" });
    assert.equal(again.error, true);
    assert.match(again.text, /^NOT SAVED \(IN_USE\): a project named "Renamed" already exists \(id gate-keeper\)/);

    // show: with no page open the reply hands over the address; an open page is told what to display and select.
    const unseen = await call("show", { id: `${id}/${child}` });
    assert.deepEqual([unseen.error, unseen.data.pages, unseen.data.view, unseen.data.shown], [false, 0, `${site}/#/${id}/${$a}`, `${id}/${child}`]);
    assert.match(unseen.text, /^No page of the workspace is open, so nothing was shown\. Give the user this address: http/);
    const stream = await new Promise<IncomingMessage>((resolve, reject) => request({ host: "127.0.0.1", port: app.port, path: "/api/events" }, resolve).on("error", reject).end());
    let heard = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => (heard += chunk));
    try {
      const seen = await call("show", { id: `${id}/${$e}` });
      assert.equal(seen.data.pages, 1);
      await until(() => heard.includes('"show"'));
      const line = heard.split("\n").find((l) => l.startsWith("data: ") && l.includes('"show"'))!;
      assert.deepEqual(JSON.parse(line.slice(6)), { show: { project: id, hash: `#/${id}`, select: $e } });
      assert.equal((await call("get_project", { project: id })).data.seq, 5, "showing changes no data");
      assert.match((await call("show", { id: `${id}/n999` })).text, /^Could not read \(NOT_FOUND\)/);
    } finally {
      stream.destroy();
    }
  } finally {
    await client.close();
  }
});

test("REST: a call may add several diagrams; the same project name is refused there too", async () => {
  await api("POST", "/api/projects", { name: "Editor" });
  const two = await api("POST", "/api/projects/editor/edit", { ops: [{ op: "add_diagram", title: "X" }, { op: "add_diagram", title: "Y" }] });
  assert.deepEqual([two.status, two.body.diagrams.length], [200, 2]); // undo and the editor rely on the store's own rules only
  const again = await api("POST", "/api/projects", { name: "editor" });
  assert.deepEqual([again.status, again.body.code, again.body.existing], [409, "IN_USE", "editor"]);
});

test("live events: every saved change reaches subscribers within a second, from REST, MCP and the disk alike", async () => {
  const events: Json[] = [];
  const stream = await new Promise<IncomingMessage>((resolve, reject) => request({ host: "127.0.0.1", port: app.port, path: "/api/events" }, resolve).on("error", reject).end());
  assert.deepEqual([stream.statusCode, stream.headers["content-type"]], [200, "text/event-stream"]);
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n\n"); i >= 0; i = buffer.indexOf("\n\n")) {
      const data = buffer.slice(0, i).split("\n").find((l) => l.startsWith("data: "));
      buffer = buffer.slice(i + 2);
      if (data) events.push({ ...JSON.parse(data.slice(6)), at: Date.now() });
    }
  });
  const client = new Client({ name: "events-test", version: "1" });
  try {
    const t0 = Date.now();
    await api("POST", "/api/projects", { name: "Events" });
    await until(() => events.length === 1);
    assert.ok(events[0].at - t0 < 1000, `${events[0].at - t0} ms`);
    assert.deepEqual(events[0], { project: "events", seq: 1, actor: "user", summary: "created project Events", diagrams: ["d1"], at: events[0].at });

    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`)));
    const t1 = Date.now();
    await client.callTool({ name: "edit", arguments: { project: "events", expected: { d1: 1 }, ops: [{ op: "add_node", diagram: "d1", kind: "start", label: "Go" }] } });
    await until(() => events.length === 2);
    assert.ok(events[1].at - t1 < 1000, `${events[1].at - t1} ms`);
    assert.deepEqual([events[1].seq, events[1].actor, events[1].diagrams], [2, "agent", ["d1"]]);

    // A file changed outside the app is picked up by the next request, and announced like any change.
    const path = join(dir, "events.json");
    await writeFile(path, (await readFile(path, "utf8")).replace('"name": "Events"', '"name": "Events (restored)"'));
    await api("GET", "/api/projects/events");
    await until(() => events.length === 3);
    assert.deepEqual([events[2].seq, events[2].actor], [3, "disk"]);
  } finally {
    await client.close();
    stream.destroy();
  }
});
