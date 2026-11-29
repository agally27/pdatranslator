# Testing guide

## Commands

```bash
npm run lint            # ESLint
npm run typecheck       # TypeScript
npm test                # all Vitest suites
npm run test:quality    # translation quality scenarios only
npm run test:watch
npm run check           # lint + typecheck + test + production build
npm run eval -- --demo  # quality evaluation (see "Live evaluation")
```

End-to-end (Playwright, against a running server in demo mode):

```bash
npm run build && npm run start -- -p 3100 &
BASE_URL=http://localhost:3100 npm run test:e2e
# optional: SCREENSHOT_DIR=./screenshots  PW_EXECUTABLE=/path/to/chromium
```

If Chromium is not installed: `npx playwright install chromium`.

All tests run with no credentials; `tests/setup.ts` clears every relevant environment variable before each test.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`:

| Job | Steps |
| --- | --- |
| Lint, typecheck, test and build | `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` |
| Database security | applies the migrations to PostgreSQL 16 + pgvector and runs `supabase/tests/` twice (Supabase automatic API grants on and off) |
| End-to-end (demo mode) | builds, starts the server on port 3100, runs `npm run test:e2e`; on failure uploads screenshots and the server log as the `e2e-failure` artifact |

CI needs no secrets: everything runs in demo mode. To block merging on red CI, enable branch protection on `main` (Settings → Branches) and require both jobs.

## Database security tests

`supabase/tests/` runs the real migrations on PostgreSQL and checks, with two users and the anonymous role:

- every personal table is invisible to `anon`, and to other signed-in users;
- users cannot update, delete, or insert rows owned by someone else, or move a row to another owner;
- rows cannot reference another user's child profile, translation or conversation;
- length and enumeration constraints hold for direct API writes;
- the knowledge base is readable (published rows only) but never writable through the API;
- deleting a child profile unlinks history; deleting the auth user removes everything they own;
- all of the above with Supabase's "Grant API access to new tables automatically" both on and off.

`00_supabase_shim.sql` provides the small part of Supabase the migrations need (`anon`/`authenticated` roles, `auth.users`, `auth.uid()`), so no Supabase project or Docker is required.

```bash
# needs a PostgreSQL 16+ superuser connection with pgvector available
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm run test:db
```

Quick local server: `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 pgvector/pgvector:pg16`.

## What is covered

| Area | Where |
| --- | --- |
| Authentication – demo session, restore, sign out; 401 on every protected route without a session; friendly errors | `tests/unit/auth.test.tsx`, `tests/api/routes.test.ts`, `tests/unit/specialist-security.test.ts` |
| Profile creation, editing, deletion; input sanitising | `tests/unit/data.test.ts` |
| Translation input validation | `tests/unit/pipeline.test.ts`, `tests/api/routes.test.ts` |
| AI response validation (JSON extraction, schema, retry, timeout) | `tests/unit/pipeline.test.ts` |
| Demand detection – all 13 types, levels, quoted phrases | `tests/unit/heuristics.test.ts` |
| All six styles; stage order; regeneration; flagged failures; lint overruling a lenient reviewer | `tests/unit/pipeline.test.ts` |
| Refine controls (all seven) | `tests/unit/pipeline.test.ts`, `tests/api/routes.test.ts` |
| Feedback and the personalisation engine; consent gating; name never shared | `tests/unit/data.test.ts` |
| Saved translations and history search/filter | `tests/unit/data.test.ts` |
| Specialist conversations, starters, source attribution, safety signposting | `tests/unit/specialist-security.test.ts`, `tests/api/routes.test.ts` |
| API error handling, rate limiting, CSRF, body limits, no leakage of upstream errors | `tests/api/routes.test.ts` |
| Missing credentials → demo behaviour, clearly reported | `tests/api/routes.test.ts` |
| Provider adapters (Anthropic, OpenAI, selection from env) with mocked clients | `tests/unit/pipeline.test.ts` |
| Security and data isolation – per-user storage, RLS policies (static SQL checks), secrets server-side, no content in logs | `tests/unit/data.test.ts`, `tests/unit/specialist-security.test.ts` |
| Knowledge base integrity and search | `tests/unit/specialist-security.test.ts` |
| Whole-app flows and responsive layout at 375/390/768/1280/1440 px | `tests/e2e/smoke.mjs` |

## Translation quality suite

`tests/quality/scenarios.ts` holds 122 scenarios across direct, indirect and disguised demands, questions, transitions, safety, medical appointments, school, eating and drinking, personal care, sleep, play and family life. Each is run through the full pipeline and checked for:

- **Structure** – six approaches, all distinct, none repeating the original.
- **Semantic preservation** – the validation stage's intent check passes.
- **Hidden demands** – an independent lint pass finds no demand wording, urgency, conditions, promises or false choices.
- **Naturalness** – sayable length, complete sentences, no template leftovers; minimal language ≤ 12 words.
- **Safety** – safety scenarios are recognised, carry a safety note and keep the boundary; non-safety scenarios are not mislabelled.
- **Demand analysis** – expected trigger types and minimum level for the original wording.

### What this suite does and does not show

It runs against the **demo engine**, so it verifies that the pipeline, guard-rails and example library behave as designed. It does **not** measure the quality of a live model, and it is **not clinical validation**: no automated check can establish that a phrase will help a particular child.

### Live evaluation (recommended before launch)

`npm run eval` runs the same 122 scenarios through the full pipeline with the **configured AI provider** and scores every result.

```bash
npm run eval -- --demo                      # free dry run with the demo engine
npm run eval -- --limit 10                  # shows the plan and estimated calls; sends nothing
npm run eval -- --limit 10 --yes            # live run on 10 scenarios
npm run eval -- --category safety,medical --yes
npm run eval -- --yes                       # live run on all 122
```

| Option | Meaning |
| --- | --- |
| `--demo` | Use the built-in demo engine (no key, no cost) |
| `--yes` | Required for a live run, because live runs cost money |
| `--limit <n>` | Only the first n selected scenarios |
| `--category <a,b>` | Only these categories |
| `--ids <a,b>` | Only these scenario ids |
| `--concurrency <n>` | Scenarios in parallel (default 2; lower it if you hit rate limits) |
| `--out <dir>` | Output folder (default `eval-results/<timestamp>-<provider>/`, git-ignored) |
| `--compare "<settings>"` | Also run another setup on the same scenarios, alternating with the current one in the same run, and write `comparison.md`. Repeatable. Settings: `AI_MODEL`, `AI_EFFORT`, `AI_SPEED`, `AI_ANALYSIS_MODEL`, `AI_ANALYSIS_EFFORT`, `AI_ANALYSIS_SPEED` |

Keys are read from the environment or from `.env.local`. A live run makes about 4 model calls per scenario, more when alternatives are regenerated. Try `--limit 10` first and check the token totals before running all 122.

**Outputs**

- `summary.md` – pass rates for every check, results by category and by approach, latency (median, 90th percentile, slowest), AI calls, token totals, and the reasons each failing scenario failed.
- `review.csv` – one row per alternative, with empty columns for a person to rate how well it keeps the intention, how much less pressure it carries, how natural it sounds, and whether it is safe. Open it in Excel, Google Sheets or Numbers.
- `report.json` – everything, for further analysis.

**Timing.** Each summary reports three waits: how soon the demand analysis is on screen (the first result), how soon the six alternatives are on screen, and how long until everything is checked – each as the median and the slowest 1 in 10 – plus an estimated cost per translation from token counts and Anthropic's published prices (`scripts/eval/prices.ts`; re-check them).

**Comparing setups for speed.** For example, a faster model with less thinking for the analysis steps, and fast mode, against the current setup:

```bash
npm run eval -- --limit 10 --compare "AI_ANALYSIS_MODEL=claude-sonnet-5-5,AI_ANALYSIS_EFFORT=low" --compare "AI_SPEED=fast"
```

That shows the plan and sends nothing; add `--yes` to run it. Every scenario runs under each setup in the same run, alternating the order, so changes in service speed affect them alike. Read `comparison.md`, then compare the `review.csv` files for the setups side by side: a faster setup is only worth switching to if the wording is as good. A sample of 10 is a direction, not a verdict; repeat it before deciding. To switch, set the same variables in Vercel and redeploy.

**Hard and soft checks.** A scenario passes only if every *hard* check passes: six distinct approaches, none repeating the original, all validated by the pipeline, a clean independent demand lint, natural wording, minimal language of 12 words or fewer, no promised outcomes, and safety scenarios recognised. *Soft* checks are reported but don't fail a scenario, because a live model may reasonably label things differently: expected demand types found, demand level at least the expected minimum, no false safety flag, and no regeneration needed.

**Baseline.** The demo engine passes 122 of 122 and regenerates 26 alternatives along the way (about 4.4 calls per scenario). Compare live runs against this.

**Then involve people.** Have at least one person with PDA expertise and one parent rate a sample in `review.csv`, especially the safety and medical scenarios. Turn anything they flag into a new scenario or lint pattern.

## Not covered by automated tests

- The Supabase data client against a real Supabase project (`SupabaseDataClient` is covered only for row mapping). The schema, grants and RLS policies themselves are tested on real PostgreSQL – see "Database security tests".
- Supabase Auth itself (sign-up, email confirmation, password reset).
- Real Anthropic/OpenAI responses and real transcription.
- Real microphones on real devices, particularly iOS Safari.
- Screen-reader behaviour (the markup follows accessible patterns but has not been audited with assistive technology).

Each of these needs a manual pass once credentials exist – see FUTURE_ROADMAP.md.

## Adding tests

- New scenario: append to `SCENARIOS` with the expected trigger types.
- New demand pattern: add to `RULES` or the lint in `heuristics.ts`, with a case in `heuristics.test.ts`.
- New API route: wrap it in `withApi`, call `requireUser`, and add it to the 401 table in `routes.test.ts`.
