/**
 * @module ai/daemons/wake/codexSessionWake
 * @summary Queue on an idle Codex Desktop root or verify a synchronous urgent pull on a busy one.
 * Rollout identity is evidence of a root, never of current ownership. The caller owns the
 * selection and its generation fence. A successful queue command is not a delivery receipt.
 */
import Database                                                             from 'better-sqlite3';
import {nativeQuotaPathMatches, readNativeQuotaTail, codexQuotaFromRecords} from './nativeQuotaObservation.mjs';
import fs                                                                   from 'node:fs/promises';
import {constants as fsConstants}                                           from 'node:fs';
import path                                                                 from 'node:path';
import {execFile, execFileSync, spawn}                                      from 'node:child_process';
import {createHash}                                                         from 'node:crypto';
import {isDeepStrictEqual, promisify}                                       from 'node:util';
import {codexThreadStartMs}                                                 from './primaryWakeSelection.mjs';
import {CODEX_HOOK_ADMISSION_REASONS}                                       from './primaryWakeSpool.mjs';
import {
    buildCodexWakeHookCommand,
    buildCodexWakePullCommand,
    isMigratableLegacyCodexWakeCommand,
    shellQuote,
    updateCodexHooksFile,
    verifyCodexHookLauncherCustody
} from '../../services/fleet/codexHookLauncher.mjs';

export {CODEX_HOOK_ADMISSION_REASONS};

const run        = promisify(execFile), UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      MAX_HEADER = 1024 * 1024, MAX_TAIL = 4 * 1024 * 1024;
const HOOK_STATUS = 'Neo Codex wake admission';
// Compaction can put over 22 MiB in one row. Scan past a match to retain ambiguity detection.
const MAX_RECEIPT_LINE_BYTES = 32 * 1024 * 1024;

const readPidStart = pid => execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', timeout: 1000, env: {LC_ALL: 'C', TZ: 'UTC'}
}).trim();

function wakeHookCommand({launcherPath, nodePath, modulePath, manifestPath, stateDir, agentId}) {
    if (launcherPath) {
        return buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId})
    }
    return `/usr/bin/env ELECTRON_RUN_AS_NODE=1 ${shellQuote(nodePath)} ${shellQuote(modulePath)} --manifest ${shellQuote(manifestPath)} --state-dir ${shellQuote(stateDir)} --agent-id ${shellQuote(agentId)}`
}

/**
 * @summary Merges the canary submit hook into a seat's private hook configuration without granting trust.
 * When `launcherPath` is supplied, verifies owner-only non-symlink custody before emitting the version-free
 * host launcher command and cleanly migrates legacy `wake-artifacts-v1` or generation-bound seat hooks.
 * @param {Object} options
 * @param {String} options.home Absolute Codex seat home.
 * @param {String} options.workspaceRoot Absolute trusted Fleet workspace.
 * @param {String} [options.nodePath] Absolute trusted Node binary (required when `launcherPath` is absent).
 * @param {String} [options.modulePath] Absolute trusted admission module (required when `launcherPath` is absent).
 * @param {String|null} [options.launcherPath] Canonical absolute path to `codex-hook-launcher`.
 * @param {Object} [options.previous] Prior command inputs, supplied only after the caller authenticates the
 *   previous native route for this same seat, home, workspace, family and state.
 * @returns {Promise<Object>} Installed command and source path; not a trust or runtime receipt.
 */
