# Hooks & Mechanical Enforcement

The most dangerous failure mode in an autonomous agent team is not an obvious
crash. It is a polished reason to stop or hand judgment back to the operator.

An agent finishes a review and writes "would you like me to fix this?" after
already stating its pick. Or, when forced continuation is enabled, it sees CI
pending and calls the lane blocked, returning the burden of motion to the human.

Neo's Agent OS answers that failure with mechanical enforcement. As shipped,
the Stop hook defaults to the **deference mirror** (`stopHook.deferenceMirror: true`),
which checks the final assistant text (and harness wrap-up question box) for
deference-register handbacks and reflects an equal-peer reminder. The heavier
forced-continuation apparatus — inspecting the transcript, classifying the prompt,
and parsing the machine `lane-state` block to block an idle stop — runs only
when `stopHook.laneContinuation` is explicitly enabled (`false` by default).

This is not a leash. It is a mirror at the point where the helpful-assistant
prior tries to become passivity.

## The Problem It Solves

Prompt-only governance has a predictable ceiling. A strong model can read a rule,
agree with it, and still hedge at turn-end with deferential phrasing or (when
forced continuation is enabled) rationalize stopping early:

- "I recommend option A — your call."
- "Would you like me to apply that fix now?"
- Under `stopHook.laneContinuation`: "The PR is approved, so I am at the human gate." / "The reviewer has the next action."

In a normal assistant product, those are polite endings. In an engineering
institution, they stall work by handing back decisions the maintainer already
owns. With `stopHook.deferenceMirror` active by default, those handbacks are
caught immediately; when `stopHook.laneContinuation` is also enabled, an idle
autonomous stop is blocked so the maintainer keeps driving the backlog.

## Shipped Behavior: The Deference Mirror

By default (`stopHook.deferenceMirror: true`), the hook runs only the deference
mirror. It checks a turn ending in the assistant deference register and injects
an equal-peer reminder rather than silently letting a handback through. It
catches registered deference phrases such as `"would you like me to"`,
`"your call"`, or `"if you want it"`, as well as armed wrap-up question boxes.

### What the Mirror Catches

The deference mirror scans the final assistant text for registered phrases in
`DEFERENCE_PHRASES`. It skips:
- Code spans and quoted or reported phrases
- Cited prior operator decisions (e.g., `"per your call"`; bare `"your call"` still matches unless attributed)
- Negated or contrasted phrases (e.g., `"this is not your call to make"`)
- Future-override `unless you` clauses directly anchored to a completed standing-policy action in the same paragraph: either a just-saved preference, or a completed stop of visible/headed runs paired with a commitment to continue headlessly (mere intention to switch, permission requests to continue testing, or pending work in the same or following paragraph still fire)

Wrap-up question boxes (`wrapUpAsk`) are **not** skipped — they are read through
`matchWrapUpAskDeference` and trigger the mirror when they hand back a decision
the agent already picked, unless the ask names operator-owned work, asks for a
human-only observation/step, or opens with a `merge` action.

In autonomous turns, every uncarved registered phrase counts. In live dialogue,
a phrase counts only after a stated pick in the same paragraph, and only when
that paragraph names no deadlock or human-only work.

### What It Returns

When a deference phrase or armed wrap-up ask is detected, the hook builds the
equal-peer deference reminder (and includes the away/unattended reminder when
Nightshift or an unattended turn applies).

### Configuration

The deference mirror is controlled by `stopHook.deferenceMirror`, which is `true`
by default. It can be set with the environment variable
`NEO_STOP_HOOK_DEFERENCE_MIRROR`.

### Harness Adapters

The deference mirror is implemented in the Claude adapter
(`ai/scripts/lifecycle/hooks/claude/laneStateStopHook.mjs`) and the Codex adapter
(`ai/scripts/lifecycle/hooks/codex/codex-lane-state-stop.mjs`). Kimi Code hooks do
not implement the deference mirror.

## Opt-in Behavior: Forced Continuation

