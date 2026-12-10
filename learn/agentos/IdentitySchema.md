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

## Pure family protocol and projection

Family operations need stable bytes across signatures and retries, and complete history when a reader
classifies an account. These modules validate or derive a supplied value without reading credentials,
writing storage or selecting a running seat. Their caller still establishes source authority,
completeness, plane binding and admission in the owning transaction.

| Boundary | Source owner | Result |
| --- | --- | --- |
| Deterministic JSON | [canonicalJson.mjs](../../ai/services/shared/canonicalJson.mjs) | A detached ordered value, or strict serialization that refuses unsupported JSON data before it disappears. |
| Stable record identities | [identityPublicationKeys.mjs](../../ai/services/shared/identityPublicationKeys.mjs) | Domain-separated keys bound to plane, provider/API-base/stable-user ID and the applicable incarnation or logical operation. Login changes do not rename membership. |
| Closed logical operations | [identityPublicationOperation.mjs](../../ai/services/shared/identityPublicationOperation.mjs) | A frozen validated operation and delivery-independent digest, or a field-addressed refusal. |
| Signed delivery | [identityPublicationSignature.mjs](../../ai/services/shared/identityPublicationSignature.mjs) | An authenticated immutable envelope, or refusal. Authentication does not admit its operation. |
| Exact family vocabulary | [identityPublicationVocabulary.mjs](../../ai/services/memory-core/helpers/identityPublicationVocabulary.mjs) | Introduction-intent and collision checks over the complete caller-supplied catalog, retaining exact labels. |
| Founding input | [identityFoundingSeed.mjs](../../ai/graph/identityFoundingSeed.mjs) | A complete provider-bound payload and content digest from explicit source inputs; a matching digest establishes content consistency. |
| Temporal account families | [identityFamilyProjection.mjs](../../ai/graph/identityFamilyProjection.mjs) | Membership and effective family intervals, point reads and complete author-window unions from one supplied source revision. |

The fixed v1 profile defines six operation shapes: `baseline`, `bind`, `retire`, `rekey`, `confirm` and `correct`.
The complete baseline supports 128 bindings within a derived 588,887-byte compact carrier limit.
An excess binding refuses the whole input and reports its index, available seat identity, count,
limit and remedy. An empty array is explicit input; the validator does not establish that a live
census is empty or complete.

