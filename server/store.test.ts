import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.ts";
import type { Store } from "./store.ts";
import type { Fail } from "./ops.ts";
import { checkProject, fingerprint, parseProject, reviewState } from "../shared/model.ts";
import type { ProjectFile } from "../shared/model.ts";

/** A store over its own temporary folder, deleted when the test ends. */
async function fresh(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "workspace-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: await openStore(dir) };
}
function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  assert.ok(r.ok, (r as unknown as Fail).message);
  return r as Extract<T, { ok: true }>;
}
const failure = (r: { ok: boolean }) => {
  assert.equal(r.ok, false);
  return r as Fail;
};
const current = async (store: Store, id: string) => ok(await store.get(id));
const fileOf = (dir: string, id: string) => join(dir, `${id}.json`);
/** The file on disk holds exactly the project in memory. */
async function fileMatches(store: Store, dir: string, id: string) {
  const c = parseProject(await readFile(fileOf(dir, id), "utf8"));
  assert.ok(c.ok, c.ok ? "" : c.problems.join("\n"));
  assert.deepEqual(c.project, (await current(store, id)).project);
}
const addNode = (diagram: string, version: number, label: string) => ({
  expected: { [diagram]: version },
  ops: [{ op: "add_node", ref: "$x", diagram, kind: "process", label }],
});

test("create: the id comes from the name, is unique, and is never a Windows device name", async (t) => {
  const { dir, store } = await fresh(t);
  const ids: string[] = [];
  // Two names without Latin letters are two projects, though both ids start from "project".
  for (const name of ["Purchase Order", "CON", "खरीद", "बिक्री", "Ünïcödé Flow"]) ids.push(ok(await store.create(name, "test")).id);
  assert.deepEqual(ids, ["purchase-order", "con-2", "project", "project-2", "unicode-flow"]);
  assert.deepEqual((await readdir(dir)).sort(), ids.map((id) => `${id}.json`).sort());
  assert.deepEqual((await store.list()).map((x) => x.id).sort(), [...ids].sort());
  assert.equal(failure(await store.create("", "test")).code, "INVALID");
  assert.equal(failure(await store.get("../etc")).code, "NOT_FOUND");
  assert.equal(failure(await store.get("nul")).code, "NOT_FOUND");
});

test("create: one project per name; a name that differs only in case or punctuation is the same name", async (t) => {
  const { dir, store } = await fresh(t);
  const first = ok(await store.create("Constra AI", "test"));
  for (const again of ["Constra AI", "constra_ai", "  CONSTRA-ai ", "Constra  AI!"]) {
    const r = failure(await store.create(again, "test"));
    assert.deepEqual([r.code, r.existing], ["IN_USE", first.id], again);
    assert.match(r.message, /a project named "Constra AI" already exists \(id constra-ai\)/);
  }
  assert.deepEqual(await readdir(dir), ["constra-ai.json"], "nothing was created");
  assert.equal(ok(await store.create("Constra AI v2", "test")).id, "constra-ai-v2", "another name is another project");

  // After a rename the new name is taken and the old one is free; the renamed project keeps its id.
  ok(await store.edit(first.id, { ops: [{ op: "update_project", name: "Aisha" }] }, "test"));
  assert.equal(failure(await store.create("aisha", "test")).existing, "constra-ai");
  assert.equal(ok(await store.create("Constra AI", "test")).id, "constra-ai-2");

  // A file removed while the app runs frees its name and its id: the files decide, not what memory still holds.
  await rm(fileOf(dir, "constra-ai-2"));
  assert.equal(ok(await store.create("Constra AI", "test")).id, "constra-ai-2");
  assert.equal((await current(store, "constra-ai-2")).project.seq, 1, "a new project, not the removed one's history");
});

test("an edit is written to the file before memory changes; the file equals memory", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const r = ok(await store.edit(id, addNode("d1", 1, "Start"), "agent"));
  assert.equal(r.seq, 2);
  assert.deepEqual(r.versions, { d1: 2 });
  assert.deepEqual(r.refs, { $x: "n2" });
  await fileMatches(store, dir, id);
  const got = await current(store, id);
  assert.deepEqual(got.changes.map((c) => [c.seq, c.actor]), [[1, "test"], [2, "agent"]]);
  assert.deepEqual(got.undo, { seq: 2, actor: "agent", summary: r.summary });
});