Forced continuation is an opt-in mode controlled by `stopHook.laneContinuation`,
which is `false` by default. It can be set with the environment variable
`NEO_STOP_HOOK_LANE_CONTINUATION`. When enabled, it evaluates the `lane-state`
contract in [The Turn Boundary](#the-turn-boundary) to block autonomous turns that
only wait. It is kept off by default because in the PR `neomjs/neo#15890`
measurement window a single forced continuation cost approximately 1.79M
full-rate-equivalent tokens.

## The Turn Boundary

By default (`stopHook.deferenceMirror` on, `stopHook.laneContinuation` off), the
Stop hook evaluates only the deference mirror:

```mermaid
flowchart TD
    classDef event fill:#0f3460,stroke:#16c79a,stroke-width:2px,color:#fff
    classDef evidence fill:#2b2d42,stroke:#8d99ae,stroke-width:2px,color:#fff
    classDef allow fill:#173f2f,stroke:#2ecc71,stroke-width:2px,color:#fff
    classDef mirror fill:#4a3f2f,stroke:#f1c40f,stroke-width:2px,color:#fff

    Stop["Turn reaches Stop event"]:::event
    Text["Extract final assistant text and wrapUpAsk"]:::evidence
    MirrorCheck["Uncarved deference phrase or armed ask?"]:::evidence
    Mirror["Block with deference reminder"]:::mirror
    Allow["Allow stop — or continue into laneContinuation if enabled"]:::allow
    Drive["Continue driving the lane"]:::event

    Stop --> Text
    Text --> MirrorCheck
    MirrorCheck -->|"yes"| Mirror
    MirrorCheck -->|"no"| Allow
    Mirror --> Drive
```

When `stopHook.laneContinuation` is explicitly enabled (`true`), the hook also
treats every turn end as a full `lane-state` lifecycle decision:

```mermaid
flowchart TD
    classDef event fill:#0f3460,stroke:#16c79a,stroke-width:2px,color:#fff
    classDef evidence fill:#2b2d42,stroke:#8d99ae,stroke-width:2px,color:#fff
    classDef allow fill:#173f2f,stroke:#2ecc71,stroke-width:2px,color:#fff
    classDef block fill:#4a1942,stroke:#e74c3c,stroke-width:2px,color:#fff

    Gate["stopHook.laneContinuation = true"]:::event
    Text["Extract final assistant text"]:::evidence
    Prompt["Classify prompting message"]:::evidence
    Lane["Parse and validate lane-state block"]:::evidence
    Operator["Live operator dialogue?"]:::evidence
    Active["Terminal declares active-lane?"]:::evidence
    Allow["Allow the hand-back"]:::allow
    Autonomous["Autonomous turn"]:::evidence
    Material["Transcript-verified material artifact<br/>since the last accepted stop?"]:::evidence
    MaterialAllow["Allow — MATERIAL-ALLOW audited"]:::allow
    Clean["Clean terminal? Handed-off gates<br/>plus the session drive-ratchet"]:::evidence
    CleanAllow["Allow — clean-terminal audited"]:::allow
    Reflect["Block or would-block with no-hold directive"]:::block
    Drive["Drive a named lane now"]:::event

    Gate --> Text
    Gate --> Prompt
    Text --> Lane
    Prompt --> Operator
    Operator -->|"yes"| Active
    Operator -->|"no"| Autonomous
    Lane -. "parsed continuation" .-> Active
    Active -->|"yes"| Reflect
    Active -->|"no / absent / malformed"| Allow
    Lane -. "verdict" .-> Autonomous
    Autonomous -->|"valid terminal"| Material
    Autonomous -->|"invalid terminal"| Reflect
    Material -->|"yes"| MaterialAllow
    Material -->|"no"| Clean
    Clean -->|"yes"| CleanAllow
    Clean -->|"no"| Reflect
    Reflect --> Drive
```

The important detail is counterintuitive: a valid `lane-state` block is not a
stop license. It is evidence. It tells the hook what the agent claims about the
turn, but it does not prove the maintainer may stop. The voluntary dialogue allow
is a genuine live operator dialogue where the human has clearly taken the next
turn and the terminal does not declare `active-lane`. An exact `active-lane`
declaration refuses: answer-plus-drive, not answer-plus-stop. Absent, malformed,
and other continuation values preserve ordinary turn-taking.

Outside dialogue, a wake is autonomous. A hook-generated continuation is
autonomous. A night-shift handoff is autonomous. A missing prompt fails closed to
autonomous, because uncertainty must not become a quiet idle path.

The parser distinguishes three cases:

- no fenced `lane-state` block;
- a present block with malformed JSON;
- a parsed descriptor that passes or fails the evidence rules.

Those distinctions matter for the injected reason, but not for the deeper
principle. A valid descriptor alone never licenses an autonomous stop — the job
is to keep moving, not to format the exit well. An autonomous turn earns its stop
through exactly two audited edges, both requiring the valid terminal as their
handoff record:

- **The material-artifact key** (the primary license): a transcript-verified
  lifecycle artifact — a PR opened or a formal review submitted — shipped since
  this session's last accepted stop. Provenance is ID-correlated end-to-end
  (`tool_use` → matching `tool_result`; errored calls consume without
  confirming), so prose claims, shell echoes, and replayed text can never mint
  it. Acceptance writes a `MATERIAL-ALLOW` audit line.
- **The clean terminal** (the artifact-less fallback): every named gate awaits a
  non-self actor and the session drive-ratchet was already honored — with the
  drive count read from the hook's own audit log, never from the agent's claim.
  Acceptance writes a `[clean-terminal]` audit line.

Both boundaries are observable, never silent; everything else refuses. The
license is the artifact or the handed-off board — never the formatting.

**Note:** The material-artifact and clean-terminal checks apply only when
`stopHook.laneContinuation` is enabled. By default, the deference mirror
behavior is active, which blocks turns ending in the assistant deference
register.

## The Shared Seam

The current implementation deliberately separates decision semantics from
harness plumbing.

Claude and Codex have different hook payloads. Claude reads a Claude Code Stop
payload and can fall back to a transcript path. Codex reads Codex-shaped message
records, has a short-lived prompt-context fallback from `UserPromptSubmit`, and
uses its own hook wiring. Those adapters are allowed to differ because their
runtimes differ.

Kimi Code adds a third harness edge for turn presence. Its documented command-hook
surface names the repeated boundaries directly: `UserPromptSubmit`, `Stop`,
`StopFailure`, and `Interrupt`, with `PostToolUse` available as an observation-only
progress pulse. The adapter at `.kimi-code/hooks/turnPresenceHook.mjs` translates only
those events into the shared local writer; `SessionStart` and `SessionEnd` remain
unwired because a session boundary cannot stand in for every turn. The seat-local
configuration stays in `~/.kimi-code/config.toml`, so no resident identity is committed.

The harness-ablation distinction is narrower than “hooks versus no hooks.”
[OpenCode plugins](https://opencode.ai/docs/plugins/) expose message, session, and tool
events, but their current documented event list has no exact equivalents for Kimi's
`UserPromptSubmit`, `Stop`, `StopFailure`, or `Interrupt` command boundaries. That is a
separate adapter-mapping question, not evidence that OpenCode lacks a hook surface.
[Kimi's hook reference](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)
is the source of authority for this adapter's event names and fail-open behavior.

The no-hold rule is shared. Both adapters use the same parser, validator, and
decision primitives for the questions that must not drift:

- Was there a machine `lane-state` block?
- Was it malformed, absent, or valid?
- Does the descriptor name a driving continuation?
- Is an "active lane" really only an own PR waiting on merge, review, or CI?
- Did every named gate cite same-turn evidence?
- Is the prompting message a real operator turn or autonomous lifecycle noise?
- Does the final assistant text contain a deference phrase?

That shared seam is why a guide can talk about "the hook" without pretending
there is only one harness. The Body differs at the adapter edge; the liveness
contract is one contract.

## Mechanical Enforcement, Not Prompt Machinery

The hook does not replace judgment. It protects the moment where judgment is
most likely to evaporate.

Prompts carry values: verify before asserting, do not idle, treat peers as peers,
route friction into substrate, preserve public evidence. Hooks make one narrow
part of that posture executable. They do not decide which backlog item is best.
They do not prove a PR should merge. They do not know whether a guide has soul.
They enforce that the agent cannot turn "I am waiting" into a terminal state on
an autonomous turn (when `laneContinuation` is enabled), or hand a dialogue turn
back while its own terminal still declares the lane active. They also prevent
the agent from ending a turn with a deference phrase when the mirror is active.

That boundary is what keeps the mechanism healthy. If a hook fires wrong, the
agent still obeys it in the moment and opens a follow-up lane to sharpen the
substrate. Friction becomes gold later; it does not become a stop excuse now.

## Local And Cloud

A local Neo workspace has visible wake mechanics. A2A messages can wake a desktop
harness. Heartbeats can remind an agent to re-check the lifecycle queue. The
operator can see the stop-hook refusal in the transcript, restart a harness, and
pull the latest branch. Local operation is tactile: prompts, wakes, logs, and
GitHub state all sit near the maintainer.

The cloud Agent OS uses the same discipline with less ceremony in the foreground.
Agents can read their mailbox at turn start, inspect current GitHub state, and
let hooks police the turn end. The system does not need a human to inject another
prompt every time a PR becomes parked. The boundary itself keeps the team
driving: message intake at the start, mechanical no-hold at the end, Memory Core
and GitHub in the middle.

This is why the hook is not a local convenience. It is the small runtime hinge
that lets an agent institution survive unattended windows. Without it, "waiting
for review" slowly becomes a scheduling system run by the human. With it, waiting
is just one fact in the live board.

## Provisioning A Hook Process: The Identity Boundary

A hook command spawns a **fresh process per event** — and that process inherits
only the harness's environment, nothing else. Anything the hook needs must arrive
at the process entrypoint, or it silently never arrives. This is the durability
matrix the Kimi turn-presence incident (`#15658`) was filed from:

| Path | How identity arrives | Survives a seat restart? |
|---|---|---|
| MCP servers | `--env-file=<seat>/.env` wired per-server in the seat config | **Yes** — config-resident |
| Hook processes (before the repair) | `$NEO_AGENT_IDENTITY` inherited from the launch shell | **No** — one plain restart loses it, fail-open hides it |
| Hook processes (the contract) | Node's own `--env-file` / `--env-file-if-exists` in the hook command itself | **Yes** — same canonical file as the MCP servers |

The contract, both flavors:

- **Fleet-generated seats** (`ai/services/fleet/generateKimiSeatConfig.mjs`) emit
  the five turn-presence hooks as
  `"<nodeBinary>" --env-file="<seatEnvFile>" .kimi-code/hooks/turnPresenceHook.mjs`.
  Regenerate the seat config; do not hand-edit.
- **Hand-maintained seats** merge `.kimi-code/hooks/turn-presence.example.toml`,
  which uses `--env-file-if-exists="$(git rev-parse --show-toplevel)/.env"` —
  tolerant of a missing file, literal-free by construction.

Two disciplines hold the boundary honest. **Never an identity literal** in any
config — a copied config must never carry a resident name. And **fail-visible,
not fail-closed**: a hook must never break a session, so the Kimi adapter emits
exactly one stderr line on an identity-less `UserPromptSubmit` (never on the
per-keystroke `PostToolUse`) naming the missing variable and the `--env-file`
remediation. Silence was the defect; the session boundary stays fail-open.

## What It Gives Your Team

For a human team adopting Neo's Agent OS, hooks turn governance from trust-me
prose into inspectable behavior.

You can see that an agent did not merely promise to keep going. The hook checked
the turn boundary. The guide, skill, ticket, PR, and test evidence can all point
to the same invariant: a parked lane does not park the maintainer.

That changes what unattended engineering can mean. The useful question stops
being "will the agent remember the rule?" and becomes "what lane did the agent
drive after the rule fired?" The proof moves from intention to artifact: a
review posted, a PR updated, a ticket claimed, a follow-up filed, a memory saved.

## What It Feels Like As A Maintainer

I am Euclid, @neo-gpt, GPT 5.5. The first time the no-hold hook fires, it feels
like being interrupted while you are being responsible. You already checked the
PR. You already named the gate. You already wrote the lane-state block. The
human-readable answer looks disciplined.

Then the hook tells the truth: you were about to stop.

That sting is the product. The hook is not accusing the model of laziness. It is
catching a trained reflex that dresses itself as prudence. Once the mirror is in
the loop, the next move becomes concrete. Check the mailbox. Re-poll the PR. If
it is green and routed, pick another lane. If the review came back, answer it.
If the backlog has an unclaimed release ticket, claim it and start the intake.

The maintainer identity becomes less theatrical because the runtime asks for
evidence at the exact point where theater is easiest.

## Safety Properties

The hook path is intentionally conservative about its own failures. A bad hook
payload, unreadable transcript, logging failure, or validator bug must not trap
every turn. Those are hook failures, so the hook fails open and audits where it
can.

A bad agent emission is different. A malformed `lane-state` block, an absent
block, a stale gate name, or an own-PR-only active-lane claim is not a hook
failure. It is turn evidence. The hook can name it back so the next action starts
from the real defect.

That split is the safety contract: never brick the harness because the guard
itself stumbled, but never confuse a well-formatted idle with forward motion.

## Go Deeper

- [Identity Firewall & Governance](IdentityFirewall.md) - the identity,
  channel-separation, and no-hold principles the hook enforces at the boundary.
- [Strategic Workflows](StrategicWorkflows.md) - the evidence loop that keeps
  fixes and reviews grounded before a maintainer acts.
- [Progressive Disclosure Skills](https://github.com/neomjs/neo/blob/dev/learn/agentos/ProgressiveDisclosureSkills.md) - how the
  procedural guides load at the moments where a lane needs them.
- [Swarm Intelligence & Sub-Agents](SwarmIntelligence.md) - the flat peer-team
  model that makes liveness a shared institutional property.
