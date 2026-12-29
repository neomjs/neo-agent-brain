# Deletion-Signaling Contract

The deletion-signaling contract is the incremental-push deletion-detection contract introduced by Phase 0/1A of Epic [#11624](https://github.com/neomjs/neo/issues/11624). It complements (does NOT replace) the existing content-hash full-corpus delete logic in [`VectorService.mjs:198-207`](../VectorService.mjs).

## The gap this closes

Today's KB delete logic ([`VectorService.mjs:198-207`](../VectorService.mjs)) computes `allIds = Set(every chunk hash in the FULL corpus)` and deletes existing Chroma ids not in that set. This works under FULL-corpus sync only — when the entire knowledge base is regenerated on disk and embedded fresh.

For Phase 2 incremental cloud push (where a client tenant sends only changed files via `ingestSourceFiles`), the server has NO global view of the tenant's claimed state. Without explicit deletion-signaling, deleted-on-client files would persist as orphaned chunks in Chroma forever.

## Three mutually-supporting mechanisms

A push payload (Phase 2A [`KnowledgeBaseIngestionService.ingestSourceFiles`](../../../../ai/services/knowledge-base/) once shipped) MAY include any combination of:

### 1. Explicit tombstones

```jsonc
{
  "tenantId": "...",
  "files": [/* changed files */],
  "deleted": [
    { "sourcePath": "src/old-module.mjs", "repoSlug": "main-app" },
    { "sourcePath": "src/another-removed.mjs", "repoSlug": "main-app" }
  ]
}
```

Fast, light, single-record-granular. Requires the client (typically a git hook) to track deletes — usable when the client wraps `git diff --diff-filter=D` or equivalent.

### 2. Manifest snapshot

```jsonc
{
  "tenantId": "...",
  "files": [/* changed files */],
  "manifestSnapshot": {
    "repoSlug": "main-app",
    "pathsAfterPush": [
      "src/index.mjs",
      "src/foo.mjs",
      "docs/README.md"
    ]
  }
}
```

Robust against missed-delete-signaling (e.g., a hook that skipped tracking deletes). The ingest request applies the manifest to the current payload, and Phase 4B persists the latest claimed-state manifest on `kb-manifest:<tenantId>` for later daemon reconciliation. A daemon-classified manifest orphan must satisfy `metadata.repoSlug == manifest.repoSlug`, `metadata.sourcePath` absent from `pathsAfterPush`, and a freshness guard: finite `metadata.ingestedAt <= manifest.updatedAt`. Rows missing `ingestedAt`, or rows ingested after the manifest was written, are outside that manifest's deletion authority and are skipped. Higher payload cost — O(N) per push where N = post-push file count.

### 3. Revision boundary

```jsonc
{
  "tenantId": "...",
  "files": [/* changed files */],
  "baseRevision": "<last-pushed-SHA>",
  "headRevision": "<current-SHA>"
}
```

Use both revisions only when the deployment supplies a [revision resolver](../IngestionService.mjs). A base without a head reports `KB_REVISION_BOUNDARY_INVALID`. An unwired resolver reports `KB_REVISION_BOUNDARY_UNAVAILABLE`, and one that throws reports `KB_REVISION_BOUNDARY_RESOLVER_FAILED`. Supplying explicit tombstones alongside the pair still requests derivation.

## Client-side hook patterns

Clients pick the mechanism that fits their workflow:

| Workflow | Recommended primary | Fallback |
|---|---|---|
| Small repos (< 1k files), git-hook-triggered | Manifest snapshot (cheap to enumerate; robust) | Tombstones |
| Large repos (1k+ files), git-hook-triggered | Explicit tombstones from the diff | Periodic complete manifests for reconciliation |
| Rapid hooks (post-commit fires on every commit) | Explicit tombstones | Revision pair only with a wired resolver |

The [pre-push example](../../../examples/cloud-deployment/pre-push-hook.sh) reads committed blobs and sends the old path of a rename in `deleted`. It includes `headRevision` and omits `baseRevision`. See [Hook Wiring](../../../../learn/agentos/cloud-deployment/HookWiring.md).

## Combined signals

The server combines explicit and derived tombstones with surplus paths from a supplied manifest. An error deriving paths can coexist with applied explicit deletions. Check the full summary before retrying.

## Out of scope

- Bulk import deletion-signaling (CLI `npm run ai:ingest-tenant`) — bulk imports are typically initial-load OR full-resync; deletion signaling on bulk-paths is operator-config-driven, not per-push.
- Tombstone TTL / grace period — Phase 4C ([`#11641`](https://github.com/neomjs/neo/issues/11641)) garbage-collection daemon owns retention semantics.
- Restore-from-backup semantics — `backup-record-v1` restore preserves chunk ids verbatim including ids of since-deleted chunks; Phase 4B reconciliation daemon can detect this drift on a configurable schedule.

## Related

- Parent ticket: [#11629 Phase 0/1A](https://github.com/neomjs/neo/issues/11629)
- Companion contract: [`identity-tuple.md`](identity-tuple.md)
- Schema: [`parsed-chunk-v1.schema.json`](parsed-chunk-v1.schema.json)
- VectorService full-corpus delete logic: [`VectorService.mjs:198-207`](../VectorService.mjs)
- Phase 2A KnowledgeBaseIngestionService: [`#11633`](https://github.com/neomjs/neo/issues/11633)
- Phase 2E tenant config storage (revision tracking): [`#11637`](https://github.com/neomjs/neo/issues/11637)
- Phase 4B reconciliation daemon: [`#11640`](https://github.com/neomjs/neo/issues/11640)
- Phase 4C garbage-collection daemon: [`#11641`](https://github.com/neomjs/neo/issues/11641)
- Discussion [#11623](https://github.com/neomjs/neo/discussions/11623) §4 Q11 + §6 sweep point 4 + §11 Avoided Trap "Content-hash delta as sole deletion mechanism"