test("a page confirmed after a field was added to a block is still checked when the file is opened again", async (t) => {
  // The review's fingerprint hashes the page as JSON, so memory must hold the file's key order: a field added to a
  // block later (by, rules) sits last in the edit's output but in schema order in the file.
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const evidence = [{ file: "stock.py", lines: [1, 9] }];
  ok(await store.edit(id, { expected: { d1: 1 }, ops: [{ op: "add_node", diagram: "d1", kind: "process", label: "Check stock", evidence }] }, "agent"));
  ok(await store.edit(id, { expected: { d1: 2 }, ops: [{ op: "update_node", id: "n2", rules: ["Only in stock"] }] }, "agent")); // rules sits before evidence in the file
  const d = (await current(store, id)).project.diagrams[0];
  ok(await store.edit(id, { expected: { d1: 3 }, ops: [{ op: "set_review", id: "d1", review: { fingerprint: fingerprint(d), walkthrough: "One step." } }] }, "agent", true));
  assert.equal(reviewState((await current(store, id)).project.diagrams[0]), "checked");
  const reopened = await openStore(dir);
  assert.equal(reviewState(ok(await reopened.get(id)).project.diagrams[0]), "checked");
  await fileMatches(store, dir, id);
  assert.equal(JSON.stringify((await current(store, id)).project), JSON.stringify(ok(await reopened.get(id)).project));
});

test("a failed edit changes neither memory nor the file", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const before = structuredClone((await current(store, id)).project);
  const bytes = await readFile(fileOf(dir, id));
  const input = { expected: { d1: 1 }, ops: [{ op: "add_node", diagram: "d1", kind: "start", label: "S" }, { op: "remove_node", id: "n99" }] };
  assert.equal(failure(await store.edit(id, input, "agent")).code, "NOT_FOUND");
  assert.deepEqual((await current(store, id)).project, before);
  assert.deepEqual(await readFile(fileOf(dir, id)), bytes);
});

test("two edits from the same version at once: one is saved, the other is a CONFLICT saying what changed", async (t) => {
  const { store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const results = await Promise.all([store.edit(id, addNode("d1", 1, "A"), "agent A"), store.edit(id, addNode("d1", 1, "B"), "agent B")]);
  assert.deepEqual(results.map((r) => r.ok), [true, false], "the lock runs them in call order");
  const won = ok(results[0]);
  const lost = failure(results[1]);
  assert.equal(lost.code, "CONFLICT");
  assert.deepEqual(lost.changes_since, [{ seq: won.seq, actor: "agent A", summary: won.summary }]);
});

test("20 edits at once on different diagrams all apply; the file equals memory", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("Many", "test"));
  const setup = ok(await store.edit(id, { ops: Array.from({ length: 20 }, (_, i) => ({ op: "add_diagram", title: `D${i}` })) }, "test"));
  const diagrams = Object.keys(setup.versions);
  assert.equal(diagrams.length, 20);
  const results = await Promise.all(diagrams.map((d) => store.edit(id, addNode(d, setup.seq, `in ${d}`), "agent")));
  results.forEach((r) => ok(r));
  const { project } = await current(store, id);
  assert.equal(project.seq, setup.seq + 20);
  assert.equal(project.diagrams.reduce((n, d) => n + d.nodes.length, 0), 20);
  await fileMatches(store, dir, id);
});

/** The project without seq, nextId and versions: what undo/redo must restore exactly. */
const content = (p: ProjectFile) => ({ ...p, seq: 0, nextId: 0, diagrams: p.diagrams.map((d) => ({ ...d, version: 0 })) });

