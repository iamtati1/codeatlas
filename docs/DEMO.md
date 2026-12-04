# Demo Runbook (5–7 minutes)

A walkthrough of CodeAtlas from adding a repository to a cited AI answer. Rehearse it once on the same machine and repository before presenting: ingestion and answers depend on GitHub and on the repository you pick.

> **Status (4 December 2026).** The live OpenAI part of this walkthrough (steps 7–9 with real answers) has **not been run yet**: it needs a valid `OPENAI_API_KEY`. Everything else was checked against the app: the UI labels, the commands, citation navigation, and the scripted fake-provider rehearsal below. OpenAI itself is covered only by automated tests with mocked requests.

## Before the demo

### Requirements

- CodeAtlas running locally (see "Run locally" in `README.md`): Node.js 24+, PostgreSQL 16+, and the demo database up to date (`npm run migrate -w @codeatlas/api -- status` shows `0 pending`).
- A `.env` with the development identity and, ideally, a GitHub token:

  ```bash
  NODE_ENV=development
  DATABASE_URL=postgresql://localhost:5432/codeatlas
  AUTH_MODE=development
  CODEATLAS_DEV_USER_EMAIL=demo@example.com
  GITHUB_TOKEN=<read-only token>            # recommended: 5,000 GitHub requests/hour instead of 60
  CODEATLAS_AI_PROVIDER=openai              # or "disabled"; see "Without an OpenAI key"
  OPENAI_API_KEY=<your key>
  OPENAI_MODEL=                             # optional; default gpt-5.4-mini
  ```

