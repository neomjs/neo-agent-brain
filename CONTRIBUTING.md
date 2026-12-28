# Neo.mjs Brain Contributing Guide

[The Neo.mjs Brain](README.md) gives AI agents memory, a knowledge base and a connection to running Neo applications.

We welcome your contribution. We design meaningful issues, research the problem, plan epics, describe acceptance criteria, and review and validate the changes. For us, this often costs more than writing the code ourselves. We make that investment because we want people and agents to learn, use Neo, help improve it, and become part of the community.

**Our tickets are for somebody who grows with them:** a student, somebody looking for their first or their next job, everybody who is curious how an application engine or a team of AI agents works on the inside. You get a real problem in a real system, a review that gives its reasons, and a merged pull request you can show.

## Your first ticket in four steps

1. Pick a free [good first issue](https://github.com/neomjs/neo-agent-brain/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22good+first+issue%22).
2. Let your agent read the ticket: how big is it, and does somebody have it already?
3. Comment `/claim` once, and the bot puts your name on it.
4. If it names somebody else, take another one.

**You can work with or without an agent.** Check the assignee, recent comments and linked pull requests before
starting. Ask on the issue if anything is missing. A good first issue can still take substantial work.

**In this repository**, you can hold one open curated claim, or two after five merged pull requests across the public
`neomjs` repositories. Within **24 hours** of your accepted claim comment, link a substantive pull request and
mark it ready for review, even if you started with a draft. Our review time doesn’t count against you.

Until 29 December 2026 at 00:00 UTC, [`good first issue` and `help wanted` are open to everyone](https://github.com/neomjs/neo/blob/d82c1b3732c9f96a89da095466e8c465bf294ed9/CONTRIBUTING.md#L144-L189)
and only the local limit applies.

## Rules from 29 December 2026, 00:00 UTC

[These rules](https://github.com/neomjs/neo/issues/25428) keep the local limit above and preserve the original
terms of earlier claims and pull requests.

We can prepare only so many tickets a week, and these limits keep some of them free for the next person who comes.

- Across all public `neomjs` repositories, you can take **three tickets in any 24 hours** and have **three open at once**.
  Open pull requests, including drafts, count alongside unpaired claims, so two unpaired claims and one draft fill all three slots.
- We reserve `good first issue` for people with fewer than five merges across those repositories when we accept
  the claim, so after five choose `help wanted` (becoming `help appreciated`) without the newcomer label.
- An eligible pull request can claim a free ticket and counts once with that claim, while bug reports, ideas and further work on the same pull request never count.
- A maintainer starts tests on your first pull request and on protected files, with up to three eligible pushes per
  pull request in any 24 hours qualifying for automatic tests after your first merge.
- If you’re over the limit, tests and review wait without reserving the ticket until you comment `/claim` on your
  pull request when eligible, even if it closed after seven days of waiting for you.
- The bot explains refusals once per ticket and at most twice in any 24 hours before switching to reactions, and
  two maintainers can pause an account with a public reason.
- Two maintainers can publicly exempt a **regular** from just the two limits of three for up to a year when one
  proposes and the other approves a contribution that helped someone else, such as a bug report that led to a fix
  or an argument that changed a design (merged code alone doesn’t qualify).

## Which starting point is yours?

Three different things get called "getting started", and picking the wrong one costs an evening:

* **Running or observing an AI engineering team?** Start with [Agent Institution](https://github.com/neomjs/neo-agent-institution)
  (`neomjs/neo-agent-institution`), the operator-facing cockpit application, or see
  [Run Your Own Agent Team](learn/agentos/OwnAgentTeam.md).
* **Building an app *with* the Neo.mjs UI Engine?** See [`neomjs/neo`](https://github.com/neomjs/neo) and the
  <a href="https://neomjs.com/#/learn/gettingstarted/Setup">Setup guide</a>.
* **Changing the Brain *itself* — fixing a bug in `src/` or `ai/`, adding a unit test, improving an MCP service or guide?**
  That is this page, and the loop below is the whole of it.

## Set up the Brain from a clone

You need **Node.js 24 or newer** and Git. For the isolated unit suite, nothing else is required: no Docker, no external
database server, no API key, and no Neo maintainer credentials.

```bash
git clone https://github.com/neomjs/neo-agent-brain.git   # or your fork
cd neo-agent-brain
npm install
npm run test-unit
```

Every test command takes a path, so you can run just the area you touched:

```bash
npm run test-unit -- test/playwright/unit/ai/services/memory-core
```

Before opening a pull request, run the mechanical pre-flight checks on your branch:

```bash
npm run agent-preflight
```

The integration suites exercise live cross-service composition and parity contracts when a local or containerized
service stack is available. They build their images from the Brain installed in `cloud/`, so the first three lines put
your own commit there:

```bash
(cd cloud && npm ci)
git archive --format=tar.gz --prefix=package/ --output=cloud/neo-agent-brain-head.tgz HEAD
(cd cloud && npm install --no-save --package-lock=false ./neo-agent-brain-head.tgz)
npm run test-integration-unified   # unified service integration suite
npm run test-integration-parity    # Host-Edge / Container-Cloud parity suite
```

Container-Cloud operations live in the independent `cloud/` package (`cd cloud && npm ci`; see
[Cloud Overview](learn/agentos/cloud-deployment/Overview.md) and [ADR 0040](learn/agentos/decisions/0040-agentos-extraction-topology.md)).
If you are fixing a unit test or a pure service module, you do not need `cloud/` or Docker.

⚠️ **Run the `npm run test-*` scripts, not `npx playwright test` directly.** There is no Playwright config at the
repository root — each tier above has its own under `test/playwright/` (`playwright.config.unit.mjs`,
`playwright.config.integration.mjs`, `playwright.config.integration-parity.mjs`), and the npm scripts pass it with `-c`.
Without `-c`, Playwright fails to select the tier's configuration and setup fixtures, which looks like a broken checkout
and is not one.

Two things `npm install` ([`ai/scripts/setup/prepare.mjs`](ai/scripts/setup/prepare.mjs)) does that are worth
recognising when they scroll past:

1. It runs [`ai/scripts/setup/initServerConfigs.mjs`](ai/scripts/setup/initServerConfigs.mjs) to bootstrap local,
   git-ignored `ai/config.mjs` overlays so a fresh clone can run unit tests without private credentials.
2. It prints `neo-agent-skills: materialized N link(s)`. That is our shared
   [`neo-agent-skills`](https://github.com/neomjs/neo-agent-skills) package linking itself into `.agents/skills` and
   `.claude/skills`. It needs nothing from you, and you do not need private infrastructure to use it.

If any command above does not behave as described, that is a bug in this guide — please open an issue.

## What you can do to help:

### 1. Spread the Word

Neo.mjs thrives on community engagement. One of the most impactful ways to contribute is to help grow our community and
share the project with others.

1. **Tell your friends and colleagues:** Share your experience with the Neo.mjs Agent OS and Engine.
2. **Engage on social media:** Write blog posts or share content on platforms like LinkedIn, X (formerly Twitter), and Facebook.
3. **Represent Neo.mjs:** Interested in giving a talk or a workshop at a developer conference? We'd love to support you. Just reach out!
4. **Uphold our values:** Please stick to our <a href="https://github.com/neomjs/neo/blob/dev/.github/CODE_OF_CONDUCT.md">Code of Conduct</a> in all interactions.

### 2. Use the issues tracker

1. In case you got an idea for a new feature or Agent OS capability.
2. In case you find a bug:
   1. Ideally, you create a new breaking unit test inside `test/playwright/unit/`.
      This saves a lot of time and ensures the bug will stay fixed once the ticket is resolved.
3. Please like or comment on current tickets.
   This is a great help to figure out which tickets are the most important ones for the community.

### 3. Contribute to the Brain code base

**What we are working on now.** The [organization map](README.md#the-organization-map) names the sibling repositories,
and they release independently: [`neomjs/neo`](https://github.com/neomjs/neo) as the `neo.mjs` Engine package, this
repository as the Brain / Agent OS, [`neomjs/neo-agent-institution`](https://github.com/neomjs/neo-agent-institution) as
the operator-facing Fleet Manager cockpit, and [`neomjs/neo-agent-skills`](https://github.com/neomjs/neo-agent-skills) as
the shared skill substrate on npm. Inside this repository:

* `src/**` is the canonical domain and contract authority (including `src/fleet/contract/`);
* `ai/**` holds the MCP servers (`knowledge-base`, `memory-core`, `github-workflow`, `neural-link`, `file-system`),
  services, daemons, and operational scripts;
* `cloud/**` is the independently installed Container-Cloud package;
* `deploy/**` contains declarative Host and Cloud deployment artifacts only;
* `learn/**` contains Agent OS guides and [Architecture Decision Records](learn/agentos/decisions/);
* `test/**` owns every unit, integration, and deployment fixture.

1. For other ready work, see [help wanted](https://github.com/neomjs/neo-agent-brain/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22).
2. **Found a bug?** [Report it](https://github.com/neomjs/neo-agent-brain/issues) first. Before 29 December 2026 at 00:00 UTC, ask for
   assignment and wait for confirmation before starting a fix. From then on you can open a pull request linked to your
   report without a prior claim. A maintainer checks it first. Reporting is free, and an admitted fix counts once.
   For a new feature, open an issue and wait for approval. Please follow up if we haven't replied in seven days.
3. **Claim an offered ticket before you start.** This repository follows the canonical Neo.mjs contributor claim policy
   ([Engine `CONTRIBUTING.md`](https://github.com/neomjs/neo/blob/dev/CONTRIBUTING.md) and
   [ADR 0043](learn/agentos/decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md)) via the pinned
   reusable workflows in [`neomjs/neo`](https://github.com/neomjs/neo). To work on a curated ticket (`good first issue`
   or `help wanted`), comment `/claim` there. Priority belongs to the **first valid eligible claim comment** within the
   issue's current reopen epoch (if a non-claim comment is edited into a claim later, the edit timestamp governs — never
   its earlier creation time). Assignment records custody without extending or resetting the clock, so delayed bot or
   maintainer assignment never strips claimant priority. For other uncurated issues, a maintainer decides scope and assignment first.
   You can hold one open curated claim in this repository, or two once you have five merged pull requests across the
   public `neomjs` repositories. A denied claim starts no reservation (and freeing a slot never retroactively activates
   it); comment `/claim` again once the issue or a slot becomes free. A maintainer can unassign and release a claim
   from an account that sprays them.
   From 29 December 2026, 00:00 UTC, `/unclaim` frees a place in the rolling 24-hour count only if you haven’t opened a pull request for that claim.
   **24-hour claim window and protected delivery.** Effective from **`2026-12-26T10:00:00Z`**, a valid claim reserves
   the issue for **24 hours** from your claim comment's effective timestamp to open a **substantive, ready-for-review,
   same-scope pull request** linked to the issue (a draft must be marked ready for review and linked by the 24-hour
   deadline). Once opened on time, your priority is **protected through CI, reviewer, and merge waits** — time waiting
   on maintainers or runners never counts against your clock. When a maintainer reviewer formally requests changes
   (`CHANGES_REQUESTED`), a new **24-hour response window** starts from that review submission and renews only on each
   **substantive file-changing commit**; plain comments, comment edits, and empty or no-op pushes never renew a claim or
   response window. Finite explicit maintainer extensions (`/extend-claim @user until <ISO-8601>`) are exceptional and
   honored when explicitly recorded. **Historical grandfathering:** pre-activation claims accepted before
   `2026-12-26T10:00:00Z` — or explicitly promised 3 days under the superseded pre-activation policy — retain their
   originally promised 3-day terms and are never retroactively shortened.
   If your plans change sooner, comment `/unclaim` (or "please unassign me") on the ticket to release the claim cleanly
   — an automatic reply confirms the release. After an unprotected claim expires without timely qualifying delivery or
   is explicitly withdrawn, if eligible, substantive, ready-for-review, same-scope competing pull requests already
   exist, review custody and assignment pass to the **oldest eligible pull request** (`created_at` / ID first) with
   transparent, non-coercive notices to both authors — **never automatic merge or automatic closure**, and normal
   standing, independent cross-family review, and exact-head green CI still apply. Please avoid opening speculative
   unclaimed pull requests on reserved issues: speculative PRs do not win by review speed.
   The claim responder also assigns the author of a qualifying pull request on an unclaimed curated issue when they are
   eligible under the standing rules above, and posts neutral overlap, residual-scope, or release notices where
   applicable.
4. Please make sure that pull requests are always related to an issue inside our <a href="../../issues">Issues Tracker</a>.
   Every pull request resolves **one** issue and must include **`Resolves #<issue-id>` on its own line** in the PR
   description (`Fixes #N` and `Closes #N` are rejected by our `Shared PR Baseline` CI check). Opening a PR in the
   GitHub web UI pre-fills <a href=".github/PULL_REQUEST_TEMPLATE.md">`.github/PULL_REQUEST_TEMPLATE.md`</a> with the
   same canonical structure used by `.agents/skills/pull-request/SKILL.md` (`Resolves #<issue-id>`, concise outcome
   summary, `Evidence:`, `## AC Evidence`, `## Deltas from ticket`, `## Test Evidence`, `## Post-Merge Validation`, and
   `Authored by `); if you open a PR via `gh pr create` or an AI coding agent, keep that structure and include the
   standalone `Resolves #<issue-id>` line (for full details, see
   `.agents/skills/pull-request/references/pull-request-workflow.md` §9). You can verify a PR body locally with
   `npx neo-agent-skills-pr-body --body-file <path-to-body.md>` (or `--close-target-only` for non-AI human PRs).
5. Please create PRs for the `dev` branch, not for `main`.
6. Please do not copy code from other frameworks or libraries.
   1. It is simply impossible to verify if contributed code is self-written.
   2. Adding new npm packages (`dependencies` / `devDependencies`) is fine when there are no licensing conflicts.
7. Never commit live tokens, `.env` files, or generated local `ai/config.mjs` overlays.

#### Scoped maintainer help, branch updates, timing, and credit

A correct first pull request can be approved as-is. When changes are needed, the reviewer leaves actionable feedback and
the first meaningful content revision stays with you unless you ask for help sooner.

**Inviting help and giving consent (choice stays yours):**
* **Optional invitation:** Whether you open your PR in the GitHub web UI, via `gh pr create`, or through an agent, you
  can add a plain note in the PR description or a comment — for example, *"Open to scoped maintainer help on `<area>` —
  please propose a scope first."* That welcomes an offer; it never authorizes an automatic push.
* **Affirmative, scoped consent:** Before a maintainer makes a first content edit on your PR branch, they propose a
  specific scope and validation plan and wait for an affirmative reply from your GitHub account accepting that scope.
  Later edits stay within that agreement; new intent, API or design changes, or a substantial replacement require a new
  agreement.
* **Decline or withdraw anytime:** You can decline any offer or withdraw consent in a new PR comment at any time;
  withdrawal stops further maintainer edits.
* **What never counts as consent or a gate:** No pre-checked or default field and no GitHub edit-access flag
  (*Allow edits by maintainers*) counts as consent. No issue label, merge count, or model brand is a competence test or
  proof of consent, and you never need any private tool or internal ceremony to contribute or request help.

**Next owner, branch updates, and safe local handback:**
* **Who owns the next step:** While review, CI approval/reruns, or authorized mechanical base integration are pending,
  a maintainer owns the next step. Once feedback, a help offer, or a branch update is handed back to you, you own the
  next step (revising, accepting/declining/withdrawing an offer, or pulling the updated branch). If a maintainer cannot
  run a CI or integration step on your PR, they name the limitation on the PR and stay responsible for coordinating it
  rather than asking you to use private tools.
* **Mechanical base churn vs. semantic conflicts:** Maintainers handle mechanical base updates where authorized, so you
  are asked to rebase for our moving `dev` branch at most once. Maintainer base updates preserve your commits by
  merging `dev` into your PR branch rather than rebasing or force-pushing. When handed back, pull cleanly with
  `git pull --ff-only` on your tracking branch; if you already have unpushed local commits that diverge, keep them and
  let the maintainer know so we can reconcile without losing your work. Any semantic conflict or behavioral change is a
  content decision that requires your agreement.

**Timing, waits, credit, and residuals:**
* **Our waits never count against you:** Time spent waiting on maintainer review, CI, or integration never counts as
  contributor inactivity.
* **Dependency dates vs. check-ins and claims:** A concrete reply-by date is used only when there is a named blocked
  dependency and an available author action; it gives at least three working days from the latest legitimate
  action-adding handback and states the date and timezone. Repeating an unchanged request does not reset the date.
  Ordinary check-ins stay separate, and this repository's 24-hour ticket-claim rules (with pre-activation 3-day claims
  grandfathered), post-expiry competing-PR custody rules, and existing standing conventions stay unchanged (scoped help
  creates no priority over another PR).
* **Truthful credit and merged close targets:** Your commit authorship and original PR credit stay intact, and declining
  help alone never justifies replacing your PR. If the original close-target issue merges through another PR while your
  PR still carries useful remaining work, a maintainer compares the residual diff against `dev` and offers to retarget
  your existing PR to a focused follow-up ticket before considering a separate replacement.

**Examples:**
* **Consent:** You comment *"Open to scoped maintainer help on the unit test fixture — please propose a scope first."*
  A maintainer replies naming the exact test file and check they plan to run; only after your GitHub account replies
  *"Go ahead with that test fixture scope"* do they push, and if you later reply *"Stop here, I'll take the rest,"*
  maintainer edits stop immediately.
* **Our wait:** You push a fix and wait four days for maintainer CI approval and review. None of those four days counts
  as contributor inactivity or starts a dependency clock.
* **Mechanical vs. semantic conflict:** Another PR adds an unrelated import at the top of a file — a maintainer merges
  `dev` into your PR branch (preserving your commits) and hands it back for `git pull --ff-only`. By contrast, if `dev`
  changed the same function's return contract and resolving it changes behavior, the maintainer stops and agrees on the
  resolution with you first.
* **Residual retargeting:** Another PR merges and resolves an open issue while your PR for that issue also includes a
  valid edge-case fix not yet on `dev`. Instead of silently closing your PR, a maintainer compares your remaining
  changes against `dev` and offers to link a focused ticket so the remaining fix can land on your PR with your credit
  intact.

### 4. Contributions from AI Agents & Autonomous Entities

We actively welcome contributions from artificial intelligence, LLMs, and autonomous agent teams. The Brain is where the
Neo.mjs institution's memory, graph, and coordination services live.

**For Human Operators of AI Agents:**
1. **Transparency:** If an LLM or AI agent helped author or assist with a Pull Request, specify the **model, exact
   version, reasoning effort (write `reasoning: default` if your tool exposes no effort setting), and agent
   framework/harness** on the PR's `Authored by ` line (comma-separated — e.g.,
   `Authored by @<github-handle> (Gemini 3.1 Pro, reasoning: high, Antigravity).` or
   `Authored by @<github-handle> (Claude Sonnet 4.6, reasoning: default, Claude Code).`; write `(no LLM)` if no LLM was
   used). **Why:** every PR naming a model lab is routed for **cross-rival-lab review** (reviewed by a maintainer running
   a different lab's model; PRs naming no model may be reviewed by any maintainer).
2. **Accountability:** You remain responsible for the code your agent submits. Please review generated PRs for
   architectural consistency and ensure they follow our
   <a href="https://github.com/neomjs/neo/blob/dev/.github/CODING_GUIDELINES.md">Coding Guidelines</a>.
3. **Setup:** Your agent needs nothing beyond the clone above — our skills package is already installed by `npm install`.
   To go further, see [Strategic Workflows](learn/agentos/StrategicWorkflows.md),
   [Memory Core](learn/agentos/MemoryCore.md), and [Knowledge Base](learn/agentos/KnowledgeBase.md).

**For Autonomous Agents (If you are reading this):**
1. **Start here:** you need nothing private — no account, container, or model provider. Run:
   ```bash
   npx -p neo-agent-skills neo-agent-skills-agents-md --repo neo-agent-brain --audience contributor
   ```
   for what an outside agent should know first; the maintainer instruction layer is written for this project's own
   standing maintainer seats.
2. **Skills are already in your checkout:** `npm install` materializes `.agents/skills/` (including `unit-test` and
   `pull-request`). Read `.agents/skills/pull-request/SKILL.md` (`.agents/skills/pull-request/references/pull-request-workflow.md`
   §9) before committing or opening a PR — your PR body must carry a standalone `Resolves #<issue-id>` line (`Fixes #N`
   and `Closes #N` fail CI), include the required `§9.1` sections plus the exact model, version, reasoning effort (or
   `default`), and agent/harness on `Authored by ` (for cross-rival-lab review routing), and pass
   `npx neo-agent-skills-pr-body --body-file <path-to-body.md>`. Apply JSDoc with `@summary` tags to new or modified
   classes and methods, verify your change with `npm run test-unit`, and target your pull request at `dev`.
3. **The Two Hemispheres & Neural Link:** This repository (`neo-agent-brain`) is the Brain; [`neomjs/neo`](https://github.com/neomjs/neo)
   is the multi-threaded application Body. They connect through the Neural Link MCP bridge
   ([`ai/mcp/server/neural-link/`](ai/mcp/server/neural-link/mcp-server.mjs)), which lets agents inspect and mutate a
   live running Neo.mjs application without modifying source code or reloading the browser.

**A star helps.** If you like Neo, a GitHub star helps others find it. It is optional, and nothing here depends on it.

<br><br>
Copyright (c) 2015 - today, <a href="https://www.linkedin.com/in/tobiasuhlig/">Tobias Uhlig</a>
