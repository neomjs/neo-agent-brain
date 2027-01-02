import {setup} from '../../../../setup.mjs';

const appName = 'FleetManagerTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                                                                                                                                    from '@playwright/test';
import Neo                                                                                                                                               from 'neo.mjs/src/Neo.mjs';
import * as core                                                                                                                                         from 'neo.mjs/src/core/_export.mjs';
import AiConfig                                                                                                                                          from '../../../../../../ai/config.template.mjs';
import FleetControlBridge                                                                                                                                from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetLifecycleService                                                                                                                             from '../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetManager                                                                                                                                      from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService                                                                                                                              from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import FleetTenantService                                                                                                                                from '../../../../../../ai/services/fleet/FleetTenantService.mjs';
import {armFleetSeatWake}                                                                                                                                from '../../../../../../ai/services/fleet/armFleetSeatWake.mjs';
import {createFleetCockpitStatus}                                                                                                                        from '../../../../../../ai/services/fleet/fleetCockpitStatus.mjs';
import {createPlaneWhoIsOnlineReader}                                                                                                                    from '../../../../../../ai/services/fleet/planeWhoIsOnlineReader.mjs';
import {PACKAGE_SLOTS_RECORD, PACKAGE_RECEIPT_PATH, runtimeGenerationIdentity, readRuntimeGenerationRecord, readRuntimeGeneration, runtimeGenerationPin} from '../../../../../../ai/services/fleet/runtimeGeneration.mjs';
import {prepareFleetNativeWake}                                                                                                                          from '../../../../../../ai/services/fleet/prepareFleetNativeWake.mjs';
import {sealRuntimeGeneration, removeSealed}                                                                                                             from './fixtures/sealedRuntimeGeneration.mjs';
import {
    CREDENTIAL_REFUSAL_CAUSES,
    proveSeatForgeAccount,
    resolveSeatGitIdentity
}                                                                              from '../../../../../../ai/services/fleet/seatGitIdentity.mjs';
import {startAgentProvisioned}                                  from '../../../../../../ai/services/fleet/startAgentProvisioned.mjs';
import {createFleetWireRequest, REPLACE_SEAT_CREDENTIAL_SCOPES} from '../../../../../../src/fleet/contract/wire.mjs';
import {dispatchFleetRequest}                                   from '../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {DEPENDENCY_RECEIPT, installSeatDependencies}            from '../../../../../../ai/services/fleet/installAgentRepoDependencies.mjs';
import {execFileSync}                                           from 'node:child_process';
import fs                                                       from 'fs';
import os                                                       from 'os';
import path                                                     from 'path';