test("undo and redo of a multi-diagram batch are exact; seq and ids keep moving forward", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const flow = { expected: { d1: 1 }, ops: [
    { op: "add_node", ref: "$s", diagram: "d1", kind: "start", label: "Start" },
    { op: "add_node", ref: "$b", diagram: "d1", kind: "process", label: "Validate budget" },
    { op: "add_edge", from: "$s", to: "$b" },
  ] };
  ok(await store.edit(id, flow, "agent"));
  const before = (await current(store, id)).project;
  const batch = ok(await store.edit(id, { expected: { d1: 2 }, ops: [
    { op: "add_diagram", ref: "$bv", title: "Budget Validation" },
    { op: "add_node", diagram: "$bv", kind: "decision", label: "Within budget?" },
    { op: "update_node", id: "n3", link: "$bv", label: "Check budget" },
    { op: "update_project", name: "Procurement" },
  ] }, "agent"));
  const after = (await current(store, id)).project;

  const undone = ok(await store.undo(id, batch.seq, "user"));
  const u = (await current(store, id)).project;
  assert.deepEqual(content(u), content(before));
  assert.equal(u.seq, batch.seq + 1);
  assert.equal(u.nextId, after.nextId, "undo never lowers nextId");
  assert.equal(u.diagrams[0].version, u.seq, "the restored diagram has a new version");
  assert.equal(undone.summary, `undo ${batch.seq}: ${batch.summary}`);
  await fileMatches(store, dir, id);

  const redone = ok(await store.undo(id, undone.seq, "user", true));
  assert.deepEqual(content((await current(store, id)).project), content(after));
  await fileMatches(store, dir, id);

  const again = ok(await store.undo(id, redone.seq, "user"));
  const next = ok(await store.edit(id, addNode("d1", again.seq, "End"), "agent"));
  assert.ok(Number(next.refs.$x.slice(1)) >= after.nextId, "ids handed out before an undo are never handed out again");
  assert.equal((await current(store, id)).redo, undefined, "a new change clears redo");
});

test("undo must name the change it reverses: a stale seq is a CONFLICT and changes nothing", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  ok(await store.edit(id, addNode("d1", 1, "A"), "agent"));
  const b = ok(await store.edit(id, addNode("d1", 2, "B"), "user"));
  const before = structuredClone((await current(store, id)).project);
  const bytes = await readFile(fileOf(dir, id));
  const stale = failure(await store.undo(id, 2, "agent"));
  assert.equal(stale.code, "CONFLICT");
  assert.match(stale.message, new RegExp(`would now reverse change ${b.seq} \\(user: `));
  assert.equal(failure(await store.undo(id, 3, "agent", true)).code, "NOT_FOUND", "nothing to redo");
  assert.deepEqual((await current(store, id)).project, before);
  assert.deepEqual(await readFile(fileOf(dir, id)), bytes);
});

test("a file changed outside the app is reloaded; a restored older copy keeps seq and ids moving forward", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const path = fileOf(dir, id);
  ok(await store.edit(id, addNode("d1", 1, "Start"), "agent"));
  const backup = await readFile(path, "utf8"); // what GOD copied aside
  ok(await store.edit(id, { expected: { d1: 2 }, ops: [{ op: "add_node", diagram: "d1", kind: "end", label: "End" }, { op: "add_diagram", title: "Extra" }] }, "agent"));
  const b = (await current(store, id)).project;

  await writeFile(path, backup); // ...and copies back while the app runs
  const r = await current(store, id);
  assert.deepEqual(r.project.diagrams.map((d) => d.nodes.map((n) => n.label)), [["Start"]]);
  assert.equal(r.project.seq, b.seq + 1);
  assert.equal(r.project.nextId, b.nextId);
  assert.ok(r.project.diagrams.every((d) => d.version === r.project.seq), "every diagram has a new version");
  assert.equal(r.undo, undefined, "undo history belonged to the replaced file");
  assert.equal(r.changes.at(-1)?.actor, "disk");

  assert.equal(failure(await store.edit(id, addNode("d1", b.diagrams[0].version, "x"), "agent")).code, "CONFLICT");
  const next = ok(await store.edit(id, addNode("d1", r.project.seq, "x"), "agent"));
  assert.equal(next.refs.$x, `n${b.nextId}`, "no id from before the restore is reused");
  await fileMatches(store, dir, id);
});

