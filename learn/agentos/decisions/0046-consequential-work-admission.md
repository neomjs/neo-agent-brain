# ADR 0046: When queued or resumed work may start

| Attribute | Value |
|---|---|
| **Status** | Accepted — design ratified 2027-01-02, effective only on operator merge of the approved, green [PR 3160](https://github.com/neomjs/neo-agent-brain/pull/3160) under [ADR 0005 §9](0005-adr-at-graduation-for-ideation-sandbox.md#9-status--lifecycle). |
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

The owner of `outcomeRef` can withdraw one attempt while still requiring the result, or stop the
entire outcome. Respect a direct stop immediately. If it exists only in chat, a file or a relay,
the receiving maintainer records its scope, source and who can lift it on the owning issue, PR
or task before handing work on. Share only information permitted there. A different consumer
can rely on the stop once it is on that record. If the record and the instruction conflict, keep
the affected work stopped while the owner resolves the conflict. Only the authority that owns
the stop can release it.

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
| Operation | Existing check at ratification | Required decision and control |
|---|---|---|
| `commission` | [The helper hook](https://github.com/neomjs/neo/blob/dbf3064455680bf01032dc249410bf3410edbc5a/.claude/hooks/helperCallGuardHook.mjs#L24-L43) checks the selected helper and model. | The caller corrects the order against the current owner. An isolated helper returns unresolved authority to the caller. Repeat without a hook. |
| `queued-task` | [The mailbox](../../../ai/services/memory-core/MailboxService.mjs) rejects a claim whose expected state is stale. | Read the current task before dispatch. A failed claim starts no worker. Verify a replacement can proceed. |
| `held-run` | [Outside-contributor admission](https://github.com/neomjs/neo/blob/dbf3064455680bf01032dc249410bf3410edbc5a/buildScripts/util/releaseHeldRuns.mjs#L225-L290) checks PR eligibility. [Each poll](https://github.com/neomjs/neo/blob/dbf3064455680bf01032dc249410bf3410edbc5a/buildScripts/util/releaseHeldRuns.mjs#L569-L580) rechecks open state and SHA. | Preserve explicit releases and accepted PRs. Recheck a later withdrawal even when the head is unchanged. |
| `engine-tests` | [The shared PR step](https://github.com/neomjs/neo/blob/dbf3064455680bf01032dc249410bf3410edbc5a/.github/workflows/test.yml#L81-L109) compares head SHAs only. | Require an open PR and the current head for PR work. A linked issue closed as `NOT_PLANNED` withdraws commissioned implementation. `COMPLETED` still allows requested post-merge diagnostics. Preserve independent push and manual runs. |
| `batch` | [The embedding service](../../../ai/services/memory-core/TextEmbeddingService.mjs) can check a maintenance lease’s `shouldYield` between chunks. | Each runner checks the work owner before independently dispatchable units. Withdraw after item one. A global stop ends that work while an individual item error leaves independent items runnable. |
| `pickup` | [The rotation builder](../../../ai/daemons/orchestrator/scheduling/sessionRotation.mjs) can include the seat’s [next dated item](../../../ai/services/graph/datedItemsSection.mjs) in its prompt. | Recheck the shared decision before spending on return, including manual starts, compaction and continuing goals. Repeat on a clean checkout without the sender’s files. |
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
operation on a stale order, valid successor and unrelated job. Count starts after the withdrawal,
false stops and costs before refusal, including abandoned work. Record unknown costs explicitly.
On an ordinary return, identify the evidence that changed a choice beyond or against the prompt.
Reopen the correction if the failure recurs.
