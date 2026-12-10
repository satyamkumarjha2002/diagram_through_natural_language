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

test("MCP: seven tools, honest annotations, short instructions, and a full round trip over HTTP", async () => {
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
    assert.deepEqual(Object.keys(tools).sort(), ["create_project", "edit", "get_diagram", "get_project", "list_projects", "search", "undo"]);
    for (const name of ["list_projects", "get_project", "get_diagram", "search"]) assert.equal(tools[name].annotations?.readOnlyHint, true, name);
    for (const name of ["create_project", "edit", "undo"]) assert.equal(tools[name].annotations?.readOnlyHint, false, name);
    assert.deepEqual([tools.create_project, tools.edit, tools.undo].map((t) => t.annotations?.destructiveHint), [false, true, true]);
    assert.ok(JSON.stringify(tools.edit.inputSchema).includes("add_diagram"), "edit publishes its op schemas");

    const made = await call("create_project", { name: "Change Order" });
    assert.equal(made.error, false, made.text);
    const id = made.data.id;
    const built = await call("edit", {
      project: id,
      expected: made.data.versions,
      summary: "Change order flow with an internal budget check",
      ops: [
        { op: "add_node", ref: "$start", diagram: "d1", kind: "start", label: "Start" },
        { op: "add_node", ref: "$check", diagram: "d1", kind: "process", label: "Budget Validation" },
        { op: "add_edge", from: "$start", to: "$check" },
        { op: "add_diagram", ref: "$bv", title: "Budget Validation" },
        { op: "update_node", id: "$check", link: "$bv" },
        { op: "add_node", diagram: "$bv", kind: "decision", label: "Within budget?", rules: ["the remaining budget covers the amount"] },
      ],
    });
    assert.equal(built.error, false, built.text);
    assert.match(built.text, /^Saved change 2: Change order flow/);
    const { $check, $bv } = built.data.refs;

    const outline = (await call("get_project", { project: id })).data;
    assert.deepEqual(outline.outline, { diagram: "d1", title: "Change Order", children: [{ diagram: $bv, title: "Budget Validation", via: $check }] });
    assert.deepEqual(outline.changes.map((c: Json) => [c.seq, c.actor]), [[1, "agent"], [2, "agent"]]);

    const d1 = (await call("get_diagram", { project: id, diagram: "d1" })).data;
    assert.equal(d1.version, 2);
    const block = d1.nodes.find((n: Json) => n.id === $check);
    assert.deepEqual(block, { id: $check, kind: "process", label: "Budget Validation", link: { id: $bv, title: "Budget Validation", used_in: 1 } }, "no positions");
    const inner = (await call("get_diagram", { project: id, diagram: $bv })).data;
    assert.equal(inner.path, `Change Order (d1) > Budget Validation (${$bv})`);
    assert.deepEqual(inner.used_in, [{ node: $check, label: "Budget Validation", diagram: "d1" }]);
    // Each reply says where to look: the page for the project, the diagram (by its block path), the change.
    const site = `http://127.0.0.1:${app.port}/#/${id}`;
    assert.deepEqual([outline.view, d1.view, inner.view, built.data.view], [site, site, `${site}/${$check}`, site]);
    const laid = (await call("get_diagram", { project: id, diagram: "d1", include_layout: true })).data;
    assert.deepEqual(laid.lint, [], "layout is clean");
    assert.deepEqual(Object.keys(laid.nodes.find((n: Json) => n.id === $check)).filter((k) => "xywh".includes(k)), ["x", "y", "w", "h"]);
    assert.deepEqual([laid.nodes.find((n: Json) => n.id === $check).w, laid.nodes.find((n: Json) => n.id === $check).h], [200, 48]);

    const found = (await call("search", { project: id, query: "REMAINING budget" })).data;
    assert.deepEqual(found.hits.map((h: Json) => [h.kind, h.label, h.path]), [["decision", "Within budget?", inner.path]]);

    // The user changed d1 after the agent read it: the agent's write is refused and told what happened since.
    await api("POST", `/api/projects/${id}/edit`, { expected: { d1: 2 }, ops: [{ op: "update_node", id: $check, label: "Check budget" }] });
    const stale = await call("edit", { project: id, expected: { d1: 2 }, ops: [{ op: "remove_node", id: $check }] });
    assert.equal(stale.error, true);
    assert.match(stale.text, /^NOT SAVED \(CONFLICT\): d1 is at version 3, not 2/);
    assert.deepEqual(stale.data.changes_since.map((c: Json) => [c.seq, c.actor]), [[3, "user"]]);

    // A malformed op is refused by the SDK against the published schema, before the workspace sees it.
    const typo = await call("edit", { project: id, expected: { d1: 3 }, ops: [{ op: "add_node", diagram: "d1", kind: "box", label: "X" }] });
    assert.equal(typo.error, true);
    assert.match(typo.text, /ops\.0\.kind/);

    // Undo the user's change, by its seq; then the redo is offered.
    assert.match((await call("undo", { project: id, seq: 2 })).text, /^NOT SAVED \(CONFLICT\): undo would now reverse change 3/);
    const undone = await call("undo", { project: id, seq: 3 });
    assert.equal(undone.error, false, undone.text);
    const after = (await call("get_project", { project: id })).data;
    assert.deepEqual([after.redo.seq, after.undo.seq], [4, 2]);

    assert.match((await call("get_diagram", { project: id, diagram: "d99" })).text, /^Could not read \(NOT_FOUND\): there is no diagram d99/);
    assert.match((await call("get_project", { project: "nope" })).text, /^Could not read \(NOT_FOUND\)/);
    assert.deepEqual((await call("list_projects", {})).data.projects.find((p: Json) => p.id === id), { id, name: "Change Order", diagrams: 2, seq: 4 });
  } finally {
    await client.close();
  }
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
