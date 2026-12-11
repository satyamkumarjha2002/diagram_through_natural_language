// The page: a top bar that says where you are, the page's title and purpose, the canvas and a side panel, kept in step
// with the server. It opens for reading: nothing a reader does (selecting, following a connection, opening a block)
// changes the project, and the drawing tools appear after "Edit". The address holds where you are:
// #/<project>/<block>/<block>… is the chain of blocks opened from the root (#/<project>/~d7/… starts at a diagram the
// root does not reach), so the path in the top bar (project › Overview › each block opened), the browser's back
// button and links all agree.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { createRoot } from "react-dom/client";
import { Background, Controls, MarkerType, MiniMap, Panel as Corner, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow } from "@xyflow/react";
import type { OnBeforeDelete, Viewport } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./app.css";
import { fullId, nodeSize, pagePart, PLACEABLE, reviewState, search, usedIn, viewHash } from "../shared/model.ts";
import type { Diagram, Id, Node, ProjectFile } from "../shared/model.ts";
import { boxes, isLater, opening, READABLE } from "../shared/read.ts";
import type { Box as Rect } from "../shared/read.ts";
import { call } from "./api.ts";
import type { Event, Failure, Loaded, ProjectInfo, Route, Saved, Show } from "./api.ts";
import { Box, Frame, Routed } from "./nodes.tsx";
import type { BoxNode, FrameNode, RouteEdge } from "./nodes.tsx";
import { Panel } from "./panel.tsx";
import { CopyId, Reader } from "./reader.tsx";
import { PALETTE, setTheme, useTheme } from "./theme.ts";

type FlowNode = BoxNode | FrameNode;
const nodeTypes = { box: Box, frame: Frame };
const edgeTypes = { route: Routed };
const STATUS = {
  checked: ["Checked by Claude", "Claude read this page back against its source and confirmed it. Its walkthrough is in the panel."],
  changed: ["Changed since checked", "This page changed after Claude read it back: treat it as unchecked until Claude confirms it again."],
  draft: ["Draft", "Claude has not read this page back yet: treat it as unchecked."],
} as const;
/** Whether the author read the page back: beside its title, so a draft never passes for a checked page. */
function Status({ d }: { d: Diagram }) {
  const state = reviewState(d);
  return (
    <span className={`status-pill ${state}`} title={STATUS[state][1]}>
      {STATUS[state][0]}
    </span>
  );
}

const NEW_LABEL: Record<string, string> = { start: "Start", end: "End", process: "New step", decision: "Decide?", note: "Note", group: "Group" };
const WHO: Record<string, string> = { agent: "Agent", disk: "Disk", user: "You" };
const arrow = (color: string) => ({ type: MarkerType.ArrowClosed, width: 28, height: 28, markerUnits: "userSpaceOnUse", color });
const narrowScreen = matchMedia("(max-width: 760px)");

interface Crumb { hash: string; d: Diagram; name: string } // name: "Overview", then the label of each block opened
interface Toast { id: number; text: string; open?: () => void }

// What a reader was looking at on each address, so that coming back (Back, Up, a breadcrumb) shows it again. Kept in
// memory only: where someone is looking is not a fact about the project.
interface View { viewport?: Viewport; nodes?: Id[]; edges?: Id[] }
const views = new Map<string, View>();
const remember = (at: string, v: View) => views.set(at, { ...views.get(at), ...v });

function parse(hash: string) {
  const [project = "", ...hops] = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  return { project, hops };
}

/** Follows the address from the root; stops at the first block that no longer leads anywhere (ok: false). */
function resolve(p: ProjectFile, project: string, hops: string[]): { crumbs: Crumb[]; ok: boolean } {
  const byId = new Map(p.diagrams.map((d) => [d.id, d]));
  let hash = `#/${project}`;
  let d = byId.get(p.root)!;
  let rest = hops;
  let name = "Overview";
  if (rest[0]?.startsWith("~")) {
    const start = byId.get(rest[0].slice(1));
    if (!start) return { crumbs: [{ hash, d, name }], ok: false };
    hash += `/${rest[0]}`;
    d = start;
    name = start.title; // no block leads here, so the page's own title names it
    rest = rest.slice(1);
  }
  const crumbs = [{ hash, d, name }];
  for (const hop of rest) {
    const block = d.nodes.find((n) => n.id === hop);
    const next = block?.link === undefined ? undefined : byId.get(block.link);
    if (!block || !next) return { crumbs, ok: false };
    hash += `/${hop}`;
    d = next;
    crumbs.push({ hash, d, name: block.label });
  }
  return { crumbs, ok: true };
}

/** Nodes added or changed between two versions of a project: they are highlighted for a moment. Moves don't count:
 * the automatic layout shifts every node after an insert. */
function changedNodes(a: ProjectFile, b: ProjectFile): Set<Id> {
  const content = ({ x, y, w, h, ...rest }: Node) => JSON.stringify(rest);
  const before = new Map(a.diagrams.flatMap((d) => d.nodes.map((n) => [n.id, content(n)] as const)));
  return new Set(b.diagrams.flatMap((d) => d.nodes.filter((n) => before.get(n.id) !== content(n)).map((n) => n.id)));
}

