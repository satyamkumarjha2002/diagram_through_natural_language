// Project files: one JSON file per project in `dir`, the only thing that persists. Requests run one at a time
// under one lock, and a change reaches memory only after its file is written (temp file + rename), so a failed
// write leaves both exactly as they were. Undo/redo and the change log live in memory and reset on restart
// (GOD's decision, plan §5.6).
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkProject, issues, label, newlyDetached, parseProject, serialize } from "../shared/model.ts";
import type { Id, ProjectFile } from "../shared/model.ts";
import { settle } from "./layout.ts";
import { applyBatch, fail } from "./ops.ts";
import type { Fail } from "./ops.ts";

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/; // Windows reserves these names, even with an extension
const HISTORY = 100;
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]); // an antivirus, indexer or editor holding the file
const RETRY_MS = [20, 40, 80, 160, 200, 200, 200, 200, 200, 200]; // 1.5 s in all

export interface Change { seq: number; actor: string; summary: string; diagrams: Id[] }
// One undo or redo step. Its seq is the change it reverses, as the change log lists it.
interface Step extends Change { before: ProjectFile; after: ProjectFile }
interface Entry {
  project?: ProjectFile; // the last valid state
  problems?: string[]; // set while the file on disk is invalid (CORRUPT)
  text?: string; // the file's bytes as last written or read
  mtime?: number;
  size?: number;
  undo: Step[];
  redo: Step[];
  log: Change[];
}

export type Store = Awaited<ReturnType<typeof openStore>>;

