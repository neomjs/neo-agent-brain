# Synced Content Markdown Grammar

Single source of truth for the markdown structure the gh-workflow syncers emit for **Issues**, **Pull Requests**, and **Discussions** — so downstream consumers (notably the portal news view parsers `Portal.view.news.{tickets,pulls,discussions}.Component`) don't re-derive, and mis-derive, it.

Verified against the emit code (`PullRequestSyncer.mjs`, `DiscussionSyncer.mjs`, `IssueSyncer.mjs`) and corpus samples (`pr-105.md`, `discussion-11089.md`, `issue-9.md`).

## Common rules

- Each file is `gray-matter` frontmatter followed by a markdown body.
- The item's own text precedes the conversation sections. The heading depends on the item type.
- Conversation entries are delimited by their `###` header. **Never split on a bare `---`** — horizontal rules appear inside entry bodies.
- Timestamps are ISO-8601 UTC (`<ISO_Z>`, e.g. `2026-05-10T01:43:13Z`).

## Issues — `IssueSyncer`

- Frontmatter includes `id`, `title`, `state` (`OPEN` or `CLOSED`), `githubUrl`, `labels`, `author`, `createdAt`, `updatedAt`, `parentIssue`, `subIssues` and `commentsCount`. Closed issues also carry `closedAt`.
- The title (`# <title>`) and description precede `## Timeline`, which appears when the source has timeline entries.
- `## Timeline` interleaves:
  - **Events** — `- <ISO_Z> @user <action>` (e.g. ``added the `bug` label``, `closed this issue`, ``referenced in commit `<sha>` ``, `cross-referenced by PR #N`).
  - **Cross-references** — local sources use `#N` or `PR #N`. Public external sources use `owner/repo#N` or `PR owner/repo#N`. The syncer omits private or ambiguous external events, including the actor. A deleted local source renders as `(deleted)`.
  - **Comments** — a `### @user - <ISO_Z>` header, then comment markdown until the next header.

## Pull Requests — `PullRequestSyncer`

- Frontmatter includes `number`, `title`, `state` (`OPEN`, `MERGED` or `CLOSED`), `author`, `createdAt`, `updatedAt`, `closedAt`, `mergedAt`, `base`, `head`, `url`, `contentTrust` and `declaredIssueNumbers`.
- `declaredIssueNumbers` lists distinct positive local issue numbers in first-seen order. A closing line in the author's description starts with `Resolves`, `Closes` or `Fixes`, an optional colon, whitespace and either `#N` or `owner/repo#N`. Both coordinates must match the configured origin, ignoring case. The reader skips an initial byte-order mark before checking fences and allows trailing notes. Code blocks, the title and conversation entries supply no declarations.
- An empty list means no declarations. Older mirrors can lack the field. For those mirrors only the original bare-number grammar applies before a possible child section, without colon or byte-order mark handling. Neither missing nor malformed metadata authorizes link removal.
- The author's description comes first, without a required heading. The syncer appends `## Comments` and `## Reviews` separately. Authors can use the same headings in their text.
  - Comment entries start with `` ### `@user` commented on <ISO_Z> ``.
  - Review entries start with `` ### `@user` (<STATE>) reviewed on <ISO_Z> ``. Treat unknown states as neutral.
- To build one timeline, merge the entries by timestamp.

## Discussions — `DiscussionSyncer`

- Frontmatter: `number, title, author, category` (`Ideas`|`General`|`Q&A`|…), `createdAt, updatedAt, closed` (boolean), `closedAt`, and the source-owned `routingDispositionSchemaVersion, routingDisposition, routingDispositionReason, routingDispositionEvidence`. No `state`, no `labels`; raw timestamps are observability and never routing-liveness authority.
- Sections: `## Description`, then `## Comments`.
- `## Comments` entries: `` ### `@user` commented on <ISO_Z> `` — the backtick form, **like PRs, not** the issue `- <ts> @user` event form.
- Threaded replies follow their parent comment, each headed `` #### Reply depth=<N> by `@user` on <ISO_Z> `` with raw reply markdown after the header. Parent association is lexical: a reply belongs to the preceding top-level comment until the next top-level `` ### `@user` commented on <ISO_Z> `` header.
- Legacy flattened reply blocks headed `` > **Reply by `@user`** on <ISO_Z> `` remain readable as part of the parent comment body; consumers must not split on those legacy blockquotes.
- Accepted answers are emitted as GitHub-style callouts (`> [!ANSWER]`) before accepted top-level comments or accepted replies.

## Quick reference — entry header by type

| Type | Section | Entry header |
|---|---|---|
| Issue event | `## Timeline` | `- <ISO_Z> @user <action>` |
| Issue comment | `## Timeline` | `### @user - <ISO_Z>` |
| PR comment | `## Comments` | `` ### `@user` commented on <ISO_Z> `` |
| PR review | `## Reviews` | `` ### `@user` (<STATE>) reviewed on <ISO_Z> `` |
| Discussion comment | `## Comments` | `` ### `@user` commented on <ISO_Z> `` |
| Discussion reply | Parent discussion comment | `` #### Reply depth=<N> by `@user` on <ISO_Z> `` |

## Consumers

- `Portal.view.news.tickets.Component` — issues (exists).
- `Portal.view.news.pulls.Component` — pull requests (#12213).
- `Portal.view.news.discussions.Component` — discussions (#12211).

When changing the emitted grammar, update this file and the affected parser(s) in the same change.
