# M0 spike results (2026-12-09)

Purpose: confirm or refute the design's hypotheses before any product code (plan §7, M0).
Spike code was throwaway (session scratchpad); this file is the record.

**Environment:** Windows 11, Node v24.23.0, npm 11.21.3, Claude Code 2.1.340.
**Exact versions installed:** `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/node` 2.1.2,
`@modelcontextprotocol/client` 2.5.0, `@xyflow/react` 12.12.1, `elkjs` 0.12.2, `esbuild` 0.28.2,
`react`/`react-dom` 19.3.1, `zod` 4.6.7.

**Verdict: all hypotheses Confirmed; none Refuted. The design stands; no revision needed before M1.**

| # | Hypothesis | Result | Evidence |
|---|---|---|---|
| 1 | Claude Code reaches an SDK v2 stateless handler, run as type-stripped `.ts`, behind our own guard | **Confirmed** | Headless `claude -p --mcp-config … --strict-mcp-config` called the tool and returned its result. Server log: Claude Code sends protocol `2026-07-28`, `Host: 127.0.0.1:<port>`, `Content-Type: application/json`, **no `Origin`**. The SDK client (2.5.0) negotiated `2025-11-25`; `createMcpHandler` served both eras. |
| 2 | The guard blocks hostile requests | **Confirmed** | Wrong Host → 403 · `Origin: http://localhost:3000` → 403 · `Origin: null` → 403 · `text/plain` → 415 · own origin + JSON reaches the handler. |
| 3 | elkjs runs under Node ESM; group children come back relative to the group | **Confirmed** | Default import of `elkjs/lib/elk.bundled.js` works. Group at (597,32); its children at (16,32) and (216,32) = relative. Edges declared at the root that cross the group boundary lay out fine. |
| 4 | ELK layout is fast enough (target: edit incl. layout + write < 300 ms at 100 nodes) | **Confirmed** | 100 nodes / 131 edges (incl. back-edges and labels): 179 ms cold, 77–133 ms warm. |
| 5 | ELK is deterministic | **Confirmed (geometry)** | Geometry identical across 5 runs and across fresh instances. Raw output JSON differs only in an incidental `$H` identity field. |
| 6 | `rename` replaces the file on Windows; EPERM while another process holds it; retry recovers | **Confirmed** | Replace works (`writeFile` with `{flush:true}` + `renameSync`). While a PowerShell process held the file with `FileShare.Read`, rename failed with **EPERM**; the retry loop succeeded right after release (2 s hold → 19 attempts). |
| 7 | zod keeps a byte-stable round trip | **Confirmed** | `strictObject` output keys follow **schema order**: our own files round-trip byte-identical, and out-of-order input is normalised. Unknown key `lable` is rejected with its exact path (`nodes[0]`). Parsing 5,000 nodes takes 5–16 ms. |
| 8 | esbuild bundles React 19 + React Flow CSS in memory at boot | **Confirmed** | 856 ms cold; `app.js` 1.5 MB (unminified), `app.css` 18 KB. Works although npm 11 blocked esbuild's postinstall script (the platform binary comes via optional dependencies). |
| 9 | React Flow 12 renders nodes at server-computed sizes | **Confirmed** | 20 nodes: **0** size mismatches between the specified and rendered width/height. |
| 10 | Character-count label wrapping fits real labels | **Confirmed** | 19/19 realistic labels fit (process, decision diamond, start/end pill, note). Only the deliberate worst case (all-"W") clipped, and the per-line ellipsis caught it as designed. |
| 11 | A strict CSP doesn't break React Flow | **Confirmed** | `default-src 'self'; frame-ancestors 'none'` + `nosniff`: no console violations, full rendering. |
| 12 | `node:test` runs `.ts` tests without a runner dependency | **Confirmed** | `node --test "<dir>/*.test.ts"` ran and passed. |

## Implementation rules learned (carry into M1–M3)
- **Keep our own exact-origin guard.** The SDK's `originValidation`/`hostHeaderValidation` compare the
  **hostname only, ignoring the port**: a page on another local dev server (e.g. `localhost:3000`) would pass.
  That would break acceptance test (10).
- **Every tool reply carries its full content in `structuredContent`.** Claude Code showed the model the
  `structuredContent` (`{"pong":"hello-m0"}`), not the text. This confirms the Viveka convention.
- **Copy only x/y/width/height out of ELK results**, never ELK's own objects (`$H` noise), and **round to
  integers** (ELK emits values like `2981.3333333333335`).
- Starting size constants (line height 18 px at 13 px system font):

  | Kind | Width | Chars per line | Max lines |
  |---|---|---|---|
  | process | 200 | 24 | 4 |
  | decision | 220 | 16 | 3 |
  | start / end | 140 | 16 | 2 |
  | note | 200 | 26 | 6 |

- File-lock retry budget: about 1.5 s. A lock held longer returns UNAVAILABLE with nothing changed, as designed.
