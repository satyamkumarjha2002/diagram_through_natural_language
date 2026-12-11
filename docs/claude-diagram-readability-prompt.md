# Make the diagram workspace understandable on first use

Work in the existing `diagram_through_natural_language` repository. Implement this brief, run the app, and verify it with the real generated diagrams. The deliverables are working software, readable editions of the two existing diagram projects, and a short verification report in your final response.

## The reader and the task

I use this app the way I use a whiteboard with a colleague. Imagine explaining unfamiliar software to a curious beginner. They should be able to point at a box and say what it does, follow an arrow and say what happens, then open the box to learn how it works. Use ordinary, respectful language. Keep the actual technical names available for engineers.

At the project entrance I want to understand **what the system does, who or what starts its work, and which flow to open**. Inside a flow I want to understand **what starts it, who does each step, what passes between steps, what can change the outcome, and how it ends**. The canvas should tell the basic story on its own. Selecting a step should explain it in more detail. Opening its child should answer the next question about that same step.

Keep the product local. Reuse the current TypeScript app, React Flow, ELK, MCP tools and JSON projects. Claude or GPT authors the content through MCP. The browser must be able to open a saved project and explain it offline, without calling an AI service. Scope the work to this workspace and its diagram data.

## Reproduce the problem before editing

Read `shared/model.ts`, `server/mcp.ts`, `server/ops.ts`, `server/layout.ts`, `ui/main.tsx`, `ui/nodes.tsx`, `ui/panel.tsx` and `ui/app.css`. Inspect both files in `data/`. Open the two roots, AlgoHarbor’s **Entry path**, and Constra AI’s **Defect detection**. Select **Enqueue task/detect** and follow its two outgoing arrows. Check the current checkout against these observed baselines.

| Observation | Consequence for the redesign |
|---|---|
| AlgoHarbor’s root has 33 blocks and 51 arrows. App launch, a backtest, a reset command and storage operations share one picture. | Give a newcomer a choice of real journeys. A dependency map can remain available as a reference. |
| Entry path has 31 blocks and 38 arrows. On a 1,386 × 732 canvas, whole-diagram fit was about 15%, equivalent to 2 px node text. A seven-block summary tested with the same layout reached about 83%. | Change the level of detail **and** the opening camera. Use these numbers to compare drafts of the same journey. |
| Constra’s root has 32 blocks and 62 arrows. Only six arrows have labels. Nine different entry nodes feed the same Auth gate. A line for defect clustering and Cloud SQL overlaps a line for Aisha chat and Gemini. | A reader needs to know which journey an arrow belongs to and what it carries or causes. A shared component alone does not establish which route follows. |
| Selecting the scheduling step opens a panel headed `PROCESS N105`. The first explanation names a Python function and a DTO. Empty inputs and outputs take up space. | Lead with the action, its purpose and its two handoffs. Put the function and data type under technical details. |
| Across the 12 saved diagrams, 294 non-group blocks have a source reference, 258 have descriptions, 12 have explicit inputs and 2 have explicit outputs. All 12 pass the current layout lint. | Source evidence is valuable. An empty field supplies no behavioral fact. Existing layout checks alone cannot assess comprehension. |

## 1. Change how diagrams are authored

Apply the following rules through the **actual agent-facing MCP path**. A README alone will not affect what an agent in another repository sees. Preserve the existing short server-instruction constraint and edit/version protocol. Put longer examples where an MCP client can discover them through existing tool guidance or responses. Inspect what the client receives.

