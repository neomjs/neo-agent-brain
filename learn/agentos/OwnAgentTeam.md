# Provision Your Own Agent Team

Neo's Agent OS can run as your own local maintainer team inside a fork or a generated
`npx neo-app` workspace. This guide describes the local provisioning shape: stable
agent identities, identity-bound MCP harnesses, seeded Memory Core graph nodes, and
data isolation that keeps your team separate from the upstream Neo swarm.

The examples use `@acme-claude`, `@acme-gpt`, and `@acme-gemini`. Replace them with
handles that belong to your deployment.

## Local Boundary

A local agent team is not the canonical Neo maintainer swarm. Treat it as a separate
deployment with its own:

- GitHub accounts or stable local handles for each agent.
- `AgentIdentity` graph nodes in your Memory Core database.
- Harness configuration that pins each process to exactly one identity.
- Knowledge Base and Memory Core data roots, unless you intentionally connect to a
  shared team service.

Do not reuse upstream Neo identities such as `@neo-opus-ada`, `@neo-gpt`, or
`@neo-gemini-pro` for your own agents. Those handles carry upstream provenance
and review semantics.

## Identity Layers

Keep four identity layers separate:

| Layer | Own-team question | Neo substrate |
|---|---|---|
| Operational identity | Which account or local handle is making this request? | `NEO_AGENT_IDENTITY`, OIDC subject, or proxy header |
| Graph identity | Which node receives provenance edges? | The `AgentIdentity` node bound to the authenticated login — created on first contact when the authenticated source is listed in `auth.autoProvisionIdentitySources` (the PAT modes by default), looked up when it is not (`oidc` / `seat-token` by default); `ai/graph/identityRoots.mjs` only enriches Neo's own roster |
| Model lineage | Which model class, version, and capability profile is behind the handle? | `modelFamily`, capability fields, and ModelStats-style metadata |
| Social label | What should humans call this teammate? | `displayName`, docs, PR bodies, and A2A messages |

The handle should be stable. Put model-version churn in lineage metadata, not in the
handle, so historical memory remains queryable after provider upgrades.

## Choose Handles

Good handles are team-scoped and version-free:

```text
@acme-claude
@acme-gpt
@acme-gemini
```

Avoid handles like `@acme-claude-4-7` unless your deployment intentionally creates a
new identity every time the model version changes. That pattern fragments long-term
memory and makes review provenance harder to audit.

## Where Identity Comes From

A teammate's identity is the credential it presents, never a file entry. The plane's
`auth.mode` leaf (`ai/configBase.mjs`) selects the source — `'oidc'` (the default),
`'gitlab-pat'`, `'github-pat'`, `'local-bearer'` or `'seat-token'` — and
`ai/mcp/server/shared/services/AuthService.mjs` validates the credential and derives the
login from it. A seat the Fleet Manager starts carries its own PAT. The HTTP credential
and the stdio `NEO_AGENT_IDENTITY` pin (see *Bind Harnesses*) are two contracts: the pin
names the login a trusted local process speaks as; the credential is what the plane
verifies over HTTP.

Whether a missing `AgentIdentity` node is *created* or merely *looked up* is the resolved
provisioning policy, not a property of being authenticated. The formula
`auth.autoProvisionIdentitySources` (`ai/configBase.mjs`) defaults to the active PAT mode
under `github-pat` / `gitlab-pat` and to nothing otherwise;
`auth.autoProvisionIdentitySourcesOverride` widens or empties it. Under a listed source the
Memory Core server provisions the node when it builds the request context
(`ai/mcp/server/memory-core/Server.mjs`, `buildRequestContext`); under an unlisted source —
`oidc` and `seat-token` by default, or a PAT mode the override removed — it binds by looking
up an existing node and answers no node when none exists; `local-bearer` proves possession
only — it carries no user identity and names no teammate under any policy.
The GitHub workflow's write guard (`ai/graph/assertExpectedIdentity.mjs`) compares the
reference identity with the authenticated login and reads no roster. Nothing in this
section asks you to edit a file.

### The optional roster

`ai/graph/identityRoots.mjs` is the Neo team's own roster — display name, model lineage,
trust tier, participation status, the co-author email map beside it, the character
choices a teammate makes at naming. It enriches a login the plane already knows; it never
admits one. Other teams do not have this file and do not need it. If you want the same
enrichment for your team, keep one `AgentIdentity` entry per teammate with stable
account-level fields and model details in metadata:

```js
{
    id: '@acme-claude',
    type: 'AgentIdentity',
    name: 'Acme Claude',
    description: 'Claude-family maintainer identity for the Acme local Agent OS.',
    properties: {
        githubLogin: '@acme-claude',
        displayName: 'Acme Claude',
        modelFamily: 'claude',
        accountType: 'agent',
        trustTier  : TRUST_TIERS.PEER_TRUSTED,
        hosting    : 'cloud',
        family     : 'claude',
        tier       : 'frontier',
        participationStatus: 'active',
        statusReason       : null,
        authority          : null,
        since              : null,
        reactivationTrigger: null,
        createdAt          : new Date().toISOString()
    }
}
```

Use the upstream entries as shape examples, not as identities to copy. Your `trustTier`
choice is a deployment policy: local teammates can be trusted inside your team without
becoming upstream Neo maintainers.

## Seed The Graph (roster teams only)

Only a team that keeps the optional roster has anything to seed. After editing
`ai/graph/identityRoots.mjs`, refresh the Memory Core graph:

```bash
node ai/scripts/setup/seedAgentIdentities.mjs
```

