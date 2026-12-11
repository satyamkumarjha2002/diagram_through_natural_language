// How each kind of node looks, and how an edge is drawn. Sizes and label lines come from shared/model.ts nodeSize(),
// the same numbers the server lays out with, so what the layout reserved is exactly what is drawn. An edge follows
// the layout's own route while its two nodes stand where the layout put them, and runs between them otherwise.
import { BaseEdge, getSmoothStepPath, Handle, Position, useInternalNode } from "@xyflow/react";
import type { Edge as FlowEdge, EdgeProps, Node as FlowNode, NodeProps } from "@xyflow/react";
import type { Node } from "../shared/model.ts";
import type { Box as Rect } from "../shared/read.ts";
import type { Route } from "./api.ts";

export interface BoxData extends Record<string, unknown> {
  node: Node;
  lines: string[];
  tb: boolean; // top to bottom: edges enter at the top and leave at the bottom
  flash: boolean; // just changed by someone else
  link?: { title: string; shared: number; cycle: boolean }; // its internal diagram
  by?: string; // the part performing this step, where it is not the part this page opens
  drill: () => void;
}
export type BoxNode = FlowNode<BoxData, "box">;
export type FrameNode = FlowNode<{ node: Node; flash: boolean }, "frame">;

export function Box({ data }: NodeProps<BoxNode>) {
  const { node, lines, tb, flash, link, by, drill } = data;
  const tip = link && `Open the steps inside this block: ${link.title}${link.shared > 1 ? ` (shared by ${link.shared} blocks)` : ""}${link.cycle ? " (a page already on the path above)" : ""}`;
  return (
    <div className={`box ${node.kind}${link ? " linked" : ""}${flash ? " flash" : ""}`} title={node.description}>
      <Handle type="target" position={tb ? Position.Top : Position.Left} />
      {by && (
        <div className="doer" title={`Done by ${by}`}>
          {by}
        </div>
      )}
      <div className="label">
        {lines.map((l, i) => (
          <div className="line" key={i}>{l}</div>
        ))}
      </div>
      {link && (
        <button className="badge nodrag nopan" title={tip} onClick={drill}>
          Open steps
        </button>
      )}
      <Handle type="source" position={tb ? Position.Bottom : Position.Right} />
    </div>
  );
}

export function Frame({ data }: NodeProps<FrameNode>) {
  return (
    <div className={`frame${data.flash ? " flash" : ""}`} title={data.node.description}>
      <div className="frame-title">{data.node.label}</div>
    </div>
  );
}

export interface RouteData extends Record<string, unknown> {
  route?: Route; // from the layout; absent in a hand-placed diagram
  from: Rect; // where the two nodes stood when the route was computed
  to: Rect;
  fromDiamond: boolean; // a decision is drawn as a diamond inside its box
  toDiamond: boolean;
  text?: string;
}
export type RouteEdge = FlowEdge<RouteData, "route">;

type Point = [number, number];

/** The layout ends an edge on a node's box. A decision is a diamond inside that box: carry the end on to its outline. */
function ontoDiamond([x, y]: Point, b: Rect): Point {
  const [cx, cy, a, h] = [b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2];
  const sides = [Math.abs(y - b.y), Math.abs(y - b.y - b.h), Math.abs(x - b.x), Math.abs(x - b.x - b.w)]; // top, bottom, left, right
  const side = sides.indexOf(Math.min(...sides));
  if (side < 2) {
    const reach = h * (1 - Math.min(1, Math.abs(x - cx) / a));
    return [x, side === 0 ? cy - reach : cy + reach];
  }
  const reach = a * (1 - Math.min(1, Math.abs(y - cy) / h));
  return [side === 2 ? cx - reach : cx + reach, y];
}

/** Straight runs joined by small rounded corners. */
function pathThrough(points: Point[], radius = 8): string {
  const toward = (from: Point, to: Point): Point => {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const k = length ? Math.min(radius, length / 2) / length : 0;
    return [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k];
  };
  let path = `M ${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [before, after] = [toward(points[i], points[i - 1]), toward(points[i], points[i + 1])];
    path += ` L ${before[0]} ${before[1]} Q ${points[i][0]} ${points[i][1]} ${after[0]} ${after[1]}`;
  }
  const end = points.at(-1)!;
  return `${path} L ${end[0]} ${end[1]}`;
}

/** The layout sized a label's box for at most 40 characters; the panel shows a longer label whole. */
const short = (label?: string) => (label && label.length > 40 ? `${label.slice(0, 39)}…` : label);

export function Routed({ id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd }: EdgeProps<RouteEdge>) {
  const a = useInternalNode(source)?.internals.positionAbsolute;
  const b = useInternalNode(target)?.internals.positionAbsolute;
  const route = data?.route;
  // A route belongs to the positions it was computed for. A node that stands elsewhere now (it is being dragged, or was
  // placed by hand) gets a path between the nodes' current positions instead, so an arrow never points at empty space.
  const stands = route && a && b && a.x === data.from.x && a.y === data.from.y && b.x === data.to.x && b.y === data.to.y;
  let path: string;
  let labelX: number;
  let labelY: number;
  if (stands) {
    const points = route.points.map((p): Point => [p[0], p[1]]);
    if (data.fromDiamond) points[0] = ontoDiamond(points[0], data.from);
    if (data.toDiamond) points[points.length - 1] = ontoDiamond(points.at(-1)!, data.to);
    path = pathThrough(points);
    const middle = points[Math.floor((points.length - 1) / 2)];
    [labelX, labelY] = route.label ? [route.label.x + route.label.w / 2, route.label.y + route.label.h / 2] : middle;
  } else [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 8 });
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} label={short(data?.text)} labelX={labelX} labelY={labelY} labelShowBg labelBgPadding={[5, 2]} labelBgBorderRadius={4} interactionWidth={24} />;
}
