/**
 * @module ai/daemons/wake/codexWakeHook
 * @summary Redeem queued markers on submit and urgent pulls at synchronous tool boundaries.
 * A trusted, installed hook is required: an absent or untrusted hook cannot enforce this guard.
 */
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync}           from 'node:child_process';
import fs                       from 'node:fs/promises';
import {codexWakePullPath}      from '../../services/fleet/codexHookLauncher.mjs';
import {readPrivateWakeJson}    from './nativeWakeEnrollment.mjs';

const PREFIX = '[NEO_WAKE_V1:', TOKEN = /^\[NEO_WAKE_V1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\] \[WAKE\]$/i;

/**
 * @summary A tool boundary never blocks the tool or supplies prompt text for redemption.
 * @param {Object} payload Native hook payload.
 * @param {Object} options Trusted launcher paths, agent identity and optional consumer seam.
 * @returns {Promise<Object>} A private grant, a denied submit marker, or no effect.
 */
export async function decidePrimaryWakeAdmission(payload, {manifestPath, stateDir, agentId, consume, home = process.env.CODEX_HOME} = {}) {
    const prompt = payload?.prompt;
    const post   = payload?.hook_event_name === 'PostToolUse';
    if (!post && (typeof prompt !== 'string' || !prompt.startsWith(PREFIX))) return {};
    const refuse                                                                  = post ? {} : {decision: 'block', reason: 'Wake deferred: this session is not the proven current seat root.'};
    const {session_id: threadId, turn_id: turnId, hook_event_name: hookEventName} = payload;
    if (!path.isAbsolute(manifestPath || '') || !path.isAbsolute(stateDir || '') || !agentId ||
        typeof threadId !== 'string' || typeof turnId !== 'string' || payload.agent_id != null) return refuse;
    try {
        let nonce, pull;
        if (post) {
            if (payload.agent_type != null || !path.isAbsolute(home || '') || !path.isAbsolute(payload.transcript_path || '')) return {};
            const request = await readPrivateWakeJson(codexWakePullPath(stateDir, agentId));
            if (request?.threadId !== threadId || request.turnId !== turnId) return {};
            nonce = request.nonce;
            // Reserve half the ten-second hook window for the durable claim and return to Codex.
            pull = {home, transcriptPath: payload.transcript_path, deadline: performance.now() + 5000, ...await hookEvidence(home)}
        } else {
            nonce = TOKEN.exec(prompt)?.[1];
            if (!nonce || hookEventName !== 'UserPromptSubmit') return refuse
        }
        const consumer = consume || (await import('./fleetPrimarySessionWake.mjs')).consumeNativeWakePrompt;
        const result   = await consumer({manifestPath, stateDir, agentId, family: 'codex-desktop', threadId, turnId, nonce, ...(post ? {pull} : {})});
        return result?.admitted === true && typeof result.digest === 'string' && result.digest
            ? {hookSpecificOutput: {hookEventName, additionalContext: result.digest}}
            : refuse
    } catch {
        return refuse
    }
}

/** @summary Prove this invocation's module, hook configuration and actual Desktop ancestors. */
async function hookEvidence(home) {
    const hash       = bytes => createHash('sha256').update(bytes).digest('hex');
    const configHash = hash(await fs.readFile(path.join(home, 'hooks.json'))),
          moduleHash = hash(await fs.readFile(fileURLToPath(import.meta.url))), chain = [];
    let pid = process.ppid;
    for (let i = 0; i < 12 && pid > 1; i++) {
        const output = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=', '-o', 'lstart='], {
            encoding: 'utf8', timeout: 1000, env: {LC_ALL: 'C', TZ: 'UTC'}
        }).trim();
        const match = /^(\d+)\s+(.+)$/.exec(output);
        if (!match) break;
        chain.push({pid, startedAt: match[2]}); pid = Number(match[1])
    }
    return {configHash, moduleHash, ancestors: chain}
}

/** @summary Records an ordinary submit-hook invocation without storing prompt contents. */
export async function writePrimaryWakePresence(payload, {home, stateDir, agentId}) {
    if (!path.isAbsolute(home || '') || !path.isAbsolute(stateDir || '') || !agentId ||
        !/^[0-9a-f-]{36}$/i.test(payload?.session_id || '') || !payload?.turn_id || payload.agent_id != null) return;
    const evidence = await hookEvidence(home);
    const dir      = path.join(stateDir, 'codex-hook-presence');
    await fs.mkdir(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, `${payload.session_id}.json`), tmp = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(tmp, JSON.stringify({sessionId: payload.session_id, turnId: payload.turn_id,
            agentId, ...evidence, observedAt: Date.now()}), {mode: 0o600, flag: 'wx'});
        await fs.rename(tmp, file)
    } finally { await fs.rm(tmp, {force: true}) }
}

/** @summary Reads one bounded hook payload and writes the admission decision. */
async function main() {
    let input = '';
    for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 1048576) { process.stdout.write('{}'); return }
    }
    let payload;
    try { payload = JSON.parse(input) } catch { process.stdout.write('{}'); return }
    const arg = name => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1] };
    if (typeof payload?.prompt === 'string' && !payload.prompt.startsWith(PREFIX) && payload.hook_event_name === 'UserPromptSubmit') {
        // Presence is best effort and never changes an ordinary prompt's outcome.
        try { await writePrimaryWakePresence(payload, {home: process.env.CODEX_HOME, stateDir: arg('--state-dir'), agentId: arg('--agent-id')}) } catch {}
    }
    const decision = await decidePrimaryWakeAdmission(payload, {
        manifestPath: arg('--manifest'), stateDir: arg('--state-dir'), agentId: arg('--agent-id')
    });
    process.stdout.write(JSON.stringify(decision))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(() => process.stdout.write('{}'))
}
