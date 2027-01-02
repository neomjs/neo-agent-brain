# Kiro CLI

Kiro CLI speaks the [Agent Client Protocol](https://agentclientprotocol.com) as the registry id `kiro` and starts with `kiro-cli acp`. Its [ACP documentation](https://kiro.dev/docs/cli/acp/) and [CLI V3 ACP migration guide](https://kiro.dev/docs/cli/v3/acp-migration/) describe the current protocol surface.

## Walk status

Walked on **2026-12-29** with **Kiro CLI 3.14.0** on **linux x86_64**, Node.js 26.15.1, from the public ACP registry snapshot.

| Step | Result | Note |
| --- | --- | --- |
| install | passed | `linux-x86_64` binary archive, checksum verified |
| hello | passed | `Kiro CLI Agent 3.14.0` |
| login | not run | no Kiro account is configured in the walk environment |
| servers used | not run | blocked by login |
| permission asked | not run | blocked by login |
| cancel | not run | blocked by login |
| restart with its memory | not run | blocked by login |
| wake after ten minutes | not run | blocked by login |

The walk was run unauthenticated only to verify startup. Without a sign-in, `initialize` answers with one `terminal` auth method (`kiro-login-terminal`, `Runs kiro-cli login in a terminal`, `args: ["--login"]`) and reports `loadSession: false`, `mcpCapabilities: {http: false, sse: false}`, and empty session capabilities. Every other request returns JSON-RPC `-32000` until the client signs in and reconnects.

## How to log in

Kiro needs a Kiro account: GitHub, Google, AWS Builder ID, or an organization's AWS IAM Identity Center / external identity provider. Browser sign-in is interactive:

```bash
kiro-cli login
```

On a remote machine, use the device flow:

```bash
kiro-cli login --use-device-flow
```

For CI or a headless seat, Kiro also accepts an API key in `KIRO_API_KEY`. The walk and Fleet seat do not carry that variable from the ambient environment by default; pass it explicitly as a seat/walk environment variable, or complete the terminal login in the seat's isolated home.

`kiro-cli acp` advertises a terminal login method when the client offers `clientCapabilities.auth.terminal: true`. After login Kiro requires a **reconnect**: the old `acp` process keeps returning authentication-required errors. The walk now reconnects after login instead of reopening the session on the old process. Fleet terminal login already restarts the seat through `reconnectAfterLogin`.

The terminal login method carries `args: ["--login"]`. Per the ACP terminal-auth contract, the client launches the configured agent program with its base launch arguments followed by those method args. Kiro's base launch is `kiro-cli acp`, so the login command must be `kiro-cli acp --login`; `kiro-cli --login` is rejected.

## Plans, keys, and models

Kiro offers a free tier, individual Pro/Pro+/Pro Max/Power plans, and Enterprise. Model availability depends on the plan and profile region. Current Kiro models include:

- OpenAI GPT-5.6 Sol, Terra, and Luna; GPT 6 Luna and GPT 6.2 Astra for Kiro Enterprise.
- Anthropic Claude Fable 5.2/5.1 (Enterprise), Claude Opus 5.5/5/4.8/4.7/4.6/4.5, Claude Sonnet 5.6/5.5/5/4.6/4.5/4.0, and Claude Haiku 5.5/4.5.
- Third-party open-weight models including Grok 4.7, Amazon Ergo, Kimi K3, DeepSeek 3.2, MiniMax M2.5/M2.1, GLM-5, and Qwen3 Coder Next.
- `Auto`, Kiro's model router, available on Free and paid plans.

Model selection on CLI V3 uses `session/set_config_option` with `configId: "model"` and `configId: "effortLevel"`. CLI V2 uses `session/set_model`. Kiro's `acp` harness defaults to V3 on machines that can run it; use `--agent-engine=v2` to force V2.

## What it can't do

- It does not speak ACP protocol version 2. Offered version 2 during `initialize`, it answers `protocolVersion: 1`.
- It does not run without an authenticated Kiro account. Without one, `initialize` still succeeds but `session/new` fails with `-32000`.
- CLI V3 does not implement `session/set_model`; model changes must use `session/set_config_option`.
- `--agent`, `--model`, `--effort`, `--trust-all-tools`, and `--trust-tools` are V2-only; Kiro V3 rejects them with `acp`.

## Quirks

- **Home directory:** Kiro ignores `XDG_CONFIG_HOME` and stores global settings, sign-in state, sessions, and agent state under `~/.kiro` unless `KIRO_HOME` is set. Fleet's isolated `XDG_CONFIG_HOME` is not enough; `ai/services/fleet/acp/quirks/kiro.mjs` sets `KIRO_HOME` to the seat's isolated config home while preserving an explicit caller value.
- **Login arguments:** terminal login must include the agent's base launch args (`acp`) before the method's `--login` arg. Fixed in `LoginService` so every subcommand-launched ACP agent follows the ACP terminal-auth rule.
- **Reconnect after login:** both the walk and Fleet terminal login now reconnect the ACP process after a login finishes.

## Specs, steering, and institutional rules

Kiro auto-loads `AGENTS.md` from the workspace root and subdirectories and `.kiro/steering/` files. A trusted workspace also loads `mcp.json`, hooks, agents, and workflow files. Kiro CLI 3.14's ACP server trusts the workspace by default; an ACP client can pass `--workspace-trust=untrusted` on a V3 launch, which skips workspace steering, `AGENTS.md`, workspace MCP configuration, and hooks.

Fleet delivers the institution's working rules in the first prompt as an embedded resource when `promptCapabilities.embeddedContext` is advertised (Kiro reported it true after authentication). Because Kiro simultaneously auto-loads workspace `AGENTS.md` and steering files, a repository's own rules can add or conflict with the institutional rules. Review the workspace's `AGENTS.md` and `.kiro/steering/` when a Kiro seat behaves differently from the working rules. Start the seat with an untrusted workspace if repository steering must not load.
