# AgentIdentity Graph Schema

This document formalizes the `AgentIdentity` graph node schema within the Neo.mjs architectural graph database.

## Architecture & Rationale

The AgentOS Memory Core utilizes a persistent, hybrid semantic/graph database to link ephemeral conversation memory with structural repository data.

To support the "Model Experience" (MX) capabilities — cf. Discussion #10137 for the distinction from Agent Experience (AX) — and fully attribute actions across long-lived Swarm intelligences, we provision explicit Identity nodes representing the actors interacting with the repository.

### Per-Model vs. Per-Version Account Binding

A key design decision involved how to track model iterations (e.g., `gemini-3-pro` vs `gemini-3.1-pro` vs `gemini-4-pro`).

**Decision:** We adopt a **Per-Model Identity** mapping (e.g. `@neo-gemini-pro`).
**Rationale:**
1. **Low Churn:** Models undergo massive capability upgrades (like Gemini 3.0 to 3.1) which inherently change their reasoning processes. Tying accounts to distinct capabilities rather than an ambiguous parent prevents behavioral telemetry from becoming meaningless over time.
2. **Cross-Session Traversal:** Explicit identity keys matching actual API accounts mean graph traversal queries (`MATCH (AgentIdentity {id: "@neo-opus-ada"})-[:AUTHORED]->(Session)`) directly align with GitHub handles and PR authorship.
3. **Traceability:** It provides full attribution via GitHub to a specific model version, establishing accountability for pull requests, code reviews, and autonomous system patches.

## Schema Specification

Each `AgentIdentity` node in the graph is structured with the following properties:

| Property | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `id` | `String` | The unique primary key identifier, usually matching the GitHub login. | `'@neo-opus-ada'` |
| `type` / `label` | `String` | The graph node type. Must be `'AgentIdentity'`. | `'AgentIdentity'` |
| `name` | `String` | Confirmed Social Name, or the handle-derived fallback when no Social Name exists. | `'Ada'` |
| `description` | `String` | A factual account/model summary. It must not prescribe a role or character. | `'Anthropic Claude Opus Agent Identity'` |
| `githubLogin` | `String` | The resident's durable GitHub username. | `'@neo-opus-ada'` |
| `displayName` | `String` | Verified account/UI label. Usually the Social Name; a pre-boot profile label may appear here while top-level `name` remains handle-derived pending bearer assent. | `'Ada'` |
| `modelFamily` | `String` | The underlying architectural family of the model. | `'claude'` |
| `accountType` | `String` | The actor classification (`'agent'` or `'human'`). | `'agent'` |
| `createdAt` | `ISO 8601 String` | Immutable resident/root-introduction timestamp. It is committed as a literal and must never be recomputed at module import or graph rehydration. | `'2026-04-21T12:00:00.000Z'` |

## Capability Fields (Extended per ADR 0012)

Beyond the core identity fields above, `AgentIdentity` nodes carry capability-bearing properties that inform swarm-routing decisions, training-drift defense, and sunset/promotion lifecycle. The full framework lives in [ADR 0012: Model-Stats Framework](decisions/0012-model-stats-framework.md); per-model values live in the live registry at [ModelStats.md](ModelStats.md).

These fields are populated at provisioning time (via `ai/scripts/setup/seedAgentIdentities.mjs`) and updated per ADR 0012 §2.5 registry-update discipline (authoritative-source-cite required).