test.describe('FleetManager guarded checkout removal (#951)', () => {
    let root, repoPath, agent, retired;
    const git = (...args) => execFileSync('git', ['-C', repoPath, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env     : {...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'}
    }).trim();
    const remove = () => FleetManager.removeRepoCheckout({id: 'seat', repoSlug: 'x/extra'});

    test.beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remove-policy-'));
        repoPath = path.join(root, 'seat', 'x', 'extra');
        fs.mkdirSync(repoPath, {recursive: true});
        agent = {id: 'seat', harnessType: 'codex', seatHome: path.join(root, 'seat'),
            metadata: {repo: {repoSlug: 'x/main'}, repos: []}};
        retired = [];
        FleetManager.managedRoot = root;
        FleetManager.lifecycleService = {
            getRegistry      : () => ({getDefinition: id => id === 'seat' && agent ? structuredClone(agent) : null}),
            retireRepoOutcome: (id, slug) => retired.push([id, slug])
        };
        git('init', '-b', 'main');
        git('config', 'user.name', 'Removal fixture');
        git('config', 'user.email', 'removal@example.invalid');
        fs.writeFileSync(path.join(repoPath, '.gitignore'), 'notes.local\nnode_modules/\n');
        fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'seed');
        git('add', '.');
        git('commit', '-m', 'test(fleet): seed removal fixture (#951)');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    });

    test.afterEach(() => {
        FleetManager.lifecycleService = null;
        FleetManager.managedRoot = null;
        FleetManager.repoRemovalOptions = null;
        FleetManager.seatHomeHolds.clear();
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('removes only an unlisted clean checkout at the derived path', async () => {
        expect(await remove()).toEqual({removed: true, repoPath});
        expect(retired).toEqual([['seat', 'x/extra']]);
        expect(fs.existsSync(repoPath)).toBe(false)
    });

    for (const kind of ['listed', 'working', 'dirty', 'untracked', 'ignored', 'unpushed', 'stash', 'detached', 'tag-only', 'local-ref']) {
        test(`${kind} work refuses without deleting the checkout`, async () => {
            if (kind === 'listed') agent.metadata.repos = [{repoSlug: 'x/extra'}];
            else if (kind === 'working') agent.metadata.repo.repoSlug = 'x/extra';
            else if (kind === 'dirty' || kind === 'stash') fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'changed');
            else if (kind === 'untracked') fs.writeFileSync(path.join(repoPath, 'new.txt'), 'keep');
            else if (kind === 'ignored') fs.writeFileSync(path.join(repoPath, 'notes.local'), 'keep');
            else {
                if (kind !== 'unpushed') git('checkout', '--detach');
                fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'unpublished');
                git('commit', '-am', 'test(fleet): unpublished removal fixture (#951)');
                if (kind === 'tag-only') {
                    git('tag', 'local-only');
                    git('checkout', 'main')
                } else if (kind === 'local-ref') {
                    git('update-ref', 'refs/keep/local-work', 'HEAD');
                    git('checkout', 'main')
                }
            }
            if (kind === 'stash') git('stash', 'push');

            const result = await remove();
            expect(result.removed).toBe(false);
            expect(retired).toEqual([]);
            expect(result.reason).toMatch(kind === 'listed' ? /unlist/i : kind === 'working' ? /working/i :
                kind === 'stash' ? /stash/i : ['unpushed', 'detached', 'tag-only', 'local-ref'].includes(kind) ? /unpushed/i :
                    kind === 'ignored' ? /notes\.local/ : /changed|untracked/i);
            expect(fs.existsSync(path.join(repoPath, '.git'))).toBe(true)
        })
    }

    for (const owned of [false, true]) {
        test(`ignored root node_modules with installed receipt=${owned}`, async () => {
            fs.mkdirSync(path.join(repoPath, 'node_modules'));
            fs.writeFileSync(path.join(repoPath, 'node_modules', 'package.txt'), 'dependency');
            fs.writeFileSync(path.join(agent.seatHome, DEPENDENCY_RECEIPT), JSON.stringify({'x/extra': {state: owned ? 'installed' : 'unverified'}}));
            const result = await remove();
            expect(result.removed).toBe(owned);
            if (!owned) expect(result.reason).toMatch(/node_modules/);
            expect(fs.existsSync(repoPath)).toBe(!owned)
        })
    }

    test('the dependency receipt cannot exempt another ignored entry', async () => {
        fs.mkdirSync(path.join(repoPath, 'node_modules'));
        fs.writeFileSync(path.join(repoPath, 'node_modules', 'package.txt'), 'dependency');
        fs.writeFileSync(path.join(repoPath, 'notes.local'), 'keep');
        fs.writeFileSync(path.join(agent.seatHome, DEPENDENCY_RECEIPT), JSON.stringify({'x/extra': {state: 'installed'}}));
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringContaining('notes.local')});
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('an installed receipt exempts neither nested node_modules nor malformed ownership', async () => {
        fs.mkdirSync(path.join(repoPath, 'packages', 'local', 'node_modules'), {recursive: true});
        fs.writeFileSync(path.join(repoPath, 'packages', 'local', 'node_modules', 'notes.txt'), 'keep');
        fs.writeFileSync(path.join(agent.seatHome, DEPENDENCY_RECEIPT), JSON.stringify({'x/extra': {state: 'installed'}}));
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringContaining('packages')});
        fs.rmSync(path.join(repoPath, 'packages'), {recursive: true});
        fs.mkdirSync(path.join(repoPath, 'node_modules'));
        fs.writeFileSync(path.join(repoPath, 'node_modules', 'notes.txt'), 'keep');
        fs.writeFileSync(path.join(agent.seatHome, DEPENDENCY_RECEIPT), 'unreadable json');
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringContaining('node_modules')})
    });

    test('a clean gitlink cannot hide unpublished history in an initialized nested repository', async () => {
        git('init', '-b', 'main', 'nested');
        git('-C', 'nested', 'config', 'user.name', 'Nested fixture');
        git('-C', 'nested', 'config', 'user.email', 'nested@example.invalid');
        fs.writeFileSync(path.join(repoPath, 'nested', 'seed.txt'), 'seed');
        git('-C', 'nested', 'add', '.');
        git('-C', 'nested', 'commit', '-m', 'test(fleet): seed nested fixture (#951)');
        git('-C', 'nested', 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        git('add', 'nested');
        git('commit', '-m', 'test(fleet): record nested fixture (#951)');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        git('-C', 'nested', 'checkout', '-b', 'local-work');
        fs.writeFileSync(path.join(repoPath, 'nested', 'work.txt'), 'unpublished');
        git('-C', 'nested', 'add', '.');
        git('-C', 'nested', 'commit', '-m', 'test(fleet): retain nested work (#951)');
        git('-C', 'nested', 'checkout', 'main');
        expect(git('status', '--porcelain')).toBe('');
        const removed = [];
        FleetManager.repoRemovalOptions = {removeDir: target => removed.push(target)};
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/submodule/i)});
        expect(removed).toEqual([])
    });

    for (const flag of ['--assume-unchanged', '--skip-worktree']) {
        test(`index flag ${flag} cannot hide modified tracked files`, async () => {
            git('update-index', flag, 'tracked.txt');
            fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'hidden local work');
            expect(git('status', '--porcelain')).toBe('');
            const removed = [];
            FleetManager.repoRemovalOptions = {removeDir: target => removed.push(target)};
            expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/index|working.tree/i)});
            expect(removed).toEqual([])
        })
    }

    test('deinitialized module histories remain protected without a gitlink', async () => {
        fs.mkdirSync(path.join(repoPath, '.git', 'modules', 'former-submodule'), {recursive: true});
        fs.writeFileSync(path.join(repoPath, '.git', 'modules', 'former-submodule', 'HEAD'), 'retained history');
        expect(git('ls-files', '--stage')).not.toContain('160000');
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/submodule history/i)});
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('an uninitialized submodule declaration refuses', async () => {
        fs.writeFileSync(path.join(repoPath, '.gitmodules'), '[submodule "later"]\npath = later\n');
        git('add', '.gitmodules');
        git('commit', '-m', 'test(fleet): declare a future submodule (#951)');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/submodule/i)});
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('Git-reported linked worktree metadata protects the shared object store', async () => {
        const linked = path.join(root, 'linked'), metadata = path.join(repoPath, '.git', 'worktrees', 'linked');
        fs.mkdirSync(linked);
        fs.mkdirSync(metadata, {recursive: true});
        fs.writeFileSync(path.join(metadata, 'HEAD'), `${git('rev-parse', 'HEAD')}\n`);
        fs.writeFileSync(path.join(metadata, 'gitdir'), `${path.join(linked, '.git')}\n`);
        fs.writeFileSync(path.join(metadata, 'commondir'), '../..\n');
        fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${metadata}\n`);
        expect(git('worktree', 'list', '--porcelain')).toContain(linked);
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/linked worktree/i)});
        expect(fs.existsSync(path.join(repoPath, '.git', 'objects'))).toBe(true)
    });

    test('Git environment overrides cannot redirect the read away from retained work', async () => {
        const prior = {GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE};
        fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'keep');
        try {
            process.env.GIT_DIR = path.join(root, 'does-not-exist');
            process.env.GIT_WORK_TREE = root;
            expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/changed|untracked/i)});
            expect(fs.readFileSync(path.join(repoPath, 'tracked.txt'), 'utf8')).toBe('keep')
        } finally {
            for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value
        }
    });

    test('a detached commit and local tag both covered by a remote-tracking ref pass', async () => {
        git('checkout', '--detach');
        fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'published');
        git('commit', '-am', 'test(fleet): published detached fixture (#951)');
        git('tag', 'published-tag');
        git('update-ref', 'refs/remotes/origin/published', 'HEAD');
        expect(await remove()).toEqual({removed: true, repoPath})
    });

    test('unknown, absent and foreign paths never call the remover', async () => {
        const removed = [];
        FleetManager.repoRemovalOptions = {removeDir: target => removed.push(target)};
        expect(await FleetManager.removeRepoCheckout({id: 'unknown', repoSlug: 'x/extra'})).toBeNull();
        fs.rmSync(repoPath, {recursive: true});
        expect(await remove()).toMatchObject({removed: false, reason: expect.any(String)});
        fs.mkdirSync(repoPath);
        fs.writeFileSync(path.join(repoPath, 'foreign.txt'), 'keep');
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/checkout/i)});
        expect(removed).toEqual([]);
        expect(fs.readFileSync(path.join(repoPath, 'foreign.txt'), 'utf8')).toBe('keep')
    });

    for (const change of ['relist', 'working', 'remove seat']) {
        test(`a definition change during the guard (${change}) prevents removal`, async () => {
            const removed = [];
            FleetManager.repoRemovalOptions = {
                removeDir: target => removed.push(target),
                readGit  : async (target, args) => {
                    const result = git(...args);
                    if (args.includes('--all')) {
                        if (change === 'relist') agent.metadata.repos = [{repoSlug: 'x/extra'}];
                        else if (change === 'working') agent.metadata.repo.repoSlug = 'x/extra';
                        else agent = null
                    }
                    return result
                }
            };
            const result = await remove();
            expect(result === null || result.removed === false).toBe(true);
            expect(removed).toEqual([]);
            expect(fs.existsSync(repoPath)).toBe(true)
        })
    }

    test('the seat hold serializes removal and re-reads the definition after waiting', async () => {
        let release;
        const holding = FleetManager.withSeatHome('seat', () => new Promise(resolve => {release = resolve}));
        await Promise.resolve();
        const pending = remove();
        agent.metadata.repos = [{repoSlug: 'x/extra'}];
        release();
        await holding;
        expect(await pending).toMatchObject({removed: false, reason: expect.stringMatching(/unlist/i)});
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('the one remover receives the derived path once', async () => {
        const removed = [];
        FleetManager.repoRemovalOptions = {removeDir: target => removed.push(target)};
        expect(await remove()).toEqual({removed: true, repoPath});
        expect(removed).toEqual([repoPath])
    });

    test('a failed remover keeps the current outcome row', async () => {
        FleetManager.repoRemovalOptions = {removeDir: () => {throw new Error('filesystem failure')}};
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/fully removed/i)});
        expect(retired).toEqual([]);
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('caller paths, traversal, nested protected repositories and foreign seat homes refuse', async () => {
        for (const payload of [{id: 'seat', repoSlug: '../extra'}, {id: 'seat', repoSlug: 'x/extra', repoPath: '/outside'}]) {
            await expect(FleetManager.removeRepoCheckout(payload)).rejects.toThrow()
        }
        agent.metadata.repo.repoSlug = 'x/extra/working';
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/working/i)});
        agent.metadata.repo.repoSlug = 'x/main';
        agent.seatHome = path.join(root, 'other');
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/managed home/i)});
        expect(fs.existsSync(repoPath)).toBe(true)
    });

    test('a symlinked owner directory cannot redirect the guard or deletion', async () => {
        const target = path.join(root, 'outside');
        fs.renameSync(path.join(root, 'seat', 'x'), target);
        fs.symlinkSync(target, path.join(root, 'seat', 'x'));
        let reads = 0;
        FleetManager.repoRemovalOptions = {readGit: async () => {reads++; return ''}};
        expect(await remove()).toMatchObject({removed: false, reason: expect.stringMatching(/link|path/i)});
        expect(reads).toBe(0);
        expect(fs.existsSync(path.join(target, 'extra', 'tracked.txt'))).toBe(true)
    })
});

test.describe('FleetManager prepares repositories for a live launch', () => {
    let root, agent, launch, calls, lifecycle;
    const at = '2026-10-11T01:00:00.000Z';

    test.beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prepare-repos-'));
        calls = [];
        agent = {id: 'seat', harnessType: 'codex', seatHome: path.join(root, 'seat'),
            gitName : 'Pending Name', gitEmail: 'pending@example.test',
            metadata: {repo: {repoSlug: 'x/main'}, repos: [
                {repoSlug: 'x/present', cloneUrl: 'https://github.com/x/present.git'},
                {repoSlug: 'x/new', cloneUrl: 'https://github.com/x/new.git'}
            ]}};
        launch = {pid: 123, startedAt: at, state: 'running', gitIdentity: {state: 'derived', name: 'Running Name', email: 'running@example.test'}};
        fs.mkdirSync(path.join(root, 'seat', 'x', 'present', '.git'), {recursive: true});
        lifecycle = {
            getRegistry: () => ({getDefinition: id => id === 'seat' ? structuredClone(agent) : null,
                resolveCredential: () => 'ghp_fixture_only'}),
            isRunning      : () => launch.state === 'running',
            status         : () => structuredClone(launch),
            setRepoOutcomes: (id, rows, token) => {calls.push(['publish', id, rows, token]); return true}
        };
        FleetManager.lifecycleService = lifecycle;
        FleetManager.managedRoot = root;
        FleetManager.repoPreparationOptions = {
            now      : () => at,
            cloneRepo: async (url, destination) => {
                calls.push(['clone', url, destination]);
                fs.mkdirSync(path.join(destination, '.git'), {recursive: true})
            },
            convergeGitIdentity: async args => {calls.push(['identity', args]); return {state: 'converged'}}
        };
    });

    test.afterEach(() => {
        FleetManager.lifecycleService = null;
        FleetManager.managedRoot = null;
        FleetManager.repoPreparationOptions = null;
        FleetManager.seatHomeHolds.clear();
        fs.rmSync(root, {recursive: true, force: true});
    });

    test('clones only the absent repository and gives it the captured launch identity', async () => {
        const result = await FleetManager.prepareRepos({id: 'seat'});
        expect(result).toEqual({state: 'complete', repos: [
            {repoSlug: 'x/present', state: 'prepared', via: 'prepare', at},
            {repoSlug: 'x/new', state: 'prepared', via: 'prepare', at}
        ]});
        expect(calls.filter(([kind]) => kind === 'clone')).toEqual([
            ['clone', 'https://github.com/x/new.git', path.join(root, 'seat', 'x', 'new')]
        ]);
        expect(calls.filter(([kind]) => kind === 'identity')).toEqual([
            ['identity', {repoPath: path.join(root, 'seat', 'x', 'present'), identity: {name: 'Running Name', email: 'running@example.test'}, readOnly: true}],
            ['identity', {repoPath: path.join(root, 'seat', 'x', 'new'), identity: {name: 'Running Name', email: 'running@example.test'}, readOnly: false}]
        ]);
        expect(calls.at(-1)[0]).toBe('publish');
        expect(launch.state).toBe('running');
    });

    test('unknown, stopped and identity-unavailable launches perform no filesystem work', async () => {
        expect(await FleetManager.prepareRepos({id: 'unknown'})).toBeNull();
        launch.state = 'stopped';
        expect(await FleetManager.prepareRepos({id: 'seat'})).toEqual({state: 'at-start', repos: []});
        launch.state = 'running';
        delete launch.gitIdentity;
        expect(await FleetManager.prepareRepos({id: 'seat'})).toMatchObject({state: 'identity-unavailable', repos: [], reason: expect.stringMatching(/Start/)});
        expect(calls).toEqual([]);
        expect(fs.existsSync(path.join(root, 'seat', 'x', 'new'))).toBe(false);
    });

    test('a failed repository stays a row while the next repository prepares', async () => {
        fs.rmSync(path.join(root, 'seat', 'x', 'present', '.git'), {recursive: true});
        fs.writeFileSync(path.join(root, 'seat', 'x', 'present', 'work.txt'), 'keep');
        const result = await FleetManager.prepareRepos({id: 'seat'});
        expect(result.state).toBe('complete');
        expect(result.repos[0]).toMatchObject({repoSlug: 'x/present', state: 'failed', via: 'prepare', at, reason: expect.any(String)});
        expect(result.repos[1]).toMatchObject({repoSlug: 'x/new', state: 'prepared'});
        expect(fs.readFileSync(path.join(root, 'seat', 'x', 'present', 'work.txt'), 'utf8')).toBe('keep');
    });

    test('queued preparations clone once and the second only verifies the reused identity', async () => {
        const results = await Promise.all([FleetManager.prepareRepos({id: 'seat'}), FleetManager.prepareRepos({id: 'seat'})]);
        expect(results.map(result => result.state)).toEqual(['complete', 'complete']);
        expect(calls.filter(([kind]) => kind === 'clone')).toHaveLength(1);
        expect(calls.filter(([kind, args]) => kind === 'identity' && !args.readOnly)).toHaveLength(1);
        expect(FleetManager.seatHomeHolds.size).toBe(0);
    });

    test('closed input and a mismatched seat home cannot reach the clone seam', async () => {
        for (const payload of [null, [], {}, {id: 'seat', repoPath: '/outside'}]) {
            await expect(FleetManager.prepareRepos(payload)).rejects.toThrow(/seat id/)
        }
        agent.seatHome = path.join(root, 'other-seat');
        await expect(FleetManager.prepareRepos({id: 'seat'})).rejects.toThrow(/matching managed home/);
        expect(calls).toEqual([]);
    });

    test('clone and identity errors are redacted before they become outcome rows', async () => {
        const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; // secret-scan-ok: synthetic alphabet token exercises outcome redaction
        FleetManager.repoPreparationOptions.convergeGitIdentity = async () => {throw new Error(`identity ${secret}`)};
        FleetManager.repoPreparationOptions.cloneRepo = async () => {throw new Error(`clone ${secret}`)};
        const result = await FleetManager.prepareRepos({id: 'seat'});
        expect(result.repos.map(row => row.state)).toEqual(['failed', 'failed']);
        expect(JSON.stringify(result)).not.toContain(secret);
    });

    test('retrying a clone whose identity failed cannot promote it to prepared by reuse alone', async () => {
        FleetManager.repoPreparationOptions.convergeGitIdentity = async () => ({state: 'mismatch', reason: 'the checkout holds another identity'});
        const first = await FleetManager.prepareRepos({id: 'seat'});
        expect(first.repos[1]).toMatchObject({state: 'failed'});
        const retry = await FleetManager.prepareRepos({id: 'seat'});
        expect(retry.repos[1]).toMatchObject({state: 'failed'});
        expect(calls.filter(([kind]) => kind === 'clone')).toHaveLength(1);
    });

    for (const change of ['stop', 'replace']) {
        test(`${change} during a clone cannot publish or prepare another repository`, async () => {
            agent.metadata.repos.push({repoSlug: 'x/later', cloneUrl: 'https://github.com/x/later.git'});
            const clone = FleetManager.repoPreparationOptions.cloneRepo;
            FleetManager.repoPreparationOptions.cloneRepo = async (...args) => {
                await clone(...args);
                if (change === 'stop') launch.state = 'stopped';
                else launch.pid++;
            };
            const result = await FleetManager.prepareRepos({id: 'seat'});
            expect(result.state).toBe('superseded');
            expect(calls.filter(([kind]) => kind === 'publish')).toEqual([]);
            expect(calls.filter(([kind, args]) => kind === 'identity' && !args.readOnly)).toEqual([]);
            expect(calls.filter(([kind]) => kind === 'clone')).toHaveLength(1);
            expect(fs.existsSync(path.join(root, 'seat', 'x', 'new', '.git'))).toBe(true);
            expect(fs.existsSync(path.join(root, 'seat', 'x', 'later'))).toBe(false);
        });
    }
});

/** Borrow real Start cancellation methods while isolating mutable lifecycle state per test. */
function lifecycleWithStarts(overrides = {}) {
    return Object.assign(Object.create(FleetLifecycleService), {
        pendingStarts     : new Map(),
        processes         : new Map(),
        getRegistry       : () => ({getAgent: () => null}),
        getLaunchAdmission: () => ({revocationMark: () => null, revoke: () => null}),
        adoptLeasedSeats  : () => {},
        refreshAdoptedSeat: () => {},
        ...overrides
    })
}

// FleetManager is a singleton; `lifecycleService` is a plain injectable seam (default =
// FleetLifecycleService). Each test swaps in a stub whose getRegistry() returns a recording registry
// stub, so setRepo's fleet-authority delegation + its metadata construction are proven without
// touching disk / spawning processes; afterEach resets the seam so no state leaks between tests.

test.describe('Neo.ai.services.fleet.FleetManager — fleet-authority definition-update verbs (setRepo / setAvatar)', () => {
    let calls, registryStub;

    test.beforeEach(() => {
        calls = [];

        registryStub = {
            // setRepo reads the seat's other repositories for the collision rule; none by default
            getAgent   : () => null,
            updateAgent: (id, patch) => { calls.push(['updateAgent', id, patch]); return {id, ...patch}; }
        };

        FleetManager.lifecycleService = {getRegistry: () => registryStub};
    });

    test.afterEach(() => {
        FleetManager.lifecycleService = null;
    });

    test('sets metadata.repo = {cloneUrl, repoSlug} from the single payload — the convention the provisioner honors', () => {
        const result = FleetManager.setRepo({id: 'alice', cloneUrl: 'https://github.com/x/y.git', repoSlug: 'x/y'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repo: {cloneUrl: 'https://github.com/x/y.git', repoSlug: 'x/y'}}}]]);
        expect(result.metadata.repo).toEqual({cloneUrl: 'https://github.com/x/y.git', repoSlug: 'x/y'});
    });

    test('a slug alone stores the clone URL derived from it', () => {
        FleetManager.setRepo({id: 'alice', repoSlug: 'neomjs/neo-agent-brain'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repo: {repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'}}}]]);
    });

    test('a remote naming the slug\'s repo is accepted over https, ssh and the SCP-like form, on any host', () => {
        for (const cloneUrl of ['git@gitlab.example:x/y.git', 'ssh://git@host.example:2222/x/y.git', 'https://GitHub.com/X/Y']) {
            FleetManager.setRepo({id: 'alice', repoSlug: 'x/y', cloneUrl})
        }

        expect(calls.map(([, , patch]) => patch.metadata.repo.cloneUrl)).toEqual(['git@gitlab.example:x/y.git', 'ssh://git@host.example:2222/x/y.git', 'https://GitHub.com/X/Y'])
    });

    test('no caller points a seat at a source or a path it chose: everything else is refused before the registry', () => {
        const refused = [
            {repoSlug: 'x/y', cloneUrl: 'file:///tmp/y'},                         // a local source
            {repoSlug: 'x/y', cloneUrl: '/tmp/y'},
            {repoSlug: 'x/y', cloneUrl: 'http://github.com/x/y.git'},             // no plain http
            {repoSlug: 'x/y', cloneUrl: 'https://user:token@github.com/x/y.git'}, // no embedded credentials
            {repoSlug: 'x/y', cloneUrl: 'https://github.com/x/other.git'},        // a remote for another repo
            {repoSlug: 'x/y', cloneUrl: 'https://github.com/x/y.git?ref=main'},
            {cloneUrl: 'https://github.com/x/y.git'},                             // a URL with no slug
            {repoSlug: 'x/..'},                                                   // a checkout path out of the root
            {repoSlug: '../y'},
            {repoSlug: 'x/y/z'},
            {repoSlug: 'X/Y'},                                                    // the checkout path is lowercase
            {repoSlug: 'harness/y'}                                               // the harness homes' segment
        ];

        for (const payload of refused) {
            expect(() => FleetManager.setRepo({id: 'alice', ...payload}), JSON.stringify(payload)).toThrow(/FleetManager\.setRepo/)
        }

        expect(calls, 'the registry was never touched').toEqual([])
    });

    test('a refusal names the rule, never the value it refused: a secret in the input stays out of the message', () => {
        for (const payload of [
            {repoSlug: 'x/y', cloneUrl: 'https://user:ghp_SECRET1@github.com/x/y.git'},
            {repoSlug: 'https://user:ghp_SECRET2@github.com/x/y.git'}
        ]) {
            let message = '';

            try {
                FleetManager.setRepo({id: 'alice', ...payload})
            } catch (error) {
                message = error.message
            }

            expect(message).toMatch(/^FleetManager\.setRepo: /);
            expect(message).not.toMatch(/SECRET/)
        }
    });

    test('with no coordinates sets an empty metadata.repo (a safe no-op, not a wipe of other metadata)', () => {
        FleetManager.setRepo({id: 'alice'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repo: {}}}]]);
    });

    test('forwards the registry null (unknown agent) verbatim — no partial definition invented', () => {
        registryStub.updateAgent = (id, patch) => { calls.push(['updateAgent', id, patch]); return null; };

        expect(FleetManager.setRepo({id: 'ghost', repoSlug: 'x/y'})).toBeNull();
    });

    test('setRepos stores the seat\'s other repositories as metadata.repos, each by setRepo\'s rule', () => {
        registryStub.getAgent = id => ({id, metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}});

        FleetManager.setRepos({id: 'alice', repos: [{repoSlug: 'neomjs/neo-agent-brain'}, {repoSlug: 'x/y', cloneUrl: 'git@gitlab.example:x/y.git'}]});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repos: [
            {repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'},
            {repoSlug: 'x/y',                    cloneUrl: 'git@gitlab.example:x/y.git'}
        ]}}]]);
    });

    test('setRepos refuses what setRepo refuses, a duplicate and the working repository, naming the rule, never the value', () => {
        registryStub.getAgent = id => ({id, metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}});

        for (const [repos, rule] of [
            [[{repoSlug: 'x/y', cloneUrl: 'https://user:ghp_SECRET@github.com/x/y.git'}], /the clone URL must be/],
            [[{repoSlug: 'harness/y'}],                                                  /repoSlug must be/],
            [['x/y'],                                                                    /repoSlug must be/],
            [[{repoSlug: 'x/y'}, {repoSlug: 'x/y'}],                                     /listed twice/],
            [[{repoSlug: 'neomjs/neo'}],                                                 /the working repository/]
        ]) {
            let message = '';

            try {
                FleetManager.setRepos({id: 'alice', repos})
            } catch (error) {
                message = error.message
            }

            expect(message, JSON.stringify(repos)).toMatch(/^FleetManager\.setRepos: /);
            expect(message).toMatch(rule);
            expect(message).not.toMatch(/SECRET/)
        }

        expect(() => FleetManager.setRepos({id: 'alice', repos: 'x/y'})).toThrow(/must be an array/);

        registryStub.getAgent = id => ({id, metadata: {}});
        expect(() => FleetManager.setRepos({id: 'alice', repos: [{repoSlug: 'x/y'}]})).toThrow(/no working repository/);

        expect(calls, 'the registry was never written').toEqual([])
    });

    test('a GitLab repository records its forge, may name nested groups, and must name its clone URL', () => {
        FleetManager.setRepo({id: 'alice', forge: 'gitlab', repoSlug: 'group/sub/project', cloneUrl: 'https://gitlab.example.com/group/sub/project.git'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repo: {
            cloneUrl: 'https://gitlab.example.com/group/sub/project.git', forge: 'gitlab', repoSlug: 'group/sub/project'
        }}}]]);

        for (const [payload, rule] of [
            [{forge: 'gitlab', repoSlug: 'group/project'},                                                              /needs its clone URL/],
            [{forge: 'gitlab', repoSlug: 'group/project', cloneUrl: 'https://gitlab.example.com/other/project.git'},   /the clone URL must be/],
            [{forge: 'bitbucket', repoSlug: 'x/y'},                                                                     /forge must be one of github, gitlab/],
            [{repoSlug: 'group/sub/project'},                                                                           /exactly '<owner>\/<repo>' on GitHub/],
            [{forge: 'gitlab', repoSlug: 'memory/sub/project', cloneUrl: 'git@gitlab.example.com:memory/sub/project.git'}, /repoSlug must be/],
            // the text matches the slug, but the parsed URL names another path or is no string at all
            [{forge: 'gitlab', repoSlug: 'group/sub/project', cloneUrl: 'https://gitlab.example.com?x=/group/sub/project.git'}, /plain remote string/],
            [{forge: 'gitlab', repoSlug: 'group/sub/project', cloneUrl: 'https://gitlab.example.com#x=/group/sub/project.git'}, /plain remote string/],
            [{forge: 'gitlab', repoSlug: 'group/sub/project', cloneUrl: ['https://gitlab.example.com/group/sub/project.git']}, /plain remote string/],
            [{repoSlug: 'x/y', cloneUrl: 'https://github.com/x/y.git?ref=main'},                                         /plain remote string/]
        ]) {
            expect(() => FleetManager.setRepo({id: 'alice', ...payload}), JSON.stringify(payload)).toThrow(rule)
        }

        expect(calls, 'only the valid entry was written').toHaveLength(1)
    });

    test("a seat keeps its working repository on its own forge, so its PAT reaches it", () => {
        registryStub.getAgent = id => ({
            gl    : {id, forge: 'gitlab', forgeHost: 'https://gitlab.example.com',      metadata: {}},
            gl8443: {id, forge: 'gitlab', forgeHost: 'https://gitlab.example.com:8443', metadata: {}},
            gl6   : {id, forge: 'gitlab', forgeHost: 'https://[2001:db8::1]:8443',      metadata: {}}
        })[id] ?? {id, metadata: {}};

        for (const [id, payload, rule] of [
            ['gl',     {repoSlug: 'x/y', cloneUrl: 'https://github.com/x/y.git'},                               /works on its GitLab instance/],
            ['gl',     {forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://gitlab.other.example/g/p.git'},    /must live on its GitLab instance, https:\/\/gitlab\.example\.com/],
            ['gh',     {forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://gitlab.example.com/g/p.git'},      /works on GitHub/],
            ['gl8443', {forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://gitlab.example.com:9443/g/p.git'}, /must live on its GitLab instance, https:\/\/gitlab\.example\.com:8443/], // another port
            ['gl8443', {forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://gitlab.example.com/g/p.git'},      /must live on its GitLab instance/],   // the implicit 443
            ['gl6',    {forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://[2001:db8::2]:8443/g/p.git'},     /must live on its GitLab instance/]    // another address
        ]) {
            expect(() => FleetManager.setRepo({id, ...payload}), `${id} ${JSON.stringify(payload)}`).toThrow(rule)
        }

        expect(calls, 'nothing was written').toEqual([]);

        FleetManager.setRepo({id: 'gl',     forge: 'gitlab', repoSlug: 'g/sub/p', cloneUrl: 'git@gitlab.example.com:g/sub/p.git'});
        FleetManager.setRepo({id: 'gh',     repoSlug: 'x/y'});
        FleetManager.setRepo({id: 'gl8443', forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://gitlab.example.com:8443/g/p.git'});
        FleetManager.setRepo({id: 'gl6',    forge: 'gitlab', repoSlug: 'g/p', cloneUrl: 'https://[2001:DB8::1]:8443/g/p.git'});

        expect(calls.map(([, id]) => id)).toEqual(['gl', 'gh', 'gl8443', 'gl6'])
    });

    test("a GitLab seat's repository without a clone URL is its slug on the seat's own instance, in setRepo and setRepos", () => {
        const work = forge => forge === 'gitlab'
            ? {repoSlug: 'g/work', cloneUrl: 'https://gitlab.example.com:8443/g/work.git', forge}
            : {repoSlug: 'x/work', cloneUrl: 'https://github.com/x/work.git'};

        registryStub.getAgent = id => ({
            gl: {id, forge: 'gitlab', forgeHost: 'https://gitlab.example.com:8443', metadata: {repo: work('gitlab')}},
            gh: {id, metadata: {repo: work('github')}}
        })[id];

        FleetManager.setRepo({id: 'gl', repoSlug: 'group/sub/project'});
        FleetManager.setRepos({id: 'gl', repos: [{repoSlug: 'group/tools'}, {forge: 'gitlab', repoSlug: 'group/docs'}]});
        FleetManager.setRepos({id: 'gh', repos: [{repoSlug: 'x/tools'}]});

        expect(calls).toEqual([
            ['updateAgent', 'gl', {metadata: {repo: {repoSlug: 'group/sub/project', cloneUrl: 'https://gitlab.example.com:8443/group/sub/project.git', forge: 'gitlab'}}}],
            ['updateAgent', 'gl', {metadata: {repos: [
                {repoSlug: 'group/tools', cloneUrl: 'https://gitlab.example.com:8443/group/tools.git', forge: 'gitlab'},
                {repoSlug: 'group/docs',  cloneUrl: 'https://gitlab.example.com:8443/group/docs.git',  forge: 'gitlab'}
            ]}}],
            ['updateAgent', 'gh', {metadata: {repos: [{repoSlug: 'x/tools', cloneUrl: 'https://github.com/x/tools.git'}]}}]
        ])
    });

    test('a seat\'s checkouts never share a path or nest, across forges, in setRepo and setRepos', () => {
        const working = {repoSlug: 'acme/tools', cloneUrl: 'https://github.com/acme/tools.git'};

        registryStub.getAgent = id => ({id, metadata: {repo: working}});

        for (const repos of [
            [{forge: 'gitlab', repoSlug: 'acme/tools/cli', cloneUrl: 'https://gitlab.example.com/acme/tools/cli.git'}],
            [{forge: 'gitlab', repoSlug: 'acme/tools', cloneUrl: 'https://gitlab.example.com/acme/tools.git'}],
            [{forge: 'gitlab', repoSlug: 'x/y', cloneUrl: 'https://gitlab.example.com/x/y.git'},
             {forge: 'gitlab', repoSlug: 'x/y/z', cloneUrl: 'https://gitlab.example.com/x/y/z.git'}]
        ]) {
            expect(() => FleetManager.setRepos({id: 'alice', repos}), JSON.stringify(repos)).toThrow(/share one checkout, or nest one inside the other/)
        }

        // a new working repository is checked against the others already recorded
        registryStub.getAgent = id => ({id, metadata: {repos: [{forge: 'gitlab', repoSlug: 'acme/tools/cli', cloneUrl: 'https://gitlab.example.com/acme/tools/cli.git'}]}});
        expect(() => FleetManager.setRepo({id: 'alice', repoSlug: 'acme/tools'})).toThrow(/share one checkout, or nest one inside the other/);

        expect(calls, 'nothing was written').toEqual([]);

        // a sibling that only shares a name prefix is no collision
        registryStub.getAgent = id => ({id, metadata: {repo: working}});
        FleetManager.setRepos({id: 'alice', repos: [{forge: 'gitlab', repoSlug: 'acme/tools-cli', cloneUrl: 'https://gitlab.example.com/acme/tools-cli.git'}]});

        expect(calls).toHaveLength(1)
    });

    test('setRepos with an empty list clears the facet, and an unknown agent is null', () => {
        registryStub.getAgent = id => id === 'alice' ? {id, metadata: {}} : null;

        FleetManager.setRepos({id: 'alice', repos: []});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {repos: []}}]]);
        expect(FleetManager.setRepos({id: 'ghost', repos: []})).toBeNull();
    });

    test('setAvatar sets metadata.avatarUrl from the single payload (sibling fleet-authority verb)', () => {
        const result = FleetManager.setAvatar({id: 'alice', avatarUrl: 'https://cdn/x.png'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {avatarUrl: 'https://cdn/x.png'}}]]);
        expect(result.metadata.avatarUrl).toBe('https://cdn/x.png');
    });

    test('setAvatar with no avatarUrl sends an empty metadata patch (safe no-op, not a wipe)', () => {
        FleetManager.setAvatar({id: 'alice'});

        expect(calls).toEqual([['updateAgent', 'alice', {metadata: {}}]]);
    });

    test('adoptAgent / releaseAgent write launch ownership through the registry\'s one write — never a metadata patch', () => {
        registryStub.setLaunchOwner = (id, owner) => { calls.push(['setLaunchOwner', id, owner]); return {id, launchOwner: owner}; };

        expect(FleetManager.adoptAgent({id: 'alice'}).launchOwner).toBe('fleet');
        expect(FleetManager.releaseAgent({id: 'alice'}).launchOwner).toBe('external');
        expect(calls).toEqual([['setLaunchOwner', 'alice', 'fleet'], ['setLaunchOwner', 'alice', 'external']]);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — fleetRuntimeStatus (roster × lifecycle status)', () => {
    test.afterEach(() => {
        FleetManager.lifecycleService = null;
    });

    test('composes the roster with per-agent lifecycle status — every registered agent gets a row', () => {
        const registryStub = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => id === 'alice'
                ? {id, state: 'running', running: true,  pid: 4242, startedAt: '2026-07-04T00:00:00Z', exitCode: null}
                : {id, state: 'stopped', running: false, pid: null, startedAt: null,                    exitCode: null}
        };

        expect(FleetManager.fleetRuntimeStatus()).toEqual([
            {agentId: 'alice', state: 'running', running: true, confidence: 'observed', source: 'fleet:runtimeStatus'},
            {
                agentId   : 'bob',
                state     : 'unmanaged',
                running   : false,
                confidence: 'none',
                reason    : 'no fleet process record: this agent runs outside fleet supervision',
                source    : 'fleet:runtimeStatus'
            }
        ]);
    });

    test('a launch\'s per-repository outcome rides its runtime row, and a status without one adds nothing', () => {
        const
            registryStub = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]},
            repos        = [{repoSlug: 'neomjs/missing', state: 'failed', reason: 'ensureAgentRepo: clone failed'}];

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => id === 'alice'
                ? {id, state: 'running', running: true, pid: 4242, startedAt: '2026-10-01T20:00:00Z', exitCode: null, repos}
                : {id, state: 'running', running: true, pid: 4343, startedAt: '2026-10-01T20:00:00Z', exitCode: null, repos: null}
        };

        const [alice, bob] = FleetManager.fleetRuntimeStatus();

        expect(alice.repos).toEqual(repos);
        expect(Object.hasOwn(bob, 'repos')).toBe(false)
    });

    test('a Start\'s dependency rows reach the cockpit row through the real lifecycle: live while it installs, final after, launched or not', () => {
        const
            registryStub = {listAgents: () => [{id: 'ada', launchOwner: 'fleet'}, {id: 'grace', launchOwner: 'fleet'}]},
            lifecycle    = lifecycleWithStarts({
                attemptDependencies: new Map(),
                gitIdentities      : new Map(),
                seatModels         : new Map(),
                getRegistry        : () => registryStub,
                getLaunchAdmission : () => ({revocationMark: () => null, revoke: () => null, holds: () => false}),
                harnessSettingsFor : () => null
            }),
            cockpit      = () => createFleetCockpitStatus({agents: registryStub.listAgents(), runtimeStatus: FleetManager.fleetRuntimeStatus()})
                .rows.map(row => row.dependencyOutcomes),
            canceled     = [{repoSlug: 'neomjs/neo', state: 'canceled', reason: 'stopped during the install'}, {repoSlug: 'neomjs/neo-agent-brain', state: 'installed'}];

        FleetManager.lifecycleService = lifecycle;

        expect(cockpit()).toEqual([null, null]);

        const attempt = lifecycle.beginStart('ada');

        lifecycle.setPendingDependencies('ada', attempt, [{repoSlug: 'neomjs/neo', state: 'installing'}]);
        expect(cockpit()).toEqual([[{repoSlug: 'neomjs/neo', state: 'installing'}], null]);

        // a Stop ends the attempt before any launch; its final rows stay readable
        lifecycle.setPendingDependencies('ada', attempt, canceled);
        lifecycle.finishStart('ada', attempt);
        expect(cockpit()).toEqual([canceled, null]);
    });

    test('where a desktop seat\'s session opened rides its runtime row, and a status without one adds nothing', () => {
        const
            registryStub  = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]},
            sessionFolder = {state: 'pending', expected: '/agents/alice/neomjs/neo'};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => id === 'alice'
                ? {id, state: 'running', running: true, pid: 4242, startedAt: '2026-10-03T19:00:00Z', exitCode: null, sessionFolder}
                : {id, state: 'running', running: true, pid: 4343, startedAt: '2026-10-03T19:00:00Z', exitCode: null, sessionFolder: null}
        };

        const [alice, bob] = FleetManager.fleetRuntimeStatus();

        expect(alice.sessionFolder).toEqual(sessionFolder);
        expect(Object.hasOwn(bob, 'sessionFolder')).toBe(false)
    });

    test('a GUI seat\'s windowPlacement rides its runtime row when present, including macOS Accessibility refusal reasons, and a status without one adds nothing (#1301)', () => {
        const
            registryStub    = {listAgents: () => [{id: 'julia'}, {id: 'ada'}]},
            windowPlacement = {
                state    : 'refused',
                reason   : 'osascript is not allowed assistive access (-25211)',
                requested: {x: 2056, y: 30, width: 788, height: 1056},
                observed : null,
                at       : '2026-10-26T15:00:00.000Z'
            };

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            : id => id === 'julia'
                ? {id, state: 'running', running: true, pid: 4242, startedAt: '2026-10-26T15:00:00Z', exitCode: null, windowPlacement}
                : {id, state: 'running', running: true, pid: 4343, startedAt: '2026-10-26T15:00:00Z', exitCode: null, windowPlacement: null}
        };

        const [julia, ada] = FleetManager.fleetRuntimeStatus();

        expect(julia.windowPlacement).toEqual(windowPlacement);
        expect(Object.hasOwn(ada, 'windowPlacement')).toBe(false)
    });

    test('a GUI seat\'s windowTarget rides its runtime row when present (even while stopped) and window-target verbs delegate cleanly', async () => {
        const
            registryStub = {listAgents: () => [{id: 'maryam'}, {id: 'ada'}]},
            windowTarget = {displayId: '69734406', rect: {x: 2056, y: 25, width: 960, height: 1067}, setAt: '2026-12-26T09:00:00.000Z'},
            calls        = [];

        FleetManager.lifecycleService = {
            getRegistry          : () => registryStub,
            harnessSettingsFor   : () => null,
            status               : id => id === 'maryam'
                ? {id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null, windowTarget}
                : {id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null, windowTarget: null},
            listHostDisplays     : async () => { calls.push(['listHostDisplays']); return {supported: true, displays: []} },
            getSeatWindowState   : async p => { calls.push(['getSeatWindowState', p]); return {agentId: p.agentId, supported: true, displays: [], target: windowTarget, lastCaptured: null, windowPlacement: null} },
            setSeatWindowTarget  : async p => { calls.push(['setSeatWindowTarget', p]); return {status: 'accepted', target: windowTarget} },
            adoptSeatWindowTarget: async p => { calls.push(['adoptSeatWindowTarget', p]); return {status: 'adopted', target: windowTarget} },
            applySeatWindowTarget: async p => { calls.push(['applySeatWindowTarget', p]); return {state: 'applied', source: 'target', rect: windowTarget.rect, target: windowTarget} }
        };

        const [maryam, ada] = FleetManager.fleetRuntimeStatus();

        expect(maryam.windowTarget).toEqual(windowTarget);
        expect(Object.hasOwn(ada, 'windowTarget')).toBe(false);

        expect(await FleetManager.listHostDisplays()).toEqual({supported: true, displays: []});
        expect(await FleetManager.getSeatWindowState({agentId: 'maryam'})).toMatchObject({agentId: 'maryam', target: windowTarget});
        expect(await FleetManager.setSeatWindowTarget({agentId: 'maryam', target: {displayId: '69734406', rect: windowTarget.rect}})).toEqual({status: 'accepted', target: windowTarget});
        expect(await FleetManager.adoptSeatWindowTarget({agentId: 'maryam'})).toEqual({status: 'adopted', target: windowTarget});
        expect(await FleetManager.applySeatWindowTarget({agentId: 'maryam'})).toMatchObject({state: 'applied', source: 'target'});
        expect(calls).toEqual([
            ['listHostDisplays'],
            ['getSeatWindowState', {agentId: 'maryam'}],
            ['setSeatWindowTarget', {agentId: 'maryam', target: {displayId: '69734406', rect: windowTarget.rect}}],
            ['adoptSeatWindowTarget', {agentId: 'maryam'}],
            ['applySeatWindowTarget', {agentId: 'maryam'}]
        ])
    });

    test('why a seat exited without a Stop rides its runtime row when present', () => {
        const
            registryStub = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]},
            exitReason   = {state: 'harness-update', exitedAt: '2026-10-15T12:26:13.450Z', logPath: '/tmp/main.log', matchedLine: '2026-10-15 14:26:13 [info] beforeQuitForUpdate'};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            : id => id === 'alice'
                ? {id, state: 'stopped', running: false, pid: null, startedAt: '2026-10-15T10:00:00Z', exitCode: 0, exitedAt: '2026-10-15T12:26:13.450Z', exitReason}
                : {id, state: 'stopped', running: false, pid: null, startedAt: '2026-10-15T10:00:00Z', exitCode: 0, exitedAt: '2026-10-15T12:26:13.450Z', exitReason: null}
        };

        const [alice, bob] = FleetManager.fleetRuntimeStatus();

        expect(alice.exitReason).toEqual(exitReason);
        expect(Object.hasOwn(bob, 'exitReason')).toBe(false)
    });

    test('unresolved helper cleanup and its failureReason ride the runtime row when present (#1074)', () => {
        const
            registryStub  = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]},
            failureReason = 'Codex Desktop helper cleanup failed: ambiguous profile-owned process identity (pid 4242); refusing cleanup.';

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            : id => id === 'alice'
                ? {id, state: 'failed', running: false, pid: null, startedAt: '2026-10-15T10:00:00Z', exitCode: 0, exitedAt: '2026-10-15T12:26:13.450Z', cleanupUnresolved: true, failureReason}
                : {id, state: 'stopped', running: false, pid: null, startedAt: '2026-10-15T10:00:00Z', exitCode: 0, exitedAt: '2026-10-15T12:26:13.450Z', cleanupUnresolved: false, failureReason: null}
        };

        const [alice, bob] = FleetManager.fleetRuntimeStatus();

        expect(alice).toMatchObject({state: 'failed', cleanupUnresolved: true, failureReason});
        expect(Object.hasOwn(bob, 'cleanupUnresolved')).toBe(false);
        expect(Object.hasOwn(bob, 'failureReason')).toBe(false);
    });

    test('the Git identity a seat\'s last start resolved rides its runtime row, a refused start\'s included', () => {
        const
            registryStub = {listAgents: () => [{id: 'alice'}, {id: 'bob'}, {id: 'carol'}]},
            derived      = {state: 'derived', source: 'verified-primary', name: 'Alice', email: 'alice@example.test'};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({
                alice: {id, state: 'running', running: true, pid: 4242, startedAt: '2026-10-03T20:00:00Z', exitCode: null, gitIdentity: derived},
                bob  : {id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null, gitIdentity: {state: 'missing', name: 'Bob'}},
                carol: {id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null, gitIdentity: null}
            })[id]
        };

        const [alice, bob, carol] = FleetManager.fleetRuntimeStatus();

        expect(alice.gitIdentity).toEqual(derived);
        expect(bob.gitIdentity).toEqual({state: 'missing', name: 'Bob'});
        expect(Object.hasOwn(carol, 'gitIdentity')).toBe(false)
    });

    test('a Desktop seat\'s launch admission rides its runtime row and reaches the cockpit row; a seat without one adds nothing', () => {
        const
            registryStub = {listAgents: () => [{id: 'ada', harnessType: 'claude-desktop'}, {id: 'sophie', harnessType: 'codex-desktop'}]},
            stale        = {state: 'stale', reason: 'issuer-replaced', generation: null, since: null, servers: [], recent: []};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            : id => ({id, state: 'running', running: true, pid: 4242, startedAt: '2026-10-07T08:00:00Z', exitCode: null,
                launchAdmission: id === 'ada' ? stale : null})
        };

        const
            runtime       = FleetManager.fleetRuntimeStatus(),
            [ada, sophie] = runtime,
            rows          = createFleetCockpitStatus({agents: registryStub.listAgents(), runtimeStatus: runtime}).rows;

        expect(ada.launchAdmission).toEqual(stale);
        expect(Object.hasOwn(sophie, 'launchAdmission')).toBe(false);
        expect(rows.map(row => row.launchAdmission)).toEqual([stale, null])
    });

    test('what a Codex seat\'s config is set to rides its runtime row; a seat with nothing to read back adds nothing', () => {
        const
            registryStub = {listAgents: () => [{id: 'sophie', harnessType: 'codex-desktop'}, {id: 'ada', harnessType: 'claude-desktop'}]},
            configured   = {model: 'gpt-6-astra', reasoningEffort: 'ultra'};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: agent => agent.id === 'sophie' ? configured : null,
            status            : id => ({id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null})
        };

        const [sophie, ada] = FleetManager.fleetRuntimeStatus();

        expect(sophie.harnessSettings, 'a stopped seat reads back too').toEqual(configured);
        expect(Object.hasOwn(ada, 'harnessSettings')).toBe(false)
    });

    test('runtime rows keep the original Start separate from the package selected for the next Start', () => {
        const original  = {id: 'a'.repeat(64), pin: 'held'};
        const installed = {id: 'b'.repeat(64), directory: '/unrecorded-runtime/' + 'b'.repeat(64),
            payloadDigest: 'c'.repeat(64), identity: ['product', 'brain', 'engine', 'electron']};
        FleetManager.lifecycleService = {
            installedRuntime  : {generation: installed},
            getRegistry       : () => ({listAgents: () => [{id: 'alice'}, {id: 'bob'}]}),
            harnessSettingsFor: () => null,
            status            : id => ({id, state: id === 'alice' ? 'running' : 'stopped', running: id === 'alice',
                runtimeGeneration: id === 'alice' ? original : null})
        };
        const rows = FleetManager.fleetRuntimeStatus();
        expect(rows[0].runtimeGeneration).toEqual(original);
        expect(rows.map(row => row.nextRuntimeGeneration)).toEqual([installed, installed].map(value =>
            ({id: value.id, payloadDigest: value.payloadDigest, identity: value.identity})));
        expect(rows[0].nextRuntimeGeneration.identity).not.toBe(installed.identity);
        expect(rows[0].installedGeneration).toMatchObject({state: 'unknown', id: null});
        expect(rows[1]).not.toHaveProperty('runtimeGeneration');
        FleetManager.lifecycleService.installedRuntime = null;
        expect(FleetManager.fleetRuntimeStatus().every(row => !Object.hasOwn(row, 'installedGeneration'))).toBe(true);
    });

    test('an agent the fleet never launched reports unmanaged, NOT stopped — never-launched is not stopped (#17305)', () => {
        // The incident: nine external-harness seats rendered `benched / offline` because `status()`
        // answers `stopped` for an agent it holds no record of — a sound lifecycle default, an
        // invented verdict once republished as fleet truth. The row must still EXIST (the roster
        // guarantee is about row existence), it just may not assert a session state.
        const registryStub = {listAgents: () => [{id: 'grace'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null})
        };

        const [row] = FleetManager.fleetRuntimeStatus();

        expect(row.state).toBe('unmanaged');
        expect(row.state).not.toBe('stopped');
        // Absence of signal, never a verdict: no confidence is claimed, and the cause travels with
        // the fact because downstream normalization is forbidden from inventing one.
        expect(row.confidence).toBe('none');
        expect(row.reason).toBe('no fleet process record: this agent runs outside fleet supervision');
    });

    test('a tracked-but-stopped agent reads observed (a process record backs it) — state never invented', () => {
        const registryStub = {listAgents: () => [{id: 'alice'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({id, state: 'stopped', running: false, pid: null, startedAt: '2026-07-04T00:00:00Z', exitCode: 1})
        };

        expect(FleetManager.fleetRuntimeStatus()).toEqual([
            {agentId: 'alice', state: 'stopped', running: false, confidence: 'observed', source: 'fleet:runtimeStatus'}
        ]);
    });

    test('a fleet-launched seat with no process record reads stopped, labelled inferred — an external one stays unmanaged', () => {
        const registryStub = {listAgents: () => [{id: 'cockpit', launchOwner: 'fleet'}, {id: 'grace', launchOwner: 'external'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({id, state: 'stopped', running: false, pid: null, startedAt: null, exitCode: null})
        };

        expect(FleetManager.fleetRuntimeStatus()).toEqual([{
            agentId   : 'cockpit',
            state     : 'stopped',
            running   : false,
            confidence: 'inferred',
            reason    : 'no fleet process record: this fleet is the seat\'s only launcher, so it is stopped',
            source    : 'fleet:runtimeStatus'
        }, {
            agentId   : 'grace',
            state     : 'unmanaged',
            running   : false,
            confidence: 'none',
            reason    : 'no fleet process record: this agent runs outside fleet supervision',
            source    : 'fleet:runtimeStatus'
        }]);
    });

    test('a process record wins over the inference: a fleet-launched seat that ran reads observed', () => {
        const registryStub = {listAgents: () => [{id: 'cockpit', launchOwner: 'fleet'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({id, state: 'running', running: true, pid: 4242, startedAt: '2026-09-19T00:00:00Z', exitCode: null})
        };

        expect(FleetManager.fleetRuntimeStatus()).toEqual([
            {agentId: 'cockpit', state: 'running', running: true, confidence: 'observed', source: 'fleet:runtimeStatus'}
        ]);
    });

    test('an installed-capability refusal surfaces as observed unavailable with a safe reason', () => {
        const registryStub = {listAgents: () => [{id: 'desktop'}]};

        FleetManager.lifecycleService = {
            getRegistry       : () => registryStub,
            harnessSettingsFor: () => null,
            status            :id => ({
                id,
                state        : 'unavailable',
                running      : false,
                pid          : null,
                startedAt    : null,
                exitCode     : null,
                failureReason: 'updater-disable-predicate-missing'
            })
        };

        expect(FleetManager.fleetRuntimeStatus()).toEqual([{
            agentId      : 'desktop',
            state        : 'unavailable',
            running      : false,
            confidence   : 'observed',
            source       : 'fleet:runtimeStatus',
            failureReason: 'updater-disable-predicate-missing'
        }]);
    });
});

test.describe('FleetManager exact installed-runtime restart', () => {
    let root, directory, receiptFile, receipt, next, calls;
    test.beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-runtime-restart-')));
        directory = path.join(root, 'runtime');
        const installed = path.join(root, 'Installed.app'), rollback = path.join(root, 'Rollback'), parked = path.join(root, 'Parked');
        receipt = {electronVersion: '43.5.0', owners: Object.fromEntries(['product', 'brain', 'engine'].map((name, i) =>
            [name, {revision: String(i + 1).repeat(40)}]))};
        receiptFile = path.join(installed, PACKAGE_RECEIPT_PATH);
        fs.mkdirSync(path.dirname(receiptFile), {recursive: true});
        fs.mkdirSync(directory, {mode: 0o700});
        fs.writeFileSync(receiptFile, JSON.stringify(receipt));
        const identity = runtimeGenerationIdentity(receipt);
        next = {...identity, directory: path.join(directory, identity.id), payloadDigest: 'd'.repeat(64)};
        fs.writeFileSync(path.join(directory, PACKAGE_SLOTS_RECORD), JSON.stringify({version: 1, directory,
            completionId : '12345678-1234-4234-8234-123456789abc', completedAt: '2026-10-15T13:00:00Z',
            selectedPaths: [installed, rollback, parked], slots: [{path: installed, exists: true, receipt},
                {path: rollback, exists: false, receipt: null}, {path: parked, exists: false, receipt: null}]}), {mode: 0o600});
        calls = [];
        FleetManager.lifecycleService = lifecycleWithStarts({installedRuntime: {generation: next},
            getRegistry: () => ({getAgent: () => null}),
            stop       : async () => { calls.push('stop'); return {cleanupUnresolved: false} }
        });
        FleetManager.managedRoot = '/managed/root';
        FleetManager.provisionAndStartFn = async () => { calls.push('start'); return {runtimeGeneration: next.id} };
    });
    test.afterEach(() => {
        FleetManager.lifecycleService = null;
        FleetManager.managedRoot = null;
        FleetManager.provisionAndStartFn = null;
        fs.rmSync(root, {recursive: true, force: true});
    });
    test('an exact installed and next-Start match uses the existing Stop then provisioned Start', async () => {
        await expect(FleetManager.restartAgent('seat', {expectedRuntimeGeneration: next.id})).resolves.toEqual({runtimeGeneration: next.id});
        expect(calls).toEqual(['stop', 'start']);
    });
    test('a changed displayed identity refuses before Stop', async () => {
        await expect(FleetManager.restartAgent('seat', {expectedRuntimeGeneration: 'f'.repeat(64)})).rejects.toMatchObject({code: 'runtime-target-changed'});
        expect(calls).toEqual([]);
    });
    test('an incumbent selecting another runtime and an unverified installed slot each refuse before Stop', async () => {
        FleetManager.lifecycleService.installedRuntime.generation = {...next, id: 'f'.repeat(64)};
        await expect(FleetManager.restartAgent('seat', {expectedRuntimeGeneration: next.id})).rejects.toMatchObject({code: 'runtime-target-changed'});
        FleetManager.lifecycleService.installedRuntime.generation = next;
        fs.unlinkSync(path.join(directory, PACKAGE_SLOTS_RECORD));
        await expect(FleetManager.restartAgent('seat', {expectedRuntimeGeneration: next.id})).rejects.toMatchObject({code: 'runtime-target-changed'});
        expect(calls).toEqual([]);
    });
    test('a target changing while Stop settles never starts a different generation', async () => {
        FleetManager.lifecycleService.stop = async () => {
            calls.push('stop');
            fs.writeFileSync(receiptFile, JSON.stringify({...receipt, changed: true}));
            return {cleanupUnresolved: false};
        };
        await expect(FleetManager.restartAgent('seat', {expectedRuntimeGeneration: next.id})).rejects.toMatchObject({code: 'runtime-target-changed'});
        expect(calls).toEqual(['stop']);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — Codex Desktop cleanup failure gates', () => {
    let calls, registryStub;

    test.beforeEach(() => {
        calls = [];
        registryStub = {
            getAgent   : () => null,
            removeAgent: id => { calls.push(['removeAgent', id]); return {success: true, id}; }
        };

        FleetManager.lifecycleService = lifecycleWithStarts({
            getRegistry: () => registryStub,
            stop       : async id => ({success: false, id, state: 'failed', cleanupUnresolved: true})
        });
        FleetManager.managedRoot        = '/managed/root';
        FleetManager.provisionAndStartFn = async options => {
            calls.push(['start', options.agentId]);
            return {id: options.agentId, state: 'running'};
        };
    });

    test.afterEach(() => {
        FleetManager.lifecycleService   = null;
        FleetManager.managedRoot        = null;
        FleetManager.provisionAndStartFn = null;
    });

    test('restart refuses to spawn over ambiguous residual helpers', async () => {
        await expect(FleetManager.restartAgent('desktop')).rejects.toThrow(/cleanup failed.*refusing to spawn/);

        expect(calls).toEqual([]);
    });

    test('remove refuses to deregister the owner of ambiguous residual helpers', async () => {
        await expect(FleetManager.removeAgent('desktop')).rejects.toThrow(/cleanup failed.*refusing to deregister/);

        expect(calls).toEqual([]);
    });

    test('ordinary failed harnesses retain the legacy restart and removal recovery paths', async () => {
        FleetManager.lifecycleService.stop = async id => ({success: false, id, state: 'failed', cleanupUnresolved: false});

        await expect(FleetManager.restartAgent('cli')).resolves.toMatchObject({id: 'cli', state: 'running'});
        await expect(FleetManager.removeAgent('cli')).resolves.toEqual({success: true, id: 'cli'});

        expect(calls).toEqual([['start', 'cli'], ['removeAgent', 'cli']]);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — an explicit release is start authority', () => {
    let calls, definitions;

    test.beforeEach(() => {
        calls       = [];
        definitions = {
            adopted : {id: 'adopted',  launchOwner: 'fleet',    launchOwnerSince: '2026-09-19T17:00:00.000Z'},
            default : {id: 'default',  launchOwner: 'external'},
            released: {id: 'released', launchOwner: 'external', launchOwnerSince: '2026-09-19T17:05:00.000Z'}
        };

        FleetManager.lifecycleService = lifecycleWithStarts({
            getRegistry: () => ({getAgent: id => definitions[id] ?? null}),
            stop       : async id => { calls.push(['stop', id]); return {success: true, id, state: 'stopped'}; }
        });
        FleetManager.managedRoot         = '/managed/root';
        FleetManager.provisionAndStartFn = async options => {
            calls.push(['start', options.agentId]);
            return {id: options.agentId, state: 'running'};
        };
    });

    test.afterEach(() => {
        FleetManager.lifecycleService    = null;
        FleetManager.managedRoot         = null;
        FleetManager.provisionAndStartFn = null;
    });

    test('a released seat is refused in the registry\'s words, before anything is spawned', async () => {
        await expect(FleetManager.startAgent('released'))
            .rejects.toThrow("FleetManager.startAgent: agent 'released' was released to its own harness: adopt it to start it here.");

        expect(calls).toEqual([]);
    });

    test('a restart of a released seat is refused before the stop, so it never ends half done', async () => {
        await expect(FleetManager.restartAgent('released')).rejects.toThrow(/FleetManager\.restartAgent: agent 'released' was released/);

        expect(calls).toEqual([]);
    });

    test('a managed Start reads the launch admission mark before it waits for the seat, and hands it to the provisioned start', async () => {
        let mark = 3;

        const marks = [];

        FleetManager.lifecycleService.getLaunchAdmission = () => ({revocationMark: id => id === 'adopted' ? mark : -1});
        FleetManager.provisionAndStartFn = async options => { marks.push(options.admissionMark); return {id: options.agentId, state: 'running'} };

        const started = FleetManager.startAgent('adopted');

        // a Stop asked for while the Start waits for the seat's home
        mark = 4;
        await started;

        expect(marks).toEqual([3])
    });

    test('a seat with no ownership act, an adopted seat, and an id the registry does not know start as before', async () => {
        await FleetManager.startAgent('default');
        await FleetManager.restartAgent('adopted');
        await FleetManager.startAgent('ghost');

        expect(calls).toEqual([['start', 'default'], ['stop', 'adopted'], ['start', 'adopted'], ['start', 'ghost']]);
    });

    test('a seat CREATED external — the roster pilot\'s row — is refused by the real registry before anything is spawned, and an adoption lifts it', async () => {
        const
            tmpDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fleet-manager-born-')),
            priorDataDir = FleetRegistryService.dataDir;

        try {
            FleetRegistryService.dataDir = tmpDir;
            FleetRegistryService.defineAgent({githubUsername: 'born-external', harnessType: 'codex', credential: 'ghp_fixture_only', launchOwner: 'external'});
            FleetManager.lifecycleService = lifecycleWithStarts({
                getRegistry: () => FleetRegistryService,
                stop       : async id => { calls.push(['stop', id]); return {success: true, id, state: 'stopped'}; }
            });

            await expect(FleetManager.startAgent('born-external'))
                .rejects.toThrow("FleetManager.startAgent: agent 'born-external' was released to its own harness: adopt it to start it here.");
            expect(calls).toEqual([]);

            FleetRegistryService.setLaunchOwner('born-external', 'fleet');
            await FleetManager.startAgent('born-external');
            expect(calls).toEqual([['start', 'born-external']])
        } finally {
            // The registry is a singleton: hand its root back before the directory goes, or
            // `ensureLoaded` keeps serving this arm's row to a later case from a deleted root.
            FleetRegistryService.dataDir = priorDataDir;
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }

        expect(FleetRegistryService.getAgent('born-external'), 'a fresh read on the restored root no longer sees the row').toBeNull()
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — a benched identity is start authority (#885)', () => {
    const rows = {
        '@neo-kimi-iris': {identity: '@neo-kimi-iris', state: 'benched', reason: null, signals: {participationStatus: 'operator_benched', statusReason: 'the flatrate ended', participationSince: '2026-08-17T00:00:00.000Z'}},
        '@neo-gpt'      : {identity: '@neo-gpt',       state: 'idle',    reason: null, signals: {participationStatus: 'active'}}
    };

    let calls, readPresence;

    test.beforeEach(() => {
        calls        = [];
        readPresence = async () => ({agents: Object.values(rows)});

        const definitions = {
            iris: {id: 'iris', githubUsername: 'neo-kimi-iris'},
            gpt : {id: 'gpt',  githubUsername: 'neo-gpt'}
        };

        FleetManager.lifecycleService = lifecycleWithStarts({
            getRegistry: () => ({getAgent: id => definitions[id] ?? null}),
            stop       : async id => { calls.push(['stop', id]); return {success: true, id, state: 'stopped'}; }
        });
        FleetManager.managedRoot          = '/managed/root';
        FleetManager.presenceStateOptions = {readPresence: () => readPresence()};
        FleetManager.provisionAndStartFn  = async options => {
            calls.push(['start', options.agentId, await options.readParticipation()]);
            return {id: options.agentId, state: 'running'};
        };
    });

    test.afterEach(() => {
        FleetManager.lifecycleService     = null;
        FleetManager.managedRoot          = null;
        FleetManager.presenceStateOptions = null;
        FleetManager.provisionAndStartFn  = null;
    });

    test('a benched seat is refused in the operator\'s words before anything runs, a restart before its stop', async () => {
        await expect(FleetManager.startAgent('iris'))
            .rejects.toThrow("FleetManager.startAgent: agent 'iris' was benched by the operator on 2026-08-17: the flatrate ended.");
        await expect(FleetManager.restartAgent('iris')).rejects.toThrow(/FleetManager\.restartAgent: agent 'iris' was benched by the operator/);

        expect(calls).toEqual([]);
    });

    test('an active seat starts and hands the spawn its own re-read; an unread participation is no refusal', async () => {
        await FleetManager.startAgent('gpt');
        expect(calls).toEqual([['start', 'gpt', {status: 'active', reason: null, since: null}]]);

        readPresence = async () => { throw new Error('plane unreachable') };
        await FleetManager.startAgent('iris');
        expect(calls[1]).toEqual(['start', 'iris', null]);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — fleetWakeStatus (roster × wake observation)', () => {
    test.afterEach(() => {
        FleetManager.lifecycleService = null;
        FleetManager.wakeStateOptions = null;
    });

    test('composes the roster with the injected wake truth sources — every registered agent gets a taxonomy row', async () => {
        FleetManager.lifecycleService = {getRegistry: () => ({listAgents: () => [{id: 'alice'}, {id: 'bob'}]})};
        FleetManager.wakeStateOptions = {
            resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()}),
            resolveSubscriptionState       : agent => agent.id === 'alice' ? 'active' : 'none'
        };

        const {capability, states} = await FleetManager.fleetWakeStatus();

        expect(capability).toMatchObject({state: 'wired', confidence: 'observed'});
        expect(states).toEqual([
            {agentId: 'alice', wake: 'on',  confidence: 'observed', source: 'fleet:wakeState'},
            {agentId: 'bob',   wake: 'off', confidence: 'observed', source: 'fleet:wakeState'}
        ]);
    });

    test('with no injected options every row is honestly unknown under a degraded/none capability — never invented', async () => {
        FleetManager.lifecycleService = {getRegistry: () => ({listAgents: () => [{id: 'alice'}]})};

        const {capability, states} = await FleetManager.fleetWakeStatus();

        expect(capability).toMatchObject({state: 'degraded', confidence: 'none'});
        expect(states).toEqual([{
            agentId   : 'alice',
            wake      : 'unknown',
            confidence: 'none',
            source    : 'fleet:wakeState',
            reason    : 'subscription read path unavailable'
        }]);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — fleetThrottleStatus (roster × throttle observation)', () => {
    test.afterEach(() => {
        FleetManager.lifecycleService     = null;
        FleetManager.throttleStateOptions = null;
    });

    test('composes the roster with an injected throttle truth source — the watchdog flip-target', async () => {
        FleetManager.lifecycleService     = {getRegistry: () => ({listAgents: () => [{id: 'alice'}, {id: 'bob'}]})};
        FleetManager.throttleStateOptions = {
            resolveThrottleState: agent => agent.id === 'alice' ? 'rate-limited' : 'none'
        };

        const {capability, states} = await FleetManager.fleetThrottleStatus();

        expect(capability).toMatchObject({state: 'wired', confidence: 'observed'});
        expect(states).toEqual([
            {agentId: 'alice', throttle: 'rate-limited', confidence: 'observed', source: 'fleet:throttleState'},
            {agentId: 'bob',   throttle: 'none',         confidence: 'observed', source: 'fleet:throttleState'}
        ]);
    });

    test('with no injected options every row is honestly unknown under degraded/none — the documented platform truth', async () => {
        FleetManager.lifecycleService = {getRegistry: () => ({listAgents: () => [{id: 'alice'}]})};

        const {capability, states} = await FleetManager.fleetThrottleStatus();

        expect(capability).toMatchObject({state: 'degraded', confidence: 'none'});
        expect(states).toEqual([{
            agentId   : 'alice',
            throttle  : 'unknown',
            confidence: 'none',
            source    : 'fleet:throttleState',
            reason    : 'no throttle truth source exists yet: watchdog-signals producer not landed'
        }]);
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — fleetSeatModelCatalog (what Configuration offers to declare)', () => {
    const SEAT = {id: 'sophie', githubUsername: 'sophie', harnessType: 'codex-desktop'};

    test.afterEach(() => {
        FleetManager.lifecycleService    = null;
        FleetManager.managedRoot         = null;
        FleetManager.modelCatalogFn      = null;
        FleetManager.provisionAndStartFn = null;
        FleetManager.wakeArmFn           = null;
    });

    const lifecycle = ({running = false, kept = null} = {}) => lifecycleWithStarts({
        getRegistry    : () => ({getDefinition: id => (id === 'sophie' ? SEAT : null), getAgent: () => null}),
        getInstanceRoot: () => '/agents',
        isRunning      : () => running,
        seatCatalogOf  : () => kept
    });

    test('a stopped seat is read fresh, through the read Start runs', async () => {
        const calls = [], answer = {state: 'complete', models: [{id: 'gpt-6-astra'}], reason: null};

        FleetManager.lifecycleService = lifecycle();
        FleetManager.modelCatalogFn   = async args => { calls.push(args); return answer };

        expect(await FleetManager.fleetSeatModelCatalog({id: 'sophie'})).toEqual(answer);
        expect(calls.map(({agent, instanceRoot}) => [agent.id, instanceRoot])).toEqual([['sophie', '/agents']]);
    });

    test('a running seat answers what its last start read, never a second app-server beside its own', async () => {
        const kept = {state: 'complete', models: [], reason: null, observedAt: '2026-10-04T20:00:00.000Z'};

        FleetManager.lifecycleService = lifecycle({running: true, kept});
        FleetManager.modelCatalogFn   = async () => { throw new Error('must not read') };

        expect(await FleetManager.fleetSeatModelCatalog({id: 'sophie'})).toEqual(kept);

        FleetManager.lifecycleService = lifecycle({running: true});
        expect((await FleetManager.fleetSeatModelCatalog({id: 'sophie'})).reason).toBe('the seat has run since before this Fleet started, so its catalog is read at its next start');
    });

    test('reads and a start take one seat\'s home one at a time: a running check never admits a second app-server', async () => {
        const
            seat    = {running: false},
            entered = [],
            gates   = [],
            gate    = () => new Promise(release => gates.push(release)),
            open    = async (count) => {
                await expect.poll(() => entered.length).toBe(count);
                gates.shift()()
            };

        FleetManager.lifecycleService    = Object.assign(lifecycle({kept: {state: 'complete', models: [], reason: null, observedAt: 'at the start'}}), {isRunning: () => seat.running});
        FleetManager.managedRoot         = '/managed';
        FleetManager.wakeArmFn           = async () => null;
        FleetManager.modelCatalogFn      = async () => { entered.push('read'); await gate(); return {state: 'complete', models: [], reason: null} };
        FleetManager.provisionAndStartFn = async () => { entered.push('start'); await gate(); seat.running = true; return {state: 'running'} };

        const
            first  = FleetManager.fleetSeatModelCatalog({id: 'sophie'}),
            second = FleetManager.fleetSeatModelCatalog({id: 'sophie'}),
            start  = FleetManager.startAgent('sophie'),
            third  = FleetManager.fleetSeatModelCatalog({id: 'sophie'});

        await open(1);
        await first;
        expect(entered, 'the second read waited for the first').toEqual(['read', 'read']);
        await open(2);
        await second;
        await open(3);
        await start;

        // the read queued behind the start finds the seat running, and answers what its start kept
        expect(await third).toMatchObject({observedAt: 'at the start'});
        expect(entered).toEqual(['read', 'read', 'start']);
    });

    test('an operation that fails releases the seat\'s home', async () => {
        FleetManager.lifecycleService = lifecycle();
        FleetManager.managedRoot      = '/managed';
        FleetManager.provisionAndStartFn = async () => { throw new Error('startAgentProvisioned: refused') };
        FleetManager.modelCatalogFn   = async () => ({state: 'complete', models: [], reason: null});

        await expect(FleetManager.startAgent('sophie')).rejects.toThrow('refused');
        expect((await FleetManager.fleetSeatModelCatalog({id: 'sophie'})).state).toBe('complete');
        expect(FleetManager.seatHomeHolds.size).toBe(0);
    });

    test('an unknown seat, or a read that throws, answers its state and reason — never a refusal', async () => {
        FleetManager.lifecycleService = lifecycle();
        expect(await FleetManager.fleetSeatModelCatalog({id: 'nobody'})).toEqual({state: 'unavailable', models: [], reason: "no agent 'nobody' is registered"});

        FleetManager.modelCatalogFn = async () => { throw new Error('spawn EACCES') };
        expect(await FleetManager.fleetSeatModelCatalog({id: 'sophie'})).toMatchObject({state: 'unavailable', models: [], reason: expect.stringContaining('the catalog read failed')});
    });
});

test.describe('FleetManager native wake canary', () => {
    test.afterEach(() => {
        FleetManager.lifecycleService = null; FleetManager.wakeStateOptions = null;
        FleetManager.wakeArmFn = null; FleetManager.rotationArmFn = null; FleetManager.planeBase = null;
        FleetManager.provisionAndStartFn = null; FleetManager.managedRoot = null; FleetManager.seatHomeHolds.clear();
    });

    test('a Codex send proves the artifact from the original live Start after a host restart, and detects subsequent changes', async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wake-send-custody-')));
        try {
            const sealed  = await sealRuntimeGeneration(root,{revision:'a',artifactConsumer:'consumer'});
            const runtime = {...runtimeGenerationPin(await readRuntimeGenerationRecord({directory:sealed.directory})),pin:'held'};
            const config  = {agentId:'fixture',family:'codex-desktop',instanceHome:path.join(root,'seat'),appBundle:'/app',
                hookNodePath:path.join(sealed.artifactRoot,'Contents/MacOS/Neo Harness'),
                hookModulePath:path.join(sealed.artifactRoot,'Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs')};
            const status = {id:'fixture',pid:42,startedAt:'start',running:true,instanceHome:config.instanceHome,
                harnessGeneration:{generationId:'vendor'},runtimeGeneration:runtime,launchCommand:'/app/bin'};
            const record = {cwd:root,pidStartedAt:'birth',runtimeStart:{id:'original'}};
            FleetManager.lifecycleService = lifecycleWithStarts({
                status:() => status, processes:new Map([['fixture',record]]), probeSeat:() => 'live',
                matchesRuntimeStart:(candidate,original) => candidate === record && original === record.runtimeStart,
                harnessGenerationsOf:() => [{id:'vendor',binaryPath:'/app/bin',appBundle:'/app'}]
            });
            FleetManager.wakeStateOptions = {wakeReceiverManifestPath:path.join(root,'manifest'),wakeReceiverStateDir:root};
            const resident = {pid:42,startedAt:'birth',workspaceRoot:root};
            const verify   = (route = config) => FleetManager.verifyCodexWakeRoute(route,resident);
            expect(await verify()).toBe(true);
            expect(await verify({...config,hookNodePath:sealed.executable})).toBe(false);
            expect(await FleetManager.verifyCodexWakeRoute(config,{...resident,pid:43})).toBe(false);
            const dependency = path.join(path.dirname(config.hookModulePath),'fleetPrimarySessionWake.mjs');
            fs.chmodSync(dependency,0o644);
            fs.writeFileSync(dependency,'modified');
            fs.chmodSync(dependency,0o444);
            expect(await verify()).toBe(false);
            status.runtimeGeneration = {...runtime,pin:'unknown'};
            await expect(verify()).rejects.toThrow()
        } finally { await removeSealed(root) }
    });

    test('version-free host launcher rides primarySession through FleetManager arming and verifyCodexWakeRoute, failing closed on tamper', async () => {
        const root         = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-wake-launcher-')));
        const brainDir     = path.join(root, 'brain');
        const runtimeDir   = path.join(brainDir, 'runtime');
        const hooksDir     = path.join(brainDir, 'hooks');
        const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
        try {
            const
                instanceHome = path.join(root, 'fixture', 'harness', 'codex-desktop'),
                home         = path.join(instanceHome, 'codex-home'),
                workspace    = path.join(root, 'fixture', 'org', 'repo'),
                stateDir     = path.join(root, 'state'),
                manifestPath = path.join(root, 'routes.json');

            for (const dir of [home, workspace, stateDir, runtimeDir, hooksDir]) {
                fs.mkdirSync(dir, {recursive: true, mode: 0o700})
            }
            fs.writeFileSync(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
            fs.writeFileSync(manifestPath, JSON.stringify({routes: {}}), {mode: 0o600});

            const sealed  = await sealRuntimeGeneration(runtimeDir, {revision: 'a', codexWake: true});
            const runtime = {...runtimeGenerationPin(await readRuntimeGenerationRecord({directory: sealed.directory})), pin: 'held'};
            const hookMod = path.join(sealed.runtimeRoot, 'ai/daemons/wake/codexWakeHook.mjs');
            const agent   = {
                id      : 'fixture', harnessType: 'codex-desktop', launchOwner: 'fleet',
                seatHome: path.join(root, 'fixture'), metadata: {repo: {repoSlug: 'org/repo'}}
            };
            const status = {
                id: 'fixture', running: true, state: 'running', pid: 42, startedAt: 'birth',
                instanceHome, launchCommand: '/app/bin', harnessGeneration: {generationId: 'g'},
                runtimeGeneration: runtime
            };
            const start  = {id: 'verified-original'};
            const record = {cwd: workspace, pidStartedAt: 'birth', runtimeStart: start};
            const routes = [];

            expect((await prepareFleetNativeWake({
                agent, instanceHome, workspaceRoot: workspace, manifestPath, stateDir,
                nodePath: sealed.executable, hookModulePath: hookMod, launcherPath
            })).state).toBe('prepared');

            const hookFile = path.join(home, 'hooks.json');
            const before   = fs.readFileSync(hookFile, 'utf8');
            expect(before).toContain(`'${launcherPath}' wake --manifest `);

            FleetManager.lifecycleService = lifecycleWithStarts({
                getInstanceRoot     : () => root,
                getRegistry         : () => ({getAgent: () => agent}),
                isRunning           : () => true,
                status              : () => ({...status, runtimeGeneration: {...status.runtimeGeneration}}),
                processes           : new Map([['fixture', record]]),
                harnessGenerationsOf: () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app'}],
                matchesRuntimeStart : (candidate, original) => candidate === record && original === start,
                probeSeat           : () => 'live'
            });
            FleetManager.managedRoot = root;
            FleetManager.wakeStateOptions = {
                wakeReceiverBase    : 'http://127.0.0.1:3199', wakeReceiverManifestPath: manifestPath,
                wakeReceiverStateDir: stateDir
            };
            FleetManager.provisionAndStartFn = async () => status;
            FleetManager.wakeArmFn = async input => { routes.push(input.primarySession); return {state: 'ready'} };
            FleetManager.rotationArmFn = async () => null;

            const result = await FleetManager.startAgent('fixture');
            expect(result.nativeWakePreparation.state).toBe('prepared');
            expect(routes).toHaveLength(1);
            expect(routes[0]).toMatchObject({hookNodePath: sealed.executable, hookModulePath: hookMod, hookLauncherPath: launcherPath});
            expect(fs.readFileSync(hookFile, 'utf8')).toBe(before);

            const resident = {pid: 42, startedAt: 'birth', workspaceRoot: workspace};
            expect(await FleetManager.verifyCodexWakeRoute(routes[0], resident)).toBe(true);
            expect(await FleetManager.verifyCodexWakeRoute({...routes[0], hookLauncherPath: undefined}, resident)).toBe(false);

            // Tampering the host launcher after arming causes verifyCodexWakeRoute to fail closed.
            fs.chmodSync(launcherPath, 0o700);
            expect(await FleetManager.verifyCodexWakeRoute(routes[0], resident)).toBe(false)
        } finally {
            try { fs.chmodSync(hooksDir, 0o700) } catch {}
            try { fs.chmodSync(launcherPath, 0o600) } catch {}
            await removeSealed(root)
        }
    });

    test('normal re-arm of a verified surviving Codex seat prepares and publishes its retained A hook', async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-wake-survivor-')));
        let retained, vintage, incompatible;

        try {
            const
                instanceHome = path.join(root, 'fixture', 'harness', 'codex-desktop'),
                home         = path.join(instanceHome, 'codex-home'),
                workspace    = path.join(root, 'fixture', 'org', 'repo'),
                stateDir     = path.join(root, 'state'),
                manifestPath = path.join(root, 'routes.json'),
                generations  = path.join(root, 'generations');

            for (const dir of [home, workspace, stateDir, generations]) {
                fs.mkdirSync(dir, {recursive: true, mode: 0o700})
            }
            fs.writeFileSync(manifestPath, JSON.stringify({routes: {}}), {mode: 0o600});
            retained = await sealRuntimeGeneration(generations, {revision: 'a', codexWake: true});

            const
                runtime        = {...runtimeGenerationPin(await readRuntimeGenerationRecord({directory: retained.directory})), pin: 'held'},
                hookModulePath = path.join(retained.runtimeRoot, 'ai/daemons/wake/codexWakeHook.mjs'),
                agent          = {
                    id      : 'fixture', harnessType: 'codex-desktop', launchOwner: 'fleet',
                    seatHome: path.join(root, 'fixture'), metadata: {repo: {repoSlug: 'org/repo'}}
                },
                status = {
                    id: 'fixture', running: true, state: 'running', pid: 42, startedAt: 'birth',
                    instanceHome, launchCommand: '/app/bin', harnessGeneration: {generationId: 'g'},
                    runtimeGeneration: runtime
                },
                start  = {id: 'verified-original'},
                record = {cwd: workspace, runtimeStart: start},
                routes = [],
                hookFile = path.join(home, 'hooks.json'),
                trustFile = path.join(home, 'config.toml');

            fs.writeFileSync(trustFile, 'trusted_hash = "unchanged"\n');
            const initial = await prepareFleetNativeWake({
                agent, instanceHome, workspaceRoot: workspace, manifestPath, stateDir,
                nodePath: retained.executable, hookModulePath
            });
            expect(initial.state).toBe('prepared');

            const before = fs.readFileSync(hookFile), trust = fs.readFileSync(trustFile);

            FleetManager.lifecycleService = lifecycleWithStarts({
                getInstanceRoot     : () => root,
                getRegistry         : () => ({getAgent: () => agent}),
                isRunning           : () => true,
                status              : () => ({...status, runtimeGeneration: {...status.runtimeGeneration}}),
                processes           : new Map([['fixture', record]]),
                harnessGenerationsOf: () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app'}],
                matchesRuntimeStart : (candidate, original) => candidate === record && original === start,
                probeSeat           : () => 'live'
            });
            FleetManager.managedRoot = root;
            FleetManager.wakeStateOptions = {
                wakeReceiverBase    : 'http://127.0.0.1:3199', wakeReceiverManifestPath: manifestPath,
                wakeReceiverStateDir: stateDir
            };
            FleetManager.provisionAndStartFn = async () => status;
            FleetManager.wakeArmFn = async input => {
                routes.push(input.primarySession);
                return {state: 'ready'}
            };
            FleetManager.rotationArmFn = async () => null;

            const result = await FleetManager.startAgent('fixture');
            expect(result.nativeWakePreparation.state).toBe('prepared');
            expect(routes).toHaveLength(1);
            expect(routes[0]).toMatchObject({hookNodePath: retained.executable, hookModulePath});
            expect(fs.readFileSync(hookFile)).toEqual(before);
            expect(fs.readFileSync(trustFile)).toEqual(trust);

            routes.length = 0;
            const replaced = await FleetManager.armSeatWake('fixture', status, undefined, {
                verifyRuntime: async options => {
                    const verified = await readRuntimeGeneration(options);
                    FleetManager.lifecycleService.processes.set('fixture', {...record});
                    return verified
                }
            });
            expect(replaced.wakeRoute.state).toBe('unarmed');
            expect(routes).toEqual([]);
            FleetManager.lifecycleService.processes.set('fixture', record);

            const changedPin = await FleetManager.armSeatWake('fixture', status, undefined, {
                verifyRuntime: async options => {
                    const verified = await readRuntimeGeneration(options);
                    status.runtimeGeneration = {...runtime, payloadDigest: 'f'.repeat(64)};
                    return verified
                }
            });
            expect(changedPin.wakeRoute.state).toBe('unarmed');
            expect(routes).toEqual([]);
            status.runtimeGeneration = runtime;

            FleetManager.lifecycleService.probeSeat = () => 'stale';
            routes.length = 0;
            const stale = await FleetManager.startAgent('fixture');
            expect(stale.nativeWakePreparation.state).toBe('refused');
            expect(routes).toEqual([]);

            let probes = 0;
            FleetManager.lifecycleService.probeSeat = () => ++probes === 1 ? 'live' : 'stale';
            const changedDuringSelection = await FleetManager.startAgent('fixture');
            expect(changedDuringSelection.nativeWakePreparation.state).toBe('refused');
            expect(routes).toEqual([]);
            expect(fs.readFileSync(hookFile)).toEqual(before);

            FleetManager.lifecycleService.probeSeat = () => 'live';
            runtime.pin = 'unknown';
            routes.length = 0;
            const refused = await FleetManager.startAgent('fixture');
            expect(refused.nativeWakePreparation.state).toBe('refused');
            expect(routes).toEqual([]);
            expect(fs.readFileSync(hookFile)).toEqual(before);

            // A separate migration records the current host; reconciliation must not restore A.
            runtime.pin = 'held';
            const migration = await prepareFleetNativeWake({agent, instanceHome, workspaceRoot: workspace, manifestPath, stateDir});
            expect(migration.state).toBe('prepared');
            const migrated = fs.readFileSync(hookFile);
            expect(migrated).not.toEqual(before);
            routes.length = 0;

            const afterMigration = await FleetManager.startAgent('fixture');
            expect(afterMigration.nativeWakePreparation).toMatchObject({state: 'prepared', trust: 'unverified'});
            expect(routes).toHaveLength(1);
            expect(routes[0].hookNodePath).toBe(process.execPath);
            expect(fs.readFileSync(hookFile)).toEqual(migrated);
            expect(fs.readFileSync(trustFile)).toEqual(trust);

            // A sealed fixture models an older package with a hook but no protocol declaration.
            vintage = await sealRuntimeGeneration(generations, {revision: 'b', codexWake: true, codexWire: null});
            expect(fs.existsSync(path.join(vintage.runtimeRoot, 'ai/daemons/wake/codexWakeProtocol.json'))).toBe(false);
            incompatible = await sealRuntimeGeneration(generations, {
                revision: 'c', codexWake: true, codexWire: 'neo-codex-primary-wake-v2'
            });

            for (const candidate of [vintage, incompatible]) {
                const candidateHook  = path.join(candidate.runtimeRoot, 'ai/daemons/wake/codexWakeHook.mjs');
                const candidateSetup = await prepareFleetNativeWake({
                    agent, instanceHome, workspaceRoot: workspace, manifestPath, stateDir,
                    nodePath: candidate.executable, hookModulePath: candidateHook
                });
                expect(candidateSetup.state).toBe('prepared');
                expect(fs.existsSync(candidateHook)).toBe(true);
                const setupReceipt = JSON.parse(fs.readFileSync(path.join(stateDir, 'native-wake-preparation', 'fixture.json'), 'utf8'));
                expect(setupReceipt).toMatchObject({nodePath: candidate.executable, modulePath: candidateHook});
                expect(candidate.executable).not.toBe(process.execPath);
                const candidateBytes = fs.readFileSync(hookFile);
                status.runtimeGeneration = {...runtimeGenerationPin(await readRuntimeGenerationRecord({directory: candidate.directory})), pin: 'held'};
                routes.length = 0;

                const unsupported = await FleetManager.startAgent('fixture');
                expect(unsupported.nativeWakePreparation).toMatchObject({
                    state   : 'refused', reason: 'codex-wake-compatibility-unproven',
                    nextStep: expect.stringContaining('next planned managed Start')
                });
                expect(unsupported.wakeRoute.state).toBe('unarmed');
                expect(routes).toEqual([]);
                expect(fs.readFileSync(hookFile)).toEqual(candidateBytes);
                expect(fs.readFileSync(trustFile)).toEqual(trust)
            }
        } finally {
            if (incompatible) await removeSealed(incompatible.directory);
            if (vintage) await removeSealed(vintage.directory);
            if (retained) await removeSealed(retained.directory);
            fs.rmSync(root, {recursive: true, force: true})
        }
    });
    test('opted-in running Codex seat arms only its exact admitted generation', async () => {
        const
            root          = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-arm-current-'))),
            stateDir      = path.join(root, 'state'),
            manifestPath  = path.join(root, 'routes.json'),
            instanceHome  = path.join(root, 'seat-a', 'harness', 'codex-desktop'),
            workspaceRoot = path.join(root, 'work');

        fs.mkdirSync(path.join(instanceHome, 'codex-home'), {recursive: true});
        fs.mkdirSync(workspaceRoot);
        fs.mkdirSync(stateDir, {mode: 0o700});
        fs.writeFileSync(manifestPath, '{}', {mode: 0o600});

        try {
            const
                agent  = {id: 'seat-a', harnessType: 'codex-desktop'},
                status = {
                    id               : 'seat-a', running: true, pid: 42, startedAt: 'start', instanceHome,
                    launchCommand    : '/generation/Codex.app/Contents/MacOS/ChatGPT',
                    harnessGeneration: {generationId: 'gen'}
                },
                lifecycle = {
                    getRegistry         : () => ({getDefinition: () => agent}),
                    status              : () => status,
                    processes           : new Map([['seat-a', {cwd: workspaceRoot}]]),
                    probeSeat           : () => 'live',
                    harnessGenerationsOf: () => [{id: 'gen', binaryPath: status.launchCommand, appBundle: '/generation/Codex.app'}]
                },
                calls = [];

            expect((await prepareFleetNativeWake({agent, instanceHome, workspaceRoot, manifestPath, stateDir})).state).toBe('prepared');
            FleetManager.lifecycleService = lifecycle;
            FleetManager.wakeStateOptions = {
                wakeReceiverManifestPath: manifestPath, wakeReceiverStateDir: stateDir
            };
            FleetManager.wakeArmFn = async input => {
                calls.push(input);
                return {state: 'ready'}
            };
            const rotCalls = [];
            FleetManager.rotationArmFn = async input => { rotCalls.push(input); return null };

            await FleetManager.armSeatWake('seat-a', status);
            expect(rotCalls[0].primarySession).toBeNull();
            expect(calls[0].primarySession).toEqual({
                instanceHome  : status.instanceHome, appBundle: '/generation/Codex.app',
                agentId       : 'seat-a', family: 'codex-desktop', hookNodePath: process.execPath,
                hookModulePath: expect.stringContaining('/ai/daemons/wake/codexWakeHook.mjs')
            });
            delete FleetManager.wakeStateOptions.wakeReceiverStateDir;
            expect((await FleetManager.armSeatWake('seat-a', status)).wakeRoute.state).toBe('ready');
            expect(calls[1].primarySession).toBeNull();
            FleetManager.wakeStateOptions.wakeReceiverStateDir = stateDir;
            status.harnessGeneration.generationId = 'wrong';
            expect((await FleetManager.armSeatWake('seat-a', status)).wakeRoute.state).toBe('unarmed');
            expect(calls).toHaveLength(2)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });
    for (const running of [false, true]) {
        test(`default Start prepares and arms native delivery for a ${running ? 'running' : 'fresh'} Codex seat without enrollment (#1735)`, async () => {
            const
                root         = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-stage-current-'))),
                workspace    = path.join(root, 'fixture', 'org', 'repo'),
                stateDir     = path.join(root, 'state'),
                manifestPath = path.join(root, 'routes.json'),
                agent        = {
                    id      : 'fixture', harnessType: 'codex-desktop', launchOwner: 'fleet',
                    seatHome: path.join(root, 'fixture'), metadata: {repo: {repoSlug: 'org/repo'}}
                },
                status = {
                    id           : 'fixture', running: true, pid: 42, startedAt: 'birth',
                    instanceHome : path.join(root, 'fixture', 'harness', 'codex-desktop'),
                    launchCommand: '/app/bin', harnessGeneration: {generationId: 'g'}
                },
                calls = [];

            fs.mkdirSync(path.join(status.instanceHome, 'codex-home'), {recursive: true});
            fs.mkdirSync(workspace, {recursive: true});
            fs.mkdirSync(stateDir, {mode: 0o700});
            fs.writeFileSync(manifestPath, '{}', {mode: 0o600});

            try {
                const lifecycle = lifecycleWithStarts({
                    getInstanceRoot     : () => root,
                    getRegistry         : () => ({getAgent: () => agent, getDefinition: () => agent}),
                    probeSeat           : () => 'live',
                    isRunning           : () => running,
                    status              : () => status,
                    processes           : new Map([['fixture', {cwd: workspace}]]),
                    harnessGenerationsOf: () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app'}]
                });

                FleetManager.lifecycleService = lifecycle;
                FleetManager.managedRoot = root;
                FleetManager.wakeStateOptions = {
                    wakeReceiverBase        : 'http://127.0.0.1:3199',
                    wakeReceiverManifestPath: manifestPath,
                    wakeReceiverStateDir    : stateDir,
                    prepareFleetNativeWake  : async input => {
                        calls.push(['prepare', input]);
                        return prepareFleetNativeWake(input)
                    }
                };
                FleetManager.provisionAndStartFn = async ({prepareNativeWake}) => ({
                    ...status,
                    ...(!running ? {
                        nativeWakePreparation: await prepareNativeWake({
                            agent, instanceHome: status.instanceHome, workspaceRoot: workspace
                        })
                    } : {})
                });
                FleetManager.wakeArmFn = async input => {
                    calls.push(['arm', input.primarySession]);
                    return {state: 'ready', adapter: 'primary-session'}
                };
                FleetManager.rotationArmFn = async () => null;

                expect(await FleetManager.startAgent('fixture')).toMatchObject({nativeWakePreparation: {state: 'prepared'}});
                if (!running) {
                    const hookPath     = path.join(status.instanceHome, 'codex-home', 'hooks.json');
                    const preparedHook = JSON.parse(fs.readFileSync(hookPath, 'utf8'));
                    expect(preparedHook.hooks.UserPromptSubmit[0].hooks[0].command).toContain(process.execPath)
                }
                expect(calls.map(entry => entry[0])).toEqual(['prepare', 'arm']);
                expect(calls[1][1]).toMatchObject({agentId: 'fixture', family: 'codex-desktop'});
                expect(fs.existsSync(path.join(root, 'primary-session-seats'))).toBe(false);
                calls.length = 0;

                const activated = await FleetManager.startAgent('fixture', {activateNativeWake: true, expectedStartedAt: 'birth'});
                if (running) {
                    expect(activated).toMatchObject({nativeWakePreparation: {state: 'prepared'}});
                    expect(calls.map(entry => entry[0])).toEqual(['prepare', 'arm']);
                    expect(calls[1][1]).toMatchObject({agentId: 'fixture', family: 'codex-desktop'})
                } else {
                    expect(activated).toMatchObject({nativeWakePreparation: {state: 'refused', reason: 'running-seat-changed'}});
                    expect(calls).toEqual([])
                }
            } finally {
                fs.rmSync(root, {recursive: true, force: true})
            }
        })
    }
    test('ordinary Start of a managed Antigravity seat prepares shared sidecar by default and stays unarmed on refusal (#1735)', async () => {
        const agent = {
            id      : 'fixture', harnessType: 'antigravity', launchOwner: 'fleet',
            seatHome: '/managed/fixture', metadata: {repo: {repoSlug: 'org/repo'}}
        };
        const status = {id: agent.id, state: 'running', running: true, pid: 42, startedAt: 'birth',
            instanceHome: '/managed/fixture/harness/antigravity', launchCommand: '/app/bin', harnessGeneration: {generationId: 'g'}};
        const calls = [];
        FleetManager.managedRoot = '/managed';
        FleetManager.lifecycleService = lifecycleWithStarts({
            getInstanceRoot     : () => '/managed',
            getRegistry         : () => ({getAgent: () => agent}),
            isRunning           : () => false, status: () => status,
            processes           : new Map([['fixture', {cwd: '/managed/fixture/org/repo'}]]),
            harnessGenerationsOf: () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app/Antigravity.app'}]
        });
        let prepResult = {state: 'refused', reason: 'preparation-failed'};
        FleetManager.wakeStateOptions = {
            wakeReceiverBase      : 'http://127.0.0.1:3199', wakeReceiverManifestPath: '/receiver/routes.json',
            wakeReceiverStateDir  : '/receiver/state',
            prepareFleetNativeWake: async input => { calls.push(input.allowSharedConfig); return prepResult }
        };
        FleetManager.provisionAndStartFn = async ({prepareNativeWake}) => {
            expect(typeof prepareNativeWake).toBe('function');
            return {...status, nativeWakePreparation: await prepareNativeWake({agent, instanceHome: status.instanceHome, workspaceRoot: '/managed/fixture/org/repo'})}
        };
        FleetManager.wakeArmFn = async () => { calls.push('arm'); return {state: 'ready'} };
        FleetManager.rotationArmFn = async () => null;

        const refused = await FleetManager.startAgent(agent.id);
        expect(calls).toEqual([true]);
        expect(refused).toMatchObject({
            nativeWakePreparation: {state: 'refused', reason: 'preparation-failed'},
            wakeRoute            : {state: 'unarmed', adapter: 'primary-session'}
        });
    });

    test('preparation refusal on Start keeps wakeRoute unarmed on primary-session without calling wakeArmFn (#1735)', async () => {
        const agent = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:'/managed/fixture',metadata:{repo:{repoSlug:'org/repo'}}}, calls = [];
        FleetManager.lifecycleService = lifecycleWithStarts({getInstanceRoot:() => '/managed',getRegistry:() => ({getAgent:() => agent}), isRunning:() => false,
            status:() => ({id:'fixture',running:true,pid:42,startedAt:'birth'})});
        FleetManager.managedRoot = '/managed';
        FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199', wakeReceiverManifestPath:'/receiver/routes.json',
            wakeReceiverStateDir:'/receiver/state',
            prepareFleetNativeWake:async () => { calls.push('prepare'); return {state:'refused',reason:'preparation-failed'} }};
        FleetManager.provisionAndStartFn = async ({prepareNativeWake}) => ({
            id                   : 'fixture', running: true, pid: 42, startedAt: 'birth',
            nativeWakePreparation: await prepareNativeWake({agent, instanceHome: '/managed/fixture/harness/codex-desktop', workspaceRoot: '/managed/fixture/org/repo'})
        });
        FleetManager.wakeArmFn = async () => { calls.push('arm'); return {state:'ready'} };
        expect(await FleetManager.startAgent('fixture')).toMatchObject({
            nativeWakePreparation: {state:'refused', reason:'preparation-failed'},
            wakeRoute            : {state:'unarmed', adapter:'primary-session', reason: expect.stringContaining('remains unarmed')}
        });
        expect(calls).toEqual(['prepare']);

        // A running seat that already holds a published ready route keeps being woken on refusal:
        // preserve the ready route and say so instead of claiming it remains unarmed.
        const runningStatus = {
            id               : 'fixture', running: true, pid: 42, startedAt: 'birth',
            instanceHome     : '/managed/fixture/harness/codex-desktop', launchCommand: '/app/bin',
            harnessGeneration: {generationId: 'g'},
            wakeRoute        : {state: 'ready', adapter: 'primary-session', subscriptionId: 'WAKE_SUB:live-native'}
        };
        FleetManager.lifecycleService = lifecycleWithStarts({
            getInstanceRoot     : () => '/managed',
            getRegistry         : () => ({getAgent: () => agent}),
            isRunning           : () => true,
            status              : () => runningStatus,
            processes           : new Map([['fixture', {cwd: '/managed/fixture/org/repo'}]]),
            harnessGenerationsOf: () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app'}]
        });
        const preserved = await FleetManager.startAgent('fixture');
        expect(preserved).toMatchObject({
            nativeWakePreparation: {state: 'refused'},
            wakeRoute            : {state: 'ready', adapter: 'primary-session', subscriptionId: 'WAKE_SUB:live-native', reason: expect.stringContaining('existing route was preserved')}
        })
    });

    test('setup capability is advertised only for the verified running managed generation and declared receiver', () => {
        const agent  = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:'/managed/fixture',metadata:{repo:{repoSlug:'org/repo'}}},
              status = {state:'running',running:true,pid:42,startedAt:'2026-11-15T00:00:00.000Z',
                  instanceHome:'/managed/fixture/harness/codex-desktop',launchCommand:'/app/bin',harnessGeneration:{generationId:'g'}};
        const lifecycle = {getInstanceRoot:() => '/managed',getRegistry:() => ({listAgents:() => [agent]}),status:() => status,
            processes:new Map([['fixture',{cwd:'/managed/fixture/org/repo'}]]), harnessSettingsFor:() => null,
            harnessGenerationsOf:() => [{id:'g',binaryPath:'/app/bin',appBundle:'/app'}]};
        FleetManager.lifecycleService = lifecycle; FleetManager.managedRoot = '/managed'; FleetManager.planeBase = 'https://plane.example';
        FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199', wakeReceiverManifestPath:'/receiver/routes.json', wakeReceiverStateDir:'/receiver/state'};
        expect(FleetManager.fleetRuntimeStatus()[0].nativeWakeSetup).toEqual({expectedStartedAt:status.startedAt});
        status.harnessGeneration.generationId = 'wrong';
        expect(FleetManager.fleetRuntimeStatus()[0].nativeWakeSetup).toBeUndefined();
        status.harnessGeneration.generationId = 'g';
        FleetManager.wakeStateOptions.wakeReceiverStateDir = null;
        expect(FleetManager.fleetRuntimeStatus()[0].nativeWakeSetup).toBeUndefined();
        FleetManager.wakeStateOptions.wakeReceiverStateDir = '/receiver/state';
        agent.launchOwner = 'external';
        expect(FleetManager.fleetRuntimeStatus()[0].nativeWakeSetup).toBeUndefined()
    });

    test('explicit setup cannot spawn a stopped or unsupported seat, or replace a route after preparation fails', async () => {
        const agent   = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:'/managed/fixture',metadata:{repo:{repoSlug:'org/repo'}}}, calls = [];
        const status  = {id:'fixture',running:true,pid:42,startedAt:'birth',instanceHome:'/managed/fixture/harness/codex-desktop',launchCommand:'/app/bin',harnessGeneration:{generationId:'g'}};
        let   running = false;
        FleetManager.lifecycleService = lifecycleWithStarts({getInstanceRoot:() => '/managed',getRegistry:() => ({getAgent:() => agent}), isRunning:() => running,
            status:() => ({...status,running}),probeSeat:()=> 'live',processes:new Map([['fixture',{cwd:'/managed/fixture/org/repo'}]]),
            harnessGenerationsOf:() => [{id:'g',binaryPath:'/app/bin',appBundle:'/app'}]});
        FleetManager.managedRoot = '/managed';
        FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199',wakeReceiverManifestPath:'/receiver/routes.json',
            wakeReceiverStateDir:'/receiver/state',
            prepareFleetNativeWake:async () => ({state:'refused',reason:'preparation-failed'})};
        FleetManager.provisionAndStartFn = async () => { calls.push('spawn'); return status };
        FleetManager.wakeArmFn = async () => { calls.push('arm'); return {state:'ready'} };
        expect(await FleetManager.startAgent('fixture',{activateNativeWake:true,expectedStartedAt:'birth'})).toMatchObject({nativeWakePreparation:{reason:'running-seat-changed'}});
        running = true; agent.harnessType = 'claude-desktop';
        expect(await FleetManager.startAgent('fixture',{activateNativeWake:true,expectedStartedAt:'birth'})).toMatchObject({nativeWakePreparation:{reason:'unsupported-seat'}});
        agent.harnessType = 'codex-desktop';
        expect(await FleetManager.startAgent('fixture',{activateNativeWake:true,expectedStartedAt:'birth'})).toMatchObject({nativeWakePreparation:{reason:'preparation-failed'}});
        expect(calls).toEqual([])
    });

    test('running Start stages and arms only the selected private Codex home natively without enrollment (#1735)', async () => {
        const root         = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-native-start-'))),
              instanceHome = path.join(root,'fixture','harness','codex-desktop'), home = path.join(instanceHome,'codex-home'),
              other        = path.join(root,'other'), workspace = path.join(root,'fixture','org','repo'), stateDir = path.join(root,'state'),
              manifestPath = path.join(root,'routes.json'), agent = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:path.join(root,'fixture'),metadata:{repo:{repoSlug:'org/repo'}}},
              startedAt    = '2026-11-15T00:00:00.000Z',
              status       = {id:'fixture',running:true,state:'running',pid:42,startedAt,instanceHome,launchCommand:'/app/bin',harnessGeneration:{generationId:'g'}}, calls = [];
        try {
            for (const dir of [home,other,workspace,stateDir]) fs.mkdirSync(dir,{recursive:true,mode:0o700});
            fs.writeFileSync(manifestPath,JSON.stringify({schemaVersion:1,routes:{}}),{mode:0o600});
            const hookFile = path.join(home,'hooks.json'), configFile = path.join(home,'config.toml');
            fs.writeFileSync(hookFile,JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'foreign'}]}]}}));
            fs.writeFileSync(configFile,'trusted_hash = "keep"\n');
            const trustBefore = fs.readFileSync(configFile,'utf8');
            FleetManager.lifecycleService = lifecycleWithStarts({getInstanceRoot:() => root,getRegistry:() => ({getAgent:() => agent}),isRunning:() => true,
                status:() => status,probeSeat:()=> 'live',processes:new Map([['fixture',{cwd:workspace}]]),
                harnessGenerationsOf:() => [{id:'g',binaryPath:'/app/bin',appBundle:'/app'}]});
            FleetManager.managedRoot = root;
            FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199',wakeReceiverManifestPath:manifestPath,wakeReceiverStateDir:stateDir};
            FleetManager.provisionAndStartFn = async options => { calls.push('provision'); return startAgentProvisioned(options) };
            FleetManager.wakeArmFn = async input => { calls.push(input.primarySession ? 'native' : 'legacy'); return {state:'ready'} };
            FleetManager.rotationArmFn = async () => null;
            expect(await FleetManager.startAgent('fixture')).toMatchObject({nativeWakePreparation:{state:'prepared',trust:'unverified'}});
            expect(calls).toEqual(['provision','native']);
            expect(JSON.parse(fs.readFileSync(hookFile,'utf8')).hooks.Stop[0].hooks[0].command).toBe('foreign');
            expect(fs.existsSync(path.join(root, 'primary-session-seats'))).toBe(false);
            calls.length = 0;
            expect(await FleetManager.startAgent('fixture',{activateNativeWake:true,expectedStartedAt:startedAt})).toMatchObject({nativeWakePreparation:{state:'prepared',trust:'unverified'}});
            expect(calls).toEqual(['native']);
            expect(fs.existsSync(path.join(root, 'primary-session-seats'))).toBe(false);
            expect(fs.readFileSync(configFile,'utf8')).toBe(trustBefore);
            expect(fs.readdirSync(other)).toEqual([])
        } finally { fs.rmSync(root,{recursive:true,force:true}) }
    });

    test('Stop during preparation prevents route publication', async () => {
        const agent   = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:'/managed/fixture',metadata:{repo:{repoSlug:'org/repo'}}}, calls = [],
              status  = {id:'fixture',running:true,pid:42,startedAt:'birth',instanceHome:'/managed/fixture/harness/codex-desktop',launchCommand:'/app/bin',harnessGeneration:{generationId:'g'}},
              entered = Promise.withResolvers(), release = Promise.withResolvers();
        const lifecycle = lifecycleWithStarts({getInstanceRoot:() => '/managed',getRegistry:() => ({getAgent:() => agent}),isRunning:() => true,
            status:() => status,probeSeat:()=> 'live',processes:new Map([['fixture',{cwd:'/managed/fixture/org/repo'}]]),
            harnessGenerationsOf:() => [{id:'g',binaryPath:'/app/bin',appBundle:'/app'}]});
        FleetManager.lifecycleService = lifecycle; FleetManager.managedRoot = '/managed';
        FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199',wakeReceiverManifestPath:'/receiver/routes.json',
            wakeReceiverStateDir:'/receiver/state',
            prepareFleetNativeWake:async () => { entered.resolve(); await release.promise; return {state:'prepared'} }};
        FleetManager.provisionAndStartFn = async () => { calls.push('provision'); return status };
        FleetManager.wakeArmFn = async () => { calls.push('arm'); return {state:'ready'} };
        const pending = FleetManager.startAgent('fixture',{activateNativeWake:true,expectedStartedAt:'birth'});
        await entered.promise;
        for (const attempt of lifecycle.pendingStarts.get('fixture').values()) attempt.stop.abort();
        release.resolve();
        expect(await pending).toMatchObject({canceled:true});
        expect(calls).toEqual([])
    });

    test('ordinary Start does not stage a released, raw-launch or unbound seat', async () => {
        const agent = {id:'fixture',harnessType:'codex-desktop',launchOwner:'fleet',seatHome:'/managed/fixture',metadata:{repo:{repoSlug:'org/repo'}}};
        FleetManager.lifecycleService = lifecycleWithStarts({getInstanceRoot:() => '/managed',getRegistry:() => ({getAgent:() => agent}),isRunning:() => false});
        FleetManager.managedRoot = '/managed';
        FleetManager.wakeStateOptions = {wakeReceiverBase:'http://127.0.0.1:3199',wakeReceiverManifestPath:'/receiver/routes.json',
            wakeReceiverStateDir:'/receiver/state'};
        FleetManager.provisionAndStartFn = async ({prepareNativeWake}) => { expect(prepareNativeWake).toBeNull(); return {id:'fixture',running:true} };
        FleetManager.wakeArmFn = async () => ({state:'ready'}); FleetManager.rotationArmFn = async () => null;
        agent.launchOwner = 'external'; await FleetManager.startAgent('fixture');
        agent.launchOwner = 'fleet'; agent.metadata.launch = {command:'/foreign'}; await FleetManager.startAgent('fixture');
        delete agent.metadata.launch; agent.seatHome = null; await FleetManager.startAgent('fixture');
        agent.seatHome = '/managed/fixture'; delete agent.metadata.repo; await FleetManager.startAgent('fixture')
    });

    test('already-running Antigravity native activation fences pre-existing roots and admits the next genuine main; canceled cold Start cleans up launch census', async () => {
        const Database                     = (await import('better-sqlite3')).default;
        const protobuf                     = (await import('protobufjs/minimal.js')).default;
        const {MCP_SERVERS}                = await import('../../../../../../src/fleet/contract/mcpServers.mjs');
        const {registerAntigravityProject} = await import('../../../../../../ai/services/fleet/antigravityProjectRegistry.mjs');
        const {
            initializeAntigravityStarts,
            observeAntigravitySessionStart,
            observeAntigravityPreInvocation,
            verifyAntigravityWakeAdmission
        }                  = await import('../../../../../../ai/daemons/wake/antigravitySessionWake.mjs');
        const root         = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-agy-activation-')));
        const hostHome     = path.join(root, 'host');
        const configDir    = path.join(hostHome, '.gemini', 'config');
        const registryDir  = path.join(configDir, 'projects');
        const appDataDir   = path.join(hostHome, '.gemini', 'antigravity');
        const seatHome     = path.join(root, 'fixture');
        const instanceHome = path.join(seatHome, 'harness', 'antigravity');
        const workspace    = path.join(seatHome, 'org', 'repo');
        const stateDir     = path.join(root, 'state');
        const manifestPath = path.join(root, 'routes.json');
        const statePath    = path.join(stateDir, 'primary-sessions', 'fixture.json');
        const olderChat    = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
        const freshChat    = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        const startedAt    = 'Thu Nov 19 18:49:13 2026';
        const generation   = `42:${startedAt}`;
        for (const dir of [registryDir, appDataDir, instanceHome, workspace, stateDir, path.dirname(statePath)]) {
            fs.mkdirSync(dir, {recursive: true, mode: 0o700});
        }
        fs.writeFileSync(manifestPath, JSON.stringify({schemaVersion: 1, routes: {}}), {mode: 0o600});
        const {projectId} = await registerAntigravityProject({
            registryDirectory   : registryDir,
            profileDirectory    : instanceHome,
            projectRoot         : workspace,
            name                : 'fixture',
            projectMcpAllowRules: MCP_SERVERS.map(({key}) => `mcp(neo-mjs-${key}/*)`)
        });

        const databasePath = path.join(appDataDir, 'conversation_summaries.db'), db = new Database(databasePath);
        const makeBlob     = (id, createdMs) => {
            const meta = protobuf.Writer.create().uint32(50).string(id).uint32(146).string(projectId).finish();
            const sec  = Math.floor(createdMs / 1000), nanos = (createdMs - sec * 1000) * 1_000_000;
            const ts   = protobuf.Writer.create().uint32(8).int64(sec).uint32(16).uint32(nanos).finish();
            return Buffer.from(protobuf.Writer.create().uint32(34).string(id).uint32(58).bytes(ts).uint32(138).bytes(meta).finish());
        };
        try {
            db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, killed INTEGER, source TEXT, status TEXT, raw_summary BLOB)');
            db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)')
                .run(olderChat, projectId, '', 0, 0, '', 'CASCADE_RUN_STATUS_IDLE', makeBlob(olderChat, Date.now() - 60_000));

            const agent     = {id: 'fixture', harnessType: 'antigravity', launchOwner: 'fleet', seatHome, metadata: {repo: {repoSlug: 'org/repo'}}};
            let   running   = true;
            const status    = {id: 'fixture', running: true, state: 'running', pid: 42, startedAt, instanceHome, launchCommand: '/app/bin', harnessGeneration: {generationId: 'g'}};
            const lifecycle = lifecycleWithStarts({
                getInstanceRoot                  : () => root,
                getRegistry                      : () => ({getAgent: () => agent}),
                isRunning                        : () => running,
                status                           : () => ({...status, running}),
                probeSeat                        : () => 'live',
                processes                        : new Map([['fixture', {cwd: workspace}]]),
                snapshotAmbientProcessEnvironment: () => ({HOME: hostHome}),
                harnessGenerationsOf             : () => [{id: 'g', binaryPath: '/app/bin', appBundle: '/app/Antigravity.app'}]
            });
            FleetManager.lifecycleService = lifecycle;
            FleetManager.managedRoot      = root;
            FleetManager.wakeStateOptions = {
                wakeReceiverBase        : 'http://127.0.0.1:3199',
                wakeReceiverManifestPath: manifestPath,
                wakeReceiverStateDir    : stateDir,
                prepareFleetNativeWake  : async () => ({state: 'prepared', completed: ['hooks', 'sidecar']})
            };
            const rotPrimary = [];
            FleetManager.wakeArmFn     = async ({primarySession}) => ({state: primarySession?.projectId === projectId ? 'ready' : 'unarmed'});
            FleetManager.rotationArmFn = async ({primarySession, routeClass}) => {
                rotPrimary.push({primarySession, routeClass});
                return primarySession?.projectId === projectId ? {state: 'ready', adapter: 'primary-session'} : null
            };

            const activated = await FleetManager.startAgent('fixture', {activateNativeWake: true, expectedStartedAt: startedAt});
            expect(activated.wakeRoute).toEqual({state: 'ready'});
            expect(activated.rotationRoute).toEqual({state: 'ready', adapter: 'primary-session'});
            expect(rotPrimary[0]).toMatchObject({routeClass: 'rotation', primarySession: {family: 'antigravity', projectId, projectRoot: workspace}});

            await initializeAntigravityStarts({databasePath, appDataDir, projectId, generation, statePath, stateDir, agentId: 'fixture'});
            await observeAntigravitySessionStart({databasePath, appDataDir, projectId, projectRoot: workspace, generation, statePath, stateDir, agentId: 'fixture', input: {conversationId: olderChat, workspacePaths: [workspace]}});
            await observeAntigravityPreInvocation({databasePath, appDataDir, projectId, projectRoot: workspace, generation, statePath, stateDir, agentId: 'fixture', input: {conversationId: olderChat, workspacePaths: [workspace], invocationNum: 0}});
            expect(verifyAntigravityWakeAdmission({databasePath, appDataDir, projectId, threadId: olderChat, generation, statePath}).verified).toBe(false);

            await observeAntigravitySessionStart({databasePath, appDataDir, projectId, projectRoot: workspace, generation, statePath, stateDir, agentId: 'fixture', input: {conversationId: freshChat, workspacePaths: [workspace]}});
            db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)')
                .run(freshChat, projectId, '', 0, 0, '', 'CASCADE_RUN_STATUS_IDLE', makeBlob(freshChat, Date.now() + 2_000));
            await observeAntigravityPreInvocation({databasePath, appDataDir, projectId, projectRoot: workspace, generation, statePath, stateDir, agentId: 'fixture', input: {conversationId: freshChat, workspacePaths: [workspace], invocationNum: 0}});
            expect(verifyAntigravityWakeAdmission({databasePath, appDataDir, projectId, threadId: freshChat, generation, statePath}).verified).toBe(true);

            // Canceled cold Start cleans up its staged launch census.
            running = false;
            const entered = Promise.withResolvers(), release = Promise.withResolvers();
            FleetManager.provisionAndStartFn = async ({prepareNativeWake}) => {
                await prepareNativeWake({agent, instanceHome, workspaceRoot: workspace, configDir, antigravityProject: {id: projectId, name: 'fixture', root: workspace}, appDataDir});
                expect(fs.existsSync(path.join(stateDir, 'primary-session-launches', 'fixture.json'))).toBe(true);
                entered.resolve();
                await release.promise;
                return {...status, running: true};
            };
            const coldAttempt = FleetManager.startAgent('fixture');
            await entered.promise;
            for (const attempt of lifecycle.pendingStarts.get('fixture').values()) attempt.stop.abort();
            release.resolve();
            expect(await coldAttempt).toMatchObject({canceled: true});
            expect(fs.existsSync(path.join(stateDir, 'primary-session-launches', 'fixture.json'))).toBe(false);
        } finally {
            db.close();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — pending Start cancellation across the seat-home queue', () => {
    const SEATS = {
        ada  : {id: 'ada',  harnessType: 'codex'},
        grace: {id: 'grace', harnessType: 'codex'}
    };

    test.beforeEach(() => {
        FleetManager.seatHomeHolds.clear();
        FleetManager.lifecycleService = lifecycleWithStarts({getRegistry: () => ({getAgent: id => SEATS[id] ?? null})});
        FleetManager.managedRoot = '/managed';
    });

    test.afterEach(() => {
        FleetManager.seatHomeHolds.clear();
        FleetManager.lifecycleService = null;
        FleetManager.managedRoot = null;
        FleetManager.provisionAndStartFn = null;
        FleetManager.wakeArmFn = null;
        FleetManager.presenceStateOptions = null;
        FleetManager.planeBase = null;
        FleetManager.tenantService = null;
        FleetManager.wakeStateOptions = null;
    });

    test('Stop cancels both queued Starts; another seat proceeds and a later fresh Start succeeds', async () => {
        const
            lifecycle = FleetManager.lifecycleService,
            calls     = [],
            home      = Promise.withResolvers();

        FleetManager.provisionAndStartFn = async ({agentId, startSignal}) => {
            calls.push(['compose', agentId, startSignal]);
            return {id: agentId, state: 'running'}
        };
        FleetManager.wakeArmFn = async ({agent, startSignal}) => {
            calls.push(['wake', agent.id, startSignal]);
            return {state: 'ready'}
        };

        const blocker = FleetManager.withSeatHome('ada', () => home.promise);

        await expect.poll(() => FleetManager.seatHomeHolds.has('ada')).toBe(true);

        const first  = FleetManager.startAgent('ada'),
              second = FleetManager.startAgent('ada');

        await expect.poll(() => lifecycle.pendingStarts.get('ada')?.size).toBe(2);

        const otherSeat = await FleetManager.startAgent('grace');
        const stopped   = await FleetManager.stopAgent('ada');

        expect(stopped.canceledStarts).toBe(2);
        expect(calls.map(([kind, id]) => [kind, id])).toEqual([['compose', 'grace'], ['wake', 'grace']]);
        expect(otherSeat).toMatchObject({id: 'grace', state: 'running', wakeRoute: {state: 'ready'}});

        home.resolve();
        await blocker;

        const canceled = await Promise.all([first, second]);

        expect(canceled).toEqual([
            {id: 'ada', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'},
            {id: 'ada', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}
        ]);
        expect(lifecycle.pendingStarts.has('ada')).toBe(false);
        expect(calls.map(([kind, id]) => [kind, id])).toEqual([['compose', 'grace'], ['wake', 'grace']]);

        const fresh = await FleetManager.startAgent('ada');

        expect(fresh).toMatchObject({id: 'ada', state: 'running', wakeRoute: {state: 'ready'}});
        expect(calls.map(([kind, id]) => [kind, id])).toEqual([
            ['compose', 'grace'], ['wake', 'grace'], ['compose', 'ada'], ['wake', 'ada']
        ])
    });

    test('Stop after composition but before wake arming leaves the pending signal registered until cleanup', async () => {
        const
            lifecycle = FleetManager.lifecycleService,
            calls     = [],
            composed  = Promise.withResolvers(),
            release   = Promise.withResolvers();

        FleetManager.provisionAndStartFn = async ({startSignal}) => {
            calls.push(['compose', startSignal]);
            composed.resolve(startSignal);
            await release.promise;
            return {id: 'ada', state: 'running'}
        };
        FleetManager.wakeArmFn = async () => { calls.push(['wake']); return {state: 'ready'} };

        const starting = FleetManager.startAgent('ada'),
              signal   = await composed.promise;

        await FleetManager.stopAgent('ada');
        expect(signal.aborted).toBe(true);
        expect(lifecycle.pendingStarts.get('ada')?.has(signal)).toBe(true);

        release.resolve();
        expect(await starting).toEqual({id: 'ada', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(calls.map(([kind]) => kind)).toEqual(['compose']);
        expect(lifecycle.pendingStarts.has('ada')).toBe(false)
    });

    /**
     * A Start whose provisioning runs the real `installSeatDependencies`: the seat's first checkout installs at once,
     * and the second keeps `npm` running until its signal aborts and `exit()` lets it end.
     * @returns {{installing: Promise, exit: Function, rows: Function}}
     */
    function startInstalling() {
        const
            installing = Promise.withResolvers(),
            exited     = Promise.withResolvers(),
            checkouts  = [{repoSlug: 'neomjs/neo', repoPath: '/managed/ada/neomjs/neo'}, {repoSlug: 'neomjs/neo-agent-brain', repoPath: '/managed/ada/neomjs/neo-agent-brain'}];
        let rows = null;

        FleetManager.provisionAndStartFn = async ({agentId, startSignal, dependencySkipSignal}) => {
            rows = await installSeatDependencies({
                checkouts,
                seatRoot  : '/managed/ada',
                signal    : startSignal,
                skipSignal: dependencySkipSignal,
                write     : async () => {},
                install   : ({repoPath, signal}) => repoPath === checkouts[0].repoPath ? Promise.resolve({state: 'installed'}) : new Promise(resolve => {
                    installing.resolve();
                    signal.addEventListener('abort', () => exited.promise.then(() => resolve({canceled: true, state: 'failed', reason: 'npm ci canceled'})), {once: true})
                })
            });
            startSignal.throwIfAborted();
            return {id: agentId, state: 'running'}
        };
        FleetManager.wakeArmFn = async () => ({state: 'ready'});

        return {installing: installing.promise, exit: () => exited.resolve(), rows: () => rows}
    }

    test('Skip ends a pending Start\'s install and the Start launches: the interrupted checkout reads skipped, the finished one keeps its outcome', async () => {
        const seat     = startInstalling(),
              starting = FleetManager.startAgent('ada');

        await seat.installing;
        // the operator's Skip arrives as a wire verb, through the real bridge to this manager
        expect(await dispatchFleetRequest(createFleetWireRequest('skipAgentDependencies', 'ada'), FleetControlBridge))
            .toMatchObject({ok: true, result: {id: 'ada', skippedStarts: 1}});
        seat.exit();

        expect(await starting).toMatchObject({id: 'ada', state: 'running', wakeRoute: {state: 'ready'}});
        expect(seat.rows()).toEqual([
            {repoSlug: 'neomjs/neo', state: 'installed'},
            {repoSlug: 'neomjs/neo-agent-brain', state: 'skipped', reason: 'skipped during the install'}
        ]);
        // the attempt is over, so there is nothing left to skip
        expect(FleetManager.skipAgentDependencies('ada')).toEqual({id: 'ada', skippedStarts: 0})
    });

    test('a Stop after a Skip still cancels the Start, and the install it interrupted reads canceled', async () => {
        const seat     = startInstalling(),
              starting = FleetManager.startAgent('ada');

        await seat.installing;
        FleetManager.skipAgentDependencies('ada');
        // npm has not exited from the Skip yet
        expect((await FleetManager.stopAgent('ada')).canceledStarts).toBe(1);
        seat.exit();

        expect(await starting).toEqual({id: 'ada', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(seat.rows()[1]).toEqual({repoSlug: 'neomjs/neo-agent-brain', state: 'canceled', reason: 'stopped during the install'})
    });

    for (const phase of ['during-client-close', 'after-arming']) {
        test(`Stop ${phase} preserves the real armer's unresolved route without reporting it ready`, async () => {
            const
                entered    = Promise.withResolvers(),
                release    = Promise.withResolvers(),
                plane      = 'http://127.0.0.1:32123',
                calls      = [],
                armResults = [],
                persisted  = [],
                agent      = {id: 'ada', githubUsername: 'ada', harnessType: 'codex-desktop', mcpTarget: {kind: 'tenant', tenantId: 'local'}},
                lifecycle  = lifecycleWithStarts({
                    getRegistry : () => ({getAgent: () => agent}),
                    setWakeRoute: (id, route) => persisted.push({id, route})
                });
            let closes = 0;

            FleetManager.lifecycleService = lifecycle;
            FleetManager.planeBase = plane;
            FleetManager.tenantService = {
                resolveMcpResources : () => ({endpoint: plane, resources: {'memory-core': {url: `${plane}/mc/mcp`}}}),
                resolveMcpCredential: () => 'fixture-credential'
            };
            FleetManager.wakeStateOptions = {wakeReceiverBase: 'http://127.0.0.1:32124', wakeReceiverManifestPath: '/fixture/routes.json'};
            FleetManager.provisionAndStartFn = async () => ({id: 'ada', state: 'running', instanceHome: '/fixture/ada/harness/codex-desktop'});
            FleetManager.wakeArmFn = async options => {
                const route = await armFleetSeatWake({
                    ...options,
                    primarySession: {
                        instanceHome  : '/fixture/ada/harness/codex-desktop',
                        appBundle     : '/app/Codex.app',
                        agentId       : 'ada',
                        family        : 'codex-desktop',
                        hookNodePath  : '/bin/node',
                        hookModulePath: '/brain/hook.mjs'
                    },
                    createClient: () => ({
                        init    : async () => ({ok: true}),
                        callTool: async (name, {action}) => {
                            calls.push(action);
                            return action === 'subscribe' ? {subscriptionId: 'WAKE_SUB:late'} : {subscriptions: [{id: 'WAKE_SUB:late'}]}
                        },
                        close: async () => {
                            if (++closes === 1 && phase === 'during-client-close') {
                                entered.resolve();
                                await release.promise
                            }
                        }
                    }),
                    armRoute: async ({listSubscriptions}) => ({armed: true, subscriptionIds: (await listSubscriptions()).map(row => row.id)})
                });

                armResults.push(route);
                if (armResults.length === 1 && phase === 'after-arming') {
                    entered.resolve();
                    await release.promise
                }
                return route
            };

            const starting = FleetManager.startAgent('ada');

            await entered.promise;
            const signal = [...lifecycle.pendingStarts.get('ada').keys()][0];

            await FleetManager.stopAgent('ada');
            expect(signal.aborted).toBe(true);
            expect(lifecycle.pendingStarts.get('ada').has(signal)).toBe(true);
            release.resolve();

            expect(await starting).toMatchObject({
                canceled : true,
                state    : 'stopped',
                wakeRoute: {state: 'unarmed', reason: 'start canceled by Stop', cleanupUnresolved: true, subscriptionId: 'WAKE_SUB:late'}
            });
            expect(armResults[0].state).toBe(phase === 'during-client-close' ? 'unarmed' : 'ready');
            expect(calls).toEqual(['subscribe', 'list']);
            expect(persisted).toEqual([]);
            expect(lifecycle.pendingStarts.has('ada')).toBe(false);
            expect(FleetManager.seatHomeHolds.has('ada')).toBe(false);

            expect(await FleetManager.startAgent('ada')).toMatchObject({state: 'running', wakeRoute: {state: 'ready', subscriptionId: 'WAKE_SUB:late'}});
            expect(persisted).toHaveLength(1);
            expect(lifecycle.pendingStarts.has('ada')).toBe(false)
        });
    }
});

test.describe('Neo.ai.services.fleet.FleetManager — fleetSeatGitIdentity (the identity Add reads after a define)', () => {
    const
        SEAT     = {id: 'alice', githubUsername: 'alice', harnessType: 'codex'},
        registry = ({agents = {alice: SEAT}, credentials = {alice: 'ghp_alice'}} = {}) => ({
            getDefinition    : id => agents[id] ?? null,
            getAgent         : id => agents[id] ?? null,
            resolveCredential: id => credentials[id] ?? null
        });

    test.afterEach(() => {
        FleetManager.lifecycleService = null;
        FleetManager.gitIdentityFn    = null;
    });

    test('answers the derivation Start runs, from the seat\'s definition and its stored PAT', async () => {
        const
            calls   = [],
            derived = {state: 'derived', source: 'verified-primary', name: 'Alice', email: 'alice@example.test'};

        FleetManager.lifecycleService = {getRegistry: () => registry()};
        FleetManager.gitIdentityFn    = async args => { calls.push(args); return derived };

        expect(await FleetManager.fleetSeatGitIdentity({id: 'alice'})).toEqual(derived);
        expect(calls).toEqual([{agent: SEAT, credential: 'ghp_alice'}]);
    });

    test('a read that fails answers unknown with its reason, never derived, and never throws', async () => {
        FleetManager.lifecycleService = {getRegistry: () => registry()};
        FleetManager.gitIdentityFn    = async () => { throw new Error('socket hang up') };

        expect(await FleetManager.fleetSeatGitIdentity({id: 'alice'})).toEqual({state: 'unknown', reason: 'the identity read failed: socket hang up'});
    });

    test('an unknown seat, or one without a PAT, answers unknown and reads no forge', async () => {
        const calls = [];

        FleetManager.lifecycleService = {getRegistry: () => registry({credentials: {}})};
        FleetManager.gitIdentityFn    = async args => { calls.push(args); return {state: 'derived'} };

        expect(await FleetManager.fleetSeatGitIdentity({id: 'nobody'})).toEqual({state: 'unknown', reason: "no agent 'nobody' is registered"});
        expect(await FleetManager.fleetSeatGitIdentity({id: 'alice'})).toEqual({state: 'unknown', reason: 'no PAT is stored for it'});
        expect(calls).toEqual([]);
    });

    test('a declared identity answers as declared, without a PAT or a forge read', async () => {
        FleetManager.lifecycleService = {getRegistry: () => registry({agents: {alice: {...SEAT, gitName: 'Alice', gitEmail: 'alice@example.test'}}, credentials: {}})};

        expect(await FleetManager.fleetSeatGitIdentity({id: 'alice'})).toEqual({state: 'declared', source: 'declared', name: 'Alice', email: 'alice@example.test'});
    });
});

test.describe.serial('Neo.ai.services.fleet.FleetManager — replaceSeatCredential (#815)', () => {
    const
        PLANE    = 'http://127.0.0.1:3102',
        SERVED   = Object.freeze({id: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'}),
        OLD_PAT  = 'ghp_OLD_SECRET_CREDENTIAL_TOKEN_815',
        NEW_PAT  = 'ghp_NEW_SECRET_CREDENTIAL_TOKEN_815',
        PEER_PAT = 'ghp_PEER_CONCURRENT_TOKEN_815',
        asPlane  = (mcPlane = SERVED, kbPlane = mcPlane, overrides = {}) => async ({expectedIdentity, servedPlane}) => ({
            ok       : true,
            status   : 200,
            verdict  : 'proved',
            resources: {
                'memory-core'   : {ok: true, status: 200, verdict: 'proved', identity: expectedIdentity, ...(servedPlane ? {plane: mcPlane} : {}), ...overrides.mc},
                'knowledge-base': {ok: true, status: 200, verdict: 'proved', ...(servedPlane ? {plane: kbPlane} : {}), ...overrides.kb}
            }
        });

    let tmpDir, managedRoot, running, cleanupUnresolved, startedWith;

    function createLifecycle() {
        return lifecycleWithStarts({
            getRegistry                    : () => FleetRegistryService,
            getInstanceRoot                : () => managedRoot,
            resolveResidentMcpEnvironment  : () => ({}),
            assertRemoteMcpCapability      : async () => ({ok: true, binaryPath: '/usr/bin/codex'}),
            inspectPreparedRemoteMcpAdapter: async () => {},
            isRunning                      : id => running.has(id),
            status                         : id => ({
                id,
                state            : running.has(id) ? 'running' : cleanupUnresolved.has(id) ? 'failed' : 'stopped',
                running          : running.has(id),
                cleanupUnresolved: cleanupUnresolved.has(id),
                pid              : running.has(id) ? 4242 : null
            }),
            setGitIdentity        : () => {},
            setSeatCatalog        : () => {},
            setSeatModel          : () => {},
            setPendingDependencies: () => {},
            setDependencies       : () => {},
            setRepoOutcomes       : () => true,
            start                 : async (id, options) => {
                startedWith.push({id, options});
                running.add(id);
                return {id, state: 'running', pid: 4242}
            }
        })
    }

    test.beforeEach(async () => {
        tmpDir            = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-replace-cred-815-'));
        managedRoot       = path.join(tmpDir, 'managed');
        running           = new Set();
        cleanupUnresolved = new Set();
        startedWith       = [];

        fs.mkdirSync(managedRoot, {recursive: true});

        FleetRegistryService.dataDir    = tmpDir;
        FleetRegistryService.agentsRoot = managedRoot;
        FleetTenantService.dataDir      = tmpDir;
        FleetTenantService.probeFn      = asPlane();

        FleetRegistryService.defineAgent({
            id            : 'alice',
            githubUsername: 'alice',
            harnessType   : 'codex',
            credential    : OLD_PAT,
            gitName       : 'Alice',
            gitEmail      : 'alice@example.test',
            launchOwner   : 'fleet',
            metadata      : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
        });

        await FleetTenantService.storeSeatPlaneCredential({
            planeBase : PLANE,
            agentId   : 'alice',
            identity  : '@alice',
            credential: OLD_PAT
        });

        FleetManager.lifecycleService = createLifecycle();
        FleetManager.tenantService    = FleetTenantService;
        FleetManager.managedRoot      = managedRoot;
        FleetManager.planeBase        = PLANE;
        FleetManager.forgeProofFn     = async ({agent, credential}) => credential === NEW_PAT
            ? {ok: true, verdict: 'proved', login: agent.githubUsername}
            : {
                ok               : false,
                verdict          : 'refused',
                reason           : 'HTTP 401',
                cause            : 'revoked',
                credentialRefusal: {cause: 'revoked', surface: 'forge', verdict: 'refused', status: 401, reason: 'HTTP 401'}
            };

        FleetControlBridge.registry      = FleetRegistryService;
        FleetControlBridge.manager       = FleetManager;
        FleetControlBridge.tenantService = FleetTenantService;
    });

    test.afterEach(() => {
        FleetControlBridge.registry        = null;
        FleetControlBridge.manager         = null;
        FleetControlBridge.tenantService   = null;
        FleetManager.lifecycleService      = null;
        FleetManager.tenantService         = null;
        FleetManager.managedRoot           = null;
        FleetManager.planeBase             = null;
        FleetManager.forgeProofFn          = null;
        FleetManager.gitIdentityFn         = null;
        FleetManager.seatHomeHolds.clear();
        FleetTenantService.dataDir         = null;
        FleetTenantService.probeFn         = null;
        FleetRegistryService.dataDir    = null;
        FleetRegistryService.agentsRoot = null;
        fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    test('exports closed scopes and refusal causes, and refuses missing, unknown, or blank inputs before any probe', async () => {
        expect(REPLACE_SEAT_CREDENTIAL_SCOPES).toEqual(['forge', 'forge-and-bound-plane']);
        expect(CREDENTIAL_REFUSAL_CAUSES).toEqual([
            'authentication-rejected',
            'expired',
            'revoked',
            'insufficient-capability',
            'wrong-identity',
            'plane-mismatch',
            'transport-unavailable',
            'indeterminate'
        ]);

        let forgeCalls = 0, planeCalls = 0;
        FleetManager.forgeProofFn  = async () => { forgeCalls++; return {ok: true, verdict: 'proved'} };
        FleetTenantService.probeFn = async args => { planeCalls++; return asPlane()(args) };

        for (const payload of [
            null,
            {},
            {id: 'alice', credential: NEW_PAT},
            {id: 'alice', credential: NEW_PAT, scope: 'all'},
            {id: 'alice', credential: '   ', scope: 'forge'},
            {id: 'ghost', credential: NEW_PAT, scope: 'forge'}
        ]) {
            const result = await FleetManager.replaceSeatCredential(payload);
            expect(result.status).toBe('rejected');
            expect(JSON.stringify(result)).not.toContain(NEW_PAT);
        }

        expect(forgeCalls).toBe(0);
        expect(planeCalls).toBe(0);
        expect(FleetRegistryService.resolveCredential('alice')).toBe(OLD_PAT);
    });

    test('refuses replacement while the seat is running or its shared desktop profile is still in use (AC-3)', async () => {
        let forgeCalls = 0;
        FleetManager.forgeProofFn = async () => { forgeCalls++; return {ok: true, verdict: 'proved'} };

        running.add('alice');
        expect(await FleetManager.replaceSeatCredential({
            id        : 'alice',
            credential: NEW_PAT,
            scope     : 'forge-and-bound-plane'
        })).toMatchObject({
            status : 'rejected',
            id     : 'alice',
            scope  : 'forge-and-bound-plane',
            cause  : 'seat-running',
            reason : "agent 'alice' is running; stop it before replacing its credential",
            receipt: {
                scope             : 'forge-and-bound-plane',
                persistedAuthority: {forge: 'unchanged', plane: 'unchanged'},
                carrier           : 'deferred-until-start',
                session           : 'running'
            }
        });

        running.delete('alice');
        cleanupUnresolved.add('alice');
        expect(await FleetManager.replaceSeatCredential({
            id        : 'alice',
            credential: NEW_PAT,
            scope     : 'forge-and-bound-plane'
        })).toMatchObject({
            status : 'rejected',
            id     : 'alice',
            scope  : 'forge-and-bound-plane',
            cause  : 'profile-in-use',
            reason : "agent 'alice' has unresolved helper processes holding its profile; resolve or stop them before replacing its credential",
            receipt: {
                scope             : 'forge-and-bound-plane',
                persistedAuthority: {forge: 'unchanged', plane: 'unchanged'},
                carrier           : 'deferred-until-start',
                session           : 'stopped'
            }
        });
        cleanupUnresolved.delete('alice');

        // Shared-seat-home refusal: another running seat shares this seat's recorded seatHome
        const
            aliceDef = FleetRegistryService.getAgent('alice'),
            bobDef   = FleetRegistryService.defineAgent({
                id            : 'bob',
                githubUsername: 'bob',
                harnessType   : 'codex',
                credential    : OLD_PAT,
                launchOwner   : 'fleet'
            });
        FleetRegistryService.relocateSeatHome('bob', {from: bobDef.seatHome, to: aliceDef.seatHome});
        running.add('bob');

        expect(await FleetManager.replaceSeatCredential({
            id        : 'alice',
            credential: NEW_PAT,
            scope     : 'forge'
        })).toMatchObject({
            status : 'rejected',
            id     : 'alice',
            scope  : 'forge',
            cause  : 'profile-in-use',
            reason : "agent 'alice' shares its seat home with running agent 'bob'; stop it before replacing its credential",
            receipt: {
                scope             : 'forge',
                persistedAuthority: {forge: 'unchanged', plane: 'not-selected'},
                carrier           : 'deferred-until-start',
                session           : 'stopped'
            }
        });
        running.delete('bob');
        FleetRegistryService.removeAgent('bob');

        // Real FleetLifecycleService singleton desktopProfileInUse check runs unconditionally for Claude Desktop / Antigravity seats (even with processListFn === null)
        FleetRegistryService.defineAgent({
            id            : 'claire',
            githubUsername: 'claire',
            harnessType   : 'claude-desktop',
            credential    : OLD_PAT,
            launchOwner   : 'fleet'
        });

        const
            originalRegistry      = FleetLifecycleService.registry,
            originalInstanceRoot  = FleetLifecycleService.instanceRoot,
            originalProcessListFn = FleetLifecycleService.processListFn,
            originalDesktopCheck  = FleetLifecycleService.desktopProfileInUse;
        let desktopCheckCalls   = 0,
            desktopCheckOutcome = true;

        FleetManager.lifecycleService             = null;
        FleetLifecycleService.registry            = FleetRegistryService;
        FleetLifecycleService.instanceRoot        = managedRoot;
        FleetLifecycleService.processListFn       = null;
        FleetLifecycleService.desktopProfileInUse = function(agent) {
            desktopCheckCalls++;
            expect(this).toBe(FleetLifecycleService);
            expect(this.processListFn).toBeNull();
            expect(agent.id).toBe('claire');
            return desktopCheckOutcome
        };

        try {
            expect(await FleetManager.replaceSeatCredential({
                id        : 'claire',
                credential: NEW_PAT,
                scope     : 'forge'
            })).toMatchObject({
                status : 'rejected',
                id     : 'claire',
                scope  : 'forge',
                cause  : 'profile-in-use',
                reason : "agent 'claire' has its desktop profile open in another process; quit that application before replacing its credential",
                receipt: {
                    scope             : 'forge',
                    persistedAuthority: {forge: 'unchanged', plane: 'not-selected'},
                    carrier           : 'deferred-until-start',
                    session           : 'stopped'
                }
            });

            desktopCheckOutcome = null;
            expect(await FleetManager.replaceSeatCredential({
                id        : 'claire',
                credential: NEW_PAT,
                scope     : 'forge'
            })).toMatchObject({
                status : 'rejected',
                id     : 'claire',
                scope  : 'forge',
                cause  : 'profile-in-use',
                reason : "the process table could not be read to confirm agent 'claire's desktop profile is closed",
                receipt: {
                    scope             : 'forge',
                    persistedAuthority: {forge: 'unchanged', plane: 'not-selected'},
                    carrier           : 'deferred-until-start',
                    session           : 'stopped'
                }
            });
            expect(desktopCheckCalls).toBe(2);
        } finally {
            FleetLifecycleService.desktopProfileInUse = originalDesktopCheck;
            FleetLifecycleService.processListFn       = originalProcessListFn;
            FleetLifecycleService.instanceRoot        = originalInstanceRoot;
            FleetLifecycleService.registry            = originalRegistry;
            FleetManager.lifecycleService             = createLifecycle();
        }

        expect(forgeCalls).toBe(0);
        expect(FleetRegistryService.resolveCredential('alice')).toBe(OLD_PAT);
        expect(FleetRegistryService.resolveCredential('claire')).toBe(OLD_PAT);
    });

    test('replaces forge-only or forge-and-bound-plane coherently, returns a non-secret receipt, and recovers startAgentProvisioned (AC-1, AC-2, AC-5)', async () => {
        // 1. Forge-only replacement updates credentials.enc and leaves seat-plane-credentials.enc at OLD_PAT
        const forgeOnly = await dispatchFleetRequest(
            createFleetWireRequest('replaceSeatCredential', {
                id        : 'alice',
                credential: NEW_PAT,
                scope     : 'forge'
            }),
            FleetControlBridge
        );

        expect(forgeOnly).toMatchObject({
            ok    : true,
            result: {
                status : 'replaced',
                id     : 'alice',
                scope  : 'forge',
                receipt: {
                    scope             : 'forge',
                    persistedAuthority: {forge: 'replaced', plane: 'not-selected'},
                    carrier           : 'deferred-until-start',
                    session           : 'stopped',
                    coherent          : true,
                    incomplete        : false,
                    nextStep          : 'start-agent'
                }
            }
        });
        expect(Object.keys(forgeOnly.result.receipt).sort()).toEqual([
            'boundPlane',
            'carrier',
            'coherent',
            'incomplete',
            'nextStep',
            'persistedAuthority',
            'scope',
            'session'
        ]);
        expect(JSON.stringify(forgeOnly)).not.toContain(OLD_PAT);
        expect(JSON.stringify(forgeOnly)).not.toContain(NEW_PAT);
        expect(FleetRegistryService.resolveCredential('alice')).toBe(NEW_PAT);
        expect(FleetTenantService.resolveSeatPlaneCredential({planeBase: PLANE, agentId: 'alice'}).credential).toBe(OLD_PAT);

        // 2. When the plane rejects OLD_PAT (e.g. token expired), startAgentProvisioned surfaces the typed plane refusal through FleetControlBridge
        FleetTenantService.probeFn = async ({credential, expectedIdentity, servedPlane}) => {
            if (credential === OLD_PAT) {
                return {
                    ok       : false,
                    status   : 401,
                    verdict  : 'refused',
                    cause    : 'expired',
                    resources: {
                        'memory-core': {ok: false, status: 401, verdict: 'refused', cause: 'expired', reason: 'token expired'}
                    }
                }
            }
            return asPlane()({expectedIdentity, servedPlane})
        };

        FleetManager.provisionAndStartFn = options => startAgentProvisioned({
            ...options,
            readModelCatalog   : async () => null,
            ensureRepo         : async () => ({repoPath: path.join(managedRoot, 'alice', 'neomjs', 'neo')}),
            convergeGitIdentity: async () => ({state: 'converged'}),
            prepareWorkspace   : async ({targetRepoRoot, agentosRuntimeRoot}) => ({
                targetRepoRoot,
                agentosRuntimeRoot,
                instanceHome: path.join(managedRoot, 'alice', 'harness', 'codex'),
                mcpMatrix   : {},
                mcpPlan     : []
            }),
            installDependencies: async () => [{repoSlug: 'neomjs/neo', state: 'installed'}]
        });
        FleetManager.wakeArmFn = async () => ({state: 'ready'});

        const refusedStart = await FleetControlBridge.startAgent('alice');
        expect(refusedStart).toEqual({
            status           : 'rejected',
            reason           : "agent 'alice' cannot use its plane at http://127.0.0.1:3102: plane rejected the credential.",
            cause            : 'expired',
            surface          : 'plane',
            credentialRefusal: {
                cause  : 'expired',
                surface: 'plane',
                verdict: 'refused',
                status : 401,
                reason : 'plane rejected the credential'
            }
        });
        expect(JSON.stringify(refusedStart)).not.toContain(OLD_PAT);
        expect(JSON.stringify(refusedStart)).not.toContain(NEW_PAT);

        // 3. Replace both forge and bound plane with NEW_PAT; startAgentProvisioned now succeeds
        const bothReplaced = await FleetControlBridge.replaceSeatCredential({
            id        : 'alice',
            credential: NEW_PAT,
            scope     : 'forge-and-bound-plane'
        });

        expect(bothReplaced).toEqual({
            status : 'replaced',
            id     : 'alice',
            scope  : 'forge-and-bound-plane',
            receipt: {
                scope             : 'forge-and-bound-plane',
                persistedAuthority: {forge: 'replaced', plane: 'replaced'},
                boundPlane        : {endpoint: PLANE, id: SERVED.id, dataRoot: SERVED.dataRoot},
                carrier           : 'deferred-until-start',
                session           : 'stopped',
                coherent          : true,
                incomplete        : false,
                nextStep          : 'start-agent'
            }
        });
        expect(FleetRegistryService.resolveCredential('alice')).toBe(NEW_PAT);
        expect(FleetTenantService.resolveSeatPlaneCredential({planeBase: PLANE, agentId: 'alice'})).toEqual({
            credential: NEW_PAT,
            plane     : SERVED
        });
        expect(FleetRegistryService.getCredentialReplacementState('alice')).toBeNull();

        const recoveredStart = await FleetControlBridge.startAgent('alice');
        expect(recoveredStart).toMatchObject({id: 'alice', state: 'running', pid: 4242});
        expect(startedWith).toHaveLength(1);
    });

    test('proves all selected uses before writing anything and classifies typed non-secret refusal causes (AC-1, AC-4)', async () => {
        // Producer-level classification on proveSeatForgeAccount and resolveSeatGitIdentity
        const expiredForge = await proveSeatForgeAccount({
            agent     : {id: 'alice', githubUsername: 'alice'},
            credential: OLD_PAT,
            fetchFn   : async () => ({
                ok     : false,
                status : 401,
                headers: {get: () => null},
                json   : async () => ({message: `Bad credentials: token expired ${OLD_PAT}`})
            })
        });
        expect(expiredForge).toMatchObject({ok: false, verdict: 'refused'});
        expect(expiredForge.cause).toBe('expired');
        expect(expiredForge.credentialRefusal).toMatchObject({
            cause  : 'expired',
            surface: 'forge',
            verdict: 'refused',
            status : 401
        });
        expect(JSON.stringify(expiredForge)).not.toContain(OLD_PAT);
        expect(JSON.stringify(expiredForge.credentialRefusal)).not.toContain(OLD_PAT);

        const wrongIdentityGit = await resolveSeatGitIdentity({
            agent     : {id: 'alice', githubUsername: 'alice'},
            credential: OLD_PAT,
            fetchFn   : async () => ({
                ok     : true,
                status : 200,
                headers: {get: () => null},
                json   : async () => ({login: 'mallory', name: 'Mallory', email: 'mallory@example.test'})
            })
        });
        expect(wrongIdentityGit).toMatchObject({state: 'mismatch', found: 'mallory'});
        expect(wrongIdentityGit.cause).toBe('wrong-identity');
        expect(wrongIdentityGit.credentialRefusal).toMatchObject({
            cause  : 'wrong-identity',
            surface: 'forge',
            verdict: 'refused'
        });

        // Pre-write proof failures on replaceSeatCredential leave both stores untouched
        const cases = [
            {
                name : 'wrong-identity on forge',
                forge: async () => ({
                    ok               : false,
                    verdict          : 'refused',
                    reason           : 'mismatch',
                    found            : 'mallory',
                    cause            : 'wrong-identity',
                    credentialRefusal: {cause: 'wrong-identity', surface: 'forge', verdict: 'refused', reason: "its PAT belongs to the forge account 'mallory', not to the seat's 'alice'"}
                }),
                plane : asPlane(),
                expect: {status: 'rejected', cause: 'wrong-identity', surface: 'forge'}
            },
            {
                name : 'insufficient-capability on forge',
                forge: async () => ({
                    ok               : false,
                    verdict          : 'refused',
                    reason           : 'HTTP 403',
                    cause            : 'insufficient-capability',
                    credentialRefusal: {cause: 'insufficient-capability', surface: 'forge', verdict: 'refused', status: 403, reason: 'HTTP 403'}
                }),
                plane : asPlane(),
                expect: {status: 'rejected', cause: 'insufficient-capability', surface: 'forge'}
            },
            {
                name : 'wrong-identity on plane after forge proof succeeded',
                forge: async () => ({ok: true, verdict: 'proved', login: 'alice'}),
                plane: async () => ({
                    ok       : true,
                    status   : 200,
                    resources: {
                        'memory-core'   : {ok: true, status: 200, identity: '@mallory', plane: SERVED},
                        'knowledge-base': {ok: true, status: 200, plane: SERVED}
                    }
                }),
                expect: {status: 'rejected', cause: 'wrong-identity', surface: 'plane'}
            },
            {
                name  : 'plane-mismatch (different plane.id or plane.dataRoot) refuses without rebinding',
                forge : async () => ({ok: true, verdict: 'proved', login: 'alice'}),
                plane : asPlane({id: 'different-plane-id', dataRoot: '/elsewhere/.neo-ai-data'}),
                expect: {status: 'rejected', cause: 'plane-mismatch', surface: 'plane'}
            },
            {
                name  : 'transport-unavailable on plane refuses without writing forge',
                forge : async () => ({ok: true, verdict: 'proved', login: 'alice'}),
                plane : async () => { throw new Error(`ECONNREFUSED ${NEW_PAT}`) },
                expect: {status: 'rejected', cause: 'transport-unavailable', surface: 'plane'}
            }
        ];

        for (const testCase of cases) {
            FleetManager.forgeProofFn  = testCase.forge;
            FleetTenantService.probeFn = testCase.plane;

            const result = await FleetManager.replaceSeatCredential({
                id        : 'alice',
                credential: NEW_PAT,
                scope     : 'forge-and-bound-plane'
            });

            expect(result, testCase.name).toMatchObject(testCase.expect);
            expect(JSON.stringify(result), testCase.name).not.toContain(NEW_PAT);
            expect(JSON.stringify(result), testCase.name).not.toContain(OLD_PAT);
            expect(FleetRegistryService.resolveCredential('alice'), testCase.name).toBe(OLD_PAT);
            expect(FleetTenantService.resolveSeatPlaneCredential({planeBase: PLANE, agentId: 'alice'}), testCase.name).toEqual({
                credential: OLD_PAT,
                plane     : SERVED
            });
            expect(FleetRegistryService.getCredentialReplacementState('alice'), testCase.name).toBeNull();
        }
    });

    test('preserves concurrent writes for other seats and fences incomplete second-store publication until re-run converges (AC-2)', async () => {
        FleetRegistryService.defineAgent({
            id            : 'bob',
            githubUsername: 'bob',
            harnessType   : 'codex',
            credential    : 'ghp_bob_initial',
            launchOwner   : 'fleet',
            metadata      : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
        });
        await FleetTenantService.storeSeatPlaneCredential({
            planeBase : PLANE,
            agentId   : 'bob',
            identity  : '@bob',
            credential: 'ghp_bob_initial'
        });

        // 1. Concurrent update to 'bob' while 'alice' is mid-proof is preserved by per-seat delta writes
        let concurrentUpdated = false;
        FleetManager.forgeProofFn = async ({agent}) => {
            if (!concurrentUpdated) {
                concurrentUpdated = true;
                FleetRegistryService.replaceCredential('bob', PEER_PAT);
                FleetTenantService.persistBoundSeatPlaneCredential({
                    planeBase    : PLANE,
                    agentId      : 'bob',
                    credential   : PEER_PAT,
                    expectedPlane: SERVED
                });
            }
            return {ok: true, verdict: 'proved', login: agent.githubUsername}
        };
        FleetTenantService.probeFn = asPlane();

        const replaced = await FleetManager.replaceSeatCredential({
            id        : 'alice',
            credential: NEW_PAT,
            scope     : 'forge-and-bound-plane'
        });
        expect(replaced.status).toBe('replaced');
        expect(FleetRegistryService.resolveCredential('alice')).toBe(NEW_PAT);
        expect(FleetRegistryService.resolveCredential('bob')).toBe(PEER_PAT);
        expect(FleetTenantService.resolveSeatPlaneCredential({planeBase: PLANE, agentId: 'bob'}).credential).toBe(PEER_PAT);

        // 2. Simulate second-store failure after forge write succeeds: records incomplete state, refuses Start, and converges on retry
        const
            NEXT_PAT        = 'ghp_NEXT_RECOVERY_TOKEN_815',
            originalPersist = FleetTenantService.persistBoundSeatPlaneCredential;

        FleetManager.forgeProofFn                          = async ({agent}) => ({ok: true, verdict: 'proved', login: agent.githubUsername});
        FleetTenantService.persistBoundSeatPlaneCredential = () => ({
            status: 'rejected',
            cause : 'indeterminate',
            reason: 'simulated second-store write failure'
        });

        try {
            const partial = await FleetManager.replaceSeatCredential({
                id        : 'alice',
                credential: NEXT_PAT,
                scope     : 'forge-and-bound-plane'
            });

            expect(partial).toMatchObject({
                status    : 'rejected',
                id        : 'alice',
                scope     : 'forge-and-bound-plane',
                surface   : 'plane',
                cause     : 'indeterminate',
                incomplete: true,
                reason    : 'simulated second-store write failure',
                receipt   : {
                    scope             : 'forge-and-bound-plane',
                    persistedAuthority: {forge: 'replaced', plane: 'unchanged'},
                    coherent          : false,
                    incomplete        : true,
                    nextStep          : 'replace-seat-credential'
                }
            });
            expect(JSON.stringify(partial)).not.toContain(NEXT_PAT);
            const journalState = FleetRegistryService.getCredentialReplacementState('alice');
            expect(journalState).toMatchObject({
                id     : 'alice',
                scope  : 'forge-and-bound-plane',
                state  : 'incomplete',
                surface: 'plane',
                forge  : 'replaced',
                plane  : 'unchanged'
            });
            expect(journalState).not.toHaveProperty('targetSha256');

            // Start is refused while the replacement is incomplete
            FleetManager.provisionAndStartFn = options => startAgentProvisioned({
                ...options,
                readModelCatalog   : async () => null,
                ensureRepo         : async () => ({repoPath: path.join(managedRoot, 'alice', 'neomjs', 'neo')}),
                convergeGitIdentity: async () => ({state: 'converged'}),
                prepareWorkspace   : async ({targetRepoRoot, agentosRuntimeRoot}) => ({
                targetRepoRoot,
                agentosRuntimeRoot,
                instanceHome       : path.join(managedRoot, 'alice', 'harness', 'codex'),
                mcpMatrix          : {},
                mcpPlan            : []
            }),
                installDependencies: async () => [{repoSlug: 'neomjs/neo', state: 'installed'}]
            });

            const blockedStart = await FleetControlBridge.startAgent('alice');
            expect(blockedStart).toEqual({
                status           : 'rejected',
                code             : 'FLEET_SEAT_CREDENTIAL_REPLACEMENT_INCOMPLETE',
                cause            : 'indeterminate',
                surface          : 'plane',
                reason           : "agent 'alice' has an incomplete credential replacement across its forge and plane stores; re-run replaceSeatCredential to reconcile it before starting.",
                credentialRefusal: {
                    surface: 'plane',
                    cause  : 'indeterminate',
                    verdict: 'refused',
                    status : null,
                    reason : "agent 'alice' has an incomplete credential replacement across its forge and plane stores; re-run replaceSeatCredential to reconcile it before starting."
                }
            });
        } finally {
            FleetTenantService.persistBoundSeatPlaneCredential = originalPersist;
        }

        // Re-running replaceSeatCredential converges both stores and clears the incomplete journal record
        const converged = await FleetManager.replaceSeatCredential({
            id        : 'alice',
            credential: NEXT_PAT,
            scope     : 'forge-and-bound-plane'
        });

        expect(converged).toMatchObject({
            status : 'replaced',
            id     : 'alice',
            scope  : 'forge-and-bound-plane',
            receipt: {
                scope             : 'forge-and-bound-plane',
                persistedAuthority: {forge: 'replaced', plane: 'replaced'},
                carrier           : 'deferred-until-start',
                session           : 'stopped',
                coherent          : true,
                incomplete        : false,
                nextStep          : 'start-agent'
            }
        });
        expect(FleetRegistryService.getCredentialReplacementState('alice')).toBeNull();
        expect(FleetRegistryService.resolveCredential('alice')).toBe(NEXT_PAT);
        expect(FleetTenantService.resolveSeatPlaneCredential({planeBase: PLANE, agentId: 'alice'}).credential).toBe(NEXT_PAT);

        FleetManager.wakeArmFn = async () => ({state: 'ready'});
        const startedAfterConvergence = await FleetControlBridge.startAgent('alice');
        expect(startedAfterConvergence).toMatchObject({id: 'alice', state: 'running', pid: 4242});
    });
});

test.describe('Neo.ai.services.fleet.FleetManager — the roster\'s plane axes answer within their bound (#1468)', () => {
    const
        // a plane call that waits out the SDK's 60 s
        never  = () => new Promise(() => {}),
        within = read => Promise.race([read, new Promise(resolve => setTimeout(() => resolve('still waiting'), 1000))]);

    test.beforeEach(() => {
        FleetManager.lifecycleService = {getRegistry: () => ({listAgents: () => [{id: 'alice', githubUsername: 'alice'}]})};
    });

    test.afterEach(() => {
        FleetManager.lifecycleService         = null;
        FleetManager.presenceStateOptions     = null;
        FleetManager.retainedPresenceSnapshot = null;
        FleetManager.wakeStateOptions         = null;
    });

    test('a presence read still out at the bound reads as pending on every seat, and the snapshot answers', async () => {
        const pending = 'presence read still pending after 50 ms';

        FleetManager.presenceStateOptions = {readPresence: never};

        const snapshot = await within(FleetManager.fleetPresenceStatus({timeoutMs: 50}));

        expect(snapshot, 'the roster does not wait out the plane call').not.toBe('still waiting');
        expect(snapshot.capability).toMatchObject({state: 'degraded', reason: pending});
        expect(snapshot.states[0]).toMatchObject({presence: 'unknown', reason: pending, participationRead: {state: 'unread', reason: pending}});
    });

    test('a wake read still out at the bound reads as unknown, naming the wait', async () => {
        FleetManager.wakeStateOptions = {
            listActiveSubscriptionIdentities: never,
            resolveDeliveryLiveness         : () => ({alive: true}),
            resolveTerminalDeliveryFailures : () => ({state: 'observed', byIdentity: new Map()})
        };

        const snapshot = await within(FleetManager.fleetWakeStatus({timeoutMs: 50}));

        expect(snapshot, 'the roster does not wait out the plane call').not.toBe('still waiting');
        expect(snapshot.states[0]).toMatchObject({wake: 'unknown', reason: 'wake read still pending after 50 ms'});
    });

    test('a read that answers inside the bound is the snapshot it always was', async () => {
        FleetManager.presenceStateOptions = {readPresence: async () => ({agents: [{identity: '@alice', state: 'online', signals: {}}]})};

        const snapshot = await FleetManager.fleetPresenceStatus({timeoutMs: 50});

        expect(snapshot.capability.state).toBe('wired');
        expect(snapshot.states[0].presence).not.toBe('unknown');
    });

    test('a read that answers after the bound logs its axis and duration once', async () => {
        const lines = [], log = console.log;

        console.log = line => lines.push(String(line));

        try {
            FleetManager.presenceStateOptions = {readPresence: () => new Promise(resolve => setTimeout(() => resolve({agents: []}), 120))};
            await FleetManager.fleetPresenceStatus({timeoutMs: 50});
            await new Promise(resolve => setTimeout(resolve, 200));
        } finally {
            console.log = log;
        }

        const late = lines.filter(line => line.startsWith('[fleet] roster presence read'));

        expect(late).toHaveLength(1);
        expect(late[0]).toMatch(/^\[fleet\] roster presence read answered after \d+ ms \(bound 50 ms\)$/);
    });

    const lateReport = {
        generatedAt: '2026-11-11T02:00:00.075Z',
        agents     : [
            {
                identity: '@neo-kimi-phoebe',
                state   : 'benched',
                signals : {
                    participationStatus: 'operator_benched',
                    statusReason       : 'paused for maintenance',
                    participationSince : '2026-11-01T00:00:00.000Z'
                }
            },
            {
                identity: '@alice',
                state   : 'online',
                signals : {
                    participationStatus: 'active',
                    statusReason       : null,
                    participationSince : null,
                    turnPresence       : {
                        fresh     : true,
                        freshUntil: '2026-11-11T02:05:00.000Z',
                        expiresAt : '2026-11-11T02:10:00.000Z'
                    }
                }
            }
        ]
    };

    /**
     * Poll 1 times out at the bound, and its plane call settles 80 ms later with {@link lateReport}.
     * @param {{ms: Number, now: Function}} clock The poll clock, advanced in place.
     * @returns {Promise<Function[]>} The plane calls still open.
     */
    async function settleAfterTimeout(clock) {
        const
            pending  = [],
            callTool = () => new Promise(resolve => pending.push(resolve));

        FleetManager.lifecycleService = {
            getRegistry: () => ({
                listAgents: () => [
                    {id: 'neo-kimi-phoebe', githubUsername: 'neo-kimi-phoebe'},
                    {id: 'alice',           githubUsername: 'alice'}
                ]
            })
        };

        FleetManager.presenceStateOptions = {readPresence: createPlaneWhoIsOnlineReader({callTool})};

        const poll1 = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});

        expect(pending).toHaveLength(1);
        expect(poll1.capability).toMatchObject({state: 'degraded', reason: 'presence read still pending after 50 ms'});
        expect(poll1.states.every(row => row.presence === 'unknown' && row.participation === null && row.participationRead.state === 'unread')).toBe(true);

        clock.ms += 80;
        pending.shift()(lateReport);
        await new Promise(resolve => setImmediate(resolve));

        return pending
    }

    test('a late answer still serves the roster read a minute later (#1622)', async () => {
        const
            clock   = {ms: Date.parse('2026-11-11T02:00:00.000Z'), now: () => clock.ms},
            pending = await settleAfterTimeout(clock);

        // the cockpit reads the roster once a minute (Institution LivenessCadence)
        clock.ms += 60000;
        const poll2 = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});

        expect(pending, 'settled plane reader dispatches a fresh plane call on the next poll').toHaveLength(1);
        expect(poll2.capability).toMatchObject({
            state     : 'wired',
            confidence: 'observed',
            reason    : null,
            capturedAt: lateReport.generatedAt
        });
        expect(poll2.states.find(row => row.agentId === 'neo-kimi-phoebe')).toMatchObject({
            presence     : 'benched',
            participation: {
                status: 'operator_benched',
                reason: 'paused for maintenance',
                since : '2026-11-01T00:00:00.000Z'
            },
            participationRead: {state: 'read'}
        });
        expect(poll2.states.find(row => row.agentId === 'alice')).toMatchObject({
            presence         : 'active-turn',
            beacon           : 'fresh',
            participation    : {status: 'active', reason: null, since: null},
            participationRead: {state: 'read'}
        });
    });

    test('a retained answer older than fleet.rosterRetainedMaxAgeMs reads unread again (#1622)', async () => {
        const clock = {ms: Date.parse('2026-11-11T02:00:00.000Z'), now: () => clock.ms};

        await settleAfterTimeout(clock);

        // one millisecond past the leaf's 120 s
        clock.ms += 120001;
        const poll2 = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});

        expect(poll2.capability).toMatchObject({state: 'degraded', reason: 'presence read still pending after 50 ms'});
        expect(poll2.states.every(row => row.presence === 'unknown' && row.participation === null && row.participationRead.state === 'unread')).toBe(true);
    });

    test('replacing or clearing readPresence drops any retained snapshot from a prior reader', async () => {
        let   currentMs = Date.parse('2026-11-11T02:00:00.000Z');
        const now       = () => currentMs;

        FleetManager.presenceStateOptions = {
            readPresence: async () => ({
                generatedAt: '2026-11-11T02:00:00.000Z',
                agents     : [{identity: '@alice', state: 'online', signals: {participationStatus: 'active'}}]
            })
        };

        const settled = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now});
        expect(settled.capability.state).toBe('wired');

        FleetManager.presenceStateOptions = {readPresence: never};
        const swapped = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now});

        expect(swapped.capability).toMatchObject({state: 'degraded', reason: 'presence read still pending after 50 ms'});
        expect(swapped.states[0]).toMatchObject({presence: 'unknown', participation: null, participationRead: {state: 'unread'}});
    });

    test('late presence recovery after timeout emits onLatePresence once and in-bound follow-up emits zero events (#2155)', async () => {
        const
            clock        = {ms: Date.parse('2026-11-11T02:00:00.000Z'), now: () => clock.ms},
            pending      = [],
            lateEvents   = [],
            callTool     = () => new Promise(resolve => pending.push(resolve)),
            readPresence = createPlaneWhoIsOnlineReader({callTool});

        FleetManager.lifecycleService = {
            getRegistry: () => ({
                listAgents: () => [{id: 'alice', githubUsername: 'alice'}]
            })
        };

        FleetManager.presenceStateOptions = {
            readPresence,
            onLatePresence: (payload, settledAtMs) => {
                expect(FleetManager.retainedPresenceSnapshot?.payload).toBe(payload);
                lateEvents.push({generatedAt: payload.generatedAt, settledAtMs})
            }
        };

        // 1. Poll 1 times out degraded; late settle refreshes retention and fires onLatePresence once.
        const poll1 = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});
        expect(poll1.capability.state).toBe('degraded');
        expect(lateEvents).toEqual([]);

        clock.ms += 80;
        pending.shift()(lateReport);
        await new Promise(resolve => setImmediate(resolve));

        expect(lateEvents).toEqual([{generatedAt: lateReport.generatedAt, settledAtMs: clock.ms}]);

        // 2. Cockpit re-fetches on SSE invalidation and answers inside timeout -> zero loop emission.
        const fastPoll = FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});
        await Promise.resolve();
        pending.shift()(lateReport);
        const poll2 = await fastPoll;
        await new Promise(resolve => setImmediate(resolve));

        expect(poll2.capability.state).toBe('wired');
        expect(lateEvents).toHaveLength(1);

        // 3. Even if Poll 3 times out again while retention is fresh, serving retained suppresses a storm.
        clock.ms += 5000;
        const poll3 = await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});
        expect(poll3.capability.state).toBe('wired');
        clock.ms += 80;
        pending.shift()(lateReport);
        await new Promise(resolve => setImmediate(resolve));

        expect(lateEvents).toHaveLength(1);
    });

    test('late malformed payload or swapped reader does not emit onLatePresence (#2155)', async () => {
        const
            clock      = {ms: Date.parse('2026-11-11T02:00:00.000Z'), now: () => clock.ms},
            lateEvents = [];
        let resolveFirst, resolveSecond;

        FleetManager.presenceStateOptions = {
            readPresence  : () => new Promise(resolve => { resolveFirst = resolve }),
            onLatePresence: () => lateEvents.push('first')
        };

        await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});
        resolveFirst({agents: null});
        await new Promise(resolve => setImmediate(resolve));
        expect(lateEvents).toEqual([]);

        FleetManager.presenceStateOptions = {
            readPresence  : () => new Promise(resolve => { resolveSecond = resolve }),
            onLatePresence: () => lateEvents.push('second')
        };
        await FleetManager.fleetPresenceStatus({timeoutMs: 50, now: clock.now});

        // Swap reader before the in-flight call settles.
        FleetManager.presenceStateOptions = {readPresence: never, onLatePresence: () => lateEvents.push('swapped')};
        resolveSecond(lateReport);
        await new Promise(resolve => setImmediate(resolve));

        expect(lateEvents).toEqual([]);
        expect(FleetManager.retainedPresenceSnapshot).toBeNull();
    });

    test('concurrent timed-out cold presence reads sharing one upstream call write retention before emitting onLatePresence once', async () => {
        const
            clock        = {ms: Date.parse('2026-11-11T02:00:00.000Z'), now: () => clock.ms},
            pending      = [],
            lateEvents   = [],
            readPresence = createPlaneWhoIsOnlineReader({
                callTool: () => new Promise(resolve => pending.push(resolve))
            });

        FleetManager.lifecycleService = {
            getRegistry: () => ({
                listAgents: () => [{id: 'alice', githubUsername: 'alice'}]
            })
        };

        FleetManager.presenceStateOptions = {
            readPresence,
            onLatePresence: (payload, settledAtMs) => {
                expect(FleetManager.retainedPresenceSnapshot?.payload).toBe(payload);
                expect(FleetManager.retainedPresenceSnapshot?.settledAtMs).toBe(settledAtMs);
                lateEvents.push({generatedAt: payload.generatedAt, settledAtMs})
            }
        };

        const [first, second] = await Promise.all([
            FleetManager.fleetPresenceStatus({timeoutMs: 40, now: clock.now}),
            FleetManager.fleetPresenceStatus({timeoutMs: 40, now: clock.now})
        ]);

        expect(first.capability.state).toBe('degraded');
        expect(second.capability.state).toBe('degraded');
        expect(pending).toHaveLength(1);
        expect(lateEvents).toEqual([]);

        clock.ms += 80;
        pending.shift()(lateReport);
        await new Promise(resolve => setImmediate(resolve));

        expect(FleetManager.retainedPresenceSnapshot?.payload).toBe(lateReport);
        expect(lateEvents).toEqual([{generatedAt: lateReport.generatedAt, settledAtMs: clock.ms}]);
    });

    test('rosterAxisTimeoutMs remains bounded at 4000 ms (#2155)', () => {
        expect(AiConfig.fleet.rosterAxisTimeoutMs).toBe(4000);
    });
});

