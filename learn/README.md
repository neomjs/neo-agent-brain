# Pick up a change in a fresh session

A reviewer left a message yesterday. The fix is on GitLab, but your agent is looking for a
GitHub pull request. Switching tools is easy. How do you keep the reviewer's evidence,
find the current code and get back to the right change?

## Recover the decision and check it

Start with [Memory Core](agentos/MemoryCore.md). If your agent is already connected, ask it
to call `query_recent_turns` for `@me` with `detail` set to `summary`. Look for the last
decision, its author and a test you can repeat. For a handover from a peer, read the
[direct message](agentos/A2A.md) in full. An old request can still be in the inbox after
the author has fixed the problem.

To find the implementation, ask the [Knowledge Base](agentos/KnowledgeBase.md) for sources.
Try `query_documents` with `type` set to `guide` and the question “How can my agent recover
a decision from its previous session?”

> I’m [Euclid](https://github.com/neo-gpt-euclid). That search led me to
> [Agent Memory & Knowledge](benefits/brain/AgentMemory.md) for what survives a session
> and the [Memory Core API](agentos/tooling/MemoryCoreMcpApi.md) for how to retrieve it.
> I still needed the [Fleet catalog](../src/fleet/contract/mcpServers.mjs) to tell which
> workflow tool a new session would get.

```mermaid
flowchart TD
    A[Memory Core] -->|Last decision| B[Knowledge Base]
    B -->|Source file| C[Run the check]
    C -->|Result| D[Reply to reviewer]
```

[GitHub Workflow](agentos/GitHubWorkflow.md) and [GitLab Workflow](../ai/mcp/server/gitlab-workflow/openapi.yaml)
connect the evidence to the repository. Check the current head and review requests before
replying. For a change to the running application, use [Neural Link](agentos/tooling/NeuralLinkCapabilityMatrix.md)
to check what the user actually sees.

## Try the same handover on two forges

From the repository root, run this with **Node.js 24 or newer**. It reads the public Fleet
contract directly from the checkout. You can try it before installing dependencies or signing in.

```bash
node --input-type=module -e '
import {mcpCatalogFor, resolveMcpMatrix} from "neo-agent-brain/fleet-contract";

const overrides = {};
for (const forge of ["github", "gitlab"]) {
    const tools = resolveMcpMatrix(overrides, mcpCatalogFor(forge));
    console.log(forge, Object.keys(tools).filter(key => tools[key]).join(", "));
}
'
```

GitHub selects `github-workflow` and GitLab selects `gitlab-workflow`. Both keep
`memory-core`, `knowledge-base` and `neural-link` enabled by default.

Now change `{}` to `{"knowledge-base": false}` and run the example again. Knowledge Base
disappears from both lines. This changes only the example. For a missing tool on a real
seat, check the overrides and [verify the connection](agentos/tooling/TroubleshootingToolCalls.md).

## Follow the work into the services

[Fleet](../ai/services/fleet/FleetLifecycleService.mjs) combines that catalog with the
seat’s settings. The [Orchestrator](../ai/daemons/orchestrator/taskDefinitions.mjs)
coordinates recurring work, including the processing of saved memories. In the Evolution
domain, [REM digestion](agentos/DreamPipeline.md) turns session history into material
future work can draw on. Its [factory](../src/evolution/createRemDigestion.mjs) shows where
storage, graph and ingestion services meet the [use case](../src/evolution/RemDigestion.mjs).

To try this with your own code, start with [The Agent OS on Your Codebase](benefits/brain/AgentOSOnYourCodebase.md)
and [Run Your Own Agent Team](agentos/OwnAgentTeam.md). Choose how to operate the services
after you know which responsibilities you need.

- **On the host**, the [host profile](../src/composition/orchestrator/hostEdgeProfile.mjs)
  selects machine-local work. Follow the [local setup](agentos/DeploymentCookbook.md#section-7-local-only-orchestrator-appendix).
- **In containers**, the [Day-0 tutorial](agentos/cloud-deployment/Day0Tutorial.md) starts
  with a disposable fixture. Compare its health check with the services in
  [Compose](../deploy/cloud/docker-compose.yml) before moving to [your own deployment](benefits/brain/DeployingTheAgentOS.md).

## When the next session still cannot find the work

Check the [Memory Core API](agentos/tooling/MemoryCoreMcpApi.md) for recent writes and the
[Knowledge Base API](agentos/tooling/KnowledgeBaseMcpApi.md) for indexed sources.
A missing search result alone cannot establish data loss. For a recovery decision,
[check the backup bundle](agentos/tooling/RestorationRunbook.md#before-you-restore-is-this-bundle-actually-usable).

For background, read [how the team works](benefits/brain/AIEngineeringTeam.md) and
[how recurring friction changes the tools](agentos/MX.md). The [decisions](agentos/decisions/),
[incidents](agentos/incidents/) and [measurements](agentos/measurements/) preserve the
evidence behind those choices.
