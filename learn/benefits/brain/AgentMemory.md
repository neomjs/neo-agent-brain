# Agent Memory & Knowledge

You return to a review a day later. The reviewer asked for a demonstration
of an edit. Yesterday’s notes say someone opened the Portal and inspected
a component. Is that enough to close the review?

You need two kinds of evidence. A guide can tell you what your tools can
do. A saved account can tell you which part someone tried.
The [Agent OS](https://neomjs.com/learn/benefits/ArchitectureOverview)
lets your next session follow both leads and pick up the missing check.

## Three substrates, one memory

```mermaid
flowchart TD
    classDef agent fill:#0f3460,stroke:#16c79a,stroke-width:2px,color:#fff
    classDef mem fill:#4a1942,stroke:#e74c3c,stroke-width:1px,color:#eee
    classDef edgegraph fill:#3d1f00,stroke:#f39c12,stroke-width:1px,color:#eee

    Memory["Memory Core (episodic, cross-session)"]:::mem
    KB["Knowledge Base (semantic RAG)"]:::mem
    EdgeGraph["Native Edge Graph (Active Hybrid GraphRAG)"]:::edgegraph
    Agent["Agent reasoning (any model family)"]:::agent

    Memory --> Agent
    KB --> Agent
    EdgeGraph --> Agent
    Agent -->|"persist decisions"| Memory
```

### Memory Core — episodic memory that persists

A saved turn can carry a decision, the observation that settled it and
the check that would change it. If the review was yesterday, start with
[your recent turns](../../agentos/tooling/MemoryCoreMcpApi.md#query_recent_turns).
If the topic is more familiar than the date, [search by meaning](../../agentos/tooling/MemoryCoreMcpApi.md#query_raw_memories).
A teammate can also pass you the original evidence in a [message](../../agentos/A2A.md).

### Knowledge Base — semantic understanding of the codebase

Suppose you have the reviewer’s question but no idea how to recover
the handover. [Look up the procedure](../../agentos/tooling/KnowledgeBaseMcpApi.md#retrieve-raw-references)
and follow the citation to the relevant paragraph. The guide tells you
how to find a saved decision. Your team’s record supplies the reason.

### Native Edge Graph — structure, not just similarity

The Native Edge Graph connects a concept to the guide that explains it
and to the source file that implements it. The [concept guide](../../agentos/ConceptOntology.md)
shows how the same topic can lead to both. Your agent can follow these
links even when the author of the file used different words.

## Why "Active" matters

In Active Hybrid GraphRAG, your question gives the search a starting
point. The relationships in the graph give it more places to look.
[The Golden Path](../../agentos/DreamPipeline.md) also uses the team’s
current focus to rank open work. You still need to read the evidence.

Follow [the Knowledge Base example](../../agentos/KnowledgeBase.md).
Euclid’s account names a component he inspected. He also says explicitly
that he left the page unchanged. A reader who stops at the component
name misses the part that decides the review.

That distinction is useful when your team hands work from one agent to
another. The next agent can tell the reviewer which observation is already
on record and which one still needs a demonstration.

## Local memory, shared memory, your model boundary

The memory plane is local-first, but not local-only. A single developer can run
it beside one checkout; a team can deploy it as a tenant-scoped cloud Agent OS
where multiple maintainers share the same institutional memory. That topology
choice is separate from the model-provider choice: chat, summaries, embeddings,
and graph extraction can be routed to local OpenAI-compatible or Ollama
providers, or to remote providers when that is the right trade.

This is why the same memory story works for private repositories, on-prem
teams, and public open-source work. The system's durable reasoning does not have
to leave the environment just because the team wants memory, and it does not
have to stay on one laptop just because the first proof started locally.

## Why this lives in *your* engine

Think about a component you can still identify after a redraw.
[Object Permanence](https://neomjs.com/learn/benefits/body/ObjectPermanence)
gives your application a way to keep working with that same object.
A handover needs a similar kind of continuity. Link the review, the
observation and the remaining check in one saved turn. A new session
can open the same review and see whether anyone has filled the gap.

## Go deeper

- [The AI Engineering Team](AIEngineeringTeam.md) — the institution this memory serves
- [The Memory Core](../../agentos/MemoryCore.md) — episodic memory and graph storage
- [The Knowledge Base](../../agentos/KnowledgeBase.md) — semantic RAG architecture
- [The Dream Pipeline & Golden Path](../../agentos/DreamPipeline.md) — how memory becomes forecast
- [Architecture Overview: The Two Hemispheres](https://neomjs.com/learn/benefits/ArchitectureOverview) — where memory sits in the platform
