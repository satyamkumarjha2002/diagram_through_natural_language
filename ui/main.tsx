// The page (plan §5.8): a top bar, the canvas and the details panel, kept in step with the server. The address holds
// where you are: #/<project>/<block>/<block>… is the chain of blocks opened from the root (#/<project>/~d7/… starts at
// a diagram the root does not reach), so the breadcrumbs, the browser's back button and links all agree.
import { useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { createRoot } from "react-dom/client";
import { Background, Controls, MarkerType, MiniMap, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow } from "@xyflow/react";
import type { Edge as FlowEdge, OnBeforeDelete } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./app.css";
import { KINDS, nodeSize, search, usedIn, viewHash } from "../shared/model.ts";
import type { Diagram, Id, Node, ProjectFile } from "../shared/model.ts";
import { call } from "./api.ts";
import type { Event, Failure, Loaded, ProjectInfo, Saved } from "./api.ts";
import { Box, Frame } from "./nodes.tsx";
import type { BoxNode, FrameNode } from "./nodes.tsx";
import { Panel } from "./panel.tsx";

type FlowNode = BoxNode | FrameNode;
const nodeTypes = { box: Box, frame: Frame };
const NEW_LABEL: Record<string, string> = { start: "Start", end: "End", process: "New step", decision: "Decide?", note: "Note", group: "Group" };
const WHO: Record<string, string> = { agent: "Agent", disk: "Disk", user: "You" };

interface Crumb { hash: string; d: Diagram }
interface Toast { id: number; text: string; open?: () => void }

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
  if (rest[0]?.startsWith("~")) {
    const start = byId.get(rest[0].slice(1));
    if (!start) return { crumbs: [{ hash, d }], ok: false };
    hash += `/${rest[0]}`;
    d = start;
    rest = rest.slice(1);
  }
  const crumbs = [{ hash, d }];
  for (const hop of rest) {
    const link = d.nodes.find((n) => n.id === hop)?.link;
    const next = link === undefined ? undefined : byId.get(link);
    if (!next) return { crumbs, ok: false };
    hash += `/${hop}`;
    d = next;
    crumbs.push({ hash, d });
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
  const [hash, setHash] = useState(location.hash);
  const [projects, setProjects] = useState<ProjectInfo[]>();
  const [data, setData] = useState<{ id: string; loaded: Loaded }>();
  const [failure, setFailure] = useState<Failure>();
  const [follow, setFollow] = useState(true);
  const [panel, setPanel] = useState(true);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [flash, setFlash] = useState<Set<Id>>(new Set());
  // A node to select and show once the address `at` is open. The address changes after this is set, so a canvas
  // still showing the old diagram must not take it.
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

  // Everything the event handlers below need, as of the latest render.
  const now = useRef({ project, p, d, crumbs, data, follow });
  now.current = { project, p, d, crumbs, data, follow };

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
          if (id === now.current.project) setFailure(r);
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
        const at = crumbs.findIndex((c) => c.d.id === link);
        a.go(at >= 0 ? crumbs[at].hash : `${crumbs.at(-1)!.hash}/${block}`);
      },
      up() {
        const { crumbs, project } = now.current;
        if (crumbs.length > 1) a.go(crumbs.at(-2)!.hash);
        else if (crumbs[0] && crumbs[0].hash !== `#/${project}`) a.go(`#/${project}`);
      },
      async event(ev: Event) {
        a.list();
        const mine = ev.actor === "user"; // this page, another tab of it, or a script using the REST API
        const s = now.current;
        const busy = dragging.current || typing();
        const say = (p: ProjectFile | undefined, target?: Id) => {
          const where = ev.project === s.project ? "" : ` (in ${ev.project})`;
          a.toast(`${WHO[ev.actor] ?? ev.actor}: ${ev.summary}${where}`, p && target ? () => a.go(viewHash(ev.project, p, target)) : undefined);
        };
        if (ev.project === s.project) {
          const p = await a.load(ev.project, !mine);
          if (!p || mine) return;
          const target = ev.diagrams.find((id) => p.diagrams.some((x) => x.id === id));
          const here = s.d !== undefined && ev.diagrams.includes(s.d.id);
          if (!here && target && s.follow && ev.actor === "agent" && !busy) {
            a.go(viewHash(ev.project, p, target));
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
      else if (mod && key === "z") {
        e.preventDefault();
        act.undo(e.shiftKey);
      } else if (mod && key === "y") {
        e.preventDefault();
        act.undo(true);
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        act.up();
      }
    };
    addEventListener("hashchange", onHash);
    addEventListener("focus", onFocus);
    addEventListener("keydown", onKey);
    // Live changes. EventSource reconnects by itself; every (re)connect reloads, so nothing missed meanwhile is lost.
    const events = new EventSource("/api/events");
    events.onopen = onFocus;
    events.onmessage = (m) => act.event(JSON.parse(m.data));
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("focus", onFocus);
      removeEventListener("keydown", onKey);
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
  return (
    <div className="app">
      <header className="bar">
        <select value={project} onChange={(e) => (e.target.value === "+" ? act.create() : act.go(`#/${e.target.value}`))} title="Project">
          {!projects?.some((x) => x.id === project) && <option value={project}>{project || "No project"}</option>}
          {projects?.map((x) => (
            <option key={x.id} value={x.id}>
              {"error" in x ? `${x.id} (cannot be read)` : x.name}
            </option>
          ))}
          <option value="+">+ New project…</option>
        </select>
        <button title="The root diagram" onClick={() => act.go(`#/${project}`)} disabled={!p}>
          ⌂
        </button>
        <button title="Up one level (Alt+↑)" onClick={act.up} disabled={crumbs.length < 2 && !detached}>
          ↑
        </button>
        <nav className="crumbs">
          {crumbs.map((c, i) => (
            <span key={c.hash}>
              {i > 0 && <span className="sep"> › </span>}
              {i === 0 && detached && <span className="muted">not linked: </span>}
              {i < crumbs.length - 1 ? <a href={c.hash}>{c.d.title}</a> : <span className="here">{c.d.title}</span>}
            </span>
          ))}
        </nav>
        {parents.length > 0 && (
          <details className="menu">
            <summary title="The blocks whose internal diagram this is">Used in ({parents.length})</summary>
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
        <span className="spacer" />
        {p && <Search p={p} project={project} box={searchBox} go={act.go} />}
        <select value="" onChange={(e) => e.target.value && act.add(e.target.value)} disabled={!d} title="Add a node; the layout places it">
          <option value="">+ Add</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <button onClick={() => act.undo(false)} disabled={!loaded?.undo} title={loaded?.undo ? `Undo (Ctrl+Z): ${loaded.undo.summary}, by ${WHO[loaded.undo.actor] ?? loaded.undo.actor}` : "Nothing to undo"}>
          ↶
        </button>
        <button onClick={() => act.undo(true)} disabled={!loaded?.redo} title={loaded?.redo ? `Redo (Ctrl+Y): ${loaded.redo.summary}` : "Nothing to redo"}>
          ↷
        </button>
        <button onClick={act.arrange} disabled={d?.layout !== "manual"} title={d?.layout === "manual" ? "Arrange automatically (discards hand-placed positions)" : "Already arranged automatically"}>
          Arrange
        </button>
        <button onClick={act.turn} disabled={!d} title="Flow left to right, or top to bottom">
          {d?.direction === "TB" ? "↓ TB" : "→ LR"}
        </button>
        <button className={follow ? "on" : ""} onClick={() => setFollow(!follow)} title="Follow the agent: open the diagram it changes">
          Follow
        </button>
        <button className={panel ? "on" : ""} onClick={() => setPanel(!panel)} title="Details panel">
          Details
        </button>
        <button onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())} title="Full screen">
          ⛶
        </button>
      </header>
      {failure ? (
        <div className="banner">
          {failure.code === "NOT_FOUND" ? `There is no project "${project}".` : `Could not open "${project}" (${failure.code}): ${failure.message}`}
        </div>
      ) : !project ? (
        <div className="empty">{projects ? "No projects yet. Create one with “+ New project…”, or ask Claude Code to." : "Loading…"}</div>
      ) : p && d ? (
        <ReactFlowProvider key={`${project}/${d.id}`}>
          <Canvas
            p={p}
            d={d}
            crumbs={crumbs}
            flash={flash}
            focus={focus && focus.at === crumbs.at(-1)?.hash ? focus.node : undefined}
            panel={panel}
            act={act}
            dragging={dragging}
            clearFocus={() => setFocus(undefined)}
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

function Canvas(props: { p: ProjectFile; d: Diagram; crumbs: Crumb[]; flash: Set<Id>; focus?: Id; panel: boolean; act: Act; dragging: RefObject<boolean>; clearFocus: () => void }) {
  const { p, d, crumbs, flash, focus, panel, act, dragging, clearFocus } = props;
  const flow = useReactFlow<FlowNode, FlowEdge>();
  const path = crumbs.map((c) => c.d.id).join("/");
  const built = useMemo(() => {
    const byId = new Map(p.diagrams.map((x) => [x.id, x]));
    const onPath = new Set(path.split("/"));
    const tb = d.direction === "TB";
    // A group comes before its children: React Flow needs a parent first.
    const nodes = [...d.nodes]
      .sort((a, b) => Number(b.kind === "group") - Number(a.kind === "group"))
      .map((n): FlowNode => {
        const { w, h, lines } = nodeSize(n);
        const at = { id: n.id, position: { x: n.x, y: n.y }, width: w, height: h, ...(n.group && { parentId: n.group, extent: "parent" as const }) };
        if (n.kind === "group") return { ...at, type: "frame", data: { node: n, flash: flash.has(n.id) } };
        const inner = n.link === undefined ? undefined : byId.get(n.link);
        const link = inner && { nodes: inner.nodes.length, shared: usedIn(p, inner.id).length, cycle: onPath.has(inner.id) };
        return { ...at, type: "box", data: { node: n, lines, tb, flash: flash.has(n.id), link, drill: () => act.drill(n.id) } };
      });
    const edges: FlowEdge[] = d.edges.map((e) => ({ id: e.id, source: e.from, target: e.to, label: e.label, type: "smoothstep", markerEnd: { type: MarkerType.ArrowClosed } }));
    return { nodes, edges };
  }, [p, d, flash, path]);

  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(built.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(built.edges);
  const count = useRef(d.nodes.length);
  const shape = useRef(d);
  // New data from the server replaces what is drawn, keeping the selection; never in the middle of a drag.
  useEffect(() => {
    if (dragging.current) return;
    setNodes((old) => {
      const keep = new Set(focus ? [focus] : old.filter((n) => n.selected).map((n) => n.id));
      return built.nodes.map((n) => ({ ...n, selected: keep.has(n.id) }));
    });
    setEdges((old) => {
      const keep = new Set(focus ? [] : old.filter((e) => e.selected).map((e) => e.id));
      return built.edges.map((e) => ({ ...e, selected: keep.has(e.id) }));
    });
    // Fit the view when the picture is new: the first nodes of an empty diagram, an arrange, a turn. A drag making
    // the diagram hand-placed must not move the view.
    const redrawn = (count.current === 0 && d.nodes.length > 0) || d.direction !== shape.current.direction || (d.layout === "auto" && shape.current.layout === "manual");
    const show = focus ? { nodes: [{ id: focus }], maxZoom: 1.2, duration: 300 } : redrawn ? { maxZoom: 1, duration: 300 } : undefined;
    count.current = d.nodes.length;
    shape.current = d;
    if (show) setTimeout(() => flow.fitView(show), 50);
    if (focus) clearFocus();
  }, [built, focus]);

  const chosen = nodes.filter((n) => n.selected);
  const chosenEdges = edges.filter((e) => e.selected);
  const node = chosen.length === 1 && !chosenEdges.length ? d.nodes.find((n) => n.id === chosen[0].id) : undefined;
  const edge = chosenEdges.length === 1 && !chosen.length ? d.edges.find((e) => e.id === chosenEdges[0].id) : undefined;

  // Deleting sends the removal and lets the reload redraw: React Flow removes nothing itself.
  const onBeforeDelete: OnBeforeDelete<FlowNode, FlowEdge> = async ({ nodes: ns, edges: es }) => {
    const gone = new Set(ns.filter((n) => n.selected).map((n) => n.id)); // a group's children stay (the model keeps them)
    const ops = [
      ...[...gone].map((id) => ({ op: "remove_node", id })),
      ...es.filter((e) => e.selected && !gone.has(e.source) && !gone.has(e.target)).map((e) => ({ op: "remove_edge", id: e.id })),
    ];
    if (ops.length) await act.edit(ops);
    return false;
  };

  return (
    <div className={`main${panel ? "" : " wide"}`}>
      <div className="canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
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
          deleteKeyCode={["Delete", "Backspace"]}
          zoomOnDoubleClick={false}
          minZoom={0.1}
          fitView
          fitViewOptions={{ maxZoom: 1 }}
        >
          <Background />
          <Controls />
          <MiniMap pannable zoomable />
        </ReactFlow>
        {d.nodes.length === 0 && <div className="hint">This diagram is empty. Add a node with “+ Add”, or ask Claude Code to draw it.</div>}
      </div>
      {panel && <Panel p={p} d={d} node={node} edge={edge} edit={act.edit} open={act.open} drill={act.drill} />}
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
