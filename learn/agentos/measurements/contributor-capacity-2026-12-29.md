# Contributor capacity and claim custody · 29 December 2026

**Acceptance is partial.** A local replay shortened a real contributor’s 24-hour window
by 41 minutes and 6 seconds. The bot had refused an earlier attempt with a reaction.
No premature release was observed. The installed GitHub Workflow still applied an older
admission contract, and two plausible samples of the same CI history gave opposite advice.

This is the measurement for [Brain #2581](https://github.com/neomjs/neo-agent-brain/issues/2581).
It follows the [A–E decision](https://github.com/orgs/neomjs/discussions/24754),
[capacity policy](../decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md)
and [successor scope](https://github.com/neomjs/neo/issues/24965). Times are UTC.
Each observation names its own window. The report confers no release or deployment authority.

## E · Which claim starts the clock?

The [first request](https://github.com/neomjs/neo/issues/25365#issuecomment-8173358828) at
03:45:40 on 29 December got an eyes reaction at 03:46:01. The [job log](https://github.com/neomjs/neo/actions/runs/52443454458/job/162231916257)
identifies a refusal after the reply limit. The same person [claimed again](https://github.com/neomjs/neo/issues/25365#issuecomment-8174202180)
at 04:26:46. The [acceptance marker](https://github.com/neomjs/neo/issues/25365#issuecomment-8174208967)
names that second request and promises 24 hours. An eyes count by itself cannot identify a refusal.

**Failed control.** Replay the post-withdrawal comments, assignment at 04:27:05 and a fixture
read permission through [evaluateClaimState](https://github.com/neomjs/neo/blob/6714a5bb88726d620c8ac554fa575a0195886243/buildScripts/util/claimResponse.mjs#L745-L796)
and [decideScheduledExpiry](https://github.com/neomjs/neo/blob/6714a5bb88726d620c8ac554fa575a0195886243/buildScripts/util/claimExpiry.mjs#L527-L565).
Mask identities consistently. Add a synthetic ready PR that changes one file and links the issue
when opened. Check the planned action at 06:17 on 30 December.

For the 04:00 PR, both clocks below refer to 30 December.

```mermaid
flowchart TD
    A["03:45:40<br/>Computed expiry"] -->|14 min 20 s| B["04:00:00<br/>PR ready"]
    B -->|26 min 46 s| C["04:26:46<br/>Promised expiry"]
```

| Synthetic PR opened 30 December | Observed reply history | Remove refused request only | Represent refusal with the written marker |
| --- | --- | --- | --- |
| 03:30:00 | Protect | Protect | Protect |
| 04:00:00 | Release | Protect | Protect |
| 04:26:46 | Release | Protect | Protect |
| 04:26:47 | Release | Release | Release |

The reader chose comment `8173358828` instead of accepted comment `8174202180`.
The [first run’s source](https://github.com/neomjs/neo/commit/663d5b20cb17144312191a08714232a1379cdee0),
[second run’s source](https://github.com/neomjs/neo/commit/6714a5bb88726d620c8ac554fa575a0195886243)
and all four caller pins below share the same Git blobs for these modules.
The [full reproduction](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8175061718)
records the failed case. Twenty other checks passed on the same modules covering edited claims,
equal-time ordering, repeated comments, withdrawal, reopening, the 24-hour boundary, draft and
link timing, a grandfathered claim, project wait and empty versus file-changing pushes after review.

**Two activations.** The [24-hour claim rule](https://github.com/neomjs/neo/blob/e148d02139d389844896389746debe921e3516e4/buildScripts/util/claimResponse.mjs)
took effect on 26 December at 10:00, with earlier promises protected. The separate
[admission policy](https://github.com/neomjs/pages/blob/06a6ea7cb54199be03f1dc79934b493ebfa7bfb7/contributors/policy.json)
took effect on 29 December at 00:00. It governs the date under §2.6. In the pinned evaluator,
a complete policy fixture changed from inactive one second before midnight to active at midnight.
The no-policy control returned the old January default. Incomplete policy returned unknown.
The [updated Engine default](https://github.com/neomjs/neo/issues/25454) cannot establish what an installed reader loaded.

## Where the rules actually ran

At 04:53 the [published Skills package](https://www.npmjs.com/package/neo-agent-skills/v/2.37.8)
reported version 2.37.8 and the same gitHead as [Skills `4ca8b07f`](https://github.com/neomjs/neo-agent-skills/tree/4ca8b07fda98541bc66b320a091f88b0b50749ff).
The table pairs each repository snapshot with its lock, reusable baseline tag and a **separate**
hosted installation receipt. Each linked job checked 40 materialized links without tracked or
shadowed entries. A successful CI install leaves the version in a running editor unknown.

| Repository and observed tip | Skills lock | Baseline tag | Hosted materialization on the named PR |
| --- | --- | --- | --- |
| [Engine `6714a5bb`](https://github.com/neomjs/neo/tree/6714a5bb88726d620c8ac554fa575a0195886243) | 2.37.8 | v2.37.4 | [2.37.8 on 25470](https://github.com/neomjs/neo/actions/runs/52429382031/job/162184793431) |
| [Brain `6b7eba2a`](https://github.com/neomjs/neo-agent-brain/tree/6b7eba2a566f7354cdbe1da6d7dbde0689e16c9e) | 2.37.8 | v2.37.4 | [2.37.8 on 2944](https://github.com/neomjs/neo-agent-brain/actions/runs/52449646272/job/162252331506) |
| [Institution `8afd7ccb`](https://github.com/neomjs/neo-agent-institution/tree/8afd7ccb8c31eef25ec3aa25fd9dc27cbf33f590) | 2.37.5 | v2.37.5 | [2.37.5 on 1395](https://github.com/neomjs/neo-agent-institution/actions/runs/52395276493/job/162069784387) |
| [devindex `3ff8489f`](https://github.com/neomjs/devindex/tree/3ff8489fb87fc732c695f4479c1277af385bf371) | 2.37.8 | v2.37.8 | [2.37.8 on 301](https://github.com/neomjs/devindex/actions/runs/52430355431/job/162187971577) |
| [create-app `d49ccfb9`](https://github.com/neomjs/create-app/tree/d49ccfb95931b4c6c12f25581162f008e762e102) | No root dependency found | No shared baseline found | Unknown |

In the measuring Brain checkout, `neo-agent-skills-materialize --check` reported 40 links
at **2.37.4**, even after the 2.37.8 lock landed. Institution’s lock named Brain
`8e552c2a97d4fd405c2d8bc29f6dbd788e42bdca` and Engine `0a67fce686de9ad7663ea6b09cf1f6d3637cd74f`.
The [27 December installed application](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8131351532)
ran Brain `91d1cf35` with Engine `79a04cac` and Skills 2.36.0 on disk.
No fresh application launch was used for this report.

All four downstream responders actually fetched Engine [`e148d021`](https://github.com/neomjs/neo/commit/e148d02139d389844896389746debe921e3516e4)
on `pull_request_target` runs in [neo-agent-brain](https://github.com/neomjs/neo-agent-brain/actions/runs/52453028873/job/162263491579), [neo-agent-institution](https://github.com/neomjs/neo-agent-institution/actions/runs/52400839713/job/162088572768),
[devindex](https://github.com/neomjs/devindex/actions/runs/52400851554/job/162088615015) and [create-app](https://github.com/neomjs/create-app/actions/runs/52400859318/job/162088643273). The same pin appears in all four held-run
callers and both merge-comment callers found (Brain and Institution). The responder callers
listen for new comments, PR lifecycle events and scheduled reconciliation. Only create-app
also included issue opening among those four. All five contribution guides describe 24 hours.
A hosted PR event proves the called revision. It cannot certify every claim event.
The [proposed Brain pin update](https://github.com/neomjs/neo-agent-brain/actions/runs/52449705468/job/162255282377)
introduced two caller-contract failures in its first comparison and was absent from this snapshot.

## A and B · Admission and meaningful work

At 05:09:49, separate open issue and open PR counts on the five public repositories included
drafts. For the maintainer check I matched the Brain roster by login, kept drafts and counted
anything without a current approval on that head. Counts group all sessions sharing an
account. There were no approvals on stale heads among the sampled roster accounts.

| Repository | Issues | PRs | Drafts in PRs | Most outstanding per roster account |
| --- | ---: | ---: | ---: | ---: |
| Engine | 191 | 18 | 3 | 1 |
| Brain | 152 | 8 | 1 | 2 |
| Institution | 22 | 4 | 1 | 1 |
| create-app | 15 | 4 | 0 | 0 |
| devindex | 19 | 2 | 0 | 0 |

Across the sample six roster accounts held eleven outstanding PRs, maximum three.
The [25 December observations](../decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md#11-measured-dec-25-2026-baseline-pre-adoption-anchor)
included 83 issues and 32 PRs at 21:20, and one account with 14 open PRs at 20:44.
Those earlier counts include different work and do not establish an effect of the cap.

**Installed mismatch.** At 04:47:52 the running GitHub Workflow reported
[`91d1cf35`](https://github.com/neomjs/neo-agent-brain/commit/91d1cf35fb9649f95418788d68e9273d40925278).
It includes original admission but predates [removing the Engine issue ceiling](https://github.com/neomjs/neo-agent-brain/pull/2830),
[review invitation purpose](https://github.com/neomjs/neo-agent-brain/pull/2909) and
[runway v2](https://github.com/neomjs/neo-agent-brain/pull/2928). Its handbook still listed
both ceilings and lacked `reviewPurpose`. The [ordinary write and exception](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8136264544)
on 28 December are the behavior witness. No synthetic public issue was filed to repeat it.

**Readiness.** At 04:57:56 I ran [the Fleet reader](https://github.com/neomjs/neo-agent-brain/blob/6b7eba2a566f7354cdbe1da6d7dbde0689e16c9e/ai/services/fleet/openWorkRunway.mjs#L113-L191)
locally with its [pinned Engine](https://github.com/neomjs/neo/blob/345978c8eac931dd842f788eed9227a39d69aa3c/buildScripts/util/contributorStanding.mjs).
Seven read-only GitHub responses yielded 78 unassigned search rows across the three labels,
45 distinct issues and 32 passing the v2 predicate. Zero mutations. Readers must still check any
specialized tool or hardware needs. For instance, [22800](https://github.com/neomjs/neo/issues/22800)
explicitly asks for a phone or tablet. The time spent below the threshold is unknown.
The measured reader uses a low-water mark of five and a target of five to eight. Keep the
[separate label trial](https://github.com/neomjs/neo/issues/25432) distinct from this observation.

**Retain the single [capture shelf](https://github.com/neomjs/neo/issues/24968).** The no-pickup
condition for 8 January 2027 was already disproved by 29 December. I followed five labeled
promotions with a shelf citation to merged work on
[25048](https://github.com/neomjs/neo/issues/25048),
[25088](https://github.com/neomjs/neo/issues/25088),
[25095](https://github.com/neomjs/neo/issues/25095),
[25115](https://github.com/neomjs/neo/issues/25115) and
[25466](https://github.com/neomjs/neo/issues/25466).
One first submission [closed without merging](https://github.com/neomjs/neo/pull/25092)
after unsuccessful verification, followed by [a merged delivery](https://github.com/neomjs/neo/pull/25380).
That is one failed submission in five promotions. It does not show that the ticket was
blocked, duplicated or unclear at pickup. The historical invalid-start rate remains unknown.
The capacity owner should retain original start conditions and revisit replenishment if
more than one in five promoted starts proves invalid or comparable response waits increase.

## C · Does runner time change a decision?

**Yes. Keep the time check and state the sample before using it.** At 04:57:56 the same
Engine v2 reader saw 191 issues and 18 PRs. Stock allowed another PR. Holding all seven
source responses fixed, the five latest full green PR runs gave 31.35 minutes and
`hold-runner-pressure`. Six gave 24.78 and `healthy`. The two signals disagree on a real
boundary. For this comparison use five, matching the [earlier crossing](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8132156417).
A larger window is a sensitivity check. Neither value measures developer speed.

| Creation window | PR runs | Cancelled / probable supersessions | Job-minutes | Full green | Median to green |
| --- | ---: | ---: | ---: | ---: | ---: |
| 25 Dec 15:00–21:45 | 136 | 18 / 17 | 21,133 | 37 | 45.28 min |
| 26 Dec 15:00–21:45 | 20 | 2 / 2 | 3,086 | 8 | 13.52 min |
| 27 Dec 15:00–21:45 | 31 | 1 / 1 | 5,877 | 18 | 15.07 min |
| 28 Dec 15:00–21:45 | 19 | 0 / 0 | 4,456.18 | 14 | 16.10 min |
| 29 Dec 00:00–04:31 | 17 | 0 / 0 | 3,042.40 | 6 | 24.78 min |

Rows 1–3 are [Emmy’s measured windows](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8132156417).
Rows 4–5 use [Engine Tests](https://github.com/neomjs/neo/actions/workflows/test.yml) runs for
`pull_request`, inclusive start and exclusive end. The short fifth window is a separate
decision sample. Time to green is creation to final successful update including retries.
I inspected 999 and 744 job records across all attempts, summing positive non-skipped
durations. Probable supersession requires a newer head of the same branch before cancellation.
The median excludes failed runs. Job-minutes include them. Six of the 17 early runs on
29 December ended in failure at observation.

For a full green I required the classifier output `e2e_selection=full`, unit, three
component shards and all declared browser shards passing. One [full browser selection](https://github.com/neomjs/neo/actions/runs/52329548835/job/161855280069)
lacked the component set. Selected runs and pushes do not enter these medians.
The six qualifying completions on 29 December, newest first, took
[936](https://github.com/neomjs/neo/actions/runs/52449195750),
[1,881](https://github.com/neomjs/neo/actions/runs/52442572310),
[1,093](https://github.com/neomjs/neo/actions/runs/52436671793),
[5,825](https://github.com/neomjs/neo/actions/runs/52426003273),
[1,975](https://github.com/neomjs/neo/actions/runs/52427144998) and
[1,007](https://github.com/neomjs/neo/actions/runs/52425431159) seconds. The extra signal
is observable. Savings in superseded runs or minutes cannot be attributed to it.

## D · Review custody and response

Count the first formal approval or change request by another team member on each outside
Engine PR opened in the same windows. Exclude bots and authors on the Brain roster or with
member, owner or collaborator status. Measure elapsed time from PR creation. Counts by
reviewer are anonymous.

| Window | Outside PRs / all | First disposition within 1 h | First dispositions by reviewer | Reopened |
| --- | ---: | ---: | --- | ---: |
| 28 Dec | 6 / 11 | 4 / 6 | 4, 1, 1 | 0 |
| 29 Dec | 6 / 8 | 3 / 6 | 2, 1, 1 | 0 |

All six on the 28th had a disposition. Median 33.49 minutes, longest 477.77 minutes.
At 05:24 on the 29th four had a disposition, with a median of 45.68 minutes among those
four. Both [25473](https://github.com/neomjs/neo/pull/25473#issuecomment-8173737286)
and [25475](https://github.com/neomjs/neo/pull/25475#issuecomment-8173879842) had maintainer
feedback on failing checks, but no qualifying formal review in their first hour.
Recheck waits with matched follow-up before changing weights. These are elapsed times
from opening, including time on CI and author repairs. Eligible-only waits and defect
rates by route are unknown.

For the three change requests in the second sample, 57, 57 and 60 returned check records
on the reviewed heads contained no run interval spanning the submission. Early invalidation
is unmeasured. Tighten the rule if later CI invalidates more than one in five early reads.

The [manual route](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8153950199)
and [request fallback](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8152369585)
do not establish a live weighted choice. [Held work](https://github.com/neomjs/neo-agent-brain/pull/2933)
and [standing review load](https://github.com/neomjs/neo-agent-brain/pull/2937) have source receipts.
The latter merged at 05:12:09, after this snapshot. Neither merge establishes installation.
Keep one reviewer and preserve prior engagement.

## E · Did the claimant get a response?

I matched unedited outside Engine comments beginning with `/claim` to bot receipts in the
two new creation windows, following replies through 04:59 on the 29th. For grants I matched
repository, issue, comment ID, effective time and 24-hour duration. For written refusals I
checked the next matching bot reply. I checked the two silent refusals against the public
reactions and workflow logs.

| Window | Commands | Grants | Written refusals | Reaction only | Median delay to response | Range |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 28 Dec | 12 | 7 | 5 | 0 | 26 s | 20–40 s |
| 29 Dec | 10 | 7 | 1 | 2 | 23 s | 19–82 s |

The earlier [26–27 December sample](https://github.com/neomjs/neo-agent-brain/issues/2581#issuecomment-8132156417)
found eight matching grants in 15–46 seconds. The new grant-only ranges were 20–40 and 19–39
seconds. Refusals include the [already-refused reaction](https://github.com/neomjs/neo/actions/runs/52448889405/job/162249844397)
at 04:28:15. A response time does not measure comprehension or correct custody.

## Remaining checks and owners

| Decision | Status | Who can establish the next fact |
| --- | --- | --- |
| A · Admission and cap | Installed mismatch, no breach in the account snapshot | Brain rollout owner checks a genuine ordinary Engine admission after an approved refresh and compares the live handbook. |
| B · Shelf and ready count | Pickup established, v2 measured locally | Engine maintainers retain the single shelf, verify prerequisites at promotion and follow the first attempt through disposition. Fleet confirms the deployed count. |
| C · Runner pressure | Time check changes a stock-only decision | Dorothy, owner of [Engine 24965](https://github.com/neomjs/neo/issues/24965), can record a common sampling convention and repeat matched windows before claiming savings. |
| D · Eligibility and early reads | Outcome unknown | Fleet and the review desk verify a natural eligible invitation, actual pickup, one holder, no routine reserved seat and the resulting review. Revisit weighting if waits or defects increase. |
| E · Claim clock | Failed for reaction-only history | Engine claim maintainers under [25428](https://github.com/neomjs/neo/issues/25428) reconcile the accepted receipt with prior refusals, replay expiry and priority, then verify every updated caller. |
