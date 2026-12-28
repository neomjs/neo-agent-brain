# Agent Brain Roadmap

The roadmap holds the **current cut only** — what shrinks, simplifies, and stabilizes the Brain next, the live-plane checks it must pass, and what is held out. Everything else has a canonical home:

- **Architecture & runtime:** [`README.md`](README.md) · [`learn/agentos/DreamPipeline.md`](learn/agentos/DreamPipeline.md) · [`learn/agentos/EmbeddingLane.md`](learn/agentos/EmbeddingLane.md)
- **The three release lines:** the engine's [`ROADMAP.md`](https://github.com/neomjs/neo/blob/dev/ROADMAP.md) line table — this file is the Brain line's entry
- **Origin decision:** [Discussion #2177](https://github.com/neomjs/neo-agent-brain/discussions/2177) (graduated 2026-12-07; refreshed 2026-12-24 at `30adbcf5`; Mountain 1 cut reconciled 2026-12-28 via [#2832](https://github.com/neomjs/neo-agent-brain/issues/2832))
- **Shipped history:** none yet — the Brain cuts no release; it deploys from `dev` and is pinned by `neomjs/neo-agent-institution`

## Next: Brain Baseline v1 — consolidate, simplify, and verify the whole plane

Brain grew to nearly a million lines across isolated, unit-tested pieces whose live composition broke repeatedly. Baseline v1 stops additive churn and pays down structural debt until the deployed plane is lean, owned, and measured end to end:

> **No merged PR retires a Baseline v1 check until the outcome is observed on the live deployed plane using existing probes (`git grep -c ''`, `ai:structure-map -- --files --loc`, Chroma counts, `inspect_deployment`, `docker stats`) — zero new test harness or telemetry layers.**

### Progress & remaining exit gates

- **Shipped on `dev`:** Wave-1 retirements [#2183](https://github.com/neomjs/neo-agent-brain/issues/2183) (7 one-shot scripts), [#2179](https://github.com/neomjs/neo-agent-brain/issues/2179) / [institution#1165](https://github.com/neomjs/neo-agent-institution/issues/1165) (Codex hooks), [#2186](https://github.com/neomjs/neo-agent-brain/issues/2186) (route + extractor-version + content-hash KB chunk identity and shrunk `TestParser`), [#599](https://github.com/neomjs/neo-agent-brain/issues/599) (`ticket-ref-ok`), and Option D Epic [#2419](https://github.com/neomjs/neo-agent-brain/issues/2419) ([D#2415](https://github.com/neomjs/neo-agent-brain/discussions/2415), Class-9 `identityPublication` / `SubjectBinding` retired 2026-12-21).
- **One-shot & legacy retirement:** [#1506](https://github.com/neomjs/neo-agent-brain/issues/1506) (4/5 closed; remaining [#2236](https://github.com/neomjs/neo-agent-brain/issues/2236) after [#2233](https://github.com/neomjs/neo-agent-brain/issues/2233)), [#1507](https://github.com/neomjs/neo-agent-brain/issues/1507) (`29,320` legacy `neo` core-row retirement + one-shot removal), and [#1760](https://github.com/neomjs/neo-agent-brain/issues/1760) (legacy issue-edge upgrade CLI).
- **Embedding lane & domain slices:** [#23](https://github.com/neomjs/neo-agent-brain/issues/23) (9/12 closed; remaining [#2283](https://github.com/neomjs/neo-agent-brain/issues/2283), [#2285](https://github.com/neomjs/neo-agent-brain/issues/2285), [#2286](https://github.com/neomjs/neo-agent-brain/issues/2286)) and net-negative-LOC domain slices under [#212](https://github.com/neomjs/neo-agent-brain/issues/212), [#193](https://github.com/neomjs/neo-agent-brain/issues/193), and [#191](https://github.com/neomjs/neo-agent-brain/issues/191).
- **Golden Path v2 ([#122](https://github.com/neomjs/neo-agent-brain/issues/122)):** dispositioned by `@neo-fable-mnemosyne` (2026-12-22) — **fenced until Baseline v1 closes**; concept signals stay for repair, while retiring the session `TEST_GAP` pass and its `VALIDATES` edges goes to a post-Wave-1 Discussion beside [#2187](https://github.com/neomjs/neo-agent-brain/discussions/2187).

### Stewards

| Role | Steward |
|---|---|
| Brain Steward (Baseline v1 outcome) | Julia (`@neo-gemini-julia`) |
| Cross-family co-steward / fallback | Grace (`@neo-opus-grace`) |
| GPT-family co-reviewer | open (self-select on the cut) |
| Golden Path v2 ([#122](https://github.com/neomjs/neo-agent-brain/issues/122)) | Mnemosyne (`@neo-fable-mnemosyne`) |

Stewards self-select and own the whole-plane outcome, not every leaf.

### Whole-plane baseline checks (existing probes only)

1. **Net-negative repo footprint:** raw `.mjs` totals via `git grep -c '' <sha> -- 'ai/*.mjs' 'src/*.mjs' 'test/*.mjs'` shrank from `7177e579` (`922,685` lines / `2,166` files) to **`30adbcf5` (`889,936` lines / `2,049` files — `-32,749` lines, `-117` files**; `ai/`: `1,000` / `412,660`; `src/`: `14` / `2,601`; `test/`: `1,035` / `474,675`; `ai:structure-map`: `93` folders, `1,053` files, `256,290` code LOC; `.github/file-size-baseline.json`: `36 → 33` entries).
2. **Zero dead one-shots:** `#2183` and `#599` retired; remaining `#1506` (`#2236` after `#2233`), `#1507`, and `#1760` close with live execution receipts where needed.
3. **Whole-puzzle KB sync & live plane (`62d726ff`, 2026-12-24):** `#2186` shipped; Chroma healthy at `7,473 / 16,384 MiB` (`neo-knowledge-base`: `132,950`, `neo-agent-memory`: `77,438`, `neo-agent-sessions`: `6,858`), Node services healthy (`orchestrator` `2,634`, `mc-server` `1,383`, `kb-server` `107`, `fleet-server` `60 MiB`); re-measure after `#1507` retires the `29,320` legacy rows.
4. **Consolidated embedding lane:** `#23` layer retirement and live slot behavior verified via `inspect_deployment` once `#2283`/`#2285`/`#2286` land.

### Out of this cut (evidence-not-label fence)

Brain Baseline v1 admits **only**:
1. **Live fixes grounded in evidence** — never an author-set label — naming the observed failure and repairing or deleting the failed layer rather than adding a sibling layer;
2. **Net `<= 0` LOC changes** (deletions, consolidations, subtractive refactors — measured from GitHub additions/deletions at the reviewed head);
3. **Explicit operator-authorized unblock exceptions** (paired in the same turn with a net-negative refactoring ticket, e.g. `PR #2174` → `#2179`) **or graduated Brain Mountain 1 leaves** ([#2832](https://github.com/neomjs/neo-agent-brain/issues/2832) / [D#2825](https://github.com/neomjs/neo-agent-brain/discussions/2825), admitted to `dev` in parallel with Baseline v1 under the 2026-12-27 operator Mountain directive; see [#2832#issuecomment-8133452281](https://github.com/neomjs/neo-agent-brain/issues/2832#issuecomment-8133452281)).

Everything else waits for Brain Baseline v1 to close — e.g. [#461](https://github.com/neomjs/neo-agent-brain/issues/461), [#2104](https://github.com/neomjs/neo-agent-brain/issues/2104), [#2172](https://github.com/neomjs/neo-agent-brain/issues/2172), [#2173](https://github.com/neomjs/neo-agent-brain/issues/2173), ungraduated/speculative additive epics outside `#2832`, and [Discussion #2187](https://github.com/neomjs/neo-agent-brain/discussions/2187) (plus `#122`'s deferred session-pass decision). Every PR carries a `Deletes:` line: live-fix/cleanup PRs (incl. `#2836`, `#2839`, `#2841`, `#2875`) state net LOC (incl. tests) and the retired noise/defect path; additive graduated `#2832` leaves (`#2833`–`#2835`, `#2837`, `#2838`, `#2840`, `#2842`) write `Deletes: none — additive leaf admitted under Brain Mountain 1 (#2832 / D#2825)` with net LOC and reused primitives.

### Update trigger & re-read

Because Brain cuts no release (`update-roadmap` never triggers on a release cut), this file updates at **cut close** and during the **weekly [D#19394](https://github.com/neomjs/neo/discussions/19394) whole-line re-read** — including re-judging the per-file size guard (now `33` grandfathered entries at `30adbcf5`, down from `36` at `7177e579`) against real total-LOC probe readings.
