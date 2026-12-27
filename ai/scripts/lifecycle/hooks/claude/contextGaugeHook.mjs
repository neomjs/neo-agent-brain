import fs from 'node:fs';

import {decideOperatorAway}   from '../../stopHookDecision.mjs';
import {isEntryModule}        from '../../../../services/shared/isEntryModule.mjs';
import {readOperatorPresence} from '../seatConfig.mjs';

/**
 * @module ai/scripts/lifecycle/hooks/claude/contextGaugeHook
 * @summary Tells a Claude session that its handover is due, while it can still act on it.
 *
 * A turn can run for hours, and the harness compacts in the middle of one. A session that has to remember to
 * read its gauge misses its handover, and after the compaction the gauge reads low again. So this hook reads
 * the gauge from the transcript and speaks before each model request past the line (`PostToolBatch`) and right
 * after a compaction (`SessionStart`). `wakeListenerHook` opens its digest with the same line. While the
 * operator is away it says nothing: no rotation can open the next session then, so compacting is right.
 */

/**
 * The share of the model window past which a handover is due: trigger 1 of the `session-sunset` skill.
 * @type {Number}
 */
export const HANDOVER_SHARE = 0.75;

/**
 * The model window of a Claude seat, for an event whose payload carries no `context_window`.
 * @type {Number}
 */
export const MODEL_WINDOW = 1000000;

/**
 * How much of a transcript's end is read for its last request. The request's own tool results follow it, and
 * with images they reached 3.9 MB.
 * @type {Number}
 */
export const TAIL_BYTES = 8 * 1024 * 1024;

const AUTO_COMPACTION = Buffer.from('"compactMetadata":{"trigger":"auto"'),
      USAGE_KEYS      = ['cache_creation_input_tokens', 'cache_read_input_tokens', 'input_tokens', 'output_tokens'];

/**
 * @summary The context one transcript line reports.
 * @param {String} line
 * @returns {Number} Tokens; 0 for a cut line, a subagent's line, or a message the harness wrote itself.
 */
function contextOf(line) {
    try {
        const {isSidechain, message} = JSON.parse(line);

        return isSidechain ? 0 : USAGE_KEYS.reduce((sum, key) => sum + (message?.usage?.[key] || 0), 0)
    } catch {
        return 0
    }
}

/**
 * @summary The size of a session's context: what its last request sent and received.
 * @param {String} transcriptPath
 * @returns {Number} Tokens; 0 when the transcript's end holds no request.
 */
export function readContextTokens(transcriptPath) {
    const fd = fs.openSync(transcriptPath, 'r');

    try {
        const {size} = fs.fstatSync(fd),
              tail   = Buffer.alloc(Math.min(size, TAIL_BYTES));

        fs.readSync(fd, tail, 0, tail.length, size - tail.length);

        for (const line of tail.toString().split('\n').reverse()) {
            const tokens = line.includes('"type":"assistant"') ? contextOf(line) : 0;

            if (tokens > 0) return tokens
        }

        return 0
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * @summary How often the harness compacted a session by itself. A manual `/compact` is a person's choice and
 * does not count. Transcripts reach hundreds of MB, so the file is read in chunks and never parsed.
 * @param {String} transcriptPath
 * @returns {Number}
 */
export function countAutoCompactions(transcriptPath) {
    const chunk = Buffer.alloc(TAIL_BYTES),
          fd    = fs.openSync(transcriptPath, 'r');
    let count = 0,
        kept  = 0,
        read;

    try {
        while ((read = fs.readSync(fd, chunk, kept, chunk.length - kept, null)) > 0) {
            const view = chunk.subarray(0, kept + read);

            for (let at = view.indexOf(AUTO_COMPACTION); at !== -1; at = view.indexOf(AUTO_COMPACTION, at + 1)) count++;

            // One byte less than the record's mark stays, so a mark across two chunks is found once
            kept = Math.min(view.length, AUTO_COMPACTION.length - 1);
            view.copyWithin(0, view.length - kept)
        }

        return count
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * @summary Whether the Fleet's record says the operator is away. Without a record they are not.
 * @returns {Promise<Boolean>}
 */
async function isOperatorAway() {
    return decideOperatorAway(await readOperatorPresence()) === true
}

/**
 * @summary The line a session hears when its handover is due.
 *
 * Past {@link HANDOVER_SHARE} it is due at every event. Before a wake digest it is also due once the harness
 * has compacted the session, whatever the gauge reads: that session missed its handover.
 * @param {Object}   payload                  The hook's parsed stdin.
 * @param {Function} [isAway=isOperatorAway] Reads the operator's presence, only when there is a line to say.
 * @returns {Promise<String|null>} `null` when nothing is due, or while the operator is away.
 */
export async function readHandoverLine(payload, isAway = isOperatorAway) {
    // A subagent has a context of its own, and this transcript is its parent's
    if (payload.agent_id) return null;

    const event       = payload.hook_event_name,
          atWork      = event === 'PostToolBatch' || event === 'SessionStart',
          tokens      = readContextTokens(payload.transcript_path),
          window      = payload.context_window?.context_window_size ?? MODEL_WINDOW,
          compactions = atWork ? 0 : countAutoCompactions(payload.transcript_path);

    if ((tokens < window * HANDOVER_SHARE && compactions === 0) || await isAway()) return null;

    const gauge   = `${Math.round(tokens / 1000)}k of ${Math.round(window / 1000)}k tokens`,
          history = compactions === 0 ? '' : `, compacted ${compactions === 1 ? 'once' : `${compactions} times`}`;

    return `${event === 'SessionStart' ? 'Compacted at' : 'Context'} ${gauge}${history}: trigger 1 of session-sunset holds. ` +
        (atWork
            ? 'This session hands over once the step at hand is done, and starts nothing new.'
            : 'This session hands over now, and its successor takes the wakes below.')
}

async function main() {
    let raw = '';

    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;

    const payload           = JSON.parse(raw),
          additionalContext = await readHandoverLine(payload);

    if (additionalContext) {
        process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: payload.hook_event_name, additionalContext}}))
    }
}

if (isEntryModule(import.meta.url)) {
    // A gauge that can't be read costs the session its line, never its request
    await main().catch(error => console.error(`[WARN] [context-gauge] not read: ${error?.message || error}`))
}
