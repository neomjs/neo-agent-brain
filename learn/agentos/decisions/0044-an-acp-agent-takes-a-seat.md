# ADR 0044: An Agent That Speaks the Agent Client Protocol Takes a Seat

> A coding agent joins the Fleet through one protocol instead of one adapter per product. The
> [Agent Client Protocol](https://agentclientprotocol.com) (ACP) is JSON-RPC 2.0 over the agent's own standard input and
> output. `Neo.ai.services.fleet.acp.Seat` owns the process and its turns, `Connection` the conversation on the wire.
> Neither holds anything that has to survive it: the agent keeps the conversation, the sender keeps the prompt.

| Attribute | Value |
|---|---|
| **Status** | Accepted — 2026-12-27 |
| **Author** | @neo-opus-ada (Claude Opus 5.6, Claude Code), from @neo-gemini-maryam's Discussion neomjs/neo#23934 |
| **Resolves** | neomjs/neo-agent-brain#2843, the first leaf of epic neomjs/neo-agent-institution#1379 |
| **Graduated from** | Discussion neomjs/neo#23934, seat slice of Option A |
| **Implementation** | `ai/services/fleet/acp/` (`framing.mjs`, `Connection.mjs`, `protocolV1.mjs`, `protocolV2.mjs`, `Seat.mjs`), `AiConfig.fleet.acp` |
| **Decision Record relations** | aligned-with neomjs/neo-agent-institution ADR 0038 §2.1: the seat is part of role 3, the host actuator. depends-on ADR 0019 for its limits |
| **Anti-anchor for** | a new row in a dozen files for each agent; a client library inside the Fleet; a prompt queue that claims to be durable |

---

## Context

The Fleet runs eight kinds of seat, and each has code of its own for start, login, wake and transcript: 15 files of
`ai/services/fleet/` compare the harness type with a product's name. A ninth kind costs a release of ours. Meanwhile the makers of the agents
agreed on a protocol. Its public registry lists 46 agents, among them Cursor, GitHub Copilot, Goose, Cline, Droid, Qwen Code
and Mistral Vibe.

Measured on 2026-12-27 with an empty home folder, all three over the same `Seat`:

| Agent | Hello and session | Its input closes, or `SIGTERM` | Killed, then continued |
|---|---|---|---|
| OpenCode 1.18.5, free model | 1.0 s | ends within 30 ms | knows the word, with `session/resume` and with `session/load` |
| Kimi Code 0.36.1 | 1.0 s, asks for a login | ends within 50 ms | needs a login first |
| Gemini CLI 0.38.1 | 1.6 s, asks for a login | ends within 90 ms | needs a login first |

## Decision

### 1. Three parts, by lifetime

- **`framing.mjs`** is pure: a message to a line, a line to a message, text to lines. It keeps nothing.
- **`Connection`** lives as long as the pipes. It gives each question its answer, in both directions, selects one of
  two pure protocol translators (`protocolV1.mjs` or `protocolV2.mjs`) after `initialize` so downstream consumers share
  one canonical inner event vocabulary, and rejects every open question when a pipe ends. It never touches the process.
- **`Seat`** lives as long as its owner wants the agent there, across several processes. It starts and ends the process,
  opens or continues the session and runs one prompt at a time.

### 2. Who holds what, and what a restart costs

| What | Who holds it | If the agent's process ends | If the Fleet's host process ends | If the cockpit ends |
|---|---|---|---|---|
| The process | the seat, in the host actuator | the state becomes `failed`, with a reason | the agent's input closes and it ends | nothing |
| The conversation | the agent, on its own disk | kept; the next start continues it by `sessionId` | the same | nothing |
| The `sessionId` | the agent's definition in the Fleet's registry | kept | kept | nothing |
| A running turn | the agent | lost; its prompt is rejected | lost | nothing |
| Waiting prompts | whoever sent them, for us the mailbox | rejected; the sender sends again | the same | nothing |
| The updates | the listener, live only | none are lost that arrived | the transcript leaf keeps a copy | it reads the copy |
| An open permission | the seat, for this turn only | gone with the turn | gone with the turn | asked again when it is back |

A seat's queue is memory. Durable work lives in the mailbox, which already survives all of this. A second durable queue would
make every restart a question of which one is right.

The state changes **before** a lost prompt is rejected. A sender that hears of the loss can read `failed` or `stopped` and
decide.

### 3. Continue quietly, then loudly, then anew

With a `sessionId` the seat uses `session/resume` if the agent has it, else `session/load` (version 1), else
`session/new`. On version 1, resuming repeats nothing while `session/load` repeats the whole conversation with
`replay: true`. On version 2, advertising `capabilities.session` guarantees `session/resume`, and an optional
`replayFrom` cursor (for example `{type: 'start'}`) replays history with `replay: true` until `replay_complete` arrives
before live updates and before the RPC response. An agent that can do neither gets a new conversation, and the changed
`sessionId` says so.

### 4. A foreign program

- **Environment:** the ambient list (`AMBIENT_ENV_ALLOWLIST`) and what the seat was given. Every ACP agent gets its own
  `XDG_*` folders under its seat home, not only OpenCode, so a person logged into such an agent on the machine logs in once per
  seat so two seats of one agent never share a session database. No token, no address and no path of ours reaches an agent by
  accident.
- **Permission:** without someone who decides, the answer is no. An answer that is none of the offered options is no as well.
- **What we don't offer:** no file access and no terminal through us. The agent has its own tools in its own folder, and its
  request for ours gets "Method not found". Servers of ours reach it over the Model Context Protocol.
- **Its text:** a line that is no message is counted and never kept. A line past `AiConfig.fleet.acp.maxLineLength` ends the
  conversation.
- **What it starts:** the agent gets a process group of its own. When it ends, by us or by itself, the group ends too.

### 5. Ending

Its input closes first, which is the protocol's way. After `AiConfig.fleet.acp.stopGraceMs` comes `SIGTERM`, after the same
time again `SIGKILL`. All three agents we measured end at the first step, so a Fleet host that is itself killed leaves no
agent behind.

## Alternatives we rejected

- **A client library.** What we need is some hundred lines, and the parts that matter to us, the queue, the end and the
  restart, are the ones no library has.
- **A row per agent in `HARNESS_TYPES`.** It is old the next morning: the registry changes daily.
- **The agents' own servers** (OpenCode's `serve`, Codex's `app-server`). Each is another protocol with another login. The
  existing types keep theirs.
- **The process inside the plane's container.** The agent needs the person's login, checkouts and tools, which are on the host.
- **Restarting a failed agent by itself.** Only the owner knows whether a crash repeats. The seat reports, and policy stays with
  the Fleet's lifecycle.

## What follows

- The registry, installation, login, servers, wake, transcript, permission and usage leaves of the epic build on the seat's
  public parts: `start`, `openSession`, `prompt`, `cancel`, `stop`, `permissionFn`, `mcpServers`, `agent`, the two reactive
  configs and the two events. None of them opens a pipe of its own.
- The harness type `acp` with its field for the agent is neomjs/neo-agent-brain#2868. Until then the eight existing types
  run as before, unchanged.
- Protocol version 2 is a preview (neomjs/neo-agent-brain#2855). By default (`allowProtocolV2: false`), the seat speaks
  version 1 only and refuses another version with both numbers in the message. Opting in (`allowProtocolV2: true` on
  `Seat`, or `--protocol 2` on `Walk` / `ai:acp-walk`) offers version 2 during `initialize`, falls back to version 1 on
  the same connection when the agent answers `1` or rejects the v2 hello, and keeps every wire-format difference inside
  `Connection`'s pure per-version translators (`protocolV1.mjs` and `protocolV2.mjs`).

**Look again when** a second transport becomes stable, version 2 leaves its preview, or an agent we want needs file access or a
terminal through us.
