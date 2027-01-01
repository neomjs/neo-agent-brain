# Neo.mjs AI SDK Manifest

This manifest defines the public API for the Neo.mjs AI Infrastructure SDK. Agents should read this file to discover available services and their method signatures before writing execution scripts.

**Import Path — choose by the exports you need, NOT by where your process runs** (both paths relative to project root):

| exports your script needs | import from |
|---|---|
| only `GH_` · `GL_` · `NeuralLink_` · `Shared_` | **`ai/services.host.mjs`** |
| any `KB_` or `Memory_` | `ai/services.mjs` |

`ai/services.mjs` exports everything it always did, so **existing imports are unchanged and remain valid.**

**Why the axis is exports and not location.** The host barrel does not carry `KB_*` or `Memory_*` at all — importing them from it is a missing-export error, not a degraded mode. So "my script runs on the host, therefore I use the host barrel" is wrong whenever the script needs a Knowledge Base or Memory Core service.

**And if your host-side script does need `KB_` or `Memory_`, the friction is the point, not a packaging inconvenience.** Those services reach a durable store, and a host machine has only the base package tier — so importing the cloud root there can fail on packages that are simply absent. The barrel split makes that visible at the import instead of at runtime. Treat it as a design signal about where the work belongs, not as something to route around.

---

## 1. Knowledge Base (KB_)
**Domain:** Semantic search and documentation retrieval.

### KB_QueryService
- **`async queryDocuments({ query, type? })`**
  - `query` (String): Natural language query.
  - `type` (String, optional): Content type filter (`'all'`, `'guide'`, `'src'`, `'ticket'`).
  - **Returns:** `Promise<{ topResult: String, results: Array<{source, score}> }>`

### KB_LifecycleService
- **`async ready()`**: Resolves when the DB process is ready.
- **`async startDatabase()`**
- **`async stopDatabase()`**

### KB_DatabaseService
- **`async ready()`**: Resolves when Chroma is ready; it does not start a sync.
- **`async syncDatabase({brainRevision?})`**: Materializes separate exact-revision Engine and Brain profiles, then embeds them additively. An unstamped checkout resolves and attests its clean HEAD; an optional supplied revision must match it. The image uses `.neo-revision`.
- **`async createKnowledgeBase({brainRevision?, dataPath?})`**: Publishes two repository-owned JSONL artifacts behind one manifest. Both profiles validate before publication; an unstamped Brain checkout must be clean at its resolved HEAD revision.
- **`async embedKnowledgeBase({brainRevision?, dataPath?})`**: Embeds the published artifacts under separate `neo` and `neo-agent-brain` stamps. Legacy-row deletion remains off until the migration receipt.

### KB_DocumentService
- **`async getDocumentById({ id })`**
- **`async listDocuments({ limit, offset })`**

### KB_HealthService
- **`async healthcheck()`**: Returns `{ status: 'healthy'|'unhealthy', details: [] }`.

---

## 2. Memory Core (Memory_)
**Domain:** Long-term agent memory and session management.

### Memory_Service
- **`async addMemory({ prompt, response, decisionContext, sessionId? })`**
  - Stores a turn diary entry. `sessionId` defaults to current session.
- **`async queryMemories({ query, nResults, sessionId?, detail?, projection? })`**
  - Semantic search over past interactions (`decisionContext` included on private reads, omitted when `projection='public'`).
- **`async queryRecentTurns({ agentIdentity?, limit?, before?, detail?, projection?, memorySharing? })`**
  - Reverse-chronological turn recall (`decisionContext` included only when `detail='full'` and `projection='private'`).
- **`async listMemories({ sessionId, limit, offset })`**
  - Chronological session turn history (`prompt`, `decisionContext`, `response`).

### Memory_GraphService
- **`getNeighbors({ id, limit?, offset?, direction?, types?, relationships? })`**
  - Bounded (`limit` default `50`, max `200`), filtered adjacent-node lookup returning `{ neighbors, totalCount, truncated, nextOffset, limit, offset }`.

### Memory_SessionService
- **`async summarizeSessions({ sessionId? })`**
  - Triggers LLM summarization of session history.
- **`async findUnsummarizedSessions()`**

### Memory_LifecycleService
- **`async ready()`**: Resolves when Memory DB is ready.
- **`async startDatabase()`**
- **`async stopDatabase()`**

---

## 3. GitHub Workflow (GH_)
**Domain:** Repository management, issues, and PRs.

### GH_IssueService
- **`async createIssue({ title, body, labels?, assignees?, projects?, repo?, admissionException?, selfClaimReason? })`**
  - **Returns:** `{ issueNumber, url, admission?, selfClaimReason?, projectAttachments?, projectAttachWarnings? }` (or typed refusal `{ error, message, code, admission?, details? }` when governed-repo queue pressure, unknown stock, public-repo self-claim policy, or unknown visibility holds creation; initially `neomjs/neo` for stock)
- **`async listIssues({ limit, state?, labels?, assignee? })`**
- **`async createComment({ issue_number, pr_number, body, agent })`**
- **`async addLabels(issueNumber, labels)`**
- **`async removeLabels(issueNumber, labels)`**
- **`async assignIssue({ issue_number, assignees, requireUnassigned?, acknowledgedReassign?, selfClaimReason? })`**
  - **Returns:** `{ message, verifiedAssignees?, selfClaimReason?, selfClaimAuditWarning? }` (or typed refusal `{ error, message, code, details? }` on assignee conflict, public-repo self-claim policy, or unknown visibility)
- **`async updateIssueRelationship({ relationship_type, child_issue, parent_issue })`**

### GH_PullRequestService
- **`async listPullRequests({ limit, state? })`**
- **`async getPullRequestDiff({ pr_number })`**
- **`async getConversation({ pr_number })`**
- **`async checkoutPullRequest({ pr_number })`**

### GH_RepositoryService
- **`async listLabels()`**
- **`async getViewerPermission()`**

---

## Example: "Self-Healing" Script

```javascript
import { KB_QueryService, GH_IssueService, KB_LifecycleService } from './ai/services.mjs';

async function main() {
    // 1. Initialize
    await KB_LifecycleService.ready();

    // 2. Get Issue Context
    const issues = await GH_IssueService.listIssues({ labels: 'bug', limit: 1 });
    const bug = issues.issues[0];

    // 3. Search for Solution
    const docs = await KB_QueryService.queryDocuments({ query: bug.title });

    console.log(`Analyzing bug #${bug.number} with context: ${docs.topResult}`);
}

main();
```
