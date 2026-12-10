# Graph Back-Fill: Memory & Session Node Lifecycle

The Native Edge Graph's `MEMORY` and `SESSION` node types are materialized from Chroma row-level data by two complementary pipelines: the **live ingestion** path (`DreamService` → `MemorySessionIngestor.syncSessionToGraph`) runs during the REM cycle, and the **lazy back-fill** path (ticket #10153) materializes individual nodes on-demand when an edge references a missing target. This guide describes the back-fill substrate shipped in ticket #10153 — when it triggers, what it produces, and how to invoke it.

## Why Back-Fill Exists

Live ingestion handles sessions going forward from its deployment — every REM cycle processes newly-summarized sessions and materializes their Memory + Session graph nodes. Because Memory Core also holds historical Chroma rows predating live ingestion (~9,040 pre-migration rows at `#10153` filing), linking directly to an unmaterialized `memory:` / `session:` target through sync `linkNodes` silently culls the edge.

Back-fill closes this asymmetry **lazily** (reactive — `GraphService.linkNodesAsync` resolves and materializes a missing `memory:` / `session:` endpoint from Chroma on demand before delegating to `linkNodes`).

## Entry Points

| Trigger | Path | When |
|---|---|---|
| `GraphService.linkNodesAsync(source, target, ...)` | Per-edge lazy resolution | On any edge-creation attempt with a missing `memory:` / `session:` endpoint |

This path delegates to the per-row primitive `MemorySessionIngestor.ingestSingleRow(graphNodeId)`. (The earlier `lazy-edges.jsonl` queue, `LazyEdgeDrainer`, and `priorityBackfill.mjs` CLI were retired in `#2235` after live telemetry showed unresolved provenance edges were overwhelmingly LLM placeholders.)

## Primitive: `ingestSingleRow`

The per-row analog of `syncSessionToGraph`'s batch-per-session behavior. Given a graph node ID with the canonical `memory:` or `session:` prefix, it fetches the corresponding Chroma row and upserts a graph node tagged `backfilled: true`. Uppercase `MEMORY:` / `SESSION:` inputs remain accepted as compatibility forms and normalize to the canonical lowercase target before lookup.

**Recursion:** a Memory's `sessionId` metadata points at its parent Session. If the Session node is absent when a Memory is back-filled, `ingestSingleRow` recursively back-fills the parent first so the `ORIGINATES_IN` edge doesn't dangle.

**Minimal-session fallback:** if a Session back-fill is requested but no summary row exists in the Chroma summary collection (possible for sessions that never reached summarization), a minimal node is created with `{backfilled: true, minimal: true, sessionId}`. Link targets resolve; a future live summarization upgrades the payload via `syncSessionToGraph`.

**Result contract:** `{success, reason, graphNodeId?, error?}` where `reason` is one of:
`unrecognized-prefix`, `already-exists`, `backfilled`, `backfilled-minimal`, `no-collection`, `chroma-fetch-failed`, `chroma-row-not-found`, `error`.

## The Async Edge Path: `linkNodesAsync`

Existing sync `GraphService.linkNodes` silently culls edges with missing endpoints (log + return, preserving the foreign-key contract with SQLite). `linkNodesAsync` adds an awaitable back-fill pre-step:

```js
// Legacy — cull-on-missing. Keep existing callers unchanged.
GraphService.linkNodes(source, target, relationship, weight);

// New — back-fill-then-link. Returns boolean success.
const ok = await GraphService.linkNodesAsync(source, target, relationship, weight);
```

**Why two methods rather than making `linkNodes` async:** sync `linkNodes` is called from many synchronous code paths where adding an `await` would propagate through wide call chains. Any async caller that wants on-demand Chroma back-fill for missing `memory:` / `session:` endpoints before linking can opt into `linkNodesAsync`; synchronous `linkNodes` callers remain unaffected. (Note: `linkNodesAsync` is a standalone async helper on `GraphService` — no production caller under `ai/` invokes it directly after `#2235` retired `LazyEdgeDrainer`.)

