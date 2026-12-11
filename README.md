# Diagram workspace

A local workspace for learning how existing software works, and for designing new software, together with Claude
Code. It draws one small overview and stops; you choose a block to open; it draws one level deeper and stops again.
You watch, read and edit the diagrams live in the browser. Any block can open its own internal diagram, to any
depth. One internal diagram can be shared by many blocks, and links may loop back to an ancestor.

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

Ask Claude Code in plain words. It works one level at a time and then stops, so that you choose what to look at
next:

| You say | What happens |
|---|---|
| "Draw how this codebase works", or "I want to design a clinic booking service: …" | One project with one overview, the context: the system as one block, the people who use it and the outside systems it talks to. Nothing deeper. |
| "Open Auth Gate" | One small diagram inside that block: its immediate steps and outcomes, between dashed "outside" blocks for the parts it comes from and hands over to. If the block already has a diagram, the page opens that one and nothing is drawn. |
| "Open Check the access token" (a step on that page) | The next level, in the same way, at any depth. |
| "In what order does a defect check run?" | Claude Code names the journeys (below) and opens the one you asked about, if it is not drawn yet. The overview stays a map. |
| "Here's what I understood: …" | An answer in the chat and no change to a diagram. For an existing system it is checked against the source code; for a new design, Claude Code helps you work through the decision. |
| "constra-ai/e45 What does this arrow send?" | Claude Code finds that exact arrow from its ID alone. |

These rules come from the app, not from your prompt: Claude Code gets them when it connects, with every project
(`guide`), and as a one-line reminder after each save. The app enforces none of them: Claude Code keeps to one level
at a time and verifies each page itself, as the next section says.

### Verified before you see it

You make decisions from these pages, so each one is verified by Claude Code itself before it is handed to you. The
app does not refuse a diagram for what it says: Claude Code is the check, and the app gives it what it needs to
check well.

**Drawn from code.** For an existing system Claude Code records where the code is (`source`: the folder, and the
git revision it read) and gives each block and arrow its `evidence`: a file, lines and a symbol. What the code does
not show goes in `unknown`, which the panel shows as **Not known**, instead of a guess drawn as a fact.

**Read back before it is handed over.** Every page Claude Code draws or changes starts as a draft. Claude Code then
calls `review_page`, which gives every block and arrow back as a plain sentence, next to the code it cites, read
from the recorded revision. Claude Code reads that code and what is around it, checks each claim (it exists, does
what it says, in this order and direction, at once or later), looks for what the level leaves out, and fixes what
does not hold. Then it calls `confirm_page` with its own walkthrough of the page and a verdict on every block and
arrow: checked, or unsure and why. Only then does it tell you about the page, including what it could not verify.

**The app's own checks are hints.** After each edit, and in `review_page`, Claude Code is told what the app noticed:
a broken page rule (a flow without a trigger, a step that leads nowhere, a decision that is not a question or has an
unlabelled answer, a map holding steps, more than 8 blocks, an overview marked dense), an inside page that does not
show its block's neighbours from the page above as dashed **outside** blocks, a citation whose lines are not in the
file or do not contain the symbol, once the project has a map of parts an overview drawn as a flow or a step that
does not say which part performs it, and doubts such as a description that names a block no arrow joins. These are
usually real problems, but the app saves the edit anyway and Claude Code decides.

The page shows where this stands beside its title: **Checked by Claude**, **Draft**, or **Changed since checked**
(after anyone changes what the page says; moving blocks or opening one does not count). The panel shows Claude's
walkthrough and what it was unsure of.

The page shows each change as it is saved. With **Follow** on, it opens the diagram Claude Code just drew, through
the block you asked to open, and whatever Claude Code points at (an existing diagram, a block or an arrow). With
Follow off it offers a button instead.

**The path.** The top bar shows the route you took: the project, then **Overview**, then each block you opened, for
example `Constra AI › Overview › Auth Gate › Check the access token`. Click an earlier step to return to it.