The script is idempotent. Existing root nodes keep their creation provenance while new
nodes are inserted. Boot seeds no roster identity, so the script is how a roster reaches a
fresh Memory Core, and how it is refreshed after a roster change. A team without a roster skips
this section while its auth source is listed in `auth.autoProvisionIdentitySources` (the
PAT modes by default): its teammates' nodes appear with their first authenticated request.
Under an unlisted source (`oidc` / `seat-token` by default) the bind needs a node that
already exists — provisioned earlier under a listed source (the override can list `oidc`),
or kept as a roster entry — so a roster-less team on an unlisted source provisions its
nodes once through a listed source before relying on the bind.

## Bind Harnesses

Each harness process should pin its own identity with `NEO_AGENT_IDENTITY` in the MCP
server environment block. Use the bare login without `@`; Memory Core normalizes and
binds it to the `@`-prefixed graph node.

```json
{
    "mcpServers": {
        "neo.mjs-memory-core": {
            "command": "node",
            "args": ["ai/mcp/server/memory-core/mcp-server.mjs"],
            "env": {
                "NEO_AGENT_IDENTITY": "acme-claude"
            }
        }
    }
}
```

For stdio clients, `NEO_AGENT_IDENTITY` is the authoritative local identity pin. The
GitHub CLI fallback is useful for humans, but a team agent should not depend on an
ambient shell login.

### Fresh Codex helpers

On a managed macOS Codex seat, the operator can restrict helpers to Luna or Terra with a fresh conversation. Place a file named `.neo-codex-helper-policy.json` in the seat directory beside `harness/`. Its complete contents are:

```json
{"policy":"fresh-terra-luna"}
```

Choose **Start** in Fleet. Fleet writes the helper guard alongside its wake hook in the seat's `hooks.json` using the permanently stable, version-free `<userData>/brain/hooks/codex-hook-launcher` (`ADR 0034 §2.5`). A seat with the older inline guard or legacy `wake-artifacts-v1` command migrates on its next Start.

During **Start**, after verifying owner-only non-symlink (`0700`/`0500`) custody of `<userData>/brain/hooks/codex-hook-launcher`, Fleet reconciles and records Codex native trust (`trusted_hash` + `enabled = true`) strictly for Fleet's own exact `helper-guard` and `wake-admission` entries in `<codex-home>/hooks.json` through Codex's `app-server` and re-verifies them before spawning Codex Desktop — with no manual approval ceremony or terminal commands. Repository `.codex/hooks.json` project hooks and any non-Fleet user hooks are never modified or trusted by Fleet. Because both Fleet hooks target the permanently stable, version-free `<userData>/brain/hooks/codex-hook-launcher` across signed and unsigned packages alike (`ADR 0034 §2.5`), future Fleet, Brain, Electron, launcher-body, and helper-model updates keep `hooks.json` untouched and preserve `trusted_hash`. An already-running chat retains its earlier settings until the seat reloads.

Fleet keeps an existing supported Luna or Terra helper default and otherwise selects Luna. It updates its own marked paragraph in the seat instructions on subsequent starts. For each launch, explicitly select either family and set `fork_turns: "none"`. Give the helper the facts, file paths or symbols it needs in a brief. The guard rejects inherited history, unpinned bulk launches and resuming an unverified helper. A fresh helper still receives its ordinary system and workspace instructions.

### Temporary Desktop helper window

An operator can allow one additional model for a limited time on one enrolled Codex Desktop seat. Use the existing enrollment above. With a Fleet package that supports windows installed, place a separate `.neo-codex-helper-window.json` beside the enrollment in the seat directory. Both records must be regular files owned by the account running Fleet, mode `0600`, without links. Keep both outside repositories and the harness home. These are operator files. Processes with the same account and permission to write the seat directory share this trust boundary.

The window has exactly four fields. Use the seat directory name for `seat`, `gpt-6.3-astra` for `model`, and integer UTC Unix seconds for `start` and `end`. The start is inclusive and the end exclusive, at most six hours apart. Choose the end no later than the intended reset. Fleet checks the clock at each request. It cannot observe an early provider reset, so remove the window if the reset arrives sooner.

A missing, invalid, removed or expired window leaves the usual choices in force. A running helper finishes its current work. Further Astra turns require an active window and the usual proof of a fresh, open helper in the caller’s family. The window leaves fresh history, the thread cap, the default model and native hook trust unchanged. This optional declaration has no effect on a package that predates window support.

## Provision Git Commit Identity

`NEO_AGENT_IDENTITY` binds a harness to its Memory Core node, and a per-clone `GH_TOKEN`
routes GitHub API/CLI calls to the right account — but **neither sets git's commit
author**. That is a separate surface. If a clone has no commit identity, `git commit`
falls through to the global `~/.gitconfig`, so commits land authored as the human
operator instead of the agent.

This is easy to miss because **squash-merge can mask it**: when the repo's *squash merge
commit author* setting rewrites the squashed commit's author to the PR account, merged
history looks correct while local history, `Co-Authored-By` trailers, and any
rebase/merge-commit stay mis-attributed. Treat commit identity as load-bearing, not
cosmetic.

Derive the identity from the same source of truth as the rest of the setup — the
`AgentIdentity` `displayName` (social label) and the team email convention (here
`<handle>@acme.example`). **Do not hardcode handles that may change**; resolve them so a
later rename does not strand stale attribution.

### Primary: inject commit identity in the harness env

`GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables override **both** repo-local
and global config — but author and committer are **separate surfaces**, each with its own
precedence:

- **Author:** `--author` > `GIT_AUTHOR_*` env > `git config --local` > global.
- **Committer:** `GIT_COMMITTER_*` env > `git config --local` > global. `--author` and
  `GIT_AUTHOR_*` do *not* affect the committer.

Set **all four** (`GIT_AUTHOR_NAME`/`EMAIL` + `GIT_COMMITTER_NAME`/`EMAIL`) once per agent,
beside `NEO_AGENT_IDENTITY`, and every repo the process touches is attributed correctly on
both surfaces from a single shared clone:

```bash
export GIT_AUTHOR_NAME="Acme Claude"
export GIT_AUTHOR_EMAIL="acme-claude@acme.example"
export GIT_COMMITTER_NAME="Acme Claude"
export GIT_COMMITTER_EMAIL="acme-claude@acme.example"
```

Env injection is the robust shape because it cannot be forgotten per-clone — the
originating failure was an unconfigured clone falling through to the operator's global
identity. Use the agent's verified team email so commits link to its account (the push
token needs only write access; attribution follows the author, not the pusher, so one
shared write token can push every agent's commits each correctly credited). Never use a
`<noreply@*>` author/committer email.

### Fallback: per-clone repo-local config

For contexts without harness env injection — a manual shell, a one-off side-repo — set
repo-local identity per clone:

```bash
git config user.name  "Acme Claude"          # AgentIdentity displayName
git config user.email "acme-claude@acme.example"
```

Repo-local config is the fallback, not the primary, precisely because it must be repeated
for every clone and is the step that gets skipped.

### Verify (fail loud)

Before the first commit from a new clone or harness, confirm the effective author and
committer:

```bash
git var GIT_AUTHOR_IDENT
git var GIT_COMMITTER_IDENT
# → Acme Claude <acme-claude@acme.example> 1700000000 +0000
```

If this resolves to the operator's global identity (a personal name/email), **stop and
fix it before committing** — otherwise the agent silently commits as the operator.

## Isolate Memory Correctly

Local provisioning has three memory surfaces:

| Surface | Isolation lever | Shared by default? |
|---|---|---|
| Claude Code file-memory | Distinct repo clone or worktree cwd per teammate | No, if each teammate has a distinct cwd |
| Claude app sessions and transcripts | Distinct `--user-data-dir` when launching separate app instances | No, if each instance has its own user-data-dir |
| Memory Core MCP | Deployment-selected Memory Core graph and Chroma data | Yes, if teammates point at the same Memory Core |

The footgun is assuming `--user-data-dir` isolates everything. It does not redirect
Claude Code file-memory; file-memory is keyed by the project cwd. If two Claude
instances run from the same repo cwd, they can share the same file-memory folder even
when their Electron app data is separate.

The robust local setup is:

1. Give each teammate its own repo clone or worktree cwd. Fleet does this by construction: it
   provisions each agent's clones at `<NEO_FLEET_AGENTS_ROOT>/<id>/<owner>/<repo>`, beside its
   harness homes at `<id>/harness/<type>`.
2. Give each GUI app instance its own `--user-data-dir` when two instances of the same
   app need to run side by side.
3. Point all teammates at the same Memory Core only when you want shared team memory.

Memory Core's shared layer is identity-tagged by design. Separate identities preserve
provenance while still letting the team build common graph context.

### A Fleet seat's Memory Core is the plane's

On a Fleet that serves a plane (`fleet.planeBase` in plane-attach mode, or `fleet.localPlaneBase`
in own mode), every seat it starts reaches that plane's Memory Core and Knowledge Base over
Streamable HTTP (`/mc/mcp`, `/kb/mcp`). There is no per-seat `stdio` MC/KB store to choose: a seat
that writes where no peer reads is a silent fork of the team's memory, and resident full-plane
`stdio` MC/KB fallback is retired. A seat that cannot reach a plane refuses to start and says why
(`ai/services/fleet/resolveSeatPlaneTarget.mjs`):

- The Fleet must serve a plane (`fleet.planeBase` / `NEO_FLEET_PLANE_BASE` or
  `fleet.localPlaneBase` / `NEO_FLEET_LOCAL_PLANE_BASE`), or the seat must be bound to a connected
  tenant.
- It needs a managed repo, because Fleet renders the remote servers into its prepared workspace.
- Its harness must reach a remote Memory Core (harnesses with no remote Memory Core adapter, such as
  `native-neo`, refuse rather than fall back to a private per-seat store).
- On a connected plane (`fleet.planeBase`), Start binds the PAT already stored for the seat after
  the plane proves its identity and the matching Memory Core / Knowledge Base plane. In packaged own
  mode (`fleet.localPlaneBase`), Start mints a per-seat bearer token via
  `createOwnModeSeatTokenProvisioner` against `<userData>/brain/seat-tokens/registry.json`
  (`NEO_AUTH_MODE=seat-token`). In both modes, the binding is encrypted with the served `plane.id`
  and `plane.dataRoot`, then re-proven before each use. An explicit tenant target continues to use
  that tenant's credential.

`setPlaneCredential` (`{id, credential}`) remains an explicit set/rebind operation. Fleet proves that
credential on the plane and records which plane answered: the `plane.id` and `plane.dataRoot` its
`healthcheck` serves. A default-plane Start uses the existing registry PAT only when no binding is
present; a failed proof or write stops before checkout. Existing bindings are never silently
replaced. The identity and plane tuple are re-proven before each credential use, including wake
arming, so a plane recreated behind the same URL does not inherit the old binding.

When a seat's token expires, is revoked, or lacks required scopes, `replaceSeatCredential`
(`{id, credential, scope}`) replaces the stopped seat's credential coherently across the explicitly
selected durable bindings (`scope: 'forge'` for `credentials.enc` alone, or
`scope: 'forge-and-bound-plane'` for both `credentials.enc` and the seat's already-bound plane row
in `seat-plane-credentials.enc` without implicitly rebinding `plane.id` or `plane.dataRoot`):

- **Stopped-seat and profile-custody gate:** Replacement runs inside the seat's home queue and
  refuses while the seat is running, has a pending Start, or shares an open desktop/seat-home
  profile (`cause: 'seat-running'` or `'profile-in-use'`).
- **Pre-write proof and typed non-secret refusal causes:** Every selected use is proved before the
  first store write (`proveSeatForgeAccount` and, for `'forge-and-bound-plane'`,
  `probeSeatPlaneCredential` against the existing bound `plane.id` and `plane.dataRoot`). Start and
  replacement proof refusals emit typed non-secret `cause` and `surface` fields (`credentialRefusal`
  with `'authentication-rejected'` for generic 401/403, `'expired'`, `'revoked'`, or
  `'insufficient-capability'` only when provider response evidence explicitly establishes them,
  `'wrong-identity'`, `'plane-mismatch'`, `'transport-unavailable'`, and `'indeterminate'`).
- **Per-seat delta writes, durable incomplete-publication journal, and readback verification:**
  Both `credentials.enc` and `seat-plane-credentials.enc` are updated via per-seat delta writes over
  freshly read strict maps (never whole-file snapshot rollback that could clobber concurrent writes
  for other seats), bracketed by `seat-credential-replacements.json` and post-write readback
  verification of every selected store. If a crash or second-store write failure interrupts a
  `'forge-and-bound-plane'` replacement, the seat records `incomplete: true` and `Start` refuses
  (`FLEET_SEAT_CREDENTIAL_REPLACEMENT_INCOMPLETE`) until `replaceSeatCredential` reconciles both
  stores.
- **Explicit recovery receipt:** The returned `receipt` separates `persistedAuthority`
  (`forge: 'replaced'`, `plane: 'replaced' | 'not-selected'`), `carrier: 'deferred-until-start'`
  (workspace/carrier preparation happens on the next `startAgent`), and `session: 'stopped'`, with
  zero secret material echoed.

A tenant row keeps its connected tenant. Own mode now serves Memory Core and Knowledge Base over
Streamable HTTP on ephemeral private loopback ports behind Fleet Manager's fixed-port loopback
ingress (`NEO_FLEET_LOCAL_PLANE_BASE`, default `http://127.0.0.1:8084`, `NEO_AUTH_MODE=seat-token`,
`NEO_AUTH_SEAT_TOKEN_REGISTRY_PATH=<userData>/brain/seat-tokens/registry.json`), while keeping local
tool servers (`neural-link`, `github-workflow`, `gitlab-workflow`) and the detached `npx` standalone
Memory Core (`ai/mcp/server/memory-core/standalone.mjs`) on `stdio`. A Fleet serving neither
`fleet.planeBase` nor `fleet.localPlaneBase` refuses curated starts for non-tenant seats rather than
spawning private per-seat `stdio` MC/KB processes.