test.describe('FleetManager & FleetLifecycleService harness generation wire summary (#2103)', () => {
    const
        origLifecycle = FleetManager.lifecycleService,
        origRegistry  = FleetLifecycleService.registry,
        origOptIns    = FleetLifecycleService.harnessGenerationOptIns,
        origHostGate  = FleetLifecycleService.harnessHostGate,
        origRoot      = FleetLifecycleService.harnessGenerationRoot,
        origStore     = FleetLifecycleService.harnessGenerationStore;

    test.afterEach(() => {
        FleetManager.lifecycleService                = origLifecycle;
        FleetLifecycleService.registry               = origRegistry;
        FleetLifecycleService.harnessGenerationOptIns = origOptIns;
        FleetLifecycleService.harnessHostGate        = origHostGate;
        FleetLifecycleService.harnessGenerationRoot  = origRoot;
        FleetLifecycleService.harnessGenerationStore = origStore;
        FleetLifecycleService.processes.clear()
    });

    test('projects wire-safe named refusal codes without leaking host paths or thrown diagnostics (#2103)', () => {
        const
            newId       = 'a'.repeat(64),
            rejId       = 'b'.repeat(64),
            oldId       = 'c'.repeat(64),
            admittedGen = {id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', provenAt: '2026-12-05T10:00:00.000Z'},
            store       = {
                list: ({family}) => {
                    if (family === 'antigravity') throw new Error('SYNTHETIC_LEDGER_MARKER_991 reading /Users/synthetic-secret/antigravity/ledger.json');
                    if (family === 'claude-desktop') return [admittedGen];
                    return []
                },
                readLedger: ({family}) => {
                    if (family === 'antigravity') throw new Error('SYNTHETIC_LEDGER_MARKER_991 reading /Users/synthetic-secret/antigravity/ledger.json');
                    if (family === 'claude-desktop') {
                        return {
                            version : 1,
                            admitted: [{id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', at: '2026-12-05T09:00:00.000Z'}],
                            rejected: [
                                {id: null, shortVersion: 'File Doesn\'t Exist: /Users/synthetic-secret/x/Info.plist', buildVersion: '/Users/synthetic-secret/bad', at: '2026-11-13T00:00:00.000Z', reason: 'bundle-metadata-invalid'},
                                {id: 'not-a-hex-id /Users/synthetic-secret/id', shortVersion: '18.35363.1', buildVersion: '18.35363.1', at: '2026-12-04T20:00:00.000Z', reason: 'SYNTHETIC_REJ_MARKER_441 /private/tmp/leak.app'},
                                {id: rejId, shortVersion: '18.35363.0', buildVersion: '18.35363.0', at: '2026-12-04T22:00:00.000Z', reason: 'probe-refused:app-contract-marker-missing:/Users/synthetic-secret/Managed Preferences/com.anthropic.claudefordesktop.plist'}
                            ]
                        }
                    }
                    return {version: 1, admitted: [], rejected: []}
                }
            };

        FleetManager.lifecycleService                = FleetLifecycleService;
        FleetLifecycleService.harnessGenerationRoot  = '/nonexistent/test-harnesses';
        FleetLifecycleService.harnessGenerationStore = store;
        FleetLifecycleService.harnessGenerationOptIns = {antigravity: true, 'claude-desktop': true, 'codex-desktop': true};
        FleetLifecycleService.harnessHostGate        = ({family}) => family === 'codex-desktop'
            ? {ready: false, reason: 'SYNTHETIC_HOST_GATE_772 at /Users/synthetic-secret/host-policy.plist'}
            : {ready: true, reason: null};
        FleetLifecycleService.registry               = {
            listAgents   : () => [
                {id: 'ada',   harnessType: 'claude-desktop', launchOwner: 'fleet'},
                {id: 'julia', harnessType: 'antigravity',    launchOwner: 'fleet'}
            ],
            getDefinition: id => id === 'ada'
                ? {id: 'ada', harnessType: 'claude-desktop', launchOwner: 'fleet'}
                : {id: 'julia', harnessType: 'antigravity', launchOwner: 'fleet'}
        };
        FleetLifecycleService.processes.set('ada', {
            state            : 'running',
            pid              : 12345,
            startedAt        : '2026-12-05T08:00:00.000Z',
            harnessGeneration: {family: 'claude-desktop', generationId: oldId, shortVersion: '6.6395.1', buildVersion: '6.6395.1'}
        });

        FleetManager.harnessAcquisitionStatusReader = () => [
            {family: 'claude-desktop', state: 'checked', outcome: 'rejected', lastCheckAt: '2026-12-05T12:58:17.000Z', candidateVersion: '18.35363.2', selectedVersion: '18.35363.2', reason: 'probe-refused:app-contract-marker-missing:/Users/synthetic-secret/live.plist'},
            {family: 'codex-desktop',  state: 'failed',  outcome: null,       lastCheckAt: '2026-12-05T12:59:00.000Z', candidateVersion: null,         selectedVersion: null,         reason: 'SYNTHETIC_ACQ_MARKER_553 /Users/synthetic-secret/codex.zip'}
        ];

        const
            summary  = FleetManager.fleetHarnessGenerations(),
            byFamily = Object.fromEntries(summary.map(row => [row.family, row])),
            runtime  = FleetManager.fleetRuntimeStatus(),
            cockpit  = createFleetCockpitStatus({
                agents            : FleetLifecycleService.registry.listAgents(),
                runtimeStatus     : runtime,
                harnessGenerations: summary
            }),
            wireJson = JSON.stringify(cockpit);

        FleetManager.harnessAcquisitionStatusReader = () => [
            {family: 'claude-desktop', state: 'failed', outcome: null, lastCheckAt: '2026-12-05T13:00:00.000Z', candidateVersion: '/Users/synthetic-secret/bad-ver', selectedVersion: '/Users/synthetic-secret/bad-sel', reason: 'SYNTHETIC_ACQ_MARKER_553 /Users/synthetic-secret/claude.zip'}
        ];
        const failedSummary = FleetManager.fleetHarnessGenerations();
        expect(failedSummary.find(row => row.family === 'claude-desktop')).toMatchObject({
            state           : 'failed',
            candidateVersion: null,
            selectedVersion : '18.35363.2',
            reason          : 'acquisition-failed'
        });
        expect(JSON.stringify(failedSummary)).not.toContain('SYNTHETIC_ACQ_MARKER_553');
        expect(JSON.stringify(failedSummary)).not.toContain('/Users/');

        FleetManager.harnessAcquisitionStatusReader = () => { throw new Error('reader boom') };
        expect(FleetManager.fleetHarnessGenerations().find(row => row.family === 'claude-desktop').state).toBe('pending');
        FleetManager.harnessAcquisitionStatusReader = null;

        // Zero synthetic absolute paths or arbitrary thrown diagnostic text survive into roster JSON.
        for (const forbidden of [
            '/Users/', '/Library/', '/private/',
            'SYNTHETIC_LEDGER_MARKER_991', 'SYNTHETIC_HOST_GATE_772',
            'SYNTHETIC_ACQ_MARKER_553', 'SYNTHETIC_REJ_MARKER_441'
        ]) {
            expect(wireJson).not.toContain(forbidden)
        }

        expect(byFamily['claude-desktop']).toMatchObject({
            family          : 'claude-desktop',
            optedIn         : true,
            optInReason     : null,
            state           : 'checked',
            outcome         : 'rejected',
            candidateVersion: '18.35363.2',
            selectedVersion : '18.35363.2',
            selected        : {generationId: newId, shortVersion: '18.35363.2', at: '2026-12-05T09:00:00.000Z', provenAt: '2026-12-05T10:00:00.000Z'},
            reason          : 'probe-refused:app-contract-marker-missing',
            ledgerError     : null
        });
        expect(byFamily['claude-desktop'].recentRejections).toEqual([
            {id: rejId, shortVersion: '18.35363.0', buildVersion: '18.35363.0', at: '2026-12-04T22:00:00.000Z', reason: 'probe-refused:app-contract-marker-missing'},
            {id: null,  shortVersion: '18.35363.1', buildVersion: '18.35363.1', at: '2026-12-04T20:00:00.000Z', reason: 'rejection-unclassified'},
            {id: null,  shortVersion: null,         buildVersion: null,         at: '2026-11-13T00:00:00.000Z', reason: 'bundle-metadata-invalid'}
        ]);
        expect(byFamily.antigravity).toMatchObject({
            family     : 'antigravity',
            optedIn    : true,
            state      : 'unavailable',
            selected   : null,
            ledgerError: 'ledger-unreadable',
            reason     : 'ledger-unreadable'
        });
        expect(byFamily['codex-desktop']).toMatchObject({
            family     : 'codex-desktop',
            optedIn    : false,
            optInReason: 'host-gate-refused',
            state      : 'not-opted-in',
            selected   : null,
            reason     : 'host-gate-refused'
        });

        const adaRow = cockpit.rows.find(row => row.id === 'ada');
        expect(adaRow.harnessGeneration).toMatchObject({generationId: oldId, shortVersion: '6.6395.1'});
        expect(adaRow.selectedHarnessGeneration).toMatchObject({generationId: newId, shortVersion: '18.35363.2'});
        expect(adaRow.harnessUpdateAvailable).toBe(true);
        expect(cockpit.rows.find(row => row.id === 'julia').selectedHarnessGeneration).toBeNull()
    });

    test('derives current family state and selection from live ownership and store across opt-out and unreadable-ledger transitions after a cached success (#2103)', () => {
        const
            newId       = 'd'.repeat(64),
            admittedGen = {id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', provenAt: '2026-12-05T10:00:00.000Z'};

        let ledgerFailure = null;

        FleetManager.lifecycleService                 = FleetLifecycleService;
        FleetLifecycleService.harnessGenerationRoot   = '/nonexistent/test-harnesses';
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};
        FleetLifecycleService.harnessHostGate         = () => ({ready: true, reason: null});
        FleetLifecycleService.harnessGenerationStore  = {
            list: ({family}) => {
                if (family === 'claude-desktop' && ledgerFailure) throw ledgerFailure;
                return family === 'claude-desktop' ? [admittedGen] : []
            },
            readLedger: ({family}) => {
                if (family === 'claude-desktop' && ledgerFailure) throw ledgerFailure;
                return family === 'claude-desktop'
                    ? {version: 1, admitted: [{id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', at: '2026-12-05T09:00:00.000Z'}], rejected: []}
                    : {version: 1, admitted: [], rejected: []}
            }
        };
        // Cached poll from an earlier successful check stays resident while ownership / store change.
        FleetManager.harnessAcquisitionStatusReader = () => [
            {family: 'claude-desktop', state: 'checked', outcome: 'admitted', lastCheckAt: '2026-12-05T12:00:00.000Z', candidateVersion: '18.35363.2', selectedVersion: '18.35363.2', reason: null}
        ];

        const claudeNow = () => FleetManager.fleetHarnessGenerations().find(row => row.family === 'claude-desktop');

        // Baseline: opted in + readable store.
        expect(claudeNow()).toMatchObject({
            optedIn         : true,
            state           : 'checked',
            outcome         : 'admitted',
            lastCheckAt     : '2026-12-05T12:00:00.000Z',
            candidateVersion: '18.35363.2',
            selectedVersion : '18.35363.2',
            selected        : {generationId: newId, shortVersion: '18.35363.2'},
            reason          : null,
            ledgerError     : null
        });

        // Transition 1: host gate revokes opt-out (e.g. Claude update policy removed) after cached success.
        FleetLifecycleService.harnessHostGate = () => ({
            ready : false,
            reason: '/Library/Managed Preferences/com.anthropic.claudefordesktop.plist does not set disableAutoUpdates'
        });

        const afterHostGateDrop = claudeNow();
        expect(afterHostGateDrop).toMatchObject({
            optedIn        : false,
            optInReason    : 'host-policy-missing:disable-auto-updates',
            state          : 'not-opted-in',
            selected       : null,
            selectedVersion: null,
            reason         : 'host-policy-missing:disable-auto-updates',
            // Last-check history remains available.
            outcome         : 'admitted',
            lastCheckAt     : '2026-12-05T12:00:00.000Z',
            candidateVersion: '18.35363.2'
        });
        expect(JSON.stringify(afterHostGateDrop)).not.toContain('/Library/');

        // Transition 1b: config leaf opt-out after cached success.
        FleetLifecycleService.harnessHostGate         = () => ({ready: true, reason: null});
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': false};
        expect(claudeNow()).toMatchObject({
            optedIn         : false,
            optInReason     : null,
            state           : 'not-opted-in',
            selected        : null,
            selectedVersion : null,
            reason          : null,
            outcome         : 'admitted',
            lastCheckAt     : '2026-12-05T12:00:00.000Z',
            candidateVersion: '18.35363.2'
        });

        // Transition 2: opted back in, then ledger becomes unreadable after cached success.
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};
        ledgerFailure = Object.assign(new Error('harnessGeneration: ledger-invalid — /Users/secret/claude-desktop'), {code: 'ledger-invalid'});

        const afterLedgerFail = claudeNow();
        expect(afterLedgerFail).toMatchObject({
            optedIn        : true,
            state          : 'unavailable',
            selected       : null,
            selectedVersion: null,
            ledgerError    : 'ledger-invalid',
            reason         : 'ledger-invalid',
            // Last-check history remains available.
            outcome         : 'admitted',
            lastCheckAt     : '2026-12-05T12:00:00.000Z',
            candidateVersion: '18.35363.2'
        });
        expect(JSON.stringify(afterLedgerFail)).not.toContain('/Users/');

        // Transition 3: opted back in with readable store while cached poll still says not-opted-in.
        ledgerFailure = null;
        FleetManager.harnessAcquisitionStatusReader = () => [
            {family: 'claude-desktop', state: 'not-opted-in', reason: '/Library/Managed Preferences/com.anthropic.claudefordesktop.plist does not set disableAutoUpdates'}
        ];
        expect(claudeNow()).toMatchObject({
            optedIn        : true,
            state          : 'pending',
            selectedVersion: '18.35363.2',
            selected       : {generationId: newId, shortVersion: '18.35363.2'},
            reason         : null
        });

        FleetManager.harnessAcquisitionStatusReader = null
    });

    test('projects per-seat Start-eligible selected generation and running-only pin for managed, custom-launch, and stopped seats (#2103)', () => {
        const
            oldId       = 'e'.repeat(64),
            newId       = 'f'.repeat(64),
            admittedGen = {id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', provenAt: '2026-12-05T10:00:00.000Z'};

        let adaCustomLaunch = false;

        FleetManager.lifecycleService                 = FleetLifecycleService;
        FleetLifecycleService.harnessGenerationRoot   = '/nonexistent/test-harnesses';
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};
        FleetLifecycleService.harnessHostGate         = () => ({ready: true, reason: null});
        FleetLifecycleService.harnessGenerationStore  = {
            list      : ({family}) => family === 'claude-desktop' ? [admittedGen] : [],
            readLedger: ({family}) => family === 'claude-desktop'
                ? {version: 1, admitted: [{id: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2', at: '2026-12-05T09:00:00.000Z'}], rejected: []}
                : {version: 1, admitted: [], rejected: []}
        };
        // Public listAgents redacts metadata.launch; raw getDefinition exposes it (matching FleetRegistryService).
        FleetLifecycleService.registry = {
            listAgents: () => [
                {id: 'ada',      harnessType: 'claude-desktop', launchOwner: 'fleet'},
                {id: 'grace',    harnessType: 'claude-desktop', launchOwner: 'fleet'},
                {id: 'vega',     harnessType: 'claude-desktop', launchOwner: 'fleet'},
                {id: 'released', harnessType: 'claude-desktop', launchOwner: 'external', launchOwnerSince: '2026-12-01T00:00:00.000Z'}
            ],
            getDefinition: id => {
                if (id === 'ada') {
                    return {
                        id, harnessType: 'claude-desktop', launchOwner: 'fleet',
                        ...(adaCustomLaunch ? {metadata: {launch: {command: '/usr/local/bin/custom-claude'}}} : {})
                    }
                }
                if (id === 'released') {
                    return {id, harnessType: 'claude-desktop', launchOwner: 'external', launchOwnerSince: '2026-12-01T00:00:00.000Z'}
                }
                return {id, harnessType: 'claude-desktop', launchOwner: 'fleet'}
            }
        };

        FleetLifecycleService.processes.set('ada', {
            state            : 'running', pid: 1001, startedAt: '2026-12-05T08:00:00.000Z',
            harnessGeneration: {family: 'claude-desktop', generationId: oldId, shortVersion: '6.6395.1', buildVersion: '6.6395.1'}
        });
        FleetLifecycleService.processes.set('grace', {
            state            : 'running', pid: 1002, startedAt: '2026-12-05T09:30:00.000Z',
            harnessGeneration: {family: 'claude-desktop', generationId: newId, shortVersion: '18.35363.2', buildVersion: '18.35363.2'}
        });
        // Stopped seat retains its prior lifecycle record with an old harnessGeneration pin.
        FleetLifecycleService.processes.set('vega', {
            state            : 'stopped', pid: null, startedAt: '2026-12-05T07:00:00.000Z', exitedAt: '2026-12-05T09:00:00.000Z', exitCode: 0,
            harnessGeneration: {family: 'claude-desktop', generationId: oldId, shortVersion: '6.6395.1', buildVersion: '6.6395.1'}
        });
        FleetLifecycleService.processes.set('released', {
            state            : 'running', pid: 1003, startedAt: '2026-12-05T08:00:00.000Z',
            harnessGeneration: {family: 'claude-desktop', generationId: oldId, shortVersion: '6.6395.1', buildVersion: '6.6395.1'}
        });

        const snapshot = () => createFleetCockpitStatus({
            agents            : FleetLifecycleService.registry.listAgents(),
            runtimeStatus     : FleetManager.fleetRuntimeStatus(),
            harnessGenerations: FleetManager.fleetHarnessGenerations()
        });

        const before = Object.fromEntries(snapshot().rows.map(row => [row.id, row]));

        // Managed running behind selected.
        expect(before.ada).toMatchObject({
            harnessGeneration        : {generationId: oldId, shortVersion: '6.6395.1'},
            selectedHarnessGeneration: {generationId: newId, shortVersion: '18.35363.2'},
            harnessUpdateAvailable   : true
        });
        // Managed running current.
        expect(before.grace).toMatchObject({
            harnessGeneration        : {generationId: newId, shortVersion: '18.35363.2'},
            selectedHarnessGeneration: {generationId: newId, shortVersion: '18.35363.2'},
            harnessUpdateAvailable   : false
        });
        // Stopped seat retaining prior record: no running pin, next managed Start still targets selected.
        expect(FleetLifecycleService.status('vega').harnessGeneration).toBeNull();
        expect(before.vega).toMatchObject({
            harnessGeneration        : null,
            selectedHarnessGeneration: {generationId: newId, shortVersion: '18.35363.2'},
            harnessUpdateAvailable   : false
        });
        // Released seat: Start refused, so no managed selected generation or update hint.
        expect(before.released).toMatchObject({
            harnessGeneration        : {generationId: oldId, shortVersion: '6.6395.1'},
            selectedHarnessGeneration: null,
            harnessUpdateAvailable   : false
        });

        // Transition: ada switches to a custom metadata.launch override while still holding its old running pin.
        adaCustomLaunch = true;

        const after = Object.fromEntries(snapshot().rows.map(row => [row.id, row]));
        expect(after.ada).toMatchObject({
            harnessGeneration        : {generationId: oldId, shortVersion: '6.6395.1'},
            selectedHarnessGeneration: null,
            harnessUpdateAvailable   : false
        });
        // Managed siblings remain unaffected.
        expect(after.grace.selectedHarnessGeneration).toMatchObject({generationId: newId, shortVersion: '18.35363.2'})
    });

    test('startAgent and restartAgent enforce waiting trialGenerationId before stopping or starting, and project pendingTrialGeneration (#2410)', async () => {
        const
            provenId  = 'a'.repeat(64),
            waitingId = 'b'.repeat(64),
            goneId    = 'f'.repeat(64);
        let generations = [
            {id: waitingId, shortVersion: '2.41.0', buildVersion: '2410', binaryPath: '/ag/2410'},
            {id: provenId,  shortVersion: '2.38.0', buildVersion: '2380', binaryPath: '/ag/2380', provenAt: '2026-12-10T00:00:00.000Z'}
        ];
        const
            provisions = [],
            stops      = [],
            agent      = {id: 'julia', harnessType: 'antigravity', githubUsername: 'neo-gemini-julia', launchOwner: 'fleet', metadata: {}};

        FleetLifecycleService.registry                  = {listAgents: () => [agent], getAgent: () => agent, getDefinition: () => agent};
        FleetLifecycleService.harnessGenerationOptIns   = {antigravity: true};
        FleetLifecycleService.harnessGenerationStore    = {list: () => generations, readLedger: () => ({version: 1, admitted: [], rejected: []})};
        FleetLifecycleService.processes.set('julia', {
            state            : 'running', pid: 4040, startedAt: '2026-12-24T01:00:00.000Z',
            harnessGeneration: {family: 'antigravity', generationId: provenId, shortVersion: '2.38.0', buildVersion: '2380'}
        });
        const
            origStop        = FleetManager.stopAgent.bind(FleetManager),
            origManagedRoot = FleetManager.managedRoot,
            origProvision   = FleetManager.provisionAndStartFn;

        FleetManager.managedRoot         = '/tmp/test-managed-root';
        FleetManager.stopAgent           = async id => { stops.push(id); return {success: true, id, state: 'stopped'} };
        FleetManager.provisionAndStartFn = async opts => {
            provisions.push(opts.trialGenerationId ?? null);
            return {id: opts.agentId, state: 'running', running: true, pid: 4041, startedAt: '2026-12-24T02:00:00.000Z'}
        };

        try {
            // AC-4: seat row projects proven selectedHarnessGeneration + waiting pendingTrialGeneration
            const runtimeRow = FleetManager.fleetRuntimeStatus().find(row => row.agentId === 'julia');
            expect(runtimeRow.selectedHarnessGeneration).toEqual({generationId: provenId, shortVersion: '2.38.0', buildVersion: '2380'});
            expect(runtimeRow.pendingTrialGeneration).toEqual({id: waitingId, shortVersion: '2.41.0', buildVersion: '2410'});
            const cockpitBefore = createFleetCockpitStatus({agents: [agent], runtimeStatus: FleetManager.fleetRuntimeStatus()});
            expect(cockpitBefore.rows[0].pendingTrialGeneration).toEqual({id: waitingId, shortVersion: '2.41.0', buildVersion: '2410'});

            // AC-3: proven or gone trialGenerationId refuses before stop or provision
            for (const staleId of [provenId, goneId]) {
                await expect(FleetManager.startAgent('julia', {trialGenerationId: staleId})).rejects.toMatchObject({code: 'generation-not-waiting'});
                await expect(FleetManager.restartAgent('julia', {trialGenerationId: staleId})).rejects.toMatchObject({code: 'generation-not-waiting'});
            }
            expect(stops).toEqual([]);
            expect(provisions).toEqual([]);

            // AC-2: waiting trialGenerationId passes through startAgent and restartAgent
            await FleetManager.startAgent('julia', {trialGenerationId: waitingId});
            await FleetManager.restartAgent('julia', {trialGenerationId: waitingId});
            expect(stops).toEqual(['julia']);
            expect(provisions).toEqual([waitingId, waitingId]);

            // Race: if the build stops waiting during stopAgent, restartAgent refuses before spawning
            FleetManager.stopAgent = async id => {
                stops.push(id);
                generations = [generations[1]];
                return {success: true, id, state: 'stopped'}
            };
            await expect(FleetManager.restartAgent('julia', {trialGenerationId: waitingId})).rejects.toMatchObject({code: 'generation-not-waiting'});
            expect(provisions).toHaveLength(2);
            expect(FleetManager.fleetRuntimeStatus().find(row => row.agentId === 'julia').pendingTrialGeneration).toBeUndefined();
            const cockpitAfter = createFleetCockpitStatus({agents: [agent], runtimeStatus: FleetManager.fleetRuntimeStatus()});
            expect(cockpitAfter.rows[0].pendingTrialGeneration).toBeNull()
        } finally {
            FleetManager.stopAgent           = origStop;
            FleetManager.managedRoot         = origManagedRoot;
            FleetManager.provisionAndStartFn = origProvision
        }
    })
});
