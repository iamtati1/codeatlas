import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

// Repository-root .env, wherever the command is run from.
dotenv.config({ path: fileURLToPath(new URL('../../../../.env', import.meta.url)) });

import { Pool } from 'pg';
import {
    adoptMigrations,
    getMigrationStatus,
    MigrationError,
    runMigrations,
    type MigrationStatus,
} from '../database/migrations.js';

/**
 * Database migrations. Never runs automatically; see docs/MIGRATIONS.md.
 *
 *   npm run migrate -w @codeatlas/api -- status                        # applied and pending
 *   npm run migrate -w @codeatlas/api -- plan                          # what "up" would run; no changes
 *   npm run migrate -w @codeatlas/api -- up                            # apply pending migrations
 *   npm run migrate -w @codeatlas/api -- adopt --through 006           # verify an existing schema; no changes
 *   npm run migrate -w @codeatlas/api -- adopt --through 006 --confirm # record 001–006 as already applied
 *
 * It uses DATABASE_URL and prints the target database and schema first. The
 * connection string itself is never printed.
 */

const USAGE = 'Usage: migrate <status | plan | up [--dry-run] | adopt --through NNN [--confirm]>';

const args = process.argv.slice(2);
const command = args[0];
const valueOf = (flag: string) => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
};

if (!command || !['status', 'plan', 'up', 'adopt'].includes(command)) {
    console.error(USAGE);
    process.exit(2);
}
if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required.');
    process.exit(1);
}

function printStatus(status: MigrationStatus): void {
    console.log(`Database: ${status.database} (schema ${status.schema})`);
    if (!status.trackingTableExists) console.log('No schema_migrations table yet: nothing has been recorded by the migration runner.');
    for (const record of status.applied) {
        console.log(`  ${record.method.padEnd(8)} ${record.filename}  ${record.appliedAt.toISOString()}`);
    }
    for (const file of status.pending) console.log(`  pending  ${file.filename}`);
    console.log(`${status.applied.length} recorded, ${status.pending.length} pending.`);
    if (status.needsAdoption) {
        console.log(
            'This database already has CodeAtlas tables but no migration records. Do not run "up": verify and adopt the existing schema first (docs/MIGRATIONS.md).'
        );
    }
    for (const problem of status.problems) console.log(`Problem: ${problem}`);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let exitCode = 0;
try {
    if (command === 'status' || command === 'plan' || (command === 'up' && args.includes('--dry-run'))) {
        const status = await getMigrationStatus(pool);
        printStatus(status);
        if (command !== 'status') {
            const blocked = status.problems.length > 0 || status.needsAdoption;
            console.log(
                blocked
                    ? '"up" would refuse to run until the problems above are resolved. Nothing was changed.'
                    : status.pending.length === 0
                      ? '"up" has nothing to apply. Nothing was changed.'
                      : `"up" would apply, in order: ${status.pending.map((file) => file.filename).join(', ')}. Nothing was changed (dry run).`
            );
            if (blocked) exitCode = 1;
        } else if (status.problems.length > 0) {
            exitCode = 1;
        }
    } else if (command === 'up') {
        const before = await getMigrationStatus(pool);
        console.log(`Database: ${before.database} (schema ${before.schema})`);
        const result = await runMigrations(pool);
        console.log(result.applied.length === 0 ? 'Nothing to apply.' : `Applied ${result.applied.length} migration(s).`);
    } else {
        const through = valueOf('--through');
        if (!through) {
            console.error(USAGE);
            process.exit(2);
        }
        const confirm = args.includes('--confirm');
        const result = await adoptMigrations(pool, { through, confirm });
        console.log(`Database: ${result.database} (schema ${result.schema})`);
        console.log(`Schema verified for migrations 001–${through}.`);
        if (result.alreadyRecorded.length > 0) console.log(`Already recorded: ${result.alreadyRecorded.join(', ')}.`);
        if (result.adopted.length === 0) {
            console.log('Nothing to adopt.');
        } else if (confirm) {
            console.log(`Recorded as adopted (not executed): ${result.adopted.join(', ')}.`);
        } else {
            console.log(`Would record as adopted (not executed): ${result.adopted.join(', ')}. Nothing was changed; add --confirm to record them.`);
        }
    }
} catch (error) {
    console.error(error instanceof MigrationError ? error.message : `Migration command failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    exitCode = 1;
} finally {
    await pool.end();
}
process.exit(exitCode);
