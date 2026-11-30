import type { Pool } from 'pg';
import {
    getPublicRepository,
    getRepositoryFileTree,
} from './github.js';

interface IngestRepositoryInput {
    ownerUserId: string;
    owner: string;
    repo: string;
}

interface IngestRepositoryResult {
    repositoryId: string;
    fullName: string;
    filesSynced: number;
    treeTruncated: boolean;
}

type RepositoryVisibility = 'public' | 'private' | 'internal';

function getVisibility(value: string | undefined): RepositoryVisibility {
    if (
        value === 'public' ||
        value === 'private' ||
        value === 'internal'
    ) {
        return value;
    }

    throw new Error(`Unsupported GitHub repository visibility: ${value}`);
}

export async function ingestRepository(
    pool: Pool,
    input: IngestRepositoryInput
): Promise<IngestRepositoryResult> {
    // Retrieve GitHub data before starting the database transaction.
    const [metadata, tree] = await Promise.all([
        getPublicRepository(input.owner, input.repo),
        getRepositoryFileTree(input.owner, input.repo),
    ]);

    const visibility = getVisibility(metadata.visibility);
    const client = await pool.connect();

    let transactionStarted = false;

    try {
        await client.query('BEGIN');
        transactionStarted = true;

        // Insert or update the repository, but never transfer ownership.
        const repositoryResult = await client.query(
            `
        INSERT INTO repositories (
          owner_user_id,
          github_repository_id,
          full_name,
          description,
          default_branch,
          visibility,
          html_url,
          head_commit_sha,
          indexing_status
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
        ON CONFLICT (github_repository_id)
        DO UPDATE SET
          full_name = EXCLUDED.full_name,
          description = EXCLUDED.description,
          default_branch = EXCLUDED.default_branch,
          visibility = EXCLUDED.visibility,
          html_url = EXCLUDED.html_url,
          head_commit_sha = EXCLUDED.head_commit_sha,
          indexing_status = 'pending',
          updated_at = now()
        WHERE repositories.owner_user_id = EXCLUDED.owner_user_id
        RETURNING id
      `,
            [
                input.ownerUserId,
                metadata.githubRepositoryId,
                metadata.fullName,
                metadata.description,
                metadata.defaultBranch,
                visibility,
                metadata.htmlUrl,
                tree.commitSha,
            ]
        );

        if (repositoryResult.rowCount !== 1) {
            throw new Error(
                'This GitHub repository is already associated with another CodeAtlas user.'
            );
        }

        const repositoryId: string = repositoryResult.rows[0].id;

        // Insert or update each file using its repository and path.
        for (const file of tree.files) {
            await client.query(
                `
          INSERT INTO repository_files (
            repository_id,
            path,
            size_bytes,
            content_sha256,
            blob_sha,
            is_binary,
            is_ignored
          )
          VALUES ($1, $2, $3, NULL, $4, false, false)
          ON CONFLICT (repository_id, path)
          DO UPDATE SET
            size_bytes = EXCLUDED.size_bytes,
            content_sha256 = CASE
              WHEN repository_files.blob_sha
                IS DISTINCT FROM EXCLUDED.blob_sha
              THEN NULL
              ELSE repository_files.content_sha256
            END,
            blob_sha = EXCLUDED.blob_sha
        `,
                [
                    repositoryId,
                    file.path,
                    file.size ?? 0,
                    file.sha,
                ]
            );
        }

        await client.query('COMMIT');
        transactionStarted = false;

        return {
            repositoryId,
            fullName: metadata.fullName,
            filesSynced: tree.files.length,
            treeTruncated: tree.truncated,
        };
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Database rollback failed:', rollbackError);
            }
        }

        throw error;
    } finally {
        client.release();
    }
}
