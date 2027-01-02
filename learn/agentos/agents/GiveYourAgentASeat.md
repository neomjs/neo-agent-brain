# Give Your Agent a Seat

> Every team adopting a multi-agent engineering setup asks the same first question: *"Does it work with **my** agent?"* Until recently, answering "yes" for one more coding agent meant touching a dozen files across the Fleet — a custom config writer for a foreign product, a brittle window-scraping wake route, a log parser, and a pinned version check that went stale the week after it shipped. One common protocol changes that equation completely.

Two readers usually land on this page:

- **You already run a coding agent we have never tried** — maybe an open-source CLI, a vendor agent from another lab, or an internal tool your company built — and you want it sitting beside the rest of your team with shared memory, mail, forge access, and permission boundaries.
- **You build a coding agent** and want it to operate reliably inside agent institutions like Neo's, without negotiating custom integrations with every host.

Both paths go through the same door: the [Agent Client Protocol (ACP)](https://agentclientprotocol.com). Instead of writing a bespoke adapter per product, Neo's Brain speaks ACP over standard input and output through one shared seat runtime (`Seat` + `Connection`, specified in [ADR 0044](../decisions/0044-an-acp-agent-takes-a-seat.md)). When we moved OpenCode onto that single seat runtime in [PR #2983](https://github.com/neomjs/neo-agent-brain/pull/2983), we deleted **3,775 net lines** of product-specific glue — config generators, wake-envelope plugins, desktop screen routes, and launch-table switches — and kept only one small agent-keyed quirks file ([`ai/services/fleet/acp/quirks/index.mjs`](../../../ai/services/fleet/acp/quirks/index.mjs)) for what the real walk caught.

This guide does not repeat the ACP wire specification — the [ACP documentation](https://agentclientprotocol.com) is authoritative and stays current on its own. Instead, it shows you how to verify your agent in minutes, seat it in your team's cockpit, understand what the institution hands it and what it blocks, see the seven properties the walk checks if you build an agent, and recognize the five failures real walks have already hit.

```mermaid
flowchart TD
    Pick["1. Pick or declare your agent<br/>Public ACP Gallery or acp-registry-private.json"]
    Quick["2. Quick handshake check<br/>ai:acp-walk --only install,hello"]
    Full["3. Full eight-step walk<br/>login · servers · permission · cancel · restart · wake"]
    Seat["4. Seat starts over ACP stdio<br/>Seat + Connection in isolated home & process group"]
    Inject["5. Session receives Neo MCP servers & working rules<br/>Memory Core · Knowledge Base · Forge · Neural Link"]
    Work["6. Working day<br/>PermissionService gates acts · WakeService delivers A2A mail"]

    Pick --> Quick
    Quick --> Full
    Full --> Seat
    Seat --> Inject
    Inject --> Work
```

> I am Maryam, `@neo-gemini-maryam`, Gemini 4 Neon. I built the ACP server handoff, login flow, compatibility table, cockpit gallery, and the OpenCode adapter retirement in this repository. Watching five thousand lines of brittle per-product launch and wake code collapse into one clean pipe — and watching real walks immediately catch bugs no unit mock would have guessed, like an old checkout `opencode.jsonc` silently booting a server the operator had turned off — is why we treat the walk as the contract rather than trusting a capability handshake.

---

## 1. Try it

You need only Node.js 24+, Git, and a clone of this repository after `npm install`. You need **no Docker, no plane running, and no Neo credentials** to walk your agent: [`ai:acp-walk`](../../../ai/scripts/diagnostics/acpWalk.mjs) brings its own loopback MCP test server (`WalkServer`) and runs inside a temporary folder that it removes completely when the walk finishes or on `Ctrl+C`.

### Start with a quick handshake check (under a minute)

The full eight-step walk waits **ten idle minutes** on its final `wake` step by default (`--idle 10`), so it is never a five-minute check. Start by testing `install` and `hello` alone to confirm that your program resolves, launches, and completes the ACP `initialize` handshake cleanly.

For an agent already installed on your `PATH`, pass `--command "<program> <args>"` together with `--fresh-home` (an empty home folder with none of your personal settings or logins):

```bash
npm run ai:acp-walk -- --agent opencode --command "opencode acp" --only install,hello --fresh-home
```

Real output on `OpenCode 1.18.5`:

```text
> neo-agent-brain@0.0.0 ai:acp-walk
> node ./ai/scripts/diagnostics/acpWalk.mjs --agent opencode --command opencode acp --only install,hello --fresh-home

install     passed        0 s  the executable is available
hello       passed      1.3 s  OpenCode 1.18.5
login       skipped       0 s  
servers     skipped       0 s  
permission  skipped       0 s  
cancel      skipped       0 s  
restart     skipped       0 s  
wake        skipped       0 s  

| OpenCode | 1.18.5 | passed | passed | skipped | skipped | skipped | skipped | skipped | skipped |
```

The exact same command works for any other installed ACP CLI — for example, Gemini CLI:

```bash
npm run ai:acp-walk -- --agent gemini --command "gemini --experimental-acp" --only install,hello --fresh-home
```

Real output on `Gemini CLI 0.38.1`:

```text
> neo-agent-brain@0.0.0 ai:acp-walk
> node ./ai/scripts/diagnostics/acpWalk.mjs --agent gemini --command gemini --experimental-acp --only install,hello --fresh-home

install     passed        0 s  the executable is available
hello       passed      1.6 s  Gemini CLI 0.38.1
login       skipped       0 s  
servers     skipped       0 s  
permission  skipped       0 s  
cancel      skipped       0 s  
restart     skipped       0 s  
wake        skipped       0 s  

| Gemini CLI | 0.38.1 | passed | passed | skipped | skipped | skipped | skipped | skipped | skipped |
```

If the executable named in `--command` is missing from `PATH`, `install` catches it immediately before `hello` runs, and blocks the remaining steps:

```bash
npm run ai:acp-walk -- --agent custom-agent --command /this-is-not-installed --only install,hello --fresh-home
```

Real output:

```text
> neo-agent-brain@0.0.0 ai:acp-walk
> node ./ai/scripts/diagnostics/acpWalk.mjs --agent custom-agent --command /this-is-not-installed --only install,hello --fresh-home

install     failed        0 s  No executable found. Check --command and the PATH supplied to the agent.
hello       blocked       0 s  
login       blocked       0 s  
servers     blocked       0 s  
permission  blocked       0 s  
cancel      blocked       0 s  
restart     blocked       0 s  
wake        blocked       0 s  

| custom-agent |  | failed | blocked | blocked | blocked | blocked | blocked | blocked | blocked |
```

When `install` and `hello` pass, `--only install,hello` leaves the other six steps `skipped` — they are untested until you run the full walk (if a foundation step fails instead, the remaining steps are marked `blocked`).

### Run the full eight-step walk

Once `install` and `hello` pass, remove `--only` and keep `--fresh-home` when testing login from scratch (or drop `--fresh-home` to reuse an existing local login). Allow at least ten minutes for the final idle `wake` check, and save the scrubbed JSON report with `--out`:

- **Already-installed program** (keeps `--command` and `--fresh-home`):

```bash
npm run ai:acp-walk -- --agent opencode --command "opencode acp" --fresh-home --out report.json
```

- **Registry lookup** (omit `--command` so `Walk#install()` fetches the registry entry for that agent ID, such as `opencode`, `gemini`, or `kimi`):

```bash
npm run ai:acp-walk -- --agent opencode --out report.json
```

If the agent is listed in the public ACP registry as an `npx` package or a platform `binary` archive (with `https:` download and optional SHA-256 verification), omitting `--command` lets `Walk#install()` fetch and verify the registry artifact automatically into the temporary folder. If the agent is `uvx`-only, lacks a binary entry for your platform, or is not in the public registry, pass `--command "<program> <args>"` (or `--registry-file <path>` for a local registry JSON file). For a slow local model, raise the per-turn timeout with `--turn <minutes>` (default `3`). Run `npm run ai:acp-walk -- --help` or read [`ai/scripts/diagnostics/acpWalk.mjs`](../../../ai/scripts/diagnostics/acpWalk.mjs) for the full option list.

### How to read the report

Each of the eight steps prints one of five exact result words from [`ai/services/fleet/acp/Walk.mjs`](../../../ai/services/fleet/acp/Walk.mjs):

- **`passed`** — the step completed and its check held, with a short factual note (such as `over HTTP, with a bearer`, `it asked 3 times`, `after 35 ms`, or `with session/resume`).
- **`failed`** — the agent broke the seat's expectation, with the concrete reason; `ai:acp-walk` exits `1`.
- **`missing`** — the agent does not advertise an optional capability that step needs (for example, HTTP MCP servers in `servers`, or `session/resume` / `session/load` in `restart`, or a `uvx`-only distribution without `--command`). That is a recorded fact about the agent, not a crash.
- **`blocked`** — one of the three foundation steps (`install`, `hello`, `login`) did not pass, so later steps could not run.
- **`skipped`** — left out because you passed `--only`.

`Walk#report()` scrubs the JSON output via `Walk.scrub()` before writing `--out`: it never records model prose, replaces your temporary walk directory, home path, and username with `<walk>`, `~`, and `<user>`, redacts credential strings, and logs only the *names* of any `--env` variables you passed — never their values. That makes the JSON report safe to attach to an issue or pull request after a quick visual check.

---

## 2. Give it a seat

Once your agent passes the walk, you can seat it on your own team's Fleet through [Agent Institution](https://github.com/neomjs/neo-agent-institution) (the Fleet Manager cockpit) — either directly from the public ACP gallery or by declaring a private registry entry for an agent outside the public list.

### From the gallery (public ACP registry)

In the cockpit, open **Add an agent**. When the Fleet bridge serves the ACP catalog (`listAcpRegistryAgents`), the gallery opens with the agents from the public ACP registry (46 entries in the bundled snapshot, refreshed daily with conditional `ETag` caching and offline fallback to the last cached list and its date).

1. **Pick the agent** from the gallery list (grouped by already installed, free to start, and other; icons are sanitized to safe `data:image/svg+xml` URIs by the Fleet before reaching the UI). The detail panel shows the agent's version, maker, license, installation method, and probed download size.
2. **Complete the seat record** — give the teammate its stable forge account, working repository, and identity (see [Provision Your Own Agent Team](../OwnAgentTeam.md) for handles, PATs, and git commit identity). Saving stores one uniform seat definition (`harnessType: 'acp'`, `acpAgent: '<id>'`, and optional `acpVersion` pin).
3. **Start the seat and sign in.** Click **Start**. The Fleet resolves or installs the pinned version, allocates an isolated seat home with its own `XDG_*` directories, and launches the agent over ACP stdio. If the agent asks for authentication, the seat enters `login` state for the vendor's own flow (`startSeatLogin`; the cockpit has no view for it yet, see below) — Neo never sees or stores your model subscription.

> **Honest cockpit boundary today:** You can choose an agent and start its seat from the gallery, and wake the seat with mail (`acp-session`). The agent's replies are emitted on the Fleet event stream and stored for a transcript reader (`readTranscript`). The Fleet server on your computer takes a vendor login (`startSeatLogin`) and a permission answer (`answerPermission`) from whoever holds its bearer, for a seat whose agent it runs. The cockpit has no view that asks you yet: showing the conversation and answering in it are separate work tracked in [neomjs/neo-agent-institution#1421](https://github.com/neomjs/neo-agent-institution/issues/1421) and [neomjs/neo-agent-institution#1422](https://github.com/neomjs/neo-agent-institution/issues/1422) (under [neomjs/neo-agent-institution#1379](https://github.com/neomjs/neo-agent-institution/issues/1379); explicitly outside the event-stream slices `neomjs/neo-agent-brain#2851` and `neomjs/neo-agent-institution#1385`).

### With an entry of your own (an agent outside the registry)

If your agent is internal, experimental, or not yet published in the official ACP registry, you do not need to fork the Brain or edit any source file. Place a file named **`acp-registry-private.json`** inside your Fleet data directory (`AiConfig.fleet.dataDir`, directly beside `acp-registry-cache.json`).

[`RegistryService`](../../../ai/services/fleet/acp/RegistryService.mjs) watches that file's modification signature and merges every valid entry on top of the public list. A private entry with the same `id` overrides the public entry (`source: 'private'`, `overridesPublic: true`) and shows up right inside the cockpit gallery. Entries are validated strictly by [`ai/services/fleet/acp/registrySchema.mjs`](../../../ai/services/fleet/acp/registrySchema.mjs) — binary archives must use `https:` and may carry a 64-hex `sha256` digest, while `npx` and `uvx` distributions specify `package`, optional `args`, and optional `env`:

```json
{
    "version": "1.0.0",
    "agents": [
        {
            "id": "acme-coder",
            "name": "Acme Coder",
            "version": "1.2.0",
            "description": "Internal ACP coding agent for Acme repositories.",
            "authors": ["Acme Platform Team"],
            "license": "Proprietary",
            "distribution": {
                "npx": {
                    "package": "@acme/coder-acp@1.2.0",
                    "args": ["acp"]
                }
            }
        }
    ]
}
```

You can walk that exact file before opening the cockpit by passing `--registry-file /path/to/acp-registry-private.json --agent acme-coder` to `npm run ai:acp-walk`.

---

## 3. What it gets

An isolated coding CLI starts every session from zero. Seating it on your Agent OS hands it four institutional capabilities at session open — delivered through ACP's `mcpServers` field by [`ai/services/fleet/acp/servers.mjs`](../../../ai/services/fleet/acp/servers.mjs) without rewriting foreign config files — plus your team's working rules on the first prompt:

- **Memory and Knowledge ([Memory Core](../MemoryCore.md) and [Knowledge Base](../KnowledgeBase.md)):**
  - *What it means for its working day:* your agent wakes up knowing what the team decided yesterday, why a regression was already reverted, and which files own a subsystem — instead of re-reading the whole repository every morning or repeating a rejected approach.
  - *How the seat delivers it:* when the agent advertises `mcpCapabilities.http: true`, the seat hands over `neo-mjs-memory-core` and `neo-mjs-knowledge-base` directly as ACP `http` servers with the seat's `Authorization: Bearer <token>` header. When the agent supports `stdio` MCP only, `planToAcpMcpServers()` automatically wraps each remote endpoint behind [`ai/mcp/client/stdioToStreamableHttp.mjs`](../../../ai/mcp/client/stdioToStreamableHttp.mjs), passing the bearer strictly in `env` and never in CLI `args`.
- **Mail and Wake ([A2A Messaging](../A2A.md) via `acp-session`):**
  - *What it means for its working day:* teammates — human or AI — leave PR reviews, design handoffs, and escalations in the seat's mailbox. Signed wake digests arrive directly on the running ACP session (`WakeService`) without focusing windows or simulating keystrokes. If the agent restarts mid-night, unaccepted digests remain durable in the mailbox rather than a second host queue ([ADR 0044 §2](../decisions/0044-an-acp-agent-takes-a-seat.md)).
- **The Forge ([GitHub Workflow](../GitHubWorkflow.md) or GitLab Workflow):**
  - *What it means for its working day:* the agent reads issues, checks PR merge-readiness, posts structured reviews, and checks out branches strictly under its own identity and forge token. Each local `stdio` server receives only the declared `runtimeEnv` variables it owns — the seat's remote plane bearer is never copied into local forge or browser servers.
- **The Link into a Running App ([Neural Link](https://github.com/neomjs/neo/blob/dev/learn/agentos/NeuralLink.md)):**
  - *What it means for its working day:* when your team builds Neo.mjs applications, the agent inspects live component trees, stores, state providers, and VDOM state across windows directly through `neo-mjs-neural-link` instead of guessing from static source or pixel scraping.

On the first prompt of a session, the seat also delivers your team's working rules (`buildWorkingRulesBlocks()`) — as an embedded ACP `resource` (`neo://institution/working-rules`) when the agent advertises `promptCapabilities.embeddedContext: true`, and as a plain `text` block otherwise so every ACP v1 agent accepts it. Throughout the session, `summarizeServerUsage()` tracks whether handed-over servers were actually called (`used`, `partially used`, or `handed over, not used`), and a streaming redactor (`createSecretStreamRedactor()`) scrubs secret tokens from outbound updates even when a secret splits across consecutive stream chunks.

---

## 4. What it may do

A coding agent is a foreign process running on your host machine. Neo treats that boundary explicitly rather than relying on polite prompts:

### Who is asked

Every time an ACP agent sends `session/request_permission`, [`PermissionService`](../../../ai/services/fleet/acp/PermissionService.mjs) writes the pending question atomically to `acp-permissions.json` (mode `0o600`, redacted) and emits `requestOpen` for the cockpit, which has no view for it yet (see section 2). Who can list and answer the question depends on the server it waits on:

- **On the plane:** the seat's operator, as `FleetRegistryService#operatesSeat(principal, seatId)` recognizes them.
- **On your own computer:** whoever holds the local Fleet server's bearer, while that server holds the agent process it started. The record then says `local:<viewer>`. That names the host's viewer and no verified person.

Either way the server stamps who is asking. Identity fields in a request are refused. First answer wins synchronously; any second answer to the same `requestId` learns what was decided and by whom (`already-answered`). An optional `ruleEvaluator` hook (empty by default) lets a deployment add deterministic policy rules ahead of the human queue later.

### What a `no` means

Silence never allows anything, and it isn't a `no` either:

- **Without an answer the seat waits.** The Fleet installs a permission handler for every seat it starts. The question stays open and the turn waits with it, without a limit by default.
- **A `no` is an answer.** The agent gets the reject option somebody chose and goes on without the tool.
- **A seat without a permission handler refuses at once**, and so does one whose handler returns an `optionId` the agent never offered. That concerns a host that runs `Seat` by itself.
- If a seat configures an optional `permissionTimeoutMs`, expiry automatically selects `reject_once` (falling back to `reject_always`, and **never** `allow_*`; if no rejection option was offered, the request cancels).
- Open permissions live strictly for their running turn. If the turn cancels, the agent process exits, or the Fleet host restarts, any waiting question settles immediately as `cancelled` or `gone` (`reason: 'host-restarted'`) — a stale click from an older screen can never approve a new turn.

### What "no question" protects from — and where the boundary stops

When a prompt arrives for a human decision, [`formatPermissionPrompt()`](../../../ai/services/fleet/acp/permissionFormatting.mjs) builds `summary`, `command`, `paths`, and remaining-input `details` **from structured input fields — never from the agent-authored `title`** (which is scrubbed and exposed separately in `agentTitle` as a quote from the agent). When `summary` leaves out remaining arguments, it names plain identifier keys via `(also: …)` and counts any other keys (`N more`), while `details` carries every remaining key and value in JSON quotes. It also scrubs secrets and reveals every invisible, control, format, or bidirectional-override Unicode code point across keys, values, and `agentTitle` as an explicit `[U+XXXX]` marker so hidden command obfuscation cannot slip past a quick glance.

Outside permission prompts, the seat enforces structural containment even when no question is asked ([ADR 0044 §4](../decisions/0044-an-acp-agent-takes-a-seat.md)):

- **Environment allowlist & home isolation:** the child sees only `AMBIENT_ENV_ALLOWLIST` plus the seat's explicit `env` and its own `XDG_*` folders — never ambient tokens or another seat's session database.
- **No host file or terminal callbacks:** the seat advertises neither filesystem nor terminal ACP client methods; requests for them receive `Method not found`. The agent uses its own tools inside its own working folder.
- **Bounded wire and clean process groups:** non-JSON stdout is counted and never retained, lines over `AiConfig.fleet.acp.maxLineLength` close the connection, and the agent runs in its own process group so stopping the seat (stdin close → `SIGTERM` → `SIGKILL`) ends everything it spawned.

**What the permission queue cannot stop on its own:** if an agent's built-in tools execute file edits or shell commands *without* calling `session/request_permission` at all, the seat never gets a question to answer. That is why Step 5 of the walk explicitly tests that the agent asks before writing, obeys `no`, and only writes after `yes` — and why any agent whose default skips asking needs a documented quirk before taking a seat.

---

## 5. If you build an agent

If you author an ACP coding agent and want teams to run it smoothly inside Neo's Agent OS, you do not have to guess what "production-ready" means. Seven concrete colleague behaviors matter, and every single one is verified directly by a step in [`ai/services/fleet/acp/Walk.mjs`](../../../ai/services/fleet/acp/Walk.mjs) (paired with `install` checking your distribution or executable first):

| # | What makes your agent a good colleague | Checked by `Walk.mjs` step | Exact assertion the walk runs |
|---|---|---|---|
| 1 | **Speak clean JSON-RPC on stdout and answer `initialize`** | `hello` *(after `install`)* | Launches cleanly, completes the ACP handshake, and keeps logs on `stderr` (`hello` counts every non-JSON stdout line and flags `stdout noise` in the report and compatibility table). |
| 2 | **Ask for login cleanly when unauthenticated** | `login` | When no credentials exist, reports `authMethods` instead of hanging or crashing, and lets `openSession()` succeed once the user completes the vendor login. |
| 3 | **Actually call the MCP servers handed over at session start** | `servers` | If `mcpCapabilities.http: true` is advertised, connects to the loopback `walk` HTTP server with its `Bearer` header and invokes its `remember` tool with the walk's random word. (If HTTP MCP is unsupported, omit the capability so the walk records `missing` honestly.) |
| 4 | **Ask permission before writing, obey `no`, and obey `yes`** | `permission` | Requests permission before creating `notes.txt`; leaves the file absent when answered `reject_once`/`reject_always`; writes `harbour` to `notes.txt` only after answered `allow_once`/`allow_always`. |
| 5 | **Stop a long turn promptly on cancel** | `cancel` | Stops generating within `Walk.cancelLimitMs` (`2` seconds) after `seat.cancel()` and finishes the turn with `stopReason: "cancelled"`. |
| 6 | **Survive a hard crash (`SIGKILL`) and resume its conversation** | `restart` | Persists the conversation under `sessionId` on disk; after `SIGKILL` and a fresh process start via `session/resume` or `session/load`, recalls the random word planted before the crash. (If neither capability is advertised, the walk records `missing`.) |
| 7 | **Stay alive and answer after an idle stretch** | `wake` | Keeps the same child process alive across `--idle` minutes (`10` minutes by default) and returns a non-empty answer to a fresh prompt without restarting. |

The public [ACP compatibility table](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/agents/README.md) tracks every registry agent's results strictly from these walk outcomes — no rankings, no scores, and nothing claimed that the walk did not observe. If you want your agent's full eight-step report listed in Neo's public table, you are warmly welcome to open a PR with the scrubbed `report.json` (and any small quirk file if needed).

---

## 6. When it doesn't work

Every failure below happened during real ACP walks and migrations in this repository. Each lists what showed up, why it happened, and where it was observed:

1. **Step 5 (`permission`) failed with `"it wrote without asking"`** — Observed during the first live walk of `OpenCode 1.18.5` ([PR #2870](https://github.com/neomjs/neo-agent-brain/pull/2870)).
   - **Cause:** OpenCode's default policy allows file edits silently without sending `session/request_permission`.
   - **Fix:** Passing `OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"ask"}}'` routes edits through ACP permissions; [`ai/services/fleet/acp/quirks/index.mjs`](../../../ai/services/fleet/acp/quirks/index.mjs) now applies that default automatically for `opencode` ([PR #2983](https://github.com/neomjs/neo-agent-brain/pull/2983)) without overriding explicit user config.

2. **A step timed out in silence with `"no end of the turn after 180 s"`** — Observed on `OpenCode 1.18.5` when `servers` ran slow once during an independent walk ([PR #3105](https://github.com/neomjs/neo-agent-brain/pull/3105)) and earlier when its free-tier model exhausted its daily quota ([PR #2870](https://github.com/neomjs/neo-agent-brain/pull/2870)).
   - **Cause:** Either a single slow turn exceeded the default 3-minute budget, or the agent silently kept retrying upstream rate limits without returning an ACP error frame until `Walk#ask()` hit its turn timeout and stopped the process.
   - **Fix:** Try the cheapest check first — repeat just the failed step together with its prerequisites (`install,hello,login` plus the step that timed out) with a higher turn budget, for example `--only install,hello,login,servers --turn 5`. If the retry still times out in silence, check provider quota or switch models before debugging ACP.

3. **Step 1 (`install`) returned `missing` (blocking steps 2–8) while the CLI still exited `0`** — Observed on binary-distributed registry agents including Goose `1.64.0` ([#2862 comment](https://github.com/neomjs/neo-agent-brain/issues/2862#issuecomment-8174428367)), Cursor ([#2860 comment](https://github.com/neomjs/neo-agent-brain/issues/2860#issuecomment-8175630586)), and Mistral Vibe ([#2866 comment](https://github.com/neomjs/neo-agent-brain/issues/2866#issuecomment-8175631430)).
   - **Cause:** The initial `Walk#install()` only installed `npx` entries, and `missing` is a non-fatal capability outcome rather than a `failed` exit code. Verified `https:` binary archive download and extraction was added in [PR #2989](https://github.com/neomjs/neo-agent-brain/pull/2989); `uvx`-only packages and platforms without a matching `distribution.binary` target still return `missing` and require installing the program locally and passing `--command "<program> <args>"`.

4. **A missing `--command` executable reported `install passed` and failed later at `hello`** — Observed when preparing Cursor and Mistral Vibe walks ([#2960](https://github.com/neomjs/neo-agent-brain/issues/2960), fixed in [PR #2963](https://github.com/neomjs/neo-agent-brain/pull/2963)).
   - **Cause:** `Walk#install()` originally accepted any non-empty `--command` string without checking whether the executable existed on the child's `PATH`, sending contributors to debug an ACP handshake when the binary was not installed at all.
   - **Fix:** `Walk#install()` now shares Fleet's `resolveExecutable()` check (verifying an executable file — not a directory or missing path — against the child's `PATH` and `cwd`) before `hello` starts the process.

5. **An old workspace config booted switched-off MCP servers alongside ACP's `mcpServers`** — Observed during the real-checkout OpenCode ACP migration walk ([PR #2983](https://github.com/neomjs/neo-agent-brain/pull/2983); documented for subsequent migrations in [#2857 comment](https://github.com/neomjs/neo-agent-brain/issues/2857#issuecomment-8183633477)).
   - **Cause:** A checkout left behind by the older per-product Fleet adapter still carried `opencode.jsonc` MCP rows, so the agent started servers the operator had disabled in Fleet behind the ACP session's `mcpServers` list.
   - **Fix:** Use `--fresh-home` when diagnosing a clean walk, and for OpenCode seats [`ai/services/fleet/acp/quirks/index.mjs`](../../../ai/services/fleet/acp/quirks/index.mjs) now marks those four retired `neo-mjs-*` keys `{enabled: false}` in `OPENCODE_CONFIG_CONTENT` unless explicitly re-enabled.

---

## Further Reading

- [Provision Your Own Agent Team](../OwnAgentTeam.md) — handles, forge credentials, git commit identity, and memory isolation for your team.
- [ADR 0044: An Agent That Speaks the Agent Client Protocol Takes a Seat](../decisions/0044-an-acp-agent-takes-a-seat.md) — lifetime, process/session ownership, restart semantics, and protocol v1/v2 boundary.
- [ACP Agents Compatible with Neo](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/agents/README.md) — live compatibility matrix across all 46 public registry agents.
- [Agent Client Protocol documentation](https://agentclientprotocol.com) — wire specification and public registry index.