test("an invalid file is CORRUPT: refused, never overwritten, listed with its error; fixing it recovers", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const path = fileOf(dir, id);
  const good = await readFile(path, "utf8");
  for (const [bad, problem] of [[good.replace('"title": "PO"', '"title": "PO", "lable": 1'), /lable/], ["{ not json", /not valid JSON/]] as const) {
    await writeFile(path, bad);
    const r = failure(await store.get(id));
    assert.equal(r.code, "CORRUPT");
    assert.match(r.message, problem);
    assert.equal(failure(await store.edit(id, addNode("d1", 1, "x"), "agent")).code, "CORRUPT");
    assert.equal(failure(await store.undo(id, 1, "agent")).code, "CORRUPT");
    assert.equal(await readFile(path, "utf8"), bad, "never overwritten");
    const [listed] = await store.list();
    assert.ok("error" in listed && listed.error.startsWith("CORRUPT"));
  }
  await writeFile(path, good);
  assert.equal((await current(store, id)).project.name, "PO");
});

test("a project whose file was deleted outside the app is gone", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  await rm(fileOf(dir, id));
  assert.equal(failure(await store.get(id)).code, "NOT_FOUND");
  assert.deepEqual(await store.list(), []);
});

test("opening the store removes temp files left by a crash mid-write", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "po.json.123-1.tmp"), "half a file");
  await openStore(dir);
  assert.deepEqual(await readdir(dir), []);
});

/** Holds `path` open the way an editor or antivirus does (read access, sharing read only): rename-over then fails with EPERM. */
function hold(path: string, ms: number) {
  const script = `$f = [System.IO.File]::Open('${path.replaceAll("'", "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('locked'); Start-Sleep -Milliseconds ${ms}; $f.Close()`;
  const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "inherit"] });
  const done = new Promise<void>((resolve) => ps.on("exit", () => resolve()));
  const locked = new Promise<void>((resolve, reject) => {
    ps.stdout.on("data", (b: Buffer) => b.toString().includes("locked") && resolve());
    ps.on("error", reject);
    ps.on("exit", () => reject(new Error("PowerShell exited before it held the file")));
  });
  return { locked, done };
}
const windows = process.platform === "win32";

test("Windows: while another program holds the file, the edit retries, then fails UNAVAILABLE with nothing changed", { skip: !windows }, async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const path = fileOf(dir, id);
  const before = structuredClone((await current(store, id)).project);
  const bytes = await readFile(path);
  const h = hold(path, 3000);
  await h.locked;
  const started = Date.now();
  const r = failure(await store.edit(id, addNode("d1", 1, "Start"), "agent"));
  const took = Date.now() - started;
  await h.done;
  assert.equal(r.code, "UNAVAILABLE");
  assert.match(r.message, /EPERM|EACCES|EBUSY/);
  assert.ok(took >= 1400, `gave up after ${took} ms of retrying`);
  assert.deepEqual((await current(store, id)).project, before);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith(".tmp")), [], "the temp file is removed");
});

test("Windows: a file released while the edit is retrying gets written", { skip: !windows }, async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("PO", "test"));
  const h = hold(fileOf(dir, id), 400);
  await h.locked;
  const r = await store.edit(id, addNode("d1", 1, "Start"), "agent");
  await h.done;
  ok(r);
  await fileMatches(store, dir, id);
});

/** Deterministic random numbers, so a failing fuzz run replays exactly. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A random batch against `p`: mostly plausible ops, so the project grows and removals hit groups, links and refs,
 * plus deliberate mistakes (missing ids, self-links, cross-diagram edges, stale versions) that must change nothing.
 */
