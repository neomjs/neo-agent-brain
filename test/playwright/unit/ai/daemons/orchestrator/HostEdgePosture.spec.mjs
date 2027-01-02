import {test, expect}                                                                from '@playwright/test';
import {spawn, spawnSync}                                                            from 'node:child_process';
import http                                                                          from 'node:http';
import net                                                                           from 'node:net';
import fs                                                                            from 'fs';
import os                                                                            from 'os';
import path                                                                          from 'path';
import * as yaml                                                                     from 'js-yaml';
import {buildHostEdgeEnv, HOST_EDGE_STATE_DIR_ENV}                                   from '../../../../../../src/composition/orchestrator/hostEdgeProfile.mjs';
import {ORCHESTRATOR_AUTHORITY_PROFILE, getTaskAuthorityClass, isTaskOwnedByProfile} from '../../../../../../ai/daemons/orchestrator/taskAuthority.mjs';
import {
    HOST_CHECKOUT_PROTECTED_SUBPATHS,
    assertHostCheckoutDispositionPathsAllowed,
    assertHostCheckoutNotServedPlane,
    assertHostCheckoutSqliteUnheld,
    assertHostEdgeArtifactPathAllowed,
    assertHostEdgeDataDirIsolated,
    collectHostCheckoutOrphanCandidates,
    dispositionHostCheckoutOrphans,
    isPathInsideRoot
} from '../../../../../../ai/daemons/orchestrator/hostEdgeGuard.mjs';
import {resolvePlaneDataRoot} from '../../../../../../ai/planeConfig.mjs';

/**
 * The host-edge POSTURE contract, authored falsifier-first.
 *
 * The first attempt at this change shipped a fully green suite over a defect that would have broken
 * both real Brain launches, because `test/playwright/configTemplateResolver.mjs` sets
 * `NEO_AI_ORCHESTRATOR_AUTHORITY_PROFILE ??= 'legacy-mixed'` — supplying the exact value the
 * production launchers omit. A suite that reads the ambient process env therefore cannot see a
 * missing-role defect at all.
 *
 * Every probe below is written to be UNMASKABLE by that injection. Two techniques, used
 * deliberately:
 *
 * 1. **Read the producer, not the environment.** The census asserts on what each launcher
 *    EMITS (the harness env fragments, the Compose service blocks, the plist dict, the npm
 *    script string). Those values exist on disk and in pure functions; no ambient env can
 *    supply them.
 * 2. **Build subprocess env from scratch.** The refusal probes never spread `process.env`;
 *    they pass a hand-built env and an empty dotenv file, so the resolver's injection and any
 *    contributor's local `.env` are both out of reach.
 *
 * A probe that would still pass with the implementation reverted is not a probe.
 */

const
    REPO_ROOT       = process.cwd(),
    DAEMON_ENTRY    = 'ai/daemons/orchestrator/daemon.mjs',
    HOST_EDGE_ENTRY = 'ai/daemons/orchestrator/hostEdge.mjs',
    LEGAL_PROFILES  = Object.values(ORCHESTRATOR_AUTHORITY_PROFILE),
    ROLE_ENV        = 'NEO_AI_ORCHESTRATOR_AUTHORITY_PROFILE';

/**
 * @summary The declared launcher census: every artifact that starts the orchestrator daemon as a
 * long-lived process. Launcher membership is declared intent, never derived — so the list is declared
 * here and asserted SET-EQUAL to a repo scan below rather than pinned to a count. A pinned
 * count would guard the wrong direction: the operation that actually happens is "add a launcher,
 * forget the role", and a count check passes green forever through exactly that.
 * @type {ReadonlyArray<String>}
 */
const DECLARED_LAUNCHERS = Object.freeze([
    'ai/daemons/orchestrator/hostEdge.mjs',
    'deploy/host/com.neomjs.agent-os-host-edge.plist',
    'deploy/cloud/docker-compose.dev.yml',
    'deploy/cloud/docker-compose.yml',
    'cloud/package.json',
    'package.json'
]);

/**
 * @summary Files that name the daemon entry WITHOUT launching it — the generic image entrypoint
 * (its role comes from the Compose service that sets `SERVICE_ENTRYPOINT`), sibling daemons that
 * reference the path for singleton self-detection, the lint that reads it as data, and modules whose
 * documentation cites the daemon as the consumer whose behaviour they exist to explain.
 * @type {ReadonlyArray<String>}
 */
const NON_LAUNCHER_REFERENCES = Object.freeze([
    'ai/daemons/kb-alerting/daemon.mjs',
    'ai/daemons/orchestrator/Orchestrator.mjs',
    'ai/daemons/orchestrator/daemon.mjs',
    'deploy/cloud/Dockerfile',
    'src/composition/orchestrator/hostEdgeProfile.mjs',
    'ai/scripts/lint/lint-config-template-ssot.mjs'
]);

/**
 * @summary Reads a repo-relative file as UTF-8.
 * @param {String} relPath
 * @returns {String}
 */
function readRepoFile(relPath) {
    return fs.readFileSync(path.resolve(REPO_ROOT, relPath), 'utf8');
}

/**
 * @summary Parses the host-edge LaunchAgent template's `EnvironmentVariables` dict and
 * `ProgramArguments` array out of the plist XML, without a plist dependency.
 * @returns {{env: Object<String,String>, programArguments: String[]}}
 */
