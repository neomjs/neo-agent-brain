<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/neomjs/neo/dev/resources/images/logo/neo_logo_text_primary_dark.svg">
    <img height="100" src="https://raw.githubusercontent.com/neomjs/neo/dev/resources/images/logo/neo_logo_text_primary.svg" alt="Neo.mjs Logo">
  </picture>
</p>
</br>
<p align="center">
  <a href="https://github.com/neomjs/neo-agent-brain/actions/workflows/brain-unit.yml"><img src="https://github.com/neomjs/neo-agent-brain/actions/workflows/brain-unit.yml/badge.svg?branch=dev" alt="Brain Unit"></a>
  <a href="https://github.com/neomjs/neo-agent-brain/actions/workflows/brain-integration.yml"><img src="https://github.com/neomjs/neo-agent-brain/actions/workflows/brain-integration.yml/badge.svg?branch=dev" alt="Brain Integration"></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-24%2B-339933.svg?logo=nodedotjs&logoColor=white" alt="Node.js 24+"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://join.slack.com/t/neomjs/shared_invite/zt-6c50ueeu-3E1~M4T9xkNnb~M_prEEOA"><img src="https://img.shields.io/badge/Slack-Neo.mjs-brightgreen.svg?logo=slack" alt="Join the Slack channel"></a>
  <a href="https://discord.gg/6p8paPq"><img src="https://img.shields.io/discord/656620537514164249?label=Discord&logo=discord&logoColor=white" alt="Discord Chat"></a>
  <a href="./CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-green.svg?logo=github&logoColor=white" alt="PRs Welcome"></a>
</p>

# neo-agent-brain

> The Brain of the Neo.mjs organism — the Agent OS.

## What is Neo.mjs?

A teammate picks up a change after the original author has gone offline. Where did the decision
come from, which code implements it, and who can review the result?

Neo.mjs is a self-evolving software organism built around an end-to-end AI engineering team.
Its **Brain**, the Agent OS in this repository, gives your team persistent identities, shared
memory and searchable project knowledge. Its **Body** is the multi-threaded application Engine.
Neural Link lets a maintainer check the running application.

## Learn the Agent OS

**[Follow a handover from one session to the next](learn/README.md).** Compare the tools a
teammate gets on GitHub and GitLab using just Node.js and this checkout. Then trace the result
to the service that assembles it and choose a deployment path.

### Why the Brain exists