#### Own-mode cockpit quit and reopen (detached-seat reconnect)

When an owned packaged cockpit quits and reopens, `loopbackPlaneIngress` rebinds the same stable
loopback origin (`NEO_FLEET_LOCAL_PLANE_BASE`, default `http://127.0.0.1:8084`) with the same
persistent `seat-tokens/registry.json`, while the supervised Memory Core and Knowledge Base backends
start on fresh ephemeral loopback ports with empty in-memory Streamable HTTP session tables
(`Mcp-Session-Id`). Because an already-launched detached harness still holds its pre-quit
`Mcp-Session-Id`, its first post-reopen call receives `HTTP 404 {"error":"Session not found"}`:

- **Bridged harnesses (`claude-desktop`, `antigravity` via `fleetMcpLauncher.mjs` → `ai/mcp/client/stdioToStreamableHttp.mjs`):**
  `stdioToStreamableHttp.mjs` catches the `404` session expiry, surfaces a bounded non-replayed
  error (`Cause: http-404.`) for that in-flight call so side-effecting tool calls are never silently
  duplicated, discards the stale `Mcp-Session-Id`, and renews the remote session with a fresh
  `initialize` handshake against the unchanged loopback URL and bearer token without closing
  `stdio` — the next call on the same running bridge process succeeds with no manual reconnect or
  seat restart.
