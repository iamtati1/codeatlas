import { useId } from 'react';
import { useNavigate } from 'react-router';
import type { FileDependencies, NeighborEdge } from '../../api/types';
import { curve, middleTruncate, NEIGHBORHOOD, neighborhoodLayout, type Point } from '../../lib/graph-layout';
import type { DependencyLinks } from './links';

const LABEL_CHARACTERS = 32;

/**
 * Importers on the left, the focused file in the middle, its imports on the
 * right. The drawing is for pointing and clicking; the lists below it carry
 * the same information for keyboards and screen readers. File names are
 * untrusted and are only ever rendered as SVG text.
 */
export function NeighborhoodGraph({
  data,
  incoming,
  outgoing,
  links,
}: {
  data: FileDependencies;
  incoming: NeighborEdge[];
  outgoing: NeighborEdge[];
  links: DependencyLinks;
}) {
  const navigate = useNavigate();
  const arrowId = useId();
  const layout = neighborhoodLayout(incoming.length, outgoing.length);
  // The layout positions at most NEIGHBORHOOD.maxRows files per side; draw
  // only those ("+N more" points to the lists). Mapping every edge onto the
  // shorter position arrays crashed the page for files with many neighbors.
  const drawnIncoming = incoming.slice(0, layout.incoming.length);
  const drawnOutgoing = outgoing.slice(0, layout.outgoing.length);
  const { nodeWidth, nodeHeight } = NEIGHBORHOOD;
  const middle = (point: Point) => point.y + nodeHeight / 2;
  const centerLeft = { x: layout.center.x, y: middle(layout.center) };
  const centerRight = { x: layout.center.x + nodeWidth, y: middle(layout.center) };

  const summary =
    `${data.file.path}: imported by ${data.incoming.total} file${data.incoming.total === 1 ? '' : 's'}, ` +
    `imports ${data.outgoing.total} file${data.outgoing.total === 1 ? '' : 's'}` +
    (data.cycle.inCycle ? `, in a cycle of ${data.cycle.size} files` : '');

  const edgeClass = (edge: NeighborEdge) => `graph-edge ${edge.typeOnly ? 'type-only' : ''} ${edge.inCycle ? 'in-cycle' : ''}`;

  const node = (edge: NeighborEdge, point: Point) => (
    <g
      key={`${point.x}:${edge.path}`}
      className={`graph-node ${edge.inCycle ? 'in-cycle' : ''} ${edge.status === 'analyzed' ? '' : 'muted'}`}
      transform={`translate(${point.x},${point.y})`}
      onClick={() => navigate(links.focus(edge.path))}
    >
      <title>{edge.path}</title>
      <rect width={nodeWidth} height={nodeHeight} rx={6} />
      <text x={10} y={nodeHeight / 2} dominantBaseline="central">
        {edge.inCycle ? '↻ ' : ''}
        {middleTruncate(edge.path, LABEL_CHARACTERS - (edge.inCycle ? 2 : 0))}
      </text>
    </g>
  );

  const more = (count: number, x: number) =>
    count > 0 ? (
      <text className="graph-more" x={x + 10} y={layout.height - NEIGHBORHOOD.padding} dominantBaseline="auto">
        +{count} more in the list below
      </text>
    ) : null;

  return (
    <div className="neighborhood-graph">
      <svg viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label={summary} preserveAspectRatio="xMidYMin meet">
        <defs>
          <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="graph-arrow" />
          </marker>
        </defs>

        {drawnIncoming.map((edge, index) => (
          <path
            key={`in:${edge.path}`}
            className={edgeClass(edge)}
            d={curve({ x: layout.incoming[index]!.x + nodeWidth, y: middle(layout.incoming[index]!) }, centerLeft)}
            markerEnd={`url(#${arrowId})`}
          />
        ))}
        {drawnOutgoing.map((edge, index) => (
          <path
            key={`out:${edge.path}`}
            className={edgeClass(edge)}
            d={curve(centerRight, { x: layout.outgoing[index]!.x, y: middle(layout.outgoing[index]!) })}
            markerEnd={`url(#${arrowId})`}
          />
        ))}

        {drawnIncoming.map((edge, index) => node(edge, layout.incoming[index]!))}
        {drawnOutgoing.map((edge, index) => node(edge, layout.outgoing[index]!))}

        <g className={`graph-node focus ${data.cycle.inCycle ? 'in-cycle' : ''}`} transform={`translate(${layout.center.x},${layout.center.y})`}>
          <title>{data.file.path}</title>
          <rect width={nodeWidth} height={nodeHeight} rx={6} />
          <text x={10} y={nodeHeight / 2} dominantBaseline="central">
            {data.cycle.inCycle ? '↻ ' : ''}
            {middleTruncate(data.file.path, LABEL_CHARACTERS - (data.cycle.inCycle ? 2 : 0))}
          </text>
        </g>

        {more(layout.hiddenIncoming, 0)}
        {more(layout.hiddenOutgoing, layout.width - nodeWidth)}
      </svg>
    </div>
  );
}
