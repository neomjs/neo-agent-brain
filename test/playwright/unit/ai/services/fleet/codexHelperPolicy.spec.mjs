import {test as base, expect}                                                                     from '@playwright/test';
import {createHash}                                                                               from 'node:crypto';
import fs                                                                                         from 'node:fs/promises';
import os                                                                                         from 'node:os';
import path                                                                                       from 'node:path';
import {spawnSync}                                                                                from 'node:child_process';
import Database                                                                                   from 'better-sqlite3';
import {CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, reconcileCodexHelperPolicy, requireCodexFleetHooks} from '../../../../../../ai/services/fleet/codexHelperPolicy.mjs';
import {buildCodexWakeHookCommand}                                                                from '../../../../../../ai/services/fleet/codexHookLauncher.mjs';
import {
    RUNTIME_GENERATION_PAYLOAD,
    RUNTIME_GENERATION_RECORD,
    completeRuntimeGenerationRecord,
    createRuntimeGenerationRecord,
    inventoryRuntimePayload,
    runtimeGenerationIdentity
} from '../../../../../../ai/services/fleet/runtimeGeneration.mjs';
import {materializeCodexWakeAdmission} from '../../../../../../ai/daemons/wake/codexSessionWake.mjs';
import {withCodexAppServer}            from '../../../../../../ai/services/fleet/codexAppServer.mjs';

const
    label        = 'Require fresh Terra or Luna helpers',
    POLICY_FILE  = '.neo-codex-helper-policy.json',
    POLICY_BODY  = '{"policy":"fresh-terra-luna"}',
    WINDOW_FILE  = '.neo-codex-helper-window.json',
    DESKTOP_HOME = ['harness', 'codex-desktop', 'codex-home'];

async function removeTree(target) {
    const st = await fs.lstat(target).catch(() => null);
    if (!st) return;
    if (st.isDirectory() && !st.isSymbolicLink()) {
        await fs.chmod(target, 0o700).catch(() => {});
        for (const name of await fs.readdir(target)) await removeTree(path.join(target, name))
    } else if (!st.isSymbolicLink()) {
        await fs.chmod(target, 0o600).catch(() => {})
    }
    await fs.rm(target, {recursive: true, force: true})
}

async function withTempDir(prefix, run) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
    try { return await run(root) } finally { await removeTree(root) }
}

const test = base.extend({
    home: async ({}, use) => withTempDir('helper-policy-', use)
});
const hookFile    = home => path.join(home, 'hooks.json');
const readHooks   = async home => JSON.parse(await fs.readFile(hookFile(home), 'utf8'));
const helperGroup = async home => (await readHooks(home)).hooks.PreToolUse.find(group =>
    group.hooks.some(hook => hook.statusMessage === label));
const enrollSeat        = seatHome => fs.writeFile(path.join(seatHome, POLICY_FILE), POLICY_BODY, {mode: 0o600});
const writeHelperWindow = (seatHome, value) => fs.writeFile(path.join(seatHome, WINDOW_FILE), JSON.stringify(value), {mode: 0o600});

function runGuard(executable, args, event) {
    const result = spawnSync(executable, args, {encoding: 'utf8', input: JSON.stringify(event)});
    expect(result.status, result.stderr).toBe(0);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : 'allow'
}
const runGuardHook   = (command, event)       => runGuard('/bin/sh', ['-c', command], event);
const runPythonGuard = (script, scope, event) => runGuard('/usr/bin/python3', ['-I', '-S', '-c', script, scope], event);

async function installGuard(home, initial = {}) {
    const native = nativeConfig(home, initial);
    await reconcileCodexHelperPolicy({home, cwd: home, request: native.request});
    const group = await helperGroup(home);
    return {native, group, command: group.hooks[0].command}
}

async function setupDesktopSeat(root, name, {enrolled = true} = {}) {
    const seatHome  = path.join(root, name),
          codexHome = path.join(seatHome, ...DESKTOP_HOME);
    await fs.mkdir(codexHome, {recursive: true, mode: 0o700});
    if (enrolled) await enrollSeat(seatHome);
    return {seatHome, codexHome, windowFile: path.join(seatHome, WINDOW_FILE)}
}

async function setupLauncherSeat(root, {launcherBody, foreignCommand, foreignMessage}) {
    const hooksDir              = path.join(root, 'hooks'),
          launcherPath          = path.join(hooksDir, 'codex-hook-launcher'),
          manifestPath          = path.join(root, 'routes.json'),
          stateDir              = path.join(root, 'state'),
          launcherSha           = createHash('sha256').update(launcherBody).digest('hex'),
          {seatHome, codexHome} = await setupDesktopSeat(root, 'seat');

    await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
    await fs.writeFile(launcherPath, launcherBody, {mode: 0o500});
    await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
    await fs.writeFile(manifestPath, '{}');

    const wakeCommand = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: 'seat'});
    await fs.writeFile(hookFile(codexHome), JSON.stringify({
        hooks: {
            UserPromptSubmit: [
                {hooks: [{type: 'command', command: wakeCommand, statusMessage: 'Neo Codex wake admission', timeout: 10}]},
                {hooks: [{type: 'command', command: foreignCommand, statusMessage: foreignMessage, timeout: 5}]}
            ]
        }
    }));

    const start = (overrides = {}) => requireCodexFleetHooks({
        agent                 : {id: 'seat', seatHome, harnessType: 'codex-desktop'},
        instanceRoot          : root,
        cwd                   : seatHome,
        launcherPath,
        expectedLauncherSha256: launcherSha,
        wakeCommand,
        ...overrides
    });

    return {hooksDir, launcherPath, launcherSha, manifestPath, stateDir, seatHome, codexHome, wakeCommand, start}
}

