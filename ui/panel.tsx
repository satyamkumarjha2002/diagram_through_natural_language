// The editor, shown after "Edit": the fields of the selected node, the selected edge, or (nothing selected) the diagram
// itself. Every field saves when it loses focus, as one edit through the same API the agent uses. Reading is
// ui/reader.tsx.
import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { paths, STEPS, usedIn } from "../shared/model.ts";
import type { Diagram, Edge, Id, Node, ProjectFile } from "../shared/model.ts";

export interface PanelProps {
  p: ProjectFile;
  d: Diagram;
  node?: Node;
  edge?: Edge;
  edit: (ops: object[]) => Promise<{ ok: boolean; refs?: Record<string, Id> }>; // against the shown diagram's version
  open: (diagram: Id, select?: Id) => void; // shows a diagram by its shortest path, selecting a node
  drill: (block: Id) => void; // opens a block's internal diagram below the current one
}

/** A text field showing the saved value, keeping what you type until you leave it (Esc puts the saved value back). */
function Field({ label, value, save, multi, hint }: { label: string; value: string; save: (v: string) => void; multi?: boolean; hint?: string }) {
  const [draft, setDraft] = useState(value);
  const [typing, setTyping] = useState(false);
  const cancel = useRef(false);
  useEffect(() => {
    if (!typing) setDraft(value); // someone else changed it: show theirs, unless you are typing
  }, [value, typing]);
  // Selecting another node removes this field while it has focus, and a removed field gets no blur: save it here.
  const last = useRef({ draft, value, save, typing });
  last.current = { draft, value, save, typing };
  useEffect(
    () => () => {
      const l = last.current;
      if (l.typing && !cancel.current && l.draft !== l.value) l.save(l.draft);
    },
    [],
  );
  const props = {
    value: draft,
    placeholder: hint,
    onFocus: () => setTyping(true),
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
    onBlur: () => {
      setTyping(false);
      if (cancel.current) setDraft(value);
      else if (draft !== value) save(draft);
      cancel.current = false;
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.key === "Escape") cancel.current = true;
      if (e.key === "Escape" || (e.key === "Enter" && !multi)) e.currentTarget.blur();
    },
  };
  return (
    <label>
      {label}
      {multi ? <textarea {...props} /> : <input {...props} />}
    </label>
  );
}

