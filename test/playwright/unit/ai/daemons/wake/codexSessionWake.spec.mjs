import {test, expect} from '@playwright/test';
import crypto         from 'node:crypto';
import {execFileSync} from 'node:child_process';
import Database       from 'better-sqlite3';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    CODEX_HOOK_ADMISSION_REASONS,
    listCodexWakeTargets,
    materializeCodexWakeAdmission,
    readCodexWakeActivity,
    readCodexQuotaObservation,
    readCodexWakeReceipt,
    readCodexWakeTarget,
    sendCodexSessionWake,
    verifyCodexWakeAdmission
} from '../../../../../../ai/daemons/wake/codexSessionWake.mjs';

test.describe('Codex wake hook materialization', () => {
    let root, home, other, options;
    test.beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-wake-hooks-')));
        home = path.join(root, 'first'); other = path.join(root, 'second');
        await Promise.all([fs.mkdir(home), fs.mkdir(other)]);
        options = {home, workspaceRoot: root, nodePath: '/bin/node', modulePath: '/opt/neo/codexWakeHook.mjs',
            manifestPath: '/opt/neo/routes.json', stateDir: '/opt/neo/state', agentId: 'neo-gpt-fixture'}
    });
    test.afterEach(async () => fs.rm(root, {recursive: true, force: true}));

    test('preserves foreign hooks and trust, and identical starts preserve bytes and mode in each home', async () => {
        const foreign = {hooks: {Stop: [{hooks: [{type: 'command', command: 'foreign-stop'}]}],
            UserPromptSubmit: [{hooks: [{type: 'command', command: 'foreign-submit'}, {type: 'prompt', prompt: 'foreign'}]}]}, extra: {owner: 'other'}};
        const file = path.join(home, 'hooks.json'), trust = path.join(home, 'config.toml');
        await fs.writeFile(file, JSON.stringify(foreign), {mode: 0o640});
        await fs.writeFile(trust, 'trusted_hash = "unchanged"\n');
        const initialTrust = await fs.readFile(trust, 'utf8');
        const result       = await materializeCodexWakeAdmission(options);
        const first        = await fs.readFile(file, 'utf8'), parsed = JSON.parse(first), stat = await fs.stat(file);
        expect(stat.mode & 0o777).toBe(0o640);
        expect(parsed.extra).toEqual(foreign.extra);
        expect(parsed.hooks.Stop).toEqual(foreign.hooks.Stop);
        expect(parsed.hooks.UserPromptSubmit[0]).toEqual(foreign.hooks.UserPromptSubmit[0]);
        expect(parsed.hooks.UserPromptSubmit[1].hooks[0].command).toBe(result.command);
        await Promise.all(Array.from({length: 5}, () => materializeCodexWakeAdmission(options)));
        expect(await fs.readFile(file, 'utf8')).toBe(first);
        expect((await fs.stat(file)).mode & 0o777).toBe(stat.mode & 0o777);
        expect(await fs.readFile(trust, 'utf8')).toBe(initialTrust);
        await materializeCodexWakeAdmission({...options, home: other, agentId: 'neo-gpt-other'});
        expect((await fs.readFile(path.join(other, 'hooks.json'), 'utf8'))).not.toBe(first);
        expect(await fs.readFile(file, 'utf8')).toBe(first)
    });

    test('refuses altered, disabled and duplicate owned hooks without changing foreign bytes', async () => {
        const file = path.join(home, 'hooks.json');
        await materializeCodexWakeAdmission(options);
        const original = JSON.parse(await fs.readFile(file, 'utf8'));
        for (const mutate of [
            x => { x.hooks.UserPromptSubmit[0].hooks[0].command += ' --other' },
            x => { x.hooks.UserPromptSubmit[0].hooks[0].enabled = false },
            x => { x.hooks.UserPromptSubmit.push(structuredClone(x.hooks.UserPromptSubmit[0])) },
            x => { x.hooks.UserPromptSubmit[0].matcher = 'foreign' },
            x => { x.hooks.UserPromptSubmit[0].hooks[0].statusMessage = 'foreign' }
        ]) {
            const value = structuredClone(original); mutate(value);
            const bytes = JSON.stringify(value, null, 1) + '\n';
            await fs.writeFile(file, bytes);
            await expect(materializeCodexWakeAdmission(options)).rejects.toThrow('Conflicting or ambiguous');
            expect(await fs.readFile(file, 'utf8')).toBe(bytes)
        }
    });

    test('reclaims a dead owner lock and refuses a symlink target', async () => {
        const file = path.join(home, 'hooks.json');
        await fs.writeFile(file + '.neo-wake.lock', JSON.stringify({pid: 2147483647, startedAt: 1}));
        await materializeCodexWakeAdmission(options);
        await fs.rm(file);
        const outside = path.join(other, 'outside.json');
        await fs.writeFile(outside, '{}'); await fs.symlink(outside, file);
        await expect(materializeCodexWakeAdmission(options)).rejects.toThrow('regular file');
        expect(await fs.readFile(outside, 'utf8')).toBe('{}')
    })

    test('refuses malformed foreign hook containers without replacing them', async () => {
        const file = path.join(home, 'hooks.json');
        for (const value of [null, false, 0, [], 'foreign']) {
            const bytes = JSON.stringify({hooks: value});
            await fs.writeFile(file, bytes);
            await expect(materializeCodexWakeAdmission(options)).rejects.toThrow('Invalid Codex hooks config');
            expect(await fs.readFile(file, 'utf8')).toBe(bytes)
        }
    })

    test('upgrades only an authenticated prior seat command in place without changing trust', async () => {
        const file = path.join(home, 'hooks.json'), trust = path.join(home, 'config.toml');
        const old  = {...options, nodePath: '/old/node', modulePath: '/old/codexWakeHook.mjs'};
        await fs.writeFile(file, JSON.stringify({hooks: {UserPromptSubmit: [
            {hooks: [{type: 'command', command: 'foreign-before'}]},
            {hooks: [{type: 'command', command: 'foreign-after'}]}
        ]}}));
        await fs.writeFile(trust, 'trusted_hash = "old-vendor-hash"\n');
        await materializeCodexWakeAdmission(old);
        const prior  = {...old, family: 'codex-desktop'};
        const before = await fs.readFile(file, 'utf8');
        await expect(materializeCodexWakeAdmission(options)).rejects.toThrow('Conflicting or ambiguous');
        await expect(materializeCodexWakeAdmission({...options, previous: {...prior, home: other}})).rejects.toThrow('does not match');
        expect(await fs.readFile(file, 'utf8')).toBe(before);
        const result = await materializeCodexWakeAdmission({...options, previous: prior});
        const groups = JSON.parse(await fs.readFile(file, 'utf8')).hooks.UserPromptSubmit;
        expect(groups.map(group => group.hooks[0].command)).toEqual(['foreign-before', 'foreign-after', result.command]);
        expect(await fs.readFile(trust, 'utf8')).toBe('trusted_hash = "old-vendor-hash"\n');
        const after = await fs.readFile(file, 'utf8');
        await materializeCodexWakeAdmission({...options, previous: prior});
        expect(await fs.readFile(file, 'utf8')).toBe(after)
    });

    test('version-free launcher keeps hooks.json byte-for-byte stable across runtime updates, migrates legacy commands cleanly, and fails closed on tampered launcher', async () => {
        const hooksDir     = path.join(root, 'brain', 'hooks');
        const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
        const file         = path.join(home, 'hooks.json');
        const trust        = path.join(home, 'config.toml');
        const hex          = 'a'.repeat(64);
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.writeFile(trust, 'trusted_hash = "stable-hash"\n');

        // 1. Clean migration from legacy wake-artifacts-v1 command without previous receipt or ambiguous-hook error.
        const legacyArtifact = `/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/Users/u/runtime/wake-artifacts-v1/${hex}/Contents/MacOS/Neo Harness' '/Users/u/runtime/wake-artifacts-v1/${hex}/Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs' --manifest '${options.manifestPath}' --state-dir '${options.stateDir}' --agent-id '${options.agentId}'`;
        await fs.writeFile(file, JSON.stringify({hooks: {
            Stop            : [{hooks: [{type: 'command', command: 'foreign-stop'}]}],
            UserPromptSubmit: [{hooks: [{type: 'command', command: legacyArtifact, statusMessage: 'Neo Codex wake admission', timeout: 10}]}]
        }}));

        const migrated = await materializeCodexWakeAdmission({...options, launcherPath});
        expect(migrated.command).toBe(
            `'${launcherPath}' wake --manifest '${options.manifestPath}' --state-dir '${options.stateDir}' --agent-id '${options.agentId}'`
        );
        expect(migrated.command).not.toContain('wake-artifacts-v1');
        expect(migrated.command).not.toContain(hex);
        const bytesAfterMigrate = await fs.readFile(file, 'utf8');
        const inodeAfterMigrate = (await fs.stat(file)).ino;

        // 2. Updating nodePath/modulePath (new Electron / Brain generation) leaves hooks.json untouched byte-for-byte & inode.
        const second = await materializeCodexWakeAdmission({
            ...options, launcherPath,
            nodePath  : '/opt/neo/gen-b/Neo Harness',
            modulePath: '/opt/neo/gen-b/codexWakeHook.mjs'
        });
        expect(second.command).toBe(migrated.command);
        expect(await fs.readFile(file, 'utf8')).toBe(bytesAfterMigrate);
        expect((await fs.stat(file)).ino).toBe(inodeAfterMigrate);
        expect(await fs.readFile(trust, 'utf8')).toBe('trusted_hash = "stable-hash"\n');

        // 3. Clean migration from legacy generation-bound command too.
        const legacyGen = `/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/Users/u/runtime/${hex}/host.runtime/Contents/MacOS/Neo Harness' '/Users/u/runtime/${hex}/host.runtime/Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs' --manifest '${options.manifestPath}' --state-dir '${options.stateDir}' --agent-id '${options.agentId}'`;
        await fs.writeFile(file, JSON.stringify({hooks: {
            UserPromptSubmit: [{hooks: [{type: 'command', command: legacyGen, statusMessage: 'Neo Codex wake admission', timeout: 10}]}]
        }}));
        await materializeCodexWakeAdmission({...options, launcherPath});
        expect(JSON.parse(await fs.readFile(file, 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command).toBe(migrated.command);

        // 4. Refuses downgrade from launcher back to direct command and fails closed on writable/symlinked launcher.
        await expect(materializeCodexWakeAdmission({
            ...options, previous: {...options, family: 'codex-desktop', launcherPath}
        })).rejects.toThrow('downgrade');
        await fs.chmod(launcherPath, 0o700);
        await expect(materializeCodexWakeAdmission({...options, launcherPath})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
        const external = path.join(root, 'external-launcher');
        await fs.writeFile(external, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.unlink(launcherPath);
        await fs.symlink(external, launcherPath);
        await expect(materializeCodexWakeAdmission({...options, launcherPath})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'})
    })
});

test.describe('Codex session wake', () => {
    const id      = '01a1da8b-d4ea-76c0-9d88-f413805c5389', turn = '01a1da8b-fbf9-7c61-afc0-cfd98cc35ffd',
          queueId = '01a1da8b-d525-72a0-8215-fe8590975cbf';
    let home, file;
    const line = value => JSON.stringify(value) + '\n';
    const meta = (overrides = {}) => ({type: 'session_meta', payload: {
        id, session_id: id, source: 'vscode', thread_source: 'user', originator: 'Codex Desktop', ...overrides
    }});
    const start = (overrides = {}) => ({type: 'event_msg', payload: {
        type            : 'task_started', turn_id: turn, root_turn_id: turn,
        turn_attribution: {turn_trigger: 'queue', parent_turn_id: null, ...overrides}
    }});
    const context = turnId => ({type: 'response_item', payload: {type: 'message', role: 'developer',
        content                                   : [{type: 'input_text', text: `digest\n[NEO_WAKE_RECEIVED:${id}]`}],
        internal_chat_message_metadata_passthrough: {turn_id: turnId, content_item_kinds: ['hooks.additional_context'],
            content_item_metadata: [{provenance: {type: 'harness', hook: true}}]}}});
    const message = (text, turnId = turn) => ({type: 'response_item', payload: {
        type                                      : 'message', role: 'user', content: [{type: 'input_text', text}],
        internal_chat_message_metadata_passthrough: {turn_id: turnId}
    }});

    test.beforeEach(async () => {
        home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-wake-unit-')));
        const dir = path.join(home, 'sessions', '2026', '11', '14');
        await fs.mkdir(dir, {recursive: true});
        file = path.join(dir, `rollout-2026-11-14-${id}.jsonl`);
        await fs.writeFile(file, line(meta()) + line(start()) + line({type: 'event_msg', payload: {type: 'task_complete', turn_id: turn, root_turn_id: turn}}))
        const db = new Database(path.join(home, 'state_5.sqlite'));
        db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, created_at_ms INTEGER, archived INTEGER, source TEXT, thread_source TEXT, originator TEXT, attached_thread_parent_id TEXT)');
        db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL)').run(id, file, home, 1, 'vscode', 'user', 'Codex Desktop');
        db.close()
    });
    test.afterEach(async () => fs.rm(home, {recursive: true, force: true}));

    test('admits only an explicitly selected Desktop root; helper and ambiguous roots fail closed', async () => {
        expect((await readCodexWakeTarget({home, threadId: id})).threadId).toBe(id);
        await fs.writeFile(file, line(meta({source: {subagent: {thread_spawn: {parent_thread_id: id}}}, thread_source: 'subagent'})));
        await expect(readCodexWakeTarget({home, threadId: id})).rejects.toThrow('not a proven');
        await fs.writeFile(file, line(meta()));
        await fs.writeFile(file, line(meta({forked_from_id: id})));
        await expect(readCodexWakeTarget({home, threadId: id})).rejects.toThrow('fork')
    });

    test('quota reader uses the admitted canonical root and refuses a fork or a symlink', async () => {
        const observedAt = '2026-12-24T10:00:00.000Z',now=Date.parse(observedAt)+1000,
              error      = {type:'event_msg',timestamp:observedAt,payload:{type:'error',turn_id:turn,root_turn_id:turn,
                  codex_error_info:'usage_limit_exceeded',message:"You've hit your usage limit. Try again later."}},
              read=previousStamp=>readCodexQuotaObservation({home,threadId:id,now,previousStamp});
        await fs.appendFile(file,line(error));
        const first = await read();
        expect(first.observation).toMatchObject({kind:'limit',observedAt,capacity:{windows:[{kind:'seat-quota',percentUsed:100}]}});
        expect(await read(first.stamp)).toEqual({stamp:first.stamp,unchanged:true});
        await fs.writeFile(file,line(meta({forked_from_id:id}))+line(error));
        await expect(read()).rejects.toThrow('fork');
        const other = file+'.other';
        await fs.rename(file,other);await fs.symlink(other,file);
        await expect(read()).rejects.toThrow();
    });

    test('queues with isolated environment and reports enqueue, never delivery', async () => {
        let args;
        const result = await sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`,
            verifyAdmission: async () => ({verified: true}),
            execute        : async (...input) => { args = input; return {stdout: `Queued message ${queueId} for thread ${id}.\n`} }});
        expect(result).toMatchObject({state: 'enqueued', threadId: id, queueId, receiptOffset: {offset: expect.any(Number), device: expect.any(Number), inode: expect.any(Number)}});
        expect(args[1]).toEqual(['queue', '--thread', id, '--message', `[NEO_WAKE_V1:${queueId}] [WAKE]`]);
        expect(args[2].env.CODEX_HOME).toBe(home);
        expect(Object.keys(args[2].env).sort()).toEqual(['CODEX_HOME', 'HOME', 'PATH']);
        await expect(sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`,
            verifyAdmission: async () => ({verified: true}), execute: async () => ({stdout: 'success'})})).rejects.toThrow('ambiguous');
        await expect(sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`,
            execute: async () => ({})})).rejects.toThrow('not runtime verified')
    });

    test('latest start wins; forks are excluded and an unusable latest root fails closed', async () => {
        const newer     = '01a1da8b-fbf9-7c61-afc0-cfd98cc35ffd';
        const newerFile = path.join(path.dirname(file), `rollout-2026-11-14-${newer}.jsonl`);
        const db        = new Database(path.join(home, 'state_5.sqlite'));
        db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL)').run(newer, newerFile, home, 2, 'vscode', 'user', 'Codex Desktop');
        await fs.writeFile(newerFile, line({type: 'session_meta', payload: {id: newer, session_id: newer,
            source: 'vscode', thread_source: 'user', originator: 'Codex Desktop', forked_from_id: id}}));
        expect((await listCodexWakeTargets({home, workspaceRoot: home}))[0].threadId).toBe(id);
        await fs.writeFile(newerFile, line({type: 'session_meta', payload: {id: newer, session_id: newer,
            source: 'vscode', thread_source: 'user', originator: 'Codex Desktop'}}));
        expect((await listCodexWakeTargets({home, workspaceRoot: home}))[0].threadId).toBe(newer);
        await expect(sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`, execute: async () => ({})})).rejects.toThrow('no longer latest');
        await fs.writeFile(newerFile, 'malformed\n');
        await expect(listCodexWakeTargets({home, workspaceRoot: home})).rejects.toThrow('Invalid');
        await fs.writeFile(newerFile, line({type: 'session_meta', payload: {id: newer, session_id: newer,
            source: 'vscode', thread_source: 'user', originator: 'Codex Desktop'}}));
        db.prepare('UPDATE threads SET created_at_ms = 1 WHERE id = ?').run(newer);
        await expect(listCodexWakeTargets({home, workspaceRoot: home})).rejects.toThrow('ambiguous');
        db.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(newer);
        await expect(listCodexWakeTargets({home, workspaceRoot: home})).rejects.toThrow('not a proven');
        db.close()
    });


    async function addCandidate(threadId, indexedAt, metadata = {}) {
        const rollout = path.join(path.dirname(file), `rollout-2026-11-14-${threadId}.jsonl`);
        const db      = new Database(path.join(home, 'state_5.sqlite'));
        try {
            db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL)').run(threadId, rollout, home, indexedAt, 'vscode', metadata.thread_source ?? 'user', 'Codex Desktop')
        } finally { db.close() }
        await fs.writeFile(rollout, line(meta({id:threadId, session_id:threadId, cwd:home, ...metadata})));
        return rollout
    }

    test('a standalone Desktop handoff owns selection, queue and receipt until the next user root', async () => {
        const next   = '01a1da8b-d4eb-76c0-9d88-f413805c5389',
              latest = async () => (await listCodexWakeTargets({home, workspaceRoot: home}))[0].threadId,
              text   = `[NEO_WAKE_V1:${queueId}] [WAKE]`,
              queued = [],
              send   = threadId => sendCodexSessionWake({home, threadId, binary: '/bin/codex', text,
                  verifyAdmission: async () => ({verified: true}),
                  execute        : async (_, args) => {
                      queued.push(args[2]);
                      return {stdout: `Queued message ${queueId} for thread ${args[2]}.\n`}
                  }});

        expect(await latest()).toBe(id);
        const rollout = await addCandidate(next, 2, {thread_source: 'agent_created_thread'});
        expect(await latest()).toBe(next);
        await expect(send(id)).rejects.toThrow('no longer latest');
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try { db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(id) } finally { db.close() }
        await fs.rename(file, file + '.archived');
        expect(await latest()).toBe(next);
        await fs.appendFile(rollout, line({type: 'event_msg', payload: {type: 'task_complete', turn_id: id, root_turn_id: id}}));
        const {receiptOffset} = await send(next);
        expect(queued).toEqual([next]);
        await fs.appendFile(rollout, line(start()) + line(message(text)) + line(context(turn)));
        expect(await readCodexWakeReceipt({home, threadId: next, text, receiptOffset, receiptToken: id}))
            .toEqual({state: 'turn-started', threadId: next, turnId: turn});
        await addCandidate(turn, 3);
        expect(await latest()).toBe(turn);
        await expect(send(next)).rejects.toThrow('no longer latest');
        expect(queued).toEqual([next])
    });

    test('a Desktop handoff needs consistent source, workspace and independent root evidence', async () => {
        const next   = '01a1da8b-d4eb-76c0-9d88-f413805c5389',
              latest = () => listCodexWakeTargets({home, workspaceRoot: home}),
              direct = () => readCodexWakeTarget({home, threadId: next}),
              header = {thread_source: 'agent_created_thread', id: next, session_id: next, cwd: home},
              pathTo = await addCandidate(next, 2, header),
              write  = extra => fs.writeFile(pathTo, line(meta({...header, ...extra})));

        for (const bad of [{thread_source: 'user'}, {thread_source: 'subagent'}, {cwd: undefined}, {cwd: path.dirname(home)}]) {
            await write(bad);
            await expect(latest()).rejects.toThrow(/not a proven|workspace/);
            await expect(direct()).rejects.toThrow(/not a proven|workspace/)
        }
        for (const child of [{parent_thread_id: id}, {forked_from_id: id}, {attached_thread: true}]) {
            await write(child);
            expect((await latest())[0].threadId).toBe(id);
            await expect(direct()).rejects.toThrow('fork')
        }
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try {
            const update = db.prepare('UPDATE threads SET thread_source=?, cwd=? WHERE id=?');
            update.run('agent_created_thread', 'relative', next);
            await write({cwd: 'relative'});
            await expect(direct()).rejects.toThrow('workspace');
            update.run('subagent', home, next);
            await write({thread_source: 'subagent'});
            expect((await latest())[0].threadId).toBe(id);
            await expect(direct()).rejects.toThrow('not a proven');
            update.run('user', home, next);
            await write({});
            await expect(latest()).rejects.toThrow('not a proven');
            await expect(direct()).rejects.toThrow('not a proven');
            update.run('agent_created_thread', home, next);
            db.prepare('UPDATE threads SET attached_thread_parent_id=? WHERE id=?').run(id, next);
            expect((await latest())[0].threadId).toBe(id);
            await expect(direct()).rejects.toThrow('not a proven');
            db.prepare('UPDATE threads SET attached_thread_parent_id=NULL, created_at_ms=1 WHERE id=?').run(next);
            await expect(latest()).rejects.toThrow('ambiguous');
            db.prepare('UPDATE threads SET created_at_ms=2, archived=1 WHERE id=?').run(next);
            await expect(latest()).rejects.toThrow('not a proven');
            await expect(direct()).rejects.toThrow('not a proven')
        } finally { db.close() }
    });

    test('the same eligible root retains its allocation witness through the observed 13 ms index change', async () => {
        const threadId  = '01a1f979-7d2d-7000-8000-000000000001';
        const allocated = Date.parse('2026-11-20T15:00:51.117Z'), indexed = Date.parse('2026-11-20T15:00:51.119Z');
        const rollout   = await addCandidate(threadId, indexed, {timestamp:'2026-11-20T15:00:51.132Z'});
        const latest    = async () => (await listCodexWakeTargets({home, workspaceRoot:home}))[0];
        expect(await latest()).toMatchObject({threadId, startedAt:indexed, threadStartMs:allocated});
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try { db.prepare('UPDATE threads SET created_at_ms=? WHERE id=?').run(indexed + 13, threadId) } finally { db.close() }
        expect(await latest()).toMatchObject({threadId, startedAt:indexed + 13, threadStartMs:allocated});
        expect(await readCodexWakeTarget({home, threadId})).not.toHaveProperty('threadStartMs');
        await fs.writeFile(rollout, line(meta({id:threadId, session_id:threadId})));
        expect(await latest()).not.toHaveProperty('threadStartMs');
        await fs.writeFile(rollout, line(meta({id:threadId, session_id:threadId, cwd:path.dirname(home)})));
        await expect(latest()).rejects.toThrow('workspace')
    });

    test('allocation ties and conflicting winners hold before a native queue command', async () => {
        await fs.writeFile(file, line(meta({cwd:home})));
        const other        = '01a1da8b-d4eb-76c0-9d88-f413805c5389';
        const tied         = '01a1da8b-d4eb-76c0-9d88-f413805c5390';
        const latest       = () => listCodexWakeTargets({home, workspaceRoot:home});
        const otherRollout = await addCandidate(other, 2);
        await addCandidate(tied, 3);
        await addCandidate(crypto.randomUUID(), 1);
        await expect(latest()).rejects.toThrow('ambiguous');
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try {
            db.prepare('DELETE FROM threads WHERE id=?').run(tied);
            db.prepare('UPDATE threads SET created_at_ms=4 WHERE id=?').run(id)
        } finally { db.close() }
        await expect(latest()).rejects.toThrow('disagree');
        await expect(sendCodexSessionWake({home, threadId:id, binary:'/bin/codex', text:`[NEO_WAKE_V1:${queueId}] [WAKE]`,
            execute:async () => { throw new Error('unexpected queue command') }})).rejects.toThrow('disagree');
        await fs.writeFile(otherRollout, 'malformed\n');
        await expect(latest()).rejects.toThrow('Invalid Codex session metadata')
    });

    test('an unrankable older index candidate leaves only the legacy witness even beyond 101 rows', async () => {
        await fs.writeFile(file, line(meta({cwd:home})));
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try {
            db.prepare('UPDATE threads SET created_at_ms=500 WHERE id=?').run(id);
            const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL)');
            for (let i = 1; i <= 102; i++) {
                insert.run(`01a1da8b-d4e9-76c0-9d88-${i.toString(16).padStart(12, '0')}`, '/unread-historical-rollout', home, i, 'vscode', 'user', 'Codex Desktop')
            }
            expect((await listCodexWakeTargets({home, workspaceRoot:home}))[0].threadStartMs).toBe(0x01a1da8bd4ea);
            const legacy = crypto.randomUUID();
            await addCandidate(legacy, 1);
            const [target] = await listCodexWakeTargets({home, workspaceRoot:home});
            expect(target.threadId).toBe(id);
            expect(target).not.toHaveProperty('threadStartMs');
            db.prepare('UPDATE threads SET created_at_ms=501 WHERE id=?').run(legacy);
            const [legacyWinner] = await listCodexWakeTargets({home, workspaceRoot:home});
            expect(legacyWinner.threadId).toBe(legacy);
            expect(legacyWinner).not.toHaveProperty('threadStartMs')
        } finally { db.close() }
    });

    test('an allocation tie at the sentinel cannot silently defer to the index winner', async () => {
        await fs.writeFile(file, line(meta({cwd:home})));
        const db = new Database(path.join(home, 'state_5.sqlite'));
        try { db.prepare('UPDATE threads SET created_at_ms=2 WHERE id=?').run(id) } finally { db.close() }
        for (let i = 1; i <= 101; i++) {
            const fork = `01a1da8b-d4ea-76c0-8abc-${i.toString(16).padStart(12, '0')}`;
            await addCandidate(fork, 1, {forked_from_id:id})
        }
        await expect(listCodexWakeTargets({home, workspaceRoot:home})).rejects.toThrow('candidate bound')
    });

    test('the 101-row sentinel holds only when an unseen newest root or tie remains possible', async () => {
        const db     = new Database(path.join(home, 'state_5.sqlite'));
        const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL)');
        const ids    = [];
        try {
            for (let i = 0; i < 101; i++) {
                const candidate = crypto.randomUUID();
                const rollout   = path.join(path.dirname(file), `rollout-2026-11-14-${candidate}.jsonl`);
                await fs.writeFile(rollout, line(meta({id:candidate, session_id:candidate, forked_from_id:id})));
                insert.run(candidate, rollout, home, 2, 'vscode', 'user', 'Codex Desktop');
                ids.push(candidate);
            }
            // 101 newer excluded forks leave the true latest root beyond the query bound.
            await expect(listCodexWakeTargets({home, workspaceRoot:home})).rejects.toThrow('candidate bound');
            db.prepare('UPDATE threads SET created_at_ms=3 WHERE id=?').run(id);
            // The sentinel is strictly older than the proven root: no unseen tie can exist.
            expect((await listCodexWakeTargets({home, workspaceRoot:home}))[0].threadId).toBe(id);
            db.prepare('UPDATE threads SET created_at_ms=3 WHERE id!=?').run(id);
            // Even if all fetched ties except the root are excluded, a further tied root may exist.
            await expect(listCodexWakeTargets({home, workspaceRoot:home})).rejects.toThrow('candidate bound');
        } finally { db.close() }
    });
    test('holds busy and unknown activity instead of queueing', async () => {
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'idle'});
        await fs.appendFile(file, line(start()));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'busy', turnId: turn});
        await expect(sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`, execute: async () => ({})})).rejects.toThrow('busy');
        await fs.writeFile(file, line(meta()));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'unknown'});
        await expect(sendCodexSessionWake({binary: '/bin/codex', home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`, execute: async () => ({})})).rejects.toThrow('unknown')
    });

    test('reverse lifecycle scan handles long rows and refuses an incomplete tail', async () => {
        await fs.writeFile(file, line(meta()) + line(start()) + line({type: 'padding', payload: 'x'.repeat(5 * 1024 * 1024)}));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'busy', turnId: turn});
        await fs.appendFile(file, line({type: 'event_msg', payload: {type: 'task_complete', turn_id: turn, root_turn_id: turn}}));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'idle'});
        await fs.appendFile(file, line({type: 'event_msg', payload: {type: 'task_started', turn_id: 'child', root_turn_id: turn}}));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'idle'});
        await fs.appendFile(file, '{"type":');
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'unknown'});
        await fs.writeFile(file, line(meta()) + line({type: 'event_msg', payload: {type: 'task_complete', turn_id: turn, root_turn_id: turn}}));
        expect(await readCodexWakeActivity({home, threadId: id})).toEqual({state: 'idle'})
    });

    test('a completed partial line cannot retroactively qualify a stale pull cursor', async () => {
        await fs.appendFile(file, line(start()) + '{"type":');
        const {receiptOffset} = await readCodexWakeTarget({home, threadId: id});
        await fs.appendFile(file, '"event_msg"}\n');
        expect(await readCodexWakeActivity({home, threadId: id, receiptOffset})).toEqual({state: 'unknown'});
        const fresh = await readCodexWakeTarget({home, threadId: id});
        expect(await readCodexWakeActivity({home, threadId: id, receiptOffset: fresh.receiptOffset})).toEqual({state: 'busy', turnId: turn})
    });

    test('active receipt needs the exact trusted context sampled by this turn before it ends', async () => {
        await fs.appendFile(file, line(start({turn_trigger: null})));
        const {receiptOffset} = await readCodexWakeTarget({home, threadId: id});
        const read            = () => readCodexWakeReceipt({home, threadId: id, text: `[NEO_WAKE_V1:${queueId}] [WAKE]`,
            receiptOffset, receiptToken: id, activeTurnId: turn});
        const ack    = {...context(turn), metadata: {history_sequence: 5, client_authored: false}};
        const sample = {timestamp: '2026-12-12T00:00:00.010Z', type: 'response_item', payload: {
            type: 'message', role: 'assistant', internal_chat_message_metadata_passthrough: {turn_id: turn}
        }, metadata: {history_sequence: 7, sampled_through_sequence: 6, client_authored: false}};
        const end = {type: 'event_msg', payload: {type: 'task_complete', turn_id: turn, root_turn_id: turn}};
        for (const rows of [
            [ack], [sample], [ack, end, sample], [ack, start(), sample],
            [{...ack, payload: context(queueId).payload}, sample],
            [ack, {...sample, payload: {...sample.payload, internal_chat_message_metadata_passthrough: {turn_id: queueId}}}],
            [ack, {...sample, metadata: {...sample.metadata, sampled_through_sequence: 4}}],
            [ack, {...sample, metadata: {...sample.metadata, client_authored: true}}],
            [ack, {...sample, payload: {...sample.payload, type: 'function_call_output'}}]
        ]) {
            await fs.appendFile(file, rows.map(line).join(''));
            expect(await read()).toEqual({state: 'unknown'});
            await fs.truncate(file, receiptOffset.offset)
        }
        const call = (type, turnId = turn) => ({...sample, payload: {type, internal_chat_message_metadata_passthrough: {turn_id: turnId}}});
        for (const candidate of [
            call('custom_tool_call_output'), call('custom_tool_call', queueId),
            {...call('custom_tool_call'), metadata: {...sample.metadata, client_authored: true}},
            {...call('custom_tool_call'), metadata: {...sample.metadata, sampled_through_sequence: 4}}
        ]) {
            await fs.appendFile(file, line(ack) + line(candidate));
            expect(await read()).toEqual({state: 'unknown'});
            await fs.truncate(file, receiptOffset.offset)
        }
        for (const candidate of [sample, call('function_call'), call('custom_tool_call')]) {
            await fs.appendFile(file, line(ack) + line(candidate) + line(end));
            expect(await read()).toEqual({state: 'turn-sampled', turnId: turn, threadId: id, observedAt: sample.timestamp});
            await fs.truncate(file, receiptOffset.offset)
        }
    });

    test('receipt requires the exact text and a matching queued root turn, not a substring or another turn', async () => {
        const text          = `[NEO_WAKE_V1:${queueId}] [WAKE]`;
        const receiptOffset = (await readCodexWakeTarget({home, threadId: id})).receiptOffset;
        await fs.appendFile(file, line(start()) + line(message(text)));
        expect(await readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken: id})).toEqual({state: 'unknown'});
        await fs.appendFile(file, line(context('other')));
        expect(await readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken: id})).toEqual({state: 'unknown'});
        await fs.appendFile(file, line(context(turn)));
        expect(await readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken: turn})).toEqual({state: 'unknown'});
        expect(await readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken: id})).toEqual({state: 'turn-started', threadId: id, turnId: turn});
        await fs.appendFile(file, line(start()) + line(message(text)) + line(context(turn)));
        await expect(readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken: id})).rejects.toThrow('ambiguous')
    });

    test('a wake turn that ends without any hook acknowledgement reads as unacknowledged; a running or acknowledged one does not', async () => {
        const text          = `[NEO_WAKE_V1:${queueId}] [WAKE]`;
        const receiptOffset = (await readCodexWakeTarget({home, threadId: id})).receiptOffset;
        const read          = receiptToken => readCodexWakeReceipt({home, threadId: id, text, receiptOffset, receiptToken});
        const end           = (type, turnId = turn) => line({type: 'event_msg', payload: {type, turn_id: turnId, root_turn_id: turnId}});
        const context       = token => line({type: 'response_item', payload: {type: 'message', role: 'developer',
            content                                   : [{type: 'input_text', text: `digest\n[NEO_WAKE_RECEIVED:${token}]`}],
            internal_chat_message_metadata_passthrough: {turn_id: turn, content_item_kinds: ['hooks.additional_context'],
                content_item_metadata: [{provenance: {type: 'harness', hook: true}}]}}});
        await fs.appendFile(file, line(start()) + line(message(text)));
        expect(await read()).toEqual({state: 'unknown'});
        await fs.appendFile(file, end('task_complete', queueId));
        expect(await read()).toEqual({state: 'unknown'});
        await fs.appendFile(file, end('turn_aborted'));
        expect(await read()).toEqual({state: 'turn-unacknowledged', threadId: id, turnId: turn});
        await expect(read('not-a-token')).rejects.toThrow('Invalid Codex receipt token');

        await fs.truncate(file, receiptOffset.offset);
        await fs.appendFile(file, line(start()) + line(message(text)) + context(id) + end('task_complete'));
        expect(await read()).toEqual({state: 'unknown'});
        expect(await read(id)).toEqual({state: 'turn-started', threadId: id, turnId: turn})
    });

    test('a large compaction after the queued receipt preserves proof and later ambiguity', async () => {
        const text            = `[NEO_WAKE_V1:${queueId}] [WAKE]`, proof = line(start()) + line(message(text)) + line(context(turn));
        const {receiptOffset} = await readCodexWakeTarget({home, threadId: id});
        const read            = () => readCodexWakeReceipt({home, threadId: id, text, receiptToken: id, receiptOffset});
        await fs.appendFile(file, proof + line({type: 'compacted', payload: 'x'.repeat(23_390_011)}));
        expect(await read()).toEqual({state: 'turn-started', threadId: id, turnId: turn});
        await fs.appendFile(file, proof);
        await expect(read()).rejects.toThrow('ambiguous');
        await fs.truncate(file, receiptOffset.offset);
        await fs.appendFile(file, proof + line({type: 'compacted', payload: 'x'.repeat(32 * 1024 * 1024)}));
        expect(await read()).toEqual({state: 'unknown'})
    });

    test('streams large post-send logs and refuses rotation or incomplete data', async () => {
        const text  = `[NEO_WAKE_V1:${queueId}] [WAKE]`, receiptToken = id;
        const proof = line(start()) + line(message(text)) + line({type: 'response_item', payload: {
            type                                      : 'message', role: 'developer', content: [{type: 'input_text', text: `digest\n[NEO_WAKE_RECEIVED:${receiptToken}]`}],
            internal_chat_message_metadata_passthrough: {turn_id: turn, content_item_kinds: ['hooks.additional_context'],
                content_item_metadata: [{provenance: {type: 'harness', hook: true}}]}
        }});
        const padding = line({type: 'padding', payload: 'x'.repeat(1024)}).repeat(5200);
        const cursor  = (await readCodexWakeTarget({home, threadId: id})).receiptOffset;
        const read    = () => readCodexWakeReceipt({home, threadId: id, text, receiptToken, receiptOffset: cursor});
        await fs.appendFile(file, proof + padding);
        expect(await read()).toEqual({state: 'turn-started', threadId: id, turnId: turn});
        await fs.truncate(file, cursor.offset);
        await fs.appendFile(file, padding + proof);
        expect(await read()).toEqual({state: 'turn-started', threadId: id, turnId: turn});
        await fs.truncate(file, cursor.offset);
        await fs.appendFile(file, padding);
        expect(await read()).toEqual({state: 'unknown'});
        await fs.appendFile(file, proof + '{"partial":');
        expect(await read()).toEqual({state: 'unknown'});
        await fs.truncate(file, cursor.offset);
        await fs.appendFile(file, 'invalid\n' + proof);
        expect(await read()).toEqual({state: 'unknown'});
        await fs.writeFile(file, line(meta()) + line({type: 'changed', payload: 'z'.repeat(cursor.offset)}) + proof);
        expect(await read()).toEqual({state: 'unknown'});
        await fs.rename(file, file + '.old');
        await fs.writeFile(file, line(meta()) + proof);
        expect(await read()).toEqual({state: 'unknown'})
    });
});