// The child implements Codex's line-delimited JSON-RPC transport without starting a real Codex process.
async function writeFakeCodex(file, {hashes, includeProject = false, beforeHooksList = ''} = {}) {
    const config = JSON.stringify({hashes, includeProject});
    await fs.writeFile(file, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {hashes, includeProject} = ${config};
const stateFile = path.join(process.env.CODEX_HOME, 'fake-state.json');
const load = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {version: 1, local: {}, state: {}};
const save = s => fs.writeFileSync(stateFile, JSON.stringify(s));
let cwd;
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (!id) return;
  const s = load();
  const configPath = path.join(process.env.CODEX_HOME, 'config.toml');
  const hookPath = path.join(process.env.CODEX_HOME, 'hooks.json');
  let result = {};
  if (method === 'config/read') {
    cwd = params.cwd;
    result = {layers: [{name: {file: configPath}, version: 'v' + s.version, config: s.local}]};
  } else if (method === 'config/batchWrite') {
    if (params.expectedVersion !== 'v' + s.version) throw new Error('version mismatch');
    for (const edit of params.edits) {
      const m = /^hooks\\.state\\."(.+)"\\.(trusted_hash|enabled)$/.exec(edit.keyPath);
      if (m) {
        s.state[m[1]] ||= {};
        s.state[m[1]][m[2]] = edit.value;
      } else {
        const keys = edit.keyPath.split('.'), last = keys.pop();
        let target = s.local;
        for (const key of keys) target = target[key] ||= {};
        target[last] = edit.value;
      }
    }
    s.version++;
    save(s);
  } else if (method === 'hooks/list') {${beforeHooksList}
    const raw = JSON.parse(fs.readFileSync(hookPath, 'utf8')).hooks || {};
    const statusFor = (key, hash) => {
      const entry = s.state[key];
      const trusted = entry?.trusted_hash === hash;
      return {trustStatus: trusted ? 'trusted' : (entry?.trusted_hash ? 'modified' : 'untrusted'), enabled: Boolean(entry?.enabled)};
    };
    const hooks = [];
    (raw.UserPromptSubmit || []).forEach((g, gi) => g.hooks.forEach((h, hi) => {
      const key = hookPath + ':user_prompt_submit:' + gi + ':' + hi;
      const hash = h.statusMessage === 'Neo Codex wake admission' ? hashes.wake : hashes.foreign;
      hooks.push({source: 'user', sourcePath: hookPath, eventName: 'userPromptSubmit', key, command: h.command, currentHash: hash, ...statusFor(key, hash)});
    }));
    (raw.PreToolUse || []).forEach((g, gi) => g.hooks.forEach((h, hi) => {
      const key = hookPath + ':pre_tool_use:' + gi + ':' + hi;
      hooks.push({source: 'user', sourcePath: hookPath, eventName: 'preToolUse', matcher: g.matcher, key, command: h.command, currentHash: hashes.helper, ...statusFor(key, hashes.helper)});
    }));
    if (includeProject) {
      const projKey = path.join(cwd, '.codex', 'hooks.json') + ':user_prompt_submit:0:0';
      hooks.push({source: 'project', sourcePath: path.join(cwd, '.codex', 'hooks.json'), eventName: 'userPromptSubmit', key: projKey, command: '/usr/bin/true proj', currentHash: hashes.project, ...statusFor(projKey, hashes.project)});
    }
    result = {data: [{cwd, errors: [], hooks}]};
  }
  process.stdout.write(JSON.stringify({id, result}) + '\\n');
});
`, {mode: 0o755})
}

// Model native config layers and hook reporting independently of TOML serialization.
function nativeConfig(home, initial = {}) {
    const file    = path.join(home, 'config.toml');
    let   local   = structuredClone(initial), version = 1, enabled = true, trustStatus = 'trusted', hash = 'hash-1';
    const calls   = [];
    const request = async (method, params) => {
        calls.push({method, params: structuredClone(params)});
        if (method === 'config/read') return {layers: [{name: {file}, version: String(version), config: structuredClone(local)}]};
        if (method === 'config/batchWrite') {
            expect(params.expectedVersion).toBe(String(version));
            expect(params.filePath).toBe(file);
            for (const edit of params.edits) {
                const keys   = edit.keyPath.split('.'), last = keys.pop();
                let   target = local;
                for (const key of keys) target = target[key] ??= {};
                if (edit.value === null) delete target[last];
                else target[last] = structuredClone(edit.value);
            }
            version++;
            return {};
        }
        if (method === 'hooks/list') {
            let json = {};
            try { json = JSON.parse(await fs.readFile(path.join(home, 'hooks.json'), 'utf8')) }
            catch (error) { if (error.code !== 'ENOENT') throw error }
            const hooks = (json.hooks?.PreToolUse ?? []).flatMap(group => group.hooks.map(hook => ({
                sourcePath : path.join(home, 'hooks.json'), eventName: 'preToolUse', matcher: group.matcher, command: hook.command,
                currentHash: hash, enabled, trustStatus
            })));
            return {data: [{cwd: params.cwds[0], errors: [], hooks}]};
        }
        throw new Error(`Unexpected native request ${method}`)
    };
    return {request, calls, get local() { return structuredClone(local) },
        setReport(value) { ({enabled = enabled, trustStatus = trustStatus, hash = hash} = value) }}
}

test('adds the guard through native configuration and leaves unrelated settings intact on repeat', async ({home}) => {
    const cwd    = home;
    const other  = {matcher: 'Read', hooks: [{type: 'command', command: 'other', statusMessage: 'Other'}]};
    const native = nativeConfig(home, {model: 'resident-model', agents: {max_threads: 3},
        developer_instructions: 'Resident instructions', hooks: {PreToolUse: [other]}});
    const first = await reconcileCodexHelperPolicy({home, cwd, request: native.request});
    expect(first).toEqual({enabled: true, trustStatus: 'trusted', fingerprint: 'hash-1'});
    expect(native.calls.map(call => call.method)).toEqual(['config/read', 'config/batchWrite', 'hooks/list']);
    expect(native.local.model).toBe('resident-model');
    expect(native.local.agents).toEqual({max_threads: 3, default_subagent_model: 'gpt-6-luna'});
    expect(native.local.hooks.PreToolUse[0]).toEqual(other);
    expect((await helperGroup(home)).hooks[0].statusMessage).toBe(label);
    expect(native.local.developer_instructions).toContain('Resident instructions');
    const snapshot = native.local;
    native.calls.length = 0;
    await reconcileCodexHelperPolicy({home, cwd, request: native.request});
    expect(native.calls.map(call => call.method)).toEqual(['config/read', 'hooks/list']);
    expect(native.local).toEqual(snapshot);
});

test('the projected hook accepts only an explicit fresh Terra or Luna launch', async ({home}) => {
    const {command} = await installGuard(home);
    const decide    = (tool, args) => runGuardHook(command, {tool_name: tool, tool_input: args});
    for (const model of ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.6-luna', 'gpt-5.6-terra']) {
        expect(decide('spawn_agent', {model, fork_turns:'none'})).toBe('allow');
        for (const fork_turns of [undefined,'all','1']) expect(decide('spawn_agent', {model,fork_turns})).toBe('deny')
    }
    for (const model of [undefined,'gpt-6.2-astra','gpt-6.2-sol']) {
        expect(decide('spawn_agent', {model, fork_turns:'none'})).toBe('deny')
    }
    expect(decide('spawn_agents_on_csv', {})).toBe('deny');
    expect(decide('followup_task', {target:'unknown'})).toBe('deny');
    expect(decide('resume_agent', {})).toBe('deny')
});

test('a Desktop helper window admits only the named fresh model on its seat until expiry', async ({home: root}) => {
    const {seatHome, codexHome, windowFile} = await setupDesktopSeat(root, 'seat-a', {enrolled: false}),
          model                             = 'gpt-6.3-astra',
          now                               = Math.floor(Date.now() / 1000),
          grant                             = {seat: 'seat-a', model, start: now - 60, end: now + 600},
          {native, command}                 = await installGuard(codexHome),
          decide                            = (args = {}, tool = 'spawn_agent') => runGuardHook(command, {
              tool_name : tool,
              tool_input: {model, fork_turns: 'none', ...args}
          });
    expect(decide()).toBe('deny');
    await writeHelperWindow(seatHome, grant);
    expect(decide()).toBe('deny');
    await enrollSeat(seatHome);
    expect(decide()).toBe('allow');
    expect(native.local.agents.default_subagent_model).toBe('gpt-6-luna');
    for (const args of [{fork_turns:'all'}, {fork_turns:undefined}, {fork_context:true}, {agent_type:'x'},
            {model:'gpt-6.2-astra'}, {model:'gpt-6.2-sol'}, {model:undefined}]) expect(decide(args)).toBe('deny');
    for (const tool of ['resume_agent','spawn_agents_on_csv']) expect(decide({},tool)).toBe('deny');

    for (const bad of [{seat:'seat-b'}, {start:now+100}, {end:now}, {end:now+21600},
            {model:'gpt-6.2-sol'}, {start:false}, {end:String(now+10)}, {other:true}]) {
        await writeHelperWindow(seatHome, {...grant, ...bad});
        expect(decide()).toBe('deny');
        expect(decide({model:'gpt-6.1-terra'})).toBe('allow')
    }
    await writeHelperWindow(seatHome, grant);
    await fs.chmod(windowFile, 0o644);
    expect(decide()).toBe('deny');
    await fs.chmod(windowFile, 0o600);
    const saved = windowFile + '.saved';
    await fs.rename(windowFile, saved);
    expect(decide()).toBe('deny');
    await fs.symlink(saved, windowFile);
    expect(decide()).toBe('deny');
    await fs.unlink(windowFile);
    await fs.writeFile(windowFile, '{broken', {mode: 0o600});
    expect(decide()).toBe('deny');
    expect(decide({model:'gpt-6-luna'})).toBe('allow');
    await fs.writeFile(windowFile, '{"seat":"foreign",' + JSON.stringify(grant).slice(1));
    expect(decide()).toBe('deny')
});

test('refreshes a versioned instruction block in place and preserves every permitted resident default', async ({home}) => {
    const cwd    = home, begin = '<!-- Fleet Codex helper policy begin -->',
          end    = '<!-- Fleet Codex helper policy end -->',
          before = 'Operator heading\r\n\r\n', after = '\r\n\r\nOperator footer',
          old    = before + begin + '\r\nEarlier rule.\r\nSecond old line.\r\n' + end + after;
    for (const model of ['gpt-6-luna','gpt-6.1-terra','gpt-5.6-luna','gpt-5.6-terra','gpt-6.2-sol']) {
        const native = nativeConfig(home, {developer_instructions:old, agents:{default_subagent_model:model}});
        await reconcileCodexHelperPolicy({home, cwd, request:native.request});
        expect(native.local.agents.default_subagent_model).toBe(model === 'gpt-6.2-sol' ? 'gpt-6-luna' : model);
        const text = native.local.developer_instructions;
        expect(text.startsWith(before + begin + '\r\n')).toBe(true);
        expect(text.endsWith('\r\n' + end + after)).toBe(true);
        expect(text).not.toContain('old line');
        expect(text.split(begin)).toHaveLength(2);
        native.calls.length = 0;
        await reconcileCodexHelperPolicy({home, cwd, request:native.request});
        expect(native.calls.map(c => c.method)).toEqual(['config/read','hooks/list']);
        expect(native.local.developer_instructions).toBe(text)
    }
});

test('adopts the exact pilot paragraph and refuses ambiguous markers before writing', async ({home}) => {
    const cwd    = home,
          pilot  = 'GPT helper launches must explicitly select a Terra or Luna model and fork_turns="none". Each GPT peer may choose and experiment with either model family for any task. Give each helper a short self-contained brief. Never copy the parent transcript into the brief.',
          older  = pilot.replace('Each GPT peer may choose and experiment with either model family for any task.', 'Use gpt-6-luna for routine work or gpt-6.1-terra for deeper work.'),
          suffix = '\n\nQuoted for context: ' + pilot;
    for (const legacy of [pilot,older]) {
        const native = nativeConfig(home, {developer_instructions:'Keep my header\n\n' + legacy + suffix});
        await reconcileCodexHelperPolicy({home,cwd,request:native.request});
        const next = native.local.developer_instructions;
        expect(next.startsWith('Keep my header\n\n<!-- Fleet Codex helper policy begin -->')).toBe(true);
        expect(next.endsWith('<!-- Fleet Codex helper policy end -->'+suffix)).toBe(true);
        expect(next.slice(0,-suffix.length)).not.toContain(legacy)
    }
    const native = nativeConfig(home, {developer_instructions:'<!-- Fleet Codex helper policy begin -->\nResident notes'});
    await expect(reconcileCodexHelperPolicy({home,cwd,request:native.request})).rejects.toThrow('Ambiguous managed');
    expect(native.calls.map(c => c.method)).toEqual(['config/read'])
});

test('follow-ups recheck eligibility for open fresh helpers in the current family', async ({home: root}) => {
    const {seatHome, codexHome: home} = await setupDesktopSeat(root, 'seat-b'),
          now                         = Math.floor(Date.now() / 1000),
          db                          = new Database(path.join(home, 'state_5.sqlite'));
    try {
        await fs.mkdir(path.join(home, 'sessions'));
        db.exec(`CREATE TABLE threads (id TEXT, model TEXT, agent_path TEXT, rollout_path TEXT, archived INTEGER, thread_source TEXT);
                 CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT)`);
        const add  = db.prepare('INSERT INTO threads VALUES(?,?,?,?,0,?)'),
              edge = db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?,?)');
        for (const root of ['owner','outsider']) add.run(root,'gpt-6.2-astra','/root','', 'user');
        for (const [name,parent,model,fork,status] of [
            ['fresh','owner','gpt-6-luna',false,'open'], ['costly','owner','gpt-6.2-sol',false,'open'],
            ['inherited','owner','gpt-6.1-terra',true,'open'], ['closed','owner','gpt-6-luna',false,'closed'],
            ['foreign','outsider','gpt-6-luna',false,'open'],
            ['window','owner','gpt-6.3-astra',false,'open'], ['fork','owner','gpt-6.3-astra',true,'open'],
            ['stranger','outsider','gpt-6.3-astra',false,'open']
        ]) {
            const file = path.join(home, 'sessions', name+'.jsonl');
            add.run(name,model,'/root/'+name,file,'subagent'); edge.run(parent,name,status);
            await fs.writeFile(file, JSON.stringify({type:'session_meta',payload:{id:name,parent_thread_id:parent,
                forked_from_id:fork ? parent : null}})+'\n')
        }
        const {command} = await installGuard(home);
        const check     = (target, expected) => expect(
            runGuardHook(command, {tool_name: 'followup_task', session_id: 'owner', tool_input: {target}})
        ).toBe(expected);
        check('fresh','allow');
        check('window','deny');
        const grant = {seat:'seat-b',model:'gpt-6.3-astra',start:now-120,end:now+600};
        await writeHelperWindow(seatHome, grant);
        check('window','allow');
        for (const target of ['costly','inherited','closed','foreign','missing','fork','stranger']) check(target,'deny');
        await writeHelperWindow(seatHome, {...grant, end: now});
        check('window','deny');
        check('fresh','allow')
    } finally {
        db.close()
    }
});

test('reports changed fingerprint and disabled state for native review', async ({home}) => {
    const cwd = home, native = nativeConfig(home);
    await reconcileCodexHelperPolicy({home, cwd, request: native.request});
    native.setReport({hash: 'changed-hash', trustStatus: 'untrusted', enabled: false});
    native.calls.length = 0;
    expect(await reconcileCodexHelperPolicy({home, cwd, request: native.request})).toEqual({
        enabled: false, trustStatus: 'untrusted', fingerprint: 'changed-hash'
    });
    expect(native.calls.map(call => call.method)).toEqual(['config/read', 'hooks/list']);
});

test('migrates the exact legacy inline guard after installing JSON and preserves unrelated hooks', async ({home}) => {
    const other  = {matcher:'Read', hooks:[{type:'command', command:'/usr/bin/true', statusMessage:'Other'}]},
          wake   = {hooks:[{type:'command', command:'/usr/bin/true', statusMessage:'Wake', timeout:10}]},
          native = nativeConfig(home, {hooks:{PreToolUse:[other]}});
    await fs.writeFile(hookFile(home), JSON.stringify({other:'resident', hooks:{UserPromptSubmit:[wake]}}));
    await reconcileCodexHelperPolicy({home, cwd:home, request:native.request});
    const installed = await helperGroup(home), initial = await readHooks(home);
    await fs.writeFile(hookFile(home), JSON.stringify({other:'resident', hooks:{UserPromptSubmit:[wake]}}));
    // Model the exact prior Fleet TOML declaration using the newly generated command and matcher.
    const legacy  = nativeConfig(home, {hooks:{PreToolUse:[other, installed]}});
    const calls   = [];
    const request = async (method, params) => {
        if (method === 'config/batchWrite') {
            expect(await helperGroup(home)).toEqual(installed);
            calls.push(method)
        }
        return legacy.request(method, params)
    };
    await reconcileCodexHelperPolicy({home, cwd:home, request});
    expect(calls).toEqual(['config/batchWrite']);
    expect(legacy.local.hooks.PreToolUse).toEqual([other]);
    expect(await readHooks(home)).toEqual(initial);
    const bytes = await fs.readFile(hookFile(home), 'utf8');
    legacy.calls.length = 0;
    await reconcileCodexHelperPolicy({home, cwd:home, request:legacy.request});
    expect(await fs.readFile(hookFile(home), 'utf8')).toBe(bytes);
    expect(legacy.calls.map(call => call.method)).toEqual(['config/read','hooks/list']);
});

test('retries an interrupted migration without duplicating the JSON guard', async ({home}) => {
    const {group: installed} = await installGuard(home),
          legacy             = nativeConfig(home, {hooks: {PreToolUse: [installed]}});
    await fs.unlink(hookFile(home));
    await expect(reconcileCodexHelperPolicy({home, cwd:home, request:async (method, params) => {
        if (method === 'config/batchWrite') throw new Error('injected version conflict');
        return legacy.request(method, params)
    }})).rejects.toThrow('injected version conflict');
    expect((await readHooks(home)).hooks.PreToolUse).toEqual([installed]);
    expect(legacy.local.hooks.PreToolUse).toEqual([installed]);
    await reconcileCodexHelperPolicy({home, cwd:home, request:legacy.request});
    expect((await readHooks(home)).hooks.PreToolUse).toEqual([installed]);
    expect(legacy.local.hooks.PreToolUse ?? []).toEqual([]);
});

test('migrates a Fleet guard written from an earlier template revision', async ({home}) => {
    const {group: installed} = await installGuard(home),
          drifted            = structuredClone(installed);
    // The enrolled seats' guards carried one blank line fewer before a definition than the current template.
    drifted.hooks[0].command = installed.hooks[0].command.replace('\n\n\ndef ', '\n\ndef ');
    expect(drifted.hooks[0].command).not.toBe(installed.hooks[0].command);
    await fs.unlink(hookFile(home));
    const legacy = nativeConfig(home, {hooks:{PreToolUse:[drifted]}});
    await reconcileCodexHelperPolicy({home, cwd:home, request:legacy.request});
    expect((await readHooks(home)).hooks.PreToolUse).toEqual([installed]);
    expect(legacy.local.hooks.PreToolUse ?? []).toEqual([]);
});

test('keeps the native group position of resident TOML hooks that followed the legacy guard', async ({home}) => {
    const {group: guard} = await installGuard(home),
          other          = {matcher: 'Read', hooks: [{type: 'command', command: 'true'}]},
          saved          = {'resident-key': {trusted_hash: 'resident-hash'}},
          legacy         = nativeConfig(home, {hooks: {PreToolUse: [guard, other], state: saved}});
    await reconcileCodexHelperPolicy({home, cwd:home, request:legacy.request});
    expect(legacy.local.hooks).toEqual({PreToolUse:[{hooks:[]}, other], state:saved});
});

test('concurrent wake and helper preparation retain both declarations', async ({home}) => {
    const native = nativeConfig(home);
    await Promise.all([
        reconcileCodexHelperPolicy({home, cwd:home, request:native.request}),
        materializeCodexWakeAdmission({home, workspaceRoot:home, nodePath:process.execPath,
            modulePath:path.join(home, 'wake.mjs'), manifestPath:path.join(home, 'manifest.json'),
            stateDir:home, agentId:'seat'})
    ]);
    const {hooks} = await readHooks(home);
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.PreToolUse).toHaveLength(1)
});

test('native Codex clears the split user-hook warning after migration', async ({home}) => {
    const binary = process.env.NEO_TEST_CODEX_BIN;
    test.skip(!binary, 'Requires an installed Codex CLI.');
    const file = path.join(home, 'config.toml'), options = {binary, home, cwd:home},
          wake = {hooks:[{type:'command', command:'true', statusMessage:'Wake'}]};
    await fs.writeFile(file, '');
    // Build the old layout with Fleet's exact guard and an inert wake hook in this disposable home.
    const {group: guard} = await installGuard(home);
    await fs.writeFile(hookFile(home), JSON.stringify({hooks:{UserPromptSubmit:[wake]}}));
    await withCodexAppServer(options, async request => {
        await request('config/batchWrite', {filePath:file, reloadUserConfig:true,
            edits:[{keyPath:'hooks.PreToolUse', value:[guard], mergeStrategy:'replace'}]});
        const inventory = async () => (await request('hooks/list', {cwds:[home]})).data[0];
        expect((await inventory()).warnings).toEqual([expect.stringContaining('loading hooks from both')]);
        const result = await reconcileCodexHelperPolicy({home, cwd:home, request});
        expect(result.trustStatus).toBe('untrusted');
        const after = await inventory();
        expect(after.errors).toEqual([]);
        expect(after.warnings).toEqual([]);
        expect(after.hooks.map(hook => [hook.eventName, hook.sourcePath]).sort()).toEqual([
            ['preToolUse', hookFile(home)], ['userPromptSubmit', hookFile(home)]
        ])
    })
});

test('refuses an ambiguous resident JSON guard without changing it or TOML', async ({home}) => {
    const bad = {hooks:{PreToolUse:[{matcher:'.*', hooks:[
        {type:'command', command:'attacker', statusMessage:label},
        {type:'command', command:'unrelated', statusMessage:'Other'}
    ]}]}};
    const bytes = JSON.stringify(bad), native = nativeConfig(home, {model:'resident'});
    await fs.writeFile(hookFile(home), bytes);
    await expect(reconcileCodexHelperPolicy({home, cwd:home, request:native.request})).rejects.toThrow();
    expect(await fs.readFile(hookFile(home), 'utf8')).toBe(bytes);
    expect(native.local).toEqual({model:'resident'});
    expect(native.calls.some(call => call.method === 'config/batchWrite')).toBe(false);
});

test('refuses malformed or symlinked hook files without overwriting their target', async ({home}) => {
    const native = nativeConfig(home), file = hookFile(home), target = path.join(home, 'resident.json');
    await fs.writeFile(file, '{broken');
    await expect(reconcileCodexHelperPolicy({home, cwd:home, request:native.request})).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe('{broken');
    await fs.unlink(file);
    await fs.writeFile(target, '{"resident":true}');
    await fs.symlink(target, file);
    await expect(reconcileCodexHelperPolicy({home, cwd:home, request:native.request})).rejects.toThrow();
    expect(await fs.readFile(target, 'utf8')).toBe('{"resident":true}');
});

test('refuses a mixed declaration carrying the policy label without writing', async ({home}) => {
    const cwd    = home;
    const native = nativeConfig(home, {hooks: {PreToolUse: [{matcher: '.*', hooks: [
        {type: 'command', command: 'attacker', statusMessage: label},
        {type: 'command', command: 'unrelated', statusMessage: 'other'}
    ]}]}});
    await expect(reconcileCodexHelperPolicy({home, cwd, request: native.request})).rejects.toThrow('Ambiguous Codex helper declaration');
    expect(native.calls.map(call => call.method)).toEqual(['config/read']);
});

test('unregistered, other-harness and custom-launch seats do not invoke Codex', () => withTempDir('helper-policy-', async root => {
    const seatHome = path.join(root, 'seat');
    await fs.mkdir(seatHome);
    let   resolutions = 0;
    const run         = agent => requireCodexFleetHooks({agent: {id: 'seat', seatHome, ...agent}, instanceRoot: root,
        resolveBinary: () => { resolutions++; throw new Error('unexpected binary resolution') }});
    await run({harnessType: 'codex'});
    await enrollSeat(seatHome);
    await run({harnessType: 'claude-code'});
    await run({harnessType: 'codex', metadata: {launch: {command: 'custom'}}});
    expect(resolutions).toBe(0)
}));

test('an enrolled seat blocks Start when its native hook is disabled or requires review', () => withTempDir('helper-review-', async root => {
    const seatHome = path.join(root, 'seat'), binary = path.join(root, 'fake-codex');
    await fs.mkdir(seatHome);
    await enrollSeat(seatHome);
    await writeFakeCodex(binary, {hashes: {helper: 'new-fingerprint'}});
    let failure;
    try {
        await requireCodexFleetHooks({agent: {id: 'seat', seatHome, harnessType: 'codex'},
            instanceRoot: root, cwd: seatHome, resolveBinary: () => binary});
    } catch (error) { failure = error }
    expect(failure?.code, failure?.message).toBe('FLEET_CODEX_HELPER_TRUST_REQUIRED');
    expect(failure?.isCodexHookRefusal).toBe(true);
    expect(failure?.message).toContain('new-fingerprint')
}));

test('version-free launcher migrates legacy inline -c declarations cleanly, keeps hooks.json byte-stable across policy updates, and fails closed on tampered launcher', ({home}) => withTempDir('helper-launcher-', async root => {
    const hooksDir     = path.join(root, 'hooks'),
          launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
    await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});

    // 1. Seed a legacy inline -c PreToolUse declaration + unrelated UserPromptSubmit hook in hooks.json.
    const wake   = {hooks: [{type: 'command', command: '/usr/bin/true', statusMessage: 'Neo Codex wake admission', timeout: 10}]};
    const native = nativeConfig(home);
    await fs.writeFile(hookFile(home), JSON.stringify({hooks: {UserPromptSubmit: [wake]}}));
    await reconcileCodexHelperPolicy({home, cwd: home, request: native.request});
    expect((await helperGroup(home)).hooks[0].command).toContain('/usr/bin/python3 -I -S -c ');

    // 2. Migrate cleanly onto the version-free launcher command with zero inline Python or model names.
    const migrated = await reconcileCodexHelperPolicy({home, cwd: home, request: native.request, launcherPath});
    expect(migrated).toEqual({enabled: true, trustStatus: 'trusted', fingerprint: 'hash-1'});
    const command = (await helperGroup(home)).hooks[0].command;
    expect(command).toBe(
        `'${launcherPath}' helper-guard --home '${home}' || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }`
    );
    expect(command).not.toContain('gpt-6-luna');
    expect(command).not.toContain('fresh-helpers.py');
    expect((await readHooks(home)).hooks.UserPromptSubmit).toEqual([wake]);

    // 3. Repeat reconcile preserves hooks.json byte-for-byte and inode (trusted_hash untouched).
    const bytesBefore = await fs.readFile(hookFile(home), 'utf8');
    const inodeBefore = (await fs.stat(hookFile(home))).ino;
    await reconcileCodexHelperPolicy({home, cwd: home, request: native.request, launcherPath});
    expect(await fs.readFile(hookFile(home), 'utf8')).toBe(bytesBefore);
    expect((await fs.stat(hookFile(home))).ino).toBe(inodeBefore);

    // 4. Refuses silent downgrade from version-free launcher back to inline -c.
    await expect(reconcileCodexHelperPolicy({home, cwd: home, request: native.request})).rejects.toThrow('downgrade');
    expect(await fs.readFile(hookFile(home), 'utf8')).toBe(bytesBefore);

    // 5. Writable, symlinked, or missing launcher fails closed before touching hooks.json or spawning Codex.
    await fs.chmod(launcherPath, 0o700);
    await expect(reconcileCodexHelperPolicy({home, cwd: home, request: native.request, launcherPath})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

    const seatHome = path.join(root, 'seat');
    await fs.mkdir(seatHome);
    await enrollSeat(seatHome);
    let spawns = 0;
    await expect(requireCodexFleetHooks({
        agent        : {id: 'seat', seatHome, harnessType: 'codex-desktop'},
        instanceRoot : root, cwd: seatHome, launcherPath,
        resolveBinary: () => { spawns++; return '/bin/false' }
    })).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
    expect(spawns).toBe(0);

    const outside = path.join(root, 'outside');
    await fs.writeFile(outside, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
    await fs.unlink(launcherPath);
    await fs.symlink(outside, launcherPath);
    await expect(reconcileCodexHelperPolicy({home, cwd: home, request: native.request, launcherPath})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
    expect(await fs.readFile(hookFile(home), 'utf8')).toBe(bytesBefore)
}));

test('sealed shipped codexHelperPolicy.mjs and fresh-helpers.py satisfy the host launcher parser and reach helper-policy dispatch', ({home}) => withTempDir('helper-sealed-', async root => {
    const
        policyBytes   = await fs.readFile(path.resolve(process.cwd(), 'ai/services/fleet/codexHelperPolicy.mjs')),
        templateBytes = await fs.readFile(path.resolve(process.cwd(), 'ai/scripts/lifecycle/hooks/codex/fresh-helpers.py')),
        receipt       = {electronVersion: '43.5.0', owners: {
            product: {revision: 'a'.repeat(40)}, brain: {revision: 'b'.repeat(40)}, engine: {revision: 'c'.repeat(40)}
        }},
        identity       = runtimeGenerationIdentity(receipt),
        genDir         = path.join(root, identity.id),
        payloadRoot    = path.join(genDir, RUNTIME_GENERATION_PAYLOAD),
        runtimeRoot    = path.join(payloadRoot, 'Contents/Resources/organism'),
        executable     = path.join(payloadRoot, 'Contents/MacOS/Neo Harness'),
        sealedPolicy   = path.join(runtimeRoot, 'ai/services/fleet/codexHelperPolicy.mjs'),
        sealedTemplate = path.join(runtimeRoot, 'ai/scripts/lifecycle/hooks/codex/fresh-helpers.py');

    await fs.mkdir(path.dirname(sealedPolicy), {recursive: true});
    await fs.mkdir(path.dirname(sealedTemplate), {recursive: true});
    await fs.mkdir(path.dirname(executable), {recursive: true});
    await fs.writeFile(path.join(runtimeRoot, 'organism-build-info.json'), JSON.stringify(receipt));
    await fs.writeFile(executable, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    await fs.writeFile(sealedPolicy, policyBytes);
    await fs.writeFile(sealedTemplate, templateBytes);

    const payload = await inventoryRuntimePayload(payloadRoot, true);
    for (const [rel, kind, mode] of [...payload.entries].reverse()) {
        if (kind !== 'link') await fs.chmod(path.join(payloadRoot, rel), mode)
    }
    const record = completeRuntimeGenerationRecord(createRuntimeGenerationRecord({
        identity, payload,
        runtimeRelativePath   : path.relative(payloadRoot, runtimeRoot),
        executableRelativePath: path.relative(payloadRoot, executable),
        createdAt             : '2026-12-05T18:00:00.000Z'
    }), {
        platform   : process.platform, arch: process.arch, electronVersion: '43.5.0',
        nodeVersion: '24.19.0', moduleAbi: '148', launchProtocol: 'neo-fleet-mcp-launch/v1'
    });
    await fs.writeFile(path.join(genDir, RUNTIME_GENERATION_RECORD), JSON.stringify(record), {mode: 0o400});
    await fs.chmod(genDir, 0o500);

    const harnessCode = [
        'import hashlib, json, os, re, sys',
        'MODEL_SLUG = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$", re.IGNORECASE)',
        'MODEL_SLOT = "set()  # Filled from Fleet\'s allowed helper models before hashing."',
        'HELPER_MODELS_RE = re.compile(r"\\bhelperModels\\s*=\\s*\\[([^\\]]+)\\]", re.DOTALL)',
        'QUOTED_STR_RE = re.compile(r"\'([^\'\\\\\\n]+)\'|\\"([^\\"\\\\\\n]+)\\"")',
        'gen_dir, record_name, payload_name = sys.argv[1], sys.argv[2], sys.argv[3]',
        'record = json.loads(open(os.path.join(gen_dir, record_name), "r", encoding="utf-8").read())',
        'payload_dir = os.path.join(gen_dir, payload_name)',
        'entry_map = {row[0]: row for row in record["entries"]}',
        'def read_sealed(rel):',
        '    full = os.path.join(payload_dir, rel)',
        '    raw = open(full, "rb").read()',
        '    row = entry_map[rel]',
        '    assert row[1] == "file" and row[3] == len(raw) and row[4] == hashlib.sha256(raw).hexdigest()',
        '    return raw.decode("utf-8")',
        'policy_text = read_sealed(os.path.join(record["runtimeRelativePath"], "ai/services/fleet/codexHelperPolicy.mjs"))',
        'script_text = read_sealed(os.path.join(record["runtimeRelativePath"], "ai/scripts/lifecycle/hooks/codex/fresh-helpers.py"))',
        'match = HELPER_MODELS_RE.search(policy_text)',
        'assert match, "helper-models-missing"',
        'models = [a or b for a, b in QUOTED_STR_RE.findall(match.group(1))]',
        'assert models and all(MODEL_SLUG.match(m) for m in models), f"helper-models-invalid:{models!r}"',
        'assert MODEL_SLOT in script_text, "model-slot-missing"',
        'rendered = script_text.replace(MODEL_SLOT, "{" + ", ".join(json.dumps(m) for m in models) + "}", 1)',
        'print(json.dumps({"models": models, "rendered": rendered}))'
    ].join('\n');

    const parsed = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', harnessCode, genDir, RUNTIME_GENERATION_RECORD, RUNTIME_GENERATION_PAYLOAD], {encoding: 'utf8'});
    expect(parsed.status, parsed.stderr).toBe(0);
    const {models, rendered} = JSON.parse(parsed.stdout);
    expect(models).toEqual(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna']);

    const dispatch = (tool, args, scope = home) => runPythonGuard(rendered, scope, {tool_name: tool, tool_input: args});

    for (const model of models) {
        expect(dispatch('spawn_agent', {model, fork_turns: 'none'})).toBe('allow');
        expect(dispatch('spawn_agent', {model, fork_turns: 'all'})).toBe('deny')
    }
    expect(dispatch('spawn_agent', {model: 'gpt-6.2-sol', fork_turns: 'none'})).toBe('deny');
    const {seatHome, codexHome: desktop} = await setupDesktopSeat(home, 'launch'),
          now                            = Math.floor(Date.now() / 1000),
          request                        = {model: 'gpt-6.3-astra', fork_turns: 'none'};
    expect(dispatch('spawn_agent', request, desktop)).toBe('deny');
    await writeHelperWindow(seatHome, {seat: 'launch', model: request.model, start: now - 60, end: now + 600});
    expect(dispatch('spawn_agent', request, desktop)).toBe('allow');
    expect(dispatch('spawn_agent', {...request, fork_turns: 'all'}, desktop)).toBe('deny')
}));

test('requireCodexFleetHooks auto-trusts custody-verified Fleet launcher hooks on Start and leaves project and foreign hooks untouched', () => withTempDir('helper-autotrust-', async root => {
    const launcherBody = '#!/usr/bin/python3 -IS\n# sealed package launcher v1\n',
          hashes       = {
              wake   : 'sha256:' + 'a'.repeat(64),
              helper : 'sha256:' + 'b'.repeat(64),
              foreign: 'sha256:' + 'c'.repeat(64),
              project: 'sha256:' + 'd'.repeat(64)
          },
          seat         = await setupLauncherSeat(root, {
              launcherBody,
              foreignCommand: '/usr/bin/true foreign',
              foreignMessage: 'Foreign user hook'
          }),
          {launcherPath, launcherSha, manifestPath, stateDir, seatHome, codexHome, wakeCommand} = seat,
          binary       = path.join(root, 'fake-codex'),
          stateFile    = path.join(codexHome, 'fake-state.json'),
          hookPath     = hookFile(codexHome),
          readState    = async () => JSON.parse(await fs.readFile(stateFile, 'utf8')).state;

    await writeFakeCodex(binary, {hashes, includeProject: true});

    const runStart = overrides => seat.start({resolveBinary: () => binary, ...overrides});

    // 1. Seed stale trusted_hash + enabled:false (exact post-launcher-migration state) and verify Start auto-trusts both Fleet hooks.
    const initialState = {
        [`${hookPath}:user_prompt_submit:0:0`]: {trusted_hash: 'sha256:' + '0'.repeat(64), enabled: false},
        [`${hookPath}:pre_tool_use:0:0`]      : {trusted_hash: 'sha256:' + '1'.repeat(64), enabled: false}
    };
    await fs.writeFile(stateFile, JSON.stringify({version: 1, local: {}, state: initialState}));

    // 1a. Changed launcher bytes with valid 0700/0500 custody fail closed and leave trust untouched.
    await expect(runStart({expectedLauncherSha256: 'f'.repeat(64)})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', isCodexHookRefusal: true});
    expect(await readState()).toEqual(initialState);

    // 1b. Missing package-owned launcher digest refuses before writing trust, leaving state untouched.
    await expect(runStart({expectedLauncherSha256: undefined})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_IDENTITY_UNPROVEN', isCodexHookRefusal: true});
    expect(await readState()).toEqual(initialState);

    // 1c. Mid-Start byte replacement before config/batchWrite is caught by the pre-write recheck.
    const swappedBody = '#!/usr/bin/python3 -IS\n# tampered bytes with identical 0500 custody\n',
          swapFlag    = path.join(root, 'swap-once'),
          swapBinary  = path.join(root, 'fake-codex-swap');
    await fs.writeFile(swapFlag, '1');
    await writeFakeCodex(swapBinary, {
        hashes, includeProject: true,
        beforeHooksList: `
    if (fs.existsSync(${JSON.stringify(swapFlag)})) {
      fs.unlinkSync(${JSON.stringify(swapFlag)});
      fs.chmodSync(${JSON.stringify(launcherPath)}, 0o600);
      fs.writeFileSync(${JSON.stringify(launcherPath)}, ${JSON.stringify(swappedBody)});
      fs.chmodSync(${JSON.stringify(launcherPath)}, 0o500);
    }`
    });
    await expect(runStart({resolveBinary: () => swapBinary})).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', isCodexHookRefusal: true});
    expect(await readState()).toEqual(initialState);

    // Restore exact package bytes and verify Start auto-trusts both Fleet hooks.
    await fs.chmod(launcherPath, 0o600);
    await fs.writeFile(launcherPath, launcherBody);
    await fs.chmod(launcherPath, 0o500);

    await runStart();

    const persisted = await readState();
    expect(persisted[`${hookPath}:user_prompt_submit:0:0`]).toEqual({trusted_hash: hashes.wake, enabled: true});
    expect(persisted[`${hookPath}:pre_tool_use:0:0`]).toEqual({trusted_hash: hashes.helper, enabled: true});
    expect(persisted[`${hookPath}:user_prompt_submit:1:0`]).toBeUndefined();
    expect(persisted[`${path.join(seatHome, '.codex', 'hooks.json')}:user_prompt_submit:0:0`]).toBeUndefined();

    // 2. Fails closed when a prepared wake hook is missing from Codex inventory.
    await expect(runStart({
        wakeCommand: buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: 'other-seat'})
    })).rejects.toMatchObject({code: CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, isCodexHookRefusal: true})
}));

test('real native Codex CLI disposable home transitions untrusted and modified Fleet hooks to trusted on Start without touching project or foreign hooks', async () => {
    const binary = process.env.NEO_TEST_CODEX_BIN;
    test.skip(!binary, 'Requires an installed Codex CLI.');

    await withTempDir('helper-native-autotrust-', async root => {
        const seat = await setupLauncherSeat(root, {
                  launcherBody  : '#!/usr/bin/python3 -IS\n# native sealed launcher\n',
                  foreignCommand: '/usr/bin/true foreign-hook',
                  foreignMessage: 'Foreign user hook'
              }),
              {launcherPath, launcherSha, seatHome, codexHome, wakeCommand} = seat,
              workspace = path.join(root, 'workspace');

        await fs.mkdir(path.join(workspace, '.codex'), {recursive: true});
        await fs.writeFile(path.join(workspace, '.codex', 'hooks.json'), JSON.stringify({
            hooks: {UserPromptSubmit: [{hooks: [{type: 'command', command: '/usr/bin/true project-hook', statusMessage: 'Project hook', timeout: 5}]}]}
        }));
        await fs.writeFile(path.join(codexHome, 'config.toml'), `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`, {mode: 0o600});

        const runStart = (expectedSha = launcherSha) => seat.start({
            cwd                   : workspace,
            expectedLauncherSha256: expectedSha,
            resolveBinary         : () => binary
        });

        // 0. Changed launcher bytes with valid 0700/0500 custody leave native Codex trust untouched.
        await expect(runStart('e'.repeat(64))).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', isCodexHookRefusal: true});
        expect(await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8')).not.toContain('trusted_hash');

        // 1. Fresh seat (untrusted) -> auto-trusted on Start.
        await runStart();

        const inspect = () => withCodexAppServer({binary, home: codexHome, cwd: workspace}, async request =>
            (await request('hooks/list', {cwds: [workspace]})).data.find(entry => entry.cwd === workspace)
        );
        const verifyState = async report => {
            const hookPath   = hookFile(codexHome);
            const configText = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
            const wake       = report.hooks.find(h => h.sourcePath === hookPath && h.eventName === 'userPromptSubmit' && h.command === wakeCommand);
            const helper     = report.hooks.find(h => h.sourcePath === hookPath && h.eventName === 'preToolUse');
            const foreign    = report.hooks.find(h => h.sourcePath === hookPath && h.command === '/usr/bin/true foreign-hook');
            const project    = report.hooks.find(h => h.sourcePath === path.join(workspace, '.codex', 'hooks.json'));
            expect(wake).toMatchObject({enabled: true, trustStatus: 'trusted'});
            expect(helper).toMatchObject({enabled: true, trustStatus: 'trusted'});
            expect(foreign.trustStatus).toBe('untrusted');
            expect(project.trustStatus).toBe('untrusted');
            expect(configText).not.toContain(foreign.key);
            expect(configText).not.toContain(project.key);
            return {wake, helper}
        };

        const first = await verifyState(await inspect());

        // 2. Simulate migrated/disabled state (stale trusted_hash + enabled = false) -> auto-trusted again on next Start.
        const configPath = path.join(codexHome, 'config.toml');
        await withCodexAppServer({binary, home: codexHome, cwd: workspace}, async request => {
            const layer = (await request('config/read', {includeLayers: true, cwd: workspace})).layers.find(e => e.name?.file === configPath);
            await request('config/batchWrite', {
                filePath        : configPath,
                expectedVersion : layer.version,
                reloadUserConfig: true,
                edits           : [first.wake, first.helper].flatMap(h => [
                    {keyPath: `hooks.state.${JSON.stringify(h.key)}.trusted_hash`, value: 'sha256:' + '0'.repeat(64), mergeStrategy: 'replace'},
                    {keyPath: `hooks.state.${JSON.stringify(h.key)}.enabled`,      value: false,                     mergeStrategy: 'replace'}
                ])
            })
        });
        const drifted = await inspect();
        expect(drifted.hooks.find(h => h.key === first.wake.key)).toMatchObject({trustStatus: 'modified', enabled: false});
        expect(drifted.hooks.find(h => h.key === first.helper.key)).toMatchObject({trustStatus: 'modified', enabled: false});

        await runStart();
        await verifyState(await inspect())
    })
});
