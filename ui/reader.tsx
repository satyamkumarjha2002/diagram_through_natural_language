// The reading panel: what the selected block, connection or page says, in plain words, with its neighbours as places
// to go. It only reads: nothing here changes the project (ui/panel.tsx is the editor). A fact that was not recorded
// is left out instead of shown as an empty field.
import { useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { doer, fullId, journeys, paths, performs, reviewState, usedIn } from "../shared/model.ts";
import type { Diagram, Edge, Evidence, Id, Node, ProjectFile } from "../shared/model.ts";
import { around, caption, headings, isLater, sentence } from "../shared/read.ts";
import type { Link } from "../shared/read.ts";

export interface ReaderProps {
  project: string; // the project's id: with an item's own id it makes the ID that is copied
  p: ProjectFile;
  d: Diagram;
  nodes: Node[]; // the selection
  edges: Edge[];
  above: Set<Id>; // the pages on the way here, this one included
  heading: RefObject<HTMLHeadingElement | null>; // takes the focus when the panel's text is what gets read next
  select: (pick: { node?: Id; edge?: Id }) => void; // selects on this page and brings it into view
  open: (diagram: Id, select?: Id) => void; // shows another page, selecting a block there
  drill: (block: Id) => void; // opens the steps inside a block
  edit: () => void;
  back: () => void; // puts the focus back on the selected block
  close: () => void;
}

const KIND: Record<Node["kind"], string> = { start: "Start", end: "Outcome", process: "Step", decision: "Decision", note: "Note", group: "Group", boundary: "Outside this block" };
/** "app.py:230-239 (mount_aisha_chat)": where the code shows a claim. */
const cite = (e: Evidence) => `${e.file}${e.lines ? `:${e.lines[0] === e.lines[1] ? e.lines[0] : `${e.lines[0]}-${e.lines[1]}`}` : ""}${e.symbol ? ` (${e.symbol})` : ""}`;
const shownBy = (x: { evidence?: Evidence[] }): [string, string][] => (x.evidence ?? []).map((e) => ["shown in the code at", cite(e)]);

/** What the author did not establish about an item: said where the reader looks, not hidden in the details. */
function Doubts({ d, id, unknown }: { d: Diagram; id: Id; unknown?: string }) {
  const notes = reviewState(d) === "checked" ? (d.review?.unsure ?? []).filter((u) => u.item === id) : [];
  if (!unknown && !notes.length) return null;
  return (
    <div className="doubt">
      {unknown && <p><strong>Not known:</strong> {unknown}</p>}
      {notes.map((u, i) => (
        <p key={i}><strong>Claude was unsure:</strong> {u.note}</p>
      ))}
    </div>
  );
}

/** Whether the author read this page back and confirmed it, and what it said when it did. */
function Checked({ d, label, select }: { d: Diagram; label: (id: Id) => string; select: (pick: { node?: Id; edge?: Id }) => void }) {
  const state = reviewState(d);
  if (state === "draft") return <p className="status draft">Draft: Claude has not read this page back yet. Treat it as unchecked.</p>;
  const r = d.review!;
  const text = r.walkthrough.split(/\n\s*\n/).map((t, i) => <p key={i}>{t}</p>);
  if (state === "changed")
    return (
      <>
        <p className="status changed">Changed since Claude read it back. Treat it as unchecked.</p>
        <details>
          <summary>Claude's walkthrough of an earlier version</summary>
          {text}
        </details>
      </>
    );
  return (
    <section className="walkthrough">
      <h3>Claude's walkthrough</h3>
      <p className="status checked">Read back and confirmed by Claude{r.revision ? ` against revision ${r.revision.slice(0, 7)}` : ""}.</p>
      {text}
      {r.unsure?.length ? (
        <>
          <h4>Claude was unsure about</h4>
          {r.unsure.map((u, i) => (
            <Dest key={i} cap={u.item ? label(u.item) : undefined} name={u.note} does={u.item ? "Show" : ""} onClick={() => u.item && select(u.item.startsWith("e") ? { edge: u.item } : { node: u.item })} />
          ))}
        </>
      ) : null}
    </section>
  );
}
/** What a block is called. A plain block is a step where the page shows an order and a component on a map. */
const what = (d: Diagram, n: Node) => (n.kind !== "process" ? KIND[n.kind] : d.type === "flow" ? "Step" : d.type === "map" ? "Component" : "Block");
const HOW = {
  flow: "Arrows show the order of the steps. A dashed arrow marked “Later” is work that starts afterwards, in the background.",
  map: "This page is a map of parts, not a sequence. Each arrow names what one part does to another; it does not say that one thing happens after the other.",
  unsaid: "This page does not say whether its arrows show an order of steps or relationships between parts, so they are described only as connections.",
};

const Text = ({ text }: { text?: string }) => <>{text?.split(/\n\s*\n/).map((t, i) => <p key={i}>{t}</p>)}</>;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function Items({ title, items }: { title: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <Section title={title}>
      <ul>
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </Section>
  );
}

/** A place to go, as a full-width button: where it leads, what the way there is called, and what pressing it does. */
function Dest({ name, cap, does, later, onClick }: { name: string; cap?: string; does: string; later?: boolean; onClick: () => void }) {
  return (
    <button className={`dest${later ? " later" : ""}`} onClick={onClick}>
      <span className="name">
        {cap && <span className="cap">{cap}</span>}
        {name}
      </span>
      <span className="does">{does}</span>
    </button>
  );
}

/**
 * An item's ID with a button that copies it. Pasted to an assistant, the ID names exactly this diagram, block or arrow.
 * Keyed by the ID where it is used, so the button starts as "Copy" again for the next item.
 */
export function CopyId({ id }: { id: string }) {
  const [said, setSaid] = useState("Copy");
  const text = useRef<HTMLElement>(null);
  const copy = () =>
    (navigator.clipboard ? navigator.clipboard.writeText(id) : Promise.reject()).then(
      () => setSaid("Copied"),
      () => {
        // The browser refused (the page lost the focus, or it has no clipboard): select the ID, so that Ctrl+C copies it.
        if (text.current) getSelection()?.selectAllChildren(text.current);
        setSaid("Press Ctrl+C");
      },
    );
  return (
    <p className="ident">
      <span className="muted">ID</span>
      <code ref={text}>{id}</code>
      <button onClick={copy} title="Copy this ID. Paste it to your assistant to ask about exactly this item.">
        {said}
      </button>
    </p>
  );
}

/**
 * Closed until asked for: recorded rules and the author's key/value details (source, original name…).
 * Each use is keyed by what it describes, so choosing another block starts closed again instead of inheriting
 * whether the last one happened to be open.
 */
function Technical({ rules, meta, facts }: { rules?: string[]; meta?: Record<string, string>; facts: [string, string][] }) {
  const inside = [rules?.length ? `${rules.length} recorded rule${rules.length > 1 ? "s" : ""}` : "", ...Object.keys(meta ?? {})].filter(Boolean).join(", ");
  return (
    <details>
      <summary>
        Technical details{inside && <span className="muted"> · {inside}</span>}
      </summary>
      {rules?.length ? (
        <>
          <h4>Recorded rules</h4>
          <ul>
            {rules.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </>
      ) : null}
      <dl>
        {[...Object.entries(meta ?? {}), ...facts].map(([k, v], i) => (
          <div key={i}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function Reader({ project, p, d, nodes, edges, above, heading, select, open, drill, edit, back, close }: ReaderProps) {
  const title = (id: Id) => p.diagrams.find((x) => x.id === id)?.title ?? id;
  const label = (id: Id): string => {
    const e = d.edges.find((x) => x.id === id);
    return d.nodes.find((n) => n.id === id)?.label ?? (e ? `${label(e.from)} → ${label(e.to)}` : id);
  };
  /** `id`: the one item the panel is about (none for a selection of several). */
  const shell = (kind: string, name: string, body: ReactNode, id?: Id) => (
    <aside className="panel reader" aria-label="Explanation" onKeyDown={(e) => e.key === "Escape" && back()}>
      <header>
        <span className="what">{kind}</span>
        <button onClick={edit}>Edit</button>
        <button onClick={close}>Close</button>
      </header>
      <h2 ref={heading} tabIndex={-1}>
        {name}
      </h2>
      {id && <CopyId key={id} id={fullId(project, id)} />}
      {body}
    </aside>
  );
  const links = (name: string, list: Link[], outgoing: boolean) =>
    list.length > 0 && (
      <Section title={name}>
        {list.map(({ edge, node }) => (
          <Dest key={edge.id} cap={caption(d, edge, outgoing)} name={node.label} does="Go to" later={isLater(edge.label)} onClick={() => select({ node: node.id })} />
        ))}
      </Section>
    );

  if (edges.length === 1 && !nodes.length) {
    const e = edges[0];
    return shell(
      "Connection",
      e.label ?? `${label(e.from)} → ${label(e.to)}`,
      <>
        <p>{sentence(d, e)}</p>
        <Doubts d={d} id={e.id} unknown={e.unknown} />
        <Section title="Its two ends">
          <Dest cap="From" name={label(e.from)} does="Go to" onClick={() => select({ node: e.from })} />
          <Dest cap="To" name={label(e.to)} does="Go to" onClick={() => select({ node: e.to })} />
        </Section>
        {e.evidence && <Technical key={e.id} facts={shownBy(e)} />}
      </>,
      e.id,
    );
  }

  if (nodes.length === 1 && !edges.length && nodes[0].kind === "boundary") {
    const n = nodes[0];
    const home = p.diagrams.find((x) => x.nodes.some((m) => m.id === n.of));
    const { incoming, outgoing } = around(d, n.id);
    return shell(
      KIND.boundary,
      n.label,
      <>
        <p>
          This stands for “{n.label}”{home ? <> on the page above, <em>{home.title}</em></> : null}. Its arrows show where the inside of this block meets the rest of the
          system: {outgoing.length ? "what comes in from it" : ""}
          {outgoing.length && incoming.length ? " and " : ""}
          {incoming.length ? "what is handed to it" : ""}.
        </p>
        {home && (
          <button className="dest primary" onClick={() => open(home.id, n.of)}>
            <span className="name">
              Open the page above
              <span className="cap">{home.title}</span>
            </span>
          </button>
        )}
        {links("It hands to", outgoing, true)}
        {links("It receives from", incoming, false)}
      </>,
      n.id,
    );
  }

  if (nodes.length === 1 && !edges.length) {
    const n = nodes[0];
    const { incoming, outgoing } = around(d, n.id);
    const h = headings(d, n);
    const group = d.nodes.find((x) => x.id === n.group);
    const members = d.nodes.filter((x) => x.group === n.id);
    const child = p.diagrams.find((x) => x.id === n.link);
    const shared = child ? usedIn(p, child.id).length : 0;
    // A reference to another page, or to a block (here or elsewhere): the evidence and the related reading.
    const refs = (n.refs ?? []).flatMap((id) => {
      const page = p.diagrams.find((x) => x.id === id || x.nodes.some((m) => m.id === id));
      const block = page?.nodes.find((m) => m.id === id);
      return page ? [{ id, page, block }] : [];
    });
    // Structure and behaviour: the part that performs this step, or the steps this part performs on the journeys.
    const by = doer(p, n);
    const steps = d.type === "map" && n.kind === "process" ? performs(p, n.id) : [];
    return shell(
      what(d, n),
      n.label,
      <>
        {group && (
          <p className="part">
            Part of <button onClick={() => select({ node: group.id })}>{group.label}</button>
          </p>
        )}
        <Text text={n.description} />
        <Doubts d={d} id={n.id} unknown={n.unknown} />
        {by && (
          <Section title="Done by">
            <Dest cap={`A part, on ${by.page.title}`} name={by.part.label} does="Show the part" onClick={() => open(by.page.id, by.part.id)} />
          </Section>
        )}
        {child && (
          <button className="dest primary" onClick={() => drill(n.id)}>
            <span className="name">
              Open steps
              <span className="cap">
                {child.title === n.label ? "How this works, inside this block" : `Inside this block: ${child.title}`}
                {shared > 1 && ` (shared by ${shared} blocks)`}
                {above.has(child.id) && " (a page you came through)"}
              </span>
            </span>
          </button>
        )}
        {links(h.incoming, incoming, false)}
        {links(h.outgoing, outgoing, true)}
        {members.length > 0 && (
          <Section title="Contains">
            {members.map((m) => (
              <Dest key={m.id} cap={what(d, m)} name={m.label} does="Go to" onClick={() => select({ node: m.id })} />
            ))}
          </Section>
        )}
        {steps.length > 0 && (
          <Section title="Steps it performs">
            {steps.map((s) => (
              <Dest key={s.node} cap={`In ${s.title}`} name={s.label} does={s.diagram === d.id ? "Go to" : "Open page"} onClick={() => open(s.diagram, s.node)} />
            ))}
          </Section>
        )}
        <Items title="Takes in" items={n.inputs} />
        <Items title="Produces" items={n.outputs} />
        {refs.length > 0 && (
          <Section title="See also">
            {refs.map(({ id, page, block }) => (
              <Dest
                key={id}
                cap={block ? `In ${page.title}` : "Page"}
                name={block?.label ?? page.title}
                does={page.id === d.id ? "Go to" : "Open page"}
                onClick={() => (page.id === d.id && block ? select({ node: block.id }) : open(page.id, block?.id))}
              />
            ))}
          </Section>
        )}
        <Technical key={n.id} rules={n.rules} meta={n.meta} facts={[...shownBy(n), ["kind", n.kind]]} />
      </>,
      n.id,
    );
  }

  if (nodes.length + edges.length > 1)
    return shell(
      "Selection",
      `${nodes.length + edges.length} items selected`,
      <>
        <p>Choose one to read about it.</p>
        {nodes.map((n) => (
          <Dest key={n.id} cap={what(d, n)} name={n.label} does="Show" onClick={() => select({ node: n.id })} />
        ))}
        {edges.map((e) => (
          <Dest key={e.id} cap="Connection" name={e.label ?? `${label(e.from)} → ${label(e.to)}`} does="Show" onClick={() => select({ edge: e.id })} />
        ))}
      </>,
    );

  // Nothing selected: the page itself.
  const root = d.id === p.root;
  const blocks = d.nodes.filter((n) => n.kind !== "group" && n.kind !== "boundary");
  const entered = new Set(d.edges.map((e) => e.to));
  // A page opened from a block begins where the page above hands in: the boundary block with arrows into the page.
  const begun = d.nodes.filter((n) => n.kind === "start" || (n.kind === "boundary" && !entered.has(n.id) && d.edges.some((e) => e.from === n.id)));
  // Where a flow begins: its start blocks, or without any the blocks nothing leads to. Other pages claim no beginning.
  const starts = begun.length || d.type !== "flow" ? begun : blocks.filter((n) => !entered.has(n.id));
  const inside = blocks.filter((n) => p.diagrams.some((x) => x.id === n.link));
  const parents = usedIn(p, d.id);
  const reached = paths(p);
  const loose = root ? p.diagrams.filter((x) => !reached.has(x.id)) : [];
  // At the entrance: what can happen in this system, each journey a click away, wherever its part sits.
  const ways = root ? journeys(p) : [];
  const begin = starts.length > 0 && (
    <Section title={starts.length > 1 ? "Starting points" : "Starts with"}>
      {starts.map((n) => (
        <Dest key={n.id} name={n.label} does="Go to" onClick={() => select({ node: n.id })} />
      ))}
    </Section>
  );
  const deeper = inside.length > 0 && (
    <Section title={root && d.type === "flow" ? "Choose a journey" : "Blocks with steps inside"}>
      {inside.map((n) => (
        <Dest key={n.id} cap={title(n.link!) === n.label ? undefined : title(n.link!)} name={n.label} does="Open steps" onClick={() => drill(n.id)} />
      ))}
    </Section>
  );
  return shell(
    root ? "Overview" : "This page",
    d.title,
    <>
      <Text text={d.description} />
      <p className="how">{HOW[d.type ?? "unsaid"]}</p>
      <Checked d={d} label={label} select={select} />
      {ways.length > 0 && (
        <Section title="Journeys: what happens, step by step">
          {ways.map((j) => (
            <Dest key={j.diagram} cap={`Run by ${j.label}`} name={j.title} does="Open page" onClick={() => open(j.diagram)} />
          ))}
        </Section>
      )}
      {root ? deeper : begin}
      {root ? begin : deeper}
      {parents.length > 0 && (
        <Section title="Opened from">
          {parents.map((u) => (
            <Dest key={u.node} cap={`In ${title(u.diagram)}`} name={u.label} does="Open page" onClick={() => open(u.diagram, u.node)} />
          ))}
        </Section>
      )}
      {loose.length > 0 && (
        <Section title="Pages the overview does not reach">
          {loose.map((x) => (
            <Dest key={x.id} name={x.title} does="Open page" onClick={() => open(x.id)} />
          ))}
        </Section>
      )}
      <Technical
        key={d.id}
        facts={[
          ["contents", `${blocks.length} blocks, ${d.edges.length} connections`],
          ["layout", d.layout === "auto" ? "arranged automatically" : "placed by hand"],
          ...(p.source ? ([["drawn from", `${p.source.root}${p.source.revision ? ` at ${p.source.revision.slice(0, 7)}` : ""}`]] as [string, string][]) : []),
          ["version", String(d.version)],
        ]}
      />
    </>,
    d.id,
  );
}
