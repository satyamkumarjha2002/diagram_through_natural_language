// The one process (plan §5.1). Bound to 127.0.0.1, it serves the MCP endpoint (/mcp), the REST API the UI uses
// (/api/projects…) and live change events (/api/events). Every request passes the same guard first (plan §5.7).
// Start: npm start (PORT and DATA_DIR override the port and the data folder).
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { build } from "esbuild";
import { z } from "zod";
import { direction, issues } from "../shared/model.ts";
import { routes } from "./layout.ts";
import { mcpServer } from "./mcp.ts";
import { fail } from "./ops.ts";
import type { Fail } from "./ops.ts";
import { openStore } from "./store.ts";

const MAX_BODY = 2 * 1024 * 1024;
const STATUS: Record<Fail["code"], number> = { INVALID: 400, NOT_FOUND: 404, CONFLICT: 409, IN_USE: 409, CORRUPT: 409, UNAVAILABLE: 503 };
const SECURITY = { "content-security-policy": "default-src 'self'; frame-ancestors 'none'", "x-content-type-options": "nosniff" };
const USER = "user"; // the change log's name for edits made through the REST API (the UI)
const CreateBody = z.strictObject({ name: z.string(), direction: direction.optional() });
const UndoBody = z.strictObject({ seq: z.number().int().positive(), redo: z.boolean().optional() });
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>Diagram workspace</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
const ASSET_TYPES: Record<string, string> = { "/app.js": "text/javascript; charset=utf-8", "/app.css": "text/css; charset=utf-8" };

/** The page's code, bundled in memory (plan §5.1): no build step, nothing written, and no URL maps to a file path. */
async function bundle(): Promise<Map<string, Uint8Array> | string> {
  try {
    const r = await build({
      entryPoints: [join(import.meta.dirname, "..", "ui", "main.tsx")],
      ...{ bundle: true, write: false, outdir: "/out", entryNames: "app", format: "esm", jsx: "automatic", target: "es2022", logLevel: "silent" },
      define: { "process.env.NODE_ENV": '"production"' },
    });
    return new Map(r.outputFiles.map((f) => [f.path.replace(/\\/g, "/").replace(/^.*\/out/, ""), f.contents]));
  } catch (e) {
    return String(e); // the page is broken, but MCP and the API still work
  }
}

