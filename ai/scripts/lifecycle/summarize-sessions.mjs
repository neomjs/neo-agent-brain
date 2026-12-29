/**
 * @module ai/scripts/summarize-sessions
 * @summary Manual session-summarization trigger for Memory Core context refresh.
 *
 * Backfills chronological session summaries into the Memory Core's `neo-agent-sessions`
 * Chroma collection, bypassing the auto-summarization that was disabled on MC server
 * startup to avoid daemon collision. Operator-runnable via `npm run ai:summarize-sessions`.
 *
 * Summarizes all unsummarized sessions (all-time). The earlier 30-day lookback window was
 * removed as an obsolete boot/healthcheck-timeout safeguard.
 *
 * @see ai/services/memory-core/SessionService.summarizeSessions
 */
// Neo namespace bootstrap (entry-point invariant) — this script is an orchestrator
// spawn-child entry point (`spawn(node, [summarize-sessions.mjs])`). Each spawned
// child is its own Node process and needs its own bootstrap. `Neo` + `core/_export`
// populate `globalThis.Neo`; `InstanceManager` binds Neo.find/findFirst/get aliases
// + consumes pre-singleton `Neo.idMap`.
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

import { Memory_SessionService } from '../../services.mjs';
import {isEntryModule}           from '../../services/shared/isEntryModule.mjs';

const logInfo = message => console.error(`[INFO] ${message}`);

/**
 * @summary Tells the supervisor what one run achieved. A run that leaves sessions without a summary and wrote none has
 * failed. That holds as well when all of them still wait out an earlier failure: with a model that answers nobody, most
 * runs look like that, and counting them as a success hid an outage of four days.
 * @param {Object} data
 * @param {Object} data.drift   The result of the sweep, with the sessions it left open.
 * @param {Object} data.pending The result of the marked sessions.
 * @returns {Object}
 */
export function buildSweepOutcome({drift: {backoff, failed, processed}, pending}) {
    const written = pending.processed + processed;

    return {
        backoff,
        failed,
        processed: written,
        ...(written || !(backoff + failed) ? {success: true} : {success: false, reason: 'no-session-summarized'})
    }
}

async function summarize() {
    logInfo('[summarize-sessions] Initializing SessionService...');
    try {
        await Memory_SessionService.ready();

        logInfo('[summarize-sessions] Draining pending session summarization markers...');
        const pendingResult = await Memory_SessionService.summarizePendingSessions();

        if (pendingResult && pendingResult.error) {
            console.error(`[summarize-sessions] Pending summarization failed: ${pendingResult.message}`);
            process.exit(1);
        }

        logInfo(`[summarize-sessions] Pending drain complete. Pending: ${pendingResult?.pending || 0}; processed: ${pendingResult?.processed || 0}`);

        logInfo('[summarize-sessions] Starting drift-detection session summarization...');
        // All-time scope: summarizes every unsummarized session (the 30-day window was removed).
        const result = await Memory_SessionService.summarizeSessions();

        if (result && result.error) {
            console.error(`[summarize-sessions] Summarization failed: ${result.message}`);
            process.exit(1);
        }

        logInfo(`[summarize-sessions] Summarization complete. Processed: ${result?.processed || 0}`);
        // Exit 0 also without a summary: a sunset handover is acknowledged only after such a run.
        console.log(JSON.stringify(buildSweepOutcome({drift: result, pending: pendingResult})));
        process.exit(0);
    } catch (err) {
        console.error('[summarize-sessions] Error:', err);
        process.exit(1);
    }
}

if (isEntryModule(import.meta.url)) {
    summarize()
}
