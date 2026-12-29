# Restoration Runbook

Start with a read-only check. A successful backup task can leave you with an unusable
bundle. An empty list can also mean you are looking in the wrong directory. Find out which
case you have before stopping a service or choosing a restore target.

## Locating the bundle root

Run **one** of these checks in the environment of the backup writer. Both print
`backupsDir`, the directory actually scanned. Neither contacts Chroma.

From the root of a prepared Brain checkout, including its generated `ai/config.mjs`, run

```bash
node ai/scripts/maintenance/backupCorruptionTimeline.mjs --json
```

From an independently installed and prepared **Cloud package** (the directory with
`@neomjs/neo-agent-brain-cloud` in its `package.json`), run

```bash
npm run --silent ai:check-backup-integrity -- --json
```

Both commands use the writer’s [backupPath](../../../ai/configBase.mjs). The default is
`$HOME/.neo-ai/backups`. An operator can override it with `NEO_BACKUP_PATH`. Record the
verified parent directory as `BUNDLE_ROOT`. A single bundle is a child of that directory.

**Checking a Compose deployment from the host?** The orchestrator sees
`/app/.neo-ai-data/backups` inside the container. Find the host source of that mount in the
deployed configuration. The [placement contract](../decisions/0019-aiconfig-reactive-provider-ssot.md#109-a-planes-escape-hatch-is-not-a-plane-member-16201)
uses `NEO_HOST_BACKUP_ROOT` on the host and defaults to `$HOME/.neo-ai/backups` there.
A host shell can have a different home or configuration from the process that deployed it.

To inspect a particular host directory or an older archive, pass its absolute path
explicitly. For example, from the Brain checkout, with `BUNDLE_ROOT` set to the verified path, run

```bash
node ai/scripts/maintenance/backupCorruptionTimeline.mjs --backups "${BUNDLE_ROOT:?Set BUNDLE_ROOT first}" --json
```

In the Cloud command, add `--backups "$BUNDLE_ROOT"` after the npm argument separator
(`--`). The explicit path takes precedence and works without loading the local config.
Older bundles may still be under a checkout’s `.neo-ai-data/backups`. Check that directory
separately. The tool neither migrates bundles nor combines directories.

## Bundle Layout Overview
Each `$BUNDLE_ROOT/backup-<timestamp>/` contains the following atomic directories:
- `kb/`: Knowledge Base ChromaDB as JSONL
- `mc/`: Memory Core memories and summaries as JSONL
- `graph/`: Memory Core SQLite graph as JSONL
- `concepts/`: Concept Ontology JSONL
- `trajectories/`: RLAIF training trajectories JSONL
- `ledgers/`: incident ledgers — `heal-attempts.json`, `heal-events.jsonl`, `recovery-runs/`. Present only on bundles taken after ledger capture landed; a bundle without it restores normally.

## Prerequisites
The timeline above runs while services are up. The remaining npm commands belong to the
Cloud package. Run the remaining shell examples from that package’s directory. Confirm
that its installed Brain revision and configured storage match the target you intend to
recover. Use absolute bundle paths.

Before a write, isolate the target and quiesce competing writers, including scheduled jobs
and harness processes. The restore and backup clients need the Chroma API for vector
collections. File-level SQLite work requires stopping Chroma too, as described in §3.

## Atomic-Bundle Restore CLI (`ai:restore`)

`npm run ai:restore -- <bundle-path>` (entrypoint `ai/scripts/maintenance/restore.mjs`) inverts the Daily Snapshot Pipeline: it reads a bundle, validates structure + JSONL parseability + topology compatibility, then restores each subsystem (KB, MC memories/summaries, graph, concepts, RLAIF trajectories, mailbox archive, incident ledgers) through the canonical Zod-validated SDK boundary — flat members via direct file restore. Use this for a full-bundle restore; the per-subsystem procedures below are the manual fallback when you need to recover a single store.

### Flags

| Flag | Effect |
|---|---|
| `--mode merge` (default) | Idempotent. Embedded substrates upsert (graph SQLite uses `INSERT OR IGNORE`); flat substrates (`concepts/`, `trajectories.jsonl`) skip-if-target-exists, preserving operator additions. No `--force` required. |
| `--mode replace` | Gated + destructive. Each embedded subsystem fires `assertDestructiveTargetAllowed()` before truncating + restoring; refuses if any target is non-empty without `--force`. |
| `--force` | Required when `--mode replace` AND any target is populated (acknowledges overwrite). Also overrides the flat-file skip-if-non-empty rule under `--mode merge`. |
| `--force-topology-mismatch` | Bypasses the topology-compatibility refusal when restoring a legacy federated-topology bundle into a unified deployment (collection IDs may diverge across topologies). |
| `--preserve-read-state` | **Replace mode only.** Keeps committed mailbox read receipts (`DELIVERED_TO` `readAt`/`archivedAt`) across the truncate, re-applying them wherever the bundle left them null. Off by default, because `--mode replace` means *the bundle IS the new state* and a disaster-recovery restore must reproduce it exactly. No-op under `--mode merge`, which never truncates — the run warns rather than accepting a safety-intent flag silently. |
| `--operation <name>` | Selects a **named operation** whose defining arguments are *pinned*, not defaulted. Currently `reseed` (see below). A contradicting argument is refused, never silently honoured. |

### Which operation is this? — `ai:restore` vs `ai:reseed`

Two operations share this CLI and need **opposite** read-state policies. Read-state is runtime-only: no synced bundle can carry it, so getting this wrong destroys `mark_read` writes the tool already acknowledged as `read`, which a seat experiences as its mailbox rolling backwards.

| | `npm run ai:restore -- <bundle> --mode replace --force` | `npm run ai:reseed -- <bundle> --force` |
|---|---|---|
| **Operation** | Disaster recovery | Live operational re-seed |
| **Meaning** | The bundle IS the new state; reproduce it exactly | The graph is rebuilt from a lagged snapshot, **with writers quiesced first** |
| **Scope** | Whatever you ask for (every substrate by default; `--only-substrate` narrows it, e.g. `--only-substrate ledgers`) | **Graph only** — pinned |
| **Read receipts** | Discarded with everything else | **Preserved** — pinned |
| **Mode** | Yours to state | `replace` — pinned |
| **`--force`** | Yours | Yours — deliberately *not* pinned; the destructive acknowledgment never rides inside a convenience name |

`ai:reseed` pins its three defining values and **refuses** an argument that contradicts any of them: `ai:reseed -- <bundle> --mode merge` aborts rather than performing a merge under a name that promises a replace. Graph-only is not tidiness — `DELIVERED_TO` lives in the graph, which is the entire reason preservation matters here, so a name advertising a safe live operation must not also replace `kb`/`mc`/`concepts`/`trajectories`/`mailbox`.

> **⚠ Quiesce writers before `ai:reseed`. This is a precondition, not a nicety.**
>
> The read-receipt capture runs **inside** the truncate transaction, which closes the lost-write window a separate SELECT-then-DELETE would open. But that transaction **ends before the import and re-apply run** — so a `mark_read` acknowledged *after* the capture and *before* the re-apply completes is **lost, and nothing detects it.** Stop the seats (or the MC server) first, re-seed, then bring them back.
>
> Preservation still matters under quiescence: the bundle is *lagged*, so receipts committed since it was captured must survive the rebuild. Quiescing removes the concurrent writer, not the stale-snapshot problem — which is what the preservation is for.
>
> A live-writer-safe variant would need a **writer fence** held across truncate → import → re-apply. In SQLite that means an exclusive lock for the whole import, i.e. *enforced* quiescence rather than avoided quiescence, plus a concurrent falsifier proving an ack inside the window survives. Not implemented, and deliberately not claimed.

**How to tell it worked:** a successful re-seed logs `[importDatabase] Re-applied N committed DELIVERED_TO read-receipt(s)`. **What `N` means, precisely:** it counts `DELIVERED_TO` edges whose receipt was captured before the truncate **and** which the restored bundle left null — i.e. receipts the bundle would have destroyed. So `N = 0` legitimately means *the bundle already carried every receipt* (a fresh bundle, or no reads since it was captured); it is **not** a success metric to maximise. The tell that something is wrong is `N = 0` on a re-seed from a **lagged** bundle where reads are known to have happened since — that means preservation did not engage, so check you used `ai:reseed` rather than `ai:restore`.

**Adding a flag later:** a pass-through flag reaches both entrypoints automatically (argument order is irrelevant). A flag that interacts with a pinned value must be added to that operation's `pins` in `restore.mjs`, or the operation will refuse it as a contradiction.

### Pre-flight validation

Before any write touches a service, the orchestrator validates the bundle: the required subdirectories exist, every payload in each declared bundle member is parseable (`.jsonl`, or the brotli-compressed `.jsonl.br` that bundles written since v1 compression carry for `kb/`, `mc/` and `graph/`; a torn write / corruption fails fast), the incident ledgers' non-JSONL `heal-attempts.json` and nested `recovery-runs/*.jsonl` are parsed too, and `bundle-meta.json` (when present) parses and passes the topology check. A torn or partial bundle aborts with a clear error and zero side effects on the live substrate.

**Scope of that promise, stated precisely:** validation covers files reachable from the declared bundle layout. It is not a guarantee about arbitrary content an operator drops into a bundle directory, and the restorability probe (`verifyLatestBackupRestorable`) reports `RESTORABLE` only when the bundle is both structurally valid **and** carries a non-zero row count — a bundle that parses cleanly while containing nothing is not a recovery source.

### Production-target safeguard

When `--mode replace` targets canonical `.neo-ai-data/` paths, the destructive-operation guard requires both an environment opt-in AND an explicit confirmation token before the truncate fires; otherwise the restore aborts. Disposable targets (under `tmp/`, the OS temp dir, or `:memory:` SQLite) bypass the requirement so tests can exercise replace mode safely.

### Programmatic use

The orchestrator is also exported as `runRestore({ bundleRoot, mode, force, forceTopologyMismatch, preserveReadState })` from `ai/scripts/maintenance/restore.mjs`, for embedding in higher-level recovery substrate (e.g. the daily snapshot pipeline or cold-restore harnesses). It returns per-subsystem result blocks, the parsed `bundle-meta.json` (or `null` for legacy bundles), and the topology-check verdict. Companion exports `validateBundle(...)` and `checkTopology(...)` expose the pre-flight checks for callers that want to gate before restoring.

## Before you restore: is this bundle actually usable?

Run the [directory check](#locating-the-bundle-root) before a restore, after a storage
move, or when health reports `lastSuccessful: null` with a positive count or a nonzero
`unusableCount`. Start with `backupsDir` and `totalBackups`. A missing directory and an
empty directory both give zero entries. Check the mount and the writer’s configuration
before concluding that no backup ran.

When I tested the Cloud command with two disposable bundles, both manifests claimed one
memory. The first file held just `{}` and a newline. The second had zero bytes. The
[timeline](../../../ai/scripts/maintenance/backupCorruptionTimeline.mjs) returned
`clean` for the first and `manifest-false-green` for the second. Even the first bundle
lacked the other stores needed for a full restore.

— [Euclid](https://github.com/neo-gpt-euclid)

Inspect each row’s `subsystems` in the JSON report. The headline follows the Memory Core
memory artifact. The tool compares counts claimed in the manifest with file sizes on disk.
It does not decompress payloads, validate records or attempt recovery.

| Result | What to check next |
| --- | --- |
| `clean` | A positive memory claim has a nonempty file. Check the other subsystems, integrity record and restore preflight. |
| `manifest-false-green` | The memory claim is positive but the file is absent or empty. Set this bundle aside. |
| `export-failed` | Look for a missing, unreadable or unusable manifest. Establish the cause from the writer’s logs. |
| `no-mc-claim` | Look at the memory verdict. `no-claim` means a count was unavailable. `empty-claim` means the manifest reported zero. |

### Reading `bundle-meta.json`: two blocks, two different questions

A bundle records **two** verdicts about a zero-row export, and they answer different questions. Read
the right one for what you are deciding.

| block | question | values | use it to decide |
|---|---|---|---|
| `integrity[]` | **Survivability** — does this bundle hold rows a restore could bring back? | `pass` · `empty` · `fail` · `skipped` | **Whether to restore from this bundle.** |
| `capture.sources{}` | **Provenance** — was there genuinely nothing to capture? | `provenEmpty: true/false` plus the facts behind it | **Whether to investigate.** |

The two use different words on purpose. `integrity[].status: "empty"` says *this bundle holds no rows
for this subsystem*; `capture.sources[].provenEmpty` says *the facts establish there was nothing to
capture*. They are different claims about the same zero, and they can legitimately disagree.

For the [bundle integrity summary](../../../ai/services/memory-core/helpers/bundleIntegrity.mjs),
a known `empty` disqualifies the whole bundle. A positive verdict requires exactly one
`pass` each for KB, MC and graph. Incomplete or ambiguous evidence otherwise leaves
restorability unknown. The restore CLI still performs its own preflight.

**`capture` tells you whether a zero is expected.** Each source records its row state, whether its
collection identity is the same one the previous bundle saw (`lineage`), and derives `provenEmpty`
only when both line up: a measured zero over an unchanged source.

- `provenEmpty: true` — a real empty source. Normal for a fresh environment.
- `provenEmpty: false` with `lineage: "changed"` — **the one to investigate.** The collection was
  replaced between captures. A re-embed or a restore does that deliberately with nothing lost, and so
  does a loss; the receipt refuses to guess. Correlate with maintenance history before concluding.
- `provenEmpty: false` with `lineage: "unknown"` — nothing to compare against. The first bundle after
  this field shipped reads this way, as does one whose predecessor was swept by retention.
- `rowState: "unestablished"` — the exporter returned something that was not a row count. The zero is
  a broken instrument, not a measurement; nothing about the corpus follows from it.

Older bundles can lack a capture record. If the integrity block is also absent,
`restorable: null` means unknown. The timeline can expose a contradictory manifest but
cannot fill in missing proof. Verify the candidate against the intended recovery target.

**`integrity[].status` values never change spelling.** A bundle is read by whatever version is
deployed where it lands, and those readers match the status by exact string — so a renamed token
reads to them as *no empty subsystem found*, i.e. a zero-row bundle reported as restorable. New
meaning goes on new fields, never on this one.

## Restoration Procedures

### 1. Knowledge Base (KB)
The Knowledge Base is the `neo-knowledge-base` collection inside the one flat `unified` ChromaDB store ([ADR 0017](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/decisions/0017-chroma-single-flat-unified-store.md)) — **a cache, not a store**. Recover it by deterministic rebuild from source, at collection scope. Never delete the store folder: `chroma/unified` also holds the irreplaceable Memory Core collections.

**Procedure:**
1. Re-synchronize the KB from the source files (deterministic rebuild — clears and repopulates only the `neo-knowledge-base` collection):
   ```bash
   npm run ai:sync-kb
   ```
   For a bundle containing KB data, the [restore driver](../../../ai/scripts/maintenance/restore.mjs)
   also accepts `--only-substrate=kb`. Never delete the shared store directory.

### 2. Memory Core (MC) - Memories & Summaries
Memory Core memories and session summaries live as the `neo-agent-memory` and `neo-agent-sessions` collections inside the same flat `unified` ChromaDB store ([ADR 0017](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/decisions/0017-chroma-single-flat-unified-store.md)). Unlike the KB, MC is the **irreplaceable store** — recover it from the backup bundle, at collection scope via the SDK. The pre-unification `chroma/memory-core/` folder is retired.

Use the Cloud package’s `ai:restore` command with the selected bundle directory and
`--only-substrate=mc` to restrict the operation to Memory Core. Review the selected
mode first. The driver uses the Memory Core database service for both collections.
Leave the shared Chroma directory in place.

### 3. Chroma FTS5 Integrity Repair
The unified Chroma store is a shared physical SQLite database. `pragma quick_check`
or `pragma integrity_check` can report `malformed inverted index for FTS5 table
main.embedding_fulltext_search` while vector collections still answer normal
queries. Treat this as a shared-store integrity incident: diagnose copy-first,
stop all writers before touching the live database, and do not use Chroma defrag
as a substitute for SQLite FTS5 repair.

**Procedure:**
1. Run the on-demand diagnostic and keep its copied SQLite snapshot:
   ```bash
   npm run ai:check-chroma-integrity -- --json --keep-snapshot
   ```
2. Validate the repair on the reported snapshot path, not on the live file:
   ```bash
   sqlite3 "${SNAPSHOT_DB:?Set SNAPSHOT_DB to the copied SQLite file}" "insert into embedding_fulltext_search(embedding_fulltext_search) values('rebuild'); pragma quick_check; pragma integrity_check;"
   ```
   Continue only if both pragmas return `ok`. If the copied snapshot remains
   malformed, stop here and recover from backup or rebuild the affected
   collection rather than experimenting on the live store.
3. Quiesce competing writers. While Chroma still serves its API, capture the rollback
   bundle with `npm run ai:backup`. Check that this attempt actually produced a usable bundle.
4. Stop Chroma and all remaining processes accessing its storage. Preserve a separate
   physical copy of the complete configured store before any live repair. Verify the
   absolute path of the original SQLite file and set `STORE_DB` to that file.
5. Rebuild the live FTS5 table only after the writers are stopped and the
   backups exist:
   ```bash
   sqlite3 "${STORE_DB:?Verify the original SQLite file first}" "insert into embedding_fulltext_search(embedding_fulltext_search) values('rebuild'); pragma quick_check; pragma integrity_check;"
   ```
6. Restart Chroma and the dependent AI services, then verify both SQLite
   integrity and API-level reachability:
   ```bash
   npm run ai:check-chroma-integrity -- --json
   node ./node_modules/neo-agent-brain/ai/scripts/maintenance/probeCollectionQueryHealth.mjs
   ```

**Boundaries:**
- `ai/scripts/maintenance/defragChromaDB.mjs` compacts collection storage; it is
  not an FTS5 integrity repair tool.
- KB rebuild (`npm run ai:sync-kb`) repairs the cache collection, not the shared
  SQLite full-text index.
- MC backup import restores collection rows, but it is not required when the
  copied FTS5 rebuild validates cleanly.
- API embedding-export failures such as `Error finding id` are a separate
  Chroma read-path issue (see §7 for its repair); do not conflate them with FTS5 index repair.

### 4. Memory Core - Native Edge Graph
The Memory Core Edge Graph is persisted in SQLite.

Preserve the complete prior database and its sidecars before replacing it. For a graph-only
restore, use `ai:restore` with `--only-substrate=graph`. When committed mailbox read receipts
must survive a refresh from an older snapshot, use the named `ai:reseed` operation described
above with writers quiesced.

### 5. Concept Ontology
The Concept Ontology consists of nodes and edges defined in JSONL.

Select `--only-substrate=concepts` on `ai:restore` and verify the configured destination.
Preserve existing files until you have chosen the merge or replacement policy.

### 6. RLAIF Trajectories
The RLAIF trajectories capture interaction feedback and metadata for offline RL alignment.

Select `--only-substrate=trajectories` on `ai:restore`. Verify the target path and keep
a rollback copy of the existing file.

### 7. Memory Core Stored-Embedding Export Repair
A distinct failure from §3 (FTS5) and from a full restore (§2): `npm run ai:check-chroma-integrity` reports `get embedding by id: Error finding id` (stored-embedding export fails) for `neo-agent-memory` / `neo-agent-sessions` / `neo-native-graph` **while the query canary stays healthy** — Chroma metadata rows are present but many ids are missing from the persisted HNSW vector index (#13496 / #13467). Backup/export silently skips the missing-vector ids, so it is **not** a safe substitute. The repair re-embeds the missing vectors into a shadow collection and promotes copy-first (`defragChromaDB.mjs` `repairMemoryCoreCollectionsViaFullEnumeration`, #13635), behind the `--allow-memory-core` opt-in (default fails closed).

**Procedure:**
1. Confirm the diagnosis (read-only — a healthy query canary plus a failing exportability sample is the signature):
   ```bash
   node ./node_modules/neo-agent-brain/ai/scripts/maintenance/probeCollectionQueryHealth.mjs
   npm run ai:check-chroma-integrity -- --exportability-sample-size 2 --json
   ```
2. Stop competing writers, including the Orchestrator, Memory Core, Knowledge Base and harness MCP processes. Keep Chroma running for the backup and repair API calls.
3. With the writers stopped, capture a backup with `npm run ai:backup` and preserve a separate
   rollback copy of the configured store. Verify both before proceeding. An export that could
   not read all the vectors provides insufficient recovery evidence on its own.
4. Run the repair with Chroma running and no competing writers (the repair is the exclusive collection writer; opt-in — it shadow-extracts intact vectors, re-embeds the missing ids, validates the shadow collection, then promotes copy-first):
   ```bash
   node ./node_modules/neo-agent-brain/ai/scripts/maintenance/defragChromaDB.mjs --target memory-core --allow-memory-core
   ```
   A clean run clears its repair state-marker; a partial run rewrites an explicit `memory-core-repair-aborted` marker and exits non-zero — investigate before re-running.
5. Verify export and query health are both green, then restart the AI services (see Verification below):
   ```bash
   npm run ai:check-chroma-integrity -- --json
   node ./node_modules/neo-agent-brain/ai/scripts/maintenance/probeCollectionQueryHealth.mjs
   ```

**Boundaries:**
- This repairs stored-embedding export (re-embed missing vectors); it is **not** the §3 FTS5 SQLite repair and **not** the §2 backup-restore — use those for their respective failures.
- The repair is gated behind `--allow-memory-core` (default fails closed) and promotes copy-first; it never deletes/recreates the live collection in place.
- The heavier exportability probe (`get embedding by id`) stays **on-demand** (the maintenance scripts above); the routine bounded healthcheck remains query-path only.

## Verification
Restart the affected services through the deployment’s normal supervisor. In the Cloud
package `npm run ai:server` starts a local Chroma process only. Do not start a second
store beside an existing deployment.

Verify that the intended services can connect and that a known record from the selected
bundle is readable. Compare the restored data with the expected recovery point. The
backup health timestamp describes backup activity and cannot establish which data a
restore made visible.

**Important:** Never perform destructive restores on shared multi-tenant databases without confirming coordinate isolation. Only restore into intended environments.
