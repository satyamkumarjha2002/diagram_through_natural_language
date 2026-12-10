// The REST API the page uses (server/main.ts). The server is the only source of truth: the page never changes its own
// copy of a project, it sends an edit and reloads.
import type { Id, ProjectFile } from "../shared/model.ts";

export interface Change { seq: number; actor: string; summary: string; diagrams: Id[] }
export interface Step { seq: number; actor: string; summary: string }
export interface Loaded { project: ProjectFile; changes: Change[]; undo?: Step; redo?: Step }
export type ProjectInfo = { id: string; name: string; diagrams: number; seq: number } | { id: string; error: string };
export interface Failure { ok: false; code: string; message: string }
export interface Saved { ok: true; seq: number; refs: Record<string, Id>; warnings: string[]; summary: string; detached: Id[] }
export interface Event extends Change { project: string }

/** GET when there is no body, POST otherwise. A server that is not running answers as UNAVAILABLE. */
export async function call<T>(path: string, body?: unknown): Promise<({ ok: true } & T) | Failure> {
  try {
    const r = await fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) {
    return { ok: false, code: "UNAVAILABLE", message: `the workspace is not reachable (${String(e)}); is it running?` };
  }
}
