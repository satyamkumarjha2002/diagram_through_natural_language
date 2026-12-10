// How each kind of node looks. Sizes and label lines come from shared/model.ts nodeSize(), the same numbers the server
// lays out with, so what the layout reserved is exactly what is drawn.
import { Handle, Position } from "@xyflow/react";
import type { Node as FlowNode, NodeProps } from "@xyflow/react";
import type { Node } from "../shared/model.ts";

export interface BoxData extends Record<string, unknown> {
  node: Node;
  lines: string[];
  tb: boolean; // top to bottom: edges enter at the top and leave at the bottom
  flash: boolean; // just changed by someone else
  link?: { nodes: number; shared: number; cycle: boolean }; // its internal diagram
  drill: () => void;
}
export type BoxNode = FlowNode<BoxData, "box">;
export type FrameNode = FlowNode<{ node: Node; flash: boolean }, "frame">;

export function Box({ data }: NodeProps<BoxNode>) {
  const { node, lines, tb, flash, link, drill } = data;
  const tip = link && `Open its internal diagram (${link.nodes} nodes)${link.shared > 1 ? `, used by ${link.shared} blocks` : ""}${link.cycle ? "; it is already on the path above" : ""}`;
  return (
    <div className={`box ${node.kind}${link ? " linked" : ""}${flash ? " flash" : ""}`} title={node.description}>
      <Handle type="target" position={tb ? Position.Top : Position.Left} />
      <div className="label">
        {lines.map((l, i) => (
          <div className="line" key={i}>{l}</div>
        ))}
      </div>
      {link && (
        <button className="badge nodrag" title={tip} onClick={drill}>
          ▸ {link.nodes}
          {link.shared > 1 && ` · shared ×${link.shared}`}
          {link.cycle && " ↺"}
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
