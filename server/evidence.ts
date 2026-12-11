// Citations checked against the code they cite. The workspace runs on the machine that holds the repository, so it
// opens the file itself: a citation that does not hold is refused before a reader ever sees it, and a review shows
// the cited lines beside the claim. Files are read at the project's recorded revision when it has one (git), so a
// citation stays true to the code the page was drawn from even after the working tree moves on.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Evidence, Source } from "../shared/model.ts";

const run = promisify(execFile);
const MAX_BYTES = 4 * 1024 * 1024;
const SHOWN = 30; // lines of code shown for one citation in a review

/** "app.py:230-239 (mount_aisha_chat)" */
export const cite = (e: Evidence) => `${e.file}${e.lines ? `:${e.lines[0] === e.lines[1] ? e.lines[0] : `${e.lines[0]}-${e.lines[1]}`}` : ""}${e.symbol ? ` (${e.symbol})` : ""}`;

/** Reads the files of one source, each once: their lines, or why they cannot be read. */
export function openSource(src: Source) {
  const files = new Map<string, Promise<string[] | string>>();
  let usable: Promise<string | undefined> | undefined;

  /** Why the source as a whole cannot be used, or nothing. */
  const problem = () =>
    (usable ??= (async () => {
      if (!isAbsolute(src.root)) return `the source root "${src.root}" is not an absolute path`;
      const st = await stat(src.root).catch(() => undefined);
      if (!st?.isDirectory()) return `the source root "${src.root}" is not a folder on this machine`;
      if (src.revision) {
        const known = await run("git", ["-C", src.root, "rev-parse", "--verify", "--quiet", `${src.revision}^{commit}`]).then(
          () => true,
          () => false,
        );
        if (!known) return `revision ${src.revision} is not a commit in ${src.root} (git rev-parse HEAD there gives the current one)`;
      }
    })());

  const read = async (file: string): Promise<string[] | string> => {
    const why = await problem();
    if (why) return why;
    const posix = file.replace(/\\/g, "/");
    const rel = relative(src.root, resolve(src.root, posix));
    if (isAbsolute(posix) || rel.startsWith("..") || isAbsolute(rel)) return `"${file}" is not a path inside the source root; give it relative to ${src.root}`;
    let text: string;
    try {
      text = src.revision
        ? (await run("git", ["-C", src.root, "show", `${src.revision}:./${posix}`], { maxBuffer: MAX_BYTES, encoding: "utf8" })).stdout
        : await readFile(resolve(src.root, posix), "utf8");
    } catch {
      return src.revision ? `${file} is not in revision ${src.revision}` : `${file} does not exist under ${src.root}`;
    }
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines;
  };
  const lines = (file: string) => {
    const key = file.replace(/\\/g, "/");
    let got = files.get(key);
    if (!got) files.set(key, (got = read(key)));
    return got;
  };

  /** Why this citation does not hold, or nothing. */
  async function check(e: Evidence): Promise<string | undefined> {
    const all = await lines(e.file);
    if (typeof all === "string") return all;
    const [a, b] = e.lines ?? [1, all.length];
    if (e.lines && a > b) return `lines ${a}-${b} run backwards`;
    if (e.lines && b > all.length) return `${e.file} has ${all.length} lines, so lines ${a}-${b} are not in it`;
    if (e.symbol) {
      const range = all.slice(a - 1, b);
      if (range.some((l) => l.includes(e.symbol!))) return;
      const at = all.findIndex((l) => l.includes(e.symbol!));
      return at < 0 ? `"${e.symbol}" does not appear in ${e.file}` : `"${e.symbol}" is not in lines ${a}-${b}; it appears at line ${at + 1}`;
    }
  }

  /** The cited code, numbered, for a reviewer to read beside the claim. */
  async function show(e: Evidence): Promise<{ cite: string; holds: boolean; problem?: string; code?: string }> {
    const why = await check(e);
    const all = await lines(e.file);
    if (typeof all === "string") return { cite: cite(e), holds: false, problem: why };
    let [a, b] = e.lines ?? [0, -1];
    if (!e.lines && e.symbol) {
      const at = all.findIndex((l) => l.includes(e.symbol!));
      if (at >= 0) [a, b] = [Math.max(1, at - 1), Math.min(all.length, at + 4)];
    }
    if (a < 1 || b < a) return { cite: cite(e), holds: !why, ...(why && { problem: why }), code: `(the whole file: ${all.length} lines)` };
    const end = Math.min(b, all.length, a + SHOWN - 1);
    const width = String(end).length;
    const code = all
      .slice(a - 1, end)
      .map((l, i) => `${String(a + i).padStart(width)}  ${l}`)
      .join("\n");
    const more = b > end ? `\n… ${b - end} more line(s)` : "";
    return { cite: cite(e), holds: !why, ...(why && { problem: why }), code: code + more };
  }

  return { problem, check, show };
}

/** Every citation that does not hold, as "n3: app.py:225-227 (x): why". `at` names the block or arrow citing it. */
export async function verify(src: Source, cited: { at: string; evidence: Evidence[] }[]): Promise<string[]> {
  const s = openSource(src);
  const out: string[] = [];
  for (const { at, evidence } of cited)
    for (const e of evidence) {
      const why = await s.check(e);
      if (why) out.push(`${at}: ${cite(e)}: ${why}`);
    }
  return out;
}

/**
 * Citations written as text before evidence had a field of its own, such as meta.source "app.py:225-227, :241;
 * utils/auth.py:201". Best effort, for showing the code in a review: a later ":n" belongs to the file before it.
 */
export function parseCitations(text: string): Evidence[] {
  const out: Evidence[] = [];
  let file: string | undefined;
  for (const part of text.split(/[,;]\s*/)) {
    const m = /^\s*([\w./\\-]+\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?\s*$/.exec(part) ?? /^\s*:(\d+)(?:-(\d+))?\s*$/.exec(part);
    if (!m) continue;
    if (m.length === 4) {
      file = m[1];
      out.push(m[2] ? { file, lines: [Number(m[2]), Number(m[3] ?? m[2])] } : { file });
    } else if (file) out.push({ file, lines: [Number(m[1]), Number(m[2] ?? m[1])] });
  }
  return out.slice(0, 10);
}