function randomBatch(p: ProjectFile, rand: () => number) {
  const chance = (x: number) => rand() < x;
  const wrong = () => chance(0.04);
  const pick = <T>(xs: T[]): T | undefined => xs[Math.floor(rand() * xs.length)];
  const kinds = ["start", "end", "process", "decision", "note", "group"];
  const linkable = (kind: string) => kind === "process" || kind === "decision";
  const diagrams = p.diagrams.map((d) => d.id);
  const nodesIn = new Map(p.diagrams.map((d) => [d.id, d.nodes.map((n) => ({ id: n.id, kind: n.kind as string }))]));
  const edges = p.diagrams.flatMap((d) => d.edges.map((e) => e.id));
  const forget = <T>(xs: T[], x: T) => xs.includes(x) && xs.splice(xs.indexOf(x), 1);
  const ops: Record<string, unknown>[] = [];
  let refs = 0;
  for (let i = 0, count = 1 + Math.floor(rand() * 6); i < count; i++) {
    const d = pick(diagrams)!;
    const nodes = nodesIn.get(d) ?? [];
    const groups = nodes.filter((n) => n.kind === "group");
    const plain = nodes.filter((n) => n.kind !== "group");
    const someRef = () => (wrong() ? "n99999" : (pick(nodes)?.id ?? d)); // a weak ref: a node here, or the diagram
    const other = () => (wrong() ? d : (pick(diagrams.filter((x) => x !== d)) ?? d)); // a link target; its own diagram is a mistake
    const ref = `$r${refs++}`;
    // Weighted towards adding, so the project grows; an op with no valid target is skipped, not sent doomed.
    switch (pick([0, 0, 0, 0, 3, 3, 3, 4, 4, 5, 6, 7, 8, 9, 10, 11])) {
      case 0: {
        const kind = pick(kinds)!;
        ops.push({
          op: "add_node", ref, diagram: d, kind, label: `node ${i}`,
          ...(linkable(kind) && chance(0.4) ? { link: other() } : {}),
          ...(kind !== "group" && groups.length && chance(0.4) ? { group: pick(groups)!.id } : {}),
          ...(chance(0.15) ? { refs: [pick(diagrams), someRef()] } : {}),
          ...(chance(0.1) ? { x: Math.floor(rand() * 900), y: Math.floor(rand() * 600) } : {}),
        });
        nodes.push({ id: ref, kind });
        break;
      }
      case 3: {
        const [a, b] = [pick(plain), pick(plain)];
        if (!a || !b || (a === b && !wrong())) break;
        const elsewhere = wrong() ? pick(p.diagrams.flatMap((x) => x.nodes))?.id : undefined;
        ops.push({ op: "add_edge", from: a.id, to: elsewhere ?? b.id, ...(chance(0.3) ? { label: "yes" } : {}) });
        break;
      }
      case 4: {
        const n = pick(nodes);
        if (!n) break;
        const isPlain = n.kind !== "group";
        ops.push({
          op: "update_node", id: wrong() ? "n99999" : n.id,
          ...(chance(0.5) ? { label: `renamed ${i}` } : {}),
          ...(isPlain && chance(0.1) ? { kind: pick(kinds.slice(0, 5)) } : {}),
          ...(linkable(n.kind) && chance(0.3) ? { link: chance(0.4) ? null : other() } : {}),
          ...(isPlain && chance(0.3) ? { group: groups.length && chance(0.6) ? pick(groups)!.id : null } : {}),
          ...(chance(0.15) ? { refs: chance(0.3) ? null : [someRef()] } : {}),
          ...(chance(0.2) ? { x: Math.floor(rand() * 900) - 100, y: Math.floor(rand() * 600) } : {}),
          ...(chance(0.1) ? { description: chance(0.5) ? null : "why it exists" } : {}),
        });
        break;
      }
      case 5: {
        const n = pick(nodes);
        if (!n) break;
        ops.push({ op: "remove_node", id: wrong() ? "n99999" : n.id });
        forget(nodes, n);
        break;
      }
      case 6: {
        const e = pick(edges);
        if (!e) break;
        const id = wrong() ? "e99999" : e;
        ops.push(chance(0.5) ? { op: "remove_edge", id } : { op: "update_edge", id, ...(chance(0.5) ? { label: null } : { label: "no" }) });
        if (ops.at(-1)!.op === "remove_edge") forget(edges, e);
        break;
      }
      case 7:
        ops.push({ op: "add_diagram", ref, title: `diagram ${i}`, ...(chance(0.3) ? { direction: "TB" } : {}) });
        diagrams.push(ref);
        nodesIn.set(ref, []);
        break;
      case 8: {
        if (d === p.root && !wrong()) break;
        // Usually unlink its blocks first, in the same batch; otherwise IN_USE refuses it.
        if (chance(0.7)) for (const x of p.diagrams) for (const n of x.nodes) if (n.link === d) ops.push({ op: "update_node", id: n.id, link: null });
        ops.push({ op: "remove_diagram", id: d });
        forget(diagrams, d);
        break;
      }
      case 9:
        ops.push({ op: "update_diagram", id: d, title: `retitled ${i}`, ...(chance(0.3) ? { direction: "TB" } : {}) });
        break;
      case 10:
        ops.push({ op: "arrange", diagram: d, ...(chance(0.8) ? { discard_manual: true } : {}) });
        break;
      default:
        ops.push(chance(0.3) ? { op: "set_root", id: d } : { op: "update_project", description: chance(0.5) ? null : "fuzzed" });
    }
  }
  if (!ops.length) ops.push({ op: "update_project", description: "fuzzed" });
  const expected: Record<string, number> = Object.fromEntries(p.diagrams.map((d) => [d.id, d.version]));
  if (chance(0.03)) expected[pick(p.diagrams)!.id] -= 1;
  if (chance(0.03)) delete expected[pick(p.diagrams)!.id];
  return { expected, ops };
}