- **Choose the repository in advance.** A good demo repository is public, mostly TypeScript or JavaScript, a few dozen to a few hundred files, and has an authentication module whose code uses the words you will ask about (for example `authenticate`, `session`, `login`). Retrieval is lexical: the question must share words with the code.
- **Suggested candidate (not yet tried in CodeAtlas):** [`gothinkster/node-express-realworld-example-app`](https://github.com/gothinkster/node-express-realworld-example-app). It is TypeScript, has 67 files, and has an authentication module in `src/app/routes/auth/` (`auth.service.ts`, `auth.controller.ts`, `token.utils.ts`). At about one GitHub request per file it needs `GITHUB_TOKEN`. Rehearse to confirm it ingests, and find the question wording that matches its code (for example `How are users authenticated and tokens created?`).
- **Ingest it once during rehearsal** so you know how long it takes. On the day you can either ingest live (small repositories take seconds to a minute with a token) or re-ingest the already-added repository, which reuses unchanged files.

### Start

```bash
npm run dev
```

Check:

- http://localhost:4000/api/health returns `"status":"ok"`.
- The API log says `AI provider: openai (model …)` (or `AI features are disabled`).
- http://localhost:5173 shows the dashboard, with **API connected** in the top bar.

## Walkthrough

| # | Step | Do | Say / expect |
|---|---|---|---|
| 1 | **Introduce** (30 s) | Show the dashboard. | "Joining a new codebase means asking where things are, what depends on what, and how a feature works. CodeAtlas analyzes a GitHub repository statically and answers those questions from the code itself, with citations. It runs locally." |
| 2 | **Connect a repository** (30 s) | **Repositories** → enter `owner/name` (or paste the GitHub URL) → **Ingest**. | The repository appears with a queued job. Only public repositories are supported; nothing is cloned or executed. |
| 3 | **Indexing progress** (45 s) | Watch the job on the Repositories page (it polls every 2 seconds). | Phases: *Fetching repository from GitHub* → *Downloading and analyzing files* (with a processed/total file count) → *Saving results* → *Resolving dependencies*. "Each file is parsed with tree-sitter for symbols and imports. A successful run becomes the snapshot every page reads; a failed run would keep the previous one." When it finishes, open the repository: **Overview** shows the latest successful run. |
| 4 | **File tree** (45 s) | **Code** tab → open a folder → open the authentication file. | The folder listing, then the source with line numbers, the file's symbols and imports. Click a line number: the URL changes, so any line can be shared. |
| 5 | **Symbol search** (30 s) | **Symbols** tab → type part of a name (e.g. `auth`), optionally pick a kind such as `function`. | Matching symbols with their files and lines, and a result count. Click one to jump to its definition in **Code**. |
| 6 | **Dependencies and architecture** (60 s) | **Dependencies** tab: the repository view (graph if under 500 files / 2,000 edges, plus cycles), then a single file's importers and imports; toggle type-only imports. **Architecture** tab. | "These come from resolved imports, not guesses." Architecture shows languages, symbol kinds, dependency totals, cycles and analysis health for the same snapshot. |
| 7 | **Ask about authentication** (30 s) | **Assistant** tab → type `How does authentication work?` → Enter. | "Searching the repository…" then the answer. "CodeAtlas first searches the code itself. Only if it finds enough evidence does it send those excerpts to the model, which is told to answer only from them." |
| 8 | **Streaming and citations** (45 s) | Let the answer stream. | Text appears incrementally with numbered citation markers. The **Sources** list shows each cited `path:start–end`. "Citations are checked on the server: the model can only cite excerpts we gave it; anything else is dropped. Each answer is pinned to this analysis run." |
| 9 | **Open a citation** (30 s) | Click a numbered marker in the answer to jump to its entry under **Sources**, then click that entry's file link (`path:start–end`). | **Code** opens the cited file, scrolled to and highlighting the first cited line: the exact code behind the claim. Each source in the list also shows the cited text itself. |
| 10 | **Insufficient evidence** (30 s) | Back in **Assistant**, ask `How is the weather today?` | A short "I couldn't find enough evidence in this snapshot to answer…" reply with the reason, and no citations. "When the code doesn't support an answer, the model is never called, so it can't make one up." |

Close (15 s): "Static analysis for structure, deterministic retrieval for evidence, and the model only for wording, with every claim traceable to a line of code."

## Expected results checklist

- [ ] Ingestion finishes with status succeeded and the Overview shows the run.
- [ ] Code, Symbols, Dependencies and Architecture load for the repository.
- [ ] The authentication answer streams, completes, and shows at least one citation to a real file.
- [ ] Clicking a source's file link opens the Code view at the first cited line, highlighted.
- [ ] The weather question returns insufficient evidence with no citations.

If the authentication question returns insufficient evidence, the repository's code does not use those words: rephrase with a term from the code (for example `How are sessions created?` or the name of the login function you saw in step 5). In a very large repository, an unrelated question can occasionally match something; rehearse step 10 too.

## Without an OpenAI key

Everything except generated answers works with `CODEATLAS_AI_PROVIDER=disabled` (the default):

- Steps 1–6 are unchanged; this is the walkthrough to give when no key is available, and it needs nothing beyond the setup above.
- In step 7, the Assistant tab shows **"AI answers are off."** and the question box is disabled. Explain that this is the local-first default: no repository source leaves the machine until a provider is configured, and enabling OpenAI takes two environment variables (`README.md`).
- Saved conversations from earlier runs, if any, stay readable with their citations.

**Rehearsal with scripted answers (no key, no network).** `apps/api/src/test-support/fake-ai-server.ts` runs the API with a deterministic **fake** provider and a seeded fixture repository (`codeatlas/qa-fixture`, which has an `src/auth/` module). It is a developer tool, not the product: answers are templated, so say so if you show it. It only runs against a database whose name starts with `codeatlas_m4_qa`; use a new, dedicated one rather than an existing QA database:

```bash
createdb codeatlas_m4_qa_demo
DATABASE_URL=postgresql://localhost/codeatlas_m4_qa_demo npm run migrate -w @codeatlas/api -- up
cd apps/api && DATABASE_URL=postgresql://localhost/codeatlas_m4_qa_demo API_PORT=4320 node --import tsx src/test-support/fake-ai-server.ts
# in another terminal, from the repository root:
VITE_API_URL=http://localhost:4320 npm run dev -w @codeatlas/web
```

In that setup, `How does authentication work?` cites `src/auth/session.ts` (lines 10–27) and the weather question returns insufficient evidence.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Repository pages fail with 401 errors | The development identity is off: check `NODE_ENV=development`, `AUTH_MODE=development` and `CODEATLAS_DEV_USER_EMAIL`, then restart the API. |
| Ingestion fails with a GitHub rate-limit message | No `GITHUB_TOKEN` (60 requests/hour). Set one and click **Re-ingest**. |
| API exits at startup with "Invalid configuration" | The message names the variable, e.g. `CODEATLAS_AI_PROVIDER=openai needs OPENAI_API_KEY`. |
| Answer fails with "The AI provider is unavailable." | Wrong key, no access to the model, or OpenAI unreachable. The API log shows the HTTP status and OpenAI's error code (e.g. `status 404 (model_not_found)`); set `OPENAI_MODEL` or fix the key. |
| Assistant errors mentioning `search_vector`, or ingestion errors about missing tables | The database is behind: run `npm run migrate -w @codeatlas/api -- status`, then `up` (or adopt first; see `docs/MIGRATIONS.md`). |
| The top bar shows **API offline** | The API is not running on the URL in `VITE_API_URL` (default `http://localhost:4000`), or `WEB_ORIGIN` does not match the web app's origin. |
