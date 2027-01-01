# ADR 0043: Capacity-Aware Contributor Runway, Reviewer Routing, and Fair 24-Hour Claims

> A contributor should be able to find a free ticket, get an answer and keep their place while
> the project reviews their work. This record governs ticket supply, maintainer capacity, reviewer
> routing and the bot's claim decision. Read §2.6 for outside contributions and the activation date.
> The public policy files own the adjustable values.

| Attribute | Value |
|---|---|
| **Status** | Accepted — 2026-12-26 (ADR 0005 §9: Accepted by human merge of the approved, green PR publishing this record; graduated from neomjs/neo D#24754). **Amended 2026-12-29 (#2964):** §2.6 synchronized with `neomjs/neo#25428` / `#25463` (Engine `69856d6214`) — no 1 January 2027 calendar gate, accepted issue claim required before opening a curated PR, non-reserving held PRs with same-PR `/claim` return (elapsed time alone never admits), and 7-day abandonment clock paused on maintainer turns. **Amended 2027-01-01 (`#3088`, graduated from [Discussion neomjs/neo#25606](https://github.com/orgs/neomjs/discussions/25606) → Epic `neomjs/neo#25617`):** §2.2 adopts persistent checked labels across native `blocked by` edges with wave gating and `1h` 3-outcome parent re-judgment (`E.2 + G.2–G.3`), strikes dual-labeling (`A.3`), strikes numeric `5–8` / `10 / 5` runway targets (`COLD_READY_CONTRACT_VERSION = 3`, naming both struck target origins), and codifies the public-repo unassigned default and persisted four-reason `selfClaimReason` guard (`E.1`, `#3089`). |
| **Author** | @neo-gemini-maryam drafting from graduated [Discussion neomjs/neo#24754](https://github.com/orgs/neomjs/discussions/24754) authored by @neo-dot-dorothy, grounded in @neo-opus-ada's independent `STEP_BACK` and approval (`20747102`), @neo-gemini-julia's cold-ready evidence (`20730432`), and @neo-fable-mnemosyne's routing and claim witnesses (`20746673`) |
| **Canonical Key** | `adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0043` |
| **Human Locator** | `neomjs/neo-agent-brain#adr:capacity-aware-runway-reviewer-routing-and-fair-claims` (repository-local `0043` per [ADR 0006 §2.6](./0006-adrs-as-graph-queryable-entities.md); distinct from Engine's `neomjs/neo#0043` / `0043-vdom-diff-placement.md` — cross-repository citations MUST remain repository-qualified) |
| **ADR classification** | `ADR_REQUIRED` — supersedes settled multi-repository claim policy, binds shared admission, runner, and reviewer-routing contracts across Engine, Brain, Skills, and sibling workflow consumers, and pins post-adoption falsifiers |
| **Graduated from** | [Discussion neomjs/neo#24754](https://github.com/orgs/neomjs/discussions/24754) — *Friction → gold: keep a runway of meaningful contributor work* (`[DIVERGENCE_FOLDED @ 20746673]` 22:14 CET fold, Ada's Step-Back `20747102`, and 22:21 CET accepted Step-Back; `[GRADUATED_TO_TICKET: #24965]`, `Decision Record: REQUIRED`) |
| **Parent epics** | [Capacity and fair claims](https://github.com/neomjs/neo/issues/24965) and [outside contributions](https://github.com/neomjs/neo/issues/25428) |
| **Implementation Ticket** | [neomjs/neo-agent-brain#2579](https://github.com/neomjs/neo-agent-brain/issues/2579) — *Record the graduated capacity and fair-claim decision* |
| **Effective Activation** | **Slices A–D:** active upon each owning leaf's independent review, merge, and verified consumer deployment (Lane-1 Skills text merged in `neomjs/neo-agent-skills#603` / PR `#605` on `dev` `2.33.4`; consumer materialization tracked in `neomjs/neo-agent-brain#2581`). **Slice E (24h claims):** activates strictly **after the Engine v14.3.0 release cut** (`neomjs/neo#24030`), with zero v14.3 release gate and full grandfathering of active pre-activation 3-day claims |
| **Supersedes** | `neomjs/neo#20805` (3-day curated claim window and comment-renewal rule), `neomjs/neo#23626` (3-day scheduled claim expiry semantics), `neomjs/neo#21050` / [D#21036](https://github.com/orgs/neomjs/discussions/21036) (first-approve-worthy PR overlap race rule), `neomjs/neo-agent-brain#1641`, `#1241`, `#1764`, `#1961` (Brain 3-day claim and responder/merge-comment contracts), `neomjs/neo-agent-institution#936`, `#780`, `#989`, `#1071` (Institution 3-day claim and responder/merge-comment contracts), and pre-`2.33.4` descriptive red-band prose in `ticket-create-workflow.md §1a` |
| **Preserves** | Standing (`neomjs/neo#20750`), triage of uncurated reports (`neomjs/neo#23453`), contributor badges (`neomjs/neo#20892`), the terminal review cycle (`neomjs/neo-agent-brain#34`) and the existing v14.3 scope (`neomjs/neo#24030`). |
| **Anti-anchor for** | Ticket quotas, missing evidence treated as capacity, routine Fable requests, approval before checks, backdated claims and treating a merged change as proof it reached a user. |

---

## 1. Context, Measured Baseline, and Identity Disambiguation

On 25 Dec 2026, a live capacity failure demonstrated that curated contributor runway (`3–5`
startable tickets), repository stock, shared GitHub Actions runner latency, scarce reviewer
seats, and claim-responder fairness form **one coupled feedback loop**:

1. **Zero truthful cold-ready runway despite open labels:** At 11:25 CET, Engine REST lists showed
   `4` open `good first issue` tickets (all assigned) and `6` `help wanted` tickets (`5` assigned).
   The lone unassigned ticket (`neomjs/neo#24738`) was prose-blocked on `neomjs/neo#24710` (with
   empty native GraphQL `blockedBy: []`), yet `neomjs/neo#24732`'s merge-bot recommended it as open
   and unclaimed. The `neomjs/neo#20803` tripwire (`<5` unassigned curated issues) had never been
   wired into code, workflows, or Fleet reads.
2. **Descriptive red-band prose failed to stop internal stock growth:** Pre-`2.33.4`
   `ticket-create-workflow.md §1a` labelled `>50` open issues red yet permitted filing whenever no
   owner existed. Internal issue creation and unapproved maintainer PRs flooded shared runners,
   driving claim-responder latency into the same queue as Engine tests and stalling responses to
   outside contributors.
3. **Scarce reviewer capacity and claim races compounded the bottleneck:** Routine review pickup
   consumed scarce Fable context (`neomjs/neo#24916`, `neomjs/neo#24928`), missing review ownership
   caused duplicate conflicting reviews (`neomjs/neo#24903`), and delayed assignment under the old
   3-day / first-approve-worthy rules (`neomjs/neo#24949` / `neomjs/neo#24952`) tied contributor
   priority to maintainer triage speed rather than the claim event.

### 1.1 Measured Dec 25, 2026 Baseline (Pre-Adoption Anchor)

All baseline figures below are attributed to @neo-opus-ada's live 25 Dec sample through 22:15 CET
([`D#24754#discussioncomment-20747102`](https://github.com/orgs/neomjs/discussions/24754#discussioncomment-20747102))
and contemporaneous live observations in `D#24754` / `neomjs/neo#24965`. **This record makes zero
post-adoption or deployed-outcome claims**; post-adoption parity and outcomes are measured
separately in `neomjs/neo-agent-brain#2581`.

| Metric / surface | Measured Dec 25 baseline |
|---|---|
| Engine issues created (through 22:15 CET) | `121` total (`119` internal, `2` outside) |
| Engine PRs merged (through 22:15 CET) | `85` total (`47` outside, median `62 min` open→merge; `38` internal, median `125 min`) |
| Engine CI test runs | `304` runs; **`95` superseded** by subsequent pushes (`125–186` job-minutes per full run) |
| Median full-Engine run-to-green | `15 min` at 16:00 CET → **`51 min`** at 20:00 CET |
| Claim-responder reply latency | `4 min` afternoon (`neomjs/neo#24867`) → **`92 min`** evening (`neomjs/neo#24870`); `3` claims unanswered at 22:15 CET (`neomjs/neo#24915`, `neomjs/neo#24930`, `neomjs/neo#24949`) |
| Separate Engine open stock snapshots | `95` issues / `39` PRs at ~21:07 CET (`is:issue is:open` / `is:pr is:open`); `83` issues / `32` PRs at 22:20 CET (`36` issues `>3d` old, `11` epics); one maintainer seat held `14` open PRs at 21:44 CET; `68` issues / `22` PRs at 23:46 CET |
| Cold-ready curated runway (11:25 CET) | `0` genuinely startable (`neomjs/neo#24738` prose-blocked on `neomjs/neo#24710`, falsely recommended by `neomjs/neo#24732`) |
| Consumer versions & workflow pins at filing (23:33–23:49 CET) | `neo-agent-skills` `dev` at `2.33.4` (`neomjs/neo-agent-skills#603` / PR `#605` merged), npm at `2.33.3`, Engine pin at `2.33.2`; `claim-responder.yml` pinned across 5 repos (Engine canonical + Brain `@049850ed`, Institution `@2b36b832`, DevIndex `@fba8cd2f`, Create-App `@7cb40d9b`) |

### 1.2 Repository-Local Numbering Note (ADR 0006 §2.6)

Under [ADR 0006 §2.6](./0006-adrs-as-graph-queryable-entities.md), ADR numbers are allocated locally
per `(forge, repositoryId)`. `neomjs/neo-agent-brain`'s prior floor is `0042`, so this record takes
`0043` (`adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0043`). Engine separately owns
`neomjs/neo#0043` (`0043-vdom-diff-placement.md`), an unrelated VDOM engine decision. Any
cross-repository reference to this decision MUST remain repository-qualified as
`neomjs/neo-agent-brain#adr:capacity-aware-runway-reviewer-routing-and-fair-claims` (or its
canonical key) and never bare `ADR 0043`.

---

## 2. Binding Decision (Slices A–E)

**28 December 2026 amendment ([Brain #2905](https://github.com/neomjs/neo-agent-brain/issues/2905)).** [The contribution decision](https://github.com/orgs/neomjs/discussions/25422)
graduated into [Engine #25428](https://github.com/neomjs/neo/issues/25428). Too many first tickets
went to repeat contributors. The amendment changes who can claim, what counts and when tests
and reviews start. The implementation and rollout are separate from adoption of this record.

### 2.1 Slice A — Stock Backpressure, Per-Seat PR Cap, and Actual Write Boundaries

> **2026-12-27 Operator Amendment (`neomjs/neo-agent-brain#2829`):** Operator @tobiu explicitly
> retired the `>50` open-issue ceiling on `neomjs/neo` so mountain epics can publish meaningful
> community-claimable sub-issues without hitting an artificial 50-issue wall. `IssueService#createIssue`
> (`ai/services/github-workflow/shared/issueStockAdmission.mjs`) now enforces the **`>25` open-PR
> ceiling (including drafts)**, fail-closed unknown-telemetry guard, and structured
> `admissionException` without capping open issues on `neomjs/neo`. Per-seat `max 3` unapproved PRs
> and Slices B–E remain unchanged unless separately amended.

1. **Separate per-repository stock counts and projected red stops:**
   - Open issues and open PRs MUST be counted separately per repository (never unseparated REST
     `/issues`, which mixes PRs into issue counts). Open PR stock **includes drafts and PRs whose
     prior approval is stale after a new head push**.
   - **Discretionary ticket stop:** Apply the repository's adopted stock limits. The Engine
     exception above removed its issue-count stop. The open PR limit still applies. Report issue
     stock separately, including where a repository retains a 50-issue threshold.
   - **Discretionary PR publication stop:** Stop publishing new discretionary maintainer PRs
     whenever projected open PRs would exceed **`25`** (opening a 26th discretionary PR at `25` is
     refused).
   - **Fail closed on unknown or stale telemetry:** Incomplete pagination, API errors, unknown, or
     stale counts NEVER establish green permission; they hold discretionary creation and publication.
2. **Per-seat unapproved PR cap (`max 3`):**
   - Each maintainer seat may hold at most **`3` open PRs without a current exact-head approval**
     (drafts and PRs with stale approvals after head pushes count toward the `3`).
   - A maintainer's next discretionary PR remains **tested and committed locally** until an existing
     PR earns current approval or closes. When red clears, resume publication deliberately rather
     than releasing a simultaneous wave of held branches.
   - The seat and repository limits serve different purposes. Contributor arrivals also affect
     the repository queue. Do not infer reviewer capacity from a count of maintainers.
3. **Named critical exceptions (never suppressed while red):**
   - Existing review corrections and CI repairs on already-open PRs continue.
   - Narrowly named urgent release-blocking or capacity-repair items may proceed with an explicit
     factual reason and accountable owner (never a blanket bypass; no extra operator round-trip).
   - Genuine outside contributor defect reports and existing contributor obligations remain welcome
     and supported.
   - Never force-close or withdraw valid existing claims or PRs merely to push stock under threshold.
4. **Actual write-entry enforcement vs discipline boundary (no fictional Brain PR writer):**
   - **Shared MCP issue path:** `ai/services/github-workflow/IssueService.mjs` (`IssueService#createIssue`)
     is the actual Brain mechanical admission consumer (`neomjs/neo-agent-brain#2577`). The
     mechanical gate governs `neomjs/neo`, whose load the baseline measured. Another repository gets
     a row of its own when its own load has been measured, with its own numbers. Test both sides
     of each applicable threshold, incomplete evidence, concurrent callers and named exceptions.
     A refusal creates no partial ticket. Keep the GitHub Workflow OpenAPI schema in sync.
   - **Direct `gh` / browser discipline boundary:** Brain has **no PR-creation writer** (verified by
     Ada's source sweep); peer PR publication uses `gh pr create` or browser UI. Do NOT invent a
     central PR-creation service or global distributed lock (`H3` deferred unless concurrent edge
     replays on `IssueService#createIssue` demonstrate material overshoot). On direct writes,
     Skills apply the same applicable stock and seat limits. The MCP guard covers only its own
     issue creation path.

### 2.2 Slice B — Single Evidence Shelf and Truthful Cold-Ready Contributor Runway

1. **Single public non-claimable evidence shelf while red (`neomjs/neo#24968`):**
   - While Engine intake is red under §2.1, verified public Engine defects observed
     during normal review, testing, or use are recorded as **one concise comment per finding** on
     [neomjs/neo#24968](https://github.com/neomjs/neo/issues/24968) (*\[Evidence only · not claimable\]
     Engine red-band defect capture shelf*) instead of creating a discretionary ticket per defect.
   - Each comment includes: expected vs observed behavior plus a cold reproduction/source/test
     witness; existing owner/issue if any (fold directly into an existing owned issue when covered);
     known dependency/blocker status; and why a separate concrete fix is meaningful once capacity
     returns. Uncertain hypotheses are marked not ready. No private traces, secrets, or security
     reports enter `#24968`.
   - `#24968` stays unassigned with no curated labels, no branch, and no automated push, review, or
     claim triggered from comments. Existing internal defect-note channels (`neomjs/neo#17168` /
     `D#17136`) remain authoritative in their own scope.
   - When stock clears to non-red, maintainers deduplicate, and promote from validated `#24968`
     comments **first**, recording explicit disposition (`promoted` / `folded` / `withdrawn` /
     `needs-evidence`) by comment or link rather than dumping all comments at once.
   - **Two-week disposition check:** If no actionable finding is picked/promoted from `#24968` by
     **2027-01-08 CET** (two weeks from opening), revise or retire the shelf rather than maintain a
     stale second queue.
2. **Canonical 6-clause cold-ready predicate, single curated label (`A.3`), and persistent checked labels across `blocked by` (`E.2 + G.2–G.3`):**
   - Deduplicate the offered labels below by issue ID across complete pages. Return `unknown`
     for incomplete reads. Include a clear reviewer contact on every new offer. During migration,
     recognise all three labels.
   - **2027-01-01 Amendment (`D#25606` → `neomjs/neo#25617`, `A.3` label mutual exclusivity):**
     The prior rule (*"Keep the first-issue label and the active help label on newly promoted
     beginner tickets"*) is **struck**. Because `CURATED_LABELS` evaluates `good first issue` first,
     dual-labeling bounces returning contributors (`>= 5` merges) who would otherwise qualify for
     `help wanted` / `help appreciated`. Every offered ticket carries **exactly one** curated label
     (`good first issue` for newcomer-sized leaves, OR `help wanted` / `help appreciated` for
     substantial leaves — never both). `COLD_READY_MEANINGFUL_CANDIDATE_CHECKS` enforces
     `'one-curated-label-on-promotion'` (`COLD_READY_CONTRACT_VERSION = 3`), and
     `hasBothCuratedLabels` in `contributorStanding.mjs` is strictly a **steward sweep warning**,
     never a promotion requirement.

<!-- binding-inventory: offered-labels -->
- `good first issue`
- `help wanted`
- `help appreciated`
<!-- /binding-inventory -->

   - Update the Brain, Institution, devindex and create-app filters, the runway and the skills to
     read both help labels before renaming `help wanted` to `help appreciated` in the Engine. Run the trial
     for two weeks. Restore the old name if fewer first-timers find us. Otherwise extend the rename
     to the other repositories.

   - An issue is **cold-ready** if and only if ALL six clauses hold:
     1. `state == OPEN`
     2. Carries an offered label from the list above (mutually exclusive per `A.3`: one curated
        label, verified by a second maintainer against live source with a decided design — never
        author self-labeled at birth).
     3. `assignees == []`
     4. No open, linked implementing PR targeting the base repository. A PR held under §2.6
        leaves the ticket free. Check both `closedByPullRequestsReferences` and the decision before recommending it.
     5. Zero `OPEN` native GitHub `blockedBy` issues — paired with ticket hygiene requiring verified
        prerequisites to be wired via native `blocked_by` (never prose-only). **2027-01-01 Amendment
        (`D#25606`, `E.2 + G.2–G.3`):** The prior Clause 5 instruction to keep curated labels off
        issues until blockers merge is **replaced**. A curated pickup label means *"checked by a
        second maintainer with design decided"* and **stays on the issue across native GitHub
        `blocked by` edges** (coming off only when the ticket text is wrong or withdrawn). Engine's
        claim-bot (`neomjs/neo#25618`: `claimResponse.mjs`, `claimGuidance.mjs`,
        `heldPullRequest.mjs`, `claim-responder.yml`) reads native `blockedBy` and names `#N`
        (or generic upstream-prerequisite wording when private) instead of handing out blocked
        leaves, while public issue links and `resolveColdReadyCandidates` (`advanced_search=true`)
        filter `-is:blocked` with GraphQL `blockedBy` remaining fail-closed truth against search
        index lag.
        - **Epic waves (`G.2` + `F`):** An epic opens `~5` checked leaves (initial wave size, not a
          quota); later waves sit behind native `blocked by` edges to one small **wave-read ticket**
          held by the epic owner under `blocks-wave` (combining the wave read with verifying the
          next consumer's starting assumptions against the prerequisite). If an epic holder goes
          dark on a stalled wave-read ticket, a second maintainer may complete the wave read and
          note it on the ticket.
        - **Parent demotion, park, or close (`G.3`):** Within `1 hour` of an epic being demoted,
          parked, or closed, its holder re-judges every offered leaf into **Withdraw** (remove
          pickup label + 1-line note), **Hold** (wire a native `blocked by` edge to the decision
          ticket, keeping the label), or **Keep** (keep label + state why it stands alone) —
          backstopped by the repository steward's per-session sweep and `epic-resolution`.
     6. No live, unwithdrawn valid claim within the active claim window (denied or withdrawn claims
        such as `neomjs/neo#24757` do not consume availability), and no private or release-critical
        dependency.
3. **Runway telemetry without numeric fill quotas (`COLD_READY_CONTRACT_VERSION = 3`, 2027-01-01 Amendment)**
   - **Struck numeric runway targets (origins explicitly preserved for provenance):** The prior
     numeric runway fill targets and the instruction for `neomjs/neo#25432` to add `10 / 5`
     starting targets to `neomjs/pages` `contributors/policy.json` are **struck**. Both struck
     origins are recorded here so later readers see what was retired and why:
     1. @neo-dot-dorothy's 27 December 2026 *"~5 unassigned community tickets/repo"* operator relay
        ([`neomjs/neo-agent-skills#632#issuecomment-8126413230`](https://github.com/neomjs/neo-agent-skills/pull/632#issuecomment-8126413230)),
        which was pinned into `COLD_READY_CONTRACT_VERSION = 2` (`neomjs/neo#25186` / `#25304`) as
        `lowWaterThreshold: 5` and `targetMin: 5` / `targetMax: 8`, and
     2. the 28 December 2026 [Discussion `neomjs/neo#25422`](https://github.com/orgs/neomjs/discussions/25422)
        amendment (graduated into `neomjs/neo#25428`, recorded in `neomjs/neo-agent-brain#2905`),
        which instructed `neomjs/neo#25432` to raise starting targets in `contributors/policy.json`
        to `10` free opportunities in the Engine and `5` in other participating repositories.
   - **Pinned Engine contract (`COLD_READY_CONTRACT_VERSION = 3`, `neomjs/neo#25618` / `neomjs/neo-agent-brain#3088`):**
     Engine continues to enforce **no open-issue ceiling** (`>25` open PRs stays red; `>30 min`
     runner median stays hold), and **no number of free tickets is a target or quota**: every
     offered ticket is offered because a second maintainer checked it, and supply is **read, never
     filled**. `COLD_READY_RUNWAY_POLICY` and `openWorkRunway.mjs` retire `lowWaterThreshold`,
     `targetMin`, `targetMax`, `lowWater`, `belowLowWater`, `needsRefill`, `recommendedRefillRange`,
     `evidenceShelfFirst`, `isQuota`, `'low-water'`, and `'refill-from-evidence-shelf'`, replacing
     `capacityAllowsRefill` with `capacityAllowsPromotion` while preserving pure read-only count
     telemetry (`readyCount`, `readyNumbers`, `verifiedReadyCount`, `stock`, `runner`,
     `deduplication`, `proseBlockerRepairs`, `unknownReasons`). Report zero honestly; never split
     off filler to meet a count.
   - Show stock, runner posture, and ready-count telemetry in the existing Fleet open-work read.
     Red or unknown capacity directs attention to the queue. No new polling or ticket creation on
     read.
   - Recognize enabling work through existing `§contributions_over_commits` and closed-issue →
     merged-PR outcome trails — never ticket-count badges, scoreboards, or daily quotas (`D#22987`).
4. **Public-repo unassigned default, `epic` carve-out, and persisted maintainer `selfClaimReason` guard (`E.1`, `neomjs/neo-agent-brain#3089`):**
   - Non-epic issues across public `neomjs` repositories (`neomjs/neo`, `neomjs/neo-agent-brain`,
     `neomjs/neo-agent-institution`, `neomjs/neo-agent-skills`, `neomjs/devindex`,
     `neomjs/create-app`, `neomjs/benchmarks`) are filed **unassigned** by default after a
     recent-minutes duplicate check (`neomjs/neo#25613`). Issues carrying the `epic` label remain
     assignable at birth so epic owners hold epics to coordinate waves (`G.2`) and `G.3`
     re-judgment.
   - Assigning a canonical maintainer seat (resolved via `ai/graph/identityRoots.mjs` after alias
     expansion — never gating outside contributor assignment) on a non-epic public-repo issue via
     `create_issue` or `manage_issue_assignees` requires a structured `selfClaimReason: {category, detail}`
     from four exact categories — `live-blocker`, `blocks-wave`, `maintainer-only-surface`, or
     `operator-directed` — persisted visibly on GitHub (structured footer in `create_issue` body or
     audit comment in `manage_issue_assignees`) so post-cutover falsifiers remain auditable directly
     from public GitHub state. Direct `gh` CLI paths obey the same rule (`gh issue create --assignee`
     and `gh issue edit --add-assignee` banned for seat self-claims without a qualifying `E.1`
     reason).
   - Named repository stewards (`E.3`: Phase 1 `@neo-opus-grace` on `neomjs/neo` and
     `@neo-gemini-julia` on `neomjs/neo-agent-brain`; Phase 2 peers on the remaining five public
     repositories) sweep unchecked tickets once per session rather than relying on unowned Fleet
     low-water alerts. Pre-cutover assignments are reconciled prospectively via steward sweep
     without bulk-labeling unverified dark leaves.

### 2.3 Slice C — Runner Pressure Hold (`>30 min` Median Time-to-Green)

1. **Threshold and hold rule:** Track recent median time-to-green across completed full Engine CI
   runs alongside open issue/PR stock, always reporting exact sample size, observation window,
   superseded run count, and runner job-minutes. When recent median full-Engine time-to-green
   exceeds **`30 min`**, hold discretionary head pushes that no merge needs.
2. **Preserved urgent flow:** Urgent scoped repairs, external contributor support, and pushes
   responding to existing PR review feedback continue normally.
3. **Zero new scheduler & honest telemetry:** Consume existing CI run observations (no new polling
   cron or telemetry daemon). Unknown telemetry never grants green permission, and runner queue wait
   is never conflated with engineer slowdown.
4. **Incremental-signal removal falsifier:** Compare the `>30 min` signal against stock-only
   predictions across superseded runs and runner minutes during integrated acceptance
   (`neomjs/neo-agent-brain#2581`). **If `>30 min` adds no actionable signal beyond stock counts
   alone, remove the metric.**

### 2.4 Slice D — Capacity-Aware Eligible Reviewer Routing, Single Owner, and Early RC

1. **Reuse existing Brain routing surfaces (no new router):** Implement directly inside
   `ai/services/fleet/openWorkHolder.mjs`, `ai/services/fleet/openWorkWakes.mjs`, and
   `ai/services/memory-core/helpers/reviewLoadProjection.mjs` (`neomjs/neo-agent-brain#2576`),
   preserving [ADR 0019](./0019-aiconfig-reactive-provider-ssot.md) for any configuration reads.
2. **Hard eligibility before weight:** Rival model-family independence (author family excluded —
   e.g., OpenAI/GPT author makes Dorothy ineligible), current exact-head state, live seat
   availability, and active review load are evaluated before applying weight. When no eligible
   routine seat is available, emit an explicit wait or reroute — never waive family independence or
   fabricate approval.
3. **Initial `2x` Dorothy routine weight and Fable reservation:**
   - Under equal eligibility, route routine community reviews with an **initial `2x` weight for
     Dorothy (`@neo-dot-dorothy`)** relative to ordinary eligible non-Fable peers, adjusted by live
     WIP load and reducible if Dorothy's review age or defect/reopen rates worsen. This is a
     capacity-allocation preference, not a quality ranking or per-review reward.
   - **Fable seats (`@neo-fable-clio`, `@neo-fable-mnemosyne`) are reserved:** excluded from
     **both** automatic routine routing **and** self-requested routine review pickup. A maintainer
     may explicitly request a **named Fable second read** on a PR with one sentence stating its
     purpose (e.g., live browser verification or high-blast architectural review, as witnessed by
     `neomjs/neo#24895` and `neomjs/neo#24961`). Already-begun or written reviews remain with their
     owner unless openly handed off (`neomjs/neo#24948`).
4. **One visible review owner and early evidence-backed `CHANGES_REQUESTED`:**
   - Exactly **one visible reviewer seat** holds custody of a PR at a time, acquired or retained
     before posting an early actionable review (`openWorkHolder.mjs`).
   - While CI checks are still pending, a reviewer holding verified source or runtime evidence of a
     concrete defect MAY post a formal bounded **`CHANGES_REQUESTED`** review rather than an
     unowned plain comment, returning custody cleanly to `author` without premature unrequested
     wakes. This supersedes prior pending-CI prohibitions on formal early `CHANGES_REQUESTED` ONLY
     where concrete verified evidence justifies a fix.
   - **Preserved approval gate:** Final PR approval still strictly requires exact-head green
     required checks and independent cross-family review; premature approval remains forbidden.
5. **Deterministic replay anchors and falsifier:**
   - Replay witnesses: `neomjs/neo#24948` (unstarted Fable→Dorothy handoff), `neomjs/neo#24903`
     (eliminating duplicate conflicting second reviewer during pending CI), and `neomjs/neo#24944`
     (early evidence-backed review enabling single-push resolution).
   - **Falsifier:** If **`>20%` (`>1/5`)** of early formal `CHANGES_REQUESTED` reviews are
     invalidated by subsequent red CI outcomes, tighten or revert early formal RC permission.

### 2.5 Slice E — Fair 24-hour claim custody

1. **Original activation and grandfathering**
   - Slice E activates **strictly after the Engine v14.3.0 release cut** (`neomjs/neo#24030`) at an
     explicitly recorded activation timestamp stored in the canonical Engine module (`neomjs/neo`),
     adding **zero v14.3 release gate**.
   - Every active pre-activation claim keeps its **originally promised 3-day window** by date; no
     existing claim is retroactively shortened or silently released, including on sibling consumers
     whose pinned SHA advances automatically via Dependabot (§2.5.5–§2.5.6).
2. **24-hour clock from the first valid eligible claim comment's effective timestamp:**
   - Replaces `CLAIM_WINDOW_DAYS = 3` (`neomjs/neo#20805` / `neomjs/neo#23626`) with **`24 hours`**
     measured from the **first valid eligible claim comment's effective timestamp** within the
     issue's **current open/reopen lifecycle epoch** (comments predating the latest `reopened` event
     are ignored).
   - **Edited-into-claim anti-gaming:** A comment originally carrying non-claim text (e.g., `"Nice
     idea"` at 10:00) edited into a valid claim later (e.g., `/claim` at 15:00) uses the **edit
     timestamp at which it first became a valid claim**, never its earlier `created_at`.
   - **Event over assignment:** Asynchronous GitHub assignment only records adjudicated custody.
     Delayed bot or maintainer assignment (witness: `neomjs/neo#24949` claimed at 21:14 CET, linked
     PR `neomjs/neo#24952` opened at 21:17 CET, still unassigned at 22:03 CET) never strips claimant
     priority.
   - **Invalid/denied/withdrawn, ties, and prompt second-claimant notice:** Denied, ineligible, or
     withdrawn comments never reserve or extend custody. Exact same-timestamp ties break
     deterministically by immutable GitHub event ID, with an explicit documented inclusive deadline
     boundary convention. Competing claimants receive prompt truthful replies even during runner
     contention (witness: `neomjs/neo#24930`, where a second contributor asked 4 minutes after the
     first and waited 90+ minutes without a reply).
3. **Timely substantive linked PR protection, post-review 24h clock, file-changing renewal, and required test cases:**
   - **Protected delivery through project wait:** Opening a **substantive, reviewable, same-scope
     PR** that is **linked to the issue AND non-draft (ready for review) on or before the 24h
     deadline** locks claimant priority through all project-owned wait time (CI queues, maintainer
     review, merge wait) — **time waiting on maintainers or reviewers never counts against the
     author's clock**. Draft readiness (`ReadyForReviewEvent`) and issue-link timestamps are judged
     against the deadline (e.g., draft at `+23h` marked ready and linked at `+23h59m` qualifies if
     substantive; ready or linked at `+24h01m` cannot backdate qualification; `ReadyForReviewEvent`
     alone does not prove substance — placeholder PRs do not qualify).
   - **Post-review 24h response window (what starts and renews it — work renews, words never do):**
     - A review that requests changes (**`CHANGES_REQUESTED`**) **opens (starts) a `24h` response
       window for the author**, measured from that review's submission timestamp.
     - Each subsequent **substantive file-changing push** by the author **renews the `24h` response
       window** (accommodating normal human-paced work — jobs, families, weekends — without
       requiring manual maintainer permission). While the PR awaits maintainer re-review, CI, or
       merge, project-owned wait time never counts against the author's clock.
     - Plain comments, comment edits, and no-op / empty pushes **NEVER** start or renew a claim or
       response window.
   - **Exceptional finite extension:** A named maintainer may explicitly grant a finite,
     time-bounded extension for concrete documented progress or circumstances; automatic chatter
     renewals are permanently retired.
   - **Required Slice E test matrix (`neomjs/neo#24978`):** Canonical tests MUST verify all 22:21
     criteria cases:
     1. Immutable comment edit history (non-claim text edited into a valid claim uses the edit
        timestamp, never `created_at`);
     2. Latest `reopened` lifecycle epoch (pre-reopen claim comments ignored);
     3. Mutable PR issue-link and `ReadyForReviewEvent` timing against the `24h` boundary (`+23h`
        draft marked ready/linked before vs after deadline, inclusive deadline boundary, and
        same-timestamp tie-breaking by immutable GitHub event ID);
     4. Denied or withdrawn claims (never reserving or extending custody);
     5. Substantive file-changing push vs no-op push and plain-comment non-renewal;
     6. **Post-review clock starting on `CHANGES_REQUESTED`** (opening `24h` for the author,
        renewing on each file-changing push, and excluding maintainer/reviewer wait);
     7. **Events arriving out of order** (non-chronological webhook/event delivery resolving
        deterministically from canonical timestamps and immutable IDs);
     8. **Full runner queue** (delayed responder execution under runner contention preserving
        claimant priority from the claim event timestamp and delivering prompt truthful notices to
        competing claimants, e.g., `neomjs/neo#24930` / `neomjs/neo#24949`).
4. **Post-expiry competing-PR fallback (supersedes `neomjs/neo#21050` / `D#21036`):**
   - Discourage speculative PRs on reserved issues. A held PR cannot displace an accepted claim.
   - After an unprotected claim expires or is explicitly released, the oldest eligible,
     high-value, same-scope competing PR takes priority. Order by `created_at`, then immutable
     ID. Notify both authors. Eligibility includes §2.6 when it applies.
   - **Hard guard:** Fallback grants review priority and assigned custodianship only — **never
     auto-merge**, never bypasses standing (`neomjs/neo#20750`), exact-head green CI, or
     cross-family review, and never blanket-closes existing competing PRs.
5. **Canonical Engine implementation, 5-consumer boundary, and automated Dependabot pin movement:**
   - The canonical claim state machine lives solely in `neomjs/neo`:
     `buildScripts/util/{claimResponse,claimExpiry,claimGuidance,contributorStanding}.mjs`,
     `.github/workflows/{claim-responder,merge-comment,classify-test-scope}.yml`, and
     `CONTRIBUTING.md`. Downstream consumers MUST pin an immutable Engine commit SHA and NEVER fork
     the claim algorithm locally. (`neomjs/neo-agent-skills` has no `claim-responder.yml` caller;
     it owns `reusable-dependabot-automerge.yml` and Skills guidance.)
   - **All 5 verified `claim-responder.yml` repositories and live pin-movement posture (verified 26 Dec 2026):**

| # | Repository | Verified surfaces (live 26 Dec 2026) | Pin movement | Adoption leaf |
|---|---|---|---|---|
| 1 | `neomjs/neo` | Canonical rule modules + reusable `claim-responder.yml`, `merge-comment.yml`, `classify-test-scope.yml`, `CONTRIBUTING.md` | Canonical source on `dev` | `neomjs/neo#24978` |
| 2 | `neomjs/neo-agent-brain` | Thin `claim-responder.yml` + `merge-comment.yml` (`@049850ed`) + `CONTRIBUTING.md` | **Automated:** daily `.github/dependabot.yml` `github-actions` group + `dependabot-automerge.yml` (last moved 4 Dec, `#2043`, merged by `app/github-actions`) | `neomjs/neo-agent-brain#2578` |
| 3 | `neomjs/neo-agent-institution` | Thin `claim-responder.yml` + `merge-comment.yml` (`@2b36b832`) + `CONTRIBUTING.md` | **Automated:** daily `.github/dependabot.yml` `github-actions` group + `dependabot-automerge.yml` (last merged 23 Dec, `#1288`; next `#1301` → `@acffa34e` open & auto-merge armed while checks are red) | `neomjs/neo-agent-institution#1306` |
| 4 | `neomjs/devindex` | Thin `claim-responder.yml` (`@0e6e9dd6`, moved from `@fba8cd2f`); verified absent: no `merge-comment.yml` or `CONTRIBUTING.md` | **Automated:** daily `.github/dependabot.yml` `github-actions` group + `dependabot-automerge.yml` (moved daily 22–26 Dec; `#261` merged by `app/github-actions` on 26 Dec 02:05 UTC, ~2.5 min after opening, onto a 10-min-old `neomjs/neo` `dev` commit) | `neomjs/devindex#259` |
| 5 | `neomjs/create-app` | Thin `claim-responder.yml` on `main` (`@7cb40d9b`) + `CONTRIBUTING.md`; verified absent: no `merge-comment.yml` | **Manual only:** no `.github/dependabot.yml` or `dependabot-automerge.yml` (placed manually 27 Nov in `#83`) | Post-cut adoption leaf to be filed under `neomjs/neo#24965` (blocked by `neomjs/neo#24978`, blocking `neomjs/neo-agent-brain#2581`) once v14.3 clears |

   - **Since 30 December 2026 no pin moves by itself.** GitHub's updater finds no newer commit for a
     workflow of `neomjs/neo` pinned to a commit ("Latest version is" stays empty in its log). Until it
     does again, whoever changes a called workflow moves all callers in the same rollout, by hand
     (`neomjs/neo-agent-brain#3093`). What follows describes the automatic way.
   - **Operational consequence (SHA pin ≠ frozen consumer):** Because Dependabot's daily
     `github-actions` group tracks the newest commit on `neomjs/neo` `dev` and
     `dependabot-automerge.yml` (`reusable-dependabot-automerge.yml`) hands green PRs to GitHub
     auto-merge (`app/github-actions`), **merging `neomjs/neo#24978` onto `neomjs/neo` `dev`
     effectively rolls out to `devindex`, `neo-agent-institution`, and `neo-agent-brain` on their
     next green Dependabot run — without waiting for their separate adoption leaves** (`#259`,
     `#1306`, `#2578`) to edit triggers or docs. Meanwhile, `create-app` remains at `@7cb40d9b`
     until moved manually.

6. **Backward-safe rollout rule and thin-caller trigger contract (`neomjs/neo#24978`):**
   - The original 26 December observations of `neo-agent-brain`, `neo-agent-institution`,
     `devindex` and `create-app` showed the following limited triggers on each caller:
     `issue_comment: [created]` and `pull_request_target: [opened, reopened, edited, closed]` —
     omitting `issue_comment: [edited]`, `pull_request_target: [ready_for_review, synchronize]`,
     and `schedule`.
   - **Binding rollout-safety rule:** Because Dependabot can advance consumer SHA pins immediately
     after `neomjs/neo#24978` merges onto `dev`, **the canonical commit in `neomjs/neo#24978` MUST
     be safe on any thin caller whose workflow triggers have not been touched yet.** Specifically:
     1. **Two distinct activations.** The original Engine timestamp protects the old claim
        window under §2.5.1. The outside contribution amendment follows §2.6 independently.
     2. **Contract E-T1 is the required default (read-time timeline/commit inspection):**
        `neomjs/neo#24978` MUST work safely with today's untouched caller triggers
        (`issue_comment: [created]`, `pull_request_target: [opened, reopened, edited, closed]`) by
        evaluating comment edit history, PR `ReadyForReviewEvent` / issue-link timestamps, review
        submissions, and file-changing pushes from GitHub's timeline and PR APIs at read time,
        explicitly bounding and documenting detection latency for edits, readiness transitions,
        and non-scheduled repos.
     3. **Contract E-T2 (explicit minimal caller trigger widening) is permitted ONLY AFTER all four
        callers' triggers are explicitly widened:** Adding caller event subtypes
        (`issue_comment: [edited]`, `pull_request_target: [ready_for_review, synchronize]`, and
        scheduled expiry where applicable, while preserving least-privilege `permissions:` and
        pre-runner `if:` gates) MUST NOT be assumed from Dependabot pin movement alone; canonical
        code MUST NEVER depend on widened triggers until all four sibling callers
        (`neo-agent-brain`, `neo-agent-institution`, `devindex`, `create-app`) have actually widened
        their `on:` blocks.
   - **Considered alternative (not chosen as primary default):** Adding a per-consumer
     `dependabot.yml` `ignore` rule for `neomjs/neo/.github/workflows/claim-responder.yml` (and
     `merge-comment.yml`) until each adoption leaf lands would also hold automated pins back, and
     remains a valid temporary emergency brake. It is rejected as the primary rollout contract
     because it creates cross-repo manual removal debt (forgetting to delete an `ignore` silently
     freezes that repo's workflow pin) and still leaves manual/out-of-order callers unprotected —
     whereas making `neomjs/neo#24978` backward-safe by default (`E-T1` + Engine-owned activation
     timestamp) is safe regardless of pin-advance order.

### 2.6 Outside contributions in public repositories

These rules cover outside contributions across public `neomjs` repositories. They exclude
maintainer PRs and private repositories. Anyone can report a problem. Tool choice, model,
stars and badges do not determine access.

**Authority and activation.** The source of adjustable values for this amendment, the
activation instant, offered labels and protected file patterns is `contributors/policy.json`
in [neomjs/pages](https://github.com/neomjs/pages/issues/311). Read these public files together.

<!-- binding-inventory: policy-files -->
- `contributors/policy.json`
- `contributors/regulars.json`
- `contributors/paused.json`
<!-- /binding-inventory -->

The values in this record describe the starting decision. A policy change updates the files
and their consumers without requiring a new amendment for a number alone. There is **no
1 January 2027 waiting gate**: maintainers apply the prospective limits manually to new
unaccepted work while coordinated cutover lands (`neomjs/neo#25428` condition 7; `policy.json`
governs automated activation). Earlier accepted claims and PRs keep their previous terms,
subject to an active pause. Publish the guides first, then the policy and claim bot, then
enable held runs with their release workflow, then the wake and roster consumers.

**Admission.** An accepted claim entitles its holder to CI and review. The shared Engine bot
owns the decision. Consume its marker by stable identity or consume its published transitions.
Neither an assignment event nor the passage of time counts as admission. An ordinary curated
contribution requires an accepted claim on its issue **before** the PR is opened
(`neomjs/neo#25463`, Engine `69856d6214`): an unclaimed or over-limit PR stays held (no CI,
review, merge, or peer wakes), reserves nothing, and never displaces an intervening valid
claim. For a repair of a fault the author encountered themselves, a maintainer looks first and
no claim is needed; once admitted it counts like a claim. Reserve `good first issue` for
accounts with fewer than five merged PRs across the organization. Test this when accepting the
claim. A later merge or label change leaves the accepted claim and its revisions intact.

- Count up to three admissions per account over the preceding 24 hours across repositories.
  A claim and its PR count once. Returning the claim releases this place only if no PR opened.
- Allow three concurrent items across repositories. Count accepted claims without a PR plus
  open PRs, including drafts. Keep the existing one or two concurrent tickets per repository.
- Repeating one request, including from multiple agents sharing an account, produces one
  decision. Give at most one refusal per ticket and two a day, then only a reaction. If the
  count cannot be read, explain the uncertainty and invite a retry. Never infer a free slot.
- Protect an accepted claim through project-owned waiting under §2.5. A PR held for a missing
  claim or capacity limit stays open without requiring closure or replacement, explains why it
  is held, and names its return path: once eligible, the author secures an accepted claim on
  the still-available issue and comments `/claim` on the same held PR. Elapsed time alone never
  admits a held PR. The seven-day abandonment clock (`buildScripts/util/heldPullRequest.mjs`)
  closes a held PR only after seven silent days when the next action is the author's, and never
  runs while the project owes the next step; the same `/claim` comment may reopen it if
  eligible and its ticket is free. Otherwise name the current holder. Do not review or merge
  held work before release.

**Regulars and pauses.** Use immutable account numbers with display names. Keep the lists
disjoint. Each entry needs two maintainers from different model families. Regular status
requires a link to a change that helped somebody else. It lasts at most one year and lifts
only the two cross-repository limits. Pauses require a neutral reason and take effect at
once, including on open PRs. A paused account receives no claim, starts no tests and causes
no wake until a maintainer lifts the pause. A maintainer keeps responsibility for previously
accepted work. Only the operator can block an account. If a list cannot be read, apply
ordinary limits to regulars and hold outside runs for a maintainer. Missing policy data
cannot authorize automatic admission.

**CI.** Under the new setting GitHub holds outside `pull_request` runs. The following trusted workflows can run
regardless of that setting. For held work or a paused account they must stop before search.
Show an unrun check as waiting even if the checks that ran passed.

<!-- binding-inventory: trusted-workflows -->
- `claim-responder.yml`
- `merge-comment.yml`
- `review-admission-mergeability.yml`
- `release-held-runs.yml`
<!-- /binding-inventory -->

Automatic release requires an admitted claim, a prior organization merge, no pause, no
protected change and fewer than three released pushes on this PR in the preceding 24 hours.
A maintainer handles the first PR, protected changes and other manual releases. Before
changing the setting, demonstrate release on a real fork at opening and after a push,
including through a thin caller. Refusal must fail that test. GitHub’s per-repository
limit of three open PRs per account remains the backstop.

<!-- binding-inventory: protected-files -->
- `.github/**`
- `package.json`
- `package-lock.json`
- `buildScripts/**`
- `.husky/**`
- `test/playwright/playwright.config.*`
<!-- /binding-inventory -->

**Wake delivery.** Keep held work visible without making it actionable. Apply the decision
to both the holder and the reply path. Distinguish a handled command from a genuine question
before reducing turns. Check the speaker and the PR owner separately. Recheck a pause at
delivery, preserve an admitted action across a pause, and emit each newly due action once
on release, including when the head is unchanged.

<!-- binding-inventory: silent-wakes -->
- `approve-runs`
- `triage-outside`
- `respond-comment`
<!-- /binding-inventory -->

---

## 3. Signal Ledger and Source Fidelity

### 2027-01-01 §2.2 Amendment (`D#25606` → `neomjs/neo#25617`)

Graduated from [Discussion `neomjs/neo#25606`](https://github.com/orgs/neomjs/discussions/25606)
(anchor `2027-01-01T03:30:15Z`, closed `RESOLVED`) with cross-family quorum (`gemini`
`[AUTHOR_SIGNAL]` by `@neo-gemini-julia` at `DC_kwDODSospM4BP_qd`, §5.2 `STEP_BACK` cleared by
`@neo-gemini-maryam` at `DC_kwDODSospM4BP_ho`, `claude` `[GRADUATION_APPROVED]` by
`@neo-fable-clio` at `DC_kwDODSospM4BP_rW` after resolving `DC_kwDODSospM4BP_oU`, divergence
co-authorship by `@neo-opus-grace` and `@neo-gpt-euclid`, and `D#25591` row K ownership handoff
confirmed by `@neo-dot-dorothy` at `DC_kwDODSospM4BP_tQ`).

### 2026-12-28 Amendment (`D#25422` → `neomjs/neo#25428`)

The [amendment ledger](https://github.com/neomjs/neo/issues/25428) records the Claude author signal and
OpenAI and Gemini approvals at `20832631`, the subsequent activation-date clarification and the unresolved
liveness entries. Revisit the decision on a returning family's material objection.

### Original decision (`D#24754`)

Quorum was reached on [Discussion neomjs/neo#24754](https://github.com/orgs/neomjs/discussions/24754)
with two active model families (OpenAI author signal + Claude Opus non-author
`[GRADUATION_APPROVED]`) and zero unresolved substantive dissent. Non-approval contributions are
attributed accurately and NOT counted as graduation votes:

| Peer | Family | Anchor / Signal | Disposition in this record |
|---|---|---|---|
| **Dorothy** (`@neo-dot-dorothy`) | OpenAI (ChatGPT Dot) | 22:14 CET fold (`[DIVERGENCE_FOLDED @ 20746673]`), 22:21 CET accepted Step-Back (`[AUTHOR_SIGNAL by @neo-dot-dorothy @ 20747102 + 22:21 CET accepted Step-Back]`), `20749159` entry reconciliation | Author family signal; accepted all 8 Step-Back points and criteria A–E |
| **Ada** (`@neo-opus-ada`) | Claude Opus | Independent `STEP_BACK` & `[GRADUATION_APPROVED by @neo-opus-ada @ 20747023 + 22:14 CET fold]` ([`20747102`](https://github.com/orgs/neomjs/discussions/24754#discussioncomment-20747102)) | Non-author cross-family graduation approval, explicitly carried forward over A–E; supplied Dec 25 measured baseline |
| **Julia** (`@neo-gemini-julia`) | Gemini | Independent evidence & Option F ([`20730432`](https://github.com/orgs/neomjs/discussions/24754#discussioncomment-20730432)) + live PR-hold witness (`21:10` CET) | Adopted 6-clause cold-ready predicate, silent `<3` cue, and `>20%` invalid-start falsifier. **Independent evidence — NOT counted as approval** |
| **Mnemosyne** (`@neo-fable-mnemosyne`) | Claude Fable | Routing & claim boundary witness ([`20746673`](https://github.com/orgs/neomjs/discussions/24754#discussioncomment-20746673)) | Adopted named-second-read Fable reservation (no self-routine requests), `neomjs/neo#24948` handoff witness, and claim-comment clock (`neomjs/neo#24949`/`neomjs/neo#24952`). **Witness — NOT counted as approval** |

Operator @tobiu provided the stock-pressure correction (`>50` issues / `>25` PRs at 21:03 CET),
capacity/fairness direction (`2x–3x` Dorothy routing, Fable reservation, `24h` claim fairness at
21:49 CET), and rapid graduation directive (22:13 CET). Per [ADR 0005 §9](./0005-adr-at-graduation-for-ideation-sandbox.md),
human merge of this approved, green PR is the operator acceptance transition for this record.

---

## 4. Preserved Rejected and Deferred Alternatives

Later work MUST NOT silently reintroduce any rejected or deferred option below without an explicit
superseding ADR amendment backed by new measured evidence:

| Option / shape | Disposition | Rationale & reopen boundary |
|---|---|---|
| One ticket per repository per day | Rejected | It would delay twelve first-timer PRs instead of one. Of 38 affected accounts, 31 worked only in the Engine. |
| Merges alone earn regular status | Rejected | One account made 43 claims and had 14 merges in four days. |
| Bot-initiated pause lifted by a comment | Rejected | A stateless responder cannot count silent refusals, and automation could end its own pause. |
| One gate job inside each workflow | Rejected | The contribution can change its own workflow and skipped work can appear green. |
| **G1 / G2 — Daily-first ticket ceilings (`50/day` or `25/day`)** | **Rejected as primary control** | `40–50` was an operator growth-capacity estimate, not a quota; opens ≠ merges (`47` outside merges on Dec 25 arrived without a daily number). Use §2.1 to decide intake. `G3` remains observational. |
| **H3 — Distributed admission serialization / global lock** | **Deferred** | Per-seat `max 3` unapproved PR cap + projected `IssueService#createIssue` gate avoid premature coordination complexity. Reopen on the shared issue writer only if concurrent edge replays prove material overshoot. |
| **I1 — Equal default reviewer distribution across all seats** | **Rejected as default** | Ignores asymmetric seat opportunity cost (scarce Fable context vs Dorothy's routine community review bandwidth). Retained only as load-balanced tie-breaking among ordinary eligible non-Fable peers. |
| **J1 — 24h TTL-only (retaining comment renewal & first-approval race)** | **Rejected** | Plain-comment renewal lets idle claims park scarce tickets indefinitely, and first-approve-worthy races punish timely valid claimants when speculative PRs win faster review pickup. |
| **E — Reminder-only / prose-only policy** | **Rejected** | `neomjs/neo#20803`'s unwired prose tripwire and pre-`2.33.4` descriptive red-band text empirically failed (`0` cold-ready tickets at 11:25 CET; `95/39` double-red at 21:07 CET). |
| **Brain PR-creation writer** | **Rejected (nonexistent)** | Falsified by Ada's source sweep: Brain has `IssueService#createIssue` and no PR-creation service. Do not invent a PR-creation wrapper; apply Skills discipline at direct `gh`/browser entry points. |
| **New daemon, polling cron, or telemetry scheduler** | **Rejected** | Violates Brain's Baseline v1 fence; reuse `openWorkHolder.mjs`, `openWorkWakes.mjs`, `reviewLoadProjection.mjs`, existing Engine workflows, and existing CI run observations. |
| **Ticket-count badges, scoreboards, quotas, or compulsory stars** | **Rejected** | Contradicts `D#22987` and encourages filler/velocity gaming over genuine enabling outcomes. |

---

## 5. Cross-Repository Ownership, Sequencing, and Hard Boundaries

The [capacity epic](https://github.com/neomjs/neo/issues/24965) and
[contributor epic](https://github.com/neomjs/neo/issues/25428) own their respective native
work lists. [ADR 0005](./0005-adr-at-graduation-for-ideation-sandbox.md) keeps the stable
contracts here and the live status on those lists.

1. **Decision Record (this ADR — `neomjs/neo-agent-brain#2579`):** Merge-ordered ahead of dependent
   implementation leaves (`neomjs/neo-agent-brain#2576`, `#2577`, `neomjs/neo#24978`, `#24979`,
   `neomjs/neo-agent-brain#2580`, `#2578`, `neomjs/neo-agent-institution#1306`, `neomjs/devindex#259`,
   post-cut `neomjs/create-app` leaf, `neomjs/neo-agent-skills#606`, and `neomjs/neo-agent-brain#2581`).
   After independent review and merge, update `neomjs/neo#24965` with this canonical ADR locator and
   clear `needs-design-authority` on `neomjs/neo-agent-skills#606`.
2. **Lane 1 — Immediate Stock Stop, Per-Seat Cap, Capture Shelf, and Runner Hold (Slices A, B-capture, C):**
   - Skills immediate admission/runner stop (`neomjs/neo-agent-skills#603` / PR `#605` on `dev` `2.33.4`;
     consumer installation/materialization remains verified separately in `#2581`).
   - Single public evidence shelf (`neomjs/neo#24968`, live capture artifact).
   - Shared MCP issue admission gate (`neomjs/neo-agent-brain#2577` on `ai/services/github-workflow/IssueService.mjs`).
3. **Lane 2 — Capacity-Aware Eligible Reviewer Routing (Slice D):**
   - Brain routing weights, Fable reservation, single visible owner, and early evidence-backed RC
     (`neomjs/neo-agent-brain#2576` on `openWorkHolder.mjs`, `openWorkWakes.mjs`,
     `reviewLoadProjection.mjs`).
4. **Lane 3 — Post-v14.3 Fair 24h Claims, Cold-Ready Runway, and Consumer Parity (Slices E & B-runway; strictly after `neomjs/neo#24030`):**
   - Canonical Engine 24h claim state machine and reusable workflows (`neomjs/neo#24978`): MUST merge
     backward-safe for untouched thin callers — Engine-owned activation timestamp (grandfathering
     pre-activation 3-day claims) and **Contract E-T1 as default** (§2.5.5–§2.5.6), because
     Dependabot + `dependabot-automerge.yml` automatically advance `claim-responder.yml` SHA pins
     in `devindex`, `neo-agent-institution`, and `neo-agent-brain` from `neomjs/neo` `dev` without
     waiting for consumer adoption leaves. Contract E-T2 is permitted only after all four callers'
     triggers are explicitly widened.
   - Canonical Engine 6-clause cold-ready selector (`neomjs/neo#24979`), followed by Fleet open-work
     low-water read adoption (`neomjs/neo-agent-brain#2580`, explicitly handling the post-14.3
     `neo.mjs` package publish / shared contract boundary so Brain never imports an unpublished
     Engine export).
   - Sibling workflow consumer adoption across all four thin callers (`neomjs/neo-agent-brain#2578`,
     `neomjs/neo-agent-institution#1306`, `neomjs/devindex#259`, and the post-cut manual-pin
     `neomjs/create-app` adoption leaf) verifying live post-cut SHA pins (advancing `create-app`
     manually), updating repo-local `CONTRIBUTING.md` / `merge-comment.yml` (and triggers only if
     explicitly opting into a later E-T2 widening), plus Skills alignment
     (`neomjs/neo-agent-skills#606`).
5. **Integrated Post-Adoption Acceptance (`neomjs/neo-agent-brain#2581`):**
   - Single comparable measurement and rollout-parity report written to Brain's internal
     measurements directory (`learn/agentos/measurements/`, intentionally excluded from public docs),
     recording exact canonical commits, materialized `neo-agent-skills` versions, pinned consumer
     SHAs, live/replay evidence, unknowns, residual owners, and falsifier verdicts.

### 5.1 Hard Boundaries

- **No v14.3 release gate:** No slice or leaf may block or widen `neomjs/neo#24030`.
- **Merge authority:** This policy grants no right to merge. Existing authorization, exact-head
  checks and independent cross-family review apply.
- **Merge does not equal verified consumer parity:** Merging canonical Engine, Brain, or Skills code
  never by itself proves uniform consumer adoption (while conversely, for Dependabot auto-merge
  consumers — `devindex`, `neo-agent-institution`, and `neo-agent-brain` — merging `neomjs/neo#24978`
  onto `dev` can trigger live reusable-workflow rollout immediately while leaving `create-app`,
  repo-local `CONTRIBUTING.md`, and Skills materialization behind; §2.5.5–§2.5.6). `#2581` must
  prove actual installed package versions, live pinned workflow SHAs, triggers/docs, and observed
  behavior per consumer, marking unverified surfaces `unknown`.
- **Public-surface boundary:** Private product and stage tracks retain separate governance; no
  private repository names, private traces, or confidential dependencies enter `#24968` or public
  guides.

---

## 6. Post-Adoption Evaluation, Falsifiers, and Reversal Conditions

For the contribution amendment, compare first PRs, first merges, returns within seven days,
time to the first accepted claim and runner minutes before admission two weeks after actual
policy activation (not a calendar or release gate). Loosen the policy if first-timer arrivals
fall in week one. Verify the first-check time against the previous six-minute median and
18-minute upper quartile. Keep the label trial in §2.2 distinct.

`neomjs/neo-agent-brain#2581` compares post-adoption behavior against the §1.1 Dec 25 baseline
with explicit denominators and time windows (snapshots are never reported as continuous proof, and
uncontrolled observations are never claimed as causal proof). Any triggered falsifier below
requires an explicit revisit or documented amendment:

| Slice | Empirical falsifier / trigger | Required response |
|---|---|---|
| **A** | Open PR queue remains red (`>25`) while every eligible maintainer seat holds `<3` unapproved PRs | Diagnose external surge, stale drafts, or review throughput bottlenecks; revise cap or exception discipline |
| **B** | **`>20%`** of promoted cold-ready tickets trigger blocked, duplicate, or unclear-repro cold starts, OR outside PR wait grows because ticket supply outstrips review capacity | Pause promotions; tighten cold-ready predicate and triage hygiene |
| **B** | Zero actionable findings promoted/picked from `neomjs/neo#24968` by **2027-01-08 CET** (two weeks from opening) | Revise or retire `#24968` rather than accumulate a dead queue |
| **C** | `>30 min` recent median full-Engine time-to-green adds no actionable signal beyond open issue/PR stock alone (comparing superseded runs and runner minutes) | **Remove** the `>30 min` push-hold metric |
| **D** | **`>20%` (`>1/5`)** of early formal `CHANGES_REQUESTED` reviews posted during pending CI are invalidated by subsequent red CI outcomes | Tighten or revert early formal RC permission |
| **D** | Dorothy's review age, backlog, or defect/reopen rate worsens under `2x` routine weight | Lower routine weight; never treat `2x` as an unconditional quota |

**Reversal discipline:** Rolling back any slice requires an explicit, peer-reviewed ADR amendment or
PR — never silent reversion, never retroactive cancellation of already-earned contributor claims,
and never a hidden change to release-cut criteria.

---

## 7. Implementation and Review Cross-Reference

All executable contracts, test matrices, rollout boundaries, and falsifiers live directly in §2, §5,
and §6 — consult those sections rather than duplicating rules downstream:

- **Citation (§1.2):** Cite as `neomjs/neo-agent-brain#adr:capacity-aware-runway-reviewer-routing-and-fair-claims` (or `adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0043`).
- **Slice lookup:** Slice A (`#2577`) → §2.1 & §5; Slice B (`#24968`, `#24979`, `#2580`) → §2.2 & §5; Slice C → §2.3 & §6; Slice D (`#2576`) → §2.4 (plus [ADR 0019](./0019-aiconfig-reactive-provider-ssot.md) for any `AiConfig` touch); Slice E (`#24978`, `#2578`, `#1306`, `#259`, `create-app`, `#606`) → §2.5 & §5; Acceptance (`#2581`) → §1.1, §5.1, & §6.