**IDs.** Every diagram, block and arrow has an ID such as `constra-ai/e45`: the project's ID, a slash, the item's
own ID. The panel shows it under the item's name with a **Copy** button, while reading and while editing; with
nothing selected it is the page's ID. Paste it into Claude Code with your question. An ID stays the same when the
item, its page or the project is renamed, and after a restart, and it is never given to another item of that
project. If you delete a project and create one of the same name, the new one counts from the start again, so an
ID copied from the old project can name a different item.

**One project per system.** A project appears once in the list, and its overview and every diagram inside it
belong to it. Creating a project whose name is already in use, ignoring capitals and punctuation, is refused, and
the message names the existing project.

The page opens in **reading mode**: nothing you click, follow or open changes a project.

| To | Do |
|---|---|
| Learn what a page is about | Read its title and the sentence beside it. With nothing selected, the panel on the right describes the page and lists where it starts and which blocks have steps inside; on the overview, also the **Journeys**. |
| See which part performs a step | The small tag above the step, or **Done by** in the panel; **Show the part** opens the map that holds it. A step done by the part the page opens has no tag. |
| Learn what a block does | Click it. The panel says what it does, where it comes from and what happens next; click one of those to follow the flow. The block's own arrows are highlighted and the rest dimmed. |
| See names from the code, rules and sources | **Technical details** in the panel (closed until you open it): the code each block or arrow cites, and **See also**. |
| Learn what a dashed **outside** block is | It stands for a part on the page above, where this block's work comes from or goes to. Click it, then **Open the page above**. |
| See whether Claude checked a page | The pill beside the title; with nothing selected, **Claude's walkthrough** in the panel. |
| Open the steps inside a block | Its **Open steps** badge, the same button in the panel, or a double-click. |
| Go back | The browser's Back button, a step of the path in the top bar (**Overview** is the first page), or **Up** (Alt+↑) for one level. The page you return to shows what you had selected. |
| Ask Claude Code about one item | Select it, or nothing for the page itself. Press **Copy** beside its ID in the panel and paste the ID into Claude Code with your question. |
| See every block that opens this page | **Used in** |
| Find a block or page | Ctrl+K |
| See the whole page | **Fit all** (its text may become too small to read); **Reset view** returns to where the page opens. |
| Use the keyboard | Tab moves through the blocks, Enter opens the explanation, Esc returns to the block. |
| Read in a dark theme | **Dark** in the top bar. The choice is kept in this browser; until you make one, the page follows your system's light or dark setting. |
| Change a diagram | **Edit**. Then drag blocks, drag from a block's dot to connect, Delete to remove, **+ Add block**, and the fields in the panel. A field saves when you leave it; Esc cancels. **Done editing** returns to reading. |
| Undo, redo | While editing: Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y, or **Undo** and **Redo**. The tooltip says what will be undone, and by whom. |
| Tidy the layout | While editing: **Arrange**, or **Flow** to turn it. |

A page opens whole when it fits at a size that can be read; a larger page opens at reading size on the step that
starts it, with a small map of the whole page in the corner. An arrow whose label begins with "Later" is drawn
dashed: work that starts afterwards, in the background.

Once you drag a block, that diagram keeps your positions: blocks the agent adds later are placed next to their
neighbours, and nothing you placed moves. **Arrange** lays it out automatically again, after asking, because it
discards your positions.

Removing a block never deletes its internal diagram. If the first page no longer reaches that diagram through any
block, the page says so, and the first page's panel lists it under "Pages the overview does not reach". Undo brings
the link back.

### Structure and journeys

A project answers two questions, on two kinds of page: **what are the parts** (maps) and **what happens, in
order** (journeys, which are flows). The two meet in one field: each step of a journey says which part performs it.

- **The overview is the context** (a map): the system as one block, the people who use it, the outside systems it
  talks to. Open the system block for **a map of its parts**, the shared plumbing too (a queue, a client, a log).
- **A part that does a job opens to its journey**: from its trigger to its outcomes. Each step and decision names
  the part that performs it (`by`): usually the part the page opens, or another part when that one does the step,
  for example "Find defects", performed by the Gemini client.
