import Neo                                                                     from 'neo.mjs/src/Neo.mjs';
import * as core                                                               from 'neo.mjs/src/core/_export.mjs';
import {readFile}                                                              from 'node:fs/promises';
import {createPlaneMailboxClient}                                              from '../../services/fleet/planeMailboxClient.mjs';
import {censusDefectNoteCaptures, foldDefectObservations, isDefectNoteSubject} from '../../services/memory-core/helpers/defectObservationFold.mjs';
import {
    buildDigestBody,
    collectSuppressedFingerprints,
    DIGEST_SUBJECT_PREFIX,
    isImmediateAttention,
    parseDigestCoverage,
    selectDigestRecords
} from '../../services/memory-core/helpers/defectObservationTriggers.mjs';

/**
 * @summary Prints the standing defect-observation ledger — the fold over `defect-note:` A2A
 * broadcasts (ticket-create's zero-ceremony capture channel).
 *
 * Read-only by construction: the mailbox is the canonical store, the fold is the projection,
 * and this script is one consumer. Nothing here writes, prunes, or mutates — aging is computed
 * at read time.
 *
 * `--digest` is the ledger's observer mode (the orchestrator's periodic tick drives it): the
 * promotion-trigger predicates run over the fold, and at most ONE digest broadcast is sent for
 * newly-qualifying observations — open, independently corroborated, neither promoted nor
 * dismissed, and not already reported at this count. Prior digest bodies are the re-report
 * suppression ledger, so a quiet ledger costs no A2A traffic. `--dry-run` prints the would-be
 * digest instead of sending it. The digest write is the mode's only mutation; promotion to a
 * ticket stays a deliberate full-ceremony act. A plane without a plane base is not configured for
 * the digest, which is not a failure: the tick prints the deferred envelope and exits 0, and the
 * supervisor records it as `skipped`.
 *
 * The fleet's mailbox lives on the PLANE, so the plane read is the default; `--local` folds the
 * in-process store of this checkout instead (test/isolated planes).
 *
 * Usage:
 *   node ai/scripts/diagnostics/defectObservations.mjs [--limit 500] [--quiet-after-days 7] [--json] [--local]
 *   node ai/scripts/diagnostics/defectObservations.mjs --digest [--dry-run]
 *   node ai/scripts/diagnostics/defectObservations.mjs --census [--input-file messages.json]
 *   node ai/scripts/diagnostics/defectObservations.mjs --plane-base http://127.0.0.1:3102   # operator boxes
 *
 * Plane coordinates resolve from `AiConfig.fleet.planeBase`/`planeBearer`; `--plane-base` overrides
 * the URL, and `NEO_FLEET_PLANE_BEARER` is the bearer's leaf-bound env channel (e.g.
 * `NEO_FLEET_PLANE_BEARER=$GH_TOKEN` on an operator box).
 */

const args = process.argv.slice(2);

function readArgValue(name, fallback) {
    const index = args.indexOf(name);
    return index === -1 ? fallback : args[index + 1];
}

const limit        = Number(readArgValue('--limit', 500)),
      quietAfterMs = Number(readArgValue('--quiet-after-days', 7)) * 24 * 60 * 60 * 1000,
      useLocal     = args.includes('--local'),
      useDigest    = args.includes('--digest'),
      useCensus    = args.includes('--census'),
      inputFile    = readArgValue('--input-file', null),
      dryRun       = args.includes('--dry-run');

if (args.includes('--input-file') && (!inputFile || inputFile.startsWith('--'))) {
    throw new Error('defectObservations: --input-file requires a JSON file path');
}

if (useDigest && (useCensus || inputFile)) {
    throw new Error('defectObservations: census and input-file modes are read-only and cannot send a digest');
}

if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`defectObservations: --limit must be a positive integer, got "${readArgValue('--limit', undefined)}"`);
}

/**
 * The observer tick: evaluates the promotion triggers over the plane mailbox and sends at most
 * ONE digest broadcast for newly-qualifying observations. Prior digest bodies are read back as
 * the re-report suppression ledger — a record re-qualifies only on count growth, and a quiet
 * ledger sends nothing.
 * @returns {Promise<void>}
 */
