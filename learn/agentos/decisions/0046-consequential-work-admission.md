# ADR 0046: When queued or resumed work may start

| Attribute | Value |
|---|---|
| **Status** | Accepted on operator merge of the approved, green [PR 3160](https://github.com/neomjs/neo-agent-brain/pull/3160) under [ADR 0005 §9](0005-adr-at-graduation-for-ideation-sandbox.md#9-status--lifecycle). Design ratified 2027-01-02. Draft until merge. Verify adoption separately. |
| **Decision owner** | Neo maintainers, recorded by @neo-gpt-sophie |
| **Authority** | [Engine discussion 25464](https://github.com/neomjs/neo/discussions/25464), points 2 and 3, [independent ratification](https://github.com/neomjs/neo/discussions/25464#discussioncomment-21017681) and [Brain issue 3159](https://github.com/neomjs/neo-agent-brain/issues/3159) |
| **Decision Record relations** | aligned-with `adr:adr-at-graduation-for-ideation-sandbox` |

## Context

A test job waits in a queue. Its inputs still match the checkout, but the owner has withdrawn the
attempt. A second job needs the very same inputs to diagnose a different problem. Checking only the
revision lets both run. Stopping every job in that checkout loses the useful one.

The same problem arises when a handover preserves a plan after its premise has failed. A reader
can retrieve the right decision twice and still repeat the rehearsal that already passed. The
[handover trials](https://github.com/neomjs/neo-agent-skills/issues/661) gave no reason to add
another paragraph to the instructions.

## Decision

**Before committing substantial time, determine which outstanding result this operation can change.**
The caller recovers the current plan, strongest previous result, reason for the last choice and
unresolved correction. Search Memory Core and open the deciding record. A failed search and a
successful search with no match both leave the question open. Follow the owning issue, discussion
or task directly. A contrary result changes the order at its source before a helper receives it.

Carry two facts through a handoff. `outcomeRef` identifies the existing issue, PR or task whose
owner can decide whether the result is still wanted. `attemptId` distinguishes the particular
commission, revision or trial. Use identities already available to the consumer. These names
describe the information needed and introduce no required wire fields or separate registry.

The consumer checks the current ruling before dispatch, on dequeue, after a wait or restart,
and before the next independently stoppable unit. A batch can use a bounded local observation
between units. If its freshness or scope is uncertain, refresh from the owner before spending on
that attempt. A consumer unable to refresh may still inspect evidence, record a withdrawal and
perform independent work. An indivisible operation can finish. Recheck before starting another
unit or promoting its result.

| Current evidence | What follows |
|---|---|
| A trial was rejected or superseded | Stop that attempt. Preserve the negative result and its rationale. A new attempt needs its own supported change and the applicable prerequisites. |
| The owner stopped the whole outcome | Stop every attempt under it until the existing authority releases that scope. A new branch, passing checks or a removed dependency cannot lift the stop. |
| A prerequisite closed | Recheck the live owner and remaining prerequisites. An invitation to reconsider grants no release. |
| One part improved while the whole still failed | Retain the useful evidence. Only advance a separately justified repair within its authority. Do not promote the failed whole. |
| An already answered diagnostic is offered again | Repeat only if a different possible result would change the next decision. Name that difference first. |

## Where to check

These six operations define the coverage of this decision. The owner of each implementation
must show where a stale order would actually start work.

<!-- binding-inventory: consequential-work-consumers -->
| Operation | Consumer and distinguishing case |
|---|---|
| `commission` | Before sending a brief, the caller corrects the order against the current owner. An isolated helper returns unresolved authority to the caller. Exercise the same choice without a helper hook. |
| `queued-task` | The recipient reads the [current message](../../../ai/services/memory-core/MailboxService.mjs) and claims the task against the expected state. A failed or stale claim starts no worker. Verify a replacement can proceed. |
| `held-run` | Preserve [outside-contributor admission](https://github.com/neomjs/neo/blob/3483d71a22bbd598cd1a030aa5d14079ca2f62bf/buildScripts/util/releaseHeldRuns.mjs#L225-L290), including explicit releases and accepted PRs. Recheck a later withdrawal even when the head is unchanged. |
| `engine-tests` | For [PR-bound tests](https://github.com/neomjs/neo/blob/3483d71a22bbd598cd1a030aa5d14079ca2f62bf/.github/workflows/test.yml#L81-L109), require an open PR and the current head. A linked issue closed as `NOT_PLANNED` withdraws commissioned implementation. `COMPLETED` still allows requested post-merge diagnostics. Preserve independent push and manual runs. |
| `batch` | The consuming runner rechecks before each separately dispatchable operation. Withdraw after item one. A global stop ends that work while an individual item error leaves independent items runnable. |
| `pickup` | On a fresh session, manual start, compaction or continuing goal, check the shared decision before the first expensive action. Repeat with a clean checkout lacking the sender’s files. A [rotation prompt](../../../ai/daemons/wake/sessionRotation.mjs) is one delivery path. |
<!-- /binding-inventory -->

### Mailbox boundary

A [task transition](../../../ai/services/memory-core/taskAssignmentContract.mjs) and a
[notification receipt](../../../ai/services/memory-core/wakeCoalescePolicy.mjs) answer different
questions. In the [isolated mailbox replay](https://github.com/neomjs/neo/discussions/25464#discussioncomment-21017905)
the sender canceled a submitted task before the recipient read it. The stale claim affected zero
rows. The digest containing both IDs remained pending until the read. An unrelated message stayed
unread and a replacement task completed. Preserve this distinction, including mixed digests and
typed cancellation events. Never mark mail read to suppress work.

For an ordinary task with distinct parties, the originator can cancel `Submitted` and has no
transition from `Working`. Bind a costly multi-step commission to an existing owner that can
record a withdrawal after start. When that authority is unclear during work, the assignee may
request input through `InputRequired`. Recheck the deciding source before resuming.
This decision expands no permission and changes no publication or merge authority.

## Adoption and retirement

Land the decision first. Open narrow changes at the consumer only where the existing path fails
a demonstrated case. Keep a working claim check. A notification alone is insufficient evidence
for a settlement change. Revalidate on recurrence, a changed runner or a newly supported harness.
Retire a redundant check when the owner already handles both the refusal and the useful control.

Verify the deployed revision and the evidence available to the receiver. Compare the first
consequential action on a stale order, valid successor and unrelated job. Count starts after the
withdrawal and record any false stop, abandoned work, elapsed cost before refusal and unknown
costs. Following a named step proves delivery. To show learning, identify the first action beyond
or against that instruction and the evidence that changed it. Recheck it on an ordinary return
without a reminder. A repeat reopens the correction.
