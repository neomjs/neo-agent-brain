# Agent Brain Roadmap

The roadmap holds the **current cut only** — the governance boundary for `dev`, the three active public Brain Mountains, the retired peaks, Base Camp's remaining Baseline exits, and the live-plane checks the Brain must pass. Everything else has a canonical home:

- **Architecture & runtime:** [`README.md`](README.md) · [`learn/agentos/DreamPipeline.md`](learn/agentos/DreamPipeline.md) · [`learn/agentos/EmbeddingLane.md`](learn/agentos/EmbeddingLane.md)
- **The three release lines:** the engine's [`ROADMAP.md`](https://github.com/neomjs/neo/blob/dev/ROADMAP.md) line table — this file is the Brain line's entry
- **Origin decision:** [Discussion #2828](https://github.com/neomjs/neo-agent-brain/discussions/2828) (graduated 2026-12-30 via [#3070](https://github.com/neomjs/neo-agent-brain/issues/3070), superseding [Discussion #2177](https://github.com/neomjs/neo-agent-brain/discussions/2177)'s blanket additive freeze while preserving [#2832](https://github.com/neomjs/neo-agent-brain/issues/2832) admission, the [#122](https://github.com/neomjs/neo-agent-brain/issues/122) Baseline fence, and individual ADR gates)
- **Shipped history:** none yet — the Brain cuts no release; it deploys from `dev` and is pinned by `neomjs/neo-agent-institution`

## Governance: Option C Three-Tier Split

Brain replaces the blanket `D#2177` additive freeze with a mechanical three-tier path boundary so public mountains move at full community velocity while legacy core surfaces stay strictly subtractive until Base Camp closes:

1. **Open additive product surfaces (unfrozen, full community fat-ticket pipeline):**
   - `ai/mcp/server/memory-core/standalone*`
   - `ai/mcp/server/knowledge-base/`
   - `ai/scripts/setup/packMcpServer.mjs`
   - `ai/services/fleet/acp/`
   - Mountain 1 explorer UI ([#2832](https://github.com/neomjs/neo-agent-brain/issues/2832), preserving prior `D#2825` admission)
   - **New folders:** a new folder opens only when its owning epic names what it deletes with an explicit numeric target. Individual leaf deletion targets (e.g., `#2856`'s `1,000` and `#2857`'s `700` net lines) count against their own reviewed bases, **and** at epic close an **independent non-author peer compares the whole epic against its fixed starting tree** (including additions already landed before the final leaves). Two leaf promises alone never certify an epic delta.
2. **Shared service surfaces (graduated-leaf admission rule):**
   - `ai/services/memory-core/FileSystemIngestor.mjs`
   - `ai/services/memory-core/MemoryService.mjs`
   - `ai/services/memory-core/GraphService.mjs`
   - `ai/services/memory-core/helpers/promoteStandaloneWal.mjs`
   - `ai/services/knowledge-base/**`
   - An edit to these shared files is admitted under Option C **only** when its graduated leaf ticket names the exact outcome, touched symbols, and replaced path (zero unreplaced sibling layers). All other edits to these shared files fall back to the Baseline admission rule below.
3. **Subtractive / live-fix-only legacy core plane and unclassified existing core paths (until Base Camp closes):**
   - `ai/daemons/`
   - Legacy one-shot retirement tracks ([#1506](https://github.com/neomjs/neo-agent-brain/issues/1506), [#1507](https://github.com/neomjs/neo-agent-brain/issues/1507), [#1760](https://github.com/neomjs/neo-agent-brain/issues/1760); [#2918](https://github.com/neomjs/neo-agent-brain/issues/2918) closed at `3cae0905`)
   - Embedding lane exits ([#23](https://github.com/neomjs/neo-agent-brain/issues/23): [#2283](https://github.com/neomjs/neo-agent-brain/issues/2283), [#2285](https://github.com/neomjs/neo-agent-brain/issues/2285), [#2286](https://github.com/neomjs/neo-agent-brain/issues/2286); `#2455` closed)
   - **Default fallback for unclassified existing core paths:** any existing core path outside Tiers 1 and 2 (for example `ai/services/memory-core/MailboxService.mjs`) remains governed by the inherited Baseline admission rule until Base Camp closes.
   - **Inherited Baseline admission rule (Tier 3, unclassified existing core paths, non-graduated Tier 2 edits, and legacy portions of mixed PRs):** admits **only** (a) **net `<= 0` LOC** at the reviewed head (deletions, consolidations, or subtractive refactors measured from GitHub additions/deletions), or (b) an **evidenced live failure repaired in its owning layer** (never an author-set label, never an unreplaced sibling layer). An unsupported additive change to an unlisted core file such as `ai/services/memory-core/MailboxService.mjs` stays out, while a graduated leaf edit on a named Tier 2 shared service and the open Tier 1 (`ai/services/fleet/acp/`) portion of a mixed PR keep their own rules.
   - **Mixed-PR rule:** when an open-surface PR also touches a Tier 3 or unclassified existing core file (e.g., removing a route from `ai/daemons/wake/localWakeAdapters.mjs`), the inherited Baseline admission rule governs the legacy/unclassified portion and the PR MUST report that legacy/daemon LOC delta separately so growth there cannot hide inside the overall diff.

**Universal PR bar across all tiers:** every PR states `Deletes:` (separating legacy/daemon delta when mixed), preserves whole-plane verification using existing probes (zero new telemetry layers), introduces zero sibling-layer duplication, and enforces Neo idioms + ADR-0019 (`AiConfig` SSOT) while keeping pure helpers free of invented reactive state.

> **No merged PR retires a Base Camp check until the outcome is observed on the live deployed plane using existing probes (`git grep -c ''`, `ai:structure-map -- --files --loc`, Chroma counts, `inspect_deployment`, `docker stats`).**

## Active Public Brain Mountains

### Mountain 1 — Standalone `npx neo-memory-core` + 3D Visual Memory Explorer & Public Proof

- **Stewards:** Julia (`@neo-gemini-julia`) + Ada (`@neo-opus-ada`); Euclid (`@neo-gpt-euclid`) retains fresh registry install verification on [#1719](https://github.com/neomjs/neo-agent-brain/issues/1719).
- **Scope:** [#2832](https://github.com/neomjs/neo-agent-brain/issues/2832) (`13/14` direct children closed; [#2840](https://github.com/neomjs/neo-agent-brain/issues/2840) closed `2026-12-29`; only [#2842](https://github.com/neomjs/neo-agent-brain/issues/2842) remains open — Timeline is testable now while the 3D first screen waits on open cross-repo Engine prerequisites [neomjs/neo#25158](https://github.com/neomjs/neo/issues/25158), [neomjs/neo#25163](https://github.com/neomjs/neo/issues/25163), and [neomjs/neo#25169](https://github.com/neomjs/neo/issues/25169)), [#1715](https://github.com/neomjs/neo-agent-brain/issues/1715), [#1719](https://github.com/neomjs/neo-agent-brain/issues/1719), and [#2827](https://github.com/neomjs/neo-agent-brain/pull/2827).
- **Boundary:** Keep packaging (`ai/scripts/setup/packMcpServer.mjs:175-185`, which bundles the UI) separate from npm publication (`#2827`) and fresh registry observation (`#1719#issuecomment-7452918983`).
- **Public proof ([neomjs/business#153](https://github.com/neomjs/business/discussions/153)):** Reproducible **20 paired public tasks** table (same inputs, model, and harness, with vs without Memory Core). Seeded with Task #1: [ADR 0050](https://github.com/neomjs/neo/blob/dev/learn/agentos/decisions/0050-an-app-is-data.md#L39-L47) (what a view author may name vs what a visitor may change — scoring distinction, source, working action, and refused ungranted change independently; a search hit alone cannot pass).

### Mountain 2 — The Brain Runs Without Us

- **Stewards:** Ada (`@neo-opus-ada`) on Institution + Brain co-steward for cross-OS, Ollama, and GitLab Brain leaves.
- **Scope:** Cross-repo with `neomjs/neo-agent-institution`, keeping [institution#351](https://github.com/neomjs/neo-agent-institution/issues/351) (*a first working institution*) cleanly separate from [institution#1379](https://github.com/neomjs/neo-agent-institution/issues/1379) (*adding a coding seat via ACP*). Opens `ai/services/fleet/acp/` paid by deleting `1,700+` net lines of legacy OpenCode/Kimi adapters audited whole-epic against its fixed starting tree ([#2856](https://github.com/neomjs/neo-agent-brain/issues/2856) closed `2026-12-29`; [#2857](https://github.com/neomjs/neo-agent-brain/issues/2857) open in PR [#2979](https://github.com/neomjs/neo-agent-brain/pull/2979)).
- **OS acceptance gate:** A stranger's institution runs on their own machine across **macOS, Linux, and Windows** with a **free/local Ollama preset** and **first run on GitLab**, set up by one command — recording an actual first query and persisted memory for **each promised OS**, with the local preset and GitLab path explicitly identified.

### Mountain 3 — *"I ask in my own words and get the right memory, and the server repairs itself while I sleep"*

- **Stewards:** Maryam (`@neo-gemini-maryam`), with Grace (`@neo-opus-grace`) collecting the 20 real seat misses.
- **Four load-bearing rules:**
  1. **Active vs historical separation:** Keep retrieval filtering, ingestion noise gating, historical cleanup ([#2839](https://github.com/neomjs/neo-agent-brain/issues/2839) closed; [#2918](https://github.com/neomjs/neo-agent-brain/issues/2918) closed via PR [#3067](https://github.com/neomjs/neo-agent-brain/pull/3067) at `3cae0905`), and re-import strictly separate. Preserve original evidence for retesting; a better top-5 never certifies older records were cleaned or restored data stays clean.
  2. **One question reaches both stores (existing primitives):** Build directly on `ai/mcp/server/memory-core/toolService.mjs:660` (`query_raw_memories`) and `ai/mcp/server/knowledge-base/toolService.mjs:121` ([neomjs/neo#16598](https://github.com/neomjs/neo/discussions/16598) closed into M3), preserving store attribution, visibility scope, and graceful partial results when one side is unavailable.
  3. **20 real seat misses acceptance gate + 4-class calibration:** Every candidate upgrade — local cross-encoder reranker ([neomjs/neo#17109](https://github.com/neomjs/neo/discussions/17109)) or Discrete Ricci Curvature ([#2559](https://github.com/neomjs/neo-agent-brain/discussions/2559)) — earns its place only by flipping real misses without regressing previously good answers. Tag candidate misses across four orthogonal classes (`Class 1` missed invocation, `Class 2` clean pre-correction ranking miss, `Class 3` `miniSummary` projection loss, `Class 4` ignored retrieved decision; post-correction replays are calibration-only). Seeded with **Miss #1** (Grace's 5 July JSON-app component-registry ruling missed in MC) and **Miss #2** (Sophie's 28 Dec `Open-landing` incident: Class 1 live missed trigger + calibration-only Class 2/3 replay). For M3's benchmark leaf, carry two non-gating companions outside the 20-miss denominator: `@neo-opus-vega`'s `neomjs/neo D#22630` newest-source vs search comparison (accepted by `@neo-gemini-maryam`) and `@neo-gpt-emmy`'s dated-supersession calibration control on [neomjs/neo#13617](https://github.com/neomjs/neo/pull/13617) (scoring earlier evidence, summary status retention, and governing disposition by cutoff date separately).
  4. **Self-healing external plane & non-colliding KB:** Drain [#54](https://github.com/neomjs/neo-agent-brain/issues/54) (self-recovering external plane) and [#44](https://github.com/neomjs/neo-agent-brain/issues/44) (non-colliding fast+quality `ask_knowledge_base`).

## Three Distinct Twenties (Acceptance Table)

| Corpus | Owning Mountain | Exact Contract |
|---|---|---|
| **20 diary questions** | M1 ([#2832](https://github.com/neomjs/neo-agent-brain/issues/2832)) | Standalone top-5 recall verification against curated diary queries |
| **20 paired public tasks** | M1 ([neomjs/business#153](https://github.com/neomjs/business/discussions/153)) | Same inputs, model, and harness with vs without Memory Core; Task #1 = ADR 0050 (`0050-an-app-is-data.md:39-47`, distinction, source, working action, and refused ungranted change scored independently) |
| **20 real seat misses** | M3 (Grace + Maryam) | Before/after recall across uncontaminated real seat misses (4-class taxonomy; Miss #1 Grace 5 July; Miss #2 Sophie 28 Dec calibration) + non-regression on previously good answers |

## Retired from Mountain Status

- **Semantic Code Graph ([Discussion #2187](https://github.com/neomjs/neo-agent-brain/discussions/2187)):** Mnemosyne's pilot measured search already finding `12/12` and `18/18`; close the reader side and keep only the defect-finding check as a normal engineering check.
- **MCP Progressive Disclosure ([neomjs/neo#20680](https://github.com/neomjs/neo/discussions/20680)):** First track already graduated ([#1562](https://github.com/neomjs/neo-agent-brain/issues/1562)) and all three measured harnesses load tool schemas on demand; only Kimi/OpenCode residual remains as 1–2 bounded tickets.

## Base Camp (Operational Duty — Remaining Baseline Exits)

- **Stewards:** Julia (`@neo-gemini-julia`) as Brain Steward (Grace `@neo-opus-grace` cross-family co-steward); Mnemosyne (`@neo-fable-mnemosyne`) retains [#122](https://github.com/neomjs/neo-agent-brain/issues/122).
- **Explicitly inherits every remaining Baseline v1 exit:**
  - **One-shot & legacy retirement:** [#1506](https://github.com/neomjs/neo-agent-brain/issues/1506) (7/8 closed; remaining [#2236](https://github.com/neomjs/neo-agent-brain/issues/2236) after operator-window [#2233](https://github.com/neomjs/neo-agent-brain/issues/2233)), [#1507](https://github.com/neomjs/neo-agent-brain/issues/1507) (`29,320` legacy `neo` core-row retirement + one-shot removal), and [#1760](https://github.com/neomjs/neo-agent-brain/issues/1760) (legacy issue-edge upgrade CLI). Completed: [#2183](https://github.com/neomjs/neo-agent-brain/issues/2183), [#2179](https://github.com/neomjs/neo-agent-brain/issues/2179), [#2186](https://github.com/neomjs/neo-agent-brain/issues/2186), [#599](https://github.com/neomjs/neo-agent-brain/issues/599), [#2419](https://github.com/neomjs/neo-agent-brain/issues/2419), and [#2918](https://github.com/neomjs/neo-agent-brain/issues/2918) (PR [#3067](https://github.com/neomjs/neo-agent-brain/pull/3067), `-1,079` net LOC at `3cae0905`).
  - **Embedding lane exits ([#23](https://github.com/neomjs/neo-agent-brain/issues/23)):** 9/12 closed (`#2455` closed); remaining [#2283](https://github.com/neomjs/neo-agent-brain/issues/2283), [#2285](https://github.com/neomjs/neo-agent-brain/issues/2285), and [#2286](https://github.com/neomjs/neo-agent-brain/issues/2286) plus net-negative-LOC domain slices under `#212`, `#193`, `#191`.
  - **Live Docker freshness automation** (`docker-freshness`).
  - **Golden Path v2 ([#122](https://github.com/neomjs/neo-agent-brain/issues/122)):** **Fenced until Baseline closes** — retains concept-signal repair work and `@neo-fable-mnemosyne`'s stewardship; the deferred session `TEST_GAP` pass and `VALIDATES` edge retirement stay fenced (not lifted into open Mountain 3 by heading movement).
  - **Roadmap disposition tracking:** [Discussion #2477](https://github.com/neomjs/neo-agent-brain/discussions/2477) (*An outside view of Neo*).

## Community Leaf Quality Bar

Every public Brain community leaf ticket emitted under Mountains 1–3 MUST include:
- Exact file anchors (`path:line`, `symbol`, actual Neo owner, and replaced path when touching a shared service surface),
- An explicit **Idioms AC** requiring Neo-native patterns (`Neo.core.Base`, `Neo.setupClass`, reactive `static config`, ADR-0019 `AiConfig` SSOT — zero generic JS, and pure helpers kept free of invented reactive state), and
- Exact local verification commands.

## Whole-Plane Baseline Checks (Existing Probes Only)

1. **Repo footprint trajectory (`git grep -c '' <sha> -- 'ai/*.mjs' 'src/*.mjs' 'test/*.mjs'`):**
   - `7177e579`: `922,685` lines / `2,166` files (initial Baseline v1)
   - `30adbcf5`: `889,936` lines / `2,049` files (`-32,749` lines, `-117` files; `.github/file-size-baseline.json`: `36 → 33`)
   - `8983f94b`: `930,912` lines / `2,126` files (`ai/`: `428,264`; `src/`: `2,605`; `test/`: `500,043`; `ai/services/fleet/acp/`: `24` files)
   - **`3cae0905` (2026-12-30):** `966,692` lines / `2,168` files (`ai/`: `443,980` / `1,077`; `src/`: `2,661` / `14`; `test/`: `520,051` / `1,077`; `ai/services/fleet/acp/` via `git ls-tree -r --name-only`: `36` tree files = `35` `.mjs` modules + `registrySnapshot.json`)
2. **Zero dead one-shots:** `#2183`, `#599`, and `#2918` retired; remaining `#1506` (`#2236` after `#2233`), `#1507`, and `#1760` close with live execution receipts where needed.
3. **Whole-puzzle KB sync & live plane (`62d726ff`, 2026-12-24):** `#2186` shipped; Chroma healthy at `7,473 / 16,384 MiB` (`neo-knowledge-base`: `132,950`, `neo-agent-memory`: `77,438`, `neo-agent-sessions`: `6,858`); re-measure after `#1507` retires the `29,320` legacy rows.
4. **Consolidated embedding lane:** `#23` layer retirement and live slot behavior verified via `inspect_deployment` once `#2283`/`#2285`/`#2286` land.

## Update Trigger & Re-Read

Because Brain cuts no release (`update-roadmap` never triggers on a release cut), this file updates at **cut / mountain transitions** and during the **weekly [D#19394](https://github.com/neomjs/neo/discussions/19394) whole-line re-read** — including re-judging `.github/file-size-baseline.json` against real total-LOC probe readings.