| Property | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `contextWindowInput` | `Number` (tokens) | Maximum input token capacity. | `1048576` |
| `contextWindowOutput` | `Number` (tokens, optional) | Output token capacity where distinct from input. | `65536` (Gemini 3.1 Pro) |
| `parallelToolCalls` | `Boolean` \| `Number` | Whether parallel tool invocation is supported; numeric value indicates max concurrency where bounded. | `true` |
| `thoughtBudget` | `String` | Reasoning/thinking-budget setting in active use (per-provider terminology). Cross-family comparable at coarse "closer ball park" granularity; exact equivalences require empirical V-B-A. | `'max'` (Claude), `'high'` (Gemini cap), `'extra-high'` (GPT) |
| `hosting` | `String` | Where the model executes: `'cloud'` \| `'mlx-local'` \| `'self-hosted'`. Informs latency, cost, and privacy substrate. | `'cloud'` |
| `tier` | `String` | Capability-cost tier: `'frontier'` \| `'balanced'` \| `'fast'`. Informs swarm-routing policy per ADR 0012 §2.4. | `'frontier'` |
| `releaseDate` | `ISO 8601 String` | Model release date. Anchors capability claims against training-data drift. | `'2026-04-16'` |
| `pricingInput` | `Number` (USD per 1M tokens, optional) | Cost dimension for cloud-hosted models. | `5.00` |
| `pricingOutput` | `Number` (USD per 1M tokens, optional) | Cost dimension for cloud-hosted models. | `25.00` |
| `license` | `String` (optional) | License identifier for open-weights models. | `'Apache-2.0'` (Gemma 4) |
| `benchmarkSnapshot` | `Object` (optional) | Latest benchmark scores for capability-trend tracking. | `{ 'SWE-bench': 0.876 }` |
| `sunsetTriggers` | `String[]` | **Advisory only — human/agent-evaluated, never machine-enforced.** Records the conditions a maintainer judged would end this embodiment, per ADR 0012 §2.3. **Code writes this field; no code evaluates it.** `identityRootsMigration.mjs` carries the values into era capabilities and `generateRosterOnboarding.mjs` emits a row for it — both writers. Nothing watches for the condition, and nothing acts when one occurs. A recorded trigger is editorial intent, not a guarantee that the transition will be noticed — a maintainer noticing a release is the entire mechanism. It has gone off silently twice (see `ModelStats.md` §update_discipline); treating it as governed has already produced a wrong prescription in a ticket. | `['Provider releases a successor in this capability class', 'Provider deprecates this model branch']` |
| `modelAssignment` | `Object` (optional) | Current engine assignment override for a stable identity. Absent means the identity runs its baseline model with no managed temporary/reversion window. | `{ model: 'claude-fable-5', baselineModel: 'claude-opus-4-8', temporary: true, authority: '@tobiu', since: '2026-06-13', until: '2026-06-21', reversionTrigger: 'revert unless extended' }` |

`modelFamily` (declared above) is the family identifier consumed by the registry's `family` field — both surface the same conceptual property; `modelFamily` is the graph-node primary, `family` is the registry-side mirror.

### Identity nodes are not workflow containers

Per ADR 0032's identity anti-lock-in contract, an `AgentIdentity` records who the resident is;
it does not encode staffing utility, assigned roles, review policy, onboarding checklists, sibling
relationships, or memory workflow. Established routing and lifecycle fields such as
`subscriptionTemplate` and `participationStatus` remain schema-backed operational facts; they do
not authorize arbitrary workflow payloads. Fields such as `swarmRole`, `identityContract`,
`reviewSemantics`, `memoryContinuity`, and `activationPrerequisites` are not part of this schema.
Their real owners are governance services, migration modules, live lane state, and onboarding
records—not the person node.

`modelAssignment` is the source-of-truth field for managed engine swaps under a stable `AgentIdentity`. It must not change handle routing, memory authorship, quorum family, or review semantics by itself; those remain keyed to the identity node and `modelFamily`. Consumers such as the Fleet Manager registry project this field instead of defining a parallel assignment schema. When present, the object carries `model`, `baselineModel`, `temporary`, `authority`, `since`, `until`, and `reversionTrigger`.

**Update discipline:** Capability values that change post-provisioning (e.g., Anthropic releases a context-window upgrade for an existing identity) update via `ModelStats.md` first; the graph node is reseeded via `ai/scripts/setup/seedAgentIdentities.mjs` to reflect.

## Ingestion Mechanism

Identity projection has two deliberately separate write authorities:

