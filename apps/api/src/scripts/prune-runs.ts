import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

import { Pool } from 'pg';
import { pruneAnalysisRuns } from '../services/retention.js';

/**
 * Manual retention command. Dry run by default:
 *
 *   npm run prune-runs -w @codeatlas/api                     # list prunable runs
 *   npm run prune-runs -w @codeatlas/api -- --apply          # delete them
 *   npm run prune-runs -w @codeatlas/api -- --repository <uuid> --limit 20
 *
 * It uses DATABASE_URL and prints the target database name before doing
 * anything. It never runs automatically.
 */

const args = process.argv.slice(2);
const valueOf = (flag: string) => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
};

const apply = args.includes('--apply');
const repositoryId = valueOf('--repository');
const limit = Number(valueOf('--limit') ?? 10);

if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required.');
    process.exit(1);
}
if (repositoryId && !/^[0-9a-f-]{36}$/i.test(repositoryId)) {
    console.error('--repository must be a repository UUID.');
    process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
try {
    const { rows } = await pool.query('SELECT current_database() AS name');
    console.log(`Database: ${rows[0].name}${apply ? '' : ' (dry run; pass --apply to delete)'}`);
    const result = await pruneAnalysisRuns(pool, { repositoryId, limit, dryRun: !apply });
    for (const candidate of result.candidates) {
        console.log(`  ${apply ? (result.deleted.includes(candidate.runId) ? 'deleted' : 'skipped') : 'prunable'} run ${candidate.runId} (repository ${candidate.repositoryId})`);
    }
    console.log(`${result.candidates.length} prunable; ${result.deleted.length} deleted; ${result.skipped.length} skipped.`);
} finally {
    await pool.end();
}
