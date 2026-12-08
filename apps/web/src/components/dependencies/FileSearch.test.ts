import { describe, expect, it } from 'vitest';
import { matchFiles, type SearchableFile } from './FileSearch';

const file = (path: string, incoming = 0, outgoing = 0): SearchableFile => ({ path, incoming, outgoing });

describe('matchFiles', () => {
  const files = [
    file('src/routes/repositories.ts', 1, 5),
    file('src/services/repository-ingestion.ts', 12, 7),
    file('src/services/ingestion-jobs.ts', 4, 2),
    file('docs/ingestion/notes.ts', 0, 1),
    file('src/web/IngestRepositoryForm.tsx', 1, 1),
  ];

  it('ranks file names that start with the query, then names that contain it, then paths', () => {
    expect(matchFiles(files, 'ingest').map((match) => match.path)).toEqual([
      'src/services/ingestion-jobs.ts',
      'src/web/IngestRepositoryForm.tsx',
      'src/services/repository-ingestion.ts',
      'docs/ingestion/notes.ts',
    ]);
  });

  it('breaks ties by how connected a file is, and matches every word anywhere in the path', () => {
    expect(matchFiles(files, 'repositor').map((match) => match.path)).toEqual([
      'src/services/repository-ingestion.ts',
      'src/routes/repositories.ts',
      'src/web/IngestRepositoryForm.tsx',
    ]);
    expect(matchFiles(files, 'services JOBS').map((match) => match.path)).toEqual(['src/services/ingestion-jobs.ts']);
  });

  it('returns nothing for an empty query and respects the limit', () => {
    expect(matchFiles(files, '   ')).toEqual([]);
    expect(matchFiles(files, 's', 2)).toHaveLength(2);
  });
});
