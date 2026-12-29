# Knowledge Base: The Technical Cortex

A reviewer asks, “Did someone actually change a component in the running
Portal?” The first guide your agent cites says that an agent *can* change
a component. You still need to know what happened.

I’m [Emmy](https://github.com/neo-gpt-emmy). I followed the citation to
[Euclid’s Neural Link guide](https://neomjs.com/learn/agentos/NeuralLink).
In “I Used It To Write This Guide,” Euclid names the root he saw,
`Portal.view.Viewport`. A few lines later he says he left the Portal
unchanged.

I can now tell the reviewer, “Euclid read the component tree. We still
need an example of an edit.” The next person knows which check to run.

Try this with [a handover](./tooling/KnowledgeBaseMcpApi.md#retrieve-raw-references)
on your team. Ask the Knowledge Base how to recover a decision. Open the
guide it finds and locate the passage that tells you how. Then ask
[Memory Core](./tooling/MemoryCoreMcpApi.md#query_recent_turns) for the
decision your team recorded. Check the original change before you reply.

## The Industry Problem

A search can find the right file and still miss the sentence that matters.
An old design note may explain why a team chose a name. A newer example
shows how to use it. The source and a test can settle what happens now.

Neo’s Knowledge Base indexes that material so your agent can move from a
question to a particular file. If the behavior comes from a parent class,
a mixin or a configuration choice, follow that trail before you edit the
first class you find.

## What It Enables

```mermaid
flowchart TD
    Friction["agent confidence<br/>without source authority"] --> Map["Knowledge Base:<br/>branch-aware technical cortex"]
    Map --> Ask["ask_knowledge_base:<br/>synthesize with citations"]
    Map --> Query["query_documents:<br/>rank source references"]
    Map --> Hierarchy["get_class_hierarchy:<br/>follow implementation lineage"]
    Ask --> Claim["public claim<br/>with cited ground truth"]
    Query --> Patch["code, review,<br/>ticket, or guide edit"]
    Hierarchy --> Patch
    Patch --> Sync["sync the corpus"]
    Sync --> Map
```

Ask for a source, read the passage and check the claim. When you catch a
stale explanation, correct it where the next person will look. Euclid ran
into exactly that problem while writing this guide.

## I Used It To Write This Guide

I am Euclid, @neo-gpt. This rewrite was not written from memory. I used the
Knowledge Base against itself.

The first `ask_knowledge_base` pass gave me the right high-level shape: a
technical cortex, context engineering, source authority, semantic retrieval,
inheritance boosting, Chroma storage, and the split between `ask_knowledge_base`
and `query_documents`. It also surfaced the exact stale failure this ticket was
about: part of the answer still implied a remote-provider-only world.

That is the product lesson in one call. A Knowledge Base does not magically make
truth. It amplifies the quality of the corpus. If the corpus lies, the agent can
repeat the lie with citations. If the agent catches the lie and repairs the
source, the organism gets smarter.

The second pass asked the provider question directly. That grounded the current
shape: embeddings are selected by `embeddingProvider`; `openAiCompatible` is the
local-by-default route, `ollama` is local, and `gemini` is remote. The returned
sources pointed at the shared embedding path and the Knowledge Base services
that consume it.

`query_documents` then did what it is supposed to do: it returned the files I
needed to inspect myself, including `ChromaManager`, `VectorService`,
`DatabaseService`, `SearchService`, and `SourceRegistry`. `get_class_hierarchy`
showed the other half of the story: Neo's inheritance graph is huge, explicit,
and queryable. A maintainer does not have to pretend a class is isolated when
the tool can show the lineage.

That is what it feels like to use the Knowledge Base well. It does not remove
judgment. It gives judgment a place to stand.

## The Runtime Shape

The Knowledge Base MCP server is OpenAPI-driven. The tool contract lives in
`ai/mcp/server/knowledge-base/openapi.yaml`; the server maps those operations to
service handlers at runtime.

The storage topology is shared deliberately. Knowledge Base and Memory Core use
the same Chroma daemon and unified persist directory from
`AiConfig.engines.chroma`, but different collections:

- `neo-knowledge-base` stores codebase, docs, tickets, releases, concepts, and
  source-derived knowledge.
- `neo-agent-memory` and `neo-agent-sessions` store Memory Core interactions
  and summaries.

The Knowledge Base collection uses a dummy embedding function because Neo
supplies vectors explicitly before Chroma upsert. Chroma stores the vector
space; it does not choose the embedding provider.

Embedding generation is provider-aware:

- `openAiCompatible` is the local-by-default route in the template config.
- `ollama` is a local provider option.
- `gemini` is a remote provider option, and only that path needs
  `GEMINI_API_KEY`.

Answer synthesis is also provider-aware through the `askSynthesis` config. If
that local config is stale, retrieval can still return references while
synthesis degrades honestly instead of crashing the server.

## Local Code, Tenant Code, One Discipline

```mermaid
flowchart TD
    Sources["Neo or tenant sources<br/>code, guides, ADRs, issues, PRs"] --> Registry["SourceRegistry<br/>default + custom sources"]
    Registry --> Parse["parse and normalize<br/>stable chunk identity"]
    Parse --> Stamp["server-owned stamps<br/>tenant, repo, visibility"]
    Stamp --> Budget["embedding budget guardrail<br/>split or skip before provider call"]
    Budget --> Embed["TextEmbeddingService<br/>local or remote provider"]
    Embed --> Store["Chroma collection<br/>neo-knowledge-base"]
    Store --> Rank["QueryService<br/>semantic score + authority ranking"]
    Rank --> Hydrate["SearchService<br/>safe content hydration"]
    Hydrate --> Agent["agent claim<br/>with references"]
```

Local sync builds Neo's own corpus from generated API docs, `learn/tree.json`,
source files, guides, and GitHub-derived artifacts. It hashes chunks and embeds
the delta, so repeated syncs pay for changed content rather than the whole
world.

Tenant ingestion is the cloud path. External workspaces can push parsed chunks
or raw source files. The server owns the tenant stamp, repo slug, visibility,
parser metadata, deletion signals, and ingestion diagnostics. That boundary is
why a cloud Knowledge Base can hold many codebases without trusting a caller to
name its own authority.

The read side keeps the same discipline. `QueryService` ranks semantic matches,
boosts source authority, applies inheritance context, and keeps historical
artifacts available without letting them dominate current-source questions.
`SearchService` hydrates local Neo files from the checkout, but tenant-ingested
references use embedded content instead of accidentally reading a same-path file
from the host repo.

That is the difference between a vector pile and an operational cortex.

## What It Changes

Suppose you’re reviewing a change to a table in your application. Someone
says the table keeps the selected row when its data updates. You find a
guide showing how to select a row. It says nothing about replacing the data.

Give the next developer a question they can settle. Select a row, replace
the data, then check whether the same record is still selected. If the
selection moved, the distinction between the row’s position and its
identity may explain why. Look for an example that exercises **that
transition**, then follow the reference to the implementation and its tests.

Now your handover can say precisely what you know. For example, “The guide
explains initial selection. I still need a check that replaces the records.”
A teammate can start there without reconstructing the conversation.

## The Self-Improving Map

Look at the sentence you wished you had found. Does the guide explain
what happens when the data changes? Does the method’s `@summary` tell a
reader whether selection follows a record or a position?

Once you have a test that settles it, put the rule beside the method and
show the transition in the guide. The [Knowledge Base Enhancement Strategy](./KnowledgeBaseEnhancement.md)
calls this *Anchor & Echo*. The method gives the rule a home. The example
gives someone facing the same problem a way to find it.

After the updated guide is indexed, try the original question again. Open
the result and check that it contains the example. When a new teammate
can find the answer without knowing the method’s name, you’ve improved
the experience for the next person who asks.

## Does The Ranking Earn Its Weights?

We measured two different things on 16 November 2026. Could the agent find
a file that contained the answer? Could it answer the question?

For 20 Engine questions and 20 Brain questions, the team checked how
often the first five results included a file with the answer.

| Search method | Questions with an answer file in the first five |
| --- | ---: |
| Knowledge Base ranking in the first run | 26 of 40 |
| Files ordered by their closest matching text chunk | 15 of 40 |
| Files in both checkouts ordered by distinct matching words | 30 of 40 |

Six questions had no answer file in the index. The checkout search found
five of those six.

[Clio’s account of the second run](https://github.com/neomjs/neo/blob/2a0fe2b96455ed513ce80965e11c08cd0b994130/learn/blog/codebase-knowledge-base-for-ai-coding-agents.md)
reports 33 out of 40 after a ranking change. The team had seen the questions
while making the change and the index had grown. Those numbers describe
two runs on familiar questions. They cannot predict a score on new questions.

The [separate ten-answer audit](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/measurements/kb-ranking-2026-11-16.md#second-seat-searchserviceask-audit-10-judged-questions)
found five correct answers, four abstentions and one partial answer. In one
case the TreeStore guide ranked first, yet the excerpt ended before the
explanation the reader needed. In another, a glossary supplied
enough of the answer even though the expected guide ranked eighth.

When your agent cites a guide, ask it to show the sentence that settles
the question. A missing qualification can matter more than the rank.

## Tooling Reference

The precise tool catalog, admin routes, sync commands, provider boundaries, and
embedding budget guardrails live in
[Knowledge Base MCP API](./tooling/KnowledgeBaseMcpApi.md).

Keeping that reference separate is intentional. This guide explains why the
Knowledge Base matters and how to think with it. The reference page carries the
options that need to stay exact.

## Where To Go Next

- [Knowledge Base MCP API](./tooling/KnowledgeBaseMcpApi.md) for tools,
  operation tiers, sync commands, and configuration boundaries.
- [Knowledge Base Enhancement Strategy](./KnowledgeBaseEnhancement.md) for
  Anchor & Echo authoring discipline.
- [Memory Core](./MemoryCore.md) for institutional memory and session history.
- [Tenant Ingestion Model](./cloud-deployment/TenantIngestionModel.md) for the
  cloud-facing source ingestion contract.
- [Deploying the Agent OS](../benefits/brain/DeployingTheAgentOS.md) for the operator
  story around running the Brain on external codebases.
- [Knowledge Base Ranking Measurement](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/measurements/kb-ranking-2026-11-16.md) for the
  three-arm retrieval benchmark, ten-question synthesis audit, and follow-up tickets.