const typing = () => ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");

function App() {
  const theme = useTheme();
  const [hash, setHash] = useState(location.hash);
  const [projects, setProjects] = useState<ProjectInfo[]>();
  const [data, setData] = useState<{ id: string; loaded: Loaded }>();
  const [failure, setFailure] = useState<Failure>();
  const [follow, setFollow] = useState(true);
  const [narrow, setNarrow] = useState(narrowScreen.matches);
  const [panel, setPanel] = useState(!narrowScreen.matches); // on a narrow screen it opens when something is chosen
  const [edit, setEdit] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [flash, setFlash] = useState<Set<Id>>(new Set());
  // A block (or, when an assistant shows one, an arrow) to select and show once the address `at` is open. The address
  // changes after this is set, so a canvas still showing the old diagram must not take it.
  const [focus, setFocus] = useState<{ at: string; node: Id }>();
  const searchBox = useRef<HTMLInputElement>(null);
  const shown = useRef<Id>(undefined); // the diagram on screen, to stay on it when its address breaks
  const dragging = useRef(false);
  const flashTimer = useRef(0);
  const loads = useRef(0);

  const { project, hops } = parse(hash);
  const p = data?.id === project ? data.loaded.project : undefined;
  const route = useMemo(() => p && resolve(p, project, hops), [p, project, hash]);
  const crumbs = route?.crumbs ?? [];
  const d = crumbs.at(-1)?.d;
  const at = crumbs.at(-1)?.hash;

  // Everything the event handlers below need, as of the latest render.
  const now = useRef({ project, p, d, crumbs, data, follow, edit });
  now.current = { project, p, d, crumbs, data, follow, edit };

  const act = useMemo(() => {
    let toastSeq = 0;
    const a = {
      toast(text: string, open?: () => void) {
        const id = ++toastSeq;
        setToasts((t) => [...t.slice(-3), { id, text, open }]);
        setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 7000);
      },
      go(to: string, select?: Id) {
        setFocus(select ? { at: to, node: select } : undefined);
        if (location.hash !== to) location.hash = to;
      },
      replace(to: string) {
        history.replaceState(null, "", to);
        setHash(to);
      },
      async list() {
        const r = await call<{ projects: ProjectInfo[] }>("/api/projects");
        if (r.ok) setProjects(r.projects);
      },
      /** Reloads a project; `others` marks the nodes someone else changed. */
      async load(id: string, others = false): Promise<ProjectFile | undefined> {
        const ticket = ++loads.current;
        const r = await call<Loaded>(`/api/projects/${id}`);
        // An answer overtaken by a later load is dropped. Not judged by seq: seq goes back when an older copy of the
        // file is restored while the app is stopped, and the page must then show that copy.
        if (ticket !== loads.current) return now.current.data?.loaded.project;
        if (!r.ok) {
          if (id !== now.current.project) return;
          if (r.code !== "NOT_FOUND") return void setFailure(r);
          // The project is gone (its file was removed, or the address is an old one): back to the list, which opens
          // the first project or says that there is none. The list is read first, so that it no longer offers this one.
          setFailure(undefined);
          a.toast(`There is no project "${id}".`);
          await a.list();
          if (id === now.current.project) a.replace("#/");
          return;
        }
        const prev = now.current.data;
        if (others && prev?.id === id) {
          setFlash(changedNodes(prev.loaded.project, r.project));
          clearTimeout(flashTimer.current);
          flashTimer.current = window.setTimeout(() => setFlash(new Set()), 2000);
        }
        if (id === now.current.project) setFailure(undefined);
        setData({ id, loaded: r });
        now.current.data = { id, loaded: r };
        return r.project;
      },
      reload() {
        if (now.current.project) a.load(now.current.project);
      },
      /** One edit of the diagram on screen, with the version last loaded; then a reload. */
      async edit(ops: object[]): Promise<{ ok: boolean; refs?: Record<string, Id> }> {
        const { project, d, data } = now.current;
        if (!d) return { ok: false };
        const version = data?.loaded.project.diagrams.find((x) => x.id === d.id)?.version ?? d.version;
        const r = await call<Saved>(`/api/projects/${project}/edit`, { expected: { [d.id]: version }, ops });
        if (!r.ok)
          a.toast(r.code === "CONFLICT" ? "Not saved: the diagram changed meanwhile. It is reloaded now; try again." : `Not saved (${r.code}): ${r.message}`);
        else for (const w of r.warnings) if (!w.includes("were placed, next to their neighbours")) a.toast(w);
        const p = await a.load(project);
        if (r.ok && r.detached.length)
          a.toast(`No longer reached from the root: ${r.detached.map((id) => p?.diagrams.find((x) => x.id === id)?.title ?? id).join(", ")}. The root's details list them; undo brings the link back.`);
        return r;
      },
      async undo(redo: boolean) {
        const { project, data } = now.current;
        const step = redo ? data?.loaded.redo : data?.loaded.undo;
        if (!step) return;
        const r = await call<Saved>(`/api/projects/${project}/undo`, { seq: step.seq, redo });
        a.toast(r.ok ? `${redo ? "Redone" : "Undone"}: ${step.summary}` : `Not ${redo ? "redone" : "undone"} (${r.code}): ${r.message}`);
        await a.load(project);
      },
      open(diagram: Id, select?: Id) {
        const { project, p } = now.current;
        if (p) a.go(viewHash(project, p, diagram), select);
      },
      /** Opens a block's internal diagram below the current one; one already on the path is opened where it is. */
      drill(block: Id) {
        // The latest load, not the last render: right after "Create internal diagram" the page has not redrawn yet.
        const { crumbs, data } = now.current;
        const link = data?.loaded.project.diagrams.flatMap((x) => x.nodes).find((n) => n.id === block)?.link;
        if (!link) return;
        const here = crumbs.at(-1)!.hash;
        const above = crumbs.findIndex((c) => c.d.id === link);
        const to = above >= 0 ? crumbs[above].hash : `${here}/${block}`;
        remember(here, { nodes: [block], edges: [] }); // coming back shows the block that was opened
        if (above < 0) views.delete(to); // going in starts at the child's own beginning
        a.go(to);
      },
      up() {
        const { crumbs, project } = now.current;
        if (crumbs.length > 1) a.go(crumbs.at(-2)!.hash);
        else if (crumbs[0] && crumbs[0].hash !== `#/${project}`) a.go(`#/${project}`);
      },
      async event(ev: Event | Show) {
        const s = now.current;
        const busy = dragging.current || typing();
        if ("show" in ev) {
          // The assistant points at an item. With Follow on the page goes there; otherwise it offers to.
          const open = () => a.go(ev.show.hash, ev.show.select);
          if (s.follow && !busy) open();
          else a.toast("The assistant wants to show you something.", open);
          return;
        }
        a.list();
        const mine = ev.actor === "user"; // this page, another tab of it, or a script using the REST API
        const say = (p: ProjectFile | undefined, target?: Id) => {
          const where = ev.project === s.project ? "" : ` (in ${ev.project})`;
          a.toast(`${WHO[ev.actor] ?? ev.actor}: ${ev.summary}${where}`, p && target ? () => a.go(viewHash(ev.project, p, target)) : undefined);
        };
        if (ev.project === s.project) {
          const before = s.data?.id === ev.project ? s.data.loaded.project : undefined; // read now: the load replaces it
          const p = await a.load(ev.project, !mine);
          if (!p || mine) return;
          // A diagram this change added is where the agent is working, also when the page on screen changed with it
          // (its block got the link). It is opened through that block, so the path shows the way the user came.
          const added = before && ev.diagrams.find((id) => !before.diagrams.some((x) => x.id === id) && p.diagrams.some((x) => x.id === id));
          const target = added ?? ev.diagrams.find((id) => p.diagrams.some((x) => x.id === id));
          const here = !added && s.d !== undefined && ev.diagrams.includes(s.d.id);
          const via = added && p.diagrams.find((x) => x.id === s.d?.id)?.nodes.find((n) => n.link === added);
          if (!here && target && s.follow && ev.actor === "agent" && !busy) {
            const from = s.crumbs.at(-1)?.hash;
            if (via && from) remember(from, { nodes: [via.id], edges: [] }); // as in drill: coming back shows the block that was opened
            a.go(via && from ? `${from}/${via.id}` : viewHash(ev.project, p, target));
            say(p); // says why the view moved
          } else say(p, here ? undefined : target);
        } else if (!mine) {
          const r = await call<Loaded>(`/api/projects/${ev.project}`);
          const p = r.ok ? r.project : undefined;
          const target = p && ev.diagrams.find((id) => p.diagrams.some((x) => x.id === id));
          if (p && target && s.follow && ev.actor === "agent" && !busy) {
            a.go(viewHash(ev.project, p, target));
            say(p);
          } else say(p, target);
        }
      },
      async create() {
        const name = prompt("Name of the new project")?.trim();
        if (!name) return;
        const r = await call<{ id: string }>("/api/projects", { name });
        if (!r.ok) return a.toast(`Not created (${r.code}): ${r.message}`);
        await a.list();
        a.go(`#/${r.id}`);
      },
      async add(kind: string) {
        const { d } = now.current;
        if (!d) return;
        const r = await a.edit([{ op: "add_node", ref: "$n", diagram: d.id, kind, label: NEW_LABEL[kind] }]);
        const at = now.current.crumbs.at(-1)?.hash;
        if (r.ok && r.refs && at) setFocus({ at, node: r.refs.$n });
      },
      async arrange() {
        const { d } = now.current;
        if (!d) return;
        if (confirm("Arrange this diagram automatically? The positions you placed by hand are discarded (undo brings them back).")) await a.edit([{ op: "arrange", diagram: d.id, discard_manual: true }]);
      },
      async turn() {
        const { d } = now.current;
        if (!d) return;
        const direction = d.direction === "LR" ? "TB" : "LR";
        if (d.layout === "auto") return void (await a.edit([{ op: "update_diagram", id: d.id, direction }]));
        if (confirm("Turning the flow arranges this diagram again, so the positions you placed by hand are discarded (undo brings them back). Turn it?"))
          await a.edit([{ op: "update_diagram", id: d.id, direction }, { op: "arrange", diagram: d.id, discard_manual: true }]);
      },
    };
    return a;
  }, []);

  useEffect(() => {
    const onHash = () => {
      shown.current = undefined; // a typed or followed address: if it breaks, go to what is left of it
      setHash(location.hash);
      setFocus((f) => (f?.at === location.hash ? f : undefined));
    };
    const onFocus = () => {
      act.list();
      if (now.current.project) act.load(now.current.project); // a file restored by hand shows without an event
    };
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "k") {
        e.preventDefault();
        searchBox.current?.focus();
      } else if (typing()) return;
      else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        act.up();
      } else if (!now.current.edit) return; // undo and redo change the project: only while editing
      else if (mod && key === "z") {
        e.preventDefault();
        act.undo(e.shiftKey);
      } else if (mod && key === "y") {
        e.preventDefault();
        act.undo(true);
      }
    };
    const onNarrow = () => setNarrow(narrowScreen.matches);
    addEventListener("hashchange", onHash);
    addEventListener("focus", onFocus);
    addEventListener("keydown", onKey);
    narrowScreen.addEventListener("change", onNarrow);
    // Live changes. EventSource reconnects by itself; every (re)connect reloads, so nothing missed meanwhile is lost.
    const events = new EventSource("/api/events");
    events.onopen = onFocus;
    events.onmessage = (m) => act.event(JSON.parse(m.data));
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("focus", onFocus);
      removeEventListener("keydown", onKey);
      narrowScreen.removeEventListener("change", onNarrow);
      events.close();
    };
  }, []);

  useEffect(() => {
    if (project) act.load(project);
  }, [project]);

  // No project in the address: open the first one.
  useEffect(() => {
    const first = projects?.find((x) => !("error" in x));
    if (!project && first) act.replace(`#/${first.id}`);
  }, [project, projects]);

  // A broken address (a block removed, or a diagram): stay on the diagram if it still exists, else go up to what is left.
  useEffect(() => {
    if (!p || !route || route.ok) return;
    const was = shown.current;
    if (was && p.diagrams.some((x) => x.id === was)) return act.replace(viewHash(project, p, was));
    if (was) act.toast("The diagram you were viewing was removed.");
    act.replace(route.crumbs.at(-1)!.hash);
  }, [route]);
  useEffect(() => {
    if (d) shown.current = d.id;
  });

  const loaded = data?.id === project ? data.loaded : undefined;
  const parents = p && d ? usedIn(p, d.id) : [];
  const detached = crumbs[0]?.hash.includes("/~");
  const open = !failure && p && d && at;
  return (
    <div className="app">
      <header className="bar">
        <select value={project} onChange={(e) => (e.target.value === "+" ? act.create() : act.go(`#/${e.target.value}`))} title="Project" aria-label="Project">
          {!projects?.some((x) => x.id === project) && <option value={project}>{project || "No project"}</option>}
          {projects?.map((x) => (
            <option key={x.id} value={x.id}>
              {"error" in x ? `${x.id} (cannot be read)` : x.name}
            </option>
          ))}
          <option value="+">+ New project…</option>
        </select>
        {/* The path continues from the project: Overview, then each block that was opened. Every earlier step is a link. */}
        <nav className="crumbs" aria-label="Where you are" title={[...(detached ? ["Overview"] : []), ...crumbs.map((c) => c.name)].join(" › ")}>
          {detached && (
            <span>
              <span className="sep"> › </span>
              <a href={`#/${project}`}>Overview</a>
            </span>
          )}
          {crumbs.map((c, i) => (
            <span key={c.hash}>
              <span className="sep"> › </span>
              {i === 0 && detached && <span className="muted">not linked: </span>}
              {i < crumbs.length - 1 ? <a href={c.hash}>{c.name}</a> : <span className="here" aria-current="page">{c.name}</span>}
            </span>
          ))}
        </nav>
        <button title="Up one level (Alt+↑)" onClick={act.up} disabled={crumbs.length < 2 && !detached}>
          Up
        </button>
        {parents.length > 0 && (
          <details className="menu">
            <summary title="The blocks whose steps this page shows">Used in ({parents.length})</summary>
            <div className="list">
              {parents.map((u) => (
                <button
                  key={u.node}
                  onClick={(e) => {
                    e.currentTarget.closest("details")?.removeAttribute("open");
                    act.open(u.diagram, u.node);
                  }}
                >
                  {u.label} <span className="muted">in {p!.diagrams.find((x) => x.id === u.diagram)?.title}</span>
                </button>
              ))}
            </div>
          </details>
        )}
        {p && <Search p={p} project={project} box={searchBox} go={act.go} />}
        <button className={panel ? "on" : ""} aria-pressed={panel} onClick={() => setPanel(!panel)} title={edit ? "The fields of what is selected" : "What the selected block, arrow or page means"}>
          {edit ? "Details" : "Explanation"}
        </button>
        <button className="primary" onClick={() => setEdit(!edit)} disabled={!d} title={edit ? "Back to reading" : "Change this diagram"}>
          {edit ? "Done editing" : "Edit"}
        </button>
        <button className={`wide-only${follow ? " on" : ""}`} aria-pressed={follow} onClick={() => setFollow(!follow)} title="Follow the agent: open the diagram it changes">
          Follow
        </button>
        <button className="wide-only" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())}>
          Full screen
        </button>
        <button className={`wide-only${theme === "dark" ? " on" : ""}`} aria-pressed={theme === "dark"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")} title="Dark theme: kept in this browser">
          Dark
        </button>
      </header>
      {open && edit && (
        <div className="tools">
          <strong>Editing</strong>
          <select value="" onChange={(e) => e.target.value && act.add(e.target.value)} title="Add a block; the layout places it" aria-label="Add a block">
            <option value="">+ Add block</option>
            {PLACEABLE.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <button onClick={() => act.undo(false)} disabled={!loaded?.undo} title={loaded?.undo ? `Undo (Ctrl+Z): ${loaded.undo.summary}, by ${WHO[loaded.undo.actor] ?? loaded.undo.actor}` : "Nothing to undo"}>
            Undo
          </button>
          <button onClick={() => act.undo(true)} disabled={!loaded?.redo} title={loaded?.redo ? `Redo (Ctrl+Y): ${loaded.redo.summary}` : "Nothing to redo"}>
            Redo
          </button>
          <button onClick={act.arrange} disabled={d.layout !== "manual"} title={d.layout === "manual" ? "Arrange automatically (discards hand-placed positions)" : "Already arranged automatically"}>
            Arrange
          </button>
          <button onClick={act.turn} title="Switch between left to right and top to bottom">
            Flow: {d.direction === "TB" ? "top to bottom" : "left to right"}
          </button>
          <span className="muted wide-only">A field saves when you leave it; Esc cancels. Drag to move, drag from a block's dot to connect, Delete removes.</span>
        </div>
      )}
      {open && (
        <div className="heading">
          <h1 tabIndex={-1}>{d.title}</h1>
          <Status d={d} />
          {d.description && <p title={d.description}>{d.description}</p>}
        </div>
      )}
      {failure ? (
        <div className="banner">
          {failure.code === "NOT_FOUND" ? `There is no project "${project}".` : `Could not open "${project}" (${failure.code}): ${failure.message}`}
        </div>
      ) : !project ? (
        <div className="empty">{projects ? "No projects yet. Create one with “+ New project…”, or ask Claude Code to." : "Loading…"}</div>
      ) : open ? (
        <ReactFlowProvider key={at}>
          <Canvas
            project={project}
            p={p}
            d={d}
            at={at}
            crumbs={crumbs}
            routes={loaded?.routes?.[d.id]}
            flash={flash}
            focus={focus && focus.at === at ? focus.node : undefined}
            panel={panel}
            edit={edit}
            narrow={narrow}
            act={act}
            dragging={dragging}
            clearFocus={() => setFocus(undefined)}
            setPanel={setPanel}
            setEdit={setEdit}
          />
        </ReactFlowProvider>
      ) : (
        <div className="empty">Loading…</div>
      )}
      <div className="toasts">
        {toasts.map((t) => (
          <div className="toast" key={t.id}>
            {t.text}
            {t.open && <button onClick={t.open}>Open</button>}
          </div>
        ))}
      </div>
    </div>
  );
}

