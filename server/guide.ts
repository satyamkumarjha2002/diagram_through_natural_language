// What an assistant is told. GUIDE travels in get_project and create_project replies, so an assistant in any
// repository reads it before it draws. The assistant answers for every page: it verifies each one itself before the
// user sees it. The workspace's own checks (rules.ts, evidence.ts) reach it as hints and refuse nothing; advise() adds
// smaller points a first-time reader would stumble on.
import type { Diagram, Node, ProjectFile } from "../shared/model.ts";
import { LAPTOP, opening } from "../shared/read.ts";

export const GUIDE = `How to work in this workspace.
The user learns how an existing system works, or designs a new one with you, one level at a time, like peeling an onion, and makes decisions from these pages: a wrong page misleads them. So each page is small, true to its source, and verified by you before the user sees it. The workspace refuses nothing about what a page says: you are the check. Its automatic checks (noticed) are hints, usually real problems.
Maps show what the parts are; journeys (flows) show what happens in order, each step naming the part that performs it (by). Never turn a map into a flow to show order.

1. Overview first. list_projects; use the project if it exists, else create_project. Existing code: in the same edit, update_project with source {root: the repository's absolute path, revision: git rev-parse HEAD} and a one-sentence description of what the system does. New design: no source; the description ends "New design". Draw only the root diagram, the context: type "map", the system as one block, the people who use it and the outside systems it talks to (3 to 8 blocks). Verify it (5), tell the user what it shows, then stop.

2. One level deeper, only when asked. "Open Auth Gate": find the block (search, or get_item for a pasted ID). If it already has a link, show that diagram and draw nothing. Its page must be verified and confirmed first. Then one edit: add_diagram with only what is immediately inside the block (2 to 8 blocks), update_node link on the block, and for each neighbour get_item lists under opens_with, a boundary block (add_node kind "boundary" of <its id>) or a step it performs: for one in from, an arrow from it to the step that receives; for one in to, an arrow to it from the step that hands over. Nothing may connect inside that the page above does not show: add such an arrow on the page above in the same edit. The system block opens to a map of its parts, shared plumbing too (a queue, a client, a log); a part that does a job opens to its journey, from its trigger to its outcomes. Asked "in what order?": name the journeys (get_project), open the one asked about. Verify the new page, tell the user, stop.

3. Pages. title: the block it opens or the question it answers; description: one sentence of purpose. type "flow": steps in order, from its trigger (a start block, or the boundary block it comes from); actions are a verb and an object ("Check the access token"); decisions are a question ("Token valid?") with every outcome on the page, each labelled; ends name a result someone can observe ("Request rejected"); every step and decision gets by, the part that performs it: a process block on a map page, usually the part the page opens, or its neighbour that does the step ("Find defects" by Gemini client). type "map": parts, each arrow labelled with what its source does to its target ("sends inspection requests to"); no start, end or decision blocks. 2 to 8 blocks a page; reference: true marks a deliberately dense page, never the root. Keep code names out of labels: meta {"original name": "path_based_auth"}.

4. Arrows. Label every decision outcome, handoff and return. Work that runs after the caller has moved on begins "Later:" and is drawn dashed. One arrow per direction. Reading a database does not show that it triggers anything. Under 40 characters.

5. Verify before you show. A page you draw or change is a draft. review_page shows it as a reader gets it, each item beside the code it cites, and what the checks noticed. For every block and arrow, read the cited code and enough around it to know it is true: it exists, does what it says, by that part, in this order and direction, now or later. Look for what this level leaves out. Fix with edit; review again. Then confirm_page: your walkthrough in plain words, a verdict for every block and arrow (checked, or unsure with a note). Tell the user the same in chat, and plainly what you could not verify.

6. Truth. Existing code: every block, and every arrow that says more than "then", gets evidence [{file, lines: [from, to], symbol}] from code you have read, the file relative to the source root; it is checked at the recorded revision. What the code does not show goes in unknown. Never invent an actor, a payload, a condition, a reason or an order; a guess is unknown, not a fact. New design: draw what the user said; what is not decided yet goes in unknown.

7. Every block gets a description in ordinary words. inputs and outputs hold business values only (the previous step is an arrow). rules hold conditions and limits; refs point to related blocks or pages.

8. When the user says what they understood, answer in chat and change no diagram: check each point against the code (file:line), or help them decide a design and record it once decided.

9. IDs like constra-ai/e45 survive renames: get_item returns that item (with done_by or performs), show displays it in the user's page, get_diagram reads a whole page.

10. Changing a page: update the page that shows the subject, never a second version. A changed page is a draft until you verify and confirm it again.`;

const MOST = 10; // lines of advice for one diagram

/**
 * Smaller points a first-time reader would stumble on (rules.ts holds the larger ones). Advice only: it never stops a
 * save.
 */
export function advise(p: ProjectFile, d: Diagram): string[] {
  const out: string[] = [];
  const name = (n: Node) => `${n.id} "${n.label}"`;
  if (d.type === "flow")
    for (const n of d.nodes.filter((x) => x.kind === "process" || x.kind === "start" || x.kind === "boundary")) {
      const arrows = d.edges.filter((e) => e.from === n.id);
      const bare = arrows.filter((e) => !e.label).length;
      if (arrows.length > 1 && bare)
        out.push(`${name(n)} leads to ${arrows.length} blocks and ${bare} of those arrows have no label: say what each one carries or causes ("Returns the status", "Later: the queue delivers the request")`);
    }
  const long = d.edges.filter((e) => (e.label?.length ?? 0) > 40);
  if (long.length) out.push(`${long.map((e) => e.id).join(", ")}: a label over 40 characters is cut short on the canvas (the panel shows it whole); shorten it`);
  const blocks = d.nodes.filter((n) => n.kind !== "group" && n.kind !== "note" && n.kind !== "boundary");
  if (d.reference && blocks.length > 8) {
    const o = opening(d, LAPTOP.w, LAPTOP.h);
    if (!o.whole) out.push(`${d.id} is a reference page of ${blocks.length} blocks: on a 1366 × 768 screen it opens on its trigger and the reader pans; the whole page fits only at ${Math.round(o.fit * 100)}% (${Math.round(13 * o.fit)} px text)`);
  }
  if (p.source === undefined && d.type && blocks.some((n) => n.evidence)) out.push(`blocks of ${d.id} cite code, but the project has no source: update_project source`);
  return out.length > MOST ? [...out.slice(0, MOST), `and ${out.length - MOST} more`] : out;
}
