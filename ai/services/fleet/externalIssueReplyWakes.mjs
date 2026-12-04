/**
 * @module ai/services/fleet/externalIssueReplyWakes
 * @summary Reads only the external GitHub issues an operator enrolled for their authors.
 *
 * One existing Fleet pulse drives the reader. A GitHub comment anchor identifies the wake, while
 * the comment connection's cursor records how far the reader has safely processed that thread.
 */

const
    INTERVAL_MS  = 5 * 60 * 1000,
    MAX_WATCHES  = 20,
    ISSUE_REPO   = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/,
    SEAT         = /^@[a-z0-9-]{1,39}$/,
    COMMENT      = /^issuecomment-[1-9]\d{0,19}$/,
    READ_REPLIES = /* GraphQL */ `
        query ExternalIssueReplies($owner: String!, $repo: String!, $number: Int!, $after: String) {
            viewer { login }
            repository(owner: $owner, name: $repo) {
                issue(number: $number) {
                    author { login }
                    comments(first: 50, after: $after) {
                        edges {
                            cursor
                            node { author { __typename login } createdAt url }
                        }
                    }
                }
            }
        }
    `;

/**
 * @summary Validates opt-in records before any GitHub reads and rejects duplicate thread ownership.
 * @param {Object|null} registration The Fleet operator's versioned watch file.
 * @returns {Object[]}
 * @private
 */
function watchesOf(registration) {
    if (registration === null) return [];

    const {version, watches} = registration;
    if (version !== 1 || !Array.isArray(watches) || watches.length > MAX_WATCHES) {
        throw new Error('Invalid external issue watch list')
    }

    const threads = new Set();

    for (const {seat, repo, number, since} of watches) {
        const key = JSON.stringify([seat, repo, number]);
        if (typeof seat !== 'string' || !SEAT.test(seat) || typeof repo !== 'string' || !ISSUE_REPO.test(repo) ||
            ['.', '..'].includes(repo.split('/')[1]) || !Number.isInteger(number) || number < 1 || number > 2147483647 ||
            typeof since !== 'string' || !Number.isFinite(Date.parse(since)) || threads.has(key)) {
            throw new Error('Invalid or duplicate external issue watch')
        }

        threads.add(key)
    }

    return watches
}

/**
 * @summary Validates all returned comments before processing a page. An unexpected shape cannot
 * acknowledge a reply. GitHub's URL supplies the stable comment key without a 32-bit id conversion.
 * @param {Object} data
 * @param {Object} watch
 * @param {String} login
 * @returns {Object[]|null} Null if the authenticated viewer or issue author differs.
 * @private
 */
function repliesOf(data, watch, login) {
    const
        issue  = data?.repository?.issue,
        prefix = `https://github.com/${watch.repo}/issues/${watch.number}#`;

    if (data?.viewer?.login?.toLowerCase() !== login || issue?.author?.login?.toLowerCase() !== login) return null;

    const edges = issue.comments?.edges;
    if (!Array.isArray(edges) || edges.length > 50) throw new Error('Incomplete external issue reply page');

    return edges.map(({cursor, node}) => {
        const
            url     = node?.url,
            episode = typeof url === 'string' && url.toLowerCase().startsWith(prefix) ? url.slice(prefix.length) : '',
            at      = Date.parse(node?.createdAt);

        if (typeof cursor !== 'string' || !cursor || cursor.length > 2048 || !COMMENT.test(episode) ||
            !Number.isFinite(at) || (node.author !== null && typeof node.author?.login !== 'string')) {
            throw new Error('Invalid external issue reply')
        }

        return {cursor, episode, at, outside: node.author?.__typename === 'User' && node.author.login.toLowerCase() !== login}
    })
}

/**
 * @summary Creates a bounded post-pulse reader with a durable cursor per registration. A failed
 * read or admission leaves its reply pending, and failures on one issue do not block other watches.
 * @param {Object} options
 * @param {Object} options.watchStore
 * @param {Object} options.cursorStore
 * @param {Function} options.readers Returns the existing per-seat GitHub readers.
 * @param {Function} options.admitWake The operator-verified plane intake.
 * @param {Function} options.isEnabled Rechecks the existing Fleet wake activation before sending.
 * @param {Function} [options.now]
 * @param {Object} [options.log]
 * @returns {Function}
 */
export function createExternalIssueReplyRound({watchStore, cursorStore, readers, admitWake, isEnabled,
    now = Date.now, log = console}) {
    let nextReadAt = 0;

    return async () => {
        const at = now();
        if (at < nextReadAt || !isEnabled()) return;
        nextReadAt = at + INTERVAL_MS;

        const watches = watchesOf(watchStore.load());
        if (!watches.length) return;

        let cursors = cursorStore.load() ?? {};
        if (typeof cursors !== 'object' || Array.isArray(cursors) ||
            Object.values(cursors).some(cursor => typeof cursor !== 'string' || !cursor || cursor.length > 2048)) {
            throw new Error('Invalid external issue reply checkpoints')
        }

        const activeReaders = new Map((await readers()).filter(reader => !reader.benched && reader.query)
            .map(reader => [reader.seat.toLowerCase(), reader]));

        for (const watch of watches) {
            const
                {seat, repo, number, since} = watch,
                reader                      = activeReaders.get(seat),
                key                         = JSON.stringify([seat, repo, number, since]),
                [owner, name]               = repo.split('/');

            if (!reader || !isEnabled()) continue;

            let cursor = cursors[key] ?? null;
            try {
                const
                    data    = await reader.query(READ_REPLIES, {owner, repo: name, number, after: cursor}),
                    replies = repliesOf(data, watch, reader.login.toLowerCase());

                if (!replies) {
                    log.warn(`[fleet] external issue watch refused for ${seat} on ${repo}#${number}`);
                    continue
                }

                for (const reply of replies) {
                    if (!isEnabled()) break;

                    if (reply.outside && reply.at >= Date.parse(since)) {
                        const receipt = await admitWake({repo, number, head: null, kind: 'external-issue-reply',
                            episode: reply.episode, to: seat});
                        if (typeof receipt?.messageId !== 'string' || !receipt.messageId.startsWith('MESSAGE:')) break
                    }

                    cursor = reply.cursor
                }
            } catch {
                log.warn(`[fleet] external issue reply read or admission failed for ${seat} on ${repo}#${number}`)
            }

            if (cursor && cursor !== cursors[key]) {
                const next = {...cursors, [key]: cursor};
                cursorStore.save(next);
                cursors = next
            }
        }
    }
}