type Act = {
  edit(ops: object[]): Promise<{ ok: boolean; refs?: Record<string, Id> }>;
  reload(): void;
  open(diagram: Id, select?: Id): void;
  drill(block: Id): void;
};

interface CanvasProps {
  project: string; // the project's id, the first half of every item's ID
  p: ProjectFile;
  d: Diagram;
  at: string; // this page's address
  crumbs: Crumb[];
  routes?: Record<Id, Route>; // how the layout routed this diagram's edges; none when it was placed by hand
  flash: Set<Id>;
  focus?: Id;
  panel: boolean;
  edit: boolean;
  narrow: boolean;
  act: Act;
  dragging: RefObject<boolean>;
  clearFocus: () => void;
  setPanel: (open: boolean) => void;
  setEdit: (edit: boolean) => void;
}

function Canvas({ project, p, d, at, crumbs, routes, flash, focus, panel, edit, narrow, act, dragging, clearFocus, setPanel, setEdit }: CanvasProps) {
  const flow = useReactFlow<FlowNode, RouteEdge>();
  const theme = useTheme();
  const colors = PALETTE[theme]; // arrowheads, dots and the map; app.css draws the rest
  const frame = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [saved] = useState(() => views.get(at)); // what was on screen the last time this address was open
  // The canvas is measured before the diagram is drawn, so that it opens where it should without a jump.
  const [size, setSize] = useState<{ w: number; h: number }>();
  useLayoutEffect(() => setSize({ w: frame.current!.clientWidth, h: frame.current!.clientHeight }), []);
  const start = () => opening(d, frame.current?.clientWidth ?? 0, frame.current?.clientHeight ?? 0);
  useEffect(() => () => void remember(at, { viewport: flow.getViewport() }), []);

  const path = crumbs.map((c) => c.d.id).join("/");
  const built = useMemo(() => {
    const byId = new Map(p.diagrams.map((x) => [x.id, x]));
    const onPath = new Set(path.split("/"));
    const tb = d.direction === "TB";
    const place = boxes(d);
    const node = new Map(d.nodes.map((n) => [n.id, n]));
    // A step names its part on the canvas where ownership changes: where it is not the part this page opens.
    const own = pagePart(p, d.id)?.id;
    const labelOf = new Map(p.diagrams.flatMap((x) => x.nodes.map((m) => [m.id, m.label] as const)));
    // A group comes before its children: React Flow needs a parent first.
    const nodes = [...d.nodes]
      .sort((a, b) => Number(b.kind === "group") - Number(a.kind === "group"))
      .map((n): FlowNode => {
        const { w, h, lines } = nodeSize(n);
        const at = { id: n.id, position: { x: n.x, y: n.y }, width: w, height: h, ...(n.group && { parentId: n.group, extent: "parent" as const }) };
        if (n.kind === "group") return { ...at, type: "frame", data: { node: n, flash: flash.has(n.id) } };
        const inner = n.link === undefined ? undefined : byId.get(n.link);
        const link = inner && { title: inner.title, shared: usedIn(p, inner.id).length, cycle: onPath.has(inner.id) };
        const by = n.by !== undefined && n.by !== own ? labelOf.get(n.by) : undefined;
        return { ...at, type: "box", data: { node: n, lines, tb, flash: flash.has(n.id), link, by, drill: () => act.drill(n.id) } };
      });
    const edges = d.edges.map((e): RouteEdge => {
      const [from, to] = [node.get(e.from)!, node.get(e.to)!];
      const data = { route: routes?.[e.id], from: place.get(e.from)!, to: place.get(e.to)!, fromDiamond: from.kind === "decision", toDiamond: to.kind === "decision", text: e.label };
      return { id: e.id, source: e.from, target: e.to, type: "route", ariaLabel: `${from.label} to ${to.label}${e.label ? `: ${e.label}` : ""}`, data };
    });
    return { nodes, edges };
  }, [p, d, routes, flash, path]);

  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(built.nodes.map((n) => ({ ...n, selected: saved?.nodes?.includes(n.id) })));
  const [edges, setEdges, onEdgesChange] = useEdgesState<RouteEdge>(built.edges.map((e) => ({ ...e, selected: saved?.edges?.includes(e.id) })));
  const count = useRef(d.nodes.length);
  const shape = useRef(d);
  const picked = useRef<Id>(undefined); // the one selected block, as of the latest render

  /** Someone else changed the diagram while it is being read: the block being looked at stays where it is on screen. */
  const stay = (was: Diagram) => {
    const [old, next, el] = [boxes(was), boxes(d), frame.current];
    if (!el) return;
    const v = flow.getViewport();
    const centre = { x: (el.clientWidth / 2 - v.x) / v.zoom, y: (el.clientHeight / 2 - v.y) / v.zoom };
    const away = (b: Rect) => Math.hypot(b.x + b.w / 2 - centre.x, b.y + b.h / 2 - centre.y);
    const both = (id: Id) => old.has(id) && next.has(id);
    const anchor = picked.current && both(picked.current) ? picked.current : was.nodes.filter((n) => n.kind !== "group" && both(n.id)).sort((a, b) => away(old.get(a.id)!) - away(old.get(b.id)!))[0]?.id;
    const [a, b] = anchor ? [old.get(anchor)!, next.get(anchor)!] : [];
    if (a && b && (a.x !== b.x || a.y !== b.y)) flow.setViewport({ x: v.x - (b.x - a.x) * v.zoom, y: v.y - (b.y - a.y) * v.zoom, zoom: v.zoom });
  };

  // New data from the server replaces what is drawn, keeping the selection; never in the middle of a drag.
  useEffect(() => {
    if (dragging.current) return;
    const was = shape.current;
    setNodes((old) => {
      const keep = new Set(focus ? [focus] : old.filter((n) => n.selected).map((n) => n.id));
      return built.nodes.map((n) => ({ ...n, selected: keep.has(n.id) }));
    });
    setEdges((old) => {
      const keep = new Set(focus ? [focus] : old.filter((e) => e.selected).map((e) => e.id)); // the focus may be an arrow: an assistant's "show"
      return built.edges.map((e) => ({ ...e, selected: keep.has(e.id) }));
    });
    // The picture is new (the first nodes of an empty diagram, an arrange, a turn): show it from its start again. A drag
    // making the diagram hand-placed must not move the view, and neither does a change made while reading.
    const redrawn = (count.current === 0 && d.nodes.length > 0) || d.direction !== was.direction || (d.layout === "auto" && was.layout === "manual");
    count.current = d.nodes.length;
    shape.current = d;
    if (redrawn) flow.setViewport(start(), { duration: 300 });
    else if (!edit && was !== d) stay(was);
    // A block that is selected brings itself into view (below); an arrow is shown from the block it leaves.
    const from = d.edges.find((e) => e.id === focus)?.from;
    if (from) setTimeout(() => reveal(from), 50);
    if (focus) clearFocus();
  }, [built, focus]);

  const pickedNodes = nodes.filter((n) => n.selected).flatMap((c) => d.nodes.find((n) => n.id === c.id) ?? []);
  const pickedEdges = edges.filter((e) => e.selected).flatMap((c) => d.edges.find((e) => e.id === c.id) ?? []);
  const node = pickedNodes.length === 1 && !pickedEdges.length ? pickedNodes[0] : undefined;
  const edge = pickedEdges.length === 1 && !pickedNodes.length ? pickedEdges[0] : undefined;
  picked.current = node?.id;
  const selection = [...pickedNodes, ...pickedEdges].map((x) => x.id).join(",");
  useEffect(() => void remember(at, { nodes: pickedNodes.map((n) => n.id), edges: pickedEdges.map((e) => e.id) }), [selection]);

  // What the selection touches: a block's own arrows and the blocks at their other ends, an arrow's two ends, a
  // group's members. These are drawn in the accent colour and everything else is dimmed.
  const lit = useMemo(() => {
    const [ns, es] = [new Set(pickedNodes.map((n) => n.id)), new Set(pickedEdges.map((e) => e.id))];
    if (!ns.size && !es.size) return undefined;
    const near = { nodes: new Set(ns), edges: new Set(es) };
    for (const n of d.nodes) if (n.group && ns.has(n.group)) near.nodes.add(n.id);
    for (const e of d.edges)
      if (ns.has(e.from) || ns.has(e.to) || es.has(e.id)) {
        near.edges.add(e.id);
        near.nodes.add(e.from).add(e.to);
      }
    return near;
  }, [selection, d]);
  const drawnNodes = useMemo(() => (lit ? nodes.map((n) => (n.type === "frame" ? n : { ...n, className: lit.nodes.has(n.id) ? "near" : "far" })) : nodes), [nodes, lit]);
  const drawnEdges = useMemo(
    () =>
      edges.map((e) => {
        const [near, later] = [lit?.edges.has(e.id), isLater(e.data?.text)];
        return { ...e, className: `${later ? "later " : ""}${lit ? (near ? "near" : "far") : ""}`, markerEnd: arrow(near ? colors.accent : later ? colors.later : colors.ink), zIndex: near ? 5 : 0 };
      }),
    [edges, lit, colors],
  );

  /** Brings a block into view when part of it is outside, at a size that can be read. */
  const reveal = (id: Id) => {
    const [b, el] = [boxes(d).get(id), frame.current];
    if (!b || !el || dragging.current) return;
    const { x, y, zoom } = flow.getViewport();
    const outside = b.x * zoom + x < 0 || b.y * zoom + y < 0 || (b.x + b.w) * zoom + x > el.clientWidth || (b.y + b.h) * zoom + y > el.clientHeight;
    if (outside) flow.setCenter(b.x + b.w / 2, b.y + b.h / 2, { zoom: Math.max(zoom, READABLE), duration: 300 });
  };
  // After following a connection, a search hit, or the panel taking part of a narrow screen.
  useEffect(() => {
    if (!node || !size) return;
    const timer = setTimeout(() => reveal(node.id), 50);
    return () => clearTimeout(timer);
  }, [node?.id, panel, size]);

  const element = (id?: Id) => (id ? frame.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`) : undefined);
  // A page that has just opened takes the keyboard focus: the block that was selected when coming back to it, else its
  // title, so that the next Tab goes into the diagram and not through the top bar again.
  useEffect(() => {
    // Only when the focus is on nothing in particular: the body, or the title this effect focused on the page before
    // (the title outlives the page, so after Alt+Up from a page opened by keyboard it still has the focus).
    const on = document.activeElement;
    if (!size || (on !== document.body && on !== document.querySelector(".heading h1"))) return;
    const timer = setTimeout(() => (element(saved?.nodes?.length === 1 ? saved.nodes[0] : undefined) ?? document.querySelector<HTMLElement>(".heading h1"))?.focus({ preventScroll: true }), 50);
    return () => clearTimeout(timer);
  }, [size]);
  /** The panel's text is what gets read next: after choosing a block with the keyboard, or a neighbour in the panel. */
  const read = () => setTimeout(() => heading.current?.focus(), 50);
  const onKey = (e: ReactKeyboardEvent) => {
    if (edit || (e.key !== "Enter" && e.key !== " ") || !(e.target as HTMLElement).classList.contains("react-flow__node")) return;
    setPanel(true);
    read();
  };
  const select = (pick: { node?: Id; edge?: Id }) => {
    setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === pick.node })));
    setEdges((es) => es.map((e) => ({ ...e, selected: e.id === pick.edge })));
    read();
  };

  // Deleting sends the removal and lets the reload redraw: React Flow removes nothing itself.
  const onBeforeDelete: OnBeforeDelete<FlowNode, RouteEdge> = async ({ nodes: ns, edges: es }) => {
    const gone = new Set(ns.filter((n) => n.selected).map((n) => n.id)); // a group's children stay (the model keeps them)
    const ops = [
      ...[...gone].map((id) => ({ op: "remove_node", id })),
      ...es.filter((e) => e.selected && !gone.has(e.source) && !gone.has(e.target)).map((e) => ({ op: "remove_edge", id: e.id })),
    ];
    if (ops.length) await act.edit(ops);
    return false;
  };

  return (
    <div className={`main${panel ? "" : " wide"} ${edit ? "editing" : "reading"}`}>
      <div className="canvas" ref={frame} onKeyDown={onKey}>
        {size && (
          <ReactFlow
            colorMode={theme}
            nodes={drawnNodes}
            edges={drawnEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            nodesDraggable={edit}
            nodesConnectable={edit}
            edgesFocusable={false}
            deleteKeyCode={edit ? ["Delete", "Backspace"] : null}
            onNodeClick={() => narrow && setPanel(true)}
            onEdgeClick={() => narrow && setPanel(true)}
            onNodeDragStart={() => (dragging.current = true)}
            onNodeDragStop={(_, __, moved) => {
              dragging.current = false;
              const ops = moved.flatMap((n) => {
                const m = d.nodes.find((x) => x.id === n.id);
                const [x, y] = [Math.round(n.position.x), Math.round(n.position.y)];
                return m && (m.x !== x || m.y !== y) ? [{ op: "update_node", id: n.id, x, y }] : [];
              });
              if (ops.length) act.edit(ops);
              else act.reload(); // draws what came in during the drag
            }}
            onNodeDoubleClick={(_, n) => n.type === "box" && n.data.node.link && act.drill(n.id)}
            onConnect={(c) => act.edit([{ op: "add_edge", from: c.source, to: c.target }])}
            onBeforeDelete={onBeforeDelete}
            zoomOnDoubleClick={false}
            minZoom={0.1}
            defaultViewport={saved?.viewport ?? opening(d, size.w, size.h)}
          >
            <Background color={colors.dots} />
            <Corner position="top-right" className="view">
              <button onClick={() => flow.fitView({ maxZoom: 1.25, duration: 300 })} title="Show the whole diagram; its text may become too small to read">
                Fit all
              </button>
              <button onClick={() => flow.setViewport(start(), { duration: 300 })} title="Back to where this page opens, at a size that can be read">
                Reset view
              </button>
            </Corner>
            <Controls showFitView={false} showInteractive={false} />
            {/* A map helps on a page larger than the canvas. On a page that opens whole it would only cover blocks. */}
            {!opening(d, size.w, size.h).whole && <MiniMap pannable zoomable nodeColor={colors.map} ariaLabel="Map of the whole diagram" style={narrow ? { width: 104, height: 72 } : undefined} />}
          </ReactFlow>
        )}
        {d.nodes.length === 0 && <div className="hint">This page is empty. {edit ? "Add a block with “+ Add block”" : "Choose Edit to add blocks"}, or ask Claude Code to draw it.</div>}
      </div>
      {panel &&
        (edit ? (
          <aside className="panel editor" aria-label="Details">
            <header>
              <span className="what">Editing</span>
              <button onClick={() => setEdit(false)}>Done</button>
            </header>
            <CopyId key={(node ?? edge ?? d).id} id={fullId(project, (node ?? edge ?? d).id)} />
            <Panel p={p} d={d} node={node} edge={edge} edit={act.edit} open={act.open} drill={act.drill} />
          </aside>
        ) : (
          <Reader
            project={project}
            p={p}
            d={d}
            nodes={pickedNodes}
            edges={pickedEdges}
            above={new Set(path.split("/"))}
            heading={heading}
            select={select}
            open={act.open}
            drill={act.drill}
            edit={() => setEdit(true)}
            back={() => element(node?.id)?.focus()}
            close={() => {
              setPanel(false);
              element(node?.id)?.focus();
            }}
          />
        ))}
    </div>
  );
}

function Search({ p, project, box, go }: { p: ProjectFile; project: string; box: RefObject<HTMLInputElement | null>; go: (to: string, select?: Id) => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const hits = useMemo(() => (q.trim() ? search(p, q, 20).hits : []), [p, q]);
  const title = (id: Id) => p.diagrams.find((x) => x.id === id)?.title;
  const pick = (i: number) => {
    const h = hits[i];
    if (!h) return;
    setQ("");
    box.current?.blur();
    go(viewHash(project, p, h.diagram ?? h.id), h.diagram && h.id);
  };
  return (
    <div className="menu search">
      <input
        ref={box}
        value={q}
        placeholder="Search (Ctrl+K)"
        aria-label="Search this project"
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onBlur={() => setQ("")}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, hits.length - 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (e.key === "Enter") pick(active);
          else if (e.key === "Escape") e.currentTarget.blur();
        }}
      />
      {q.trim() && (
        <div className="list">
          {hits.length === 0 && <div className="muted pad">Nothing matches.</div>}
          {hits.map((h, i) => (
            <button
              key={h.id}
              className={i === active ? "active" : ""}
              onMouseDown={(e) => {
                e.preventDefault(); // keep the focus, or the list closes before the click lands
                pick(i);
              }}
            >
              <span className="kind">{h.kind}</span> {h.label}
              {h.diagram && <span className="muted"> in {title(h.diagram)}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