test.describe('Codex wake hook admission refusal taxonomy (#2108)', () => {
    let root, home, stateDir, modulePath, manifestPath, threadId, installed, hash;

    test.beforeEach(async () => {
        root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-wake-admit-')));
        home         = path.join(root, 'codex-home');
        stateDir     = path.join(root, 'state');
        manifestPath = path.join(root, 'routes.json');
        modulePath   = path.resolve('ai/daemons/wake/codexWakeHook.mjs');
        threadId     = '01a1dabf-2363-77d1-8214-100d0ba4de47';
        hash         = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

        await fs.mkdir(home, {recursive: true});
        installed = await materializeCodexWakeAdmission({
            home, workspaceRoot: root, nodePath: process.execPath, modulePath, manifestPath, stateDir, agentId: '@euclid'
        })
    });

    test.afterEach(async () => fs.rm(root, {recursive: true, force: true}));

    const baseHook = () => ({
        sourcePath : installed.sourcePath,
        eventName  : 'userPromptSubmit',
        command    : installed.command,
        enabled    : true,
        trustStatus: 'trusted',
        currentHash: 'sha256:fixture-hash'
    });

    const baseCheck = (overrides = {}) => ({
        home,
        workspaceRoot   : root,
        binary          : '/bin/codex',
        threadId,
        stateDir,
        agentId         : '@euclid',
        nodePath        : process.execPath,
        modulePath,
        manifestPath,
        runtimePid      : process.pid,
        readProcessStart: () => 'Sat Dec  5 14:00:00 2026',
        readInventory   : async () => ({data: [{cwd: root, errors: [], hooks: [baseHook()]}]}),
        ...overrides
    });

    const writePresence = async (overrides = {}) => {
        await fs.mkdir(path.join(stateDir, 'codex-hook-presence'), {recursive: true});
        await fs.writeFile(path.join(stateDir, 'codex-hook-presence', `${threadId}.json`), JSON.stringify({
            sessionId : threadId,
            turnId    : '01a1dabf-23f6-7202-8120-8694f91ab226',
            agentId   : '@euclid',
            configHash: hash(await fs.readFile(installed.sourcePath)),
            moduleHash: hash(await fs.readFile(modulePath)),
            ancestors : [{pid: process.pid, startedAt: 'Sat Dec  5 14:00:00 2026'}],
            observedAt: Date.now(),
            ...overrides
        }))
    };


    test('binds a real process across different hook and verifier timezones', async () => {
        const writerZone = 'America/Los_Angeles', readerZone = 'Europe/Berlin',
              markerPath = path.join(stateDir, 'codex-hook-presence', `${threadId}.json`),
              verifier   = new URL('../../../../../../ai/daemons/wake/codexSessionWake.mjs', import.meta.url);

        const processStart = TZ => execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], {
            encoding: 'utf8', timeout: 1000, env: {LC_ALL: 'C', TZ}
        }).trim();
        const utcStart = processStart('UTC');
        expect(processStart(writerZone)).not.toBe(utcStart);
        expect(processStart(readerZone)).not.toBe(utcStart);

        execFileSync(process.execPath, [modulePath, '--state-dir', stateDir, '--agent-id', '@euclid'], {
            env    : {...process.env, CODEX_HOME: home, TZ: writerZone},
            input  : JSON.stringify({prompt: 'fixture', hook_event_name: 'UserPromptSubmit', session_id: threadId, turn_id: 'fixture-turn'}),
            timeout: 10000
        });

        const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
        expect(marker.ancestors).toContainEqual({pid: process.pid, startedAt: utcStart});

        const verify = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
            import {verifyCodexWakeAdmission} from ${JSON.stringify(verifier.href)};
            const [options, inventory] = JSON.parse(process.argv[1]);
            console.log(JSON.stringify(await verifyCodexWakeAdmission({...options, readInventory: async () => inventory})));
        `, JSON.stringify([baseCheck(), {data: [{cwd: root, errors: [], hooks: [baseHook()]}]}])], {
            encoding: 'utf8', timeout: 10000, env: {...process.env, TZ: readerZone}
        }));
        expect(verify()).toEqual({verified: true, hookHash: baseHook().currentHash});

        marker.ancestors.find(ancestor => ancestor.pid === process.pid).startedAt = 'Mon Jan  1 00:00:00 2001';
        await fs.writeFile(markerPath, JSON.stringify(marker));
        expect(verify()).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'})
    });

    test('classifies all 6 closed refusal reasons without leaking vendor errors or host paths, even before any presence marker exists', async () => {
        expect(CODEX_HOOK_ADMISSION_REASONS).toEqual([
            'codex-hook-missing',
            'codex-hook-disabled',
            'codex-hook-untrusted',
            'codex-hook-modified',
            'codex-hook-awaiting-presence',
            'codex-hook-inventory-unavailable'
        ]);

        // No presence file exists yet: trust/enablement/missing checks must fire BEFORE ENOENT on presence.
        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: []}]})
        }))).toEqual({verified: false, reason: 'codex-hook-missing'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: [{...baseHook(), enabled: false}]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-disabled'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: [{...baseHook(), trustStatus: 'untrusted'}]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-untrusted'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: [{...baseHook(), trustStatus: 'modified'}]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-modified'});

        // Trusted hook without presence marker -> awaiting-presence.
        expect(await verifyCodexWakeAdmission(baseCheck())).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'});

        // Inventory errors, missing cwd entry, duplicate hooks, or thrown vendor errors -> inventory-unavailable with zero leak.
        const thrown = await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => { throw new Error('SECRET_VENDOR_ERR /Users/secret/hooks.json') }
        }));
        expect(thrown).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});
        expect(JSON.stringify(thrown)).not.toContain('SECRET_VENDOR_ERR');
        expect(JSON.stringify(thrown)).not.toContain('/Users/');

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: '/other/workspace', errors: [], hooks: [baseHook()]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: ['parse failed at /Users/secret'], hooks: [baseHook()]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: [baseHook(), baseHook()]}]})
        }))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});

        // Stale process epoch & config hash mismatch -> awaiting-presence.
        await writePresence();
        expect(await verifyCodexWakeAdmission(baseCheck({
            readProcessStart: () => 'Sat Dec  5 15:00:00 2026'
        }))).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'});

        expect(await verifyCodexWakeAdmission(baseCheck({
            readProcessStart: () => { throw new Error('ps failed') }
        }))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});

        // Malformed presence JSON shapes (non-array ancestors, array/null items, array root) resolve to closed awaiting-presence without throwing.
        for (const malformed of [
            {ancestors: 'not-an-array'},
            {ancestors: {pid: process.pid, startedAt: 'Sat Dec  5 14:00:00 2026'}},
            {ancestors: 42},
            {ancestors: null},
            {ancestors: [null, 'bad', 123]}
        ]) {
            await writePresence(malformed);
            const verdict = await verifyCodexWakeAdmission(baseCheck());
            expect(verdict).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'});
            expect(JSON.stringify(verdict)).not.toContain('/Users/');
        }
        await fs.writeFile(path.join(stateDir, 'codex-hook-presence', `${threadId}.json`), '[]');
        expect(await verifyCodexWakeAdmission(baseCheck())).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'});

        // Positive control: trusted + exact process epoch + matching hashes.
        await writePresence();
        expect(await verifyCodexWakeAdmission(baseCheck())).toEqual({verified: true, hookHash: 'sha256:fixture-hash'});

        // Mutating hooks.json after marker capture invalidates presence receipt -> awaiting-presence.
        await fs.appendFile(installed.sourcePath, ' ');
        expect(await verifyCodexWakeAdmission(baseCheck())).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'})
    });

    test('verifies version-free launcher custody + Start-pinned moduleHash and fails closed on tampered launcher or mismatched moduleHash', async () => {
        const hooksDir     = path.join(root, 'brain', 'hooks');
        const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
        const agentId      = 'neo-gpt-euclid';
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});

        const launcherHome = path.join(root, 'launcher-home');
        await fs.mkdir(launcherHome);
        const binding = {
            home    : launcherHome, workspaceRoot: root, launcherPath,
            nodePath: process.execPath, modulePath, manifestPath, stateDir, agentId
        };
        const materialized = await materializeCodexWakeAdmission(binding);
        const original     = await fs.readFile(materialized.sourcePath, 'utf8');
        await materializeCodexWakeAdmission(binding);
        expect(await fs.readFile(materialized.sourcePath, 'utf8')).toBe(original);
        const changed = JSON.parse(original);
        changed.hooks.PostToolUse[0].hooks[0].async = true;
        await fs.writeFile(materialized.sourcePath, JSON.stringify(changed));
        await expect(materializeCodexWakeAdmission(binding)).rejects.toThrow('Conflicting or ambiguous');
        expect(await fs.readFile(materialized.sourcePath, 'utf8')).toBe(JSON.stringify(changed));
        await fs.writeFile(materialized.sourcePath, original);
        const launcherHook = () => ({
            sourcePath : materialized.sourcePath,
            eventName  : 'userPromptSubmit',
            command    : materialized.command,
            enabled    : true,
            trustStatus: 'trusted',
            currentHash: 'sha256:launcher-stable'
        });
        const check = (overrides = {}) => baseCheck({
            home         : launcherHome,
            agentId,
            launcherPath,
            readInventory: async () => ({data: [{cwd: root, errors: [], hooks: [launcherHook()]}]}),
            ...overrides
        });
        const writeLauncherPresence = async (overrides = {}) => {
            await fs.mkdir(path.join(stateDir, 'codex-hook-presence'), {recursive: true});
            await fs.writeFile(path.join(stateDir, 'codex-hook-presence', `${threadId}.json`), JSON.stringify({
                sessionId : threadId,
                turnId    : '01a1dabf-23f6-7202-8120-8694f91ab226',
                agentId,
                configHash: hash(await fs.readFile(materialized.sourcePath)),
                moduleHash: hash(await fs.readFile(modulePath)),
                ancestors : [{pid: process.pid, startedAt: 'Sat Dec  5 14:00:00 2026'}],
                observedAt: Date.now(),
                ...overrides
            }))
        };

        await writeLauncherPresence();
        expect(await verifyCodexWakeAdmission(check())).toEqual({verified: true, hookHash: 'sha256:launcher-stable'});

        const groups = JSON.parse(await fs.readFile(materialized.sourcePath, 'utf8')).hooks.PostToolUse;
        expect(groups).toHaveLength(1);
        const pull = {...launcherHook(), eventName: 'postToolUse', async: false, matcher: null, command: groups[0].hooks[0].command};
        expect(pull.command).toContain(materialized.command);
        const verify = hooks => verifyCodexWakeAdmission(check({activeTurn: true,
            readInventory: async () => ({data: [{cwd: root, hooks: [launcherHook(), ...hooks]}]})}));
        for (const bad of [[], [pull, pull], [{...pull, async: true}], [{...pull, matcher: 'Bash'}],
            [{...pull, enabled: false}], [{...pull, trustStatus: 'untrusted'}]]) {
            expect((await verify(bad)).verified).toBe(false)
        }
        expect((await verify([pull])).verified).toBe(true);

        // Mismatched pinned moduleHash fails closed.
        const nextModule = path.join(root, 'codexWakeHook-v2.mjs');
        await fs.writeFile(nextModule, '// v2 wake hook bytes\n');
        expect(await verifyCodexWakeAdmission(check({modulePath: nextModule}))).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'});

        // Updating hooks/codexWakeHook.mjs on a new Start keeps hooks.json identical and passes once presence records the new moduleHash.
        await writeLauncherPresence({moduleHash: hash(await fs.readFile(nextModule))});
        expect(await verifyCodexWakeAdmission(check({modulePath: nextModule}))).toEqual({verified: true, hookHash: 'sha256:launcher-stable'});

        // Writable launcher fails closed with zero host path disclosure.
        await fs.chmod(launcherPath, 0o700);
        const writableVerdict = await verifyCodexWakeAdmission(check({modulePath: nextModule}));
        expect(writableVerdict).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});
        expect(JSON.stringify(writableVerdict)).not.toContain(launcherPath);

        // Symlinked launcher fails closed.
        const outside = path.join(root, 'outside-exec');
        await fs.writeFile(outside, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.unlink(launcherPath);
        await fs.symlink(outside, launcherPath);
        expect(await verifyCodexWakeAdmission(check({modulePath: nextModule}))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'});

        // Missing launcher fails closed.
        await fs.unlink(launcherPath);
        expect(await verifyCodexWakeAdmission(check({modulePath: nextModule}))).toEqual({verified: false, reason: 'codex-hook-inventory-unavailable'})
    })
});