- **Project overview.** Lead with one sentence about the system and a small set of meaningful starting points. For AlgoHarbor these could include running paper trading, replaying price history, and checking a strategy. For Constra they could include inspecting images, tracking construction progress, and answering a question. Confirm the choices against the available evidence. Independent activities are choices. Drawing arrows between them implies an execution order.
- **Workflow.** Give each page one question. Start with the real trigger. Label actions with a verb and an object, decisions with a question, and endings with an observable result. Show the responsible person or component wherever ownership changes. Use a short label such as “Schedule image inspection”. Keep the original identifier searchable and accessible in the panel.
- **Connections.** On a workflow page, ordinary sequence can read as “then”. Label each decision outcome, handoff, async delivery, and return where its meaning would otherwise be ambiguous. On a dependency map, use directional phrases that name the relationship, such as “writes inspection results to”. On a mixed or unidentified legacy page use neutral wording such as “Connected from” and “Connected to” until the meaning is supported. One-way database access does not prove that the database triggers the next component.
- **Depth.** Aim for roughly 4–8 meaningful blocks on an introductory page as a drafting aid. Split at an actual subtask, owner change or decision. Show important alternative outcomes at the parent level even when the detailed checks live below. Keep decomposing where a child can explain distinct behavior. At a leaf, provide the action, result and available evidence. A child that merely repeats the parent adds a click. Reuse shared subflows and preserve loops, independent triggers, retries and concurrent work.
- **Grounding.** For Phase 1, use the user’s description and preserve uncertainty when a step is unspecified. For Phase 2, trace each journey from an entry point through calls, messages, decisions and side effects. Code-backed claims should have a file/symbol or line reference. Check the recorded revision when source access allows. When only existing diagram notes are available, identify those as the basis. Never invent an actor, transferred payload, condition, reason, or runtime order to complete a sentence.
- **Incremental changes.** When someone adds a branch in conversation, update the appropriate existing page and child links. A second request to expand the same step should reuse its child. Give the author actionable, advisory feedback for problems such as an unlabeled decision branch or a preview that would open at tiny text. Preserve the ability to draw a deliberately dense reference map.

## 2. Make the canvas readable and the connections traceable

Use a quiet whiteboard layout. Place the current diagram title and its one-sentence purpose above the canvas. Keep project selection, breadcrumbs and search easy to find. Give the reading view a visible **Edit** action. Keep drawing controls, undo/redo and layout tools accessible in editing. Render real words for navigation instead of requiring the reader to interpret a triangle and a node count.

Give starts, decisions and outcomes distinct shapes or visible text. Use one consistent accent for the active selection. Make arrowheads and branch labels legible at the initial zoom. Keep the ordinary route visually continuous and put branch labels near the point where the route divides. Show a visual cue and a word such as “Later” for confirmed background work. Use color as a second cue. Clicking or keyboard-selecting a block highlights its immediate incoming and outgoing arrows and their endpoints. Selecting an arrow highlights its two ends. Clearing selection restores the full view.

Measure effective label size after the canvas transform. Target **at least 12 CSS px** for visible node and connection labels at the default desktop opening. This is a project acceptance target. If the whole graph fits readably, show it. Otherwise start at a readable scale on the relevant trigger or selected item and allow panning. For an overview with several starts, frame the journey choices. Keep **Fit all** as a deliberate action. Returning from a child should restore the parent context. A live update while reading the same diagram should preserve the reader’s position.

For auto layout, use ELK’s routed edge sections and label placement through React Flow’s custom edge support. Account for group-relative coordinates, port positions, bends and arrowheads. Keep route geometry derived from the current diagram version. Recompute or invalidate it when geometry changes. Manual positions and active drags need a route that follows the current endpoints. Verify this on an existing saved file before any new edit. Avoid a second independent layout pass that moves nodes away from their saved coordinates.

## 3. Replace the details form with a reading sidebar

Open in reading mode. Use the selected item’s **human title** as the largest text, followed by a short explanation. Use normal paragraphs and compact lists with comfortable spacing. Keep related facts together. Put implementation references and recorded rules in an expandable **Technical details** section. Hide empty sections. Reading, selecting, following a connection, and opening or closing the sidebar must produce zero project writes. Preserve editing through an explicit action, including save, cancel, undo, conflict feedback and keyboard behavior.

