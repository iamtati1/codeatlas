# Demo Runbook (5–7 minutes)

A walkthrough of CodeAtlas from adding a repository to a cited AI answer, using CodeAtlas's own public repository, [`iamtati1/codeatlas`](https://github.com/iamtati1/codeatlas). Rehearse it once on the same machine before presenting: ingestion depends on GitHub, and answers depend on the repository and the model.

> **Status (8 December 2026).**
> - **Steps 1–6 were run against the real app** with `iamtati1/codeatlas` ingested live from GitHub at commit `9aef8f5`. The file paths, counts and search results below are the ones that run produced.
> - **Steps 7–10 were run with live OpenAI** (`CODEATLAS_AI_PROVIDER=openai`, default model `gpt-5.4-mini`). In the web UI, the step 7 question streamed in place with 6 citations, and clicking citation 2, then its source link, opened `apps/api/src/services/ai/citations.ts` highlighted at line 125. Three more questions asked through the API all completed with every citation valid (see "Verification status" in `README.md`). The step 10 question was refused without calling OpenAI.

## Hosted demo

The hosted demo on Render (see `docs/DEPLOYMENT.md`) is **public and read-only**: anyone with the URL opens the workspace directly, with no password. `iamtati1/codeatlas` is already ingested. Visitors can follow steps 1 and 3–6: the dashboard, indexing results, code, symbols, dependency graph and architecture. Before presenting:

- **Open the URL a minute early.** The free service sleeps after 15 idle minutes, and the first request wakes it.
- **Step 2 (ingesting):** visitors see "This is a read-only public demo" instead of the form. To show ingestion live, sign in at `/owner` with the owner password first. That unlocks **Re-ingest** for the allowlisted repository, a few times a day.
- **Steps 7–10 (AI answers):** off for visitors. The Assistant tab explains what the assistant does and that it's turned off in this public demo. Visitors can't see any saved conversations: they are private to the owner. To demonstrate the assistant, sign in at `/owner` on your own machine first; you can then ask questions (20 an hour, 150 a day) and see your saved conversations. There is no setting that opens AI to visitors.
- **Shared data.** Every visitor reads the same repository data.

**Password-protected alternative:** with `AUTH_MODE=demo`, visitors enter a shared demo password first and can then ingest and ask within the same limits.

## Before the demo

### Requirements

- CodeAtlas running locally (see "Run locally" in `README.md`): Node.js 24+, PostgreSQL 16+, and the demo database up to date (`npm run migrate -w @codeatlas/api -- status` shows `0 pending`).
- A `.env` with the development identity and a GitHub token:

  ```bash
  NODE_ENV=development
  DATABASE_URL=postgresql://localhost:5432/codeatlas
  AUTH_MODE=development
  CODEATLAS_DEV_USER_EMAIL=demo@example.com
  GITHUB_TOKEN=<read-only token>            # needed: see below
  CODEATLAS_AI_PROVIDER=openai              # or "disabled"; see "Without an OpenAI key"
  OPENAI_API_KEY=<your key>
  OPENAI_MODEL=                             # optional; default gpt-5.4-mini
  ```

- **`GITHUB_TOKEN` is required for this repository.** Ingestion makes about one GitHub request per file, and `iamtati1/codeatlas` has 237 files; without a token GitHub allows 60 requests per hour. A fine-grained token with no extra permissions (public repositories, read-only) is enough.
- **Ingest it once during rehearsal.** With a token, the first ingestion took 58 seconds. Re-ingesting the same commit took about 1 second, because unchanged files are reused rather than downloaded again. On the day, you can ingest live or click **Re-ingest** on the already-added repository.

### Start

```bash
npm run dev
```

Check:

- http://localhost:4000/api/health returns `"status":"ok"`.
- The API log says `GitHub requests are authenticated with GITHUB_TOKEN.` and `AI provider: openai (model …)` (or `AI features are disabled`).
- http://localhost:5173 shows the dashboard, with **API connected** in the top bar.

## Walkthrough