- From a step, **Done by** takes you to its part on the map. From a part, **Steps it performs** lists every step it
  takes part in, on every journey. On the overview, **Journeys** lists each journey and the part that runs it.
- An outside block is still how a page shows its neighbours; on a journey, a step performed by that neighbour counts
  too.

Asked "in what order?", Claude Code opens a journey and does not turn a map into a flow. While editing, a step's
**Done by** list sets or clears its part. Removing a part clears `by` on the steps it performed, and the edit says
so.

A newcomer, even a child, can then learn a system the way you learn a town. First the map: who lives there and where
the roads go ("people ask Aisha questions; Aisha asks Gemini"). Then one trip, step by step ("a tour arrives, it is
queued, Gemini looks at the photos, the result is logged"). At every step the question "who does this?" has an
answer that takes you back to the map. Ask Claude Code the next question in the chat, and it opens one more level.

### Pages that say what their arrows mean

A diagram can say what its arrows mean: `"type": "flow"` (steps in order) or `"type": "map"` (parts and their
relationships). The panel then words the connections accordingly ("What happens next", "Answers and where they
lead"), and the page is laid out for reading: rows closer together, each label on its own arrow next to the block
the arrow leaves, blocks in the order they were written where the layout allows. A loop forces one of its arrows to
run against the flow: where the layout has a choice, it is the arrow written as going back (not for a loop that
lies wholly inside an area). A diagram without a type opens as before and is described only as connected blocks.
Set it in the panel while editing (nothing selected: **Its arrows mean**), or ask Claude Code to.

Claude Code gets the working rules with the project (`guide`, in the answers of get_project and create_project):
one level at a time, how to draw a page a newcomer can read, and how to verify it (see **Verified before you see
it**). After each edit it also gets a short list of smaller points a first-time reader would stumble on (`advice`),
for example a step with two unlabelled ways out. Advice refuses nothing: the change is saved anyway.

## Your data

- One file per project: `data/<project>.json`. You can read it, diff it and put it in git. The file's name is the
  project's ID, the first half of every item's ID: renaming the file changes those IDs. Renaming the project in the
  app does not.
- To remove a project, delete its file, also while the app runs. A page that shows it goes back to the project
  list the next time it talks to the app (switch to its window, or reload it).
- A file written before pages had a type opens unchanged, as drafts. A file that uses a newer field (`type`,
  `source`, `evidence`, `unknown`, `reference`, `review`, `by`, or an outside block) cannot be read by a copy of the app
  from before that field existed: it lists the file as not valid and leaves it alone.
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
| `a project named "…" already exists` | One project per system. Use the existing project, or rename it first. |
| A page shows **Changed since checked** | Someone changed what it says after Claude confirmed it. Ask Claude Code to review the page again. |
| A page shows **Draft** | Claude Code has not verified it yet. Ask it to review and confirm the page before you rely on it. |
| Claude Code reports a citation "is not in revision …" or "does not appear" | The code cited is not where the page says. Citations are read from the recorded revision; after the code moves on, ask Claude Code to record the new revision and review each page again. |
| `this call adds 2 diagrams` | Claude Code tried to draw more than one level in one step. Nothing was saved; ask it to open one block. |

## Development

```
npm test
npm run typecheck
```

`shared/model.ts` holds the file format and its checks, `shared/read.ts` what a reader is shown (where a page opens,
how a connection is worded), `server/ops.ts` the edit operations, `server/store.ts` the files and the undo history,
`server/layout.ts` the layout and the arrow routes (ELK; routes are derived, never saved), `server/guide.ts` the
working rules Claude Code is given and the advice, `server/rules.ts` the page and layer checks and the doubts a
review shows (hints, never refusals), `server/evidence.ts` the check of a citation against the source,
`server/mcp.ts` the eleven tools Claude Code sees, `server/main.ts` the web server, and `ui/` the page (`ui/reader.tsx` the reading panel, `ui/panel.tsx` the
editor, `ui/theme.ts` the light and dark themes, whose colours are in `ui/app.css`).