export async function materializeCodexWakeAdmission({home, workspaceRoot, nodePath = null, modulePath = null, launcherPath = null, manifestPath, stateDir, agentId, previous}) {
    const abs = value => typeof value === 'string' && path.isAbsolute(value);
    if (![home, workspaceRoot, manifestPath, stateDir].every(abs) || typeof agentId !== 'string' || !agentId ||
        (launcherPath ? ((nodePath !== null && !abs(nodePath)) || (modulePath !== null && !abs(modulePath)))
            : (!abs(nodePath) || !abs(modulePath)))) {
        throw new Error('Codex hook materialization requires absolute trusted paths')
    }
    if (launcherPath) {
        await verifyCodexHookLauncherCustody(launcherPath)
    }
    if (previous && (previous.home !== home || previous.workspaceRoot !== workspaceRoot || previous.family !== 'codex-desktop' ||
        previous.agentId !== agentId || previous.manifestPath !== manifestPath || previous.stateDir !== stateDir ||
        (previous.launcherPath != null && !abs(previous.launcherPath)) ||
        (!previous.launcherPath && (!abs(previous.nodePath) || !abs(previous.modulePath))))) {
        throw new Error('Prior Codex wake hook does not match this seat')
    }
    if (previous?.launcherPath && !launcherPath) {
        throw new Error('Refusing to downgrade Codex wake hook from version-free launcher')
    }
    const sourcePath = path.join(home, 'hooks.json'),
          command    = wakeHookCommand({launcherPath, nodePath, modulePath, manifestPath, stateDir, agentId});
    await updateCodexHooksFile(home, hooks => {
        const groups = hooks.UserPromptSubmit ?? [];
        if (!Array.isArray(groups)) throw new Error('Invalid Codex submit hooks');
        const oldCommand = previous && wakeHookCommand(previous);
        let   owned      = null;
        for (const group of groups) {
            if (!Array.isArray(group?.hooks)) throw new Error('Invalid Codex hook group');
            for (const hook of group.hooks) {
                const isLegacyOwned = Boolean(launcherPath) && isMigratableLegacyCodexWakeCommand(hook?.command, {manifestPath, stateDir, agentId});
                if (hook?.statusMessage !== HOOK_STATUS && hook?.command !== command && (!oldCommand || hook?.command !== oldCommand) &&
                    !isLegacyOwned &&
                    !(typeof hook?.command === 'string' && (
                        (modulePath && hook.command.includes(modulePath)) ||
                        (launcherPath && hook.command.includes(launcherPath)) ||
                        (previous?.modulePath && hook.command.includes(previous.modulePath)) ||
                        (previous?.launcherPath && hook.command.includes(previous.launcherPath))
                    ))) continue;
                if (owned || hook?.statusMessage !== HOOK_STATUS || hook?.type !== 'command' ||
                    (![command, oldCommand].includes(hook?.command) && !isLegacyOwned) ||
                    hook?.timeout !== 10 || Object.keys(hook).length !== 4 ||
                    Object.keys(group).length !== 1 || group.hooks.length !== 1) {
                    throw new Error('Conflicting or ambiguous Codex wake hook')
                }
                owned = {group, hook}
            }
        }
        // A pull is synchronous. An async hook could inject private context into a later turn.
        let addedPull = false;
        if (launcherPath) {
            const post = hooks.PostToolUse === undefined ? [] : hooks.PostToolUse;
            if (!Array.isArray(post) || post.some(group => !Array.isArray(group?.hooks))) throw new Error('Invalid Codex tool hooks');
            const pull          = buildCodexWakePullCommand({launcherPath, manifestPath, stateDir, agentId});
            const statusMessage = 'Check for urgent Neo mail';
            const declaration   = {hooks: [{type: 'command', command: pull, statusMessage, timeout: 10}]};
            const matches       = post.filter(group => group.hooks.some(hook =>
                hook?.statusMessage === statusMessage || hook?.command?.includes(launcherPath)));
            if (matches.length) {
                if (!isDeepStrictEqual(matches, [declaration])) throw new Error('Conflicting or ambiguous Codex pull hook')
            } else {
                hooks.PostToolUse = [...post, declaration];
                addedPull = true
            }
        }
        // Do not rewrite a trusted definition: even harmless formatting changes can invalidate trust.
        if (owned?.hook.command === command) return addedPull;
        const nextHook = {type: 'command', command, statusMessage: HOOK_STATUS, timeout: 10};
        if (owned) owned.group.hooks[0] = nextHook;
        else groups.push({hooks: [nextHook]});
        hooks.UserPromptSubmit = groups;
        return true
    });
    return {sourcePath, command}
}