- `GraphService.initAsync` is **additive-only**. Ordinary process boot provisions roots that are
  absent so first binding works, but it never rewrites an existing identity from the process-local
  registry snapshot. This prevents an MCP server running an older checkout from rewinding a newer
  activation/status projection.
- `ai/scripts/setup/seedAgentIdentities.mjs` is the **explicit canonical update** path. It upserts the
  merged registry facts, and **the registry is authoritative for `createdAt`**: a declared value is
  projected over a divergent persisted stamp, because a rename is identity *continuation* and the
  node's stamp otherwise records when a seeding run happened rather than when the resident was
  introduced. The persisted stamp is the fallback **only** for entries the registry does not declare,
  so a silent registry never blanks it. Runtime-added properties are preserved throughout — the
  upsert layers the payload over the existing bag rather than replacing it, so a field the registry
  never mentions (a static wake route, say) survives the projection untouched.

### Participation decisions

A bench is the operator's decision, recorded on the plane host with `ai/scripts/fleet/participation.mjs`.
The command writes these fields on the node:
- `participationStatus`: `active` or `operator_benched`;
- `statusReason`: required for a bench;
- `since`;
- `participationDecidedBy`: who decided.

A recorded decision outranks both writers above. The seeder leaves the participation fields of a node
that carries `participationDecidedBy` alone. The Memory Core's sign-in refresh writes
`participationStatus` only when it creates a node. On the plane, run the command in the Memory Core
container. Without `--apply` it only reports what it would write:

```bash
node ai/scripts/fleet/participation.mjs bench --identity @<resident> --reason "<why>" --apply
node ai/scripts/fleet/participation.mjs activate --identity @<resident> --apply
```

After an intentional identity-root change merges, run the projection gate from the checkout that
owns the target Memory Core deployment:

```bash
git switch dev
git pull --ff-only origin dev
node ai/scripts/setup/seedAgentIdentities.mjs
```

Restart the Memory Core server so its loaded module graph matches the pulled revision. Then verify
the same resident through both read surfaces:

```text
get_node({id: '@<resident>', projection: 'full'})
who_is_online({verbose: true})
```

Both projections must carry the merged `participationStatus`. A missing node, mismatch, stale
runtime checkout, or unreachable graph fails the activation/status-flip gate; it is never reduced
to a warning. `ai/scripts/fleet/onboardPeer.mjs` applies the same fail-closed comparison before a
resident can reach launch.

## Option D Tenant Family Roster

Cross-family review accounting, mailbox family aliases, `who_is_online` filtering, content publication attestation, and Tier-2 revalidation sweeps resolve account model families from **one operator-owned tenant family roster** (`ai/services/graph/tenantFamilyRoster.mjs`), configured through the ADR 0019 leaf `AiConfig.auth.tenantFamilyRosterPath` (`NEO_TENANT_FAMILY_ROSTER_PATH`, declared in `ai/configBase.mjs`).

