/**
 * Pure, in-memory graph algorithms for file-level dependency graphs.
 *
 * Nodes are repository paths. Callers load edges from one analysis run
 * (inside one read snapshot) and run these after the transaction ends, so
 * no database connection is held during CPU work.
 */

export interface GraphEdge {
    source: string;
    target: string;
    /** True when every reference behind the edge is type-only. */
    typeOnly: boolean;
}

export interface Cycle {
    /** 1-based, stable for a given edge set: largest first, then by first path. */
    id: number;
    /** Every file in the cycle, in byte order. */
    paths: string[];
    /** The cycle disappears when type-only edges are ignored. */
    typeOnlyDependent: boolean;
}

export interface CycleAnalysis {
    cycles: Cycle[];
    /** Cycle id for every path that is in a cycle. */
    cycleOf: Map<string, number>;
}

/** Orders strings by their UTF-8 bytes, matching PostgreSQL's `COLLATE "C"`. */
export function compareBytes(left: string, right: string): number {
    return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/**
 * Strongly connected components (Tarjan), written iteratively so a long
 * import chain cannot overflow the call stack. Self-loops and duplicate
 * edges are ignored. Returns only components with more than one node,
 * since a file importing itself is not drawn as a cycle.
 */
export function stronglyConnectedComponents(edges: Iterable<Pick<GraphEdge, 'source' | 'target'>>): string[][] {
    const indexOf = new Map<string, number>();
    const names: string[] = [];
    const adjacency: number[][] = [];
    const seen = new Set<string>();

    const node = (name: string) => {
        let id = indexOf.get(name);
        if (id === undefined) {
            id = names.length;
            indexOf.set(name, id);
            names.push(name);
            adjacency.push([]);
        }
        return id;
    };

    for (const edge of edges) {
        if (edge.source === edge.target) continue;
        const from = node(edge.source);
        const to = node(edge.target);
        const key = `${from}:${to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        adjacency[from]!.push(to);
    }

    const count = names.length;
    const index = new Int32Array(count).fill(-1);
    const lowLink = new Int32Array(count);
    const onStack = new Uint8Array(count);
    const stack: number[] = [];
    const components: string[][] = [];
    let nextIndex = 0;

    // Explicit call stack: [node, position in its adjacency list].
    const frames: [number, number][] = [];

    for (let start = 0; start < count; start++) {
        if (index[start] !== -1) continue;
        frames.push([start, 0]);

        while (frames.length > 0) {
            const frame = frames[frames.length - 1]!;
            const [current, position] = frame;

            if (position === 0) {
                index[current] = lowLink[current] = nextIndex++;
                stack.push(current);
                onStack[current] = 1;
            }

            const neighbors = adjacency[current]!;

            if (position < neighbors.length) {
                frame[1] = position + 1;
                const next = neighbors[position]!;

                if (index[next] === -1) {
                    frames.push([next, 0]);
                } else if (onStack[next]) {
                    lowLink[current] = Math.min(lowLink[current]!, index[next]!);
                }
                continue;
            }

            frames.pop();

            if (frames.length > 0) {
                const parent = frames[frames.length - 1]![0];
                lowLink[parent] = Math.min(lowLink[parent]!, lowLink[current]!);
            }

            if (lowLink[current] === index[current]) {
                const component: string[] = [];
                let member: number;
                do {
                    member = stack.pop()!;
                    onStack[member] = 0;
                    component.push(names[member]!);
                } while (member !== current);

                if (component.length > 1) {
                    components.push(component);
                }
            }
        }
    }

    return components;
}

/**
 * Cycles over all edges, each flagged when it only exists through
 * type-only imports (no cycle remains among its files once type-only
 * edges are removed).
 */
export function analyzeCycles(edges: readonly GraphEdge[]): CycleAnalysis {
    const runtimeCyclic = new Set(
        stronglyConnectedComponents(edges.filter((edge) => !edge.typeOnly)).flat()
    );

    const cycles = stronglyConnectedComponents(edges)
        .map((component) => component.sort(compareBytes))
        .sort((left, right) => right.length - left.length || compareBytes(left[0]!, right[0]!))
        .map((paths, position) => ({
            id: position + 1,
            paths,
            typeOnlyDependent: !paths.some((path) => runtimeCyclic.has(path)),
        }));

    const cycleOf = new Map<string, number>();
    for (const cycle of cycles) {
        for (const path of cycle.paths) cycleOf.set(path, cycle.id);
    }

    return { cycles, cycleOf };
}