**Prefix normalization:** both endpoints are routed through `normalizeGraphNodeId` before the lookup. The edge lands on the canonical lowercase form regardless of input case. An edge passed as `MEMORY:xyz` lands in SQLite with `target = 'memory:xyz'`.

## Provenance Markers

Every Memory and Session graph node carries exactly one of two mutually-exclusive provenance markers:

| Marker | Source | Meaning |
|---|---|---|
| `liveIngested: true` | `MemorySessionIngestor.syncSessionToGraph` (REM cycle) | Node was materialized during a live DreamService pass over a summarized session |
| `backfilled: true` | `MemorySessionIngestor.ingestSingleRow` (#10153) | Node was lazy-materialized from a historical Chroma row, typically in response to an edge reference |

Queries discriminating between the two sources use these flags directly:

```js
// All live-ingested memories in the last week
GraphService.db.nodes.values().filter(n =>
    n.label === 'MEMORY' && n.properties.liveIngested === true &&
    n.properties.createdAt >= oneWeekAgoIso
);

// All back-filled sessions (proxy for pre-migration historical reach)
GraphService.db.nodes.values().filter(n =>
    n.label === 'SESSION' && n.properties.backfilled === true
);
```

Nodes that exist in the graph WITHOUT either marker are pre-#10153 legacy — treat them as live-ingested for historical reasoning; they'll receive the `liveIngested` tag on next payload-hash mismatch upsert.

## Node-ID Canonical Format (Coordination Note)

Canonical row-backed Memory and Session graph IDs use lowercase prefixes:

- `memory:<chromaId>`
- `session:<sessionId>`

This convention applies only to row-backed Memory/Session nodes. Semantic and identity prefixes such as `CONCEPT:`, `CLASS:`, and `AGENT:` remain outside this contract and are not recased by #10172.

Uppercase `MEMORY:<chromaId>` and `SESSION:<sessionId>` remain compatibility input forms for historical records, review artifacts, and manual operator probes. `GraphService.normalizeGraphNodeId`, `ingestSingleRow`, and `linkNodesAsync` normalize those inputs to the lowercase canonical form before storage/linking. New producer output should emit the lowercase canonical form directly.

## Chroma Collection Mapping

| Graph prefix | Chroma collection | Lookup key |
|---|---|---|
| `memory:<chromaId>` | `neo-agent-memory` (via `StorageRouter.getMemoryCollection()`) | Direct Chroma row ID |
| `session:<sessionId>` | `neo-agent-sessions` (via `StorageRouter.getSummaryCollection()`) | Filter by `where.sessionId` — summary Chroma IDs are opaque |

Tests inject stubs conforming to the same `collection.get({ids} | {where})` contract; no module-level monkey-patching required.

## See Also

- `ai/services/ingestion/MemorySessionIngestor.mjs` — `ingestSingleRow` + `syncSessionToGraph`
- `ai/services/memory-core/GraphService.mjs` — `linkNodesAsync`, `ensureNodeExists`, `normalizeGraphNodeId`
- `learn/agentos/tooling/MemoryCoreMcpAuth.md` — identity propagation (orthogonal; user-tenant tagging happens at write time regardless of back-fill source)
- `learn/agentos/DreamPipeline.md` — the REM cycle where live ingestion runs

## Related Tickets

- #10143 — Graph-first Memory artifacts (parent sub-epic)
- #10151 — Live ingestion of Memory + Session nodes (shipped via #10161)
- #10152 — `SemanticGraphExtractor` provenance edges (shipped via #10165, producer of the lazy queue)
- #10153 — This ticket (back-fill consumer + on-demand lazy back-fill)
- #10158 — Post-ship telemetry + retention policy (follow-up)
- #9999 — Grand-parent epic: Cloud-Native Knowledge & Multi-Tenant Memory Core