function parseHostEdgePlist() {
    const
        source = readRepoFile('deploy/host/com.neomjs.agent-os-host-edge.plist'),
        env    = {};

    const
        argsBlock = source.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/),
        envBlock  = source.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/);

    for (const [, key, value] of (envBlock?.[1] ?? '').matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
        env[key] = value;
    }

    return {
        env,
        programArguments: [...(argsBlock?.[1] ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map(match => match[1])
    };
}

test.describe('#16229 — host-edge posture: every producer declares a valid role', () => {
    test('the launcher census is SET-EQUAL to a repo scan — a new launcher cannot skip the contract', () => {
        // BOTH entrypoints, because the plist now launches the portable one: a scan for the daemon
        // path alone stopped seeing the LaunchAgent the moment it was thinned, which is the census
        // going quiet at exactly the wrong moment.
        //
        // Bounded honestly: this catches a launcher that names an entrypoint by path — a Compose
        // `SERVICE_ENTRYPOINT`, a plist `ProgramArguments`, an npm script, the harness constant —
        // which is every launcher that exists. It does NOT catch one that assembles the path at
        // runtime, and no static scan would.
        //
        // `--untracked` is load-bearing, not tidiness: without it the scan reads the INDEX, so a
        // brand-new launcher file is invisible to this census until someone stages it — the census
        // would go quiet during exactly the edit it exists to catch. Observed while authoring this
        // suite: the same run passed and failed depending on whether `git add` had happened yet.
        const scanned = spawnSync(
            'git',
            ['grep', '-lE', '--untracked', 'orchestrator/(daemon|hostEdge)\\.mjs', '--', ':!test', ':!*.md'],
            {cwd: REPO_ROOT, encoding: 'utf8'}
        );

        expect(scanned.status, 'the repo scan itself must succeed — an empty result would vacuously pass').toBe(0);

        const discovered = scanned.stdout.trim().split('\n').filter(Boolean).sort();

        // Positive control on the instrument: the scan must actually be finding launcher content,
        // not returning a list that happens to match because both sides are empty.
        expect(discovered.length).toBeGreaterThan(DECLARED_LAUNCHERS.length);

        // Set-equality, both directions: an unclassified new file fails the first assertion; a
        // deleted or renamed launcher still under a stale declaration fails the second.
        expect(discovered).toEqual([...DECLARED_LAUNCHERS, ...NON_LAUNCHER_REFERENCES].sort());
        expect(DECLARED_LAUNCHERS.filter(file => NON_LAUNCHER_REFERENCES.includes(file))).toEqual([]);
    });

    test('both Compose profiles declare container-plane explicitly, never by inheritance', () => {
        for (const file of ['deploy/cloud/docker-compose.yml', 'deploy/cloud/docker-compose.dev.yml']) {
            const
                compose       = yaml.load(readRepoFile(file)),
                {environment} = compose.services.orchestrator,
                // Compose accepts both the list and the map form; normalize to a map.
                resolved = Array.isArray(environment)
                    ? Object.fromEntries(environment.map(entry => {
                        const index = entry.indexOf('=');
                        return [entry.slice(0, index), entry.slice(index + 1)];
                    }))
                    : environment;

            expect(resolved[ROLE_ENV], `${file} orchestrator must declare its role`)
                .toBe(ORCHESTRATOR_AUTHORITY_PROFILE.containerPlane);
        }
    });
});

test.describe('#16229 — the host-edge entrypoint delivers the POSTURE, not the role alone', () => {
    test('buildHostEdgeEnv resolves every key the LaunchAgent template used to carry', () => {
        const posture = buildHostEdgeEnv({stateDir: '/probe/host-edge'});

        expect(posture[ROLE_ENV]).toBe(ORCHESTRATOR_AUTHORITY_PROFILE.hostEdge);
        expect(posture.NEO_AI_DEPLOYMENT_MODE).toBe('local');
        expect(posture[HOST_EDGE_STATE_DIR_ENV]).toBe('/probe/host-edge');

        // The posture is the whole lane closure. Role alone leaves the plane-anchored
        // `orchestrator.dataDir` default and every host-edge lane at its config default — which is
        // precisely the "role, not posture" gap the first attempt left open.
        expect(posture.NEO_ORCHESTRATOR_LMS_ENABLED).toBe('true');
        // The host edge is the one process that can own the loopback Neural Link bridge every
        // seat's MCP server and the cockpit dial — a seat cannot spawn it, and the container's
        // bridge is unreachable from the host.
        expect(posture.NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED).toBe('true');
        expect(posture.NEO_ORCHESTRATOR_MLX_ENABLED).toBe('false');
        expect(posture.NEO_ORCHESTRATOR_OLLAMA_ENABLED).toBe('false');
    });

    test('every lane the posture ENABLES is one the host-edge role actually owns', () => {
        // A posture that enables a lane the role does not own is a contradiction the config layer
        // cannot catch: the enable flag is honoured, the authority filter drops the lane, and the
        // operator reads an enabled flag that does nothing.
        const enabledLanes = {
            NEO_ORCHESTRATOR_LMS_ENABLED      : 'lms',
            NEO_ORCHESTRATOR_MLX_ENABLED      : 'mlx',
            NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED: 'neuralLinkBridge',
            NEO_ORCHESTRATOR_OLLAMA_ENABLED   : 'ollama'
        };
        const posture = buildHostEdgeEnv({stateDir: '/probe/host-edge'});

        for (const [envKey, taskName] of Object.entries(enabledLanes)) {
            if (posture[envKey] === 'true') {
                expect(
                    isTaskOwnedByProfile({profile: ORCHESTRATOR_AUTHORITY_PROFILE.hostEdge, taskName}),
                    `${envKey} is enabled but "${taskName}" is a ${getTaskAuthorityClass(taskName)} lane`
                ).toBe(true);
            }
        }
    });

    test('the state-dir default is absolute and outside any checkout', () => {
        const stateDir = buildHostEdgeEnv({})[HOST_EDGE_STATE_DIR_ENV];

        expect(path.isAbsolute(stateDir)).toBe(true);
        expect(stateDir.startsWith(os.homedir())).toBe(true);
        expect(stateDir.startsWith(REPO_ROOT)).toBe(false);
    });

    test('`npm run ai:host-edge` is invocable on Windows — no shell env-assignment prefix', () => {
        const {scripts} = JSON.parse(readRepoFile('package.json'));

        expect(scripts['ai:host-edge']).toBeDefined();
        // `FOO=bar node …` is sh syntax; cmd.exe runs it as a command named `FOO=bar`. A
        // platform-neutral sentence over sh-only syntax is the drift this row exists to stop.
        expect(scripts['ai:host-edge']).not.toMatch(/^\s*[A-Z_][A-Z0-9_]*=/);
        expect(scripts['ai:host-edge']).toContain(HOST_EDGE_ENTRY);
    });

    test('the LaunchAgent is a SUPERVISION wrapper — it no longer carries the posture', () => {
        const {env, programArguments} = parseHostEdgePlist();

        // Thinning is the point: the plist supervises the portable entrypoint instead of
        // re-stating what the entrypoint owns, so the two cannot drift.
        expect(programArguments).toContain(HOST_EDGE_ENTRY);
        expect(programArguments).not.toContain(DAEMON_ENTRY);

        for (const key of Object.keys(buildHostEdgeEnv({stateDir: '/probe/host-edge'}))) {
            if (key === HOST_EDGE_STATE_DIR_ENV) continue; // the one machine-specific coordinate

            expect(env, `the plist must not restate ${key} — the entrypoint owns it`).not.toHaveProperty(key);
        }
    });
});

test.describe('#16229 — a refused launch is a genuine no-op', () => {
    /**
     * @summary Spawns the daemon with a HAND-BUILT env (never `process.env`) and an empty dotenv
     * file, so neither the Playwright resolver injection nor a contributor's local `.env` can
     * supply the role under test.
     * @param {Object} [roleEnv] Extra env entries, e.g. an invalid role.
     * @returns {{status: Number, stderr: String, stateDir: String, created: Boolean}}
     */
    function probeRefusal(roleEnv = {}) {
        const
            tmpRoot      = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-16229-refusal-')),
            stateDir     = path.join(tmpRoot, 'orchestrator'),
            emptyEnvFile = path.join(tmpRoot, 'empty.env');

        fs.writeFileSync(emptyEnvFile, '');

        try {
            const result = spawnSync(process.execPath, [DAEMON_ENTRY], {
                cwd     : REPO_ROOT,
                encoding: 'utf8',
                timeout : 60000,
                env     : {
                    DOTENV_CONFIG_PATH     : emptyEnvFile,
                    HOME                   : process.env.HOME,
                    NEO_AI_ORCHESTRATOR_DIR: stateDir,
                    PATH                   : process.env.PATH,
                    ...roleEnv
                }
            });

            return {
                created: fs.existsSync(stateDir),
                status : result.status,
                stderr : `${result.stderr ?? ''}${result.stdout ?? ''}`,
                stateDir
            };
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true});
        }
    }

    test('no role at all: exits non-zero and writes ZERO plane state', () => {
        const {created, status, stderr} = probeRefusal();

        expect(status, `expected a refusal, got status ${status}: ${stderr}`).not.toBe(0);
        // The severity is not the exit code. `startOrchestrator` runs `ensureDirSync` and then
        // `enforceSingleton`, which SIGTERMs whatever live orchestrator holds the PID file — so a
        // guard placed after it lets a misconfigured launch reap the correct one before dying.
        expect(created, 'a refused launch must not create its state directory').toBe(false);
    });

    test('an invalid role: exits non-zero, names the legal set, and writes ZERO plane state', () => {
        const {created, status, stderr} = probeRefusal({[ROLE_ENV]: 'typo-role'});

        expect(status, `expected a refusal, got status ${status}: ${stderr}`).not.toBe(0);
        expect(stderr).toContain('typo-role');
        expect(created, 'an invalid role must not create its state directory').toBe(false);
    });

    test('retired NEO_ORCHESTRATOR_BRIDGE_DAEMON_ENABLED=true refuses before enforceSingleton and names wake/receiver.mjs (#2555)', () => {
        const {created, status, stderr} = probeRefusal({
            [ROLE_ENV]                            : ORCHESTRATOR_AUTHORITY_PROFILE.hostEdge,
            NEO_AI_DEPLOYMENT_MODE                : 'local',
            NEO_ORCHESTRATOR_BRIDGE_DAEMON_ENABLED: 'true'
        });

        expect(status, `expected a refusal, got status ${status}: ${stderr}`).not.toBe(0);
        expect(stderr).toContain('ai/daemons/wake/receiver.mjs');
        expect(created, 'a refused retired bridgeDaemon launch must not create its state directory').toBe(false);
    });

    test('POSITIVE CONTROL: the same probe with a valid role gets PAST the guard', () => {
        // Without this control the two refusals above prove nothing — any startup failure
        // (a missing module, a bad cwd) would satisfy them. This asserts the probe harness itself
        // is capable of reaching the boot path, so the refusals are attributable to the role.
        const {created, stderr} = probeRefusal({
            [ROLE_ENV]                              : ORCHESTRATOR_AUTHORITY_PROFILE.hostEdge,
            NEO_AI_DEPLOYMENT_MODE                  : 'local',
            NEO_ORCHESTRATOR_LMS_ENABLED            : 'false',
            NEO_ORCHESTRATOR_MLX_ENABLED            : 'false',
            NEO_ORCHESTRATOR_OLLAMA_ENABLED         : 'false',
            NEO_ORCHESTRATOR_CHROMA_DAEMON_ENABLED  : 'false',
            NEO_ORCHESTRATOR_EMBED_DAEMON_ENABLED   : 'false',
            NEO_ORCHESTRATOR_MESSAGE_DAEMON_ENABLED : 'false',
            NEO_ORCHESTRATOR_DEV_SERVER_ENABLED     : 'false',
            NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED      : 'false',
            NEO_ORCHESTRATOR_SWARM_HEARTBEAT_ENABLED: 'false'
        });

        expect(created, `a valid role must reach the boot path and create its state dir: ${stderr}`).toBe(true);
    });
});