/** `onChange` hears every committed change (live events); it runs after the change is saved and cannot undo it. */
export async function openStore(dir: string, onChange: (project: string, change: Change) => void = () => {}) {
  await mkdir(dir, { recursive: true });
  for (const f of await readdir(dir)) if (f.endsWith(".tmp")) await rm(join(dir, f), { force: true }); // left by a crash mid-write
  const entries = new Map<string, Entry>();
  const file = (id: string) => join(dir, `${id}.json`);
  let tail: Promise<unknown> = Promise.resolve();
  let temps = 0;

  function record(id: string, entry: Entry, change: Change) {
    push(entry.log, change);
    try {
      onChange(id, change);
    } catch (e) {
      console.error(`change listener failed for ${id} change ${change.seq}:`, e); // the change itself is saved
    }
  }

  // ponytail: one lock for every request; per-project locks only if several agents edit different projects at once.
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  }

  /** The project as the file holds it now. A file changed outside the app is picked up here, on the next request. */
  async function load(id: string): Promise<{ ok: true; entry: Entry; project: ProjectFile } | Fail> {
    const missing = fail("NOT_FOUND", `there is no project "${id}" (list_projects shows them)`);
    if (!PROJECT_ID.test(id) || DEVICE.test(id)) return missing;
    const path = file(id);
    const st = await stat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    });
    if (!st) {
      entries.delete(id);
      return missing;
    }
    let entry = entries.get(id);
    if (!entry || entry.mtime !== st.mtimeMs || entry.size !== st.size)
      entry = absorb(id, entry, await readFile(path, "utf8"), st.mtimeMs, st.size);
    if (entry.problems) {
      const head = `${path} is not a valid project file, so it is not used and will not be overwritten. Fix it or copy a backup over it; the app picks it up on the next request`;
      return fail("CORRUPT", `${head}. ${entry.problems.slice(0, 10).join("; ")}`, { problems: entry.problems });
    }
    return { ok: true, entry, project: entry.project! };
  }

  function absorb(id: string, entry: Entry | undefined, text: string, mtime: number, size: number): Entry {
    if (!entry) entries.set(id, (entry = { undo: [], redo: [], log: [] }));
    const same = entry.text === text;
    Object.assign(entry, { text, mtime, size });
    if (same) return entry; // touched but not changed, e.g. saved by an editor without edits
    const r = parseProject(text);
    if (!r.ok) {
      entry.problems = r.problems;
      return entry;
    }
    delete entry.problems;
    const prev = entry.project;
    if (!prev) {
      entry.project = r.project; // first load
      return entry;
    }
    // Changed outside the app (a hand edit, a restored copy): taken as a new change by "disk". Every diagram
    // gets a new version, so whoever read the old ones must re-read; seq and nextId never go back, so no version
    // or id is ever reused. Undo is cleared: its snapshots belong to the history the file replaced.
    const seq = Math.max(prev.seq, r.project.seq) + 1;
    const nextId = Math.max(prev.nextId, r.project.nextId);
    entry.project = { ...r.project, seq, nextId, diagrams: r.project.diagrams.map((d) => ({ ...d, version: seq })) };
    entry.undo = [];
    entry.redo = [];
    record(id, entry, { seq, actor: "disk", summary: "file changed outside the app; reloaded", diagrams: entry.project.diagrams.map((d) => d.id) });
    return entry;
  }

  /** Validates, writes, and only then makes `next` the project in memory. Returns a Fail, or nothing on success. */
  async function save(id: string, entry: Entry, next: ProjectFile): Promise<Fail | undefined> {
    const v = checkProject(next);
    if (!v.ok) return fail("INVALID", `the change would make the project invalid, so nothing was saved (a bug in the workspace): ${v.problems.join("; ")}`);
    const text = serialize(v.project); // zod's output: keys in schema order, so the file is byte-stable
    const path = file(id);
    try {
      await writeAtomic(path, text);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? String(e);
      return fail("UNAVAILABLE", `could not write ${path} (${code}), so nothing was saved. If another program has the file open, close it and retry.`);
    }
    const st = await stat(path).catch(() => undefined); // if this fails, the next request re-reads and finds the same bytes
    // Memory holds what the file holds, key order too: a review's fingerprint hashes the page as JSON, so a page
    // confirmed in memory must still be checked when the file is read again.
    Object.assign(entry, { project: v.project, text, mtime: st?.mtimeMs, size: st?.size });
  }

  /** A flushed temp file in the same folder, renamed over the file: readers see the old file or the new one, never half. */
  async function writeAtomic(path: string, text: string) {
    const tmp = `${path}.${process.pid}-${++temps}.tmp`;
    try {
      await writeFile(tmp, text, { flush: true });
      for (let attempt = 0; ; attempt++) {
        try {
          return await rename(tmp, path);
        } catch (e) {
          if (attempt >= RETRY_MS.length || !RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
          await sleep(RETRY_MS[attempt]);
        }
      }
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** The ids of the project files in the folder, valid or not. */
  const ids = async () =>
    (await readdir(dir)).sort().flatMap((f) => {
      const id = f.endsWith(".json") ? f.slice(0, -5) : "";
      return PROJECT_ID.test(id) && !DEVICE.test(id) ? [id] : [];
    });

  return {
    /** Every project file in the folder; an invalid one is listed with its error. */
    list: () =>
      locked(async () => {
        const out: ({ id: string; name: string; diagrams: number; seq: number } | { id: string; error: string })[] = [];
        for (const id of await ids()) {
          const s = await load(id);
          if (s.ok) out.push({ id, name: s.project.name, diagrams: s.project.diagrams.length, seq: s.project.seq });
          else if (s.code !== "NOT_FOUND") out.push({ id, error: `${s.code}: ${s.message}` });
        }
        return out;
      }),

    /**
     * A new project whose id (its file name) comes from the name; its root diagram is d1. One project per name: a
     * second one would list the same system twice, so it is refused and the answer names the project that has the name.
     */
    create: (name: string, actor: string, direction: "LR" | "TB" = "LR") =>
      locked(async () => {
        const named = label.safeParse(name);
        if (!named.success) return fail("INVALID", `name: ${issues(named.error).join("; ")}`);
        for (const other of await ids()) {
          const s = await load(other);
          if (s.ok && sameName(s.project.name, name))
            return fail("IN_USE", `a project named "${s.project.name}" already exists (id ${other}): use that one (get_project) instead of creating it again. Nothing was created.`, { existing: other });
        }
        const base = slug(name);
        let id = base;
        // The files decide which ids are taken: a project whose file was removed while the app runs frees its id.
        for (let n = 2; DEVICE.test(id) || (await exists(file(id))); n++)
          id = `${base.slice(0, 38 - String(n).length).replace(/-+$/, "")}-${n}`;
        const project: ProjectFile = {
          format: 1, name, root: "d1", seq: 1, nextId: 2,
          diagrams: [{ id: "d1", title: name, direction, layout: "auto", version: 1, nodes: [], edges: [] }],
        };
        const entry: Entry = { undo: [], redo: [], log: [] };
        const failed = await save(id, entry, project);
        if (failed) return failed;
        entries.set(id, entry);
        record(id, entry, { seq: 1, actor, summary: `created project ${name}`, diagrams: ["d1"] });
        return { ok: true as const, id, root: "d1", versions: { d1: 1 } };
      }),

    /** The project, the last 20 changes (since restart), and what undo and redo would reverse next. */
    get: (id: string) =>
      locked(async () => {
        const s = await load(id);
        if (!s.ok) return s;
        const next = (steps: Step[]) => {
          const x = steps.at(-1);
          return x && { seq: x.seq, actor: x.actor, summary: x.summary };
        };
        return { ok: true as const, project: s.project, changes: s.entry.log.slice(-20), undo: next(s.entry.undo), redo: next(s.entry.redo) };
      }),

    /** Applies one batch (see ops.ts): all of it is saved, or none of it. `internal`: the workspace's own batch (a review). */
    edit: (id: string, input: unknown, actor: string, internal = false) =>
      locked(async () => {
        const s = await load(id);
        if (!s.ok) return s;
        const r = applyBatch(s.project, input, internal);
        if (!r.ok) {
          if (r.code === "CONFLICT") r.changes_since = since(s.entry.log, r.stale as { diagram: Id; expected: number }[]);
          return r;
        }
        r.warnings.push(...(await settle(r))); // positions, before the save: the file never holds an unplaced node
        const failed = await save(id, s.entry, r.project);
        if (failed) return failed;
        const seq = r.project.seq;
        push(s.entry.undo, { seq, actor, summary: r.summary, diagrams: r.changed, before: s.project, after: r.project });
        s.entry.redo = [];
        record(id, s.entry, { seq, actor, summary: r.summary, diagrams: r.changed });
        const { project, changed, unplaced, ...rest } = r;
        return { ...rest, seq, versions: versions(project, changed) };
      }),

    /**
     * Reverses the change `seq`, which must be the one undo (or redo) would reverse next: nobody blindly undoes a
     * change they have not seen. The reversal is itself a new change: new seq, new versions, ids not reused.
     */
    undo: (id: string, seq: number, actor: string, redo = false) =>
      locked(async () => {
        const s = await load(id);
        if (!s.ok) return s;
        const { entry, project } = s;
        const [from, to] = redo ? [entry.redo, entry.undo] : [entry.undo, entry.redo];
        const verb = redo ? "redo" : "undo";
        const step = from.at(-1);
        if (!step) return fail("NOT_FOUND", `there is nothing to ${verb} (the history starts at the last restart)`);
        if (step.seq !== seq) {
          const latest = { seq: step.seq, actor: step.actor, summary: step.summary };
          return fail("CONFLICT", `${verb} would now reverse change ${step.seq} (${step.actor}: ${step.summary}), not ${seq}. Nothing was changed; re-read with get_project.`, { [verb]: latest });
        }
        const next = restore(project, redo ? step.after : step.before, step.diagrams, project.seq + 1);
        const failed = await save(id, entry, next);
        if (failed) return failed;
        from.pop();
        to.push({ ...step, seq: next.seq }); // reversing this new change is the opposite step
        const summary = `${verb} ${seq}: ${step.summary}`;
        record(id, entry, { seq: next.seq, actor, summary, diagrams: step.diagrams });
        return { ok: true as const, seq: next.seq, versions: versions(next, step.diagrams), summary, detached: newlyDetached(project, next) };
      }),
  };
}

/** Undo/redo as a new change: `target`'s content for the diagrams the step changed, the current state for the rest. */
function restore(current: ProjectFile, target: ProjectFile, changed: Id[], seq: number): ProjectFile {
  const now = new Map(current.diagrams.map((d) => [d.id, d]));
  return {
    ...target,
    seq,
    nextId: current.nextId, // ids already handed out are never handed out again
    diagrams: target.diagrams.map((d) => (changed.includes(d.id) ? { ...d, version: seq } : (now.get(d.id) ?? d))),
  };
}

/** What happened to the stale diagrams after the versions the caller read, as far as this run remembers. */
const since = (log: Change[], stale: { diagram: Id; expected: number }[]) =>
  log
    .filter((c) => stale.some((s) => c.seq > s.expected && c.diagrams.includes(s.diagram)))
    .map(({ seq, actor, summary }) => ({ seq, actor, summary }));

const versions = (p: ProjectFile, ids: Id[]) =>
  Object.fromEntries(p.diagrams.filter((d) => ids.includes(d.id)).map((d) => [d.id, d.version]));

const push = <T>(list: T[], x: T) => {
  list.push(x);
  if (list.length > HISTORY) list.shift();
};

const exists = (path: string) => stat(path).then(() => true, () => false);

/** Two names for one project: equal once case and punctuation are ignored ("Constra AI", "constra_ai"). */
function sameName(a: string, b: string) {
  const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim(); // marks stay: they are the vowels of Devanagari
  return key(a) ? key(a) === key(b) : a === b; // a name of punctuation only has no key: then only the same text is the same name
}

/** "Purchase Order" → "purchase-order", "Ünïcödé" → "unicode"; a name with no Latin letters or digits → "project". */
const slug = (name: string) =>
  name
    .normalize("NFKD") // "é" → "e" + a combining accent, which is then dropped
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "") || "project";