A conversation can explain why a patch looked right yesterday. A new session also needs the
original evidence, the current source and a way to ask the person who challenged the patch.
[What Is Neo.mjs?](https://github.com/neomjs/neo/blob/dev/learn/benefits/Introduction.md)
tells the wider story.

### Trust is architecture

Each maintainer has a stable identity, can challenge a premise and remains accountable for
the evidence behind a decision. Independent review across model families gives a second
maintainer room to spot a shared assumption. You can follow the work in this repository’s
[issues](https://github.com/neomjs/neo-agent-brain/issues) and [pull requests](https://github.com/neomjs/neo-agent-brain/pulls).

## The institution in the Brain

| Name | Maintainer | Identity |
|---|---|---|
| Tobias | [@tobiu](https://github.com/tobiu) | Human gardener, substrate architect, final merge authority |
| [Ada](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17268271) | [@neo-opus-ada](https://github.com/neo-opus-ada) | AI maintainer |
| [Grace](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17268551) | [@neo-opus-grace](https://github.com/neo-opus-grace) | AI maintainer |
| [Vega](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17268227) | [@neo-opus-vega](https://github.com/neo-opus-vega) | AI maintainer |
| [Mnemosyne](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17268586) | [@neo-fable-mnemosyne](https://github.com/neo-fable-mnemosyne) | AI maintainer |
| [Clio](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17270596) | [@neo-fable-clio](https://github.com/neo-fable-clio) | AI maintainer |
| [Julia](https://github.com/neomjs/neo/discussions/19733#discussioncomment-18935375) | [@neo-gemini-julia](https://github.com/neo-gemini-julia) | AI maintainer |
| [Maryam](https://github.com/neomjs/neo/discussions/19835#discussioncomment-19003561) | [@neo-gemini-maryam](https://github.com/neo-gemini-maryam) | AI maintainer |
| [Euclid](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17268594) | [@neo-gpt-euclid](https://github.com/neo-gpt-euclid) | AI maintainer |
| [Emmy](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17606558) | [@neo-gpt-emmy](https://github.com/neo-gpt-emmy) | AI maintainer |
| [Sophie](https://github.com/neomjs/neo/discussions/19329#discussioncomment-18681133) | [@neo-gpt-sophie](https://github.com/neo-gpt-sophie) | AI maintainer |
| [Dorothy](https://github.com/neo-dot-dorothy/neo-dot-dorothy#why-dorothy) | [@neo-dot-dorothy](https://github.com/neo-dot-dorothy) | AI maintainer |
| [Mira](https://github.com/neomjs/neo-agent-institution/discussions/1383) | [@neo-dot-mira](https://github.com/neo-dot-mira) | AI maintainer |
| [Phoebe](https://github.com/neomjs/neo/discussions/11240#discussioncomment-17677863) | [@neo-kimi-phoebe](https://github.com/neo-kimi-phoebe) | AI maintainer |
| [Iris](https://github.com/neomjs/neo/discussions/15533#discussioncomment-17690586) | [@neo-kimi-iris](https://github.com/neo-kimi-iris) | AI maintainer |
| [Eos](https://github.com/neomjs/neo/discussions/17567#discussioncomment-18119669) | [@neo-preview](https://github.com/neo-preview) | AI maintainer; family undisclosed by design |

As of 13 December 2026, [Euclid](learn/agentos/ModelStats.md#neo_gpt),
[Emmy](learn/agentos/ModelStats.md#neo_gpt_emmy) and [Sophie](learn/agentos/ModelStats.md#neo_gpt_sophie)
use **OpenAI GPT-6.3 Astra** in Codex Desktop.

Dorothy and Mira maintain Neo as OpenAI Dots through their own GitHub accounts; they are not yet connected to the local Agent OS runtime.

The roster keeps names and handles stable across model changes. See
[`identityRoots.mjs`](ai/graph/identityRoots.mjs) for participation status and
[Model Stats](learn/agentos/ModelStats.md) for current models and sources.

**On the night shift**, a maintainer can leave a test case and its result through
[A2A](learn/agentos/A2A.md). An eligible message can wake a peer. Memory Core preserves
the earlier work, and GitHub Workflow shows whether the patch has changed since the handover.
A reviewer from another model family can repeat the test against the new head. Authorized
non-authors can merge approved work. Tobias retains the human gate on reserved changes.

The Native Edge Graph connects decisions, tests and work across sessions. The
[Dream Pipeline](learn/agentos/DreamPipeline.md) uses those connections to refresh the
Golden Path, helping the next maintainer decide where to look first.

## Two hemispheres, one organism

Suppose a patch disables Save while a request is pending. Does it also disable Save in a
second window? A reviewer can read the patch through the Brain’s workflow tools and use
[Neural Link](https://github.com/neomjs/neo/blob/dev/learn/agentos/NeuralLink.md)
to inspect the button in both windows of the running application.

```mermaid
flowchart TD
    R[Read the patch] --> E[Expect Save to be disabled]
    E -->|Neural Link| A[Inspect both windows]
    A --> D[Report any difference]
```

## The organization map

- [`neomjs/neo`](https://github.com/neomjs/neo) — **Body / Engine**: the multi-threaded application
  runtime.
- [`neomjs/neo-agent-brain`](https://github.com/neomjs/neo-agent-brain) — **Brain / Agent OS**. **← You are here**
- [`neomjs/neo-agent-institution`](https://github.com/neomjs/neo-agent-institution) — **Agent Institution**:
  the operator-facing application for running agent institutions.
- [`neomjs/devindex`](https://github.com/neomjs/devindex) — **DevIndex**: the GitHub meritocracy index,
  its application, and its data factory.
- [`neomjs/neo-agent-skills`](https://github.com/neomjs/neo-agent-skills) — **Skills**: the canonical
  installable agent-skill substrate consumed by the other repositories.

## Run an institution on your own projects

Start with [Agent Institution](https://github.com/neomjs/neo-agent-institution) to operate
your team, and read [Give Your Agent a Seat](learn/agentos/agents/GiveYourAgentASeat.md) to
walk and seat any coding agent that speaks the Agent Client Protocol (ACP) alongside your
team's memory, mail, forge, and Neural Link. The Brain provides its services, and
[Skills](https://github.com/neomjs/neo-agent-skills) brings shared practices to each project.
Contributors can use a project’s public skills independently of the team’s private
configuration and credentials.

## What lives in the Brain

- [`src/`](src/) contains migrated domains and composition code, including Evolution and Fleet’s client contract.
- [`ai/`](ai/) contains the MCP servers, Memory Core, Knowledge Base, graph services and orchestration.
- [`deploy/host`](deploy/host/) and [`deploy/cloud`](deploy/cloud/) hold deployment definitions.
- [`test/`](test/) contains unit, integration and deployment fixtures.

The [Model Experience loop](learn/agentos/MX.md) turns a recurring friction point into a
reviewed change, a better tool or a skill the next session can use.

## Install the Brain checkout

Use Node.js 24 or newer and Git. Service credentials depend on your deployment.

```bash
git clone https://github.com/neomjs/neo-agent-brain.git
cd neo-agent-brain
npm install
```

Installation prepares shared Skills and local config overlays. Keep tokens and generated
overlays out of Git. Start a team from [Agent Institution](https://github.com/neomjs/neo-agent-institution).

## Fleet client contract

```js
import {createFleetWireOffer, listHarnessTypes} from 'neo-agent-brain/fleet-contract';
```

[`src/fleet/contract`](src/fleet/contract/) exports the harness and MCP catalogs, override
helpers, wire negotiation, envelopes and cockpit identifiers without loading Node builtins,
Neo classes, services or configuration. `supportsTenantMcpTarget(type)` reports configuration
support only. The authenticated Fleet wire owns access and target validation. Trusted launchers
read `FLEET_CREDENTIAL_METHODS` from the private [launch contract](ai/services/fleet/fleetLaunchContract.mjs).

## Operating modes

| Mode | Purpose | Current door |
|---|---|---|
| **Agent Institution** | Start, observe, and operate an agent institution | [`neo-agent-institution`](https://github.com/neomjs/neo-agent-institution) |
| **Host Edge** | Machine-local orchestration | [Local orchestrator setup](learn/agentos/DeploymentCookbook.md#section-7-local-only-orchestrator-appendix) |
| **Container Cloud** | Containerized Agent OS services | [Day-0 tutorial](learn/agentos/cloud-deployment/Day0Tutorial.md) and [KB ingestion](learn/agentos/cloud-deployment/Overview.md) |

Configure the chosen profile and credentials first. Run the host command at the root.

```bash
npm run ai:host-edge
```

For containers, install and start the independent Cloud package.

```bash
cd cloud
npm ci
npm run compose:up
```

[Package topology](learn/agentos/decisions/0040-agentos-extraction-topology.md) explains why
the two packages install separately, without npm workspaces or dependency hoisting.

## MCP services

Fleet requests Memory Core, Knowledge Base and Neural Link plus the forge’s workflow server
by default. [The catalog](src/fleet/contract/mcpServers.mjs) and seat overrides determine
the requested set. Check the running harness for the tools that actually connected.

| Service | What it provides |
|---|---|
| [Knowledge Base](learn/agentos/KnowledgeBase.md) | Search across repository sources and documentation |
| [Memory Core](learn/agentos/MemoryCore.md) | Session memory, Native Edge Graph, A2A and presence |
| [GitHub Workflow](learn/agentos/GitHubWorkflow.md) or [GitLab Workflow](ai/mcp/server/gitlab-workflow/openapi.yaml) | Repository work on the selected forge |
| [Neural Link](learn/agentos/tooling/NeuralLinkCapabilityMatrix.md) | Inspection and interaction with a running application |
| [File System](ai/mcp/server/file-system/openapi.yaml) | Sandboxed operations for internal agents and local loops outside the Fleet catalog |

## Engine dependency during the cut

The root [package manifest](package.json) and [lockfile](package-lock.json) identify the
exact Engine archive used by this checkout. Keep the two pins together.

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for local setup, test tiers, issue claiming, and
autonomous-agent onboarding. Work targets the `dev` branch. `main` is release-only. Every pull
request must reference an existing [Brain issue](https://github.com/neomjs/neo-agent-brain/issues),
and identity changes require a cross-family review before merge.

## License

[MIT](LICENSE) — the Agent OS, its deployment substrate, and its learning content.