export async function start({ port = 4800, dir = join(import.meta.dirname, "..", "data") } = {}) {
  const listeners = new Set<ServerResponse>();
  const ui = await bundle();
  if (typeof ui === "string") console.error(`The page could not be built; MCP and the API still work.\n${ui}`);
  /** One event to every open page; answers how many pages are listening. */
  const tell = (event: object) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of listeners) res.write(line);
    return listeners.size;
  };
  const store = await openStore(dir, (project, change) => void tell({ project, ...change }));
  const report = (e: Error) => console.error(`mcp: ${e.message}`);
  const mcp = toNodeHandler(createMcpHandler(() => mcpServer(store, self, (show) => tell({ show })), { onerror: report }), { maxRequestBodySize: MAX_BODY, onerror: report });
  let hosts = new Set<string>(); // filled in once the port is bound: tests listen on port 0
  let origins = new Set<string>();
  let self = ""; // this app's address, for links in MCP replies

  const server = createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    const refuse = (status: number, message: string) => send(res, status, fail("INVALID", message));
    // DNS rebinding: a site whose name resolves to 127.0.0.1 still sends its own name as Host.
    if (!hosts.has(req.headers.host ?? "")) return refuse(403, "unexpected Host header");
    // Browsers send Origin with cross-site requests: only this app's own pages may call it. "null" (sandboxed pages) too is refused.
    if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) return refuse(403, "unexpected Origin header");
    // A cross-site form can post text/plain without asking first; JSON needs a preflight, which the Origin check refuses.
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (req.method !== "GET" && req.method !== "HEAD" && type !== "application/json") return refuse(415, "send application/json");
    // Node reads and drops the unread body after this reply. Closing the socket instead would reset it while the client
    // is still sending, and the client could lose the reply.
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return refuse(413, `the body is larger than ${MAX_BODY} bytes`);
    try {
      await route(req, res);
    } catch (e) {
      console.error(`${req.method} ${req.url} failed:`, e);
      if (res.headersSent) res.destroy();
      else send(res, 500, fail("UNAVAILABLE", `unexpected error in the workspace (${String(e)})`));
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    // The id is passed on as sent: the store accepts only [a-z0-9-], so nothing here can reach another path.
    const [, id, action] = /^\/api\/projects\/([^/]+)(?:\/(edit|undo))?$/.exec(path) ?? [];
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (path === "/mcp") return mcp(req, res);
    if (get && path === "/") {
      if (typeof ui === "string") return void res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(`The page could not be built:\n${ui}`);
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(PAGE);
    }
    const asset = get && typeof ui !== "string" && ASSET_TYPES[path] ? ui.get(path) : undefined;
    if (asset) return void res.writeHead(200, { "content-type": ASSET_TYPES[path], "cache-control": "no-store" }).end(asset);
    if (get && path === "/api/events") return subscribe(res);
    if (get && path === "/api/projects") return send(res, 200, { ok: true, projects: await store.list() });
    if (get && id && !action) {
      const r = await store.get(id);
      if (!r.ok) return answer(res, r);
      // Derived for the page only, outside the store's lock: how ELK routed the edges of each diagram it laid out.
      const drawn: Record<string, Awaited<ReturnType<typeof routes>>> = {};
      for (const d of r.project.diagrams) drawn[d.id] = await routes(d);
      return send(res, 200, { ...r, routes: drawn });
    }
    if (post && path === "/api/projects") return answer(res, await withBody(req, CreateBody, (b) => store.create(b.name, USER, b.direction)));
    if (post && action === "edit") return answer(res, await withBody(req, z.unknown(), (b) => store.edit(id, b, USER)));
    if (post && action === "undo") return answer(res, await withBody(req, UndoBody, (b) => store.undo(id, b.seq, USER, b.redo)));
    send(res, 404, fail("NOT_FOUND", `there is no ${req.method} ${path}`));
  }

  /**
   * Server-sent events: one `data:` line per committed change (the UI refetches on each, and on reconnect), and one
   * `{show}` line when an assistant asks the page to display an item.
   */
  function subscribe(res: ServerResponse) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write(": connected\n\n"); // sends the headers now, so the client sees the stream open
    listeners.add(res);
    res.on("close", () => listeners.delete(res));
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const bound = (server.address() as { port: number }).port;
      hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`]);
      self = `http://127.0.0.1:${bound}`;
      origins = new Set([...hosts].map((h) => `http://${h}`));
      server.off("error", reject);
      resolve();
    });
  });
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of listeners) res.end();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}

const answer = (res: ServerResponse, r: { ok: true } | Fail) => send(res, r.ok ? 200 : STATUS[r.code], r);

/** Reads the JSON body, checks its shape, then runs. A body over the limit sent without Content-Length is read and dropped. */
async function withBody<T>(req: IncomingMessage, schema: z.ZodType<T>, run: (body: T) => Promise<{ ok: true } | Fail>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) return fail("INVALID", `the body is larger than ${MAX_BODY} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail("INVALID", "the body is not valid JSON");
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? run(parsed.data) : fail("INVALID", issues(parsed.error).join("; "));
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4800);
  const dir = process.env.DATA_DIR ?? join(import.meta.dirname, "..", "data");
  try {
    const app = await start({ port, dir });
    const url = `http://127.0.0.1:${app.port}`;
    console.log(`Diagram workspace: ${url}\nData folder: ${dir}\nConnect Claude Code once: claude mcp add --transport http --scope user diagrams ${url}/mcp`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    console.error(`Port ${port} is already in use: the workspace may be running already (http://127.0.0.1:${port}). Stop it, or start with another PORT.`);
    process.exitCode = 1;
  }
}