const lines = (v: string) => v.split("\n").map((s) => s.trim()).filter(Boolean);
const toMeta = (v: string) =>
  Object.fromEntries(
    lines(v).map((l) => {
      const i = l.indexOf(":");
      return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
  );

export function Panel({ p, d, node, edge, edit, open, drill }: PanelProps) {
  const title = (id: Id) => p.diagrams.find((x) => x.id === id)?.title ?? id;
  const name = (id: Id) => {
    for (const x of p.diagrams) {
      if (x.id === id) return { diagram: x.id, text: x.title };
      const n = x.nodes.find((m) => m.id === id);
      if (n) return { diagram: x.id, node: n.id, text: `${n.label} (in ${x.title})` };
    }
    return { diagram: id, text: id };
  };

  if (edge) {
    const end = (id: Id) => d.nodes.find((n) => n.id === id)?.label ?? id;
    return (
      <>
        <h3>Connection {edge.id}</h3>
        <p>
          {end(edge.from)} → {end(edge.to)}
        </p>
        <Field key={`${edge.id}:label`} label="Label" value={edge.label ?? ""} hint="yes, no, on error…" save={(v) => edit([{ op: "update_edge", id: edge.id, label: v }])} />
      </>
    );
  }

  if (node) {
    const set = (fields: object) => edit([{ op: "update_node", id: node.id, ...fields }]);
    const k = (f: string) => `${node.id}:${f}`;
    const groups = d.nodes.filter((n) => n.kind === "group" && n.id !== node.id);
    const users = node.link ? usedIn(p, node.link).length : 0;
    const expandable = node.kind === "process" || node.kind === "decision";
    // The parts a step can name as its performer: the process blocks of map pages.
    const parts = p.diagrams.filter((x) => x.type === "map").flatMap((x) => x.nodes.filter((n) => n.kind === "process").map((n) => ({ id: n.id, label: n.label, title: x.title })));
    return (
      <>
        <h3>
          {node.kind} {node.id}
        </h3>
        <Field key={k("label")} label="Label" value={node.label} save={(v) => v.trim() && set({ label: v.trim() })} />
        {node.kind !== "group" && node.kind !== "boundary" && (
          <label>
            Kind
            <select value={node.kind} onChange={(e) => set({ kind: e.target.value })}>
              {["process", "decision", "start", "end", "note"].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        )}
        <Field key={k("description")} label="Description" multi value={node.description ?? ""} hint="What it does and why" save={(v) => set({ description: v })} />
        {expandable && (
          <div className="section">
            <div className="caption">Internal diagram</div>
            {node.link ? (
              <div className="row">
                <button onClick={() => drill(node.id)}>Open steps: {title(node.link)}</button>
                {users > 1 && <span className="muted">shared by {users} blocks</span>}
                <button onClick={() => set({ link: null })} title="The diagram is kept">
                  Unlink
                </button>
              </div>
            ) : (
              <div className="row">
                <button
                  onClick={async () => {
                    const r = await edit([{ op: "add_diagram", ref: "$d", title: node.label }, { op: "update_node", id: node.id, link: "$d" }]);
                    if (r.ok) drill(node.id);
                  }}
                >
                  Create internal diagram
                </button>
                <select value="" onChange={(e) => e.target.value && set({ link: e.target.value })} title="Reuse a diagram: every block using it shows the same one">
                  <option value="">Use existing…</option>
                  {p.diagrams
                    .filter((x) => x.id !== d.id)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.title} ({x.id})
                      </option>
                    ))}
                </select>
              </div>
            )}
          </div>
        )}
        {STEPS.has(node.kind) && d.type === "flow" && parts.length > 0 && (
          <label>
            Done by
            <select value={node.by ?? ""} onChange={(e) => set({ by: e.target.value || null })} title="The part that performs this step: a block on a map page">
              <option value="">(not said)</option>
              {parts.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label} (in {x.title})
                </option>
              ))}
            </select>
          </label>
        )}
        {node.kind !== "group" && (
          <>
            <Field key={k("rules")} label="Rules (one per line)" multi value={(node.rules ?? []).join("\n")} save={(v) => set({ rules: lines(v) })} />
            <Field key={k("inputs")} label="Inputs (one per line)" multi value={(node.inputs ?? []).join("\n")} save={(v) => set({ inputs: lines(v) })} />
            <Field key={k("outputs")} label="Outputs (one per line)" multi value={(node.outputs ?? []).join("\n")} save={(v) => set({ outputs: lines(v) })} />
          </>
        )}
        <Field
          key={k("meta")}
          label="Details (key: value, one per line)"
          multi
          value={Object.entries(node.meta ?? {}).map(([a, b]) => `${a}: ${b}`).join("\n")}
          save={(v) => set({ meta: toMeta(v) })}
        />
        {node.kind !== "group" && groups.length > 0 && (
          <label>
            In group
            <select value={node.group ?? ""} onChange={(e) => set({ group: e.target.value || null })}>
              <option value="">(none)</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {node.refs && node.refs.length > 0 && (
          <div className="section">
            <div className="caption">See also</div>
            <ul>
              {node.refs.map((r) => {
                const t = name(r);
                return (
                  <li key={r}>
                    <a onClick={() => open(t.diagram, t.node)}>{t.text}</a>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </>
    );
  }

  const parents = usedIn(p, d.id);
  const reached = paths(p);
  const loose = p.diagrams.filter((x) => !reached.has(x.id));
  return (
    <>
      <h3>Diagram {d.id}</h3>
      <Field key={`${d.id}:title`} label="Title" value={d.title} save={(v) => v.trim() && edit([{ op: "update_diagram", id: d.id, title: v.trim() }])} />
      <Field key={`${d.id}:description`} label="Description" multi value={d.description ?? ""} hint="The question this page answers, in a sentence" save={(v) => edit([{ op: "update_diagram", id: d.id, description: v }])} />
      <label>
        Its arrows mean
        <select value={d.type ?? ""} onChange={(e) => edit([{ op: "update_diagram", id: d.id, type: e.target.value || null }])}>
          <option value="">(not said)</option>
          <option value="flow">Steps in order (flow)</option>
          <option value="map">Relationships between parts (map)</option>
        </select>
      </label>
      <div className="section">
        <div className="caption">Used in</div>
        {d.id === p.root ? (
          <p className="muted">This is the project's root diagram.</p>
        ) : parents.length ? (
          <ul>
            {parents.map((u) => (
              <li key={u.node}>
                <a onClick={() => open(u.diagram, u.node)}>
                  {u.label} (in {title(u.diagram)})
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No block links this diagram. Open a block's details to link it.</p>
        )}
      </div>
      <p className="muted">
        {d.nodes.length} nodes, {d.edges.length} connections, {d.layout === "auto" ? "laid out automatically" : "hand-placed"}, version {d.version}.
      </p>
      {d.id === p.root && loose.length > 0 && (
        <div className="section">
          <div className="caption">Not reached from here (no block on the way links them)</div>
          <ul>
            {loose.map((x) => (
              <li key={x.id}>
                <a onClick={() => open(x.id)}>{x.title}</a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