async function runDigest() {
    const {default: AiConfig} = await import('../../config.mjs'),
          planeBase           = (readArgValue('--plane-base', null) ?? AiConfig.fleet.planeBase).trim().replace(/\/+$/, '');

    if (!planeBase) {
        // stdout carries the envelope alone: the supervisor parses all of it as one JSON outcome
        console.log(JSON.stringify({deferred: true, reason: 'plane-base-unset'}));
        return;
    }

    const client = createPlaneMailboxClient({
        baseUrl   : `${planeBase}/mc/mcp`,
        credential: AiConfig.fleet.planeBearer
    });

    try {
        const identity = process.env.NEO_AGENT_IDENTITY || '@system',
              init     = await client.init({expectedIdentity: identity});

        if (!init.ok) {
            throw new Error(`defectObservations --digest: plane init failed — ${init.reason}`);
        }

        const {messages} = await client.listMessages({to: 'AGENT:*', status: 'all', limit}),
              defectRows = [],
              digestRows = [];

        for (const message of messages) {
            if (typeof message.subject !== 'string') continue;
            if (isDefectNoteSubject(message.subject)) defectRows.push(message);
            else if (message.subject.startsWith(DIGEST_SUBJECT_PREFIX)) digestRows.push(message);
        }

        const records    = foldDefectObservations(defectRows, {quietAfterMs}),
              suppressed = collectSuppressedFingerprints(defectRows),
              // The summary projection carries no body, so each prior digest needs its own
              // fetch. Digests are rare — at most one per qualifying tick.
              bodies     = [];

        for (const row of digestRows.slice(0, 20)) {
            const body = (await client.callTool('get_message', {messageId: row.messageId}))?.body;
            if (body) bodies.push(body);
        }

        const newly = selectDigestRecords({
            records,
            suppressedFingerprints: suppressed,
            priorCoverage         : parseDigestCoverage(bodies)
        });

        if (newly.length === 0) {
            console.log('defect-ledger digest: nothing newly qualifying — no message sent.');
            return;
        }

        const hasP0   = newly.some(isImmediateAttention),
              subject = hasP0
                  ? `${DIGEST_SUBJECT_PREFIX} ${newly.length} observation(s) require attention (includes P0 alarm)`
                  : `${DIGEST_SUBJECT_PREFIX} ${newly.length} observation(s) crossed independent-second-occurrence`,
              body    = buildDigestBody({records: newly});

        if (dryRun) {
            console.log(JSON.stringify({wouldSend: true, subject, records: newly}, null, 2));
            return;
        }

        const sent = await client.addMessage({
            to      : 'AGENT:*',
            subject,
            body,
            priority: 'normal'
        });

        console.log(`defect-ledger digest: sent ${newly.length} observation(s) — ${sent?.messageId || '(id not returned)'}`);
    } finally {
        await client.close();
    }
}

if (useDigest) {
    await runDigest();
    process.exit(0);
}

/**
 * @summary Reads the plane mailbox's requested message window via the single-viewer client.
 * @returns {Promise<Array<Object>>}
 */
async function readPlaneMessages() {
    const {default: AiConfig} = await import('../../config.mjs'),
          planeBase           = (readArgValue('--plane-base', null) ?? AiConfig.fleet.planeBase).trim().replace(/\/+$/, '');

    if (!planeBase) {
        throw new Error('defectObservations: no plane is configured (AiConfig.fleet.planeBase) — pass --plane-base or use --local');
    }

    const client = createPlaneMailboxClient({
        baseUrl   : `${planeBase}/mc/mcp`,
        credential: AiConfig.fleet.planeBearer
    });

    try {
        const identity = process.env.NEO_AGENT_IDENTITY || '@system',
              init     = await client.init({expectedIdentity: identity});

        if (!init.ok) {
            throw new Error(`defectObservations: plane init failed — ${init.reason}`);
        }

        const {messages} = await client.listMessages({to: 'AGENT:*', status: 'all', limit});

        return messages;
    } finally {
        await client.close();
    }
}

/**
 * @summary Reads this checkout's own mailbox window (isolated/test planes).
 * @returns {Promise<Array<Object>>}
 */
async function readLocalMessages() {
    const {default: LifecycleService}      = await import('../../services/memory-core/lifecycle/SystemLifecycleService.mjs'),
          {default: GraphService}          = await import('../../services/memory-core/GraphService.mjs'),
          {default: MailboxService}        = await import('../../services/memory-core/MailboxService.mjs'),
          {default: RequestContextService} = await import('../../mcp/server/shared/services/RequestContextService.mjs');

    await LifecycleService.ready();
    await GraphService.ready();

    return RequestContextService.run({agentIdentityNodeId: process.env.NEO_AGENT_IDENTITY || '@system'}, async () => {
        const {messages} = await MailboxService.listMessages({to: 'AGENT:*', status: 'all', limit});

        return messages;
    });
}

const input    = inputFile ? JSON.parse(await readFile(inputFile, 'utf8')) : null,
      messages = inputFile ? (Array.isArray(input) ? input : input?.messages)
          : useLocal ? await readLocalMessages() : await readPlaneMessages();

if (!Array.isArray(messages)) throw new Error('defectObservations: input must contain an array of message rows');

if (useCensus) {
    console.log(JSON.stringify(censusDefectNoteCaptures(messages), null, 2));
    process.exit(0);
}

const observations = foldDefectObservations(messages.filter(message => isDefectNoteSubject(message.subject)), {quietAfterMs});

if (args.includes('--json')) {
    console.log(JSON.stringify(observations, null, 2));
    process.exit(0);
}

if (observations.length === 0) {
    console.log(`No defect observations in the last ${limit} broadcast message(s) (${useLocal ? 'local store' : 'plane'}).`);
    process.exit(0);
}

for (const record of observations) {
    console.log(
        `[${record.state}] ${record.surface} — ${record.symptom || '(unparsed note)'}\n` +
        `    ${record.count} note(s) · ${record.reporters.join(', ') || 'unknown'} · ` +
        `last seen ${record.lastSeenAt} · ${record.fingerprint}`
    );
}

process.exit(0);
