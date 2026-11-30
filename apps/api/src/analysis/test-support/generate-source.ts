
/**
 * Deterministic generator for a representative TypeScript module of a given
 * size: imports, interfaces, type aliases, classes with methods, and
 * functions with realistic bodies. Used by performance and limit tests.
 */
export function generateTypeScriptModule(targetBytes: number): string {
    const parts: string[] = [
        "import { readFile } from 'node:fs/promises';",
        "import type { Pool } from 'pg';",
        '',
    ];
    let size = parts.join('\n').length;

    for (let index = 0; size < targetBytes; index++) {
        const block = `
/** Repository record ${index}. */
export interface Record${index} {
    id: string;
    name: string;
    createdAt: Date;
    tags: readonly string[];
}

export type Record${index}Patch = Partial<Omit<Record${index}, 'id'>>;

export class Record${index}Service {
    private readonly cache = new Map<string, Record${index}>();

    constructor(private readonly pool: Pool) {}

    async find(id: string): Promise<Record${index} | null> {
        if (this.cache.has(id)) {
            return this.cache.get(id) ?? null;
        }

        const result = await this.pool.query('SELECT * FROM records WHERE id = $1', [id]);
        const row = result.rows[0] as Record${index} | undefined;

        if (row) {
            this.cache.set(id, row);
        }

        return row ?? null;
    }

    update(id: string, patch: Record${index}Patch): void {
        const existing = this.cache.get(id);

        if (existing) {
            this.cache.set(id, { ...existing, ...patch });
        }
    }
}

export function normalizeRecord${index}(input: string): string {
    return input
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter((value) => value.length > 0)
        .join(',');
}

export const loadRecord${index} = async (path: string): Promise<string> => {
    const content = await readFile(path, 'utf8');
    return normalizeRecord${index}(content);
};
`;
        parts.push(block);
        size += block.length + 1;
    }

    return parts.join('\n');
}
