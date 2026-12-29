# ACP Agents Compatible with Neo

This table records factual [Agent Client Protocol (ACP)](https://agentclientprotocol.com) seat checks across the 46 agents listed in the public ACP registry, sorted alphabetically by name.
It reports only what each check observed — no rankings, scores, or quality judgments.

- **Starts** is checked automatically in an isolated container (`install` + `hello`, no account or secrets).
- **Servers**, **Permission**, **Restart**, and **Wake** require an account and are filled from hand-run `npm run ai:acp-walk` reports under `reports/manual/`.
- Manual results older than 90 days are marked `(old)`.

| Agent | Version | Starts | Servers | Permission | Restart | Wake | Tried by | Date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Amp | 0.14.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Auggie CLI | 1.3.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| Autohand Code | 0.9.16 | not tried | not tried | not tried | not tried | not tried | — | — |
| Bob | 2.2.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Claude Agent | 0.120.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| Cline | 3.0.77 | not tried | not tried | not tried | not tried | not tried | — | — |
| Codebuddy Code | 2.192.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Codex | 2.18.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Cortex Code | 1.0.73 | not tried | not tried | not tried | not tried | not tried | — | — |
| Corust Agent | 0.6.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| crow-cli | 0.1.56 | not tried | not tried | not tried | not tried | not tried | — | — |
| Cursor | 2026.12.23 | not tried | not tried | not tried | not tried | not tried | — | — |
| DeepAgents | 0.1.7 | not tried | not tried | not tried | not tried | not tried | — | — |
| Devin | 3000.18.13 | not tried | not tried | not tried | not tried | not tried | — | — |
| DimCode | 0.5.50 | not tried | not tried | not tried | not tried | not tried | — | — |
| Dirac | 0.6.9 | not tried | not tried | not tried | not tried | not tried | — | — |
| Factory Droid | 1.42.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| fast-agent | 0.10.66 | not tried | not tried | not tried | not tried | not tried | — | — |
| Gemini CLI | 0.74.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| GitHub Copilot | 1.0.129 | not tried | not tried | not tried | not tried | not tried | — | — |
| GitLab Duo | 10.11.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| GLM Agent | 1.21.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| Google Antigravity | 1.6.2 | not tried | not tried | not tried | not tried | not tried | — | — |
| goose | 1.64.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Grok Build | 1.0.122 | not tried | not tried | not tried | not tried | not tried | — | — |
| Harn | 0.10.205 | not tried | not tried | not tried | not tried | not tried | — | — |
| Junie | 4327.12.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Kilo | 7.8.32 | not tried | not tried | not tried | not tried | not tried | — | — |
| Kimchi | 1.70.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| Kimi CLI (Legacy) | 1.52.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| Kimi Code | 2.11.1 | not tried | not tried | not tried | not tried | not tried | — | — |
| Kiro CLI | 3.14.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| MiniMax Code | 0.9.2 | not tried | not tried | not tried | not tried | not tried | — | — |
| Minion Code | 0.1.44 | not tried | not tried | not tried | not tried | not tried | — | — |
| Mistral Vibe | 3.2.8 | not tried | not tried | not tried | not tried | not tried | — | — |
| Muse Code | 1.5.5 | not tried | not tried | not tried | not tried | not tried | — | — |
| Nova | 1.1.71 | not tried | not tried | not tried | not tried | not tried | — | — |
| OpenCode | 2.6.7 | not tried | not tried | not tried | not tried | not tried | — | — |
| OpenCode (legacy ID) | 2.6.7 | not tried | not tried | not tried | not tried | not tried | — | — |
| pi ACP | 0.0.36 | not tried | not tried | not tried | not tried | not tried | — | — |
| Poolside | 1.0.16 | not tried | not tried | not tried | not tried | not tried | — | — |
| Qoder CLI | 1.2.6 | not tried | not tried | not tried | not tried | not tried | — | — |
| Qwen Code | 0.32.0 | not tried | not tried | not tried | not tried | not tried | — | — |
| siGit Code | 1.7.13 | not tried | not tried | not tried | not tried | not tried | — | — |
| Stakpak | 0.3.88 | not tried | not tried | not tried | not tried | not tried | — | — |
| VT Code | 0.96.14 | not tried | not tried | not tried | not tried | not tried | — | — |

## Cell key

- `passed` — step succeeded.
- `not tried` — step has not been run yet.
- `archive` — distributed as a binary archive or `uvx` package (not runnable via `npx` auto-check).
- `missing` — agent does not advertise this optional capability.
- `broken archive` — download, checksum, or archive extraction failed.
- `no answer` — agent timed out without finishing the handshake or turn.
- `stdout noise` — agent wrote non-JSON output before its first ACP message.
- `wrong protocol` — agent answered with an unsupported ACP protocol version.
- `install failed` / `start failed` / `runner failed` / `failed` — step failed during setup, start, or walk execution.
- `YYYY-MM-DD (old)` — hand-run result is more than 90 days old and needs a fresh walk.
