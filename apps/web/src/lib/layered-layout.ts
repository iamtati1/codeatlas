import type { Point } from './graph-layout';

export const LAYERED = {
  maxNodes: 150,
  columnWidth: 230,
  nodeWidth: 190,
  rowHeight: 32,
  nodeHeight: 24,
  padding: 12,
} as const;

/**
 * Left-to-right layers for a small repository graph: importers before the
 * files they import. Files in one cycle share a layer, so the graph of
 * cycles-as-single-nodes is acyclic and longest-path layering applies.
 * Within a layer, one barycenter pass orders files near their importers.
 */
export function layeredLayout(
  nodes: readonly { path: string; cycleId: number | null }[],
  edges: readonly { source: string; target: string }[]
) {
  const groupOf = new Map(nodes.map((node) => [node.path, node.cycleId === null ? `f:${node.path}` : `c:${node.cycleId}`]));
  const groups = [...new Set(groupOf.values())];
  const successors = new Map(groups.map((group) => [group, new Set<string>()]));
  const indegree = new Map(groups.map((group) => [group, 0]));

  for (const edge of edges) {
    const from = groupOf.get(edge.source);
    const to = groupOf.get(edge.target);
    if (!from || !to || from === to || successors.get(from)!.has(to)) continue;
    successors.get(from)!.add(to);
    indegree.set(to, indegree.get(to)! + 1);
  }

  // Kahn's algorithm, assigning each group the longest distance from a source.
  const layerOfGroup = new Map(groups.map((group) => [group, 0]));
  const queue = groups.filter((group) => indegree.get(group) === 0);
  for (let index = 0; index < queue.length; index++) {
    const group = queue[index]!;
    for (const next of successors.get(group)!) {
      layerOfGroup.set(next, Math.max(layerOfGroup.get(next)!, layerOfGroup.get(group)! + 1));
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }

  const layers: string[][] = [];
  for (const node of [...nodes].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    const layer = layerOfGroup.get(groupOf.get(node.path)!) ?? 0;
    (layers[layer] ??= []).push(node.path);
  }

  const rowOf = new Map<string, number>();
  const predecessors = new Map<string, string[]>();
  for (const edge of edges) {
    if (!predecessors.has(edge.target)) predecessors.set(edge.target, []);
    predecessors.get(edge.target)!.push(edge.source);
  }

  for (const layer of layers) {
    if (!layer) continue;
    const barycenter = (path: string) => {
      const rows = (predecessors.get(path) ?? []).map((source) => rowOf.get(source)).filter((row): row is number => row !== undefined);
      return rows.length ? rows.reduce((sum, row) => sum + row, 0) / rows.length : Number.POSITIVE_INFINITY;
    };
    const keyed = layer.map((path, index) => ({ path, key: barycenter(path), index }));
    keyed.sort((left, right) => left.key - right.key || left.index - right.index);
    keyed.forEach((entry, row) => rowOf.set(entry.path, row));
    layer.splice(0, layer.length, ...keyed.map((entry) => entry.path));
  }

  const positions = new Map<string, Point>();
  layers.forEach((layer, column) =>
    layer?.forEach((path, row) =>
      positions.set(path, { x: LAYERED.padding + column * LAYERED.columnWidth, y: LAYERED.padding + row * LAYERED.rowHeight })
    )
  );

  const rows = Math.max(1, ...layers.map((layer) => layer?.length ?? 0));
  return {
    positions,
    width: LAYERED.padding * 2 + Math.max(0, layers.length - 1) * LAYERED.columnWidth + LAYERED.nodeWidth,
    height: LAYERED.padding * 2 + rows * LAYERED.rowHeight,
    layerCount: layers.length,
  };
}