function validate(home, threadId) {
    if (!path.isAbsolute(home || '') || !UUID.test(threadId || '')) {
        throw new Error('Codex wake requires an absolute home and exact thread UUID')
    }
}
async function queryHookInventory({binary, home, workspaceRoot}) {
    return new Promise((resolve, reject) => {
        const child  = spawn(binary, ['app-server'], {cwd: workspaceRoot, env: {HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin'}, stdio: ['pipe', 'pipe', 'ignore']});
        let   buffer = '', done = false;
        const timer  = setTimeout(() => finish(new Error('Codex hook inventory timeout')), 10000);
        function finish(error, value) {
            if (done) return;
            done = true; clearTimeout(timer); child.kill();
            error ? reject(error) : resolve(value)
        }
        child.on('error', error => finish(error));
        child.on('exit', () => finish(new Error('Codex hook inventory exited')));
        child.stdout.on('data', chunk => {
            buffer += chunk;
            if (buffer.length > 1024 * 1024) return finish(new Error('Codex hook inventory exceeds bound'));
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
                let message;
                try { message = JSON.parse(line) } catch { return finish(new Error('Invalid Codex hook inventory')) }
                if (message.id === 1 && message.result) {
                    child.stdin.write(JSON.stringify({method: 'initialized'}) + '\n');
                    child.stdin.write(JSON.stringify({id: 2, method: 'hooks/list', params: {cwds: [workspaceRoot]}}) + '\n')
                } else if (message.id === 1 && message.error) return finish(new Error('Codex initialization refused'));
                else if (message.id === 2) return message.result ? finish(null, message.result) : finish(new Error('Codex hooks/list refused'))
            }
        });
        child.stdin.write(JSON.stringify({id: 1, method: 'initialize', params: {clientInfo: {name: 'neo-wake-hook-check', version: '1'}, capabilities: {}}}) + '\n')
    })
}

/**
 * @summary Verifies current hook configuration, host launcher custody (when bound), and an ordinary-hook
 * invocation from the same Desktop process epoch against the Start-pinned `codexWakeHook.mjs` `moduleHash`.
 * Same-user host ownership is assumed; this does not defend against a malicious local user.
 * Evaluates launcher custody and hook inventory (`missing`, `disabled`, `modified`, `untrusted`) before
 * inspecting the per-thread presence receipt so hooks that have never executed report their trust/enablement
 * cause rather than an `ENOENT` presence failure.
 * @param {Object} options Trusted seat paths, current thread, hook command/launcher and Fleet runtime PID.
 * @param {Boolean} [options.activeTurn=false] Require the synchronous tool hook and return the hashes for redemption.
 * @returns {Promise<{verified: true, hookHash: String, configHash?: String, moduleHash?: String}|{verified: false, reason: String}>}
 *   Verified only on exact trusted inventory, verified launcher custody (when bound), matching Start-pinned
 *   `moduleHash`, and live process epoch; otherwise returns a closed reason from {@link CODEX_HOOK_ADMISSION_REASONS}.
 */
export async function verifyCodexWakeAdmission(options) {
    const {
        home, workspaceRoot, binary, threadId, stateDir, agentId, nodePath, modulePath, launcherPath = null,
        manifestPath, runtimePid, activeTurn = false,
        readInventory    = queryHookInventory,
        readProcessStart = readPidStart
    } = options ?? {};

    try { validate(home, threadId) } catch { return {verified: false, reason: 'codex-hook-inventory-unavailable'} }

    if (![workspaceRoot, binary, stateDir, modulePath, manifestPath].every(p => path.isAbsolute(p || '')) ||
        (!launcherPath && !path.isAbsolute(nodePath || '')) ||
        (launcherPath && !path.isAbsolute(launcherPath || '')) ||
        !agentId || !Number.isSafeInteger(runtimePid) || runtimePid <= 1) {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    const sourcePath = path.join(home, 'hooks.json');
    let   command;

    try {
        if (launcherPath) {
            await verifyCodexHookLauncherCustody(launcherPath)
        }
        command = activeTurn ? buildCodexWakePullCommand(options) : wakeHookCommand(options)
    } catch {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    let inventory;

    try {
        inventory = await readInventory({binary, home, workspaceRoot})
    } catch {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    if (!Array.isArray(inventory?.data)) return {verified: false, reason: 'codex-hook-inventory-unavailable'};

    const cwdEntries = inventory.data.filter(entry => entry?.cwd === workspaceRoot);

    if (cwdEntries.length === 0 || cwdEntries.some(entry => Array.isArray(entry.errors) && entry.errors.length > 0)) {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    const
        hooks   = cwdEntries.flatMap(entry => Array.isArray(entry.hooks) ? entry.hooks : []),
        matched = hooks.filter(h => h?.sourcePath === sourcePath && h.eventName === (activeTurn ? 'postToolUse' : 'userPromptSubmit') && h.command === command);

    if (matched.length === 0) return {verified: false, reason: 'codex-hook-missing'};
    if (matched.length > 1)   return {verified: false, reason: 'codex-hook-inventory-unavailable'};

    const [hook] = matched;
    if (activeTurn && (hook.async !== false || hook.matcher != null)) return {verified: false, reason: 'codex-hook-inventory-unavailable'};

    if (hook.enabled !== true)                              return {verified: false, reason: 'codex-hook-disabled'};
    if (hook.trustStatus === 'modified')                    return {verified: false, reason: 'codex-hook-modified'};
    if (!['trusted', 'managed'].includes(hook.trustStatus)) return {verified: false, reason: 'codex-hook-untrusted'};
    if (typeof hook.currentHash !== 'string' || !hook.currentHash) {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    let config, moduleBytes;

    try {
        [config, moduleBytes] = await Promise.all([fs.readFile(sourcePath), fs.readFile(modulePath)])
    } catch {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    let marker;

    try {
        marker = JSON.parse(await fs.readFile(path.join(stateDir, 'codex-hook-presence', `${threadId}.json`), 'utf8'))
    } catch {
        return {verified: false, reason: 'codex-hook-awaiting-presence'}
    }

    const hash = value => createHash('sha256').update(value).digest('hex');

    if (!marker || typeof marker !== 'object' || Array.isArray(marker) ||
        marker.sessionId !== threadId || marker.agentId !== agentId ||
        marker.configHash !== hash(config) || marker.moduleHash !== hash(moduleBytes) ||
        !marker.turnId || !Number.isFinite(marker.observedAt) ||
        !Array.isArray(marker.ancestors)) {
        return {verified: false, reason: 'codex-hook-awaiting-presence'}
    }

    const ancestor = marker.ancestors.find(item => item && typeof item === 'object' && item.pid === runtimePid);

    if (!ancestor || typeof ancestor.startedAt !== 'string' || !ancestor.startedAt) {
        return {verified: false, reason: 'codex-hook-awaiting-presence'}
    }

    let currentStart;

    try {
        currentStart = readProcessStart(runtimePid)
    } catch {
        return {verified: false, reason: 'codex-hook-inventory-unavailable'}
    }

    return currentStart === ancestor.startedAt
        ? {verified: true, hookHash: hook.currentHash, ...(activeTurn ? {configHash: marker.configHash, moduleHash: marker.moduleHash} : {})}
        : {verified: false, reason: 'codex-hook-awaiting-presence'}
}

// Ranking and explicit reads must admit the same standalone Desktop roots.
const DESKTOP_ROOT = `source = 'vscode' AND originator = 'Codex Desktop' AND attached_thread_parent_id IS NULL
    AND thread_source IN ('user', 'agent_created_thread')`;

function readIndex(home, query, value, timeout = 5000) {
    const db = new Database(path.join(home, 'state_5.sqlite'), {readonly: true, fileMustExist: true, timeout});
    try {
        db.function('thread_start_ms', {deterministic: true}, codexThreadStartMs);
        return db.prepare(query).all(value)
    } finally { db.close() }
}

async function openRollout(home, file, threadId) {
    const root = path.join(await fs.realpath(home), 'sessions');
    if (!(await fs.lstat(root)).isDirectory() || !path.isAbsolute(file) ||
        !file.startsWith(root + path.sep) || !file.endsWith(`-${threadId}.jsonl`) || await fs.realpath(file) !== file) {
        throw new Error('Codex rollout is outside the owned session tree')
    }
    const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('Codex rollout is not a regular file');
        return {handle, size: stat.size, device: stat.dev, inode: stat.ino}
    } catch (error) {
        await handle.close(); throw error
    }
}

/** @summary Finds the newest proven root in one native ordering; the 101st row bounds unseen ties and forks. */
async function newestCodexRoot(rows, order, read) {
    let winner, start;
    for (const row of rows) {
        if (winner && row[order] < start) break;
        const root = await read(row);
        if (!root) continue;
        if (winner) throw new Error('Codex latest root start is ambiguous');
        winner = root;
        start  = row[order]
    }
    if (rows.length > 100 && (!winner || rows[100][order] >= start)) {
        throw new Error('Codex newest root cannot be determined within the candidate bound')
    }
    return winner
}

/**
 * @summary Selects the latest standalone Desktop chat across both start paths. An archived winner blocks fallback.
 * @param {Object} options
 * @param {String} options.home Absolute seat home.
 * @param {String} options.workspaceRoot Absolute exact workspace path.
 * @param {Number} [options.indexTimeoutMs] Set to zero when contention must defer a grant.
 * @returns {Promise<Object[]>} At most one root. Its optional threadStartMs requires both native orders and the rollout workspace to agree.
 */
export async function listCodexWakeTargets({home, workspaceRoot, indexTimeoutMs}) {
    if (!path.isAbsolute(home || '') || !path.isAbsolute(workspaceRoot || '')) throw new Error('Absolute paths required');
    // Both rankings and the unrankable-ID check see the same index snapshot. Only competitive roots need rollout I/O.
    const rows = readIndex(home, `
        WITH candidates AS MATERIALIZED (
            SELECT id, created_at_ms, thread_start_ms(id) AS threadStartMs FROM threads
            WHERE cwd = ? AND ${DESKTOP_ROOT}
        ), indexed AS (
            SELECT * FROM candidates ORDER BY created_at_ms DESC LIMIT 101
        ), allocated AS (
            SELECT * FROM candidates WHERE threadStartMs IS NOT NULL ORDER BY threadStartMs DESC LIMIT 101
        ), ranked AS (
            SELECT *, 'created_at_ms' AS ordering FROM indexed
            UNION ALL SELECT *, 'threadStartMs' AS ordering FROM allocated
        )
        SELECT ranked.*, threads.rollout_path, threads.cwd, threads.archived, threads.thread_source,
            NOT EXISTS (SELECT 1 FROM candidates WHERE threadStartMs IS NULL) AS allRanked
        FROM ranked JOIN threads USING (id)
        ORDER BY ordering, CASE ordering WHEN 'created_at_ms' THEN ranked.created_at_ms ELSE threadStartMs END DESC`, workspaceRoot, indexTimeoutMs);
    const roots = new Map();
    const read  = async row => {
        if (!roots.has(row.id)) {
            try { roots.set(row.id, await readCodexRolloutRoot(home, row.id, row)) }
            catch (error) {
                if (error.code !== 'CODEX_NON_ROOT') throw error;
                roots.set(row.id, null)
            }
        }
        return roots.get(row.id)
    };
    const newest  = key => newestCodexRoot(rows.filter(row => row.ordering === key), key, read);
    const indexed = await newest('created_at_ms');
    if (!indexed) return [];
    const threadStartMs = codexThreadStartMs(indexed.target.threadId);
    if (!threadStartMs) return [indexed.target];
    const allocated = await newest('threadStartMs');
    if (allocated?.target.threadId !== indexed.target.threadId) {
        throw new Error('Codex index and thread allocation orders disagree')
    }
    return [rows[0].allRanked && indexed.workspaceVerified ? {...indexed.target, threadStartMs} : indexed.target]
}

/**
 * @summary Proves the supplied UUID names a standalone Desktop chat inside this seat home.
 * @param {Object} options
 * @param {String} options.home Absolute Codex home.
 * @param {String} options.threadId Explicit caller-selected thread UUID.
 * @returns {Promise<Object>} Root identity evidence, not ownership or liveness.
 */
export async function readCodexWakeTarget({home, threadId}) {
    validate(home, threadId);
    const rows = readIndex(home, `SELECT rollout_path, cwd, created_at_ms, archived, thread_source
        FROM threads WHERE id = ? AND ${DESKTOP_ROOT}`, threadId);
    if (rows.length !== 1) throw new Error('Codex session is not a proven Desktop root');
    return (await readCodexRolloutRoot(home, threadId, rows[0])).target
}

/** @summary Matches the index to the owned rollout. Only legacy user headers may omit the workspace. */
async function readCodexRolloutRoot(home, threadId, row) {
    validate(home, threadId);
    const file = row.rollout_path, {handle, size, device, inode} = await openRollout(home, file, threadId);
    let first, boundaryHash;
    try {
        const buffer      = Buffer.alloc(Math.min(size, MAX_HEADER));
        const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
        const header      = buffer.subarray(0, bytesRead).toString('utf8');
        const end         = header.indexOf('\n');
        if (end < 0) throw new Error('header exceeds bound');
        first = JSON.parse(header.slice(0, end));
        const boundary = Buffer.alloc(Math.min(size, 256));
        if ((await handle.read(boundary, 0, boundary.length, size - boundary.length)).bytesRead !== boundary.length) throw new Error('short boundary');
        boundaryHash = createHash('sha256').update(boundary).digest('hex');
        if ((await handle.stat()).size !== size) throw new Error('rollout changed')
    } catch { throw new Error('Invalid Codex session metadata') } finally { await handle.close() }
    const meta = first?.payload;
    if (first?.type !== 'session_meta' || meta?.id !== threadId || meta?.session_id !== threadId ||
        meta?.source !== 'vscode' || meta?.thread_source !== row.thread_source || meta?.originator !== 'Codex Desktop') {
        throw new Error('Codex session is not a proven Desktop root')
    }
    if (meta.forked_from_id != null || meta.parent_thread_id != null || meta.attached_thread === true) {
        const error = new Error('Codex session is a fork or attached child'); error.code = 'CODEX_NON_ROOT'; throw error
    }
    if (!path.isAbsolute(row.cwd || '') || (meta.cwd !== undefined || row.thread_source !== 'user') && meta.cwd !== row.cwd) {
        throw new Error('Codex root workspace disagrees with the index')
    }
    if (!Number.isSafeInteger(row.created_at_ms) || row.created_at_ms <= 0) throw new Error('Codex root start is unavailable');
    if (row.archived !== 0) throw new Error('Codex session is not a proven eligible Desktop root');
    return {
        target           : {home, threadId, root: true, workspaceRoot: row.cwd, startedAt: row.created_at_ms, rolloutPath: file, receiptOffset: {offset: size, device, inode, boundaryHash}},
        workspaceVerified: meta.cwd === row.cwd
    }
}

/**
 * @summary Reads the latest observed root turn lifecycle; incomplete or oversized evidence is unknown.
 * @param {Object} options Codex home and thread UUID.
 * @param {Object} [options.receiptOffset] A pull must prove the lifecycle at this exact JSONL boundary.
 * @returns {Promise<Object>} Idle, busy, or unknown; not a lock against a new turn.
 */
export async function readCodexWakeActivity({home, threadId, receiptOffset}) {
    const target = await readCodexWakeTarget({home, threadId});
    if (receiptOffset && !isDeepStrictEqual(target.receiptOffset, receiptOffset)) return {state: 'unknown'};
    const {handle, size, device, inode} = await openRollout(home, target.rolloutPath, threadId);
    try {
        if (!size || receiptOffset && (receiptOffset.offset !== size || receiptOffset.device !== device ||
            receiptOffset.inode !== inode)) return {state: 'unknown'};
        const initial = await handle.stat();
        const stable  = async (state, turnId) => {
            const after = await handle.stat();
            return initial.size === size && after.size === size && after.mtimeMs === initial.mtimeMs
                ? {state, ...(turnId ? {turnId} : {})} : {state: 'unknown'}
        };
        const last = Buffer.alloc(1);
        if ((await handle.read(last, 0, 1, size - 1)).bytesRead !== 1 || last[0] !== 10) return {state: 'unknown'};
        const lower    = Math.max(0, size - 32 * 1024 * 1024), chunkSize = 64 * 1024;
        let   position = size - 1, pieces = [], lineBytes = 0;
        while (position > lower) {
            const length = Math.min(chunkSize, position - lower), start = position - length, chunk = Buffer.alloc(length);
            if ((await handle.read(chunk, 0, length, start)).bytesRead !== length) return {state: 'unknown'};
            let end = length;
            for (let i = length - 1; i >= 0; i--) {
                if (chunk[i] !== 10) continue;
                const part = chunk.subarray(i + 1, end);
                if (part.length) { pieces.unshift(part); lineBytes += part.length }
                if (lineBytes > 8 * 1024 * 1024) return {state: 'unknown'};
                if (lineBytes) {
                    let record;
                    try { record = JSON.parse(Buffer.concat(pieces, lineBytes).toString('utf8')) } catch { return {state: 'unknown'} }
                    const p = record.payload;
                    if (record.type === 'event_msg' && p?.turn_id && p.turn_id === p.root_turn_id) {
                        if (p.type === 'task_started' && p.turn_attribution?.parent_turn_id === null) return await stable('busy', p.turn_id);
                        if (['task_complete', 'turn_aborted'].includes(p.type)) return await stable('idle')
                    }
                }
                pieces = []; lineBytes = 0; end = i
            }
            if (end) { pieces.unshift(chunk.subarray(0, end)); lineBytes += end }
            if (lineBytes > 8 * 1024 * 1024) return {state: 'unknown'};
            position = start
        }
        return {state: 'unknown'}
    } finally { await handle.close() }
}

/**
 * @summary Reads an already selected Codex root's bounded provider error / successful turn evidence.
 * Caller proves the current managed root, seat and generation before publishing.
 */
export async function readCodexQuotaObservation({home,threadId,timeZone=null,now=Date.now(),previousStamp=null}){
    const target = await readCodexWakeTarget({home,threadId}),{handle}=await openRollout(home,target.rolloutPath,threadId);
    try{
        const tail = await readNativeQuotaTail(handle,previousStamp);
        if(!tail||!await nativeQuotaPathMatches(target.rolloutPath,tail.stamp))return null;
        return tail.unchanged?tail:{stamp:tail.stamp,observation:codexQuotaFromRecords(tail.records,{now,timeZone})}
    }
    finally{await handle.close()}
}

/**
 * @summary Enqueues a caller-fenced wake without creating or resuming a thread.
 * @param {Object} options
 * @param {String} options.binary Absolute admitted Codex CLI binary.
 * @param {String} options.home Absolute seat Codex home.
 * @param {String} options.threadId Caller-selected root UUID.
 * @param {String} options.text Unique opaque wake text, not mailbox content.
 * @param {Function} [options.execute] Injected execFile-compatible test seam.
 * @param {Function} options.verifyAdmission Proves the runtime hook for the selected root.
 * @returns {Promise<Object>} Enqueue evidence only; receipt is separately observed.
 */
export async function sendCodexSessionWake({binary, home, threadId, text, execute = run, verifyAdmission}) {
    if (!path.isAbsolute(binary || '') || typeof text !== 'string' || !/^\[NEO_WAKE_V1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\] \[WAKE\]$/i.test(text)) {
        throw new Error('Codex wake requires absolute binary and bounded opaque text')
    }
    const target     = await readCodexWakeTarget({home, threadId});
    const candidates = await listCodexWakeTargets({home, workspaceRoot: target.workspaceRoot});
    if (candidates[0]?.threadId !== threadId) throw new Error('Codex selected root is no longer latest');
    const activity = await readCodexWakeActivity({home, threadId});
    if (activity.state !== 'idle') throw new Error(`Codex root activity is ${activity.state}`);
    if (typeof verifyAdmission !== 'function' || (await verifyAdmission({home, threadId, workspaceRoot: target.workspaceRoot})).verified !== true)
        throw new Error('Codex wake admission is not runtime verified');
    const result = await execute(binary, ['queue', '--thread', threadId, '--message', text], {
        cwd: home, env: {HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin'}, timeout: 10000, maxBuffer: 65536
    });
    const match = /^Queued message ([0-9a-f-]{36}) for thread ([0-9a-f-]{36})\.\s*$/i.exec(result.stdout || '');
    if (!match || !UUID.test(match[1]) || match[2] !== threadId) throw new Error('Codex queue result is ambiguous');
    return {state: 'enqueued', threadId, queueId: match[1], receiptOffset: target.receiptOffset}
}

/**
 * @summary Track the hook's history position until Codex records a model output sampled through it.
 * The tool result itself can be appended after the hook while still carrying the previous sample.
 */
function activeTurnReceipt(threadId, turnId, acknowledgement) {
    let sequence, observedAt, ended = false;
    return {
        observe({type, payload: p, metadata, timestamp}) {
            if (ended) return;
            if (type === 'event_msg' && (p?.type === 'task_started' && p.turn_id === p.root_turn_id ||
                ['task_complete', 'turn_aborted'].includes(p?.type) && p.turn_id === turnId)) {
                ended = true;
                return
            }
            const meta = p?.internal_chat_message_metadata_passthrough;
            if (type !== 'response_item' || meta?.turn_id !== turnId || metadata?.client_authored !== false ||
                !Number.isSafeInteger(metadata.history_sequence) || metadata.history_sequence < 1) return;
            if (p.type === 'message' && p.role === 'developer' && p.content?.some((item, index) => {
                const source = meta.content_item_metadata?.[index]?.provenance;
                return meta.content_item_kinds?.[index] === 'hooks.additional_context' && source?.type === 'harness' && source.hook === true &&
                    item?.type === 'input_text' && typeof item.text === 'string' && item.text.split('\n').includes(acknowledgement)
            })) {
                if (sequence) throw new Error('Codex wake receipt is ambiguous');
                sequence = metadata.history_sequence
            } else if (sequence && !observedAt &&
                (p.type === 'function_call' || p.type === 'custom_tool_call' || (p.type === 'message' && p.role === 'assistant')) &&
                Number.isSafeInteger(metadata.sampled_through_sequence) && metadata.sampled_through_sequence >= sequence &&
                metadata.sampled_through_sequence < metadata.history_sequence && typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))) {
                observedAt = timestamp
            }
        },
        result: () => observedAt ? {state: 'turn-sampled', threadId, turnId, observedAt} : {state: 'unknown'}
    }
}

/**
 * @summary Finds an exact queued turn or an in-turn hook sampled in the selected root rollout.
 * A wake turn that completed or aborted without any hook acknowledgement is final: the interrupt
 * landed, the digest did not, and that prompt is never submitted again.
 * @param {Object} options
 * @param {String} options.home Absolute Codex home.
 * @param {String} options.threadId Root thread UUID.
 * @param {String} options.text Exact unique opaque text submitted to the queue.
 * @param {Object} options.receiptOffset Rollout cursor captured before enqueue or pull.
 * @param {String} [options.activeTurnId] Already running root turn that must sample a pull.
 * @param {String} [options.receiptToken] The redeeming hook's token; without one only `turn-unacknowledged` can be observed.
 * @returns {Promise<Object>} `turn-started`, `turn-sampled`, `turn-unacknowledged`, or unknown while unobserved.
 */
export async function readCodexWakeReceipt({home, threadId, text, receiptOffset, receiptToken, activeTurnId}) {
    const token = /^\[NEO_WAKE_V1:([0-9a-f-]{36})\] \[WAKE\]$/i.exec(text || '');
    if (!token || !UUID.test(token[1]) || (receiptToken != null && (!UUID.test(receiptToken) || receiptToken === token[1]))) {
        throw new Error('Invalid Codex receipt token')
    }
    const acknowledgement = receiptToken == null ? null : `[NEO_WAKE_RECEIVED:${receiptToken}]`;
    if (activeTurnId !== undefined && (!UUID.test(activeTurnId) || !acknowledgement)) return {state: 'unknown'};
    const active = activeTurnId && activeTurnReceipt(threadId, activeTurnId, acknowledgement);
    const target = await readCodexWakeTarget({home, threadId}), {handle, size} = await openRollout(home, target.rolloutPath, threadId);
    const cursor = receiptOffset;
    try {
        const initial = await handle.stat();
        if (!cursor || !Number.isSafeInteger(cursor.offset) || cursor.offset < 1 || cursor.offset > size ||
            cursor.device !== initial.dev || cursor.inode !== initial.ino) return {state: 'unknown'};
        const boundary = Buffer.alloc(1);
        if ((await handle.read(boundary, 0, 1, cursor.offset - 1)).bytesRead !== 1 || boundary[0] !== 10) return {state: 'unknown'};
        const prefix = Buffer.alloc(Math.min(cursor.offset, 256));
        if ((await handle.read(prefix, 0, prefix.length, cursor.offset - prefix.length)).bytesRead !== prefix.length ||
            createHash('sha256').update(prefix).digest('hex') !== cursor.boundaryHash) return {state: 'unknown'};
        let position = cursor.offset, pieces = [], lineBytes = 0, currentTurn = null, seenUser = false, matched = null,
            wakeTurn = null, wakeAcknowledged = false, wakeEnded = false;
        while (position < size) {
            const length = Math.min(64 * 1024, size - position), chunk = Buffer.alloc(length);
            if ((await handle.read(chunk, 0, length, position)).bytesRead !== length) return {state: 'unknown'};
            position += length;
            let start = 0;
            for (let i = 0; i < length; i++) {
                if (chunk[i] !== 10) continue;
                const part = chunk.subarray(start, i);
                if (part.length) { pieces.push(part); lineBytes += part.length }
                if (lineBytes > MAX_RECEIPT_LINE_BYTES) return {state: 'unknown'};
                if (lineBytes) {
                    let record;
                    try { record = JSON.parse(Buffer.concat(pieces, lineBytes).toString('utf8')) } catch { return {state: 'unknown'} }
                    const p = record.payload, meta = p?.internal_chat_message_metadata_passthrough;
                    if (active) {
                        active.observe(record)
                    } else if (record.type === 'event_msg' && p?.type === 'task_started' && p.turn_attribution?.turn_trigger === 'queue' &&
                        p.turn_attribution?.parent_turn_id === null && p.turn_id && p.turn_id === p.root_turn_id) {
                        currentTurn = p.turn_id; seenUser = false
                    } else if (record.type === 'response_item' && p?.type === 'message' && p.role === 'user' &&
                        p.content?.length === 1 && p.content[0]?.type === 'input_text' && p.content[0].text === text && meta?.turn_id === currentTurn) {
                        if (wakeTurn && wakeTurn !== currentTurn) throw new Error('Codex wake receipt is ambiguous');
                        wakeTurn = currentTurn; seenUser = true
                    } else if (record.type === 'response_item' && p?.type === 'message' && p.role === 'developer' &&
                        meta?.turn_id === currentTurn && meta?.content_item_kinds?.includes('hooks.additional_context') &&
                        meta?.content_item_metadata?.some(item => item?.provenance?.type === 'harness' && item.provenance.hook === true) &&
                        p.content?.some(item => item?.type === 'input_text' && typeof item.text === 'string' && item.text.includes('[NEO_WAKE_RECEIVED:'))) {
                        if (currentTurn === wakeTurn) wakeAcknowledged = true;
                        if (seenUser && acknowledgement && p.content.some(item => item?.type === 'input_text' && typeof item.text === 'string' &&
                            item.text.split('\n').includes(acknowledgement))) {
                            if (matched) throw new Error('Codex wake receipt is ambiguous');
                            matched = currentTurn; seenUser = false
                        }
                    } else if (record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p?.type) && wakeTurn && p.turn_id === wakeTurn) {
                        wakeEnded = true
                    }
                }
                pieces = []; lineBytes = 0; start = i + 1
            }
            if (start < length) { const part = chunk.subarray(start); pieces.push(part); lineBytes += part.length }
            if (lineBytes > MAX_RECEIPT_LINE_BYTES) return {state: 'unknown'}
        }
        const after = await handle.stat();
        let current;
        try { current = await fs.lstat(target.rolloutPath) } catch (error) { if (error.code === 'ENOENT') return {state: 'unknown'}; throw error }
        if (lineBytes || !current.isFile() || current.isSymbolicLink() || after.dev !== cursor.device || after.ino !== cursor.inode ||
            current.dev !== cursor.device || current.ino !== cursor.inode || after.size !== size || after.mtimeMs !== initial.mtimeMs) return {state: 'unknown'};
        if (active) return active.result();
        if (matched) return {state: 'turn-started', threadId, turnId: matched};
        return wakeEnded && !wakeAcknowledged ? {state: 'turn-unacknowledged', threadId, turnId: wakeTurn} : {state: 'unknown'}
    } finally { await handle.close() }
}