The signed carrier binds its purpose, audience, stable issuer, key ID, delivery times and complete
operation using Ed25519 and the `neo.identity-family-publication.v1` domain followed by one zero byte.
The caller supplies current trust and the shared-clock reading. Validity is exactly 300,000 ms with
`issuedAt <= now < expiresAt`; re-signing preserves logical operation identity while rechecking trust
and time. The [credential and membership decision](https://github.com/neomjs/neo-agent-institution/blob/dev/learn/agentos/decisions/0038-fm-client-topology.md)
owns the service, custody and recovery requirements beyond this pure boundary.

Family comparison derives a collision key using NFKC, removal of JavaScript whitespace,
lower/upper/lower case conversion and NFKC again. Exact labels remain unchanged; control/format
characters and empty keys refuse. Cross-script visual confusables remain distinct. The literal
family `unknown` is data; unavailable, unconfirmed, empty and ambiguous results are separate states.

The temporal reader validates the complete retained payload before selecting a subject. Corrections
apply at the target declaration's original admission boundary. A consistent founding family governs
until the earliest corrected different-family declaration, including retired incarnations; a
correction may move or remove that cutoff. Conflicting founders remain ambiguous until the first
admitted declaration at its original admission time, then the admitted aggregate governs, including
its unconfirmed or ambiguous states. All founding rows and membership diagnostics remain visible.
`familiesDuring` includes every overlapping family and refuses an unclassified span without returning
a partial positive set.

The retained founding residual is an undeclared different-family seat on a rostered identity: the
effective family remains the founding family while the membership view reports `unconfirmed-seat`.
An observed case where that seat passes the cross-family gate reopens the founding-precedence policy.
The projection preserves the missing-declaration evidence and does not infer the seat's family.

The publication helper re-exports the shared deterministic canonicalizer. Ordinary publication bytes,
field projection, scheduling and read-back APIs retain their contracts. Own `__proto__` keys remain
data in raw canonicalized objects; `computePublishRevisionDigest` continues projecting media onto its
declared fields first. The strict serializer is the separate entry point for signed protocol data.

## Physical family source

[GraphService](../../ai/services/memory-core/GraphService.mjs) exposes typed owners over its mounted
SQLite connection. Trusted composition supplies the public boot descriptor and independently resolved
`{planeId, dataRoot}`; ordinary graph properties cannot grant admission authority.

| Method | Physical contract |
| --- | --- |
| `consumeIdentityPublicationBoot(bootText, target)` | Reserve the original attempt, then bind its public key once. |
| `installIdentityFoundingSource(options)` | Install the complete founding payload with its original source reference and lineage provenance. |
| `admitIdentityPublication(token, options)` | Verify the original signed bytes and atomically commit the operation, counters and receipt. |
| `readIdentityPublicationSnapshot(options)` | Read complete founding and admitted populations in one SQLite snapshot. |
| `readIdentityPublicationLineage(bootText, target)` | Observe retained lineage without reserving or repairing it. |
| `fenceIdentityPublication({db, operation, source})` | Fence the service's exact live mutation connection; never clear its fence. |

First installation has an explicit order:

1. Consume the reservation with `trust: null`, then bind matching public trust to that same attempt.
2. Install a reviewed, complete founding seed, including an explicitly empty seed when appropriate.
   At first install, lineage must be the only protected node and no protected edge may exist.
3. Admit the complete signed baseline, including an explicit empty binding set. Until then, the
   snapshot reports `membership-unknown`; founding data alone does not establish a membership census.

The [founding owner](../../ai/services/memory-core/helpers/identityFoundingStorage.mjs) treats complete
seed content as immutable installation identity. An identical-content retry retains the original
`sourceRevision`, `installedAt`, `issuer` and `lineageHead`, even when supplied a newer source reference.
Changed content returns `founding-source-conflict` with `reviewed-reconciliation`; missing founding
source amid protected history returns `founding-history-unreconciled` rather than reseeding it.
New installations and admission attempts sample their clocks under serialization and reject values
outside the nonnegative safe-integer and finite `Date` range.

The [snapshot owner](../../ai/services/memory-core/helpers/identityPublicationAdmission.mjs) returns a
detached, deeply frozen `snapshot` with these separate coordinates:

| Field | Meaning |
| --- | --- |
| `revision`, `baselineSince` | Admitted plane revision and the baseline's original admission time. |
| `founding`, `foundingRevision`, `foundingProvenance` | Complete retained compiler payload, its own revision, and original installation provenance. |
| `counts` | `subjects` counts the founding/admitted union; `admittedSubjects` counts the persisted admitted subjects. `memberships`, `declarations` and `corrections` count retained history. |
| `subjects` | Stable provider tuples, per-subject counters, binding incarnations and complete temporal `source` arrays. Founding-only subjects have zero counters and empty binding/history arrays. |

Beside `snapshot` and `publicationObservation`, `readIdentityPublicationSnapshot` projects the
protected `SubjectBinding` rows (`subjectBindings`: `{identityId, subject, formerBaseUrls}`) inside
the same physical SQLite transaction. Routing and publication consumers join graph `AgentIdentity`
ids solely through that protected relation (never through mutable logins, `founding.entries[].identityKey`,
`currentSeatId`, `identityRoots.mjs` or flat `modelFamily`/`family` properties); a corrupt `SubjectBinding`
row fails closed as `subject-binding-unavailable`.

Consumers compose each subject's `source` with the same response's `founding` through
`buildSubjectFamilyProjection`. The reader validates every protected row before returning any subject;
this node-based protocol refuses unexpected protected edges. Missing or malformed history, mismatched
lineage/target, unavailable current trust and existing caller transactions produce explicit refusal,
never a smaller positive set. A retained receipt makes an identical signed retry idempotent after
current trust and delivery validity checks; reusing its operation ID for different content conflicts.
Successful mutations synchronize caches from committed GraphLog rows; a later cache error does not
undo the physical commit.

[Publication fences](../../ai/services/memory-core/helpers/identityPublicationFence.mjs) live outside
Nodes/Edges and retain their first cause. Live imports fence before their first mutation; replacement
fences and deletes share a transaction, while a committed merge fence survives later import failure.
Fenced reads/admissions require separately admitted recovery; neither graph rows, ordinary boot nor
the schema-wipe flag clears that boundary.
[Raw migration preservation](../../ai/graph/identityPublicationProtection.mjs) captures protected rows
and required historical endpoints before mutation and checks their bytes again before commit.
`runWithIdentityPublicationPreserved` rolls back the whole migration and its GraphLog effects on a
mismatch; ordinary identity convergence cannot rewrite or cascade away protected history.
Every new raw Nodes/Edges writer must either prove that its namespace cannot reach protected rows,
incident edges or historical endpoints, or use this preservation boundary.

### Memory Core service composition

[IdentityPublicationService](../../ai/services/memory-core/IdentityPublicationService.mjs) binds those
physical methods to one configured MC boot generation. After custom configuration loads, the server
validates the public descriptor against its own resolved plane identity and root. The supported
provisioned profile is Streamable HTTP with the standard GitHub-PAT authentication composition;
unsupported custom/proxy or stdio profiles fail before storage consumption. Unprovisioned servers
keep their ordinary startup behavior.

Two atomic canonical-JSON configuration leaves supply trusted inputs:

| MC input | Purpose |
| --- | --- |
| `identityPublicationBoot` / `NEO_IDENTITY_PUBLICATION_BOOT` | The public reservation and trust descriptor validated by the [boot compiler](../../ai/services/memory-core/helpers/identityPublicationBoot.mjs). Null is unprovisioned; `trust: null` reserves without a signing key. |
| `identityPublicationFounding` / `NEO_IDENTITY_PUBLICATION_FOUNDING` | `{sourceRevision, seed}`, where `seed` is the complete validated founding compiler payload. After bound lineage, boot invokes the existing immutable installer. Null installs nothing and never falls back to the current roster. |

The trusted host provisioning composition supplies these inputs; the ordinary MCP caller cannot.
Neither leaf contains a private key. A changed founding payload refuses as `founding-source-conflict`;
an exact retry retains its original installation provenance. A failed boot consumption keeps
publication and snapshot reads unavailable, while the read-only lineage witness remains available
for reconciliation. Graph failures do not remove the server's WAL-local tools.

Setup's class 9 writes the founding line beside BOOT from its first carrier write, so a resumed run
keeps its input, and every later rewrite preserves a valid line. The input is the operator's reviewed
file (`--identity-founding <file>`), else the line the carrier holds, else the empty seed on a plane
setup itself creates. Only the measured absence of the plane's primary store volume proves that: a
stopped plane keeps its volume and answers no lineage. Any other plane refuses
`founding-input-required` before writing, and a seed other than the installed one refuses
`founding-source-conflict`, because the install is one-way.
Compose passes the line with a `:-null` default. Class 9 completes when the snapshot shows the input's
founding digest and—for non-empty founding seeds—after taking `#1814`'s read-only `inventory` prerequisite
inside `mc-server` via `ai/scripts/maintenance/subjectBindings.mjs inventory|seed --configured-graph --plane-id <id> --data-root <root>`
(resolving the effective graph path through Memory Core's in-container provider without re-deriving a default
filename), seeding free singleton `SubjectBinding` rows only when needed (no-write retry when already bound,
distinct `partial`/`blocked`/`refused`/`unavailable` outcomes when `held`, `unresolved`, or `refused` rows
remain), and proving exact singleton binding coverage on a fresh qualified read (leaving `SubjectBindingActivation`
untouched). Until the Fleet publisher admits a baseline that digest is all the snapshot shows, so an installed
founding never means restored reviews. A plane its operator composes by hand gets the same trust and founding
subject bindings through `firstRun.mjs --publication-only`, which changes only the carrier's publication keys
and recomposes through the running plane's own compose files.

[AuthService](../../ai/mcp/server/shared/services/AuthService.mjs) owns
`POST /identity/family-publications`, after the common host/origin/CORS guards and before ordinary
bearer middleware. Its fixed vendor-media parser admits the complete bounded compact carrier without
changing the ordinary JSON limit. It checks the boot trust, then passes the **original signed bytes**
to the physical owner, which rechecks consumed trust, the restore fence and delivery time inside its
transaction. An earlier authentication result is not publication authority.

The registered read operations are `get_identity_publication_snapshot` and
`get_identity_publication_lineage`. They take no target, clock or trust arguments and bypass the
embedding health gate because their source is the protected SQLite owner. The snapshot carries the
admission revision and the founding digest/provenance as distinct coordinates; the founding digest
does not claim to hash all admitted history. Lineage reports the original attempt, issuer and consumed
fingerprint without provisioning or repairing state.

### Publisher observations

`get_identity_publication_snapshot` accepts an optional canonical `operationId` selector. Its
`publicationObservation` is read in the same protected transaction as the family snapshot: target,
publication revision, baseline presence, consumed lineage, founding revision/digest and the selected
original receipt. An unselected read reports `not-requested`; a complete read without that operation
reports `not-found`; a found operation carries its stored logical digest and exact original result.

Before the baseline, a complete lineage-and-founding-only census can report `baseline: absent` at
revision zero. Family state still returns `unavailable` / `membership-unknown`. Missing founding,
orphan records or edges, incomplete receipts, a restore fence or an unreadable transaction supply no
positive observation. Generic unavailability is never an absence certificate.

The bound client's `readPublicationObservation({operationId, expectedLineage})` uses the existing
registered read. It captures the independently held lineage before asynchronous proof, validates the
exact target and lineage, and checks the observation against any accompanying family snapshot. Its
ordinary `readSnapshot()` retains the family contract and stays unavailable before a baseline.

The publisher compares the returned digest with its retained canonical intent before accepting a
recovered receipt. A baseline-absent or not-found observation does not replace intact original-run
history, a complete Fleet census, or fresh authority to issue/re-sign. Expired delivery and lost
authority therefore need no signing bypass to read an already-accepted result. A lineage mismatch
requires original-run reconciliation; malformed or fenced evidence follows the source remedies below.

The [physical-owner controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/memory-core/helpers/identityPublicationAdmission.spec.mjs)
retain the rejected reconstruction strategy: different baseline operation IDs, and different valid
confirmation reason bytes, can yield identical family projections but different receipt identities or
digests. The tests exercise the complete census and WAL read boundary; the
[registered composition](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/mcp/server/memory-core/IdentityPublicationComposition.spec.mjs)
recovers the original receipt after the signed HTTP carrier expires. These disposable source witnesses
do not establish live provisioning or installed publisher acceptance.

`publication-not-provisioned` calls for the trusted provisioning path; `publication-trust-unavailable`
means the reservation has not consumed its matching public trust. `membership-unknown` requires the
publisher's complete admitted baseline. `founding-source-conflict` requires reviewed reconciliation,
and `publication-restore-fenced` requires the separately admitted recovery path, which ordinary
setup and retry cannot provide. Unknown or corrupt storage is unavailable, not a promise that a retry
will repair it. These source contracts and their fixtures do not establish installed acceptance.

## Review consumers

[PullRequestService](../../ai/services/github-workflow/PullRequestService.mjs) acquires original
GitHub `User.databaseId` values and timestamps through a captured
[GraphqlService operation](../../ai/services/github-workflow/GraphqlService.mjs). Its token and
GraphQL/REST endpoint pair stay fixed through retries and review creation. The API base is part of
the subject key; an opaque GraphQL node id, a login or a cached viewer cannot replace the stable id.
Missing actor fields and partially injected acquisitions refuse before a decision.

Each decision reads one complete qualified family snapshot. The
[admitted resolver](../../ai/services/graph/admittedFamilyResolution.mjs) classifies submitted reviews
at `submittedAt`, including prior-head and repair re-entry accounting. For readiness it unions every
author family from PR creation through the observation, including an intermediate switch followed
by a return. An unclassified author span remains uncertifiable. An unclassified approval supplies no
qualifying family; the literal family `unknown` is still ordinary data.

An anchored literal `@identity` in an `Authored by` line selects a subject only when the protected
founding source binds that exact identity key. A social name, alias, model label or current seat key
does not create that binding. Without it, use the immutable opener; with a distinct bound self-id,
union both subjects' complete author intervals. Outside-author model disclosures retain their separate
policy, including all named families and unread-commit uncertainty.

The GitHub Server passes its own reader into its own dispatch registry and checks the captured viewer
against that reader's MC identity proof. Shared handoff renderers consume qualified results rather
than recomputing from logins. The running MC server uses its boot-owned source; a separate orchestrator
uses an explicitly bound registered client and closes it after the read. Missing plane inputs produce
unavailability. A host observation has no maintainer-bound B-prime certificate. Body-only review
updates preserve their existing transport and do not acquire family history.

The bootstrap environment carries `NEO_SEAT_PLANE_TARGET` as JSON. Its leaf decodes that once into
the atomic `[planeId, dataRoot]` value at `seat.planeTarget`; `null` is unconfigured and `[]` marks
malformed input. Consumers validate the complete tuple. Resolved overlays and runtime overrides use
the tuple, not raw JSON text. Replace or clear the whole value: a partial tuple refuses, while the
Provider's existing object-patch behavior can retain the previous whole tuple rather than retarget it.

Adopting these consumers requires a qualified source for the reviewing seats first. Without it,
managed Request Changes on post-cutover PRs refuses and merge readiness is unavailable; approval
remains unaffected. The provisioning/census witness and each seat's qualified read are the rollout
gate. Source tests cannot substitute for those observations.

For `family-source-configuration-unavailable`, restore the declared remote credential and plane target;
do not borrow the forge token or local data root. For a viewer mismatch, reconcile the owner’s captured
credential bindings. Malformed or fenced sources follow the source remedies above. Unclassified
history needs an authorized correction where its provenance allows one, or a PR created after that
interval; a first confirmation is not backdated. Review history that cannot be classified cannot grant
an extra budget round.

### Consumer regression witnesses

These source-only controls retain the rejected strategies and their next consumer. They prove neither
installed provisioning nor the complete live Fleet census.

| Question and input | Decisive counterexample and disposition | Next consumer |
| --- | --- | --- |
| Can current family charge old reviews? A reviewer switches after an RC. | Current lookup charges the wrong family and rewrites re-entry/head eligibility. Use the original submission time. | [Managed decision controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/github-workflow/PullRequestFamilyDecisions.spec.mjs) |
| Do equal endpoint families certify an author? GPT → Claude → GPT during one PR. | Endpoint-only comparison misses Claude. Use the full interval union. | [Temporal resolver controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/graph/admittedFamilyResolution.spec.mjs) |
| Does a positive nested boolean override unavailable evidence? | Focus printed ready despite an unavailable enclosing verdict. Explicit unavailability now dominates. | [Focus rendering controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/graph/focusV1Section.spec.mjs) |
| Can separate authenticated calls form one decision? Change endpoints and credentials during a retry. | The old retry/read/mutation sequence switched acquisitions. Capture one endpoint pair and credential. | [Operation transport controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/github-workflow/GraphqlService.spec.mjs) |
| Does a missing row mean an empty source? Omit commit messages or supply null/unknown-state review rows. | The old readers could discard them and authorize from the smaller population. Reject incomplete disclosure/history; preserve a truly complete zero-approval population as a known negative. | [Decision controls](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/github-workflow/PullRequestFamilyDecisions.spec.mjs) and temporal resolver controls above |

## Routing and publication consumers

All five routing, presence, revalidation and content-publication consumers resolve current model
families through [`createAdmittedIdentityFamilyResolver`](../../ai/services/graph/admittedFamilyResolution.mjs)
from one coherent qualified observation (`{state: 'available', snapshot, subjectBindings}`):

| Consumer | Resolution surface | Unavailability & refusal contract |
| --- | --- | --- |
| [MailboxService](../../ai/services/memory-core/MailboxService.mjs) family aliases (`AGENT:<family>/<model>`) | Reads one coherent MC observation (`IdentityPublicationService.getIdentityPublicationSnapshot()`) against durable `AgentIdentity` rows (`accountType === 'agent'`). | Fails closed with the named source code when unavailable; preserves exact family vocabulary and zero/multiple-match refusals. |
| [MailboxService](../../ai/services/memory-core/MailboxService.mjs) `requestPublish` & `attestPublishRevision` | Classifies author and reviewer together (`classifyPair`) from one coherent observation on both initial admission and revision attestation. | Refuses `refused: attestation` on unavailable/unbound/unconfirmed/ambiguous/empty history and `refused: same-family` when both resolve to the same admitted family. |
| [WakeSubscriptionService](../../ai/services/memory-core/WakeSubscriptionService.mjs) `who_is_online` | Classifies member `AgentIdentity` rows from one coherent MC observation per call. | Family-filtered calls (`{family}`) throw the named unavailability code instead of returning an empty population; unfiltered calls project `family: null` for unclassified or unavailable rows without falling back to flat fields or `identityRoots.mjs`. |
| [FleetControlBridge](../../ai/services/fleet/FleetControlBridge.mjs) / [publishExecutor](../../ai/services/fleet/publishExecutor.mjs) (`devFleetServer.mjs`) | Injects `createAdmittedPublishFamilyResolver` (`resolvePair`) into `createPublishExecutor`; host mode binds `IdentityPublicationService.getIdentityPublicationSnapshot()`, while untargeted plane mode stays explicitly unavailable (`family-source-configuration-unavailable`). | Refuses `refused: attestation` on unavailable/unclassified/same-family comparisons without altering publish permission rules. |
| [revalidationSweep.mjs](../../ai/scripts/lifecycle/revalidationSweep.mjs) | Acquires one qualified remote MC snapshot + live member participation via `IdentityPublicationClient` (`AiConfig.seat.{planeBase,planeBearer,planeTarget}` + authenticated viewer) and resolves active same-family targets. | Fails closed with the named unavailability code (`family-source-configuration-unavailable`, `subject-binding-unavailable`, `member-population-unavailable`, etc.); never falls back to static `identityRoots.mjs`. |

### Routing and publication remedies

- **`subject-binding-unavailable`:** Inspect and repair the protected `SubjectBinding` relation (`ai/scripts/maintenance/subjectBindings.mjs`) or upgrade the target plane so `get_identity_publication_snapshot` serves validated `subjectBindings` beside `snapshot`.
- **`family-subject-unbound` / `family-membership-unknown`:** Bind the `AgentIdentity` to its verified provider subject through the protected binding path (`subjectBindings.mjs`) and admit its baseline/declaration through the protected family publisher; a reused login never inherits a prior subject's family.
- **`family-unconfirmed-seat` / `family-ambiguous-seats` / `family-empty-membership`:** Confirm the active seat's family, reconcile conflicting simultaneous seats (including across `formerBaseUrls` moves), or bind an active seat; unclassified identities never match aliases, filters, or cross-family attestations.
- **`family-source-uninitialized` / `family-source-configuration-unavailable`:** Provision MC identity publication (`NEO_IDENTITY_PUBLICATION_BOOT` + `NEO_IDENTITY_PUBLICATION_FOUNDING`) and supply explicit remote plane coordinates (`NEO_SEAT_PLANE_BASE`, `NEO_MCP_REMOTE_TOKEN`, `NEO_SEAT_PLANE_TARGET`) with an authenticated viewer.
- **`member-population-unavailable`:** Restore healthy `who_is_online` member reads on the bound plane before running `revalidationSweep.mjs`.

## Fleet publisher and admitted host binding

The Fleet control plane composes publication custody, issuance, manual family acts, and the host-facing admitted binding projection over one qualified Memory Core source ([`familyAdmittedBinding.mjs`](../../ai/services/fleet/familyAdmittedBinding.mjs), wired in [`fleetServer.mjs`](../../ai/services/fleet/fleetServer.mjs)).

### Authority boundaries

| Surface | Authority owner | Enforcement and refusal contract |
| --- | --- | --- |
| Current admitted membership & family history | Memory Core protected SQLite ([`IdentityPublicationService.mjs`](../../ai/services/memory-core/IdentityPublicationService.mjs), [`identityPublicationAdmission.mjs`](../../ai/services/memory-core/helpers/identityPublicationAdmission.mjs)) | Sole truth for active/retired incarnations, `admittedMembershipRevision`, and temporal family projections. |
| Durable intent & dispatch custody | Fleet publication journal ([`familyPublicationJournal.mjs`](../../ai/services/fleet/familyPublicationJournal.mjs), [`familyPublicationJournalCustody.mjs`](../../ai/services/fleet/familyPublicationJournalCustody.mjs), [`ai/scripts/fleet/familyPublicationJournal.mjs`](../../ai/scripts/fleet/familyPublicationJournal.mjs), `publication-intents.json`) | Provisioned inside the composed `fleet-server` service's mounted `fleet-data` root (`AiConfig.fleet.dataDir/family-publication`, `/app/.neo-ai-data/fleet/family-publication`) via `provisionPublicationInSetup` → `runFleetPublicationJournal` (`docker compose exec -T fleet-server node ai/scripts/fleet/familyPublicationJournal.mjs init\|verify`), so setup and composed `fleetServer.mjs` open the exact same volume custody and UID while preserving existing Fleet data. First-time bind initializes custody once via `initializeFamilyPublicationJournal` before phase-2 bind; previously bound runs verify custody read-only via `verifyFamilyPublicationJournalCustody` (refusing `journal-missing` without recreating files), and runtime `openFamilyPublicationJournal` fails closed (`journal-missing`, `journal-custody-unproved`, `journal-invalid`). |
| Authenticated host-facing binding projection | Fleet `/fleet` verb `fleetAdmittedBinding` ([`FleetControlBridge.mjs`](../../ai/services/fleet/FleetControlBridge.mjs), [`familyAdmittedBindingContract.mjs`](../../ai/services/fleet/familyAdmittedBindingContract.mjs), [`planeFleetClient.mjs`](../../ai/services/fleet/planeFleetClient.mjs)) | Binds exact `target`, `providerSubject`, `seatId`/`incarnation`, and `admittedMembershipRevision` from a fresh qualified MC snapshot joined with positively readable Fleet journal and registry pending state (`FleetRegistryService.readPublicationPendingState()` → `pending-retirement`, `pending-replacement`, `pending-bind`, `baseline-pending`). Pending `rekey` transitions clear only once an accepted journal receipt is proved reflected by the current snapshot's monotonic `membershipRevision` (never by seat-name match alone across `A -> B -> A` rename cycles or unaccepted entries). Absent or unreadable journal/registry custody (`journal-unavailable`, `registry-unavailable`), non-success HTTP statuses, local registry presence, unreflected historical journal receipts, wrong credentials, wrong targets, and stale or retired incarnations never upgrade present authority. |
| Host spawn and recovery | Plane-connected Fleet host ([`devFleetServer.mjs`](../../ai/services/fleet/devFleetServer.mjs), [`FleetLifecycleService.mjs`](../../ai/services/fleet/FleetLifecycleService.mjs), [`McpLaunchAdmissionService.mjs`](../../ai/services/fleet/McpLaunchAdmissionService.mjs)) | The registered Fleet client observes the exact admitted binding before preparation, final spawn, restart, issuer activation, recovery and credential handoff. The launch journal retains the expected binding and its revision floor. |

### When Fleet allows a new Start

A running process and permission to launch another process are separate observations. If the Fleet plane stops answering while a seat runs, its process status remains readable. A restart checks registration before issuing Stop. An older process can stay visible after Fleet restarts, while its old launch record may lack the admitted binding needed to recover MCP launch authority.

The host joins three sources before a new launch. The accepted plane definition supplies the original incarnation, verified seat credentials establish the stable forge subject and stored plane identity, and the authenticated Fleet projection confirms the exact tuple. A first default-plane Start can establish the ordinary seat credential binding before checkout or workspace preparation. A hosted MCP tenant remains separate from the seat's Fleet registration. A hosted seat needs a binding to the registration plane even when its MCP servers use another tenant. Relay definitions written before the host recorded the plane-issued incarnation need explicit registration repair before a new Start or Remove. Fleet retains the earlier observation's revision floor through preparation and in the launch journal, so a response behind it cannot authorize a launch or handoff.

- `admitted-binding-missing` means the host lacks a proven registration or stored registration-plane binding. Use the existing seat plane credential action for a missing binding. Repair an older mirror as described below.
- `admitted-binding-pending` means identity publication or local removal is pending. Recheck after the owning operation settles.
- `admitted-binding-changed` or `admitted-binding-refused` means the attempt no longer matches an admitted binding. Inspect the current registration before trying another Start.
- `admitted-binding-unavailable` means Fleet could not complete its read. Restore the plane's Fleet and identity-publication services before retrying.

In plane mode, **Remove** first records the pending operation on the registration plane through the authenticated Fleet client. A refused prepare leaves the local registration usable. The relay retries a lost reply using the same operation ID. After canonical prepare succeeds, the lifecycle owner binds successful cleanup to the same operation and the process it observed. The composed Fleet verifies the authenticated operator, target and canonical incarnation before recording retirement. A seat that has never started can obtain its removal target from the authenticated prepare response. Completion requires that exact target. If the reply is lost, the original operator can recover the exact retained retirement while the host still holds its pending operation. An unresolved lease, a still-running process or unresolved helper cleanup leaves removal pending. Fleet clears a held lease after it verifies that the recorded PID exited or belongs to a later process and the seat profile has no live process or helpers. If Fleet cannot parse the lease, confirm that the harness and its profile helpers have stopped, move the invalid lease aside, and restart Fleet. The publisher consumes the completed registry transition.

### Repair an older host registration

Use this action on the relay host that owns the existing mirror. Establish its registration-plane credential through the existing seat credential action, then stop the seat and resolve any pending cleanup before confirmation.

1. Call the authenticated local Fleet API method `reconcileFleetRegistration` with `{"id":"<seat-id>"}`. The `candidate` response names the current canonical incarnation, plane target, and forge subject.
2. Check that the plane and forge account are the registration you intend to use. Call the same method with `{"id":"<seat-id>","expectedIncarnation":"<candidate-incarnation>"}`. Fleet checks the exact incarnation again and saves it only if the mirror has stayed current and stopped.
3. After `reconciled`, retry Start or Remove. If the candidate disappeared or changed, inspect again and confirm the intended registration explicitly.

Use the same versioned request and local authorization as the Fleet cockpit. For example, from a Brain checkout with the relay's configured `NEO_FLEET_BEARER` already in your environment, invoke the following with `SEAT_ID` set. Set `EXPECTED_INCARNATION` only after inspecting the candidate.

```bash
node --input-type=module - "$SEAT_ID" "${EXPECTED_INCARNATION:-}" <<'JS'
import {createFleetWireRequest, createFleetWireOffer} from './src/fleet/contract/wire.mjs';

const [id, incarnation] = process.argv.slice(2);
const bearer = process.env.NEO_FLEET_BEARER;
const port = Number(process.env.NEO_FLEET_PORT ?? 8083);
if (!bearer || !id || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Set the local Fleet bearer, port and seat id.');
}
const params = incarnation ? {id, expectedIncarnation: incarnation} : {id};
const response = await fetch(`http://127.0.0.1:${port}/fleet`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(createFleetWireRequest('reconcileFleetRegistration', params, createFleetWireOffer()))
});
if (!response.ok) throw new Error(`Fleet returned HTTP ${response.status}.`);
const envelope = await response.json();
console.log(envelope.result ?? {state: envelope.state});
JS
```

### Read and confirm a seat family from Agent Detail

Send `fleetSeatFamilyDetail({seatId})` through the local Fleet bridge. The host resolves the
registered mirror's canonical incarnation and supplies the connection's Fleet credential. The
composed plane reads one qualified Memory Core snapshot and joins Fleet's pending lifecycle state.
The result distinguishes `unconfirmed-seat`, `ambiguous-seats`, `membership-unknown`, `proposed`,
and `retirement-pending`. It includes the affected seats, the effective classification and its
origin, and the selected seat's original declaration and amendments. A Detail caller can send
`includeKnownFamilies: true` to get the plane's exact known labels for the chooser while it can
confirm. The qualified observation supplies the founding, declaration and correction labels. The
result returns up to 128 labels and the complete count. Admission still checks the exact value and
explicit introduction intent. The founding classification
retains its precedence while the membership state can still identify an unconfirmed seat.

Use the returned `target` and `selection` (`incarnation`, `admissionRevision`, `membershipRevision`)
with the existing `confirmSeatFamily` or `correctSeatFamily` request. Both require the current
operating principal. The original confirming principal can correct that declaration while they
still operate its seat. With no bound model proposal, send `model: null` and an explicit
`unattestedReason`. On a lost reply, retry the same selection and intent with the same
`retryToken`, then read Detail again. A receipt records an admitted act. A fresh Detail read
supplies the current classification. The result includes every affected active seat within the
publication capacity limit. It includes the latest 16 declarations and the latest 16 amendments
for the selected seat, with counts for the complete retained history.

### Retry and recovery limits

- **Complete baseline capture:** `preparePublicationBaseline` admits one plane-wide baseline up to `IDENTITY_PUBLICATION_LIMITS.baselineBindings` (`128` seats). Any overflow (`> 128`) or unresolvable/invalid seat refuses the entire capture (`remedy: 'correct-or-retire'`) while leaving Memory Core unbaselined.
- **Per-subject FIFO ordering & manual idempotency:** Lifecycle (`bind`, `rekey`, `retire`) and manual (`confirm`, `correct`) intents serialize FIFO per `(planeId, subject)` queue after baseline acceptance. Manual acts require fresh `operatesSeat` authority; repeating the same `(principal, seatId, retryToken)` recovers the original operation idempotently, while differing payload reuses refuse with `intent-conflict`.
- **Read-only reconciliation & bounded redelivery:** `journal.reconcile` reads qualified MC observations without re-signing, replaying, or preparing replacement operations. Re-signing/redelivery is bounded to `delivery-expired` and `key-rotated` within the issuer's `300000 ms` delivery window; missing/corrupt custody or `publication-restore-fenced` fails closed without minting replacement keys or clearing history.

### Credential direction

| Hop | Credential class & transport | Boundary rule |
| --- | --- | --- |
| Host / cockpit → Fleet `/fleet` (`fleetAdmittedBinding`, `fleetSeatFamilyDetail`, `confirmSeatFamily`, `correctSeatFamily`) | Fleet-surface credential (`fleet.planeAdmissionBearer` or forge-PAT class via `createPlaneFleetClient`) | Ordinary MC bearers never authenticate `/fleet` (`fleet-credential-refused`). |
| Fleet publisher → MC `POST /mc/identity/family-publications` | Dedicated class-9 Ed25519 signing custody (`fleet.identityPublicationSignerFile`, provisioned verifier-first by [`familyPublicationProvisioning.mjs`](../../ai/services/fleet/familyPublicationProvisioning.mjs)) | Only class-9 signatures authorize publication admission; forge PATs and MC bearers never do. |
| Fleet publisher → MC qualified reads (`get_identity_publication_snapshot`, `get_identity_publication_lineage`) | Distinct class-3 plane bearer (`fleet.planeBearer`) with viewer-bound session proof via [`identityPublicationClient.mjs`](../../ai/services/shared/identityPublicationClient.mjs) | Private keys, forge PATs, and bearer tokens are excluded from wire responses, logs, and `publication-intents.json`. |

### Source vs installed witnesses

- **Source witness ([`familyAdmittedBinding.spec.mjs`](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/services/fleet/familyAdmittedBinding.spec.mjs)):** Exercises the real SQLite Memory Core admission/snapshot/lineage owners via the shared explicit composition fixture ([`identityPublicationCompositionFixture.mjs`](https://github.com/neomjs/neo-agent-brain/blob/dev/test/playwright/unit/ai/mcp/server/memory-core/fixtures/identityPublicationCompositionFixture.mjs)), HTTP `AuthService` and MCP Streamable HTTP transport, `hostLayout` + `provisionPublicationInSetup` two-phase verifier-first provisioning invoking the real plane-local `ai/scripts/fleet/familyPublicationJournal.mjs` CLI against the composed `fleet-data` volume (`NEO_FLEET_DATA_DIR`, preserving existing Fleet data and refusing missing custody read-only on previously bound runs), startup-driven full `128`-seat baseline admission in `startFleetServer` over that same volume root, typed manual `confirmSeatFamily`/`correctSeatFamily`, owner-driven `rekey`/`retire`/`bind` lifecycle advancement (`renameAgent`, `FleetManager.removeAgent`, `/fleet` `defineAgent` → `definitionChange`), authenticated host binding projections, missing-journal and whole-capture refusals, and secret exclusion in isolated fixture processes.
- **Installed witness (retained on [Institution #414](https://github.com/neomjs/neo-agent-institution/issues/414)):** Source witnesses do not substitute for installed container/host runtime verification. End-to-end installed **Add → ownership → confirmation → required managed review** acceptance stays on Institution #414.

## Test Pollution Hazard

**The Incident:** On 2026-04-22 (session `15852d91`) and 2026-04-23 (session `8968b9f6`), the production `AgentIdentity` nodes were wiped. This was traced back to a test-pollution anti-pattern in the Playwright test suite.

**The Mechanism:** Tests like `MailboxService.spec.mjs` and `PermissionService.spec.mjs` attempt to isolate themselves using an in-memory database override (`aiConfig.storagePaths.graph = ':memory:';`). However, if `LifecycleService._initPromise` is already set (because a prior test initialized the `LifecycleService` with the default production SQLite path), the `:memory:` override is silently ignored. When the test's `beforeEach` hook then executes `storage.clear()`, it wipes the production data instead of the intended in-memory database.

**The Safer Pattern:** Other specs (e.g., `DreamService`, `SemanticGraphExtractor`) use concrete `testDbPath` temporary files per test. This provides a robust isolation boundary and eliminates the leak surface.

**Recovery Procedure:** If you find the identities missing (often manifesting as identity unbound errors or `null` mailbox previews), run the `ai/scripts/setup/seedAgentIdentities.mjs` script. If the root cause was test pollution, please file a ticket to refactor the offending specs to the concrete temporary file pattern.