test.describe('#16229 — the ADR carries the amended default clause', () => {
    test('ADR 0019 §10.8 no longer states container-plane as the canonical authorityProfile default', () => {
        // Normalized: the original clause wrapped mid-sentence, and a line-break change must not
        // be able to make this pass.
        const adr = readRepoFile('learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md')
            .replace(/\s+/g, ' ');

        // The behaviour change and the decision record land together, or the record is a lie about
        // a shipped system. Asserted against the OPERATIVE sentence, not the bare string: the
        // amendment note quotes the superseded wording on purpose, and a record that cannot show
        // what it changed is worth less than one that never stated the default.
        expect(adr).not.toContain(
            'The canonical leaf defaults are `deploymentMode=cloud` and `authorityProfile=container-plane`'
        );
        expect(adr).toContain('`authorityProfile` has NO default — a role is declared, never inherited');
    });
});

test.describe('#61 — host-edge is graphless: zero container-plane modules or artifacts, fail-loud guard', () => {
    /**
     * Independent test-owned path-component check (never reusing the guard under test).
     * @param {String} target
     * @param {String} root
     * @returns {Boolean}
     */
    function independentlyInside(target, root) {
        const rel = path.relative(root, target);
        return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    }

    /**
     * Independent OS-level open-FD + mapped-file inspection from OUTSIDE the child process
     * (zero JS hooks; covers native C++ opens and `.node` native addons alike).
     * @param {Number} pid
     * @returns {String[]}
     */
    function inspectProcessOsHandles(pid) {
        const paths = new Set();

        if (process.platform === 'linux') {
            for (const entry of fs.readdirSync(`/proc/${pid}/fd`)) {
                try {
                    paths.add(fs.readlinkSync(`/proc/${pid}/fd/${entry}`));
                } catch { /* transient fd */ }
            }
            for (const line of fs.readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
                const idx = line.indexOf('/');
                if (idx !== -1) {
                    paths.add(line.slice(idx).trim());
                }
            }
            return [...paths];
        }

        if (process.platform === 'darwin') {
            const res = spawnSync('lsof', ['-Fn', '-p', String(pid)], {encoding: 'utf8', timeout: 10000});
            if (res.status !== 0) {
                throw new Error(`lsof failed for pid ${pid}: ${res.stderr}`);
            }
            for (const line of res.stdout.split('\n')) {
                if (line.startsWith('n/')) {
                    paths.add(line.slice(1).trim());
                }
            }
            return [...paths];
        }

        return [];
    }

    test('AC-1 + AC-3: cold `hostEdge.mjs` boot with default elected lanes (`lms` + `neuralLinkBridge` via isolated loopback stand-ins) loads ZERO container-plane modules/addons and holds ZERO plane/SQLite OS FDs after first poll', async () => {
        const
            tmpRoot            = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-61-host-edge-boot-')),
            stateDir           = path.join(tmpRoot, 'host-edge'),
            relocatedPlaneRoot = path.join(tmpRoot, 'relocated-plane-data'),
            emptyEnvFile       = path.join(tmpRoot, 'empty.env'),
            observerFile       = path.join(tmpRoot, 'independent-observer.mjs'),
            reportFile         = path.join(tmpRoot, 'observer-report.json'),
            rawPlaneRoot       = path.join(REPO_ROOT, '.neo-ai-data'),
            planeRoot          = fs.existsSync(rawPlaneRoot)
                ? fs.realpathSync(rawPlaneRoot)
                : path.join(fs.realpathSync(REPO_ROOT), '.neo-ai-data'),
            realRelocatedRoot  = path.join(fs.realpathSync(tmpRoot), 'relocated-plane-data');

        fs.writeFileSync(emptyEnvFile, '');

        // Isolated loopback stand-ins for the two default elected host-edge lanes (`lms` HTTP +
        // `neuralLinkBridge` TCP) so the witness exercises the real default posture and its first
        // elected poll without touching live host LM Studio or Neural Link services.
        let lmsHits      = 0;
        let nlBridgeHits = 0;
        const nlSockets  = new Set();

        const lmsServer = http.createServer((req, res) => {
            lmsHits++;
            res.writeHead(200, {'connection': 'close', 'content-type': 'application/json'});
            res.end(JSON.stringify({data: [{id: 'standin-model'}]}));
        });
        await new Promise(resolve => lmsServer.listen(0, '127.0.0.1', resolve));
        const lmsPort = lmsServer.address().port;

        const nlServer = net.createServer(socket => {
            nlBridgeHits++;
            nlSockets.add(socket);
            socket.once('close', () => nlSockets.delete(socket));
            socket.end();
        });
        await new Promise(resolve => nlServer.listen(0, '127.0.0.1', resolve));
        const nlPort = nlServer.address().port;

        // Independent preload observer: imports ZERO Neo/Brain guard code, records every resolved
        // module URL and every raw `node:fs` / `node:fs/promises` touch during cold `hostEdge.mjs`
        // boot + first elected poll, and flushes its report on SIGUSR2 after the parent confirms
        // both elected lanes ran and inspects OS-level FDs/mappings.
        fs.writeFileSync(observerFile, `
            import fs                                     from 'node:fs';
            import fsPromises                             from 'node:fs/promises';
            import {registerHooks, syncBuiltinESMExports} from 'node:module';
            import path                                   from 'node:path';
            import {fileURLToPath}                        from 'node:url';

            const rawRealpath  = fs.realpathSync;
            const rawWriteFile = fs.writeFileSync;
            const rawRename    = fs.renameSync;
            const reportPath   = process.env.NEO_61_OBSERVER_REPORT;
            const resolvedUrls = [];
            const fsTouches    = [];

            function resolveBest(target) {
                if (typeof target !== 'string' && !Buffer.isBuffer(target) && !(target instanceof URL)) return null;
                const str = target instanceof URL
                    ? (target.protocol === 'file:' ? fileURLToPath(target) : null)
                    : Buffer.isBuffer(target) ? target.toString('utf8') : target;
                if (!str) return null;
                const abs = path.resolve(str);
                try { return rawRealpath(abs); } catch {
                    try { return path.join(rawRealpath(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
                }
            }

            registerHooks({
                resolve(specifier, context, nextResolve) {
                    const res = nextResolve(specifier, context);
                    resolvedUrls.push({specifier, url: res?.url || ''});
                    return res;
                }
            });

            for (const m of ['openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'createReadStream', 'createWriteStream', 'open', 'readFile', 'writeFile', 'appendFile', 'mkdir']) {
                const orig = fs[m];
                if (typeof orig !== 'function') continue;
                fs[m] = function(target, ...rest) {
                    const p = resolveBest(target);
                    if (p) fsTouches.push({method: 'fs.' + m, path: p});
                    return orig.call(this, target, ...rest);
                };
            }

            for (const m of ['open', 'readFile', 'writeFile', 'appendFile', 'mkdir']) {
                const orig = fsPromises[m];
                if (typeof orig !== 'function') continue;
                fsPromises[m] = function(target, ...rest) {
                    const p = resolveBest(target);
                    if (p) fsTouches.push({method: 'fs.promises.' + m, path: p});
                    return orig.call(this, target, ...rest);
                };
            }

            syncBuiltinESMExports();

            process.on('SIGUSR2', () => {
                rawWriteFile(reportPath + '.tmp', JSON.stringify({resolvedUrls, fsTouches}), 'utf8');
                rawRename(reportPath + '.tmp', reportPath);
            });
        `);

        let child = null;
        try {
            let stdout = '';
            let stderr = '';

            // Default host-edge posture: neither `NEO_ORCHESTRATOR_LMS_ENABLED` nor
            // `NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED` is overridden, so `buildHostEdgeEnv()` elects both.
            child = spawn(
                process.execPath,
                ['--import', `file://${observerFile}`, HOST_EDGE_ENTRY],
                {
                    cwd  : REPO_ROOT,
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env  : {
                        DOTENV_CONFIG_PATH               : emptyEnvFile,
                        HOME                             : process.env.HOME,
                        NEO_61_OBSERVER_REPORT           : reportFile,
                        NEO_AI_ORCHESTRATOR_DIR          : stateDir,
                        NEO_NL_PORT                      : String(nlPort),
                        NEO_OPENAI_COMPATIBLE_HOST       : `http://127.0.0.1:${lmsPort}`,
                        NEO_ORCHESTRATOR_LMS_PORT        : String(lmsPort),
                        NEO_ORCHESTRATOR_POLL_INTERVAL_MS: '250',
                        NEO_PLANE_DATA_ROOT              : relocatedPlaneRoot,
                        PATH                             : process.env.PATH
                    }
                }
            );

            child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
            child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

            const receiptPath     = path.join(stateDir, 'orchestrator-authority.json');
            const logPath         = path.join(stateDir, 'orchestrator.log');
            const nlDeferText     = `Neural Link Bridge port ${nlPort} held by an external instance`;
            const hasNlBridgeWork = () =>
                nlBridgeHits >= 1 ||
                (fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes(nlDeferText));
            const deadline        = Date.now() + 25000;
            while (
                !(fs.existsSync(receiptPath) && fs.existsSync(logPath) && lmsHits >= 1 && hasNlBridgeWork()) &&
                child.exitCode === null &&
                Date.now() < deadline
            ) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }

            // Let the in-flight lms livenessProbe response parse & supervisor continuation settle.
            await new Promise(resolve => setTimeout(resolve, 100));

            expect(child.exitCode, `cold hostEdge.mjs exited early: ${stderr}\n${stdout}`).toBeNull();
            expect(fs.existsSync(receiptPath), `authority receipt missing: ${stderr}\n${stdout}`).toBe(true);
            expect(fs.existsSync(logPath), `orchestrator.log missing: ${stderr}\n${stdout}`).toBe(true);
            expect(lmsHits, `default elected lms lane must probe stand-in: ${stderr}\n${stdout}`).toBeGreaterThanOrEqual(1);
            expect(
                hasNlBridgeWork(),
                `default elected neuralLinkBridge lane must reconcile or probe stand-in port ${nlPort}: ${stderr}\n${stdout}`
            ).toBe(true);

            const logContent   = fs.readFileSync(logPath, 'utf8');
            const disabledLine = logContent.split('\n').find(line => line.includes('[Orchestrator] Not running ')) || '';
            expect(logContent).toContain('authorityProfile=host-edge');
            expect(disabledLine, 'default host-edge posture must elect lms').not.toMatch(/\blms\b/);
            expect(disabledLine, 'default host-edge posture must elect neuralLinkBridge').not.toMatch(/\bneuralLinkBridge\b/);

            // #3077: the host edge leaves its process start record, naming the commit it started from.
            const startRecord = JSON.parse(fs.readFileSync(path.join(stateDir, 'process-start.json'), 'utf8'));
            expect(startRecord).toMatchObject({component: 'host-edge', pid: child.pid});
            expect(startRecord.revision, 'the checkout HEAD captured once at start').toBe(
                spawnSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).stdout.trim()
            );
            expect(fs.statSync(path.join(stateDir, 'process-start.json')).mode & 0o777).toBe(0o600);

            // Inspect OS-level FDs and mapped binaries AFTER first elected poll while child is LIVE.
            const osHandles = inspectProcessOsHandles(child.pid);

            // Flush independent JS module/FS observer report after first elected work completed.
            child.kill('SIGUSR2');
            const reportDeadline = Date.now() + 5000;
            while (!fs.existsSync(reportFile) && child.exitCode === null && Date.now() < reportDeadline) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            expect(fs.existsSync(reportFile), `observer report not flushed on SIGUSR2: ${stderr}\n${stdout}`).toBe(true);

            const closed = new Promise(resolve => child.once('close', resolve));
            child.kill('SIGTERM');
            await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))]);
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            child = null;

            const {resolvedUrls, fsTouches} = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
            const independentForbiddenPatterns = [
                /(?:^|\/)better-sqlite3(?:\/|$)/i,
                /(?:^|:)sqlite$/i,
                /(?:^|\/)chromadb(?:\/|$)/i,
                /@google\/generative-ai/i,
                /\/ai\/services\.mjs$/,
                /\/ai\/graph\/storage\/SQLite\.mjs$/,
                /\/ai\/services\/memory-core\/GraphService\.mjs$/,
                /\/ai\/mcp\/server\/(?:memory-core|knowledge-base|neural-link)\/logger\.mjs$/,
                /\/ai\/daemons\/orchestrator\/Orchestrator\.mjs$/
            ];

            expect(resolvedUrls.length).toBeGreaterThan(10);
            expect(
                resolvedUrls.some(({url}) => /providerReadinessHelper\.mjs$/i.test(url)),
                'elected lms livenessProbe must have dynamically loaded providerReadinessHelper.mjs under the armed guard'
            ).toBe(true);
            const forbiddenModules = resolvedUrls.filter(({specifier, url}) =>
                independentForbiddenPatterns.some(rx => rx.test(specifier) || rx.test(url))
            );
            expect(forbiddenModules, 'cold hostEdge.mjs + elected lanes must resolve zero container-plane modules').toEqual([]);

            // Positive control on independent JS FS observer: must capture host-local writes.
            const realStateDir = fs.realpathSync(stateDir);
            expect(
                fsTouches.some(entry => entry.path === path.join(realStateDir, 'orchestrator-authority.json')),
                'independent FS observer must capture orchestrator-authority.json write'
            ).toBe(true);
            expect(
                fsTouches.some(entry => entry.path === path.join(realStateDir, 'orchestrator.log')),
                'independent FS observer must capture orchestrator.log write'
            ).toBe(true);

            const planeArtifactTouches = fsTouches.filter(entry =>
                independentlyInside(entry.path, planeRoot) || independentlyInside(entry.path, realRelocatedRoot)
            );
            expect(planeArtifactTouches, 'cold hostEdge.mjs + elected lanes must open zero container-plane artifacts').toEqual([]);

            // OS kernel FD/maps witness (Linux /proc/<pid> & macOS lsof): covers native opens & addons.
            if (process.platform === 'linux' || process.platform === 'darwin') {
                expect(osHandles.length, 'OS FD/maps probe must observe the live host-edge PID').toBeGreaterThan(0);
                expect(
                    osHandles.some(p => p.includes(path.basename(process.execPath)) || p.includes(REPO_ROOT)),
                    'OS FD/maps probe positive control must include live node executable or repo cwd'
                ).toBe(true);

                const osPlaneHandles = osHandles.filter(p =>
                    independentlyInside(p, planeRoot) || independentlyInside(p, realRelocatedRoot)
                );
                const osSqliteHandles = osHandles.filter(p => /\.sqlite(?:-wal|-shm)?$/i.test(p));
                const osNativeAddons  = osHandles.filter(p => /\.node$/i.test(p));

                expect(osPlaneHandles, 'OS FD/maps probe must find zero handles inside container-plane roots').toEqual([]);
                expect(osSqliteHandles, 'OS FD/maps probe must find zero open SQLite/WAL/SHM handles').toEqual([]);
                expect(osNativeAddons, 'OS FD/maps probe must find zero mapped .node native addons').toEqual([]);
            }
        } finally {
            if (child && child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            for (const socket of nlSockets) {
                socket.destroy();
            }
            lmsServer.closeAllConnections?.();
            await new Promise(resolve => lmsServer.close(() => resolve()));
            await new Promise(resolve => nlServer.close(() => resolve()));
            fs.rmSync(tmpRoot, {force: true, recursive: true});
        }
    });

    test('AC-2: armed cold host-edge guard fails loud on forbidden imports (`better-sqlite3`, `node:sqlite`), `process.dlopen`, and 1-path/2-path FS opens across checkout + relocated plane roots', () => {
        const
            tmpRoot            = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-61-guard-')),
            stateDir           = path.join(tmpRoot, 'host-edge'),
            relocatedPlaneRoot = path.join(tmpRoot, 'relocated-plane-data'),
            emptyEnvFile       = path.join(tmpRoot, 'empty.env');

        fs.writeFileSync(emptyEnvFile, '');

        try {
            const probeScript = `
                import fs from 'node:fs';
                import {openSync} from 'node:fs';
                import fsPromises from 'node:fs/promises';
                import {createRequire} from 'node:module';
                import path from 'node:path';

                const {applyHostEdgePosture}               = await import('./ai/daemons/orchestrator/hostEdge.mjs');
                const {installHostEdgeContainerPlaneGuard} = await import('./ai/daemons/orchestrator/hostEdgeGuard.mjs');
                applyHostEdgePosture();
                installHostEdgeContainerPlaneGuard();

                // Daemon and fs-extra are imported AFTER the guard is armed (matching cold hostEdge.mjs).
                // bootOrchestratorCli() merges AiConfig-resolved plane roots (including relocated NEO_PLANE_DATA_ROOT).
                const {bootOrchestratorCli} = await import('./ai/daemons/orchestrator/daemon.mjs');
                const {default: fsExtra}    = await import('fs-extra');
                await bootOrchestratorCli();

                const req = createRequire(import.meta.url);
                const importTargets = [
                    './ai/services.mjs',
                    './ai/services/memory-core/GraphService.mjs',
                    './ai/graph/storage/SQLite.mjs',
                    './ai/mcp/server/memory-core/logger.mjs',
                    'better-sqlite3',
                    'node:sqlite'
                ];
                const importOutcomes = [];
                for (const target of importTargets) {
                    try {
                        await import(target);
                        importOutcomes.push({target, refused: false});
                    } catch (error) {
                        importOutcomes.push({target, refused: true, message: error.message});
                    }
                }

                // Also verify CJS require('node:sqlite') and native addon loading via process.dlopen fail loud.
                const nativeOutcomes = [];
                for (const [label, invoke] of [
                    ['cjs require(node:sqlite)', () => req('node:sqlite')],
                    ['process.dlopen(.node)',    () => process.dlopen({exports: {}}, path.join(process.cwd(), 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'))]
                ]) {
                    try {
                        invoke();
                        nativeOutcomes.push({label, refused: false});
                    } catch (error) {
                        nativeOutcomes.push({label, refused: true, message: error.message});
                    }
                }

                const repoRoot       = process.cwd();
                const relocatedRoot  = process.env.NEO_PLANE_DATA_ROOT;
                const graphPath      = path.join(repoRoot, '.neo-ai-data', 'sqlite', 'memory-core-graph.sqlite');
                const logPath        = path.join(repoRoot, '.neo-ai-data', 'logs', 'mc-server-guard-probe.log');
                const dotdotPath     = path.join(repoRoot, '.neo-ai-data', '..hidden-probe', 'graph.sqlite');
                const relocatedGraph = path.join(relocatedRoot, 'sqlite', 'memory-core-graph.sqlite');
                const hostLocalProbe = path.join(process.env.NEO_AI_ORCHESTRATOR_DIR, 'host-local-ok.txt');
                fs.writeFileSync(hostLocalProbe, 'ok', 'utf8');

                const fsProbes = [
                    ['fs.openSync(sqlite)',          () => fs.openSync(graphPath, 'a+')],
                    ['named openSync(sqlite)',       () => openSync(graphPath, 'a+')],
                    ['fs.promises.open(log)',        () => fsPromises.open(logPath, 'a')],
                    ['fs.appendFileSync(log)',       () => fs.appendFileSync(logPath, 'probe')],
                    ['fs.createWriteStream(log)',    () => fs.createWriteStream(logPath)],
                    ['fs.readFileSync(..hidden)',    () => fs.readFileSync(dotdotPath, 'utf8')],
                    ['fs.mkdirSync(..hidden)',       () => fs.mkdirSync(path.dirname(dotdotPath), {recursive: true})],
                    ['fs.readdirSync(planeRoot)',    () => fs.readdirSync(path.join(repoRoot, '.neo-ai-data'))],
                    ['fs.copyFileSync(host->plane)', () => fs.copyFileSync(hostLocalProbe, logPath)],
                    ['fs.renameSync(host->plane)',   () => fs.renameSync(hostLocalProbe, logPath)],
                    ['fs.openSync(relocated plane)', () => fs.openSync(relocatedGraph, 'a+')],
                    ['fsExtra.ensureDirSync',        () => fsExtra.ensureDirSync(path.dirname(dotdotPath))],
                    ['fsExtra.writeFileSync(log)',   () => fsExtra.writeFileSync(logPath, 'probe')]
                ];
                const fsOutcomes = [];
                for (const [label, invoke] of fsProbes) {
                    try {
                        await invoke();
                        fsOutcomes.push({label, refused: false});
                    } catch (error) {
                        fsOutcomes.push({label, refused: true, message: error.message});
                    }
                }

                const hostLocalOk = fs.readFileSync(hostLocalProbe, 'utf8') === 'ok';

                process.stdout.write('GUARD_OUTCOMES:' + JSON.stringify({
                    importOutcomes,
                    nativeOutcomes,
                    fsOutcomes,
                    hostLocalOk,
                    dotdotCreated    : fs.existsSync(path.dirname(dotdotPath)),
                    logCreated       : fs.existsSync(logPath),
                    relocatedCreated : fs.existsSync(relocatedGraph)
                }) + '\\n');
                process.exit(0);
            `;

            const result = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
                cwd     : REPO_ROOT,
                encoding: 'utf8',
                timeout : 30000,
                env     : {
                    DOTENV_CONFIG_PATH                : emptyEnvFile,
                    HOME                              : process.env.HOME,
                    NEO_AI_ORCHESTRATOR_DIR           : stateDir,
                    NEO_ORCHESTRATOR_LMS_ENABLED      : 'false',
                    NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED: 'false',
                    NEO_PLANE_DATA_ROOT               : relocatedPlaneRoot,
                    PATH                              : process.env.PATH
                }
            });

            expect(result.status, `guard probe failed: ${result.stderr}\n${result.stdout}`).toBe(0);

            const marker = result.stdout.split('\n').find(line => line.startsWith('GUARD_OUTCOMES:'));
            expect(marker, `missing guard output: ${result.stdout}`).toBeTruthy();

            const parsed = JSON.parse(marker.slice('GUARD_OUTCOMES:'.length));
            for (const outcome of parsed.importOutcomes) {
                expect(outcome.refused, `${outcome.target} must be refused under host-edge`).toBe(true);
                expect(outcome.message).toContain('[host-edge]');
                expect(outcome.message).toContain('resolved:');
            }

            for (const outcome of parsed.nativeOutcomes) {
                expect(outcome.refused, `${outcome.label} must be refused under host-edge`).toBe(true);
                expect(outcome.message).toContain('[host-edge]');
            }

            for (const outcome of parsed.fsOutcomes) {
                expect(outcome.refused, `${outcome.label} must be refused under host-edge`).toBe(true);
                expect(outcome.message).toContain('[host-edge]');
            }

            expect(parsed.hostLocalOk, 'host-local stateDir writes must remain allowed').toBe(true);
            expect(parsed.dotdotCreated, 'refused ..hidden probe must not be created').toBe(false);
            expect(parsed.logCreated, 'refused server log probe must not be created').toBe(false);
            expect(parsed.relocatedCreated, 'refused relocated-plane probe must not be created').toBe(false);
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true});
        }
    });

    test('AC-2: path-component containment rejects `.neo-ai-data`, children, and `..`-prefixed basenames while allowing sibling prefix paths', () => {
        const planeRoot = path.join(REPO_ROOT, '.neo-ai-data');

        expect(isPathInsideRoot(planeRoot, planeRoot)).toBe(true);
        expect(isPathInsideRoot(path.join(planeRoot, 'sqlite', 'memory-core-graph.sqlite'), planeRoot)).toBe(true);
        expect(isPathInsideRoot(path.join(planeRoot, '..hidden'), planeRoot)).toBe(true);
        expect(isPathInsideRoot(path.join(planeRoot, 'sub', '..nested'), planeRoot)).toBe(true);
        expect(isPathInsideRoot(path.join(REPO_ROOT, '.neo-ai-data-sibling'), planeRoot)).toBe(false);
        expect(isPathInsideRoot(REPO_ROOT, planeRoot)).toBe(false);

        expect(() => assertHostEdgeDataDirIsolated({dataDir: planeRoot})).toThrow(/\[host-edge\].*\.neo-ai-data/);
        expect(() => assertHostEdgeDataDirIsolated({dataDir: path.join(planeRoot, '..hidden')})).toThrow(/\[host-edge\].*\.\.hidden/);
        expect(() => assertHostEdgeArtifactPathAllowed({targetPath: path.join(planeRoot, '..hidden', 'graph.sqlite')})).toThrow(/\[host-edge\].*\.\.hidden/);
        expect(assertHostEdgeDataDirIsolated({dataDir: path.join(REPO_ROOT, '.neo-ai-data-sibling')})).toContain('.neo-ai-data-sibling');
    });

    test('AC-2: host-edge refuses a dataDir inside `.neo-ai-data` (ordinary + `..`-prefixed) or a relocated `NEO_PLANE_DATA_ROOT`, naming the resolved path', () => {
        const
            tmpRoot            = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-61-plane-dir-')),
            relocatedPlaneRoot = path.join(tmpRoot, 'relocated-plane-data'),
            emptyEnvFile       = path.join(tmpRoot, 'empty.env'),
            probeCases         = [
                {dir: path.join(REPO_ROOT, '.neo-ai-data', `neo-61-refusal-probe-${process.pid}`), envExtra: {}},
                {dir: path.join(REPO_ROOT, '.neo-ai-data', `..neo-61-dotdot-probe-${process.pid}`), envExtra: {}},
                {dir: path.join(relocatedPlaneRoot, 'orchestrator'), envExtra: {NEO_PLANE_DATA_ROOT: relocatedPlaneRoot}}
            ];

        fs.writeFileSync(emptyEnvFile, '');

        try {
            for (const {dir: planeProbeDir, envExtra} of probeCases) {
                const result = spawnSync(process.execPath, [HOST_EDGE_ENTRY], {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 30000,
                    env     : {
                        DOTENV_CONFIG_PATH                : emptyEnvFile,
                        HOME                              : process.env.HOME,
                        NEO_AI_ORCHESTRATOR_DIR           : planeProbeDir,
                        NEO_ORCHESTRATOR_LMS_ENABLED      : 'false',
                        NEO_ORCHESTRATOR_NL_BRIDGE_ENABLED: 'false',
                        PATH                              : process.env.PATH,
                        ...envExtra
                    }
                });

                expect(result.status, `${planeProbeDir} must exit non-zero`).not.toBe(0);
                expect(`${result.stderr}${result.stdout}`).toContain('[host-edge]');
                expect(`${result.stderr}${result.stdout}`).toContain(path.basename(planeProbeDir));
                expect(fs.existsSync(planeProbeDir), `refused boot must create zero dirs at ${planeProbeDir}`).toBe(false);
            }
        } finally {
            for (const {dir: planeProbeDir} of probeCases) {
                fs.rmSync(planeProbeDir, {force: true, recursive: true});
            }
            fs.rmSync(tmpRoot, {force: true, recursive: true});
        }
    });
});

