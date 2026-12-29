import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpWalkTest'}
});

import {test, expect}  from '@playwright/test';
import {execFile}      from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify}     from 'node:util';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import Walk            from '../../../../../../../ai/services/fleet/acp/Walk.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
      ENTRY = fileURLToPath(new URL('../../../../../../../ai/scripts/diagnostics/acpWalk.mjs', import.meta.url));

/**
 * @summary The walk against an agent that does all of it, and against eight that fail one step each.
 */
test.describe('Neo.ai.services.fleet.acp.Walk', () => {
    let walks;

    const
        create  = (flags=[], config={}) => {
            const walk = Neo.create(Walk, {
                agentId      : 'acp-agent',
                args         : [AGENT, ...flags],
                command      : process.execPath,
                freshHome    : true,
                idleMs       : 300,
                turnTimeoutMs: 10000,
                ...config
            });

            walks.push(walk);

            return walk
        },
        results = ({steps}) => Object.fromEntries(steps.map(({name, result}) => [name, result])),
        passed  = Object.fromEntries(Walk.steps.map(name => [name, 'passed'])),
        after   = (name, first, rest) => Object.fromEntries(Walk.steps.map((step, index) =>
            [step, index < Walk.steps.indexOf(name) ? 'passed' : step === name ? first : rest]));

    test.beforeEach(() => {walks = []});

    test.afterEach(() => walks.forEach(walk => walk.isDestroyed || walk.destroy()));

    test('an agent that can do all of it passes all eight steps, and nothing is left behind', async () => {
        const walk = create(), seen = [];

        walk.on('step', ({name}) => {seen.push(name)});

        const report = await walk.run(),
              {root} = walk,
              {pid}  = walk.seat.child;

        expect(results(report)).toEqual(passed);
        expect(seen).toEqual(Walk.steps);
        expect(report.agent).toEqual({id: 'acp-agent', name: 'Test agent', version: '1.0.0'});
        expect(Object.keys(report.steps[0]).sort(), 'only what a reader needs').toEqual(['name', 'note', 'result', 'seconds']);
        expect(Walk.toRow(report)).toBe(`| Test agent | 1.0.0 | ${Walk.steps.map(() => 'passed').join(' | ')} |`);

        walk.destroy();

        expect(fs.existsSync(root)).toBe(false);
        await expect.poll(() => {try {return process.kill(pid, 0)} catch {return false}}).toBe(false)
    });

    test('install checks the child PATH without executing the program', async ({}, testInfo) => {
        const bin     = testInfo.outputPath('bin'),
              command = process.platform === 'win32' ? 'walk-local.exe' : 'walk-local',
              marker  = testInfo.outputPath('started'),
              options = {command, env: {PATH: bin}, only: ['install']},
              program = path.join(bin, command);

        fs.mkdirSync(bin, {recursive: true});
        expect(results(await create([], {...options, command: path.basename(process.execPath)}).run()))
            .toEqual(after('install', 'failed', 'blocked'));
        expect(results(await create([], {...options, command: bin}).run())).toEqual(after('install', 'failed', 'blocked'));

        fs.writeFileSync(program, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`, {mode: 0o644});
        if (process.platform !== 'win32') {
            expect(results(await create([], options).run())).toEqual(after('install', 'failed', 'blocked'));
            fs.chmodSync(program, 0o755)
        }

        expect(results(await create([], options).run())).toEqual(after('install', 'passed', 'skipped'));
        expect(fs.existsSync(marker)).toBe(false)
    });

    test('a bare executable on the seat PATH reaches hello', async () => {
        const walk = create([], {
            command: path.basename(process.execPath),
            env    : {PATH: path.dirname(process.execPath)},
            only   : ['hello']
        });

        expect(results(await walk.run())).toEqual(after('login', 'skipped', 'skipped'))
    });

    test('the CLI reports a missing explicit program at install and keeps its path out of the report', async ({}, testInfo) => {
        const command = testInfo.outputPath('absent-agent'),
              out     = testInfo.outputPath('check.json'),
              run     = promisify(execFile)(process.execPath, [
                  ENTRY, '--agent', 'fixture', '--command', command, '--fresh-home', '--only', 'install', '--out', out
              ]);

        await expect(run).rejects.toMatchObject({code: 1});

        const raw    = fs.readFileSync(out, 'utf8'),
              report = JSON.parse(raw);

        expect(results(report)).toEqual(after('install', 'failed', 'blocked'));
        expect(report.steps[0].note).toContain('--command');
        expect(raw).not.toContain('absent-agent')
    });

    test.describe('with the registry', () => {
        const {fetch} = globalThis, folder = fs.realpathSync(os.tmpdir());

        let agents, box;

        test.beforeEach(() => {
            // A package on this disk: npx takes it like one of the public registry, and needs no network for it
            box = fs.mkdtempSync(path.join(folder, 'acp-package-'));
            fs.writeFileSync(path.join(box, 'agent.mjs'), `#!/usr/bin/env node\n${fs.readFileSync(AGENT, 'utf8')}`, {mode: 0o755});
            fs.writeFileSync(path.join(box, 'package.json'), JSON.stringify({bin: './agent.mjs', name: 'acp-agent-package', type: 'module', version: '1.0.0'}));

            agents = [
                {distribution: {npx: {args: ['--fails', 'wake'], env: {FROM_THE_REGISTRY: 'yes'}, package: box}}, id: 'packaged', version: '1.0.0'},
                {distribution: {binary: {}}, id: 'archived', version: '2.0.0'}
            ];

            globalThis.fetch = async (url, options) => String(url).endsWith('/registry.json') ? {json: async () => ({agents})} : fetch(url, options)
        });

        test.afterEach(() => {
            globalThis.fetch = fetch;
            fs.rmSync(box, {force: true, recursive: true})
        });

        test('an agent that comes as a package starts with the arguments and variables of its entry', async () => {
            const walk   = create([], {agentId: 'packaged', args: null, command: null, turnTimeoutMs: 40000}),
                  report = await walk.run();

            expect(results(report)).toEqual({...passed, wake: 'failed'});
            expect(report.source).toBe('registry');
            expect(walk.seat.env.FROM_THE_REGISTRY).toBe('yes')
        });

        test('an agent nobody knows fails, one that comes as an archive is missing, and nothing else runs', async () => {
            expect(results(await create([], {agentId: 'nobody',   command: null}).run())).toEqual(after('install', 'failed',  'blocked'));
            expect(results(await create([], {agentId: 'archived', command: null}).run())).toEqual(after('install', 'missing', 'blocked'))
        })
    });

    for (const [step, flags, rest='passed'] of [
        ['hello', ['--protocol', '2'], 'blocked'],
        ['login', ['--login'], 'blocked'],
        ['servers', ['--fails', 'servers']],
        ['permission', ['--fails', 'permission']],
        ['cancel', ['--fails', 'cancel']],
        ['restart', ['--fails', 'restart']],
        ['wake', ['--fails', 'wake']]
    ]) {
        test(`an agent that can't do "${step}" fails exactly there`, async () => {
            expect(results(await create(flags).run())).toEqual(after(step, 'failed', rest))
        })
    }

    test('what an agent does not have is missing, and no fault', async () => {
        expect(results(await create(['--no-http', '--no-load']).run())).toEqual({...passed, restart: 'missing', servers: 'missing'})
    });

    test('a person can log in while the walk waits', async () => {
        let oldPid;
        const walk = create(['--login'], {
            loginFn: ({authMethods}) => {
                oldPid = walk.seat.child?.pid;
                fs.writeFileSync(path.join(walk.seat.cwd, 'login'), '');
                return authMethods.length === 1
            },
            only: ['login']
        });

        expect(results(await walk.run())).toEqual({...after('login', 'passed', 'skipped')});
        expect(walk.seat.child?.pid).toBeTruthy();
        expect(walk.seat.child?.pid).not.toBe(oldPid)
    });

    test('some steps can run alone, together with what they stand on', async () => {
        const walk = create([], {only: ['restart']});

        expect(results(await walk.run())).toEqual({...passed, cancel: 'skipped', permission: 'skipped', servers: 'skipped', wake: 'skipped'});

        expect(results(await create([], {only: ['install', 'hello']}).run())).toEqual(after('login', 'skipped', 'skipped'))
    });

    test('no name, no home folder and no token reach the report', async () => {
        const {username} = os.userInfo(),
              home       = os.homedir(),
              planted    = {
                  list : [`${home}/notes`, {deep: `hello ${username}!`}],
                  plain: 'OpenCode 1.18.5',
                  token: 'refused: Bearer abc.def, ghp_0123456789abcdef'
              },
              walk       = create(['--exit'], {env: {SEAT_TOKEN: 'sk-planted'}});

        const report = await walk.run(),
              text   = JSON.stringify([report, Walk.scrub(planted, [[home, '~'], [new RegExp(`\\b${username}\\b`, 'g'), '<user>']])]);

        [home, username, 'abc.def', 'ghp_0123456789abcdef', 'sk-planted', walk.root].forEach(secret => expect(text).not.toContain(secret));
        expect(report.env).toEqual(['SEAT_TOKEN']);
        expect(text).toContain('OpenCode 1.18.5')
    });

    test('Ctrl+C ends the agent and removes the folder', async () => {
        const tmp   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-walk-spec-'))),
              child = execFile(process.execPath, [ENTRY, '--agent', 'x', '--command', `${process.execPath} ${AGENT} --stubborn`, '--fresh-home', '--idle', '5', '--only', 'wake'], {
                  env: {...process.env, TMPDIR: tmp}
              });

        try {
            await expect.poll(() => fs.readdirSync(tmp).some(name => fs.existsSync(path.join(tmp, name, 'work', 'session-1.session.json'))), {timeout: 15000}).toBe(true);

            const ended = new Promise(resolve => child.once('exit', resolve));

            child.kill('SIGINT');

            expect(await ended).toBe(130);
            expect(fs.readdirSync(tmp).filter(name => name.startsWith('acp-walk-'))).toEqual([])
        } finally {
            child.kill('SIGKILL');
            fs.rmSync(tmp, {force: true, recursive: true})
        }
    })
});