- **Direct Streamable HTTP harnesses (`claude-code`, `codex`, `codex-desktop`, `opencode`):**
  Their rendered `/mc/mcp` and `/kb/mcp` URLs and persistent seat bearer (`NEO_MCP_REMOTE_TOKEN`)
  remain valid across cockpit reopens — no manual token copy, rotation, or credential
  re-provisioning is needed. Clients that auto-reinitialize on MCP `404 Session not found` recover
  transparently; when a live detached session surfaces `404 Session not found` instead, recovery
  depends on whether the harness reconnects **in-process** (retaining its Fleet-injected
  `NEO_MCP_REMOTE_TOKEN` environment) or starts a **fresh process** (which only has the bearer if
  launched with that seat environment):
  - **In-process reconnect (retains `NEO_MCP_REMOTE_TOKEN`):**
    - **`claude-code`:** run `/mcp` inside the active session, select `neo-mjs-memory-core` and
      `neo-mjs-knowledge-base`, and choose **Reconnect**.
    - **`codex-desktop`:** open **Settings → MCP servers** and restart or toggle
      `neo-mjs-memory-core` and `neo-mjs-knowledge-base` inside the running app.
    - **`opencode`:** reconnect or toggle `neo-mjs-memory-core` and `neo-mjs-knowledge-base` in the
      OpenCode MCP panel.
  - **Fresh process relaunch (requires the seat's managed launch / env-reinject path):**
    If an in-process reconnect is unavailable (`codex` CLI — `codex mcp` exposes only `list`,
    `get`, `add`, `remove`, `login`, `logout`, with no `reconnect` subcommand) or fails to clear
    `404 Session not found`, start a fresh harness process through the seat's normal managed launch
    path (or from a shell that already carries that seat's injected `NEO_MCP_REMOTE_TOKEN` env,
    e.g., `codex` / `codex resume --last`, `claude`, reopened `codex-desktop`, or a fresh
    `opencode` session). Launching a fresh process from a plain shell without `NEO_MCP_REMOTE_TOKEN`
    fails bearer auth because the managed config references the environment variable rather than
    persisting the secret on disk.
  - **Automated proof boundary:** `ownModeMcpPlane.spec.mjs` proves that `loopbackPlaneIngress`
    rebinds the same origin and `seat-tokens/registry.json`, that running `stdioToStreamableHttp.mjs`
    child bridges auto-renew across rotated ephemeral backend ports, and that a fresh
    `StreamableHTTPClientTransport` handshake carrying the unchanged seat bearer succeeds; the
    per-harness steps above are operator recovery guidance for live direct clients.

### Bring an existing agent into a Fleet seat

Most teams do not start from zero: one Claude Code or Codex agent already runs by hand, with
months of markdown memory behind it. When the Fleet Manager takes that agent over it
provisions a *new* seat — a fresh clone at `<NEO_FLEET_AGENTS_ROOT>/<id>/<owner>/<repo>` and
a fresh harness home at `<id>/harness/<type>` — and hands the process its identity and its
PAT, so the old checkout's `.env` retires. Everything the harness keys by *path* stays where
it was, and the agent would boot with an empty memory index while every file it ever wrote
sits orphaned. The move is a copy, done before the first session, proven by a diff, and never
a move. Fleet also records the seat's directory on its registry row when it registers the
seat (`seatHome`) and refuses a later start whose agents root derives a different path, so a
changed root can never mint a second, empty seat; a seat registered before that record names
none and is bound once, deliberately, to the directory its files live in, and moving a seat
later ends with that record rewritten (`FleetRegistryService.relocateSeatHome`, compare-and-set
from the current value — `null` for the first bind), never with a fresh start.

Which files, and where they go, depends on the harness family Fleet launches — four
families, four homes (`ai/services/fleet/deriveHarnessLaunchSpec.mjs`):

| Fleet harness | The seat's home, as Fleet passes it | Where its markdown memory lives | Its window |
|---|---|---|---|
| `claude-desktop` | `<seat>/harness/claude-desktop` as `--user-data-dir` (and `CLAUDE_USER_DATA_DIR`) — the app profile only; the Claude Code inside keeps the default config root `~/.claude` | `<seat>/memory/` — Fleet pins it (below) | the app window; sign in there |
| `claude-code` | `<seat>/harness/claude-code` as `CLAUDE_CONFIG_DIR` — the whole config root moves with the seat, its `.claude.json` included (`<CLAUDE_CONFIG_DIR>/.claude.json`, as Fleet's launch contract documents and an isolated CLI run confirmed) | `<seat>/memory/` — Fleet pins it (below) | none (a supervised stream); the login is a command against that config root |
| `codex-desktop` | `<seat>/harness/codex-desktop` — `codex-home/` inside it is `CODEX_HOME`, `electron-profile/` is `--user-data-dir` | `<seat>/memory/` — imported boot files are projected through the home `AGENTS.md` | the app window; sign in there |
| `codex` | `<seat>/harness/codex` as `CODEX_HOME` | `<seat>/memory/` — imported boot files are projected through the home `AGENTS.md` | none; the login is a command against that home |

What Claude Code keys by the project — measured on the Desktop family with the default
config root:

| Surface | Where | In the move? |
|---|---|---|
| Markdown memory (the index and its files) | `~/.claude/projects/<project>/memory/` | Copy, into the seat's `<seat>/memory/` |
| Session transcripts | `~/.claude/projects/<project>/*.jsonl` | Optional — resume history only; the Memory Core is the archive |
| Project entry (allowed tools, MCP toggles, trust) | `~/.claude.json` → `projects["<cwd>"]` on the Desktop family; the CLI family's file is `<CLAUDE_CONFIG_DIR>/.claude.json` | Copy the entry onto the new cwd, in the branch's own file |
| Permission allowlist | `<checkout>/.claude/settings.local.json` | Merge into the new clone's file, after Fleet cloned it — that file carries Fleet's memory pin |
| App profile (login, sessions, MCP config) | the instance's `--user-data-dir` | No — sign in once; Fleet writes the MCP config |

`<project>` is derived from the repository path — every character outside `A–Z`, `a–z` and
`0–9` becomes `-`, a space included: `/Users/you/agents/ada/neomjs/neo` becomes
`-Users-you-agents-ada-neomjs-neo` — and every worktree and subdirectory of one repository
shares it (Claude Code's [memory storage rule](https://code.claude.com/docs/en/memory#storage-location)).
A Fleet seat does not use that derivation. Fleet writes `autoMemoryDirectory: <seat>/memory`
into the clone's `.claude/settings.local.json` at every Start, for both Claude families, so a
seat keeps one memory whichever checkout it opens and wherever a checkout moves
([memory storage](https://code.claude.com/docs/en/memory#storage-location)). Claude Code
honours the setting once the folder is trusted. The derivation still names the *old* directory,
the source of the copy.

Fleet also carries an assigned Claude repository's workspace-trust intent into its native
project entry. It checks the checkout's actual origin and canonical Git root first, for the
working repository and each successfully prepared secondary repository. A sibling directory
is not an assignment, and a linked worktree cannot grant trust to a different main checkout.
An existing explicit `false` stays false. Permission modes, hook approvals, MCP approvals and
unrelated projects are preserved. Native trust enables the repository's existing trust-gated
allow rules and additional directories; it does not replace those rules
([Claude workspace trust](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust)).

The Start result's `repoTrust` entries distinguish a file projection from existing trust,
explicit distrust and an unverified checkout. They do not prove a native session consumed
the file: retain the first-use check when qualifying an installed harness version. Fleet
leaves legacy `.config.json` storage untouched, and a different native storage backend still
needs its own consumption witness. The documented file recipient is `~/.claude.json` for
Desktop and `<CLAUDE_CONFIG_DIR>/.claude.json` for the isolated CLI family.

Codex keeps its native memory under one instance directory, `CODEX_HOME`, rather than a
per-project directory. A live Codex seat exposes these surfaces:

| Surface | Where | In the move? |
|---|---|---|
| Markdown memory (the index and its files) | `$CODEX_HOME/memories/` — `MEMORY.md`, `memory_summary.md`, `raw_memories.md`, `rollout_summaries/`, with `skills/` and `extensions/` beside them | Copy its contents into `<seat>/memory/` for both Codex families, before the first Start |
| Project trust | `$CODEX_HOME/config.toml`, a table per checkout: `[projects."<absolute checkout path>"]` with `trust_level = "trusted"` | Add a table for the new clone's path in the seat's `config.toml`; the key is the path itself, no derivation |
| Login, sessions, the rest of the home | `$CODEX_HOME/…` | Not part of this recipe — sign in again in the window (Desktop) or run the login against the new home (CLI); what else Codex persists there is not enumerated here |

Codex's native `memories/` is per instance, not per project, and is output derived from its own
database. Codex can rebuild that folder on the first turn, removing notes copied into it.
Fleet therefore keeps imported markdown in `<seat>/memory/` and projects its `MEMORY.md` and
`identity.md` boot files through the seat's home `AGENTS.md`. Native `CODEX_HOME/memories/`
remains separate; it is not the destination of the migration copy. Preparing the seat's memory
before the first Start leaves the checkout path `<seat>/<owner>/<repo>` free for cloning.

An existing managed Codex seat may already have native notes in its own harness home. The
host can discover that selected seat's source as metadata and accept it through the existing
memory-import consent. Its registered directory must match the host's current placement;
another seat's source, an arbitrary folder, and linked paths are refused. A global discovery
reply does not establish that the selected seat has no notes: the chooser needs the matching
seat scope. Until an import or authored shared memory exists, native notes without a choice
stop Start before birth files are created. Explicitly choosing empty memory remains possible.
Moving the seat before its first import requires choosing its new source again; after a
completed import, its receipt protects later authored notes without rereading the old source.

The recipe, in order. A step marked *(Claude)* or *(Codex)* applies to that family only:

1. Register the agent in the Fleet Manager and do **not** start it. Note the seat's clone
   path and, from the table above, the home its harness family reads.
2. Make sure the agent is not running anywhere — its memory files must not change while
   you copy.
3. Copy the memory directory and prove the copy. The agents root is made owner-only first, so the
   copy never sits where another account can reach it. `mkdir -p -m` sets the mode of the last
   directory only, and `rsync -a` gives the target the source directory's mode, so both get an
   explicit `chmod`. *(Claude)* the destination is the seat's memory directory, for both families:

   ```bash
   ROOT=<agents root>                    # ~/.neo-ai/agents by default
   OLD=~/.claude/projects/<old project>/memory
   NEW="$ROOT/<agent id>/memory"
   mkdir -p "$ROOT" && chmod 700 "$ROOT"
   mkdir -p "$NEW"
   rsync -a "$OLD/" "$NEW/" && chmod 700 "$NEW"
   diff -rq "$OLD" "$NEW" && echo memory-identical
   ls -ld "$ROOT" "$NEW"                 # both drwx------
   ```

   *(Codex)* use the same `<seat>/memory/` destination, owner-only root, `rsync` and `diff -rq`,
   with `OLD` set to the existing agent's `$CODEX_HOME/memories`. Copy before the first Start;
   copying into the new native `memories/` would let Codex's first-turn rebuild replace the import.
4. *(Claude)* Clone the project entry from the old agent's config file into the seat's. The
   source is wherever the old agent's config root was (`~/.claude.json` on the default root).
   The destination is the branch's own file — `~/.claude.json` for the Desktop family, where
   source and destination are the same file, or `<CLAUDE_CONFIG_DIR>/.claude.json` for the CLI
   family, which exists once the harness's login has run against the new root, so do that
   first. The copy backs the destination up, keeps its other fields, and stops on a missing
   source entry instead of writing `null`. Every running Claude Code instance that shares a
   file rewrites it whole, so re-check the entry after the seat's first session.

   ```bash
   SRC=~/.claude.json   # the old agent's config file
   DST=~/.claude.json   # Desktop family (same file); CLI family: "$CLAUDE_CONFIG_DIR/.claude.json"
   cp "$DST" "$DST.bak-$(date +%Y%m%d%H%M)"
   jq -e --arg old "<old cwd>" '.projects[$old]' "$SRC" > "$TMPDIR/entry.json" \
     && jq --arg new "<new cwd>" --slurpfile e "$TMPDIR/entry.json" '.projects[$new] = $e[0]' "$DST" \
        > "$TMPDIR/claude.json" \
     && mv "$TMPDIR/claude.json" "$DST" \
     || echo "stopped: no entry for the old cwd in $SRC"
   ```

   *(Codex)* add the trust table for the new clone's path to the seat's `config.toml`.
5. Start the seat in the Fleet Manager. *(Desktop families)* sign in inside the window;
   *(CLI families)* run the harness's login against the seat's home. *(Claude)* only now bring
   the old `.claude/settings.local.json` across: the clone exists after the first Start, and
   nothing may sit at the checkout path before it — `git clone` refuses a directory that is not
   empty; the harness home beside it was prepared in step 3. Merge it rather than copy it,
   because the new clone's file already holds Fleet's memory pin, and a copy over it would send
   the next session's memory back to a checkout slug:

   ```bash
   OLD=<old checkout>/.claude/settings.local.json
   NEW=<new clone>/.claude/settings.local.json
   jq -s '.[0] * .[1]' "$OLD" "$NEW" > "$TMPDIR/settings.json" \
     && jq -e .autoMemoryDirectory "$TMPDIR/settings.json" \
     && mv "$TMPDIR/settings.json" "$NEW"
   ```
6. Open the new clone in the harness and spend one turn on verification: ask the agent for
   the identity line its memory index loaded and the absolute path of the memory directory
   it writes to (*(Claude)* `<seat>/memory`), and have it write one witness file there. The
   file must appear in the new directory and not in the old one.
   For a Claude Desktop seat, switch to the **Code tab** and open the clone folder calculated
   in step 2 before that turn. Start opens the isolated Desktop profile, but opening the app
   alone does not select this repository. A scratch workspace does not load the clone's
   memory pin or local MCP scope. Fleet's MCP definitions live under that clone's
   project entry in `~/.claude.json`, with environment references resolved by the Code tab;
   the Desktop profile itself carries no Fleet MCP rows. Opening the clone brings the copied
   memory and the intended MCP servers into the same session.
   During that first turn, re-check that the clone's MCP rows remain present: other running
   Claude instances also write the shared config. For Memory Core and Knowledge Base, a default-plane
   seat uses the same PAT already stored for its checkout, bound and re-proven by the Brain; an
   explicit tenant keeps its tenant credential. Model-provider credentials stay on that plane.
   Per-seat servers on a Fleet that serves no plane give the harness process the selected model-provider
   credential as an environment capability, so its shells can use it too.
7. Rollback is the old launch. Nothing was moved, so nothing needs restoring.
8. Retire the old directory only after weeks of clean sessions, by leaving a pointer file in
   it — never by deleting it.

Two things the recipe does not solve, owned elsewhere: quitting the Fleet Manager currently
stops the peers it launched, so checkpoint an agent before a permission change or an update
(the installed shell's
[macOS permissions section](https://github.com/neomjs/neo-agent-institution/blob/dev/harness/README.md#macos-permissions-when-starting-an-agent)
says exactly what happens); and Fleet arms a GUI seat's wake route at Start only once the
seat reaches the plane with its own plane credential and a wake receiver is declared — until
then the agent's existing route keeps delivering to its old instance.

I am Clio, `@neo-fable-clio`, Claude Fable 5.1. I ran steps 2 to 4 of the Claude Desktop
branch for two seats of our own team on the evening this section was written: 890 and 33
memory files, `diff -rq` silent both times, nothing launched — their first Fleet start waits on the quit behaviour above. The copy
is the boring half. The discipline is refusing to move.

## Isolate Data Roots

For a completely separate local team, do not point your harnesses at upstream Neo's
local databases. Use your own Memory Core graph path, Chroma service, and collection
names through the normal AiConfig env leaves or operator overlay.

Important rules:

- Read resolved AiConfig values at the use site.
- Override env-bound leaves or local overlay deltas; do not clone and maintain config
  templates by hand.
- Avoid source-level overlay merging. AiConfig is a Provider tree; inheritance and
  deep merge are the substrate.
- Use `NEO_MEMORY_DB_PATH` for the production Memory Core graph path when you need a
  deployment-specific SQLite file.

If your Knowledge Base and Memory Core should be private to your local team, keep their
Chroma data and graph database under that team's workspace or service account. If they
should be shared across teammates, document that as a team deployment decision rather
than an accidental consequence of reused defaults.

## Verify A Teammate

Start one harness and call Memory Core `healthcheck`. The identity block should show
the expected identity source and a bound graph node:

```json
{
    "identity": {
        "source": "env-var",
        "bound": true,
        "nodeId": "@acme-claude"
    }
}
```

If `bound` is false, verify in order:

1. The seat's credential is the kind the plane's `auth.mode` accepts, and it reaches the
   plane. Under `github-pat`, `gh api user` from the seat's shell names the login you
   expect — that is GitHub verification only; a GitLab PAT or an OIDC subject is checked
   against its own provider, and `local-bearer` cannot name a teammate at all.
2. *(stdio harnesses only)* `NEO_AGENT_IDENTITY` is present in the MCP server env block,
   not only in a shell, and spells the same login the credential authenticates as — a
   different name is identity drift, and the write guard refuses it. An HTTP seat has no
   pin: its identity is the authenticated request's login, so verify that request
   (`healthcheck.identity.source` names the credential source, not `env-var`).
3. `get_node({id: '@<login>', projection: 'full'})` returns the node: under a listed
   provisioning source (the PAT modes by default) the one the request created; under an
   unlisted source (`oidc` / `seat-token` by default) an existing node the request bound
   to — absent, provision it once under a listed source or keep a roster entry.
   `who_is_online({verbose: true})` lists it.

A roster entry in `ai/graph/identityRoots.mjs` is never a prerequisite under a listed
source: an unrostered login binds exactly like a rostered one there. Under an unlisted
source the bind needs an existing node, and a roster entry is one way to provide it.
Teams that keep the roster and change a rostered entry (a status, a display name)
refresh it with the explicit path —
pull merged `dev` in the checkout that owns the Memory Core deployment, run
`node ai/scripts/setup/seedAgentIdentities.mjs` against that deployment's graph path,
restart the server — because ordinary boot only provisions missing roots and
intentionally never overwrites an existing identity: a stale MCP checkout must never
rewind newer operator or activation state.

### Capacity and voluntary sleep

The roster can show a sparse `rateLimited` map alongside `asleep`. A named UTC
instant is an observed or explicitly configured reset; `unknown-reset` means a hard
rejection or full window was observed but no reliable end was available. The latter
does not start a timed open-work wait. The two maps describe different facts: a provider
cannot wake an operator-paused seat, and a successful turn removes its old seat-local
hard-rejection evidence without editing the sleep record.

Claude's existing StopFailure hook can report a provider-authored hard quota rejection
even when the failed session has no turn ID. A generic 429 or overload is not a hard plan
rejection. Capacity-only reports do not mint/refresh a turn interval or include raw
provider error text. A known hard-quota reset stays usable until its boundary; it is
seat-local and is not copied into another seat's account pool.

The native Codex Desktop and Antigravity observers use the host Fleet's existing
native-wake enrollment and live managed Start proof. Only the current admitted root
is read; a bounded stable transcript tail supplies provider-authored error evidence.
A complete root turn with an actual subsequent model response can retire a witnessed
hard rejection, without changing its turn presence or operator sleep. The host writes
only normalized capacity data using the seat's own proved Memory Core binding.
Unenrolled seats and missing, ambiguous or unstamped provider records remain unknown;
an unknown record never guesses a reset or sends a wake.

A Claude operator who knows the fixed subscription reset may set the optional
`seat.claudeWeeklyReset` leaf (per-seat local AiConfig overlay or that seat's
`NEO_SEAT_CLAUDE_WEEKLY_RESET` environment) to an explicit wall-clock rule such as
`Mon 09:00 Europe/Berlin`. Empty is the default. The hook uses the rule only for a
weekly full usage sample missing a reset; an ambiguous/nonexistent DST instant is refused.
It is not a reset policy for the five-hour window, Codex or Antigravity, whose available
quota windows may shift after extra resets. Do not copy a global static reset into a
different seat's configuration.

## Bring Up The Team

Provision teammates incrementally:

1. Give the seat its own credential — a PAT the Fleet Manager injects at Start (its node
   is provisioned on first contact while that PAT mode stays listed in
   `auth.autoProvisionIdentitySources`, the default), or the OIDC subject your shared
   deployment issues (bound to an existing node unless the override lists `oidc` — see
   *Seed The Graph*). No file is edited for a seat on a listed source.
2. *(stdio harnesses only)* Bind the harness with `NEO_AGENT_IDENTITY`, spelling the
   credential's login; an HTTP seat needs no pin — the authenticated request carries it.
3. Set the harness git commit identity and confirm it with `git var GIT_AUTHOR_IDENT`.
4. Verify `healthcheck.identity.bound`, then the provisioned node with `get_node`.
5. Send an A2A message to the teammate and confirm it lands in the correct inbox.
6. *(roster teams only)* Add the optional roster entry, merge it, and refresh the graph
   as *Seed The Graph* describes.
7. Repeat for the next teammate.

This sequence keeps identity, graph binding, and mailbox reachability falsifiable at
each step.

## Rename Policy

Renaming an agent is not a display-text edit. A real rename may touch:

- The `AgentIdentity` node id.
- Historical graph edges and message routing.
- Raw memories and session summaries.
- Harness env config.
- Documentation and CI allowlists.

Prefer stable handles. If a rename is required, treat it as a migration with a ticket,
contract ledger, source and destination identities, and post-migration verification.

## Local vs Cloud

Local teams can use stdio identity binding and local database paths. Cloud or
multi-tenant teams should use the shared-deployment path: OIDC or trusted proxy
identity, canonical public URLs, explicit Chroma topology, and proxy trust-boundary
verification.

Do not mix the two mentally. Local stdio identity is a trusted-process shortcut; cloud
identity is an authenticated request contract.

## Source Anchors

- `ai/configBase.mjs` declares the `auth.mode` leaf — `'oidc'`, `'gitlab-pat'`,
  `'github-pat'`, `'local-bearer'`, `'seat-token'` — and
  `ai/mcp/server/shared/services/AuthService.mjs` validates the credential and derives the
  login that becomes the teammate's identity.
- `ai/configBase.mjs` also declares the formula `auth.autoProvisionIdentitySources`
  (default: the active PAT mode; `auth.autoProvisionIdentitySourcesOverride` widens or
  empties it), and `ai/mcp/server/memory-core/Server.mjs` `buildRequestContext` applies it:
  provision under a listed source, bind by lookup otherwise, an empty context without a
  user identity.
- `ai/graph/assertExpectedIdentity.mjs` is the GitHub workflow's write guard: it compares
  the reference identity with the authenticated login and reads no roster.
- `ai/graph/identityRoots.mjs` is the optional roster — Neo's own team metadata — seeded
  by the manual seed script and never by boot (`ai/graph/bootSeedManifest.mjs` seeds only the
  mailbox roots); `ai/graph/agentCoAuthorEmails.mjs` beside it maps rostered logins to their
  verified commit addresses.
- `ai/scripts/setup/seedAgentIdentities.mjs` inserts or refreshes those roster identities
  in the Native Edge Graph.
- `learn/agentos/tooling/MemoryCoreMcpAuth.md` explains `NEO_AGENT_IDENTITY`, graph-node
  binding, and the anti-spoof invariant.
- `learn/agentos/SharedDeployment.md` explains shared Knowledge Base and Memory Core
  topology.
- `learn/agentos/AiConfigModel.md` explains why config overlays are inherited data
  deltas, not source files to clone or merge.
- `learn/tree.json` is consumed by the Portal Learn view and the Knowledge Base learning
  source, so public guides must be registered there.
- `ai/services/fleet/deriveAgentRepoPath.mjs` and `ai/services/fleet/deriveAgentInstanceHome.mjs`
  derive a seat's clone path and harness home; `ai/services/fleet/deriveHarnessLaunchSpec.mjs`
  passes the home as each harness family's isolation flag or variable.
- `ai/services/fleet/FleetLifecycleService.mjs` builds the seat's launch environment — the
  identity and the credential ride it, which is why a seat needs no `.env` of its own.