test.describe('#2220 — host-checkout orphan disposition, concepts/ fail-closed guard, and incident protocol hygiene', () => {
    test('AC-2: dry-run enumerates only orphaned host-checkout artifacts and --apply moves memory-core-graph.sqlite* into .neo-ai-data/backups/ while removing retired logs/state and preserving concepts/ and fleet/ byte-for-byte', () => {
        const
            tmpRepo       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-2220-orphan-disposition-')),
            planeRoot     = resolvePlaneDataRoot({rootDir: tmpRepo}),
            sqliteDir     = path.join(planeRoot, 'sqlite'),
            logsDir       = path.join(planeRoot, 'logs'),
            wakeDaemonDir = path.join(planeRoot, 'wake-daemon'),
            conceptsDir   = path.join(planeRoot, 'concepts'),
            fleetDir      = path.join(planeRoot, 'fleet');

        fs.mkdirSync(sqliteDir, {recursive: true});
        fs.mkdirSync(logsDir, {recursive: true});
        fs.mkdirSync(wakeDaemonDir, {recursive: true});
        fs.mkdirSync(conceptsDir, {recursive: true});
        fs.mkdirSync(fleetDir, {recursive: true});

        const
            orphanSqliteMain      = path.join(sqliteDir, 'memory-core-graph.sqlite'),
            orphanSqliteWal       = path.join(sqliteDir, 'memory-core-graph.sqlite-wal'),
            orphanSqliteShm       = path.join(sqliteDir, 'memory-core-graph.sqlite-shm'),
            orphanProviderJson    = path.join(sqliteDir, 'memory-core-graph.sqlite.provider-activity-memory-core.json'),
            orphanLifecycleDir    = path.join(sqliteDir, 'memory-core-graph.sqlite.provider-activity-memory-core.json.lifecycle-guard.enter-123'),
            orphanLifecycleLock   = path.join(orphanLifecycleDir, 'lock'),
            orphanMcLog           = path.join(logsDir, 'mc-server-2026-12-24.log'),
            orphanKbLog           = path.join(logsDir, 'kb-server-2026-12-24.log'),
            orphanNlLog           = path.join(logsDir, 'nl-server-2026-12-24.log'),
            orphanLastSyncId      = path.join(wakeDaemonDir, 'lastSyncId'),
            orphanLiveCursor      = path.join(wakeDaemonDir, 'wakeSubscriptionLiveCursor'),
            preservedNodesPath    = path.join(conceptsDir, 'nodes.jsonl'),
            preservedEdgesPath    = path.join(conceptsDir, 'edges.jsonl'),
            preservedSigningKey   = path.join(fleetDir, 'signing.key'),
            preservedUnrelatedLog = path.join(logsDir, 'operator-note.txt'),
            sqliteMainBytes       = 'orphan-sqlite-main-bytes',
            sqliteWalBytes        = 'orphan-sqlite-wal-bytes',
            sqliteShmBytes        = 'orphan-sqlite-shm-bytes',
            nodesBytes            = '{"id":"agent-os","name":"Agent OS"}\n',
            edgesBytes            = '{"source":"agent-os","target":"file:ai/services/ConceptService.mjs","type":"IMPLEMENTED_BY"}\n',
            signingKeyBytes       = 'fleet-signing-key-preserved-bytes\n',
            unrelatedBytes        = 'keep-unrelated-file\n';

        fs.writeFileSync(orphanSqliteMain, sqliteMainBytes, 'utf8');
        fs.writeFileSync(orphanSqliteWal, sqliteWalBytes, 'utf8');
        fs.writeFileSync(orphanSqliteShm, sqliteShmBytes, 'utf8');
        fs.writeFileSync(orphanProviderJson, '{"active":false}', 'utf8');
        fs.mkdirSync(orphanLifecycleDir, {recursive: true});
        fs.writeFileSync(orphanLifecycleLock, 'locked', 'utf8');
        fs.writeFileSync(orphanMcLog, 'mc log', 'utf8');
        fs.writeFileSync(orphanKbLog, 'kb log', 'utf8');
        fs.writeFileSync(orphanNlLog, 'nl log', 'utf8');
        fs.writeFileSync(orphanLastSyncId, '42', 'utf8');
        fs.writeFileSync(orphanLiveCursor, '42', 'utf8');
        fs.writeFileSync(preservedNodesPath, nodesBytes, 'utf8');
        fs.writeFileSync(preservedEdgesPath, edgesBytes, 'utf8');
        fs.writeFileSync(preservedSigningKey, signingKeyBytes, 'utf8');
        fs.writeFileSync(preservedUnrelatedLog, unrelatedBytes, 'utf8');

        try {
            const
                realPlaneRoot       = fs.realpathSync(planeRoot),
                expectedSqliteFiles = [
                    path.join(realPlaneRoot, 'sqlite', 'memory-core-graph.sqlite'),
                    path.join(realPlaneRoot, 'sqlite', 'memory-core-graph.sqlite-shm'),
                    path.join(realPlaneRoot, 'sqlite', 'memory-core-graph.sqlite-wal')
                ].sort(),
                expectedRemoved     = [
                    path.join(realPlaneRoot, 'logs', 'kb-server-2026-12-24.log'),
                    path.join(realPlaneRoot, 'logs', 'mc-server-2026-12-24.log'),
                    path.join(realPlaneRoot, 'logs', 'nl-server-2026-12-24.log'),
                    path.join(realPlaneRoot, 'sqlite', 'memory-core-graph.sqlite.provider-activity-memory-core.json'),
                    path.join(realPlaneRoot, 'sqlite', 'memory-core-graph.sqlite.provider-activity-memory-core.json.lifecycle-guard.enter-123'),
                    path.join(realPlaneRoot, 'wake-daemon', 'lastSyncId'),
                    path.join(realPlaneRoot, 'wake-daemon', 'wakeSubscriptionLiveCursor')
                ].sort(),
                expectedOrphans     = [...expectedSqliteFiles, ...expectedRemoved].sort();

            expect(collectHostCheckoutOrphanCandidates({planeRoot})).toEqual(expectedOrphans);

            const dryRun = dispositionHostCheckoutOrphans({repoRoot: tmpRepo});
            expect(dryRun.apply).toBe(false);
            expect(dryRun.backupDir).toBeNull();
            expect(dryRun.planeRoot).toBe(realPlaneRoot);
            expect(dryRun.preservedConceptsDir).toBe(path.join(realPlaneRoot, 'concepts'));
            expect(dryRun.candidates).toEqual(expectedOrphans);
            expect(dryRun.moved).toEqual([]);
            expect(dryRun.removed).toEqual([]);

            for (const orphanPath of expectedOrphans) {
                expect(fs.existsSync(orphanPath), `dry-run must not mutate ${orphanPath}`).toBe(true);
            }

            // CLI smoke (dry-run default) against the isolated temp repo
            const cliDryRun = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--repo-root', tmpRepo],
                {cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000}
            );
            expect(cliDryRun.status, `CLI dry-run failed: ${cliDryRun.stderr}`).toBe(0);
            const cliSummary = JSON.parse(cliDryRun.stdout);
            expect(cliSummary).toEqual({
                apply               : false,
                planeRoot           : realPlaneRoot,
                preservedConceptsDir: path.join(realPlaneRoot, 'concepts'),
                backupDir           : null,
                candidateCount      : expectedOrphans.length,
                movedCount          : 0,
                removedCount        : 0,
                candidates          : expectedOrphans,
                moved               : [],
                removed             : []
            });

            const cliApplied = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply', '--repo-root', tmpRepo],
                {cwd: REPO_ROOT, encoding: 'utf8', timeout: 20000}
            );
            expect(cliApplied.status, `CLI --apply failed: ${cliApplied.stderr}`).toBe(0);
            const applied = JSON.parse(cliApplied.stdout);
            expect(applied.apply).toBe(true);
            expect(applied.candidates).toEqual(expectedOrphans);
            expect(applied.candidateCount).toBe(expectedOrphans.length);
            expect(applied.backupDir).toBeTruthy();
            expect(isPathInsideRoot(applied.backupDir, path.join(realPlaneRoot, 'backups'))).toBe(true);
            expect(applied.movedCount).toBe(expectedSqliteFiles.length);
            expect(applied.moved).toEqual(expectedSqliteFiles.map(source => ({
                from: source,
                to  : path.join(applied.backupDir, path.basename(source))
            })));
            expect(applied.removedCount).toBe(expectedRemoved.length);
            expect(applied.removed).toEqual(expectedRemoved);

            for (const orphanPath of expectedOrphans) {
                expect(fs.existsSync(orphanPath), `apply must clear ${orphanPath} from active path`).toBe(false);
            }

            // SQLite files must be moved byte-for-byte into the dated backups folder
            expect(fs.readFileSync(path.join(applied.backupDir, 'memory-core-graph.sqlite'), 'utf8')).toBe(sqliteMainBytes);
            expect(fs.readFileSync(path.join(applied.backupDir, 'memory-core-graph.sqlite-wal'), 'utf8')).toBe(sqliteWalBytes);
            expect(fs.readFileSync(path.join(applied.backupDir, 'memory-core-graph.sqlite-shm'), 'utf8')).toBe(sqliteShmBytes);

            // Subsequent dry-run must report 0 candidates and never collect the backup folder
            const followUpDryRun = dispositionHostCheckoutOrphans({repoRoot: tmpRepo});
            expect(followUpDryRun.candidates).toEqual([]);
            expect(followUpDryRun.moved).toEqual([]);
            expect(followUpDryRun.removed).toEqual([]);

            expect(fs.readFileSync(preservedNodesPath, 'utf8')).toBe(nodesBytes);
            expect(fs.readFileSync(preservedEdgesPath, 'utf8')).toBe(edgesBytes);
            expect(fs.readFileSync(preservedSigningKey, 'utf8')).toBe(signingKeyBytes);
            expect(fs.readFileSync(preservedUnrelatedLog, 'utf8')).toBe(unrelatedBytes);
        } finally {
            fs.rmSync(tmpRepo, {force: true, recursive: true});
        }
    });

    test('AC-3: disposition fails closed before any mutation when targetPaths includes concepts/, backups/, traversal, symlink-to-concepts, planeRoot, or escape path', () => {
        expect(HOST_CHECKOUT_PROTECTED_SUBPATHS).toEqual(['concepts', 'backups']);

        const
            tmpRepo       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-2220-fail-closed-')),
            planeRoot     = resolvePlaneDataRoot({rootDir: tmpRepo}),
            sqliteDir     = path.join(planeRoot, 'sqlite'),
            conceptsDir   = path.join(planeRoot, 'concepts'),
            backupsDir    = path.join(planeRoot, 'backups'),
            validOrphan   = path.join(sqliteDir, 'memory-core-graph.sqlite'),
            nodesPath     = path.join(conceptsDir, 'nodes.jsonl'),
            edgesPath     = path.join(conceptsDir, 'edges.jsonl'),
            backupFile    = path.join(backupsDir, 'host-orphan-sqlite-prior', 'memory-core-graph.sqlite'),
            outsidePath   = path.join(tmpRepo, 'outside.txt'),
            symlinkPath   = path.join(sqliteDir, 'link-to-concepts'),
            danglingLink  = path.join(sqliteDir, 'dangling-link-to-concepts');

        fs.mkdirSync(sqliteDir, {recursive: true});
        fs.mkdirSync(conceptsDir, {recursive: true});
        fs.mkdirSync(path.dirname(backupFile), {recursive: true});
        fs.writeFileSync(validOrphan, 'orphan-bytes', 'utf8');
        fs.writeFileSync(nodesPath, '{"id":"n1"}\n', 'utf8');
        fs.writeFileSync(edgesPath, '{"source":"n1","target":"n1","type":"REQUIRES"}\n', 'utf8');
        fs.writeFileSync(backupFile, 'prior-backup-bytes', 'utf8');
        fs.writeFileSync(outsidePath, 'outside-bytes', 'utf8');
        fs.symlinkSync(conceptsDir, symlinkPath);
        fs.symlinkSync(path.join(conceptsDir, 'nonexistent.jsonl'), danglingLink);

        const forbiddenCases = [
            {label: 'concepts directory',              target: path.join(planeRoot, 'concepts')},
            {label: 'concepts/nodes.jsonl',            target: path.join(planeRoot, 'concepts', 'nodes.jsonl')},
            {label: 'backups directory',               target: backupsDir},
            {label: 'backups prior snapshot file',     target: backupFile},
            {label: 'sqlite/../concepts/edges.jsonl',  target: path.join(planeRoot, 'sqlite', '..', 'concepts', 'edges.jsonl')},
            {label: 'symlink into concepts/',          target: symlinkPath},
            {label: 'dangling symlink into concepts/', target: danglingLink},
            {label: 'planeRoot itself',                target: planeRoot},
            {label: 'relative escape ../outside.txt',  target: '../outside.txt'},
            {label: 'absolute escape outside.txt',     target: outsidePath}
        ];

        try {
            for (const {label, target} of forbiddenCases) {
                expect(
                    () => assertHostCheckoutDispositionPathsAllowed({planeRoot, targetPaths: [validOrphan, target]}),
                    `direct guard must reject ${label}`
                ).toThrow(/\[host-edge\]/);

                for (const apply of [false, true]) {
                    expect(
                        () => dispositionHostCheckoutOrphans({planeRoot, targetPaths: [validOrphan, target], apply}),
                        `disposition (apply=${apply}) must reject ${label}`
                    ).toThrow(/\[host-edge\]/);

                    expect(fs.existsSync(validOrphan), `sibling orphan must remain untouched after refusing ${label} (apply=${apply})`).toBe(true);
                    expect(fs.readFileSync(nodesPath, 'utf8')).toBe('{"id":"n1"}\n');
                    expect(fs.readFileSync(edgesPath, 'utf8')).toBe('{"source":"n1","target":"n1","type":"REQUIRES"}\n');
                    expect(fs.readFileSync(backupFile, 'utf8')).toBe('prior-backup-bytes');
                    expect(fs.readFileSync(outsidePath, 'utf8')).toBe('outside-bytes');
                    expect(fs.lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
                    expect(fs.lstatSync(danglingLink).isSymbolicLink()).toBe(true);
                }
            }
        } finally {
            fs.rmSync(tmpRepo, {force: true, recursive: true});
        }
    });

    test('refuses --apply fail-closed before any move or delete when target matches the plane this process would serve (direct + CLI)', () => {
        const
            tmpRepo       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-2220-served-plane-')),
            planeRoot     = resolvePlaneDataRoot({rootDir: tmpRepo}),
            sqliteDir     = path.join(planeRoot, 'sqlite'),
            logsDir       = path.join(planeRoot, 'logs'),
            wakeDaemonDir = path.join(planeRoot, 'wake-daemon'),
            emptyEnvFile  = path.join(tmpRepo, 'empty.env'),
            sqliteFile    = path.join(sqliteDir, 'memory-core-graph.sqlite'),
            logFile       = path.join(logsDir, 'mc-server-2026-12-24.log'),
            wakeFile      = path.join(wakeDaemonDir, 'lastSyncId');

        fs.mkdirSync(sqliteDir, {recursive: true});
        fs.mkdirSync(logsDir, {recursive: true});
        fs.mkdirSync(wakeDaemonDir, {recursive: true});
        fs.writeFileSync(emptyEnvFile, '', 'utf8');
        fs.writeFileSync(sqliteFile, 'served-plane-db', 'utf8');
        fs.writeFileSync(logFile, 'served-plane-log', 'utf8');
        fs.writeFileSync(wakeFile, '7', 'utf8');

        try {
            // Direct refusal when servedPlaneRoot matches target planeRoot
            expect(() => assertHostCheckoutNotServedPlane({
                planeRoot,
                servedPlaneRoot: planeRoot
            })).toThrow(/\[host-edge\].*plane this process would serve/);

            expect(() => dispositionHostCheckoutOrphans({
                repoRoot       : tmpRepo,
                servedPlaneRoot: planeRoot,
                apply          : true
            })).toThrow(/\[host-edge\].*plane this process would serve/);

            // Direct refusal when servedGraphDbPaths points at a DB inside target planeRoot
            expect(() => dispositionHostCheckoutOrphans({
                repoRoot          : tmpRepo,
                servedPlaneRoot   : path.join(tmpRepo, 'other-plane'),
                servedGraphDbPaths: [sqliteFile],
                apply             : true
            })).toThrow(/\[host-edge\].*graph SQLite database this process would serve/);

            // CLI refusal when AiConfig.plane.dataRoot resolves to target planeRoot (via NEO_PLANE_DATA_ROOT)
            const cliServedPlane = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply', '--repo-root', tmpRepo],
                {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 20000,
                    env     : {
                        ...process.env,
                        DOTENV_CONFIG_PATH : emptyEnvFile,
                        NEO_PLANE_DATA_ROOT: planeRoot
                    }
                }
            );
            expect(cliServedPlane.status, `CLI must refuse served plane: ${cliServedPlane.stdout}`).not.toBe(0);
            expect(cliServedPlane.stderr).toContain('plane this process would serve');

            // CLI refusal when NEO_MEMORY_DB_PATH points at the target SQLite file even with a different plane root
            const cliServedDb = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply', '--repo-root', tmpRepo],
                {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 20000,
                    env     : {
                        ...process.env,
                        DOTENV_CONFIG_PATH : emptyEnvFile,
                        NEO_PLANE_DATA_ROOT: path.join(tmpRepo, 'other-plane'),
                        NEO_MEMORY_DB_PATH : sqliteFile
                    }
                }
            );
            expect(cliServedDb.status, `CLI must refuse served SQLite DB: ${cliServedDb.stdout}`).not.toBe(0);
            expect(cliServedDb.stderr).toContain('graph SQLite database this process would serve');

            // Direct refusal when servedPlaneRoot is aliased through a symlink
            const servedLink = path.join(tmpRepo, 'served-plane-link');
            fs.symlinkSync(planeRoot, servedLink);
            expect(() => dispositionHostCheckoutOrphans({
                repoRoot       : tmpRepo,
                servedPlaneRoot: servedLink,
                apply          : true
            })).toThrow(/\[host-edge\].*plane this process would serve/);

            // Bare CLI invocation (no --repo-root, defaulting to script checkout root) refuses fail-closed
            const cliBareApply = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply'],
                {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 20000,
                    env     : {
                        ...process.env,
                        DOTENV_CONFIG_PATH: emptyEnvFile
                    }
                }
            );
            expect(cliBareApply.status, `bare CLI --apply must refuse own checkout plane: ${cliBareApply.stdout}`).not.toBe(0);
            expect(cliBareApply.stderr).toContain('plane this process would serve');

            // Zero mutations across all refusal paths
            expect(fs.readFileSync(sqliteFile, 'utf8')).toBe('served-plane-db');
            expect(fs.readFileSync(logFile, 'utf8')).toBe('served-plane-log');
            expect(fs.readFileSync(wakeFile, 'utf8')).toBe('7');
            expect(fs.existsSync(path.join(planeRoot, 'backups'))).toBe(false);
        } finally {
            fs.rmSync(tmpRepo, {force: true, recursive: true});
        }
    });

    test('refuses --apply fail-closed before any move or delete when another process holds the SQLite database open (live node:sqlite holder)', async () => {
        const
            {DatabaseSync} = await import('node:sqlite'),
            tmpRepo        = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-2220-open-holder-')),
            planeRoot      = resolvePlaneDataRoot({rootDir: tmpRepo}),
            sqliteDir      = path.join(planeRoot, 'sqlite'),
            logsDir        = path.join(planeRoot, 'logs'),
            wakeDaemonDir  = path.join(planeRoot, 'wake-daemon'),
            emptyEnvFile   = path.join(tmpRepo, 'empty.env'),
            dbPath         = path.join(sqliteDir, 'memory-core-graph.sqlite'),
            logFile        = path.join(logsDir, 'mc-server-2026-12-24.log'),
            wakeFile       = path.join(wakeDaemonDir, 'lastSyncId');

        fs.mkdirSync(sqliteDir, {recursive: true});
        fs.mkdirSync(logsDir, {recursive: true});
        fs.mkdirSync(wakeDaemonDir, {recursive: true});
        fs.writeFileSync(emptyEnvFile, '', 'utf8');
        fs.writeFileSync(logFile, 'open-holder-log', 'utf8');
        fs.writeFileSync(wakeFile, '9', 'utf8');

        const liveDb = new DatabaseSync(dbPath);
        liveDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE probe (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO probe VALUES (1, \'alive\');');

        try {
            const cliResult = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply', '--repo-root', tmpRepo],
                {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 20000,
                    env     : {
                        ...process.env,
                        DOTENV_CONFIG_PATH: emptyEnvFile
                    }
                }
            );

            expect(cliResult.status, `CLI must refuse open SQLite holder: ${cliResult.stdout}`).not.toBe(0);
            expect(cliResult.stderr).toContain('held open');
            expect(cliResult.stderr).toContain(String(process.pid));

            // Zero files moved or removed, and the live database remains intact on disk
            expect(fs.existsSync(dbPath)).toBe(true);
            expect(fs.readFileSync(logFile, 'utf8')).toBe('open-holder-log');
            expect(fs.readFileSync(wakeFile, 'utf8')).toBe('9');
            expect(fs.existsSync(path.join(planeRoot, 'backups'))).toBe(false);
            expect(liveDb.prepare('SELECT val FROM probe WHERE id = 1').get()).toEqual({val: 'alive'});
        } finally {
            liveDb.close();
            fs.rmSync(tmpRepo, {force: true, recursive: true});
        }
    });

    test('refuses --apply fail-closed before any move or delete when buildSqliteHolderDiagnostics returns degraded (direct seam + CLI without lsof on PATH)', () => {
        const
            tmpRepo       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-2220-degraded-probe-')),
            planeRoot     = resolvePlaneDataRoot({rootDir: tmpRepo}),
            sqliteDir     = path.join(planeRoot, 'sqlite'),
            logsDir       = path.join(planeRoot, 'logs'),
            wakeDaemonDir = path.join(planeRoot, 'wake-daemon'),
            emptyEnvFile  = path.join(tmpRepo, 'empty.env'),
            emptyBinDir   = path.join(tmpRepo, 'empty-bin'),
            sqliteFile    = path.join(sqliteDir, 'memory-core-graph.sqlite'),
            logFile       = path.join(logsDir, 'mc-server-2026-12-24.log'),
            wakeFile      = path.join(wakeDaemonDir, 'lastSyncId');

        fs.mkdirSync(sqliteDir, {recursive: true});
        fs.mkdirSync(logsDir, {recursive: true});
        fs.mkdirSync(wakeDaemonDir, {recursive: true});
        fs.mkdirSync(emptyBinDir, {recursive: true});
        fs.writeFileSync(emptyEnvFile, '', 'utf8');
        fs.writeFileSync(sqliteFile, 'degraded-probe-db', 'utf8');
        fs.writeFileSync(logFile, 'degraded-probe-log', 'utf8');
        fs.writeFileSync(wakeFile, '11', 'utf8');

        try {
            const degradedProbe = () => ({
                status        : 'degraded',
                error         : 'Platform not supported: this diagnostic requires `lsof` (macOS / Linux).',
                totalProcesses: 0,
                processes     : []
            });

            expect(() => assertHostCheckoutSqliteUnheld({
                planeRoot,
                sqliteHolderProbe: degradedProbe
            })).toThrow(/\[host-edge\].*degraded/);

            expect(() => dispositionHostCheckoutOrphans({
                repoRoot         : tmpRepo,
                apply            : true,
                sqliteHolderProbe: degradedProbe
            })).toThrow(/\[host-edge\].*degraded/);

            // Real CLI probe with an empty PATH so `lsof` fails ENOENT -> buildSqliteHolderDiagnostics returns degraded
            const cliDegraded = spawnSync(
                process.execPath,
                ['ai/daemons/orchestrator/hostEdgeGuard.mjs', '--disposition-orphans', '--apply', '--repo-root', tmpRepo],
                {
                    cwd     : REPO_ROOT,
                    encoding: 'utf8',
                    timeout : 20000,
                    env     : {
                        ...process.env,
                        DOTENV_CONFIG_PATH: emptyEnvFile,
                        PATH              : emptyBinDir
                    }
                }
            );
            expect(cliDegraded.status, `CLI must refuse degraded holder probe: ${cliDegraded.stdout}`).not.toBe(0);
            expect(cliDegraded.stderr).toContain('status="degraded"');

            // Zero mutations across all degraded refusals
            expect(fs.readFileSync(sqliteFile, 'utf8')).toBe('degraded-probe-db');
            expect(fs.readFileSync(logFile, 'utf8')).toBe('degraded-probe-log');
            expect(fs.readFileSync(wakeFile, 'utf8')).toBe('11');
            expect(fs.existsSync(path.join(planeRoot, 'backups'))).toBe(false);
        } finally {
            fs.rmSync(tmpRepo, {force: true, recursive: true});
        }
    });

    test('AC-5: WakeSubstrateIncidentProtocol.md uses served-plane tools and contains zero retired wake-daemon/SQLite/broken-script references', () => {
        const doc = readRepoFile('learn/agentos/tooling/WakeSubstrateIncidentProtocol.md');

        expect(doc).not.toMatch(/lastSyncId/i);
        expect(doc).not.toMatch(/memory-core-graph\.sqlite/i);
        expect(doc).not.toMatch(/wake-daemon/i);
        expect(doc).not.toMatch(/wake daemon/i);
        expect(doc).not.toMatch(/ai\/scripts\/wakeSafetyGate\.mjs/i);
        expect(doc).not.toContain('features.wake.gateReason');

        expect(doc).toContain('manage_wake_subscription');
        expect(doc).toContain('who_is_online');
        expect(doc).toContain('healthcheck');
        expect(doc).toContain('read_open_work_wake_delivery');
        expect(doc).toContain('ai/scripts/lifecycle/wakeSafetyGate.mjs');
        expect(doc).toContain('default-on-missing-file');
        expect(doc).toContain('features.wake.gateState');
    });
});
