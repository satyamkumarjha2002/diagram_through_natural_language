# Diagram workspace

A local workspace where Claude Code draws and edits software diagrams for you, and you watch and edit them live in
the browser. Any block can open its own internal diagram, to any depth. One internal diagram can be shared by many
blocks, and links may loop back to an ancestor.

Everything runs on this machine: no account, no cloud, no paid API. The diagrams are plain JSON files in `data/`.

## Start

Needs Node.js 24 or newer.

```
npm install
npm start
```

Open http://127.0.0.1:4800. Keep `npm start` running while you work; stop it with Ctrl+C.

## Connect Claude Code (once)

```
claude mcp add --transport http --scope user diagrams http://127.0.0.1:4800/mcp
```

`--scope user` makes the workspace available to Claude Code in every folder. `claude mcp list` shows whether it is
connected. The app must be running when Claude Code uses it.

**Codex CLI** (not tested here): add to `~/.codex/config.toml`:

```toml
[mcp_servers.diagrams]
url = "http://127.0.0.1:4800/mcp"
```

ChatGPT and Claude Desktop custom connectors cannot reach a localhost address, so they do not work with it.

## Use

Ask Claude Code in plain words, for example:

- "Create a Purchase Order project: request, budget check, approval, send to vendor."
- "Explain Budget Validation in its own internal diagram."
- "Reuse Budget Validation in the Change Order and Work Order flows."

The page shows each change as it is saved. With **Follow** on, it opens the diagram the agent is changing.

In the page:

| To | Do |
|---|---|
| Open a block's internal diagram | Double-click the block, or click its ▸ badge. ↺ marks a link back to a diagram above it. |
| Go back | Click a breadcrumb; ⌂ for the root; ↑ or Alt+↑ for one level up; the browser's Back button works too. |
| See every block that opens this diagram | **Used in** |
| Find a block or diagram | Ctrl+K |
| Edit | Drag blocks, drag from a handle to connect, Delete to remove, **+ Add**, and the details panel (label, kind, description, rules, inputs, outputs, details, group, internal diagram). |
| Undo, redo | Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y, or ↶ ↷. The tooltip says what will be undone, and by whom. |
| Tidy the layout | **Arrange**, or → LR / ↓ TB to turn the flow. |

Once you drag a block, that diagram keeps your positions: blocks the agent adds later are placed next to their
neighbours, and nothing you placed moves. **Arrange** lays it out automatically again, after asking, because it
discards your positions.

Removing a block never deletes its internal diagram. If the root no longer reaches that diagram through any block,
the page says so, and the root diagram's details list it under "Not reached from here". Undo brings the link back.

## Your data

- One file per project: `data/<project>.json`. You can read it, diff it and put it in git.
- Only the diagrams are saved. The undo history and the change log live in memory and start empty after a restart.
- **Backup:** copy `data/<project>.json` somewhere. **Restore:** copy it back, even while the app runs; the page
  shows it the next time it talks to the app (switch to its window).
- A file that is not a valid project, for example after a bad hand edit, is never overwritten. The page and Claude
  Code say where it is broken; fix it or restore a copy.
- **`git clean -fdx` deletes `data/`**, because the folder is git-ignored. Back it up first, or keep it under version
  control yourself.
- Run one app per data folder. Two apps on different ports sharing one folder can overwrite each other's changes.

## Settings

| Variable | Default | |
|---|---|---|
| `PORT` | `4800` | Change it in the `claude mcp add` line too. |
| `DATA_DIR` | `data/` in this folder | Where the project files are. |

PowerShell: `$env:PORT = 4900; npm start`.

## Security

The app listens on 127.0.0.1 only. Web pages other than its own, including pages served by another local dev
server, cannot read or change your diagrams: it checks the Host and Origin of every request and sends no CORS
headers. It has no login: any program running on this machine can call it, just as it could read the files in
`data/`.

## Troubleshooting

| Message | Meaning |
|---|---|
| `Port 4800 is already in use` | The app is probably running already: open the address. Or start it on another `PORT`. |
| Claude Code has no diagram tools, or they fail to connect | Start the app with `npm start`, then start a new Claude Code session: it connects when it starts. |
| `Could not open "…" (CORRUPT)` | The file was changed outside the app and is not valid. The message names the line and column; fix it or restore a backup. |
| `Not saved: the diagram changed meanwhile` | You and the agent changed the same diagram at the same time. The page has reloaded it; do your change again. |

## Development

```
npm test
npm run typecheck
```

`shared/model.ts` holds the file format and its checks, `server/ops.ts` the edit operations, `server/store.ts` the files
and the undo history, `server/layout.ts` the layout (ELK), `server/mcp.ts` the tools Claude Code sees, `server/main.ts`
the web server, and `ui/` the page.