Use the existing system font. As a desktop starting point, give the panel about 360 px, use 20–22 px for the selected title, 15–16 px for the explanation, and leave 16–20 px between sections. Make each destination a full-width text button with a visible keyboard focus state. Use one continuous reading surface with light dividers. Put **Edit** in the panel header and **Open steps** beside the explanation when a child exists. Clicking a neighbor follows the flow at the current level. **Open steps** goes inside the current box. These actions need visibly different labels.

Build connections from the selected node’s actual incoming and outgoing edges. A predecessor is a connected step. A business input is a value or payload recorded by the author. Show each under its proper heading. For example, the AlgoHarbor overview’s “Risk gate” has an incoming relationship from “Engine”. The “Risk gate” in Entry path follows “Set the IOC limit” and leads to “Gate refused?”. Their panels should describe the selected occurrence.

| Selection | What the reader should see |
|---|---|
| Nothing selected | The question this page answers, a short summary, and the real starting point or a choice of journeys. For a component map, explain how to read its arrows. |
| Step or component | Human title, one or two sentences about its responsibility, what leads here, and where each outgoing connection goes. Show the payload or outcome when recorded. Make each neighbor selectable. Offer **Open steps** only when a child exists. |
| Decision | The question, what is checked, and each meaningful condition paired with its destination. Keep alternatives visible together. |
| Connection | The named source and destination, a plain sentence explaining the relationship, and the condition or timing if known. An unlabeled legacy edge can say “Connection recorded. Its purpose has not been documented.” |
| End, group, or multiple items | An end explains the outcome and who receives it when known. A group explains its purpose and contents. Multiple selection identifies the selection and offers a way to inspect one item. |

**Example for the selected Constra step**, using the saved description and connections. For the successful queued path, the first screen of the panel should read approximately as follows.

> **Schedule image inspection**  
> The service puts the inspection request in a queue so a worker can check the images later.  
> **Comes from** · Log the inspection request  
> **What happens next**  
> • The caller receives a scheduling status.  
> • Later, the queue delivers the request to the inspection worker.  
> **Technical details** · Queue name, task route, local-mode behavior, scheduling failure, source references

The two outcomes belong to different participants. Drawing an arrow from “Caller receives status” to “Worker starts” would create a dependency the saved diagram does not establish. The local-mode rule describes direct background dispatch. The failure rule says scheduling can fail even with an HTTP 200 response. Keep those facts available where someone investigates scheduling.

Use this reference sketch to check the arrow direction on the successful queued path. The worker's own diagram explains validation, detection modes and failure outcomes.

```mermaid
flowchart TD
    request["Receive inspection request"] --> log["Record the request"]
    log --> schedule["Schedule image inspection"]
    schedule -->|Return scheduling status| caller["Caller receives status"]
    schedule -->|Queue delivers request later| worker["Worker starts inspection"]
```

On a laptop, the title, purpose and immediate connections should appear before technical detail. Let the sidebar scroll independently without covering arrow labels. On narrow screens use a dismissible sheet or equivalent layout that returns focus to the selected step. Make reading actions work by keyboard and touch. Preserve search, backlinks, browser Back, shared diagrams and links back to an ancestor.

## 4. Apply the design to existing data as well as future generations

Create separately named, local readable editions of **AlgoHarbor** and **Constra AI** using the existing data. Keep the originals available under their current IDs and URLs. Start with both roots and the two journeys below, then review each of the 12 original diagrams. Give every existing subject a reachable readable explanation or a clearly named detailed reference, with an intelligible way in from the overview. Retain source references and detailed engineering traces. Report where each original subject can be found. Use the app’s normal versioned write operations when editing an open project. Repeating the work should reuse the readable edition and its child diagrams.

1. **AlgoHarbor — What happens after a signal is picked?** Show that entry checks can stop an attempt, a buy can be blocked or unfilled, and a filled buy still needs protection. A working stop leaves the position open. If the fill cannot be protected, a market exit is required and can remain pending. The recorded decision `ENTERED` is distinct from the current position state. Keep duplicate, skipped and failed reasons in the relevant child. Link the protection step to the evidence for both the size check and a rejected stop.
2. **Constra AI — What happens when someone requests an image inspection?** Show the request, scheduling, the status returned to the caller, and work performed later. The worker can produce a result directly or wait for a batch callback, depending on the recorded configuration. Link to what happens when detection finishes, including the distinction between ordinary results and suspects needing review. Give independent flows such as chat their own entry points.