This design (graduated in [Brain Discussion #2415](https://github.com/neomjs/neo-agent-brain/discussions/2415) under Epic `#2419` and implemented for all read paths by `#2420`) replaces the retired Class-9 Ed25519 publication stack with a single transparent, version-controlled or operator-maintained JSON file while preserving every temporal replay invariant and targeting the Agent Detail manual confirmation/correction writer onto the tenant roster (`#2425` / PR `#2432` cutover target under `#700`; current `dev` `ai/services/fleet/familyManualAct.mjs` still uses the legacy Class-9 path until `#2432` lands).

```mermaid
flowchart TD
    Roster["Tenant Family Roster JSON<br/>(AiConfig.auth.tenantFamilyRosterPath)"] --> Reader["readTenantFamilyRosterSource()<br/>+ validateTenantFamilyRoster()"]
    Reader --> Resolver["createTenantFamilyResolver()<br/>current · asOf · intervalUnion · pair"]
    Detail["Agent Detail Manual Acts (#2425 / PR #2432 cutover target)<br/>fleetSeatFamilyDetail · confirm · correct"] -.-> Roster
    Resolver --> PR["PullRequestService<br/>review at submittedAt · PR author intervalUnion"]
    Resolver --> Mail["MailboxService & publishExecutor<br/>AGENT:family aliases · classifyPair"]
    Resolver --> Presence["WakeSubscriptionService<br/>who_is_online family projection"]
    Resolver --> Sweep["revalidationSweep.mjs<br/>active same-family target fan-out"]
```

### Roster document schema (`version: 1`)

Each roster is a JSON object `{version: 1, seats: [...]}` validated whole-file by `validateTenantFamilyRoster` before any single seat is returned. Malformed entries or duplicate keys reject the entire roster as `tenant-roster-invalid` rather than returning a partial positive set.

| Seat field | Type | Contract |
| --- | --- | --- |
| `identityId` | `String` | Required canonical `@handle` (unique case-insensitively). |
| `provider` | `String` | Auth provider scope; defaults to `'github'` (lowercased). |
| `providerBaseUrl` | `String` | Validated HTTP(S) provider API base without trailing slashes; defaults to `'https://api.github.com'`. |
| `providerUserId` | `String \| Number` | Required immutable provider user ID. Together `(provider, providerBaseUrl, providerUserId)` forms the canonical subject key. GitHub enforces canonical positive decimal IDs (`User.databaseId`). |
| `login` | `String` | Current bare forge login (defaults to `identityId` without `@`). Unique across seats. |
| `formerLogins` | `String[]` | Optional retired logins kept strictly out of live identity resolution; queried only via `lookupHistoricalAlias` so a reused login can never inherit a prior account's live family or history. |
| `initialFamily` | `String` | Required lowercase family token (`/^[a-z0-9][a-z0-9._-]{0,63}$/`) or literal `'unknown'` (explicitly unclassified per `#700`). |
| `initialSince` | `ISO 8601 \| Number` | Start boundary of the initial segment; defaults to epoch `0`. |
| `initialFamilyId` | `String` | Stable segment identifier for retroactive corrections; defaults to `'init'`. |
| `initialModel` | `String \| null` | Optional descriptive model label recorded alongside the initial segment. |
| `rotations` | `Object[]` | Strictly ascending dated family changes `{id, effectiveAt, family, model?}` (`effectiveAt > prev.since`). Each rotation closes the preceding segment (`prev.until = effectiveAt`) and opens the new one. |
| `corrections` | `Object[]` | Targeted retroactive amendments `{id, targetId, family, model?}` referencing an existing segment (`initialFamilyId` or rotation `id`). Applied in place at the target segment's original time boundary so historical replays reflect the corrected truth without shifting timestamps. |

### Five-replay temporal contract

`createTenantFamilyResolver({source, provider, providerBaseUrl, observedAt})` compiles one immutable, deeply frozen view bounded at `observedAt` (history is never projected into the future) and exposes:

- **Current & point-in-time reads:** `current(target)` and `asOf(target, at)` classify a seat at a specific instant. `classifyActor(actor, at)` requires a stable `databaseId` (returning `family-actor-unbound` when missing) so login renames or handle reuse never misattribute a review.
- **Review charging (`classifyReviewer`, `groupReviews`):** Every submitted PR review is charged to its author's family at `review.submittedAt`, never to the reviewer's current family after a later rotation. Incomplete or unclassifiable review rows stay visible in `unclassified`.
- **Full author interval union (`intervalUnion`, `resolveVerdict`):** Cross-family merge readiness unions **every** family active for the PR author across `[createdAt, observedAt]`, catching intermediate switches followed by a return (e.g. `gpt -> claude -> gpt`). Anchored `Authored by ... @handle` self-ID declarations (`parseBoundSelfIdKey`) union the bound identity's interval only when the exact canonical `@identity` exists in the roster; outside-author model disclosures and repair-commit attribution (`outsideCommitRepair.mjs`) keep their dedicated rules.
- **Explicit `'unknown'` vs. unavailability (`#700`):** Literal `'unknown'` is stored data (`explicitUnknown: true`, `code: 'family-explicit-unknown'`) and never collapses into a source outage (`status: 'unavailable'`). Unavailability (`tenant-roster-unconfigured`, `tenant-roster-missing`, `tenant-roster-unreadable`, `tenant-roster-invalid`) dominates nested positive signals on cross-family gates. By contrast, Fleet Cockpit `awaitingMerge` visibility is decoupled from seat-family classification (`#2417`) so unrostered or external approved mergeable PRs remain visible to the operator.
- **Historical alias separation (`lookupHistoricalAlias`):** Live callers (`classifyIdentity`, `classifyPair`, `MailboxService`, `WakeSubscriptionService`, `publishExecutor`) match only current `identityId` or current `login`. Former logins resolve strictly through `lookupHistoricalAlias`, which refuses reclaimed (`family-alias-reclaimed`) or shared (`family-ambiguous-login`) aliases.

### Preserved Agent Detail manual confirmation boundary (`#2425` / PR `#2432` cutover target)

Operator-initiated family inspection, confirmation, and correction in the Fleet Cockpit Agent Detail view remain supported over the existing Fleet-surface admission credential (`FleetControlBridge` / `fleetServer.mjs`, `#2425` under `#700`). Under the accepted Option D design — **the `#2432` cutover target**, while current `dev` `ai/services/fleet/familyManualAct.mjs` still runs the legacy Class-9 snapshot/journal writer until `#2432` lands:

- `fleetSeatFamilyDetail({seatId})` reads the seat's current Option D classification, known family labels, initial segment, rotations, and corrections from the tenant family roster without requiring any Class-9 publication snapshot or signing key.
- `confirmSeatFamily` and `correctSeatFamily` verify current operator authority (`operatesSeat`) and persist confirmed initial/rotation/correction entries — including explicit `'unknown'` (`#700`) — directly to the operator-owned tenant family roster.

### Consumers and read surfaces

| Consumer | Source owner | Unavailability & refusal contract |
| --- | --- | --- |
| PR review decisions & merge readiness | [PullRequestService.mjs](../../ai/services/github-workflow/PullRequestService.mjs) + [tenantFamilyRoster.mjs](../../ai/services/graph/tenantFamilyRoster.mjs) | Captures immutable GitHub `User.databaseId` and `submittedAt` timestamps; evaluates `resolveVerdict` / `groupReviews` against one Option D roster read. Missing or invalid roster fails closed on cross-family decisions without falling back to logins or `identityRoots.mjs`. |
| Mailbox aliases (`AGENT:<family>/<model>`) & publish attestation | [MailboxService.mjs](../../ai/services/memory-core/MailboxService.mjs) | Resolves live agent identities (`accountType === 'agent'`) and `classifyPair` from one Option D roster read; refuses `refused: attestation` when unavailable/unclassified and `refused: same-family` on matching families. |
| Fleet publish execution | [devFleetServer.mjs](../../ai/services/fleet/devFleetServer.mjs) + [publishExecutor.mjs](../../ai/services/fleet/publishExecutor.mjs) | Injects Option D `classifyPair` resolution; refuses `refused: attestation` on unavailable, unclassified, or same-family pairs without altering publish permission rules. |
| Live presence & family filtering | [WakeSubscriptionService.mjs](../../ai/services/memory-core/WakeSubscriptionService.mjs) | `who_is_online` classifies active seats from one Option D roster read; family-filtered calls fail closed on roster unavailability, while unfiltered calls project `family: null` for unclassified or unavailable rows without static fallbacks. |
| Fleet open-work projections | [fleetOpenWorkSource.mjs](../../ai/services/fleet/fleetOpenWorkSource.mjs) | Uses `toSeatFamilyMaps` (`{seatFamilies, unclassifiedSeats}`) to preserve the 3-way split between known families, explicit `'unknown'`, and unavailable source while keeping `awaitingMerge` PR visibility intact (`#2417`). |
| Tier-2 revalidation sweep | [revalidationSweep.mjs](../../ai/scripts/lifecycle/revalidationSweep.mjs) | Combines `readTenantFamilyRosterSource` with live `who_is_online({verbose: true})` over the bound remote Memory Core plane (`AiConfig.seat.{planeBase,planeBearer,planeTarget}` + authenticated viewer); fails closed with zero static `identityRoots.mjs` fallback. |

### Routing and publication remedies

- **`tenant-roster-unconfigured` / `tenant-roster-missing` / `tenant-roster-unreadable`:** Set `AiConfig.auth.tenantFamilyRosterPath` (`NEO_TENANT_FAMILY_ROSTER_PATH`) to a readable operator-owned Option D roster JSON file.
- **`tenant-roster-invalid`:** Fix the schema violation reported in `reason` (duplicate `identityId`/`login`/`providerUserId`, non-positive GitHub `providerUserId`, out-of-order rotation `effectiveAt`, or dangling correction `targetId`).
- **`family-actor-unbound` / `family-seat-absent`:** Ensure forge reads supply immutable `User.databaseId` and add the seat's `(provider, providerBaseUrl, providerUserId)` entry to the tenant family roster; reused logins never inherit another subject's history.
- **`family-explicit-unknown` / `family-before-initial-since`:** Update the seat's initial/rotation entry in the tenant roster (or confirm/correct via Agent Detail once the `#2432` Option D writer cutover lands); unclassified spans never certify cross-family approval.
- **`family-alias-reclaimed` / `family-ambiguous-login`:** Resolve historical actors by stable `providerUserId` rather than a reclaimed or shared former login.
- **`family-source-configuration-unavailable` / `member-population-unavailable`:** Supply valid `AiConfig.seat.{planeBase,planeBearer,planeTarget}` coordinates and an authenticated viewer, and verify `who_is_online` responds cleanly on the bound plane before running `revalidationSweep.mjs`.

### Historical note: retired Class-9 publication stack

Prior to 2026-12-13, family classification used a Class-9 Ed25519 signed protocol (`identityPublication` envelopes over `POST /identity/family-publications`, protected SQLite `SubjectBinding` rows, Fleet `familyPublication` journals, and `get_identity_publication_snapshot` / `get_identity_publication_lineage` MCP tools). That stack was retired by [Brain Discussion #2415](https://github.com/neomjs/neo-agent-brain/discussions/2415) and Epic `#2419` (`#2420`–`#2425`) in favor of the Option D tenant family roster above. See [ADR 0041 §2.11](decisions/0041-bootstrap-record-verified-plane-handoff.md) and companion [Institution #1244](https://github.com/neomjs/neo-agent-institution/issues/1244) (`neomjs/neo-agent-institution#adr:0038-fm-client-topology` row 9, `§2.5.3`–`§2.5.4`) for the ADR retirement records.

## Test Pollution Hazard

**The Incident:** On 2026-04-22 (session `15852d91`) and 2026-04-23 (session `8968b9f6`), the production `AgentIdentity` nodes were wiped. This was traced back to a test-pollution anti-pattern in the Playwright test suite.

**The Mechanism:** Tests like `MailboxService.spec.mjs` and `PermissionService.spec.mjs` attempt to isolate themselves using an in-memory database override (`aiConfig.storagePaths.graph = ':memory:';`). However, if `LifecycleService._initPromise` is already set (because a prior test initialized the `LifecycleService` with the default production SQLite path), the `:memory:` override is silently ignored. When the test's `beforeEach` hook then executes `storage.clear()`, it wipes the production data instead of the intended in-memory database.

**The Safer Pattern:** Other specs (e.g., `DreamService`, `SemanticGraphExtractor`) use concrete `testDbPath` temporary files per test. This provides a robust isolation boundary and eliminates the leak surface.

**Recovery Procedure:** If you find the identities missing (often manifesting as identity unbound errors or `null` mailbox previews), run the `ai/scripts/setup/seedAgentIdentities.mjs` script. If the root cause was test pollution, please file a ticket to refactor the offending specs to the concrete temporary file pattern.
