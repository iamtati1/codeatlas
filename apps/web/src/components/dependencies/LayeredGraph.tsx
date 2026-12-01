import { useId, useMemo } from 'react';
import { useNavigate } from 'react-router';
import type { OverviewEdge, OverviewNode } from '../../api/types';
import { curve, middleTruncate } from '../../lib/graph-layout';
import { LAYERED, layeredLayout } from '../../lib/layered-layout';
import type { DependencyLinks } from './links';

/**
 * The whole dependency graph of a small repository, in left-to-right
 * layers (importers before what they import). Only drawn up to
 * LAYERED.maxNodes files; the lists on the page are the accessible view.
 */
export function LayeredGraph({ nodes, edges, links }: { nodes: OverviewNode[]; edges: OverviewEdge[]; links: DependencyLinks }) {
  const navigate = useNavigate();
  const arrowId = useId();
  const layout = useMemo(() => layeredLayout(nodes, edges), [nodes, edges]);
  const { nodeWidth, nodeHeight } = LAYERED;

  return (
    <div className="layered-graph">
      <svg
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        width={layout.width}
        height={layout.height}
        role="img"
        aria-label={`Dependency graph of ${nodes.length} files in ${layout.layerCount} layers`}
      >
        <defs>
          <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="graph-arrow" />
          </marker>
        </defs>
        {edges.map((edge) => {
          const from = layout.positions.get(edge.source);
          const to = layout.positions.get(edge.target);
          if (!from || !to) return null;
          const sameColumn = from.x === to.x;
          // Within a cycle (same layer), connect the right edges with a loop out to the side.
          const start = { x: from.x + nodeWidth, y: from.y + nodeHeight / 2 };
          const end = sameColumn ? { x: to.x + nodeWidth, y: to.y + nodeHeight / 2 } : { x: to.x, y: to.y + nodeHeight / 2 };
          const d = sameColumn
            ? `M${start.x},${start.y} C${start.x + 28},${start.y} ${end.x + 28},${end.y} ${end.x},${end.y}`
            : curve(start, end);
          return (
            <path
              key={`${edge.source}->${edge.target}`}
              d={d}
              className={`graph-edge ${edge.typeOnly ? 'type-only' : ''} ${edge.cycleId !== null ? 'in-cycle' : ''}`}
              markerEnd={`url(#${arrowId})`}
            />
          );
        })}
        {nodes.map((node) => {
          const point = layout.positions.get(node.path)!;
          return (
            <g
              key={node.path}
              className={`graph-node ${node.cycleId !== null ? 'in-cycle' : ''} ${node.status === 'analyzed' ? '' : 'muted'}`}
              transform={`translate(${point.x},${point.y})`}
              onClick={() => navigate(links.focus(node.path))}
            >
              <title>{node.path}</title>
              <rect width={nodeWidth} height={nodeHeight} rx={5} />
              <text x={8} y={nodeHeight / 2} dominantBaseline="central">
                {node.cycleId !== null ? '↻ ' : ''}
                {middleTruncate(node.path, node.cycleId !== null ? 24 : 26)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
