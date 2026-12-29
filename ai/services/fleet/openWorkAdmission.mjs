import {isEligibleOutsidePullRequest} from './openWorkHolder.mjs';

/**
 * @summary Translate public GitHub observations for the Engine's contributor policy. An outside
 * author or speaker can be paused. Unreadable evidence leaves the ordinary human route open.
 * Keep raw comments, list entries and the reader local to this pulse.
 */
export default class OpenWorkAdmission {
    /**
     * @summary Resolve the public lists once per pulse. Repositories on other forges never consult them.
     * @param {Object} reader The producer's GitHub reader.
     * @param {String} at Observation instant.
     * @param {Object} [engine] Canonical policy module for an isolated replay.
     * @returns {Promise<Object|null>} Active policy and account numbers, or no authority to silence work.
     */
    static async read(reader, at, engine) {
        if (!/^https:\/\/api\.github\.com\/?$/.test(reader?.apiBase) || typeof reader.rest !== 'function') return null;
        try {
            engine ??= await import('neo.mjs/buildScripts/util/contributorPolicy.mjs');
            const getContent = async ({owner, repo, path, ref}) => ({
                data: await reader.rest(`/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`)
            });
            const {complete, policy, paused} = await engine.loadContributorPolicyState({github: {rest: {repos: {getContent}}}});
            if (!complete || !engine.isPolicyEffective(policy, at)) return null;

            const ids = new Set(paused.filter(entry => engine.isPausedAccount([entry], entry.id, at)).map(entry => entry.id));
            return {engine, policy, ids}
        } catch {
            return null
        }
    }

    /**
     * @summary The Engine parser consumes REST identities. GraphQL omits the workflow bot's login suffix.
     * Only the latest complete page can spare the older read, and only if it holds a matching decision.
     * @param {Object} node Original PR, with its last comments in creation order.
     * @param {Object} row Current normalized observation.
     * @param {Object} policy Active Engine policy.
     * @param {Function} readComments Lazy complete REST read for this PR.
     * @returns {Promise<Object|null>} Latest admission for precisely this repository, PR and author.
     */
    static async decision(node, row, {engine, policy}, readComments) {
        if (!row.authorId || !engine.isPolicyEffective(policy, node.createdAt)) return null;
        const target = {repo: row.repo, pr: row.number, actorId: row.authorId},
              bots   = (Array.isArray(node.comments?.nodes) ? node.comments.nodes : []).filter(item =>
                  item?.author?.__typename === 'Bot' && item.author.login === 'github-actions');

        if (typeof node.comments?.pageInfo?.hasPreviousPage === 'boolean' && bots.every(item =>
            typeof item.body === 'string' && Number.isFinite(Date.parse(item.createdAt)) &&
            /^[1-9]\d*$/.test(item.fullDatabaseId) && Number.isSafeInteger(Number(item.fullDatabaseId)))) {
            const latest = engine.parsePrAdmission(bots.map(item => ({
                id: Number(item.fullDatabaseId), created_at: item.createdAt,
                body: item.body, user: {type: 'Bot', login: 'github-actions[bot]'}
            })), target);
            if (latest || node.comments.pageInfo.hasPreviousPage === false) return latest
        }

        const all = await readComments();
        return all && engine.parsePrAdmission(all, target)
    }

    /**
     * @summary Enrich fresh observations only. Pre-policy PRs keep their terms except for an active pause.
     * @param {Object[]} entries Source nodes, normalized rows and their shared lazy comment readers.
     * @param {Object} reader The pulse's reader, used only for public GitHub data.
     * @param {String} at Observation instant.
     * @param {Object} [engine] Canonical policy module.
     */
    static async apply(entries, reader, at, engine) {
        const eligible = entries.filter(({node, row}) => node.repository?.visibility === 'PUBLIC' &&
            /^neomjs\/[\w.-]+$/i.test(row.repo) && !row.draft && !row.bot &&
            (isEligibleOutsidePullRequest(row) || row.turns.some(turn => !turn.member && !turn.bot && turn.speakerId)));
        if (!eligible.length) return;
        const active = await this.read(reader, at, engine);
        if (!active) return;

        await Promise.all(eligible.map(async ({node, row, readComments}) => {
            const outside  = isEligibleOutsidePullRequest(row),
                  decision = outside && await this.decision(node, row, active, readComments),
                  speakers = new Set(row.turns.map(turn => turn.speakerId).filter(id => active.ids.has(id)));

            row.contribution = {
                ...(outside && active.ids.has(row.authorId) ? {paused: true} : {}),
                ...(speakers.size ? {pausedSpeakers: [...speakers]} : {}),
                ...(decision?.outcome === 'held' ? {held: true, reviewAfter: decision.reviewAfter} : {}),
                ...(decision?.admissionId ? {admissionId: decision.admissionId} : {}),
                ...(decision?.handledCommandId ? {handledCommandId: decision.handledCommandId} : {})
            }
        }))
    }
}
