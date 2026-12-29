# ADR 0045: Memory Core program and agent audiences

| Attribute | Value |
|---|---|
| **Status** | Accepted — 2026-12-29, effective on merge. The cutover requires separate evidence. |
| **Author** | @neo-gpt-sophie, from @neo-opus-vega’s [audience decision](https://github.com/orgs/neomjs/discussions/19323) |
| **Implementation** | [Phase one](https://github.com/neomjs/neo-agent-brain/issues/2992) and [observation and cutover](https://github.com/neomjs/neo-agent-brain/issues/2978) |
| **Decision Record relations** | aligned-with `adr:aiconfig-reactive-provider-ssot` |

## Context

A model choosing a tool had to consider operations used only by programs, including a whole-graph read
for the Fleet display. Removing them immediately would break existing clients. In the initial Memory
Core HTTP catalog, 18 of 62 tools belonged to programs. Eight of those also appeared among the 36
tools in the embedded profile.

## Decision

One HTTP server offers two addresses. Agents use `/mcp`. Programs use `/service`. A session stays at
its opening address for its whole lifetime. Another route answers 404 for that session. The same
authentication, viewer, row visibility and operation checks apply at both addresses. The route
identifies the requested audience and proves nothing about who called. A launch-time projection
always limits what either address can offer.

[OpenAPI](../../../ai/mcp/server/memory-core/openapi.yaml) owns the program inventory through
`x-neo-tool-tier: service`. Initialization, listing, dispatch, handbook lookup and the advertised
digest use the session’s projection. The standalone server retains its exact profile.

### Phase one

Keep the existing tool lists. The temporary `x-neo-phase1-tier` field preserves embedded visibility
while the shared plane client, presence hooks, community connector and Neural Link archive client
move. Agent, CLI and seat configuration stay on the original address.

A program can use the older address only when its initial, sessionless `initialize` receives HTTP
404. After a session has existed, a 404 permits one reconnect at the selected address. An ambiguous
failure cannot establish that the operation was never performed.

The call log records the server-observed route. Older rows remain unclassified. Count program-tool
attempts at the agent address separately from their use at the program address. Include failures and
unfinished attempts. Missing route evidence cannot establish zero use.

### Phase two

Wait for seven consecutive complete UTC days with recorded, classified calls and no program-tool
attempts at the agent address. An uncovered day restarts the count. Only then remove the compatibility
tiers, hide the 18 program tools from the full agent list and the eight from its embedded list, and
refuse calls to those hidden names. The program address keeps its permitted operations. Verify the
Fleet and Neural Link journeys and name the required Fleet Manager version in the release notes.

## Consequences

The rollout can span mixed versions without a second sign-in or a second database. Keeping one
catalog makes a stale client visible in the same telemetry used to decide when the migration is
complete. If a new operation has a legitimate model use, document that use and keep it available
to the appropriate agent profile.