Use the same generic renderer and generation guidance for both projects. Use `description`, `rules`, `inputs`, `outputs`, `meta`, `link`, `refs` and existing edges where they fit. If distinguishing a workflow from a relationship map needs an explicit field, make the smallest backwards-compatible change across schema, operations, MCP, persistence and UI. Older files must open directly. Keep derived neighbor lists and viewport state out of the project’s authored facts.

## 5. Verify through the real entry points

Run the existing tests and typecheck. Start the app and exercise these cases in a browser. Use an isolated data directory for test mutations. Record the actual browser size, canvas size, opening zoom and effective label size. Compare the originals and readable editions at the same viewport. Include before/after views of both a diagram and a selected-step sidebar in the handoff.

| Test | Pass condition |
|---|---|
| First visit at 1366 × 768 | At 100% browser zoom, the reader can identify the system’s purpose and choose a journey. The selected journey opens with its title, trigger and readable labels. The canvas communicates the basic story with the panel closed. |
| Follow one branch | Select a decision and follow each labeled outcome to its destination. At a merge or crossing, selection makes the intended route and endpoints unambiguous. Inspect the original Constra root to exercise the previously overlapping connections. |
| Explain a component | In the readable Constra edition, select the scheduling step. The first panel view identifies its job, the caller’s response and the later worker handoff. Open the technical detail to find its source. No empty editor occupies reading space. |
| Explain an exception | Starting at the AlgoHarbor overview, find what happens when a filled buy cannot be protected. Locate the forced exit, the pending possibility and the original source reference. Browser Back returns to the relevant parent step. |
| Check compatibility | Open both original files in the new viewer. Exercise a blank description, an unlabeled edge, a shared child, an ancestor link, a detached diagram, a leaf and a manual layout. Edit a label, cancel an edit, undo a saved change, and reload. Confirm selections in reading mode never alter the project version. |
| Generate from conversation | Through the real MCP tools, draw a purchase request that is checked against budget, approved or returned for changes. Then add an internal budget-check flow. Repeating the expansion reuses the child. Show that the generating client can discover the authoring rules. |
| Generate from code | Use a real local entry point with one branch and trace it to its outcomes. Record the revision and source locations inspected. If an example application’s source is unavailable, demonstrate the generation path on this workspace’s project-edit flow and distinguish that verification from the saved example notes. |
| Narrow screen and keyboard | At 390 × 844, open a step, read its handoffs, open a child and return. Repeat the core path using the keyboard on desktop. Essential actions remain accessible with the minimap and panel present. |

Finish with a short report giving the local URLs I can open, changed files, measurements, checks that passed, and specific limitations. Answer **“Does scheduling the inspection mean the defects have already been found?”** and **“Does ENTERED guarantee the position is still open?”** using only what a reader can see in the new UI. Point to the exact visible box, arrow or sidebar sentence that answers each. Keep developer walkthrough results distinct from feedback by an actual first-time reader. Continue through implementation and verification without waiting for approval on routine design choices.

### Design references

- The C4 guidance on diagram scope and directional relationships informed the distinction between a reference map and a runtime journey. [Notation](https://c4model.com/diagrams/notation) · [Dynamic diagrams](https://c4model.com/diagrams/dynamic)
- Put frequently needed information first and make deeper controls easy to discover. [Nielsen Norman Group on progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)
- Use familiar words for visible labels and explain necessary domain terms close to where they appear. [W3C guidance on clear words](https://www.w3.org/WAI/WCAG2/supplemental/patterns/o3p01-clear-words/)
- React Flow can draw a supplied SVG edge path and keep a selectable area around it. [React Flow BaseEdge](https://reactflow.dev/api-reference/components/base-edge)