const idsOf = (p: ProjectFile) => new Set(p.diagrams.flatMap((d) => [d.id, ...d.nodes.map((n) => n.id), ...d.edges.map((e) => e.id)]));

test("fuzz: 300 random batches, undos and redos keep the project valid; failed ones change nothing", async (t) => {
  const { dir, store } = await fresh(t);
  const { id } = ok(await store.create("Fuzz", "test"));
  const path = fileOf(dir, id);
  const rand = mulberry32(20261209);
  const seen = idsOf((await current(store, id)).project); // every id ever handed out
  const tally = { saved: 0, refused: 0, undone: 0 };
  const reasons = new Map<string, number>(); // why changes were refused, to see what the fuzz exercises
  for (let round = 0; round < 300; round++) {
    const state = await current(store, id);
    const before = structuredClone(state.project);
    const bytes = await readFile(path, "utf8");
    let r: { ok: boolean };
    let isEdit = true;
    if (rand() < 0.12 && (state.undo || state.redo)) {
      isEdit = false;
      const redo = !state.undo || (!!state.redo && rand() < 0.4);
      const step = (redo ? state.redo : state.undo)!;
      r = await store.undo(id, rand() < 0.1 ? step.seq + 1 : step.seq, "fuzz", redo);
    } else {
      r = await store.edit(id, randomBatch(state.project, rand), "fuzz");
    }
    const after = (await current(store, id)).project;
    const text = await readFile(path, "utf8");
    if (!r.ok) {
      tally.refused++;
      const why = (r as Fail).message.replace(/\$r\d+/g, "$r").replace(/\b[dne]\d+\b/g, "#").replace(/\d+/g, "N").slice(0, 80);
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
      assert.deepEqual(after, before, `round ${round}: a refused change altered memory: ${(r as Fail).message}`);
      assert.equal(text, bytes, `round ${round}: a refused change altered the file`);
      continue;
    }
    isEdit ? tally.saved++ : tally.undone++;
    const valid = checkProject(after);
    assert.ok(valid.ok, `round ${round}: ${valid.ok ? "" : valid.problems.join("; ")}`);
    const onDisk = parseProject(text);
    assert.ok(onDisk.ok);
    assert.deepEqual(onDisk.project, after, `round ${round}: the file differs from memory`);
    assert.ok(after.seq > before.seq && after.nextId >= before.nextId, `round ${round}: seq or nextId went back`);
    for (const d of after.diagrams) {
      const old = before.diagrams.find((x) => x.id === d.id);
      assert.ok(!old || d.version >= old.version, `round ${round}: ${d.id} version went back`);
    }
    const known = idsOf(before);
    for (const x of idsOf(after)) {
      if (isEdit && !known.has(x)) assert.ok(!seen.has(x), `round ${round}: id ${x} was reused`);
      seen.add(x);
    }
  }
  t.diagnostic(`saved ${tally.saved}, refused ${tally.refused}, undo/redo ${tally.undone}`);
  const grown = (await current(store, id)).project;
  const size = { diagrams: grown.diagrams.length, nodes: grown.diagrams.reduce((n, d) => n + d.nodes.length, 0) };
  t.diagnostic(`final project: ${JSON.stringify(size)}`);
  for (const [why, n] of [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 12)) t.diagnostic(`refused ${n}× ${why}`);
  assert.ok(tally.saved >= 100 && tally.refused >= 40 && tally.undone >= 10, `the fuzz must exercise every path: ${JSON.stringify(tally)}`);
});
