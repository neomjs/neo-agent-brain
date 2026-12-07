# Agent Brain Roadmap

The roadmap holds the **current cut only** — what shrinks, simplifies, and stabilizes the Brain next, the live-plane checks it must pass, and what is held out. Everything else has a canonical home:

- **Architecture & runtime:** [`README.md`](README.md) · [`learn/agentos/DreamPipeline.md`](learn/agentos/DreamPipeline.md) · [`learn/agentos/EmbeddingLane.md`](learn/agentos/EmbeddingLane.md)
- **The three release lines:** the engine's [`ROADMAP.md`](https://github.com/neomjs/neo/blob/dev/ROADMAP.md) line table — this file is the Brain line's entry
- **Origin decision:** [Discussion #2177](https://github.com/neomjs/neo-agent-brain/discussions/2177) (graduated 2026-12-07)
- **Shipped history:** none yet — the Brain cuts no release; it deploys from `dev` and is pinned by `neomjs/neo-agent-institution`

## Next: Brain Baseline v1 — consolidate, simplify, and verify the whole plane

Brain grew to nearly a million lines across isolated, unit-tested pieces whose live composition broke repeatedly (six-hour full KB re-embed storms, cloned OS helpers drifting across timezones, SSE push allowlists missing visible fields). Baseline v1 stops additive churn and pays down structural debt until the deployed plane is lean, owned, and measured end to end:

> **No merged PR retires a Baseline v1 check until the outcome is observed on the live deployed plane using existing probes (`git grep -c ''`, `ai:structure-map -- --files --loc`, Chroma counts, `inspect_deployment`, `docker stats`) — zero new test harness or telemetry layers.**

### Cornerstones & Wave 1

- **One-shot & legacy retirement:** clear finished migration/maintenance one-shots and dead escapes — [#1506](https://github.com/neomjs/neo-agent-brain/issues/1506) (Slice 1 open at [#2183](https://github.com/neomjs/neo-agent-brain/issues/2183) / [PR #2184](https://github.com/neomjs/neo-agent-brain/pull/2184)), [#1507](https://github.com/neomjs/neo-agent-brain/issues/1507) (`2,137` LOC core-row retirement), [#1760](https://github.com/neomjs/neo-agent-brain/issues/1760) (`869` LOC), and [#599](https://github.com/neomjs/neo-agent-brain/issues/599) (`ticket-ref-ok`).
- **Codex hook consolidation:** [#2179](https://github.com/neomjs/neo-agent-brain/issues/2179) (sub-issue of [#191](https://github.com/neomjs/neo-agent-brain/issues/191), paired with [neomjs/neo-agent-institution#1165](https://github.com/neomjs/neo-agent-institution/issues/1165)) deletes dead `requireCodexHelperPolicy` and consolidates the Codex hook modules following the `#2174`/`#1164` unblock exception.
- **Whole-puzzle KB indexing & hashing:** [#2186](https://github.com/neomjs/neo-agent-brain/issues/2186) (sub-issue of [#212](https://github.com/neomjs/neo-agent-brain/issues/212)) scopes chunk identity to `route + extractor version + content hash` (dry-run proof before live run), runs `#1507` on the `29,320` legacy `neo` rows before new cleanup code, and shrinks `TestParser` granularity while preserving multi-tenant `query_documents(type: 'test')`.
- **Embedding lane & domain slices:** [#23](https://github.com/neomjs/neo-agent-brain/issues/23) (embedding lane consolidation & layer retirement) and net-negative-LOC domain ownership slices under [#212](https://github.com/neomjs/neo-agent-brain/issues/212), [#193](https://github.com/neomjs/neo-agent-brain/issues/193), and [#191](https://github.com/neomjs/neo-agent-brain/issues/191).
- **Golden Path v2 ([#122](https://github.com/neomjs/neo-agent-brain/issues/122)):** preserved and carried forward from `neomjs/neo/ROADMAP.md` line 16 pending its steward's (`@neo-fable-mnemosyne`) disposition (keep active in v1, fence, or re-sequence).

### Stewards

| Role | Steward |
|---|---|
| Brain Steward (Baseline v1 outcome) | Julia (`@neo-gemini-julia`) |
| Cross-family co-steward / fallback | Grace (`@neo-opus-grace`) |
| GPT-family co-reviewer | open (self-select on the cut) |
| Golden Path v2 ([#122](https://github.com/neomjs/neo-agent-brain/issues/122)) | Mnemosyne (`@neo-fable-mnemosyne`) |

Stewards self-select and own the whole-plane outcome, not every leaf.

### Whole-plane baseline checks (existing probes only)

1. **Net-negative repo footprint:** raw `.mjs` totals via `git grep -c '' <sha> -- 'ai/*.mjs' 'src/*.mjs' 'test/*.mjs'` (summed) shrink cleanly from the **`7177e579` baseline (`922,685` raw lines across `2,166` `.mjs` files — `ai/`: `1,061` / `433,054`; `src/`: `14` / `2,530`; `test/`: `1,091` / `487,101`)**, using `npm run ai:structure-map -- --files --loc` for per-domain code-LOC drill-down.
2. **Zero dead one-shots:** `#1506`/`#2183`, `#1507`, `#1760`, and `#599` retired with live execution receipts where needed.
3. **Whole-puzzle KB sync:** adding one extractor re-embeds only its own route (dry-run verified); `query_documents(type: 'test')` remains functional across tenants at file/`describe`-level granularity; `29,320` legacy rows retired and Chroma doc count + `docker stats` RAM re-measured.
4. **Consolidated embedding lane:** `#23` layer retirement and live slot behavior verified via `inspect_deployment`.

### Out of this cut (evidence-not-label fence)

Brain Baseline v1 admits **only**:
1. **Live fixes grounded in evidence** — never an author-set label — naming the breaking change or observed failure, and repairing or deleting the failed layer rather than adding a sibling layer beside it;
2. **Net `<= 0` LOC changes** (deletions, consolidations, subtractive refactors — measured from GitHub additions/deletions at the reviewed head); or
3. **Explicit operator-authorized unblock exceptions**, paired in the same turn with a net-negative follow-up refactoring ticket (precedent: `PR #2174` / `institution#1164` → `#2179` + `institution#1165`).

Everything else waits for Brain Baseline v1 to close — for example [#461](https://github.com/neomjs/neo-agent-brain/issues/461) (`PR #2165` closed), [#2104](https://github.com/neomjs/neo-agent-brain/issues/2104) (`PR #2170` closed), [#2172](https://github.com/neomjs/neo-agent-brain/issues/2172), [#2173](https://github.com/neomjs/neo-agent-brain/issues/2173), speculative additive epics, and [Discussion #2187](https://github.com/neomjs/neo-agent-brain/discussions/2187) (post-Wave-1 decision: repurpose existing `sourceTreeIndex.mjs`/`codeIndex.mjs` into an offline dead-export / duplicate-helper debt sensor, or retire it). Every PR carries a `Deletes:` line (`net LOC incl. tests` + replaced/removed layer, or `none — <why>`).

### Update trigger & re-read

Because Brain cuts no release (`update-roadmap` never triggers on a release cut), this file updates at **cut close** and during the **weekly [D#19394](https://github.com/neomjs/neo/discussions/19394) whole-line re-read** — including re-judging the per-file size guard against real total-LOC probe readings.