| # | Step | Do | Say / expect |
|---|---|---|---|
| 1 | **Introduce** (30 s) | Show the dashboard. | "Joining a new codebase means asking where things are, what depends on what, and how a feature works. CodeAtlas analyzes a GitHub repository statically and answers those questions from the code itself, with citations. It runs locally." |
| 2 | **Connect a repository** (30 s) | **Repositories** → enter `iamtati1/codeatlas` (or paste `https://github.com/iamtati1/codeatlas`) → **Ingest**. | A job appears: "Downloading and analyzing files: 0 of 237 files examined". Only public repositories are supported; nothing is cloned or executed. |
| 3 | **Indexing progress** (60 s) | Watch the job (the page polls every 2 seconds). | Phases: *Fetching repository from GitHub* → *Downloading and analyzing files* (examined/downloaded counts) → *Saving results* → *Resolving dependencies*. "Each file is parsed with tree-sitter for symbols and imports. A successful run becomes the snapshot every page reads; a failed run would keep the previous one." Open the repository: **Overview** shows commit `9aef8f5` (or the current head). |
| 4 | **File tree** (45 s) | **Code** tab → `apps` → `api` → `src` → `services` → `ingestion-runner.ts`. | The source with line numbers, plus the file's metadata (4 internal imports, 1 external, imported by 5 files), its **Symbols (6)** and **Imports (5)** tabs. Click line 17 (`export type IngestFunction`): the URL gains `&line=17`, so any line can be shared. |
| 5 | **Symbol search** (30 s) | **Symbols** tab → type `ingest`; optionally pick the kind `interface`. | "49 symbols matching 'ingest'", each with kind, file, line and signature, including `IngestionInProgressError.constructor`, which matches on its qualified name. Click one to jump to its definition in **Code**. |
| 6 | **Dependency graph and architecture** (75 s) | Click **Dependency graph** in the sidebar (or the repository's **Dependency graph** tab, or **View dependency graph** from step 4). The page opens with a file search and "Explore the graph one file at a time": 183 connected files is more than the 150 drawn at once, all 466 dependencies are loaded, and 8 suggested files. Type `ingestion-runner` and press Enter: the graph shows 5 importers on the left and 4 imports on the right, with `shutdown.ts` as a dashed type-only import. Click `server.ts` in the drawing to follow the graph, then toggle **Hide type-only imports**. Finish on **Architecture**. | "This is one of CodeAtlas's core views: the graph comes from resolved imports, not guesses. Large repositories are explored one file at a time, but the data is complete." Below the graph, the repository summary and cycles stay available. Architecture shows the files analyzed and skipped, languages, symbols by kind, the most-imported files (`apps/web/src/api/types.ts`, 26 importers) and cycles, all for the same snapshot. |
| 7 | **Ask a question** (30 s) | **Assistant** tab → **New conversation** → type `How are citations validated?` → Enter. | "Searching the repository…" then the answer. Retrieval selects `validateCitations` in `apps/api/src/services/ai/citations.ts` and the assistant UI that renders citations. "CodeAtlas first searches the code itself. Only if it finds enough evidence does it send those excerpts to the model, which is told to answer only from them." |
| 8 | **Streaming and citations** (45 s) | Let the answer stream (about 3 seconds). | Text appears incrementally with numbered citation markers. The **Sources** list shows each cited `path:start–end` (for example `apps/api/src/services/ai/citations.ts:125–164`). "Citations are checked on the server: the model can only cite excerpts we gave it; anything else is dropped. Each answer is pinned to this analysis run." |
| 9 | **Open a citation** (30 s) | Click citation marker **2** to jump to its entry under **Sources**, then click its file link `apps/api/src/services/ai/citations.ts:125–164`. | **Code** opens `citations.ts` scrolled to and highlighting line 125, `export function validateCitations(`: the exact code behind the claim. Each source also shows the cited text itself. |
| 10 | **Insufficient evidence** (30 s) | Ask `What is the capital of France?` | A short "I couldn't find enough evidence in this snapshot to answer…" reply ("No source code in this snapshot matched: capital, france."), and no citations. "When the code doesn't support an answer, the model is never called, so it can't make one up." |

Close (15 s): "Static analysis for structure, deterministic retrieval for evidence, and the model only for wording, with every claim traceable to a line of code."

Other questions answered live on this repository, every citation valid: `How does CodeAtlas ingest a GitHub repository and analyze its source code?`, `How does CodeAtlas extract symbols and resolve module dependencies?` and `How does the AI assistant retrieve code context and generate source citations?`. `How does the migration runner lock the database?` and `How are ingestion jobs claimed and recovered after a restart?` also retrieve the right code (`runMigrations`, `recoverInterruptedJobs`). Answers stay within their evidence: when an implementation file isn't among the excerpts, the model says so rather than guessing. The suggested questions on an empty Assistant tab (about authentication and registration) are generic examples and don't fit this repository; skip them.

## Expected results checklist

- [ ] Ingestion finishes with status succeeded and the Overview shows the run.
- [ ] Code, Symbols, Dependency graph and Architecture load for the repository, with the counts above (for commit `9aef8f5`).
- [ ] The sidebar's **Dependency graph** opens the repository picker from the dashboard, and the open repository's graph from inside a repository.
- [ ] Searching `ingestion-runner` and pressing Enter draws that file's graph.
- [ ] The question in step 7 streams, completes, and shows at least one citation to a real file.
- [ ] Clicking a source's file link opens the Code view at the first cited line, highlighted.
- [ ] The step 10 question returns insufficient evidence with no citations.

**Choose the off-topic question carefully.** The sufficiency check is lexical: it asks whether the question's words match the code, not whether the question is on topic. Questions whose words barely appear in the matching code are refused (on this repository, `Who won the football match yesterday?` and `How do I bake sourdough bread?`), but on this repository `How is the weather today?` still passes the check, because CodeAtlas's own tests contain that sentence. `What is the capital of France?` matches nothing and is refused. Check step 10 during rehearsal with the evidence endpoint (no AI, no cost):

```bash
curl -G "http://localhost:4000/api/v1/repositories/<repository-id>/evidence" --data-urlencode "q=What is the capital of France?"
```

If the question in step 7 returns insufficient evidence after the code changes, rephrase it with a term from the code, such as a function name you found in step 5.

## Without an OpenAI key

Everything except generated answers works with `CODEATLAS_AI_PROVIDER=disabled` (the default):

- Steps 1–6 are unchanged. This is the walkthrough to give when no key is available, and it needs nothing beyond the setup above.
- In step 7, the Assistant tab shows **"AI answers are off."** and the question box is disabled. Explain that this is the local-first default: no repository source leaves the machine until a provider is configured, and enabling OpenAI takes two environment variables (`README.md`).
- Saved conversations from earlier runs, if any, stay readable with their citations.

**Rehearsal with scripted answers (no key, no network).** `apps/api/src/test-support/fake-ai-server.ts` runs the API with a deterministic **fake** provider and a seeded fixture repository (`codeatlas/qa-fixture`, which has an `src/auth/` module). It is a developer tool, not the product: **its answers are templated, not generated by a model, so never present it as a real AI demo.** It only runs against a database whose name starts with `codeatlas_m4_qa`; use a new, dedicated one rather than an existing QA database:

```bash
createdb codeatlas_m4_qa_demo
DATABASE_URL=postgresql://localhost/codeatlas_m4_qa_demo npm run migrate -w @codeatlas/api -- up
cd apps/api && DATABASE_URL=postgresql://localhost/codeatlas_m4_qa_demo API_PORT=4320 node --import tsx src/test-support/fake-ai-server.ts
# in another terminal, from the repository root:
VITE_API_URL=http://localhost:4320 npm run dev -w @codeatlas/web
```

In that setup, `How does authentication work?` cites `src/auth/session.ts` (lines 10–27) and `How is the weather today?` returns insufficient evidence.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Repository pages fail with 401 errors | The development identity is off: check `NODE_ENV=development`, `AUTH_MODE=development` and `CODEATLAS_DEV_USER_EMAIL`, then restart the API. |
| Ingestion fails with a GitHub rate-limit message | No `GITHUB_TOKEN` (60 requests/hour). Set one, restart the API and click **Re-ingest**. |
| Ingestion fails with "GitHub repository not found (404)" | The name is wrong or the repository is private; only public repositories are supported. |
| API exits at startup with "Invalid configuration" | The message names the variable, e.g. `CODEATLAS_AI_PROVIDER=openai needs OPENAI_API_KEY`. |
| Answer fails with "The AI provider is rate limiting requests." | The API log shows the cause. `status 429 (credit_balance_exhausted)` or `insufficient_quota` means the OpenAI account has no credit: add a payment method and prepaid credit in the OpenAI dashboard; waiting does not help. Other 429s are real rate limits: wait and retry. |
| Answer fails with "The AI provider is unavailable." | Wrong key, no access to the model, or OpenAI unreachable. The API log shows the HTTP status and OpenAI's error code (e.g. `status 404 (model_not_found)`); set `OPENAI_MODEL` or fix the key. |
| Assistant errors mentioning `search_vector`, or ingestion errors about missing tables | The database is behind: run `npm run migrate -w @codeatlas/api -- status`, then `up` (or adopt first; see `docs/MIGRATIONS.md`). |
| The top bar shows **API offline** | The API is not running on the URL in `VITE_API_URL` (default `http://localhost:4000`), or `WEB_ORIGIN` does not match the web app's origin. |
