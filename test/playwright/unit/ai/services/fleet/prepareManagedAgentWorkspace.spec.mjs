import {test, expect}                 from '@playwright/test';
import {Client}                       from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport}         from '@modelcontextprotocol/sdk/client/stdio.js';
import {spawnSync}                    from 'node:child_process';
import crypto                         from 'node:crypto';
import fs                             from 'node:fs/promises';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    ManagedWorkspacePreparationError,
    WORKSPACE_ARTIFACT_STATES,
    applyManagedAgentWorkspacePlan,
    createManagedAgentWorkspacePlan,
    convergeAntigravityWorkspaceMcp,
    mergeAntigravityWorkspaceMcpConfig,
    prepareAntigravityArtifacts,
    prepareManagedAgentWorkspace,
    refreshAntigravityMemoryLoader
} from '../../../../../../ai/services/fleet/prepareManagedAgentWorkspace.mjs';
import {renderAntigravityMemoryLoader}                  from '../../../../../../ai/services/fleet/seatMemoryLayerTemplate.mjs';
import {mcpDeclarationRefusal}                          from '../../../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {mintLaunchGrant}                                from '../../../../../../ai/services/fleet/mcpLaunchAdmission.mjs';
import {MCP_SERVERS}                                    from '../../../../../../src/fleet/contract/mcpServers.mjs';
import {isUnmodifiedGeneration, stampWakeEnvelopePlant} from '../../../../../../ai/services/fleet/generateOpenCodeSeatConfig.mjs';
import {deriveNodeRuntimeEnv}                           from '../../../../../../ai/services/fleet/deriveNodeRuntimeEnv.mjs';
import {importSeatMemory}                               from '../../../../../../ai/services/fleet/seatMemoryImport.mjs';
import {startAgentProvisioned}                          from '../../../../../../ai/services/fleet/startAgentProvisioned.mjs';
import {excludeManagedWorkspaceFiles}                   from '../../../../../../ai/services/fleet/excludeManagedWorkspaceFiles.mjs';
import {registerAntigravityProject}                     from '../../../../../../ai/services/fleet/antigravityProjectRegistry.mjs';
import {carrySeatSessions}                              from '../../../../../../ai/services/fleet/carrySeatSessions.mjs';

// Temp-filesystem contract tests: the real artifact writer runs, while checkout hydration is an
// injected recorder. `hydrateCurrentWorktree` has its own real temp-checkout suite; this spec proves
// the new composer calls that existing primitive at the right boundary without invoking its CLI,
// install, or build path.

const NODE_PATH                   = process.execPath;
const PROJECT_ROOT                = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const ANTIGRAVITY_RUNTIME_FIXTURE = Object.freeze({
    platform     : 'darwin', architecture: 'arm64', bundleId: 'com.google.antigravity',
    shortVersion : '2.24.1', buildVersion: '2.24.1',
    appAsarSha256: 'a'.repeat(64), languageServerSha256: 'b'.repeat(64)
});

const MCP_ENTRYPOINTS = [
    'ai/mcp/server/memory-core/mcp-server.mjs',
    'ai/mcp/server/knowledge-base/mcp-server.mjs',
    'ai/mcp/server/neural-link/mcp-server.mjs',
    'ai/mcp/server/github-workflow/mcp-server.mjs',
    'ai/mcp/server/gitlab-workflow/mcp-server.mjs'
];

const BOUNDED_APPLY_EFFECTS = new Set([
    'access',
    'chmod',
    'hydrateWorkspace',
    'lstat',
    'mkdir',
    'open',
    'readFile',
    'realpath',
    'rename',
    'rm',
    'stat',
    'unlink',
    'writeFile'
]);

let root, agentosRuntimeRoot, repoRoot, instanceRoot, hydrationCalls;

test.beforeEach(async () => {
    root          = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neo-fleet-workspace-')));
    agentosRuntimeRoot  = path.join(root, 'installed-neo');
    repoRoot      = path.join(root, 'managed-repos');
    instanceRoot  = path.join(root, 'instances');
    hydrationCalls = [];

    await fs.mkdir(path.join(agentosRuntimeRoot, 'ai/mcp/client'), {recursive: true});
    await fs.writeFile(
        path.join(agentosRuntimeRoot, 'ai/mcp/client/stdioToStreamableHttp.mjs'),
        '// installed Neo bridge entrypoint\n',
        'utf8'
    );
    await fs.writeFile(
        path.join(agentosRuntimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'),
        '// installed Neo launcher entrypoint\n',
        'utf8'
    );
    for (const relativePath of MCP_ENTRYPOINTS) {
        const filePath = path.join(agentosRuntimeRoot, relativePath);
        await fs.mkdir(path.dirname(filePath), {recursive: true});
        await fs.writeFile(filePath, '// installed canonical entrypoint\n', 'utf8');
    }
});

test.afterEach(async () => {
    await fs.rm(root, {recursive: true, force: true});
});

function makeAgent(harnessType, {id = 'agent-a', mcpServers = null} = {}) {
    return {id, githubUsername: 'shared-login', harnessType, mcpServers};
}

function makeHydrate() {
    return async args => {
        hydrationCalls.push(args);
        await fs.mkdir(args.projectRoot, {recursive: true});
        return {hydrated: true};
    };
}

function options(agent, repoName = agent.id) {
    const result = {
        agent,
        targetRepoRoot  : path.join(repoRoot, repoName),
        instanceRoot,
        agentosRuntimeRoot,
        nodePath        : NODE_PATH,
        claudeConfigRoot: path.join(root, 'operator'),
        hydrateWorkspace: makeHydrate(),
        mcpTarget       : tenantTarget()
    };

    result.residentMcpEnv = Object.fromEntries(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow'].map(key => [key, {
        NEO_PLANE_DATA_ROOT: path.join(root, 'placed-plane'),
        ...(key === 'memory-core' ? {NEO_MEMORY_WAL_DIR: path.join(root, 'placed-plane/memory-wal')} : {})
    }]));

    if (agent.harnessType === 'claude-desktop') {
        result.remoteMcpCapability = claudeDesktopRemoteCapability(agentosRuntimeRoot);
        result.claudeConfigRoot = path.join(root, 'operator');
        result.launchAdmission  = desktopAdmission();
        result.residentMcpEnv = Object.fromEntries(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow'].map(key => [key, {
            NEO_PLANE_DATA_ROOT: path.join(root, 'placed-plane'),
            ...(key === 'memory-core' ? {NEO_MEMORY_WAL_DIR: path.join(root, 'placed-plane/memory-wal')} : {})
        }]));
    }

    return result
}

/** @summary A real assigned checkout, with Git's inherited configuration overrides excluded. */
async function trustCheckout(repo, repoPath) {
    await fs.mkdir(repoPath, {recursive: true});
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

    for (const args of [['init', '--quiet'], ['remote', 'add', 'origin', repo.cloneUrl]]) {
        const result = spawnSync('git', args, {cwd: repoPath, env, encoding: 'utf8'});
        expect(result.status, result.stderr).toBe(0);
    }

    return {...repo, repoPath}
}

/**
 * @summary A real checkout directory reached through a symlinked parent, leaving home containment intact.
 */
async function symlinkedCodexOptions(harnessType = 'codex') {
    await fs.mkdir(repoRoot, {recursive: true});
    const alias = path.join(root, 'repo-alias');
    await fs.symlink(await fs.realpath(repoRoot), alias, 'dir');
    return {...options(makeAgent(harnessType)), mcpTarget: tenantTarget(), targetRepoRoot: path.join(alias, 'agent-a')}
}

function claudeDesktopRemoteCapability(checkout, nodePath=NODE_PATH) {
    return {
        harnessType     : 'claude-desktop',
        binaryPath      : '/Applications/Claude.app/Contents/MacOS/Claude',
        launchBinaryPath: '/Applications/Claude.app/Contents/MacOS/Claude',
        bridge          : {
            kind      : 'neo-stdio-streamable-http',
            command   : nodePath,
            entrypoint: path.join(checkout, 'ai/mcp/client/stdioToStreamableHttp.mjs')
        }
    }
}

async function read(filePath) {
    return fs.readFile(filePath, 'utf8');
}

/** @summary A reserved launch admission as the issuer returns it: one grant per catalog server. */
function desktopAdmission(identity = 'shared-login') {
    return {
        issuer: 'http://127.0.0.1:47123',
        identity,
        grants: Object.fromEntries(MCP_SERVERS.map(({key}) => [key, mintLaunchGrant().capability]))
    }
}

/** @summary JSON with sorted keys, as Fleet hashes an owned projection. */
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;

    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

/**
 * @summary The Code-tab rows an earlier Fleet converged for a Desktop seat, with the receipt it kept, in a
 * shared config that also holds an operator's project and the seat's own trust and toggles.
 */
async function seedFormerLocalScope(opts, rows) {
    const
        configPath   = path.join(opts.claudeConfigRoot, '.claude.json'),
        instanceHome = path.join(instanceRoot, opts.agent.id, 'harness', 'claude-desktop'),
        config       = {custom: 7, projects: {
            '/foreign'           : {mcpServers: {foreign: {command: 'keep'}}},
            [opts.targetRepoRoot]: {hasTrustDialogAccepted: true, disabledMcpServers: ['neo-mjs-neural-link'], mcpServers: {other: {command: 'keep'}, ...rows}}
        }};

    await fs.mkdir(opts.claudeConfigRoot, {recursive: true});
    await fs.mkdir(opts.targetRepoRoot, {recursive: true});
    await fs.mkdir(instanceHome, {recursive: true});
    await fs.writeFile(configPath, JSON.stringify(config));
    await fs.writeFile(path.join(instanceHome, '.neo-fleet-claude-project.json'), JSON.stringify({
        version : 1,
        artifact: '.claude.json',
        sha256  : crypto.createHash('sha256').update(JSON.stringify(canonical(rows)), 'utf8').digest('hex')
    }));

    return {configPath, config, instanceHome}
}

function recordingFileSystem(operations) {
    return new Proxy(fs, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);

            return typeof value !== 'function'
                ? value
                : async (...args) => {
                    operations.push(String(property));
                    return value.call(target, ...args)
                }
        }
    })
}

async function sourceFiles(directoryPath) {
    const result = [];

    for (const entry of await fs.readdir(directoryPath, {withFileTypes: true})) {
        const filePath = path.join(directoryPath, entry.name);

        if (entry.isDirectory()) {
            result.push(...await sourceFiles(filePath))
        } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
            result.push(filePath)
        }
    }

    return result
}

function tenantTarget(endpoint='https://tenant.example.com/agentos') {
    return {
        kind            : 'tenant',
        credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
        resources       : {
            'memory-core'   : {url: `${endpoint}/mc/mcp`},
            'knowledge-base': {url: `${endpoint}/kb/mcp`}
        }
    }
}

function canonicalMcpMatrix(overrides={}) {
    return {
        'memory-core'    : true,
        'knowledge-base' : true,
        'neural-link'    : true,
        'github-workflow': false,
        'gitlab-workflow': false,
        ...overrides
    }
}

function logicalInput({harnessType='codex', mcpMatrix=canonicalMcpMatrix(), mcpTarget=tenantTarget(), forge}={}) {
    return {
        agent: {id: 'agent-a', harnessType, ...(forge ? {forge} : {})},
        mcpMatrix,
        mcpTarget
    }
}

function recursivelyFrozen(value) {
    if (!value || typeof value !== 'object' || !Object.isFrozen(value)) return false;

    return Object.values(value).every(child =>
        !child || typeof child !== 'object' || recursivelyFrozen(child))
}

function collectStrings(value, result=[]) {
    if (typeof value === 'string') {
        result.push(value)
    } else if (Array.isArray(value)) {
        value.forEach(child => collectStrings(child, result))
    } else if (value && typeof value === 'object') {
        Object.values(value).forEach(child => collectStrings(child, result))
    }

    return result
}

function parseJsonc(content) {
    return JSON.parse(content.split(/\r?\n/).filter(line => !line.trimStart().startsWith('//')).join('\n'))
}

function tomlMcpTable(content, name) {
    const
        marker = `[mcp_servers."${name}"]`,
        start  = content.indexOf(marker),
        tail   = content.slice(start + marker.length),
        next   = tail.search(/\n\s*\[/);

    return start < 0 ? '' : marker + (next < 0 ? tail : tail.slice(0, next))
}

test.describe('managed workspace logical plan → host apply boundary', () => {
    test('the plan/apply composer has one production caller', async () => {
        const callers = [];

        for (const rootName of ['ai', 'src']) {
            for (const filePath of await sourceFiles(path.join(PROJECT_ROOT, rootName))) {
                if ((await read(filePath)).includes('prepareManagedAgentWorkspace.mjs')) {
                    callers.push(path.relative(PROJECT_ROOT, filePath))
                }
            }
        }

        expect(callers.sort()).toEqual(['ai/services/fleet/startAgentProvisioned.mjs'])
    });

    test('planner module loads and executes with filesystem, process, and config authority denied', () => {
        const
            moduleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'ai/services/fleet/managedAgentWorkspacePlan.mjs')).href,
            loader    = `
                const denied = new Set(['fs', 'fs/promises', 'fs-extra', 'node:fs', 'node:fs/promises']);
                const configFiles = ['config.mjs', 'config.template.mjs', 'configBase.mjs', 'ConfigProvider.mjs'];

                export async function resolve(specifier, context, nextResolve) {
                    if (denied.has(specifier) || configFiles.some(name =>
                        specifier === name || specifier.endsWith('/' + name))) {
                        throw new Error('denied planner import: ' + specifier)
                    }
                    return nextResolve(specifier, context)
                }
            `,
            childScript = `
                import {register} from 'node:module';

                const realProcess = globalThis.process;
                register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);
                Object.defineProperty(globalThis, 'process', {
                    configurable: true,
                    get() {
                        throw new Error('denied planner process access')
                    }
                });
                for (const name of ['AiConfig', 'Config', 'Neo']) {
                    Object.defineProperty(globalThis, name, {
                        configurable: true,
                        get() {
                            throw new Error('denied planner global config access: ' + name)
                        }
                    })
                }

                const {createManagedAgentWorkspacePlan} = await import(${JSON.stringify(`${moduleUrl}?deny-authority=1`)});
                const plan = createManagedAgentWorkspacePlan({
                    agent: {id: 'deny-authority-seat', harnessType: 'codex'},
                    mcpMatrix: {
                        'memory-core': true,
                        'knowledge-base': true,
                        'neural-link': true,
                        'github-workflow': false,
                        'gitlab-workflow': false
                    },
                    mcpTarget: {
                        kind: 'tenant',
                        credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                        resources: {
                            'memory-core': {url: 'https://tenant.example.com/agentos/mc/mcp'},
                            'knowledge-base': {url: 'https://tenant.example.com/agentos/kb/mcp'}
                        }
                    }
                });

                realProcess.stdout.write(JSON.stringify({
                    artifactProfile: plan.artifactProfile,
                    frozen: Object.isFrozen(plan),
                    serverCount: plan.mcpServers.length
                }))
            `,
            result = spawnSync(NODE_PATH, ['--input-type=module', '--eval', childScript], {
                encoding: 'utf8'
            });

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
            artifactProfile: 'codex',
            frozen         : true,
            serverCount    : 5
        })
    });

    test('pure planning is deterministic, recursively frozen, closed, and path-free', () => {
        const
            input  = logicalInput({mcpTarget: tenantTarget()}),
            first  = createManagedAgentWorkspacePlan(input),
            second = createManagedAgentWorkspacePlan(structuredClone(input));

        expect(first).toEqual(second);
        expect(first).not.toBe(second);
        expect(recursivelyFrozen(first)).toBe(true);
        expect(Object.keys(first)).toEqual(['agent', 'artifactProfile', 'mcpMatrix', 'mcpServers']);
        expect(Object.keys(first.agent)).toEqual(['id', 'harnessType']);
        expect(first.artifactProfile).toBe('codex');
        expect(first.mcpServers).toHaveLength(5);
        expect(Object.keys(first.mcpServers[0])).toEqual([
            'key',
            'name',
            'enabled',
            'target',
            'transport',
            'entrypoint',
            'url',
            'credentialEnvVar',
            'runtimeEnv',
            'requiredRuntimeEnv',
            'secretEnv'
        ]);
        expect(first.mcpServers.filter(server => server.target === 'tenant').map(server => server.key))
            .toEqual(['memory-core', 'knowledge-base']);
        expect(first.mcpServers.find(server => server.key === 'neural-link')).toMatchObject({
            target   : 'resident',
            transport: 'stdio',
            url      : null
        });
        expect(first.mcpServers.every(server => server.entrypoint && !path.isAbsolute(server.entrypoint))).toBe(true);
        expect(collectStrings(first).filter(value => !/^https?:/.test(value)).every(value => !path.isAbsolute(value))).toBe(true);
        expect(JSON.stringify(first)).not.toMatch(/"(?:args|command|cwd|agentosRuntimeRoot|targetRepoRoot|mainCheckout|repoPath|nodePath|owner|grant|authorization)"/);
    });

    test('planner rejects forbidden/unknown/absolute fields without evaluating effectful accessors', () => {
        const forbidden = [{
            name  : 'owner',
            mutate: input => { input.owner = '@someone' }
        }, {
            name  : 'nested targetRepoRoot',
            mutate: input => { input.agent.targetRepoRoot = '/tmp/repo' }
        }, {
            name  : 'legacy root alias',
            mutate: input => { input.agent.repoPath = '/tmp/legacy-repo' }
        }, {
            name  : 'bearer value',
            mutate: input => { input.mcpTarget = {...tenantTarget(), bearer: 'secret-value'} }
        }, {
            name  : 'authorization field',
            mutate: input => { input.mcpTarget = {...tenantTarget(), authorization: {grant: 'admin'}} }
        }, {
            name  : 'resource headers',
            mutate: input => {
                input.mcpTarget = tenantTarget();
                input.mcpTarget.resources['memory-core'].headers = {Authorization: 'Bearer secret'}
            }
        }, {
            name  : 'absolute opaque id',
            mutate: input => { input.agent.id = '/tmp/agent-a' }
        }];

        for (const entry of forbidden) {
            const input = logicalInput();

            entry.mutate(input);
            expect(() => createManagedAgentWorkspacePlan(input), entry.name).toThrow(TypeError)
        }

        const cyclic = logicalInput();
        cyclic.agent.loop = cyclic.agent;

        expect(() => createManagedAgentWorkspacePlan(cyclic)).toThrow(TypeError);

        for (const field of ['fileSystem', 'env', 'process', 'globalConfig']) {
            const input = logicalInput();
            let   reads = 0;

            Object.defineProperty(input, field, {
                enumerable: true,
                get() {
                    reads++;
                    throw new Error(`${field} getter was evaluated`)
                }
            });

            expect(() => createManagedAgentWorkspacePlan(input), field).toThrow(TypeError);
            expect(reads, field).toBe(0)
        }
    });

    test('unsupported harness, MCP, and transport combinations are RangeErrors', () => {
        expect(() => createManagedAgentWorkspacePlan(logicalInput({harnessType: 'unknown'}))).toThrow(RangeError);
        expect(() => createManagedAgentWorkspacePlan(logicalInput({harnessType: 'antigravity', mcpTarget: tenantTarget()}))).not.toThrow();
        expect(() => createManagedAgentWorkspacePlan(logicalInput({
            mcpMatrix: canonicalMcpMatrix({'gitlab-workflow': true})
        }))).toThrow(RangeError);
        expect(() => createManagedAgentWorkspacePlan(logicalInput({
            harnessType: 'claude-desktop',
            mcpMatrix  : canonicalMcpMatrix({'github-workflow': true})
        }))).not.toThrow();

        // Resident stdio MC/KB fallback is retired: enabled MC or KB without mcpTarget throws RangeError.
        for (const [overrides, pattern] of [
            [{}, /'memory-core' and 'knowledge-base'.*retired/],
            [{'knowledge-base': false}, /'memory-core'.*retired/],
            [{'memory-core': false}, /'knowledge-base'.*retired/]
        ]) {
            expect(() => createManagedAgentWorkspacePlan(logicalInput({
                mcpMatrix: canonicalMcpMatrix(overrides),
                mcpTarget: null
            }))).toThrow(RangeError);
            expect(() => createManagedAgentWorkspacePlan(logicalInput({
                mcpMatrix: canonicalMcpMatrix(overrides),
                mcpTarget: null
            }))).toThrow(pattern);
        }

        // Local-only stdio tool servers succeed with mcpTarget: null when MC and KB are disabled.
        const localOnly = createManagedAgentWorkspacePlan(logicalInput({
            harnessType: 'codex',
            forge      : 'gitlab',
            mcpMatrix  : canonicalMcpMatrix({'memory-core': false, 'knowledge-base': false, 'github-workflow': true, 'gitlab-workflow': true}),
            mcpTarget  : null
        }));

        for (const key of ['neural-link', 'github-workflow', 'gitlab-workflow']) {
            expect(localOnly.mcpServers.find(server => server.key === key)).toMatchObject({
                enabled  : true,
                target   : 'resident',
                transport: 'stdio'
            });
        }
        for (const key of ['memory-core', 'knowledge-base']) {
            expect(localOnly.mcpServers.find(server => server.key === key)).toMatchObject({
                enabled  : false,
                target   : 'resident',
                transport: 'streamable-http',
                url      : null
            });
        }
    });

    test('the plan refuses an MCP declaration for exactly the reason the registry is told', () => {
        const declarations = [
            {harnessType: 'codex', mcpMatrix: canonicalMcpMatrix({'gitlab-workflow': true}), tenant: true}
        ];

        for (const declaration of declarations) {
            const refusal = mcpDeclarationRefusal(declaration);

            expect(refusal, declaration.harnessType).toEqual(expect.any(String));
            expect(() => createManagedAgentWorkspacePlan(logicalInput({
                harnessType: declaration.harnessType,
                mcpMatrix  : declaration.mcpMatrix,
                mcpTarget  : declaration.tenant ? tenantTarget() : null
            })), declaration.harnessType).toThrow(`createManagedAgentWorkspacePlan: ${refusal}`)
        }

        expect(mcpDeclarationRefusal({harnessType: 'claude-desktop', mcpMatrix: canonicalMcpMatrix({'github-workflow': true})})).toBeNull();
        expect(mcpDeclarationRefusal({harnessType: 'claude-code', mcpMatrix: canonicalMcpMatrix({'github-workflow': true}), tenant: true})).toBeNull()
    });

    test('the GitLab workflow server runs only on a seat bound to GitLab, and only where the harness renders it', () => {
        const gitlab = canonicalMcpMatrix({'gitlab-workflow': true});

        for (const harnessType of ['codex', 'claude-code', 'claude-desktop']) {
            expect(mcpDeclarationRefusal({harnessType, mcpMatrix: gitlab, forge: 'gitlab'}), harnessType).toBeNull();

            const plan = createManagedAgentWorkspacePlan(logicalInput({harnessType, mcpMatrix: gitlab, forge: 'gitlab'}));

            expect(plan.agent.forge, harnessType).toBe('gitlab');
            expect(plan.mcpServers.find(server => server.key === 'gitlab-workflow'), harnessType).toMatchObject({
                enabled   : true,
                secretEnv : ['NEO_GITLAB_PAT'],
                runtimeEnv: expect.arrayContaining(['NEO_GITLAB_HOST', 'NEO_GITLAB_PAT', 'NEO_GITLAB_PROJECT'])
            })
        }

        // a GitHub seat holds no GitLab PAT; Kimi and OpenCode render fixed server lists without the server
        expect(mcpDeclarationRefusal({harnessType: 'codex', mcpMatrix: gitlab})).toMatch(/needs a seat bound to a GitLab instance/);

        for (const harnessType of ['kimi-code', 'opencode']) {
            expect(mcpDeclarationRefusal({harnessType, mcpMatrix: gitlab, forge: 'gitlab'}), harnessType).toMatch(/fixed server list without it/)
        }

        // GitHub stays implicit, so a GitHub seat's plan is unchanged; an unknown forge is malformed input
        expect(createManagedAgentWorkspacePlan(logicalInput()).agent).toEqual({id: 'agent-a', harnessType: 'codex'});
        expect(() => createManagedAgentWorkspacePlan(logicalInput({forge: 'bitbucket'}))).toThrow(TypeError);
    });

    test('host apply accepts a structural clone and records only the bounded effect vocabulary', async () => {
        const
            plan       = createManagedAgentWorkspacePlan(logicalInput()),
            operations = [],
            fileSystem = recordingFileSystem(operations);

        expect(operations).toEqual([]);

        const result = await applyManagedAgentWorkspacePlan({
            plan            : structuredClone(plan),
            targetRepoRoot  : path.join(repoRoot, 'direct-apply'),
            instanceRoot,
            agentosRuntimeRoot,
            nodePath        : NODE_PATH,
            residentMcpEnv  : options(makeAgent('codex')).residentMcpEnv,
            hydrateWorkspace: async args => {
                operations.push('hydrateWorkspace');
                await fs.mkdir(args.projectRoot, {recursive: true});
                return {hydrated: true}
            },
            fileSystem
        });

        expect([...new Set(operations)].every(operation => BOUNDED_APPLY_EFFECTS.has(operation))).toBe(true);
        expect(operations).toContain('hydrateWorkspace');
        expect(operations).toContain('writeFile');
        expect(Object.keys(result)).toEqual([
            'agentosRuntimeRoot',
            'targetRepoRoot',
            'instanceHome',
            'mcpMatrix',
            'mcpPlan',
            'hydration',
            'artifacts',
            'seatInstructions'
        ]);
        expect(result.mcpPlan[0].args[0]).toBe(path.join(agentosRuntimeRoot, MCP_ENTRYPOINTS[0]));
        expect(path.isAbsolute(result.mcpPlan[0].args[0])).toBe(true);
        expect(result.agentosRuntimeRoot).toBe(agentosRuntimeRoot);
        expect(result.targetRepoRoot).toBe(path.join(repoRoot, 'direct-apply'));
        expect(result.mcpPlan.every(server => server.sourceRoot === agentosRuntimeRoot)).toBe(true);
        expect(result.mcpPlan.find(server => server.key === 'neural-link').args.slice(-2))
            .toEqual(['--cwd', agentosRuntimeRoot])
    });

    test('a Claude seat\'s memory pin stays inside the bounded effect vocabulary', async () => {
        const
            operations = [],
            result     = await applyManagedAgentWorkspacePlan({
                plan            : createManagedAgentWorkspacePlan(logicalInput({harnessType: 'claude-code'})),
                targetRepoRoot  : path.join(repoRoot, 'claude-apply'),
                instanceRoot,
                agentosRuntimeRoot,
                nodePath        : NODE_PATH,
                hydrateWorkspace: makeHydrate(),
                residentMcpEnv  : options(makeAgent('claude-code')).residentMcpEnv,
                fileSystem      : recordingFileSystem(operations)
            });

        expect([...new Set(operations)].every(operation => BOUNDED_APPLY_EFFECTS.has(operation))).toBe(true);
        expect(result.artifacts.map(item => item.path)).toEqual(expect.arrayContaining([
            path.join(instanceRoot, 'agent-a', 'memory'),
            path.join(repoRoot, 'claude-apply', '.claude', 'settings.local.json')
        ]))
    });

    test('host apply requires both semantic roots and never falls back to legacy aliases', async () => {
        const
            plan    = createManagedAgentWorkspacePlan(logicalInput()),
            hydrate = makeHydrate(),
            base    = {plan, instanceRoot, nodePath: NODE_PATH, hydrateWorkspace: hydrate};

        await expect(applyManagedAgentWorkspacePlan({
            ...base,
            targetRepoRoot: path.join(repoRoot, 'missing-runtime')
        })).rejects.toThrow(/agentosRuntimeRoot/);

        await expect(applyManagedAgentWorkspacePlan({
            ...base,
            agentosRuntimeRoot
        })).rejects.toThrow(/targetRepoRoot/);

        await expect(applyManagedAgentWorkspacePlan({
            ...base,
            mainCheckout: agentosRuntimeRoot,
            repoPath    : path.join(repoRoot, 'legacy-only')
        })).rejects.toThrow(/targetRepoRoot/);

        expect(hydrationCalls).toEqual([])
    });

    test('host apply rejects projection drift while accepting a coherent clone without proving provenance', async () => {
        const
            plan           = createManagedAgentWorkspacePlan(logicalInput()),
            divergentPlan  = structuredClone(plan),
            coherentPlan   = structuredClone(plan),
            hydrationCalls = [];

        divergentPlan.mcpServers.find(server => server.key === 'memory-core').transport = 'stdio';

        await expect(applyManagedAgentWorkspacePlan({
            plan            : divergentPlan,
            targetRepoRoot  : path.join(repoRoot, 'divergent-plan'),
            instanceRoot,
            agentosRuntimeRoot,
            nodePath        : NODE_PATH,
            residentMcpEnv  : options(makeAgent('codex')).residentMcpEnv,
            hydrateWorkspace: async args => {
                hydrationCalls.push(args);
                return {hydrated: true}
            }
        })).rejects.toThrow(
            'host apply rejected its logical plan (applyManagedAgentWorkspacePlan: plan does not match the canonical logical projection.)'
        );
        expect(hydrationCalls).toEqual([]);

        // This gate proves coherence with the plan's OWN logical inputs, not that a registry
        // authorized them. Cross-process provenance belongs to the later signed envelope.
        coherentPlan.mcpMatrix['memory-core'] = false;
        coherentPlan.mcpServers.find(server => server.key === 'memory-core').enabled = false;

        const result = await applyManagedAgentWorkspacePlan({
            plan            : coherentPlan,
            targetRepoRoot  : path.join(repoRoot, 'coherent-plan'),
            instanceRoot,
            agentosRuntimeRoot,
            nodePath        : NODE_PATH,
            residentMcpEnv  : options(makeAgent('codex')).residentMcpEnv,
            hydrateWorkspace: makeHydrate()
        });

        expect(result.mcpMatrix['memory-core']).toBe(false);
        expect(result.mcpPlan.find(server => server.key === 'memory-core').enabled).toBe(false)
    });

    test('invalid host input is normalized and a completed artifact converges after a mid-apply failure', async () => {
        const
            plan           = createManagedAgentWorkspacePlan(logicalInput()),
            badPlan        = structuredClone(plan),
            targetRepoRoot = path.join(repoRoot, 'partial-apply');

        badPlan.agent.id = '/tmp/escaped-agent';

        await expect(applyManagedAgentWorkspacePlan({
            plan            : badPlan,
            targetRepoRoot,
            instanceRoot,
            agentosRuntimeRoot,
            nodePath        : NODE_PATH,
            residentMcpEnv  : options(makeAgent('codex')).residentMcpEnv,
            hydrateWorkspace: makeHydrate()
        })).rejects.toBeInstanceOf(ManagedWorkspacePreparationError);
        expect(hydrationCalls).toEqual([]);

        let   writes            = 0;
        const failingFileSystem = new Proxy(fs, {
            get(target, property, receiver) {
                const value = Reflect.get(target, property, receiver);

                if (property !== 'writeFile') return typeof value === 'function' ? value.bind(target) : value;

                return async (...args) => {
                    writes++;
                    if (writes === 2) throw Object.assign(new Error('injected mid-apply failure'), {code: 'EIO'});
                    return value.call(target, ...args)
                }
            }
        });
        const applyOptions = {
            plan,
            targetRepoRoot,
            instanceRoot,
            agentosRuntimeRoot,
            nodePath        : NODE_PATH,
            residentMcpEnv  : options(makeAgent('codex')).residentMcpEnv,
            hydrateWorkspace: makeHydrate()
        };

        await expect(applyManagedAgentWorkspacePlan({...applyOptions, fileSystem: failingFileSystem}))
            .rejects.toBeInstanceOf(ManagedWorkspacePreparationError);
        const memoryDir = path.join(instanceRoot, 'agent-a', 'memory');

        expect(await read(path.join(memoryDir, 'MEMORY.md'))).toContain('Seat memory');

        const retry    = await applyManagedAgentWorkspacePlan(applyOptions);
        const statuses = new Map(retry.artifacts.map(({path: artifactPath, status}) => [artifactPath, status]));

        expect(statuses.get(path.join(targetRepoRoot, '.codex', 'config.toml'))).toBe(WORKSPACE_ARTIFACT_STATES.CREATED);
        expect(statuses.get(path.join(memoryDir, 'MEMORY.md'))).toBe(WORKSPACE_ARTIFACT_STATES.MATCH);
        expect(statuses.get(path.join(memoryDir, 'identity.md'))).toBe(WORKSPACE_ARTIFACT_STATES.CREATED)
    });

    test('plan/apply composer resolves once before entering one host apply sequence', async () => {
        const
            events = [],
            agent  = makeAgent('codex'),
            result = await prepareManagedAgentWorkspace({
                ...options(agent, 'compatibility-composer'),
                resolveMatrix(overrides) {
                    events.push('resolve');
                    expect(overrides).toBe(agent.mcpServers);
                    return canonicalMcpMatrix()
                },
                deriveInstanceHome({instanceRoot: rootPath, agentId, harnessType}) {
                    events.push('apply:derive');
                    return path.join(rootPath, agentId, harnessType)
                },
                hydrateWorkspace: async args => {
                    events.push('apply:hydrate');
                    await fs.mkdir(args.projectRoot, {recursive: true});
                    return {hydrated: true}
                }
            });

        expect(events).toEqual(['resolve', 'apply:derive', 'apply:hydrate']);
        expect(Object.keys(result)).toEqual([
            'agentosRuntimeRoot',
            'targetRepoRoot',
            'instanceHome',
            'mcpMatrix',
            'mcpPlan',
            'hydration',
            'artifacts',
            'seatInstructions'
        ])
    });
});

test.describe('prepareManagedAgentWorkspace', () => {
    test('Claude repository trust follows the verified assigned checkout', async () => {
        const repo  = {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'},
              agent = {...makeAgent('claude-desktop'), metadata: {repo}},
              opts  = options(agent);

        const assigned = await trustCheckout(repo, opts.targetRepoRoot);
        await prepareManagedAgentWorkspace({...opts, assignedRepos: [assigned]});

        const config = await fs.readFile(path.join(opts.claudeConfigRoot, '.claude.json'), 'utf8')
            .then(JSON.parse, error => {
                if (error.code === 'ENOENT') return {};
                throw error;
            });

        expect(config.projects?.[await fs.realpath(opts.targetRepoRoot)]?.hasTrustDialogAccepted).toBe(true);
    });

    for (const harnessType of ['claude-code', 'claude-desktop']) {
        test(`Claude repository trust preserves distrust and grants only assigned roots (${harnessType})`, async () => {
            const repo       = {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'},
                  secondary  = {repoSlug: 'neomjs/brain', cloneUrl: 'https://github.com/neomjs/brain.git'},
                  foreign    = {repoSlug: 'other/private', cloneUrl: 'https://github.com/other/private.git'},
                  agent      = {...makeAgent(harnessType), metadata: {repo, repos: [secondary]}},
                  opts       = options(agent),
                  home       = path.join(instanceRoot, agent.id, 'harness', harnessType),
                  configRoot = harnessType === 'claude-code' ? home : opts.claudeConfigRoot,
                  configPath = path.join(configRoot, '.claude.json'),
                  primary    = await trustCheckout(repo, opts.targetRepoRoot),
                  other      = await trustCheckout(secondary, path.join(repoRoot, 'secondary')),
                  unassigned = await trustCheckout(foreign, path.join(repoRoot, 'unassigned')),
                  original   = {theme: 'dark', projects: {
                      [primary.repoPath]: {hasTrustDialogAccepted: false, allowedTools: ['existing']},
                      '/unrelated'      : {hasTrustDialogAccepted: true}
                  }};

            await fs.mkdir(configRoot, {recursive: true});
            await fs.writeFile(configPath, JSON.stringify(original));

            const input   = {...opts, assignedRepos: [primary, other, unassigned]},
                  result  = await prepareManagedAgentWorkspace(input),
                  content = await read(configPath),
                  config  = JSON.parse(content),
                  inode   = (await fs.stat(configPath)).ino;

            expect(config).toEqual({...original, projects: {
                ...original.projects, [other.repoPath]: {hasTrustDialogAccepted: true}
            }});
            expect(result.repoTrust.map(record => record.state)).toEqual(['distrusted', 'projected', 'unverified']);
            expect(result.repoTrust[2].reason).toContain('not a current repository assignment');

            await prepareManagedAgentWorkspace(input);
            expect(await read(configPath)).toBe(content);
            expect((await fs.stat(configPath)).ino).toBe(inode);
        });
    }

    test('Claude repository trust refuses a mismatched origin without creating a grant', async () => {
        const repo  = {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'},
              agent = {...makeAgent('claude-desktop'), metadata: {repo}},
              opts  = options(agent);

        await trustCheckout({...repo, cloneUrl: 'https://github.com/other/checkout.git'}, opts.targetRepoRoot);
        const result = await prepareManagedAgentWorkspace({...opts, assignedRepos: [{...repo, repoPath: opts.targetRepoRoot}]});

        expect(result.repoTrust[0]).toMatchObject({state: 'unverified', reason: 'the checkout origin differs from the assignment'});
        await expect(fs.access(path.join(opts.claudeConfigRoot, '.claude.json'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('Claude repository trust preserves a concurrent native config write', async () => {
        const repo       = {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'},
              agent      = {...makeAgent('claude-desktop'), metadata: {repo}},
              opts       = options(agent),
              assigned   = await trustCheckout(repo, opts.targetRepoRoot),
              configPath = path.join(opts.claudeConfigRoot, '.claude.json'),
              newer      = JSON.stringify({projects: {[opts.targetRepoRoot]: {hasTrustDialogAccepted: false}}, theme: 'newer'});
        let injected = false;

        await fs.mkdir(opts.claudeConfigRoot, {recursive: true});
        await fs.writeFile(configPath, JSON.stringify({theme: 'original'}));
        const fileSystem = {...fs, writeFile: async (file, ...args) => {
            if (!injected && String(file).includes('.neo-fleet-claude-trust-backup.json')) {
                injected = true;
                await fs.writeFile(configPath, newer);
            }
            return fs.writeFile(file, ...args)
        }};

        await expect(prepareManagedAgentWorkspace({...opts, assignedRepos: [assigned], fileSystem}))
            .rejects.toThrow('changed during trust preparation');
        expect(injected).toBe(true);
        expect(await read(configPath)).toBe(newer);
    });

    test('Claude repository trust does not guess a legacy config storage target', async () => {
        const repo     = {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'},
              agent    = {...makeAgent('claude-desktop'), metadata: {repo}},
              opts     = options(agent),
              assigned = await trustCheckout(repo, opts.targetRepoRoot),
              legacy   = path.join(opts.claudeConfigRoot, '.claude', '.config.json');

        await fs.mkdir(path.dirname(legacy), {recursive: true});
        await fs.writeFile(legacy, '{"preserved":true}');
        const result = await prepareManagedAgentWorkspace({...opts, assignedRepos: [assigned]});

        expect(result.repoTrust[0].state).toBe('unverified');
        expect(await read(legacy)).toBe('{"preserved":true}');
        await expect(fs.access(path.join(opts.claudeConfigRoot, '.claude.json'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('codex-desktop NL/GW rows forward placement names without storing values', async () => {
        const opts = options(makeAgent('codex-desktop', {mcpServers: {
            'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': true
        }}));
        const result = await prepareManagedAgentWorkspace(opts);
        const text   = await read(path.join(opts.targetRepoRoot, '.codex/config.toml'));
        for (const key of ['neural-link', 'github-workflow']) {
            const row = result.mcpPlan.find(server => server.key === key);
            expect(row.runtimeEnv).toContain('NEO_PLANE_DATA_ROOT');
            const start = text.indexOf(`[mcp_servers.\"neo-mjs-${key}\"]`);
            expect(text.slice(start).split('\n\n')[0]).toContain('NEO_PLANE_DATA_ROOT');
        }
        expect(text).not.toContain(path.join(root, 'placed-plane'));
    });

    test.describe('a Codex Desktop seat with a reserved launch admission', () => {
        const projectFile = opts => path.join(opts.targetRepoRoot, '.codex/config.toml');
        const homeFile    = prepared => path.join(prepared.instanceHome, 'codex-home', 'config.toml');

        test('Neural Link runs Fleet\'s launcher from the home config, and the project file leaves it out', async () => {
            const opts     = {...options(makeAgent('codex-desktop')), launchAdmission: desktopAdmission()};
            const prepared = await prepareManagedAgentWorkspace(opts);
            const project  = await read(projectFile(opts)), home = await read(homeFile(prepared));
            const table    = tomlMcpTable(home, 'neo-mjs-neural-link');

            expect(tomlMcpTable(project, 'neo-mjs-neural-link')).toBe('');
            expect(tomlMcpTable(project, 'neo-mjs-memory-core')).toContain('https://tenant.example.com/agentos/mc/mcp');
            expect(tomlMcpTable(project, 'neo-mjs-github-workflow')).toContain('mcp-server.mjs');
            expect(table).toContain('fleetMcpLauncher.mjs');
            expect(table).toContain(opts.launchAdmission.grants['neural-link']);
            expect(table).toContain('NEO_FLEET_LAUNCH_ISSUER');
            expect(home).not.toContain('NEO_FLEET_BRIDGE_TOKEN');
            expect((await fs.stat(homeFile(prepared))).mode & 0o777).toBe(0o600);
            expect(prepared.launchAdmissionBinding).toMatchObject({version: 3, kind: 'codex', identity: 'shared-login'});
            expect(JSON.stringify(prepared.launchAdmissionBinding)).not.toContain(opts.launchAdmission.grants['neural-link']);
        });

        test('the table an earlier Fleet rendered moves from the project file into the home, and back without admission', async () => {
            const opts = options(makeAgent('codex-desktop'));
            await prepareManagedAgentWorkspace(opts);
            expect(tomlMcpTable(await read(projectFile(opts)), 'neo-mjs-neural-link')).toContain('mcp-server.mjs');

            const prepared = await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});
            expect(tomlMcpTable(await read(projectFile(opts)), 'neo-mjs-neural-link')).toBe('');
            expect(tomlMcpTable(await read(homeFile(prepared)), 'neo-mjs-neural-link')).toContain('fleetMcpLauncher.mjs');

            await prepareManagedAgentWorkspace(opts);
            expect(tomlMcpTable(await read(projectFile(opts)), 'neo-mjs-neural-link')).toContain('mcp-server.mjs');
            expect(tomlMcpTable(await read(homeFile(prepared)), 'neo-mjs-neural-link')).toBe('');
        });

        test('each Start replaces the last grant, and the seat\'s own switch survives in one table', async () => {
            const opts     = options(makeAgent('codex-desktop')), first = desktopAdmission(), second = desktopAdmission();
            const prepared = await prepareManagedAgentWorkspace({...opts, launchAdmission: first});
            const header   = '[mcp_servers."neo-mjs-neural-link"]';

            await fs.writeFile(homeFile(prepared), (await read(homeFile(prepared))).replace(header, `${header}\nenabled = false`));
            await prepareManagedAgentWorkspace({...opts, launchAdmission: second});

            const home = await read(homeFile(prepared)), table = tomlMcpTable(home, 'neo-mjs-neural-link');
            expect(table).toContain(second.grants['neural-link']);
            expect(table).not.toContain(first.grants['neural-link']);
            expect(table).toContain('enabled = false');
            expect(home.split(header)).toHaveLength(2);
        });

        test('a switch the seat set before any admission merges into the launcher table', async () => {
            const opts     = options(makeAgent('codex-desktop'));
            const prepared = await prepareManagedAgentWorkspace(opts);
            const header   = '[mcp_servers."neo-mjs-neural-link"]';

            await fs.appendFile(homeFile(prepared), `\n${header}\nenabled = false\n`);
            await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});

            const home = await read(homeFile(prepared));
            expect(home.split(header)).toHaveLength(2);
            expect(tomlMcpTable(home, 'neo-mjs-neural-link')).toContain('enabled = false');
            expect(tomlMcpTable(home, 'neo-mjs-neural-link')).toContain('fleetMcpLauncher.mjs');
        });

        test('the seat\'s switch survives Fleet switching Neural Link off and on again', async () => {
            const opts     = options(makeAgent('codex-desktop')), header = '[mcp_servers."neo-mjs-neural-link"]';
            const nlOff    = makeAgent('codex-desktop', {mcpServers: {'memory-core': true, 'knowledge-base': true, 'neural-link': false, 'github-workflow': true}});
            const prepared = await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});

            await fs.writeFile(homeFile(prepared), (await read(homeFile(prepared))).replace(header, `${header}\nenabled = false`));
            await prepareManagedAgentWorkspace({...opts, agent: nlOff, launchAdmission: desktopAdmission()});
            expect(tomlMcpTable(await read(homeFile(prepared)), 'neo-mjs-neural-link').trim(), 'the grant leaves, the switch stays').toBe(`${header}\nenabled = false`);

            await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});

            const home = await read(homeFile(prepared)), table = tomlMcpTable(home, 'neo-mjs-neural-link');
            expect(table).toContain('fleetMcpLauncher.mjs');
            expect(table).toContain('enabled = false');
            expect(home.split(header)).toHaveLength(2);
        });

        test('the seat\'s switch survives a Start without admission and the next one with it', async () => {
            const opts     = options(makeAgent('codex-desktop')), header = '[mcp_servers."neo-mjs-neural-link"]';
            const prepared = await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});

            await fs.writeFile(homeFile(prepared), (await read(homeFile(prepared))).replace(header, `${header}\nenabled = false`));
            await prepareManagedAgentWorkspace(opts);
            expect(tomlMcpTable(await read(homeFile(prepared)), 'neo-mjs-neural-link').trim(), 'the home keeps only the switch').toBe(`${header}\nenabled = false`);
            expect(tomlMcpTable(await read(projectFile(opts)), 'neo-mjs-neural-link')).toContain('mcp-server.mjs');

            await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});

            const home = await read(homeFile(prepared)), table = tomlMcpTable(home, 'neo-mjs-neural-link');
            expect(table).toContain('fleetMcpLauncher.mjs');
            expect(table).toContain('enabled = false');
            expect(home.split(header)).toHaveLength(2);
        });

        test('a launcher table Fleet did not write refuses before a byte changes', async () => {
            const opts     = options(makeAgent('codex-desktop'));
            const prepared = await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});
            const edited   = (await read(homeFile(prepared))).replace('fleetMcpLauncher.mjs', 'operator-launcher.mjs');

            await fs.writeFile(homeFile(prepared), edited);
            await expect(prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()}))
                .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
            expect(await read(homeFile(prepared))).toBe(edited);
        });
    });

    test('retiring an earlier Fleet\'s Code-tab rows keeps one snapshot of the shared config under the seat home, none at HOME root', async () => {
        const
            opts                       = options(makeAgent('claude-desktop')),
            {configPath, instanceHome} = await seedFormerLocalScope(opts, {'neo-mjs-memory-core': {command: NODE_PATH, args: ['former']}}),
            seeded                     = await read(configPath),
            backup                     = path.join(instanceHome, '.neo-fleet-claude-backup.json');

        await prepareManagedAgentWorkspace(opts);
        expect(await read(backup)).toBe(seeded);
        expect((await fs.stat(backup)).mode & 0o777).toBe(0o600);
        expect((await fs.readdir(opts.claudeConfigRoot)).some(name => name.includes('claude-backup'))).toBe(false);

        // with nothing left to retire, the next Start writes neither the shared config nor the snapshot
        const retired = await read(configPath);

        await prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()});
        expect([await read(configPath), await read(backup)]).toEqual([retired, seeded]);
    });

    test('the Desktop profile carries one launcher row per enabled server: literal login and placement, its grant, no credential', async () => {
        const
            agent = {...makeAgent('claude-desktop', {id: 'custom-id', mcpServers: {'github-workflow': true}}), githubUsername: 'neo-opus-ada'},
            opts  = {...options(agent), launchAdmission: desktopAdmission('neo-opus-ada')},
            home  = path.join(instanceRoot, 'custom-id/harness/claude-desktop'),
            file  = path.join(home, 'claude_desktop_config.json');

        await fs.mkdir(home, {recursive: true});
        await fs.writeFile(file, JSON.stringify({preferences: {keep: true}, mcpServers: {foreign: {command: 'keep'}}}));

        const
            result = await prepareManagedAgentWorkspace(opts),
            raw    = await read(file),
            config = JSON.parse(raw);

        expect(config.preferences).toEqual({keep: true});
        expect(Object.keys(config.mcpServers).sort())
            .toEqual(['foreign', 'neo-mjs-github-workflow', 'neo-mjs-knowledge-base', 'neo-mjs-memory-core', 'neo-mjs-neural-link']);
        expect(config.mcpServers.foreign).toEqual({command: 'keep'});
        expect(config.mcpServers['neo-mjs-memory-core']).toEqual({
            command: NODE_PATH,
            args   : [path.join(agentosRuntimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'memory-core'],
            env    : {
                NEO_AGENT_IDENTITY     : 'neo-opus-ada',
                NEO_FLEET_LAUNCH_ISSUER: 'http://127.0.0.1:47123',
                NEO_FLEET_LAUNCH_GRANT : opts.launchAdmission.grants['memory-core']
            }
        });
        // the GitHub row carries its grant, never the PAT it redeems; every row its own grant
        expect(Object.keys(config.mcpServers['neo-mjs-github-workflow'].env).sort())
            .toEqual(['NEO_AGENT_IDENTITY', 'NEO_FLEET_LAUNCH_GRANT', 'NEO_FLEET_LAUNCH_ISSUER', 'NEO_PLANE_DATA_ROOT']);
        expect(new Set(Object.values(config.mcpServers).map(row => row.env?.NEO_FLEET_LAUNCH_GRANT).filter(Boolean)).size).toBe(4);
        expect(raw).not.toContain('custom-id');
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        expect(result.artifacts).toEqual(expect.arrayContaining([{path: file, status: WORKSPACE_ARTIFACT_STATES.UPDATED, ownedKeys: 'mcpServers.neo-mjs-*'}]));
        // a seat that never had Code-tab rows leaves the shared config alone
        await expect(fs.stat(path.join(opts.claudeConfigRoot, '.claude.json'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('an earlier Fleet\'s Code-tab rows are retired only as its receipt recorded them; everything else stays', async () => {
        const
            former                     = {'neo-mjs-memory-core': {command: NODE_PATH, args: ['former'], env: {NEO_PLANE_DATA_ROOT: '${NEO_PLANE_DATA_ROOT}'}}},
            opts                       = options(makeAgent('claude-desktop')),
            {configPath, instanceHome} = await seedFormerLocalScope(opts, former),
            result                     = await prepareManagedAgentWorkspace(opts),
            config                     = JSON.parse(await read(configPath));

        expect(config.custom).toBe(7);
        expect(config.projects['/foreign']).toEqual({mcpServers: {foreign: {command: 'keep'}}});
        expect(config.projects[opts.targetRepoRoot])
            .toEqual({hasTrustDialogAccepted: true, disabledMcpServers: ['neo-mjs-neural-link'], mcpServers: {other: {command: 'keep'}}});
        await expect(fs.stat(path.join(instanceHome, '.neo-fleet-claude-project.json'))).rejects.toMatchObject({code: 'ENOENT'});
        expect(result.artifacts).toEqual(expect.arrayContaining([{
            path: configPath, status: WORKSPACE_ARTIFACT_STATES.UPDATED, ownedKeys: 'projects.<managed-clone>.mcpServers.neo-mjs-* retired'
        }]));

        // a row someone edited after Fleet wrote it is not Fleet's to remove, and nothing in the file moves
        const
            other  = options(makeAgent('claude-desktop', {id: 'agent-b'})),
            seeded = await seedFormerLocalScope(other, former);

        seeded.config.projects[other.targetRepoRoot].mcpServers['neo-mjs-memory-core'].command = '/operator-edited';
        await fs.writeFile(seeded.configPath, JSON.stringify(seeded.config));

        const before = await read(seeded.configPath);

        await expect(prepareManagedAgentWorkspace(other)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT', artifact: {path: seeded.configPath}});
        expect(await read(seeded.configPath)).toBe(before);
    });

    test('tenant Memory Core and Knowledge Base rows run the launcher as well: neither URL nor bearer slot is written', async () => {
        const opts = options(makeAgent('claude-desktop'));

        opts.mcpTarget = tenantTarget();

        const
            result = await prepareManagedAgentWorkspace(opts),
            raw    = await read(path.join(result.instanceHome, 'claude_desktop_config.json')),
            mc     = JSON.parse(raw).mcpServers['neo-mjs-memory-core'];

        expect(mc.args).toEqual([path.join(agentosRuntimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'memory-core']);
        expect(Object.keys(mc.env).sort()).toEqual(['NEO_AGENT_IDENTITY', 'NEO_FLEET_LAUNCH_GRANT', 'NEO_FLEET_LAUNCH_ISSUER']);
        expect(raw).not.toContain('tenant.example.com');
        expect(raw).not.toContain('NEO_MCP_REMOTE_TOKEN');

        // the bridge a tenant row hands to must be installed before any row is written
        await fs.rm(path.join(agentosRuntimeRoot, 'ai/mcp/client/stdioToStreamableHttp.mjs'));
        await expect(prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()})).rejects.toMatchObject({code: 'FLEET_WORKSPACE_UNSUPPORTED'});
        expect(await read(path.join(result.instanceHome, 'claude_desktop_config.json'))).toBe(raw);
    });

    test('profile rows an earlier Fleet wrote before receipts are replaced; rows nobody accounts for refuse untouched', async () => {
        const opts     = options(makeAgent('claude-desktop', {mcpServers: {'neural-link': false}}));
        const home     = path.join(instanceRoot, 'agent-a/harness/claude-desktop');
        const filePath = path.join(home, 'claude_desktop_config.json');
        await fs.mkdir(home, {recursive: true});
        const legacy = {preferences: {keep: true}, mcpServers: {foreign: {command: 'keep'}}};
        for (const key of ['memory-core', 'knowledge-base']) legacy.mcpServers[`neo-mjs-${key}`] = {
            command: NODE_PATH, args: [path.join(agentosRuntimeRoot, `ai/mcp/server/${key}/mcp-server.mjs`)],
            env    : {NEO_AGENT_IDENTITY: 'agent-a'}
        };
        await fs.writeFile(filePath, JSON.stringify(legacy));
        await prepareManagedAgentWorkspace(opts);

        const config = JSON.parse(await read(filePath));

        expect(config.preferences).toEqual({keep: true});
        // the GitHub row an earlier Fleet could not write without its PAT now exists: it redeems the PAT at launch
        expect(Object.keys(config.mcpServers).sort()).toEqual(['foreign', 'neo-mjs-github-workflow', 'neo-mjs-knowledge-base', 'neo-mjs-memory-core']);
        expect(config.mcpServers['neo-mjs-memory-core'].args.slice(1)).toEqual(['--server', 'memory-core']);

        config.mcpServers['neo-mjs-memory-core'] = {command: '/operator-edited'};
        await fs.writeFile(filePath, JSON.stringify(config));

        const before = await read(filePath);

        await expect(prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()})).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await read(filePath)).toBe(before);
    });

    test('a preparation interrupted at either of its two writes converges on the next Start', async () => {
        for (const interrupted of ['claude_desktop_config.json', '.neo-fleet-claude-desktop-profile.json']) {
            const
                opts    = options(makeAgent('claude-desktop', {id: `interrupted-${interrupted.length}`})),
                first   = await prepareManagedAgentWorkspace(opts),
                file    = path.join(first.instanceHome, 'claude_desktop_config.json'),
                target  = path.join(first.instanceHome, interrupted),
                written = await read(file),
                failing = new Proxy(fs, {get(fileSystem, key) {
                    return key === 'rename'
                        ? async (from, to) => {
                            if (to === target) throw Object.assign(new Error('interrupted'), {code: 'EIO'});
                            return fileSystem.rename(from, to)
                        }
                        : fileSystem[key]
                }});

            await expect(prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission(), fileSystem: failing}), interrupted).rejects.toThrow();
            expect(await read(file), interrupted).toBe(written);

            const next = {...opts, launchAdmission: desktopAdmission()};

            await prepareManagedAgentWorkspace(next);
            expect(JSON.parse(await read(file)).mcpServers['neo-mjs-memory-core'].env.NEO_FLEET_LAUNCH_GRANT, interrupted)
                .toBe(next.launchAdmission.grants['memory-core'])
        }
    });

    test('Node execution mode belongs only to the selected Electron executable', () => {
        const runtime = {execPath: '/app/Electron', versions: {electron: '43.5.0'}};

        expect(deriveNodeRuntimeEnv('/app/Electron', runtime)).toEqual({ELECTRON_RUN_AS_NODE: '1'});
        expect(deriveNodeRuntimeEnv('/usr/local/bin/node', runtime)).toEqual({});
        expect(deriveNodeRuntimeEnv('/app/Electron', {...runtime, versions: {}})).toEqual({});
    });

    for (const harnessType of ['codex', 'codex-desktop', 'claude-code', 'claude-desktop', 'kimi-code', 'opencode']) {
        test(`${harnessType}: upgrade the exact prior MCP runtime without changing login files`, async () => {
            const opts = {
                ...options(makeAgent(harnessType)),
                runtime: {execPath: NODE_PATH, versions: {}}
            };
            const first      = await prepareManagedAgentWorkspace(opts);
            const configPath = {
                codex           : path.join(opts.targetRepoRoot, '.codex/config.toml'),
                'codex-desktop' : path.join(opts.targetRepoRoot, '.codex/config.toml'),
                'claude-code'   : path.join(first.instanceHome, 'mcp-config.json'),
                'claude-desktop': path.join(first.instanceHome, 'claude_desktop_config.json'),
                'kimi-code'     : path.join(opts.targetRepoRoot, '.kimi-code/mcp.json'),
                opencode        : path.join(opts.targetRepoRoot, 'opencode.jsonc')
            }[harnessType];
            const before     = await read(configPath);
            const authPath   = path.join(first.instanceHome, 'auth.json');
            const parentMode = process.env.ELECTRON_RUN_AS_NODE;

            await fs.writeFile(authPath, 'resident login bytes\n');
            expect(before).not.toContain('ELECTRON_RUN_AS_NODE');
            opts.runtime.versions.electron = '43.5.0';

            const upgraded = await prepareManagedAgentWorkspace(opts);
            expect(await read(configPath)).toContain('ELECTRON_RUN_AS_NODE');
            expect(upgraded.artifacts.find(item => item.path === configPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
            expect(await read(authPath)).toBe('resident login bytes\n');
            expect(process.env.ELECTRON_RUN_AS_NODE).toBe(parentMode);
            expect((await prepareManagedAgentWorkspace(opts)).artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);

            await fs.writeFile(configPath, before.replaceAll(NODE_PATH, '/edited/node'));
            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        });
    }

    test('Electron MCP upgrade preserves remote endpoints, resident TOML and nested Codex login', async () => {
        const opts       = {...options(makeAgent('codex-desktop')), mcpTarget: tenantTarget(), runtime: {execPath: NODE_PATH, versions: {}}};
        const first      = await prepareManagedAgentWorkspace(opts);
        const configPath = path.join(opts.targetRepoRoot, '.codex/config.toml');
        const resident   = '\n[resident]\nkeep = "owned by the peer"\n';
        const authPath   = path.join(first.instanceHome, 'codex-home/auth.json');

        await fs.writeFile(configPath, await read(configPath) + resident);
        await fs.writeFile(authPath, 'private login fixture\n');
        opts.runtime.versions.electron = '43.5.0';
        await prepareManagedAgentWorkspace(opts);

        const result = await read(configPath);
        expect(result).toContain(resident);
        expect(result).toContain('https://tenant.example.com/agentos/mc/mcp');
        expect(result.match(/ELECTRON_RUN_AS_NODE/g)).toHaveLength(3);
        expect(await read(authPath)).toBe('private login fixture\n');

        opts.agent     = makeAgent('codex-desktop', {mcpServers: {'memory-core': false, 'knowledge-base': false}});
        opts.mcpTarget = null;
        await prepareManagedAgentWorkspace(opts);
        expect((await read(configPath)).match(/ELECTRON_RUN_AS_NODE/g)).toHaveLength(3);
        expect(await read(configPath)).not.toContain('https://tenant.example.com/agentos/mc/mcp');
        opts.agent     = makeAgent('codex-desktop');
        opts.mcpTarget = tenantTarget();
        await prepareManagedAgentWorkspace(opts);
        expect((await read(configPath)).match(/ELECTRON_RUN_AS_NODE/g)).toHaveLength(3);
        expect(await read(configPath)).toContain('https://tenant.example.com/agentos/mc/mcp');
    });

    test.describe('a packaged runtime an install moved (#1136)', () => {
        const resident = '\n[mcp_servers."neo-mjs-github-workflow".tools."list_issues"]\napproval_mode = "approve"\n\n[resident]\nkeep = "owned by the peer"\n';

        /** @summary A packaged runtime in the installed shape: the organism and executable inside one bundle. */
        async function packagedRuntime(bundle) {
            const organism   = path.join(root, bundle, 'Contents/Resources/organism'),
                  executable = path.join(root, bundle, 'Contents/MacOS/Neo Harness');

            await fs.cp(agentosRuntimeRoot, organism, {recursive: true});
            await fs.mkdir(path.dirname(executable), {recursive: true});
            await fs.writeFile(executable, '#!/bin/sh\n', {mode: 0o755});

            return {agentosRuntimeRoot: organism, nodePath: executable}
        }

        /** @summary One codex-desktop seat on the plane, started from the runtime given, as a packaged Fleet starts it. */
        function startFrom(runtime) {
            return {
                ...options(makeAgent('codex-desktop')), ...runtime, mcpTarget: tenantTarget(),
                runtime: {execPath: runtime.nodePath, versions: {electron: '43.5.0'}}
            }
        }

        test('the next Start moves the rows to the installed runtime; transport, receipt and resident tables stay', async () => {
            const bundled    = await packagedRuntime('Neo Harness.app'),
                  generation = await packagedRuntime('runtime/gen-b/host.runtime'),
                  first      = await prepareManagedAgentWorkspace(startFrom(bundled)),
                  configPath = path.join(first.targetRepoRoot, '.codex/config.toml'),
                  receipt    = path.join(first.instanceHome, '.neo-fleet-mcp-transport.json');

            await fs.writeFile(configPath, await read(configPath) + resident);

            const receiptBefore = await read(receipt);

            // the replaced bundle is gone, as after an install
            await fs.rm(path.join(root, 'Neo Harness.app'), {recursive: true});

            const moved  = await prepareManagedAgentWorkspace(startFrom(generation)),
                  result = await read(configPath);

            expect(moved.artifacts.find(item => item.path === configPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
            expect(result).not.toContain(bundled.agentosRuntimeRoot);
            expect(result.split(generation.nodePath)).toHaveLength(4);
            expect(result).toContain(resident);
            expect(result).toContain('https://tenant.example.com/agentos/mc/mcp');
            expect(await read(receipt)).toBe(receiptBefore);
            expect((await prepareManagedAgentWorkspace(startFrom(generation))).artifacts
                .every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true)
        });

        test('a seat whose Neural Link runs through the launcher moves too: the project file stays without it', async () => {
            const bundled    = await packagedRuntime('Neo Harness.app'),
                  generation = await packagedRuntime('runtime/gen-b/host.runtime'),
                  launched   = runtime => ({...startFrom(runtime), launchAdmission: desktopAdmission()}),
                  first      = await prepareManagedAgentWorkspace(launched(bundled)),
                  configPath = path.join(first.targetRepoRoot, '.codex/config.toml');

            expect(tomlMcpTable(await read(configPath), 'neo-mjs-neural-link')).toBe('');
            let prior = await read(configPath);
            for (const name of ['NEO_MCP_REMOTE_TOKEN', 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET']) {
                prior = prior.replace(`"${name}",`, '')
            }
            await fs.writeFile(configPath, prior + resident);
            await fs.rm(path.join(root, 'Neo Harness.app'), {recursive: true});

            const moved  = await prepareManagedAgentWorkspace(launched(generation)),
                  result = await read(configPath);

            expect(moved.artifacts.find(item => item.path === configPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
            expect(result).not.toContain(bundled.agentosRuntimeRoot);
            expect(result).toContain(generation.nodePath);
            expect(tomlMcpTable(result, 'neo-mjs-neural-link')).toBe('');
            expect(tomlMcpTable(result, 'neo-mjs-github-workflow')).toContain('NEO_SEAT_PLANE_TARGET');
            expect(result).toContain(resident);
        });

        test('rows rendered before NEO_NL_PORT joined Neural Link move too, with and without a runtime move', async () => {
            const bundled    = await packagedRuntime('Neo Harness.app'),
                  generation = await packagedRuntime('runtime/gen-b/host.runtime');

            for (const [from, to] of [[generation, generation], [bundled, generation]]) {
                const first      = await prepareManagedAgentWorkspace(startFrom(from)),
                      configPath = path.join(first.targetRepoRoot, '.codex/config.toml'),
                      current    = await read(configPath);

                expect(current).toContain('"NEO_AGENT_IDENTITY","NEO_NL_PORT","NEO_FLEET_BRIDGE_TOKEN"');
                // the render from before NEO_NL_PORT joined: the same rows without it
                await fs.writeFile(configPath, current.replace('"NEO_NL_PORT",', '') + resident);

                const moved = await prepareManagedAgentWorkspace(startFrom(to));

                expect(moved.artifacts.find(item => item.path === configPath).status, from.nodePath).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
                expect(await read(configPath)).toContain('"NEO_AGENT_IDENTITY","NEO_NL_PORT","NEO_FLEET_BRIDGE_TOKEN"');
                expect(await read(configPath)).toContain(resident);

                await fs.rm(first.targetRepoRoot, {recursive: true})
            }
        });

        test('independent prior GitHub and Neural Link vocabularies upgrade across receipts and packaged runtime moves', async () => {
            const bundled    = await packagedRuntime('Neo Harness.app'),
                  generation = await packagedRuntime('runtime/gen-b/host.runtime'),
                  planeNames = ['NEO_MCP_REMOTE_TOKEN', 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET'];

            for (const [from, to] of [[generation, generation], [bundled, generation]]) {
                for (const prior of [['github-workflow'], ['neural-link'], ['github-workflow', 'neural-link']]) {
                    for (const missingReceipt of [false, true]) {
                        const first       = await prepareManagedAgentWorkspace(startFrom(from)),
                              configPath  = path.join(first.targetRepoRoot, '.codex/config.toml'),
                              receiptPath = path.join(first.instanceHome, '.neo-fleet-mcp-project.json'),
                              current     = await read(configPath);
                        for (const name of planeNames) expect(tomlMcpTable(current, 'neo-mjs-github-workflow')).toContain(name);
                        let previous = current;
                        if (prior.includes('github-workflow')) for (const name of planeNames) previous = previous.replace(`"${name}",`, '');
                        if (prior.includes('neural-link')) previous = previous.replace('"NEO_NL_PORT",', '');
                        await fs.writeFile(configPath, previous + resident);
                        if (missingReceipt) await fs.unlink(receiptPath);

                        const upgraded = await prepareManagedAgentWorkspace(startFrom(to)), restored = await read(configPath);
                        expect(upgraded.artifacts.find(item => item.path === configPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
                        for (const name of planeNames) expect(tomlMcpTable(restored, 'neo-mjs-github-workflow')).toContain(name);
                        expect(tomlMcpTable(restored, 'neo-mjs-neural-link')).toContain('NEO_NL_PORT');
                        expect(restored).toContain(resident);
                        expect(restored).toContain(to.nodePath);
                        expect(JSON.parse(await read(receiptPath)).sha256).toMatch(/^[a-f0-9]{64}$/);
                        await fs.rm(first.targetRepoRoot, {recursive: true})
                    }
                }
            }
        });

        test('anything but an exact earlier render still refuses without overwrite', async () => {
            const bundled    = await packagedRuntime('Neo Harness.app'),
                  other      = await packagedRuntime('Other.app'),
                  generation = await packagedRuntime('runtime/gen-b/host.runtime');

            // edits one server's own table, never a transport row: those refuse on the receipt instead
            const inTable = (name, edit) => text => {
                const start = text.indexOf(`[mcp_servers."${name}"]`),
                      end   = text.indexOf('\n[', start + 1);

                return text.slice(0, start) + edit(text.slice(start, end)) + text.slice(end)
            };

            const edits = {
                'a hand-pointed executable'        : text => text.replaceAll(`"${bundled.nodePath}"`, '"/usr/local/bin/node"'),
                'a root outside the packaged shape': text => text
                    .replaceAll(bundled.agentosRuntimeRoot, path.join(root, 'checkout'))
                    .replaceAll(bundled.nodePath, path.join(root, 'checkout-node')),
                'another managed byte changed': inTable('neo-mjs-neural-link', table => table.replace('tool_timeout_sec = 120', 'tool_timeout_sec = 121')),
                'rows naming two runtimes'    : inTable('neo-mjs-github-workflow', table => table
                    .replaceAll(bundled.agentosRuntimeRoot, other.agentosRuntimeRoot)
                    .replaceAll(bundled.nodePath, other.nodePath))
            };

            for (const [label, edit] of Object.entries(edits)) {
                const first      = await prepareManagedAgentWorkspace(startFrom(bundled)),
                      configPath = path.join(first.targetRepoRoot, '.codex/config.toml'),
                      edited     = edit(await read(configPath));

                expect(edited, label).not.toBe(await read(configPath));
                await fs.writeFile(configPath, edited);
                await expect(prepareManagedAgentWorkspace(startFrom(generation)), label).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
                expect(await read(configPath), label).toBe(edited);

                await fs.rm(first.targetRepoRoot, {recursive: true})
            }
        })
    });

    test('installed Codex parser and Electron execute the generated MCP command', async () => {
        test.skip(!process.versions.electron || !process.env.NEO_TEST_CODEX_BIN,
            'Requires the packaged Electron runtime and an installed Codex CLI.');

        const entry = path.join(agentosRuntimeRoot, MCP_ENTRYPOINTS[2]);
        await fs.writeFile(entry, [
            `import {McpServer} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'))};`,
            `import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};`,
            'const server = new McpServer({name: "runtime-probe", version: "1.0.0"});',
            'server.registerTool("runtime_probe", {inputSchema: {}}, async () => ({content: [{type: "text", text: JSON.stringify({electron: process.versions.electron, mode: process.env.ELECTRON_RUN_AS_NODE})}]}));',
            'await server.connect(new StdioServerTransport());'
        ].join('\n'));

        const opts       = {...options(makeAgent('codex-desktop')), mcpTarget: tenantTarget()};
        const result     = await prepareManagedAgentWorkspace(opts);
        const homePath   = path.join(result.instanceHome, 'codex-home', 'config.toml');
        const nativeHome = (await read(homePath)).replace(
            '# Fleet-managed remote MCP project trust begin\n',
            '# Fleet-managed remote MCP project trust begin\n' +
            'notify = ["/fixture/native-notify", "turn-ended"]\nmodel = "gpt-6-astra"\n' +
            'model_reasoning_effort = "ultra"\n\n'
        );
        await fs.writeFile(homePath, nativeHome);
        await prepareManagedAgentWorkspace(opts);
        expect(await read(homePath)).toBe(nativeHome);
        const listed = spawnSync(process.env.NEO_TEST_CODEX_BIN, ['mcp', 'list', '--json'], {
            cwd     : opts.targetRepoRoot,
            env     : {PATH: process.env.PATH, CODEX_HOME: path.join(result.instanceHome, 'codex-home')},
            encoding: 'utf8',
            timeout : 10000
        });
        expect(listed.status, listed.stderr).toBe(0);
        const row = JSON.parse(listed.stdout).find(item => item.name === 'neo-mjs-neural-link');
        expect(row.transport.env).toEqual({ELECTRON_RUN_AS_NODE: '1'});

        const transport = new StdioClientTransport({
            command: row.transport.command,
            args   : row.transport.args,
            env    : row.transport.env,
            cwd    : opts.targetRepoRoot,
            stderr : 'pipe'
        });
        const client = new Client({name: 'runtime-proof', version: '1.0.0'});
        try {
            await client.connect(transport);
            const response = await client.callTool({name: 'runtime_probe', arguments: {}});
            expect(JSON.parse(response.content[0].text)).toEqual({electron: process.versions.electron, mode: '1'});
        } finally {
            await client.close();
        }
    });

    for (const harnessType of ['codex', 'codex-desktop']) {
        test(`${harnessType}: context defaults come only from the selected repository`, async () => {
            const opts         = options(makeAgent(harnessType));
            const templatePath = path.join(opts.targetRepoRoot, '.codex', 'config.template.toml');
            await fs.mkdir(path.dirname(templatePath), {recursive: true});
            await fs.writeFile(templatePath, [
                '"model_context_window" = 1000000',
                'model_auto_compact_token_limit = 850000',
                'model = "not-copied"',
                'model_max_output_tokens = 128000',
                'approval_policy = "never"',
                'notes = """',
                'model_context_window = 42',
                '"""',
                '[sandbox_workspace_write]',
                'network_access = true',
                '[nested]',
                'model_context_window = 99'
            ].join('\n'));
            await fs.mkdir(path.join(agentosRuntimeRoot, '.codex'), {recursive: true});
            await fs.writeFile(path.join(agentosRuntimeRoot, '.codex', 'config.template.toml'), 'model_context_window = 7\n');

            const prepared = await prepareManagedAgentWorkspace(opts);
            const config   = await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'));
            expect(config).toContain('model_context_window = 1000000\nmodel_auto_compact_token_limit = 850000\n');
            expect(config).not.toMatch(/not-copied|model_max_output_tokens|approval_policy|network_access|notes|\[nested\]/);
            expect(prepared.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.CREATED);
        });

        for (const scope of ['project', 'home']) {
            for (const key of ['model_context_window', 'model_auto_compact_token_limit']) {
                test(`${harnessType}: one explicit ${scope} ${key} preserves the resident policy`, async () => {
                    const opts        = options(makeAgent(harnessType));
                    const prepared    = await prepareManagedAgentWorkspace(opts);
                    const projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml');
                    const homePath    = path.join(prepared.instanceHome, ...(harnessType === 'codex-desktop' ? ['codex-home'] : []), 'config.toml');
                    const policyPath  = scope === 'project' ? projectPath : homePath;
                    await fs.writeFile(policyPath, `"${key}" = 123456\n` + await read(policyPath));
                    const projectBefore = await read(projectPath);
                    const homeBefore    = await read(homePath);
                    await fs.writeFile(path.join(opts.targetRepoRoot, '.codex', 'config.template.toml'),
                        'model_context_window = 1000000\nmodel_auto_compact_token_limit = 850000\n');

                    const repeated = await prepareManagedAgentWorkspace(opts);
                    expect(await read(projectPath)).toBe(projectBefore);
                    expect(await read(homePath)).toBe(homeBefore);
                    expect(repeated.artifacts.every(artifact => artifact.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
                });
            }
        }
    }

    test('Codex context seeding upgrades MCP-only output once and preserves resident text and login', async () => {
        const opts         = options(makeAgent('codex-desktop'));
        const prepared     = await prepareManagedAgentWorkspace(opts);
        const projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml');
        const homePath     = path.join(prepared.instanceHome, 'codex-home', 'config.toml');
        const authPath     = path.join(prepared.instanceHome, 'codex-home', 'auth.json');
        const templatePath = path.join(opts.targetRepoRoot, '.codex', 'config.template.toml');
        const resident     = '# retain this comment\nnotes = """\nmodel_context_window = 42\n"""\n';
        const original     = resident + await read(projectPath) + '\n[custom]\nmodel_context_window = 17\n';
        const homeBefore   = await read(homePath);
        await fs.writeFile(projectPath, original);
        await fs.writeFile(authPath, '{"fixture":"login-preserved"}\n');
        await fs.writeFile(templatePath, 'model_context_window = 1000000\nmodel_auto_compact_token_limit = 850000\n');

        const upgraded = await prepareManagedAgentWorkspace(opts);
        const after    = await read(projectPath);
        expect(upgraded.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(after).toContain('model_context_window = 1000000\nmodel_auto_compact_token_limit = 850000\n');
        expect(after.endsWith(original)).toBe(true);
        expect(await read(homePath)).toBe(homeBefore);
        expect(await read(authPath)).toBe('{"fixture":"login-preserved"}\n');

        await fs.writeFile(templatePath, 'model_context_window = "later-invalid-policy"\n');
        const repeated = await prepareManagedAgentWorkspace(opts);
        expect(await read(projectPath)).toBe(after);
        expect(repeated.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.MATCH);
    });

    test('Codex context seeding ignores nested keys and literal-string lookalikes', async () => {
        const opts = options(makeAgent('codex'));
        await fs.mkdir(path.join(opts.targetRepoRoot, '.codex'), {recursive: true});
        await fs.writeFile(path.join(opts.targetRepoRoot, '.codex', 'config.template.toml'), [
            "notes = '''",
            'model_context_window = 1000000',
            "'''",
            '[profile]',
            'model_auto_compact_token_limit = 850000'
        ].join('\n'));
        await prepareManagedAgentWorkspace(opts);
        const config = await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'));
        expect(config).not.toMatch(/model_context_window|model_auto_compact_token_limit/);
    });

    test('Codex context seeding accepts a template with only one supported default', async () => {
        const opts = options(makeAgent('codex'));
        await fs.mkdir(path.join(opts.targetRepoRoot, '.codex'), {recursive: true});
        await fs.writeFile(path.join(opts.targetRepoRoot, '.codex', 'config.template.toml'), 'model_context_window = 800000\n');
        await prepareManagedAgentWorkspace(opts);
        const config = await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'));
        expect(config).toContain('model_context_window = 800000\n');
        expect(config).not.toContain('model_auto_compact_token_limit');
    });

    for (const value of ['"secret-invalid-value"', '0', '-1', '1.5', '99999999999999999999', '[invalid-secret']) {
        test(`Codex context seeding refuses malformed policy ${value} without exposing its content`, async () => {
            const opts         = options(makeAgent('codex'));
            const templatePath = path.join(opts.targetRepoRoot, '.codex', 'config.template.toml');
            await fs.mkdir(path.dirname(templatePath), {recursive: true});
            await fs.writeFile(templatePath, `model_context_window = ${value}\n`);
            const failure = await prepareManagedAgentWorkspace(opts).catch(error => error);
            expect(failure).toBeInstanceOf(ManagedWorkspacePreparationError);
            expect(failure.message).toContain(templatePath);
            expect(failure.message).not.toContain('secret');
            await expect(fs.stat(path.join(opts.targetRepoRoot, '.codex', 'config.toml'))).rejects.toMatchObject({code: 'ENOENT'});
        });
    }

    test('Codex context seeding refuses a symlinked repository template', async () => {
        const opts = options(makeAgent('codex'));
        await fs.mkdir(path.join(opts.targetRepoRoot, '.codex'), {recursive: true});
        const outside = path.join(repoRoot, 'other-policy.toml');
        await fs.writeFile(outside, 'model_context_window = 1000000\n');
        await fs.symlink(outside, path.join(opts.targetRepoRoot, '.codex', 'config.template.toml'));
        await expect(prepareManagedAgentWorkspace(opts)).rejects.toThrow(/symlinked/);
    });

    test('Codex: template-free runtime → project MCP projection + isolated home policy, all CREATED', async () => {
        const
            opts              = options(makeAgent('codex')),
            result            = await prepareManagedAgentWorkspace(opts),
            projectConfigPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            homeConfigPath    = path.join(result.instanceHome, 'config.toml'),
            memoriesPath      = path.join(result.instanceHome, 'memories'),
            projectConfig     = await read(projectConfigPath),
            homeConfig        = await read(homeConfigPath);

        expect(hydrationCalls).toHaveLength(1);
        expect(hydrationCalls[0]).toMatchObject({mainCheckout: agentosRuntimeRoot, projectRoot: opts.targetRepoRoot});
        expect(result.agentosRuntimeRoot).toBe(agentosRuntimeRoot);
        expect(result.targetRepoRoot).toBe(opts.targetRepoRoot);
        expect(result.hydration).toEqual({hydrated: true});
        expect(result.mcpPlan).toHaveLength(5);
        expect(result.mcpPlan.map(server => server.key)).toEqual([
            'memory-core',
            'knowledge-base',
            'neural-link',
            'github-workflow',
            'gitlab-workflow'
        ]);
        expect(result.mcpPlan.every(server =>
            Array.isArray(server.args) &&
            Array.isArray(server.runtimeEnv) &&
            Array.isArray(server.requiredRuntimeEnv) &&
            Array.isArray(server.secretEnv) &&
            (['memory-core', 'knowledge-base'].includes(server.key)
                ? server.target === 'tenant' && server.transport === 'streamable-http'
                : server.target === 'resident' && server.transport === 'stdio')
        )).toBe(true);
        expect(result.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.CREATED));

        // Fresh target clones have no dependencies: every executable and Neural Link's package cwd
        // come from AgentOS, while project artifacts remain under the target repository.
        expect(projectConfig).toContain(`command = ${JSON.stringify(NODE_PATH)}`);
        expect(projectConfig).toContain(path.join(agentosRuntimeRoot, 'ai/mcp/server/neural-link/mcp-server.mjs'));
        expect(projectConfig).toContain('https://tenant.example.com/agentos/mc/mcp');
        expect(projectConfig).toContain(JSON.stringify(['--cwd', agentosRuntimeRoot]).slice(1, -1));
        expect(projectConfig).not.toContain('command = "npm"');
        await expect(fs.stat(path.join(opts.targetRepoRoot, 'node_modules'))).rejects.toMatchObject({code: 'ENOENT'});

        // All catalog keys are projected from current defaults. Only the switched-off optional workflows
        // say so; the switched-on servers carry no `enabled`, so the seat's own switch decides.
        expect(projectConfig.match(/^\[mcp_servers\."[^"]+"\]$|^enabled\s*=.*$/gm)).toEqual([
            '[mcp_servers."neo-mjs-memory-core"]',
            '[mcp_servers."neo-mjs-knowledge-base"]',
            '[mcp_servers."neo-mjs-neural-link"]',
            '[mcp_servers."neo-mjs-github-workflow"]',
            '[mcp_servers."neo-mjs-gitlab-workflow"]',
            'enabled = false'
        ]);
        expect(homeConfig).toContain('cli_auth_credentials_store = "file"');
        expect(homeConfig).toContain('mcp_oauth_credentials_store = "file"');
        expect(homeConfig).toContain(`[projects.${JSON.stringify(opts.targetRepoRoot)}]`);
        expect(homeConfig).toContain('trust_level = "trusted"');
        expect(homeConfig).toBe([
            '# Fleet-owned Codex home policy. Authentication material itself is created by Codex login, never by Fleet.',
            'cli_auth_credentials_store = "file"',
            'mcp_oauth_credentials_store = "file"',
            '',
            '# Fleet-managed remote MCP project trust begin',
            `[projects.${JSON.stringify(opts.targetRepoRoot)}]`,
            'trust_level = "trusted"',
            '# Fleet-managed remote MCP project trust end',
            '',
            '[features]',
            'memories = true',
            ''
        ].join('\n'));
        expect(homeConfig).toContain('memories = true');
        expect((await fs.stat(memoriesPath)).isDirectory()).toBe(true);
        expect((await fs.stat(homeConfigPath)).mode & 0o777).toBe(0o600);
    });

    test('a prepared seat holds its own .env in the seat folder, owner-only and outside the clone, and re-entry keeps the operator\'s lines', async () => {
        const
            opts    = options(makeAgent('codex')),
            envFile = path.join(instanceRoot, 'agent-a', '.env');

        await prepareManagedAgentWorkspace(opts);

        expect((await fs.stat(envFile)).mode & 0o777).toBe(0o600);
        expect(envFile.startsWith(opts.targetRepoRoot + path.sep), 'never inside the clone').toBe(false);

        await fs.appendFile(envFile, 'SECOND_FORGE_HOST=gitlab.example.com\n');

        const operatorBytes = await read(envFile);

        await prepareManagedAgentWorkspace(options(makeAgent('codex')));

        expect(await read(envFile), 'a re-entry rewrites nothing of the operator\'s').toBe(operatorBytes)
    });

    test('OpenCode and Kimi point --env-file at the seat-folder .env and upgrade legacy repo-root .env configs', async () => {
        for (const harnessType of ['opencode', 'opencode-desktop', 'kimi-code']) {
            const
                agentId = `seat-env-${harnessType}`,
                opts    = options(makeAgent(harnessType, {id: agentId})),
                envFile = path.join(instanceRoot, agentId, '.env'),
                repoEnv = path.join(opts.targetRepoRoot, '.env'),
                cfgPath = harnessType === 'kimi-code'
                    ? path.join(opts.targetRepoRoot, '.kimi-code', 'mcp.json')
                    : path.join(opts.targetRepoRoot, 'opencode.jsonc');

            const first = await prepareManagedAgentWorkspace(opts);

            expect((await fs.stat(envFile)).isFile(), `${harnessType} seat .env exists`).toBe(true);
            const firstText = await read(cfgPath);
            expect(firstText, `${harnessType} points --env-file at seat folder`).toContain(`--env-file=${envFile}`);
            expect(firstText, `${harnessType} does not point at nonexistent repo .env`).not.toContain(`--env-file=${repoEnv}`);

            // Simulate a pre-fix seat whose config still carries the legacy repo-root .env path (with no receipt).
            await fs.writeFile(cfgPath, firstText.replaceAll(`--env-file=${envFile}`, `--env-file=${repoEnv}`), 'utf8');
            await fs.rm(path.join(first.instanceHome, '.neo-fleet-mcp-project.json'), {force: true});

            if (harnessType === 'kimi-code') {
                const tomlPath = path.join(first.instanceHome, 'config.toml');
                const tomlText = await read(tomlPath);
                expect(tomlText).toContain(`--env-file="${envFile}"`);
                await fs.writeFile(tomlPath, tomlText.replaceAll(`--env-file="${envFile}"`, `--env-file="${repoEnv}"`), 'utf8');
            }

            const upgraded = await prepareManagedAgentWorkspace(opts);
            expect(upgraded.artifacts.find(a => a.path === cfgPath)?.status, `${harnessType} upgrades cleanly`).toBe('UPDATED');
            expect(await read(cfgPath)).toContain(`--env-file=${envFile}`);
            if (harnessType === 'kimi-code') {
                expect(await read(path.join(first.instanceHome, 'config.toml'))).toContain(`--env-file="${envFile}"`);
            }
        }
    });

    test('a linked .env in the seat folder refuses preparation, and is neither followed nor replaced', async () => {
        const
            envFile = path.join(instanceRoot, 'agent-a', '.env'),
            outside = path.join(instanceRoot, 'outside.env');

        await fs.mkdir(path.dirname(envFile), {recursive: true});
        await fs.writeFile(outside, 'SENTINEL=1\n', {mode: 0o644});
        await fs.symlink(outside, envFile);

        await expect(prepareManagedAgentWorkspace(options(makeAgent('codex')))).rejects.toMatchObject({
            name : 'ManagedWorkspacePreparationError',
            code : 'FLEET_WORKSPACE_PREPARATION_FAILED',
            cause: expect.objectContaining({code: 'FLEET_SEAT_ENV_NOT_REGULAR'})
        });
        expect(await read(outside)).toBe('SENTINEL=1\n');
        expect((await fs.stat(outside)).mode & 0o777).toBe(0o644);
        expect((await fs.lstat(envFile)).isSymbolicLink()).toBe(true)
    });

    test('re-entry reports MATCH and ignores unrelated operator-owned TOML tables/keys', async () => {
        const opts        = options(makeAgent('codex'));
        const first       = await prepareManagedAgentWorkspace(opts);
        const projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml');
        const homePath    = path.join(first.instanceHome, 'config.toml');

        const residentProject = 'project_doc_max_bytes = 131072\n' + await read(projectPath) +
            '\n[mcp_servers."operator-local"]\ncommand = "custom"\n\n[features]\nhooks = true\n';
        await fs.writeFile(projectPath, residentProject, 'utf8');
        await fs.appendFile(homePath, '\n[operator]\nkeep = true\n', 'utf8');

        const second = await prepareManagedAgentWorkspace(opts);

        expect(second.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.MATCH));
        expect(await read(projectPath)).toBe(residentProject);
        expect(await read(homePath)).toContain('[operator]');
    });

    test('divergent owned content refuses without overwrite and exposes only bounded metadata', async () => {
        const opts      = options(makeAgent('codex'));
        const first     = await prepareManagedAgentWorkspace(opts);
        const homePath  = path.join(first.instanceHome, 'config.toml');
        const divergent = (await read(homePath)).replace('memories = true', 'memories = false');

        await fs.writeFile(homePath, divergent, 'utf8');

        let error;
        try {
            await prepareManagedAgentWorkspace(opts);
        } catch (caught) {
            error = caught;
        }

        expect(error).toBeInstanceOf(ManagedWorkspacePreparationError);
        expect(error.code).toBe('FLEET_WORKSPACE_DIVERGENT');
        expect(error.artifact).toMatchObject({
            path     : homePath,
            status   : WORKSPACE_ARTIFACT_STATES.DIVERGENT,
            ownedKeys: 'cli_auth_credentials_store,mcp_oauth_credentials_store,features.memories'
        });
        expect(error.artifact).not.toHaveProperty('actual');
        expect(error.artifact).not.toHaveProperty('desired');
        expect(await read(homePath)).toBe(divergent);
    });

    test('two residents sharing one GitHub identity have disjoint Codex homes and seat memory roots', async () => {
        const
            a       = await prepareManagedAgentWorkspace(options(makeAgent('codex', {id: 'resident-a'}))),
            b       = await prepareManagedAgentWorkspace(options(makeAgent('codex', {id: 'resident-b'}))),
            memoryA = path.join(instanceRoot, 'resident-a', 'memory'),
            memoryB = path.join(instanceRoot, 'resident-b', 'memory');

        expect(a.instanceHome).not.toBe(b.instanceHome);
        expect(path.join(a.instanceHome, 'config.toml')).not.toBe(path.join(b.instanceHome, 'config.toml'));
        expect(path.join(a.instanceHome, 'memories')).not.toBe(path.join(b.instanceHome, 'memories'));
        expect((await fs.stat(path.join(a.instanceHome, 'memories'))).isDirectory()).toBe(true);
        expect((await fs.stat(path.join(b.instanceHome, 'memories'))).isDirectory()).toBe(true);
        expect(memoryA).not.toBe(memoryB);
        expect((await fs.stat(memoryA)).isDirectory()).toBe(true);
        expect((await fs.stat(memoryB)).isDirectory()).toBe(true);
    });

    for (const harness of ['codex', 'codex-desktop']) {
        test(`${harness}: an import lands in common seat memory before preparation, and leaves it owner-only`, async () => {
            const
                agent    = makeAgent(harness),
                home     = path.join(root, 'home'),
                source   = path.join(home, '.codex', 'memories'),
                memories = path.join(instanceRoot, agent.id, 'memory');

            await fs.mkdir(source, {recursive: true});
            await fs.writeFile(path.join(source, 'MEMORY.md'), 'codex index');

            expect(await importSeatMemory({agent: {...agent, memoryImport: source}, instanceRoot: path.resolve(instanceRoot), homeDir: home}))
                .toEqual({state: 'copied', source, destination: memories, files: 1});

            await prepareManagedAgentWorkspace(options(agent));

            expect(await read(path.join(memories, 'MEMORY.md'))).toBe('codex index');
            expect((await fs.stat(memories)).mode & 0o777).toBe(0o700);
        });
    }

    for (const harness of ['codex', 'codex-desktop']) {
        test(`${harness}: remote trust re-entry preserves native settings inside Fleet comments`, async () => {
            const opts = options(makeAgent(harness));
            opts.mcpTarget = tenantTarget();

            const first      = await prepareManagedAgentWorkspace(opts);
            const home       = harness === 'codex' ? first.instanceHome : path.join(first.instanceHome, 'codex-home');
            const homePath   = path.join(home, 'config.toml');
            const authPath   = path.join(home, 'auth.json');
            const nativeHome = (await read(homePath)).replace(
                '# Fleet-managed remote MCP project trust begin\n',
                '# Fleet-managed remote MCP project trust begin\n' +
                'notify = ["/fixture/native-notify", "turn-ended"]\n' +
                'model = "resident-model"\nmodel_reasoning_effort = "ultra"\n\n'
            );
            const authentication = '{"fixture": "resident login stays untouched"}\n';

            await fs.writeFile(homePath, nativeHome);
            await fs.writeFile(authPath, authentication);
            const second = await prepareManagedAgentWorkspace(opts);

            expect(second.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
            expect(await read(homePath)).toBe(nativeHome);
            expect(await read(authPath)).toBe(authentication);

            const equivalent = nativeHome.replace('trust_level = "trusted"', "trust_level = 'trusted' # native spelling");
            await fs.writeFile(homePath, equivalent);
            await prepareManagedAgentWorkspace(opts);
            expect(await read(homePath)).toBe(equivalent);

            opts.agent     = makeAgent(harness, {mcpServers: {'memory-core': false, 'knowledge-base': false}});
            opts.mcpTarget = null;
            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
            expect(await read(homePath)).toBe(equivalent);
            expect(await read(authPath)).toBe(authentication);
        });
    }

    for (const harness of ['codex', 'codex-desktop']) {
        test(`${harness}: a home config a declaration cannot be written into is refused as it stands, and Start says why`, async () => {
            const opts = options(makeAgent(harness));
            opts.mcpTarget = tenantTarget();

            const
                first    = await prepareManagedAgentWorkspace(opts),
                homePath = path.join(harness === 'codex' ? first.instanceHome : path.join(first.instanceHome, 'codex-home'), 'config.toml'),
                tabled   = (await read(homePath)).replace('mcp_oauth_credentials_store = "file"\n', 'mcp_oauth_credentials_store = "file"\nmodel.provider = "x"\n');

            await fs.writeFile(homePath, tabled);
            opts.agent = {...opts.agent, model: 'gpt-6-astra'};

            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
                code    : 'FLEET_WORKSPACE_DIVERGENT',
                artifact: {path: homePath, ownedKeys: 'model,model_reasoning_effort'}
            });
            expect(await read(homePath), 'nothing written').toBe(tabled);
        });

        test(`${harness}: a declared model and effort replace the app's own pick at Start, and a withdrawal leaves the file`, async () => {
            const opts = options(makeAgent(harness));
            opts.mcpTarget = tenantTarget();

            const
                first    = await prepareManagedAgentWorkspace(opts),
                homePath = path.join(harness === 'codex' ? first.instanceHome : path.join(first.instanceHome, 'codex-home'), 'config.toml'),
                picked   = (await read(homePath)).replace(
                    '# Fleet-managed remote MCP project trust begin\n',
                    '# Fleet-managed remote MCP project trust begin\nmodel = "app-pick"\nmodel_reasoning_effort = "medium"\n\n'
                );

            await fs.writeFile(homePath, picked);
            opts.agent = {...opts.agent, model: 'gpt-6-astra', reasoningEffort: 'ultra'};

            const declared = await prepareManagedAgentWorkspace(opts), written = await read(homePath);

            expect(written, 'the two lines change in place; every other line stays')
                .toBe(picked.replace('model = "app-pick"', 'model = "gpt-6-astra"').replace('model_reasoning_effort = "medium"', 'model_reasoning_effort = "ultra"'));
            expect(declared.artifacts.find(item => item.path === homePath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
            expect((await prepareManagedAgentWorkspace(opts)).artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH), 'the next Start finds it converged')
                .toBe(true);

            opts.agent = {...opts.agent, model: null, reasoningEffort: null};
            await prepareManagedAgentWorkspace(opts);
            expect(await read(homePath), 'Fleet cannot tell its own write from the app\'s pick, so it leaves both').toBe(written);
        });
    }


    for (const harness of ['codex', 'codex-desktop']) {
        test(`${harness}: canonical trust migrates an exact lexical block once and preserves resident settings`, async () => {
            const opts            = await symlinkedCodexOptions(harness),
                  first           = await prepareManagedAgentWorkspace(opts),
                  home            = harness === 'codex' ? first.instanceHome : path.join(first.instanceHome, 'codex-home'),
                  homePath        = path.join(home, 'config.toml'),
                  realPath        = await fs.realpath(opts.targetRepoRoot),
                  canonicalHeader = `[projects.${JSON.stringify(realPath)}]`,
                  lexicalHeader   = `[projects.${JSON.stringify(opts.targetRepoRoot)}]`,
                  initial         = await read(homePath),
                  resident        = 'model = "resident-model"\n' + initial,
                  legacy          = resident.replace(canonicalHeader, lexicalHeader),
                  authPath        = path.join(home, 'auth.json'),
                  auth            = '{"fixture":"preserve resident login"}\n';

            expect(initial).toContain(canonicalHeader);
            expect(initial).not.toContain(lexicalHeader);
            expect(realPath).not.toBe(opts.targetRepoRoot);
            await fs.writeFile(homePath, legacy);
            await fs.writeFile(authPath, auth);

            const migrated = await prepareManagedAgentWorkspace(opts);

            expect(migrated.artifacts.find(item => item.path === homePath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
            expect(await read(homePath)).toBe(resident);
            expect(await read(authPath)).toBe(auth);
            expect((await prepareManagedAgentWorkspace(opts)).artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
            expect(await read(homePath)).toBe(resident);
        });
    }

    for (const variant of ['untrusted', 'unexpected', 'mixed-legacy']) {
        test(`canonical trust refuses ${variant} without overwriting a legacy home`, async () => {
            const opts            = await symlinkedCodexOptions(),
                  first           = await prepareManagedAgentWorkspace(opts),
                  homePath        = path.join(first.instanceHome, 'config.toml'),
                  realPath        = await fs.realpath(opts.targetRepoRoot),
                  canonicalHeader = `[projects.${JSON.stringify(realPath)}]`,
                  lexicalHeader   = `[projects.${JSON.stringify(opts.targetRepoRoot)}]`;

            let source = (await read(homePath)).replace(canonicalHeader, lexicalHeader);
            if (variant === 'mixed-legacy') {
                source = source.replace(lexicalHeader, 'model = "resident-model"\n' + lexicalHeader)
            } else {
                source += `\n${canonicalHeader}\ntrust_level = "${variant}"\n`
            }
            await fs.writeFile(homePath, source);

            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
                code    : 'FLEET_WORKSPACE_DIVERGENT',
                artifact: {ownedKeys: 'projects.<managed-repo>.trust_level'}
            });
            expect(await read(homePath)).toBe(source);
        });
    }

    test('canonical trust preserves a resident grant instead of duplicating its table during migration', async () => {
        const opts            = await symlinkedCodexOptions(),
              first           = await prepareManagedAgentWorkspace(opts),
              homePath        = path.join(first.instanceHome, 'config.toml'),
              realPath        = await fs.realpath(opts.targetRepoRoot),
              canonicalHeader = `[projects.${JSON.stringify(realPath)}]`,
              lexicalHeader   = `[projects.${JSON.stringify(opts.targetRepoRoot)}]`,
              initial         = await read(homePath),
              source          = initial.replace(canonicalHeader, lexicalHeader) + `\n${canonicalHeader}\ntrust_level = "trusted"\n`,
              oldBlock        = [
                  '# Fleet-managed remote MCP project trust begin',
                  lexicalHeader,
                  'trust_level = "trusted"',
                  '# Fleet-managed remote MCP project trust end'
              ].join('\n'),
              expected = source.replace(oldBlock, '');

        await fs.writeFile(homePath, source);
        await prepareManagedAgentWorkspace(opts);
        expect(await read(homePath)).toBe(expected);
        await prepareManagedAgentWorkspace(opts);
        expect(await read(homePath)).toBe(expected);
        opts.agent     = makeAgent('codex', {mcpServers: {'memory-core': false, 'knowledge-base': false}});
        opts.mcpTarget = null;
        await prepareManagedAgentWorkspace(opts);
        expect(await read(homePath)).toBe(expected);
    });

    for (const [name, mutate] of [
        ['missing target trust', source => source.replace('trust_level = "trusted"', '# removed by resident')],
        ['wrong target', source => source.replace('[projects.', '[other_projects.')],
        ['invalid TOML', source => 'resident_secret = "unterminated\n' + source],
        ['missing end marker', source => source.replace('# Fleet-managed remote MCP project trust end', '')],
        ['orphan end marker', source => source.replace('# Fleet-managed remote MCP project trust begin', '')],
        ['duplicate end marker', source => source + '\n# Fleet-managed remote MCP project trust end\n']
    ]) {
        test(`remote trust re-entry refuses ${name} without exposing or overwriting content`, async () => {
            const opts = options(makeAgent('codex-desktop'));
            opts.mcpTarget = tenantTarget();
            const first    = await prepareManagedAgentWorkspace(opts);
            const homePath = path.join(first.instanceHome, 'codex-home', 'config.toml');
            const invalid  = mutate(await read(homePath));
            await fs.writeFile(homePath, invalid);

            let error;
            try {
                await prepareManagedAgentWorkspace(opts);
            } catch (caught) {
                error = caught;
            }
            expect(error).toBeInstanceOf(ManagedWorkspacePreparationError);
            expect(error.code).toBe('FLEET_WORKSPACE_DIVERGENT');
            expect(error.artifact.ownedKeys).toBe(name === 'invalid TOML' ? 'Codex context policy' : 'projects.<managed-repo>.trust_level');
            expect(JSON.stringify(error)).not.toContain('resident_secret');
            expect(error.message).not.toContain('resident_secret');
            expect(await read(homePath)).toBe(invalid);
        });
    }

    test('a remote Codex home refuses a managed-project trust downgrade instead of silently ignoring its generated MCP config', async () => {
        const opts = options(makeAgent('codex'));

        opts.mcpTarget = tenantTarget();

        const
            first      = await prepareManagedAgentWorkspace(opts),
            homePath   = path.join(first.instanceHome, 'config.toml'),
            downgraded = (await read(homePath)).replace('trust_level = "trusted"', 'trust_level = "untrusted"');

        await fs.writeFile(homePath, downgraded, 'utf8');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {
                path     : homePath,
                ownedKeys: 'projects.<managed-repo>.trust_level'
            }
        });
        expect(await read(homePath)).toBe(downgraded);
    });

    test('Codex Desktop: template-free runtime keeps auth/memory policy inside the nested codex-home', async () => {
        const
            opts     = options(makeAgent('codex-desktop')),
            result   = await prepareManagedAgentWorkspace(opts),
            authHome = path.join(result.instanceHome, 'codex-home');

        expect(await read(path.join(authHome, 'config.toml'))).toContain('features');
        expect((await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'))).match(/^\[mcp_servers\./gm)).toHaveLength(5);
        expect((await fs.stat(path.join(authHome, 'memories'))).isDirectory()).toBe(true);
        await expect(fs.stat(path.join(result.instanceHome, 'config.toml'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('a switch the Codex app writes into the seat\'s home survives the next Start untouched', async () => {
        const
            opts        = options(makeAgent('codex-desktop')),
            result      = await prepareManagedAgentWorkspace(opts),
            homePath    = path.join(result.instanceHome, 'codex-home', 'config.toml'),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            project     = await read(projectPath),
            // What the app's switch writes (`config/value/write`, user layer): Neural Link off.
            switched    = await read(homePath) + '\n[mcp_servers."neo-mjs-neural-link"]\nenabled = false\n';

        await fs.writeFile(homePath, switched);

        const again = await prepareManagedAgentWorkspace(opts);

        expect(await read(homePath)).toBe(switched);
        expect(await read(projectPath)).toBe(project);
        expect(again.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
    });

    test('a cockpit change of the MCP matrix lands at the next Start instead of reading as divergence', async () => {
        const
            opts        = options(makeAgent('codex')),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            switches    = async () => (await read(projectPath)).match(/^\[mcp_servers\."[^"]+"\]$|^enabled = false$/gm).join(' ');

        await prepareManagedAgentWorkspace(opts);

        opts.agent = makeAgent('codex', {mcpServers: {'github-workflow': false}});
        const off = await prepareManagedAgentWorkspace(opts);

        expect(off.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(await switches()).toMatch(/github-workflow"\] enabled = false/);
        expect(await switches()).toMatch(/gitlab-workflow"\] enabled = false/);

        opts.agent = makeAgent('codex');
        await prepareManagedAgentWorkspace(opts);

        expect(await switches()).not.toMatch(/github-workflow"\] enabled = false/);
    });

    test('a seat an earlier Fleet rendered with project `enabled` lines migrates in one Start, its receipt included', async () => {
        const
            opts        = {...options(makeAgent('codex-desktop')), mcpTarget: tenantTarget()},
            first       = await prepareManagedAgentWorkspace(opts),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            homePath    = path.join(first.instanceHome, 'codex-home', 'config.toml'),
            receiptPath = path.join(first.instanceHome, '.neo-fleet-mcp-transport.json'),
            tableBody   = (source, name) => {
                const lines = source.split('\n'), start = lines.indexOf(`[mcp_servers."${name}"]`);
                let   end   = start + 1;

                while (end < lines.length && !lines[end].startsWith('[')) end++;

                return lines.slice(start, end).join('\n').trim()
            },
            // The receipt contract: sha256 over the canonical JSON of the Memory Core and Knowledge Base tables.
            transportHash = source => crypto.createHash('sha256').update(JSON.stringify({
                'neo-mjs-knowledge-base': tableBody(source, 'neo-mjs-knowledge-base'),
                'neo-mjs-memory-core'   : tableBody(source, 'neo-mjs-memory-core')
            })).digest('hex');

        expect(JSON.parse(await read(receiptPath)).projectionSha256, 'the hash helper reproduces the receipt')
            .toBe(transportHash(await read(projectPath)));

        // The previous rendering: the old header, and `enabled = true` closing every switched-on table.
        let   table    = null;
        const previous = (await read(projectPath)).split('\n').map(line => {
            const header = line.match(/^\[mcp_servers\."(neo-mjs-[^"]+)"\]$/);

            table = header ? header[1] : line.startsWith('[') ? null : table;

            return table && table !== 'neo-mjs-gitlab-workflow' && line === 'tool_timeout_sec = 120' ? `${line}\nenabled = true` : line
        }).join('\n').replace(
            /^# Fleet-managed Neo MCP tables: .*$/m,
            '# Fleet-managed Neo MCP tables: executable paths come from the installed canonical checkout; cwd/project paths stay bound to this prepared resident checkout; enabled values are the current Brain projection.'
        );

        await fs.writeFile(projectPath, previous);
        await fs.writeFile(receiptPath, JSON.stringify({version: 1, adapter: 'codex-desktop', artifact: 'config.toml', projectionSha256: transportHash(previous)}));

        const home = await read(homePath);

        // The same Start also moves the tenant, so the receipt has to authenticate the converged tables.
        opts.mcpTarget = tenantTarget('https://tenant-b.example.com/agentos');
        await prepareManagedAgentWorkspace(opts);

        const project = await read(projectPath);

        expect(project.match(/^enabled\s*=.*$/gm)).toEqual(['enabled = false']);
        expect(project).toContain('`enabled = false` marks a server the Fleet switches off');
        expect(project).toContain('https://tenant-b.example.com/agentos/mc/mcp');
        expect(await read(homePath), 'the Fleet never writes a switch into the home').toBe(home);
        expect(JSON.parse(await read(receiptPath)).projectionSha256).toBe(transportHash(project));
    });

    test('the installed Codex parser reads each server\'s state from the seat\'s home', async () => {
        test.skip(!process.env.NEO_TEST_CODEX_BIN, 'Requires an installed Codex CLI.');

        const
            opts     = await symlinkedCodexOptions('codex-desktop'),
            result   = await prepareManagedAgentWorkspace(opts),
            home     = path.join(result.instanceHome, 'codex-home'),
            homePath = path.join(home, 'config.toml'),
            states   = () => {
                const listed = spawnSync(process.env.NEO_TEST_CODEX_BIN, ['mcp', 'list', '--json'], {
                    cwd     : opts.targetRepoRoot,
                    env     : {PATH: process.env.PATH, CODEX_HOME: home},
                    encoding: 'utf8',
                    timeout : 10000
                });

                expect(listed.status, listed.stderr).toBe(0);
                return Object.fromEntries(JSON.parse(listed.stdout).map(row => [row.name, row.enabled]))
            };

        expect(states()).toMatchObject({'neo-mjs-neural-link': true, 'neo-mjs-github-workflow': false});

        // The app's switch turns Neural Link off in the home; the cockpit turns GitHub on.
        await fs.writeFile(homePath, await read(homePath) + '\n[mcp_servers."neo-mjs-neural-link"]\nenabled = false\n');
        opts.agent = makeAgent('codex-desktop', {mcpServers: {'github-workflow': true}});
        await prepareManagedAgentWorkspace(opts);

        expect(states()).toMatchObject({'neo-mjs-neural-link': false, 'neo-mjs-github-workflow': true});
    });

    test('a symlinked resident-home segment fails before hydration or artifact writes', async () => {
        const
            opts        = options(makeAgent('codex')),
            foreignHome = path.join(root, 'foreign-resident-home'),
            agentRoot   = path.join(instanceRoot, 'agent-a');

        opts.deriveInstanceHome = () => path.join(agentRoot, 'codex');
        await fs.mkdir(foreignHome, {recursive: true});
        await fs.mkdir(instanceRoot, {recursive: true});
        await fs.symlink(foreignHome, agentRoot, 'dir');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: agentRoot, reason: 'symlinked resident-owned path segment'}
        });
        expect(hydrationCalls).toHaveLength(0);
    });

    test('a symlinked instance root fails before hydration or artifact writes', async () => {
        const
            opts        = options(makeAgent('codex')),
            foreignRoot = path.join(root, 'foreign-instance-root');

        await fs.mkdir(foreignRoot, {recursive: true});
        await fs.symlink(foreignRoot, instanceRoot, 'dir');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: instanceRoot, reason: 'trusted root is not a real directory'}
        });
        expect(hydrationCalls).toHaveLength(0);
    });

    test('resident node_modules stays outside the owned artifact set', async () => {
        const
            opts        = options(makeAgent('codex')),
            foreignDeps = path.join(root, 'foreign-resident', 'node_modules');

        await fs.mkdir(foreignDeps, {recursive: true});
        await fs.mkdir(opts.targetRepoRoot, {recursive: true});
        await fs.symlink(foreignDeps, path.join(opts.targetRepoRoot, 'node_modules'), 'dir');

        const result = await prepareManagedAgentWorkspace(opts);

        expect(result.artifacts.every(item => item.ownedKeys !== 'dependency-root')).toBe(true);
        expect(path.resolve(path.dirname(path.join(opts.targetRepoRoot, 'node_modules')), await fs.readlink(path.join(opts.targetRepoRoot, 'node_modules'))))
            .toBe(foreignDeps);
    });

    test('raw launch overrides and missing executables fail before a launchable config exists', async () => {
        const raw = options(makeAgent('codex'));
        raw.agent.metadata = {launch: {command: '/custom'}};

        await expect(prepareManagedAgentWorkspace(raw)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });
        expect(hydrationCalls).toHaveLength(0);

        const missingNode = options(makeAgent('codex'), 'missing-node');
        missingNode.nodePath = path.join(root, 'absent-node');
        await expect(prepareManagedAgentWorkspace(missingNode)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });
        await expect(fs.stat(path.join(missingNode.targetRepoRoot, '.codex', 'config.toml'))).rejects.toMatchObject({code: 'ENOENT'});

        const missingEntrypoint = options(makeAgent('codex'), 'missing-entrypoint');
        await fs.rm(path.join(agentosRuntimeRoot, MCP_ENTRYPOINTS[2]));
        await expect(prepareManagedAgentWorkspace(missingEntrypoint)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });
        await expect(fs.stat(path.join(missingEntrypoint.targetRepoRoot, '.codex', 'config.toml'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('swapping AgentOS runtime and target roots fails at the AgentOS executable guard', async () => {
        const opts = options(makeAgent('codex'), 'swapped-roots');

        [opts.agentosRuntimeRoot, opts.targetRepoRoot] = [opts.targetRepoRoot, opts.agentosRuntimeRoot];

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code   : 'FLEET_WORKSPACE_UNSUPPORTED',
            message: expect.stringMatching(/installed file entrypoint/)
        })
    });

    test('directory-valued Node and MCP entrypoint paths fail executable preflight', async () => {
        const directoryNode = options(makeAgent('codex'), 'directory-node');
        directoryNode.nodePath = root;

        await expect(prepareManagedAgentWorkspace(directoryNode)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });

        const directoryEntrypoint = options(makeAgent('codex'), 'directory-entrypoint');
        const directoryPath       = path.join(agentosRuntimeRoot, MCP_ENTRYPOINTS[2]);
        await fs.rm(directoryPath);
        await fs.mkdir(directoryPath);

        await expect(prepareManagedAgentWorkspace(directoryEntrypoint)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });
    });

    test('Claude Code: strict home JSON stores env references, never dynamic secret values', async () => {
        const originalBridgeToken = process.env.NEO_FLEET_BRIDGE_TOKEN;
        process.env.NEO_FLEET_BRIDGE_TOKEN = 'secret-token-value';

        const opts = options(makeAgent('claude-code'));
        let result;
        try {
            result = await prepareManagedAgentWorkspace(opts);
        } finally {
            if (originalBridgeToken === undefined) delete process.env.NEO_FLEET_BRIDGE_TOKEN;
            else process.env.NEO_FLEET_BRIDGE_TOKEN = originalBridgeToken;
        }

        const
            configPath = path.join(result.instanceHome, 'mcp-config.json'),
            raw        = await read(configPath),
            config     = JSON.parse(raw),
            nl         = config.mcpServers['neo-mjs-neural-link'];

        expect(Object.keys(config.mcpServers).sort()).toEqual([
            'neo-mjs-github-workflow',
            'neo-mjs-knowledge-base',
            'neo-mjs-memory-core',
            'neo-mjs-neural-link'
        ]);
        expect(nl.command).toBe(NODE_PATH);
        expect(nl.args).toEqual([
            path.join(agentosRuntimeRoot, 'ai/mcp/server/neural-link/mcp-server.mjs'),
            '--cwd',
            agentosRuntimeRoot
        ]);
        expect(nl.env).toMatchObject({
            NEO_AGENT_IDENTITY    : '${NEO_AGENT_IDENTITY}',
            NEO_FLEET_BRIDGE_TOKEN: '${NEO_FLEET_BRIDGE_TOKEN}'
        });
        expect(config.mcpServers['neo-mjs-github-workflow'].env.GH_TOKEN).toBe('${GH_TOKEN}');
        expect(raw).not.toContain('secret-token-value');
        await expect(fs.stat(path.join(opts.targetRepoRoot, '.mcp.json'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('Claude Code recognizes independent prior GitHub and Neural Link vocabularies without accepting operator edits', async () => {
        const planeNames = ['NEO_MCP_REMOTE_TOKEN', 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET'];
        let   sequence   = 0;
        for (const prior of [['github-workflow'], ['neural-link'], ['github-workflow', 'neural-link']]) {
            for (const missingReceipt of [false, true]) {
                const opts        = options(makeAgent('claude-code', {id: `prior-${++sequence}`})),
                      first       = await prepareManagedAgentWorkspace(opts),
                      configPath  = path.join(first.instanceHome, 'mcp-config.json'),
                      receiptPath = path.join(first.instanceHome, '.neo-fleet-mcp-project.json'),
                      previous    = JSON.parse(await read(configPath));
                for (const name of planeNames) expect(previous.mcpServers['neo-mjs-github-workflow'].env[name]).toBe(`\${${name}:-}`);
                if (prior.includes('github-workflow')) for (const name of planeNames) delete previous.mcpServers['neo-mjs-github-workflow'].env[name];
                if (prior.includes('neural-link')) delete previous.mcpServers['neo-mjs-neural-link'].env.NEO_NL_PORT;
                previous.residentSetting = 'keep';
                previous.mcpServers.foreign = {command: '/resident/keep'};
                await fs.writeFile(configPath, JSON.stringify(previous));
                if (missingReceipt) await fs.unlink(receiptPath);

                const upgraded = await prepareManagedAgentWorkspace(opts), restored = JSON.parse(await read(configPath));
                expect(upgraded.artifacts.find(item => item.path === configPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
                for (const name of planeNames) expect(restored.mcpServers['neo-mjs-github-workflow'].env[name]).toBe(`\${${name}:-}`);
                expect(restored.mcpServers['neo-mjs-neural-link'].env.NEO_NL_PORT).toBe('${NEO_NL_PORT:-}');
                expect(restored).toMatchObject({residentSetting: 'keep', mcpServers: {foreign: {command: '/resident/keep'}}});
                expect(JSON.parse(await read(receiptPath)).sha256).toMatch(/^[a-f0-9]{64}$/);

                restored.mcpServers['neo-mjs-github-workflow'].command = '/operator-edited';
                const edited = JSON.stringify(restored);
                await fs.writeFile(configPath, edited);
                await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
                expect(await read(configPath)).toBe(edited)
            }
        }
    });

    test('Claude Desktop: default profile includes Neural Link without persisting its optional Bridge token', async () => {
        const originalBridgeToken = process.env.NEO_FLEET_BRIDGE_TOKEN;
        process.env.NEO_FLEET_BRIDGE_TOKEN = 'secret-token-value';

        const opts = options(makeAgent('claude-desktop'));
        let result;
        try {
            result = await prepareManagedAgentWorkspace(opts);
        } finally {
            if (originalBridgeToken === undefined) delete process.env.NEO_FLEET_BRIDGE_TOKEN;
            else process.env.NEO_FLEET_BRIDGE_TOKEN = originalBridgeToken;
        }

        const
            raw = await read(path.join(result.instanceHome, 'claude_desktop_config.json')),
            nl  = JSON.parse(raw).mcpServers['neo-mjs-neural-link'];

        expect(nl.args.slice(1)).toEqual(['--server', 'neural-link']);
        expect(result.launchAdmissionBinding).toMatchObject({version: 1, identity: opts.launchAdmission.identity, issuer: opts.launchAdmission.issuer});
        expect(JSON.stringify(result.launchAdmissionBinding)).not.toContain(nl.env.NEO_FLEET_LAUNCH_GRANT);
        expect(Object.keys(nl.env).sort()).toEqual(['NEO_AGENT_IDENTITY', 'NEO_FLEET_LAUNCH_GRANT', 'NEO_FLEET_LAUNCH_ISSUER', 'NEO_PLANE_DATA_ROOT']);
        expect(raw).not.toContain('secret-token-value');
        expect(raw).not.toContain('NEO_FLEET_BRIDGE_TOKEN');
    });

    test('Claude Desktop: an operator edit to an owned profile row refuses as a divergence, byte for byte', async () => {
        const opts       = options(makeAgent('claude-desktop')),
              result     = await prepareManagedAgentWorkspace(opts),
              configPath = path.join(result.instanceHome, 'claude_desktop_config.json'),
              config     = JSON.parse(await read(configPath));

        config.mcpServers['neo-mjs-neural-link'].env.NEO_NL_TOOL_PROJECTION_MODE = 'harness-embedded';
        const existing = JSON.stringify(config, null, 2) + '\n';
        await fs.writeFile(configPath, existing);

        await expect(prepareManagedAgentWorkspace({...opts, launchAdmission: desktopAdmission()})).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await read(configPath)).toBe(existing);
    });

    test('Claude Desktop: a matrix without GitHub or Neural Link writes exactly the Memory Core and Knowledge Base rows', async () => {
        const
            opts       = options(makeAgent('claude-desktop', {mcpServers: {'neural-link': false, 'github-workflow': false}})),
            result     = await prepareManagedAgentWorkspace(opts),
            configPath = path.join(result.instanceHome, 'claude_desktop_config.json'),
            config     = JSON.parse(await read(configPath));

        expect(result.artifacts).toEqual(expect.arrayContaining([
            {
                path     : path.join(instanceRoot, 'agent-a', 'memory'),
                status   : WORKSPACE_ARTIFACT_STATES.CREATED,
                ownedKeys: 'directory'
            },
            {
                path     : path.join(opts.targetRepoRoot, '.claude', 'settings.local.json'),
                status   : WORKSPACE_ARTIFACT_STATES.CREATED,
                ownedKeys: 'autoMemoryDirectory'
            },
            {
                path     : configPath,
                status   : WORKSPACE_ARTIFACT_STATES.CREATED,
                ownedKeys: 'mcpServers.neo-mjs-*'
            }
        ]));
        expect(Object.keys(config.mcpServers).sort()).toEqual(['neo-mjs-knowledge-base', 'neo-mjs-memory-core']);
        expect(config.mcpServers['neo-mjs-memory-core'].env.NEO_AGENT_IDENTITY).toBe('shared-login');
    });

    test('Claude Desktop represents an enabled GitHub server without writing the credential', async () => {
        const opts   = options(makeAgent('claude-desktop', {mcpServers: {'github-workflow': true}}));
        const result = await prepareManagedAgentWorkspace(opts);
        const raw    = await read(path.join(result.instanceHome, 'claude_desktop_config.json'));

        expect(JSON.parse(raw).mcpServers['neo-mjs-github-workflow'].args.slice(1)).toEqual(['--server', 'github-workflow']);
        expect(raw).not.toContain('GH_TOKEN');
    });

    for (const harnessType of ['claude-code', 'claude-desktop']) {
        test(`${harnessType}: the seat's auto memory is pinned to its seat folder, owner-only`, async () => {
            const
                opts         = options(makeAgent(harnessType)),
                memoryDir    = path.join(instanceRoot, 'agent-a', 'memory'),
                settingsPath = path.join(opts.targetRepoRoot, '.claude', 'settings.local.json'),
                pinStates    = result => result.artifacts.filter(item => [memoryDir, settingsPath].includes(item.path)).map(item => item.status);

            expect(pinStates(await prepareManagedAgentWorkspace(opts))).toEqual([WORKSPACE_ARTIFACT_STATES.CREATED, WORKSPACE_ARTIFACT_STATES.CREATED]);
            expect(await read(settingsPath)).toBe(`{\n    "autoMemoryDirectory": ${JSON.stringify(memoryDir)}\n}\n`);
            expect((await fs.stat(memoryDir)).mode & 0o777).toBe(0o700);
            expect(pinStates(await prepareManagedAgentWorkspace(opts))).toEqual([WORKSPACE_ARTIFACT_STATES.MATCH, WORKSPACE_ARTIFACT_STATES.MATCH]);
        });
    }

    test('the memory pin goes into an existing local settings file, every other byte kept', async () => {
        const
            opts         = options(makeAgent('claude-desktop')),
            memoryDir    = path.join(instanceRoot, 'agent-a', 'memory'),
            settingsPath = path.join(opts.targetRepoRoot, '.claude', 'settings.local.json'),
            original     = '{\n  "permissions": {\n    "allow": ["Bash(npm test:*)"]\n  }\n}\n';

        await fs.mkdir(path.dirname(settingsPath), {recursive: true});
        await fs.writeFile(settingsPath, original);

        const result = await prepareManagedAgentWorkspace(opts);

        expect(await read(settingsPath)).toBe(original.replace('{\n', `{\n  "autoMemoryDirectory": ${JSON.stringify(memoryDir)},\n`));
        expect(result.artifacts.find(item => item.path === settingsPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect((await prepareManagedAgentWorkspace(opts)).artifacts.find(item => item.path === settingsPath).status)
            .toBe(WORKSPACE_ARTIFACT_STATES.MATCH);
    });

    test('an empty or one-line local settings object takes the pin as valid JSON', async () => {
        for (const [id, original, expected] of [
            ['empty',    '{}\n',      dir => `{\n    "autoMemoryDirectory": ${JSON.stringify(dir)}\n}\n`],
            ['one-line', '{"a":1}\n', dir => `{"autoMemoryDirectory": ${JSON.stringify(dir)},"a":1}\n`]
        ]) {
            const
                opts         = options(makeAgent('claude-code', {id})),
                settingsPath = path.join(opts.targetRepoRoot, '.claude', 'settings.local.json');

            await fs.mkdir(path.dirname(settingsPath), {recursive: true});
            await fs.writeFile(settingsPath, original);
            await prepareManagedAgentWorkspace(opts);

            expect(await read(settingsPath)).toBe(expected(path.join(instanceRoot, id, 'memory')));
        }
    });

    test('a local settings file naming another memory directory, or holding no JSON object, refuses untouched', async () => {
        for (const [id, original] of [
            ['elsewhere', '{"autoMemoryDirectory": "/elsewhere"}\n'],
            ['broken',    '{ "permissions": \n'],
            ['array',     '[]\n']
        ]) {
            const
                opts         = options(makeAgent('claude-desktop', {id})),
                settingsPath = path.join(opts.targetRepoRoot, '.claude', 'settings.local.json');

            await fs.mkdir(path.dirname(settingsPath), {recursive: true});
            await fs.writeFile(settingsPath, original);

            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
                code    : 'FLEET_WORKSPACE_DIVERGENT',
                artifact: {path: settingsPath, ownedKeys: 'autoMemoryDirectory'}
            });
            expect(await read(settingsPath)).toBe(original);
        }
    });

    test('a symlinked .claude directory refuses the pin before anything is written through it', async () => {
        const
            opts    = options(makeAgent('claude-code')),
            outside = path.join(root, 'outside');

        await fs.mkdir(outside, {recursive: true});
        await fs.mkdir(opts.targetRepoRoot, {recursive: true});
        await fs.symlink(outside, path.join(opts.targetRepoRoot, '.claude'));

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await fs.readdir(outside)).toEqual([]);
    });

    test("a GitLab seat's GitLab workflow server reaches every descriptor-rendered harness with its three slots", async () => {
        const cases = [{
            harnessType: 'codex',
            inspect    : async opts => {
                const table = (await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml')))
                    .match(/\[mcp_servers\."neo-mjs-gitlab-workflow"\][\s\S]*?(?=\n\[mcp_servers\."neo-mjs-(?!gitlab-workflow)|$)/)[0];

                // an enabled row leaves the switch to the seat; only a disabled row writes `enabled = false`
                expect(table).not.toContain('enabled = false');
                for (const name of ['NEO_GITLAB_HOST', 'NEO_GITLAB_PAT', 'NEO_GITLAB_PROJECT']) expect(table).toContain(`"${name}"`)
            }
        }, {
            harnessType: 'claude-code',
            inspect    : async (opts, result) => {
                const env = JSON.parse(await read(path.join(result.instanceHome, 'mcp-config.json'))).mcpServers['neo-mjs-gitlab-workflow'].env;

                expect(env.NEO_GITLAB_PAT).toBe('${NEO_GITLAB_PAT}');
                expect(Object.keys(env)).toEqual(expect.arrayContaining(['NEO_GITLAB_HOST', 'NEO_GITLAB_PROJECT']))
            }
        }, {
            // the profile row names the server and its grant; its three slots are redeemed at launch
            harnessType: 'claude-desktop',
            inspect    : async (opts, result) => {
                const row = JSON.parse(await read(path.join(result.instanceHome, 'claude_desktop_config.json'))).mcpServers['neo-mjs-gitlab-workflow'];

                expect(row.args.slice(1)).toEqual(['--server', 'gitlab-workflow']);
                expect(Object.keys(row.env).filter(name => name.startsWith('NEO_GITLAB_'))).toEqual([])
            }
        }];

        for (const {harnessType, inspect} of cases) {
            const
                agent  = {
                    ...makeAgent(harnessType, {id: `gl-${harnessType}`, mcpServers: {'github-workflow': false, 'gitlab-workflow': true}}),
                    forge: 'gitlab', forgeHost: 'https://gitlab.example.com'
                },
                opts   = options(agent);

            // what resolveResidentMcpEnvironment hands the enabled server at Start
            opts.residentMcpEnv['gitlab-workflow'] = {NEO_PLANE_DATA_ROOT: path.join(root, 'placed-plane')};

            await inspect(opts, await prepareManagedAgentWorkspace(opts))
        }
    });

    test('every family keeps common seat memory; only Claude families get an auto-memory pin', async () => {
        for (const harnessType of ['claude-code', 'claude-desktop', 'codex', 'codex-desktop', 'kimi-code', 'opencode']) {
            const
                opts      = options(makeAgent(harnessType, {id: harnessType})),
                memoryDir = path.join(instanceRoot, harnessType, 'memory');

            await prepareManagedAgentWorkspace(opts);

            expect((await fs.stat(memoryDir)).isDirectory(), harnessType).toBe(true);
            if (harnessType.startsWith('claude-')) {
                expect(await read(path.join(opts.targetRepoRoot, '.claude', 'settings.local.json'))).toContain(JSON.stringify(memoryDir))
            } else {
                await expect(fs.stat(path.join(opts.targetRepoRoot, '.claude', 'settings.local.json'))).rejects.toMatchObject({code: 'ENOENT'})
            }
        }
    });

    test('Antigravity without native capability and unprovisioned GitLab authority fail before hydration', async () => {
        await expect(prepareManagedAgentWorkspace(options(makeAgent('antigravity')))).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_UNSUPPORTED'
        });
        await expect(prepareManagedAgentWorkspace(options(makeAgent('codex', {
            mcpServers: {'gitlab-workflow': true}
        }), 'gitlab-agent'))).rejects.toMatchObject({code: 'FLEET_WORKSPACE_UNSUPPORTED'});

        expect(hydrationCalls).toHaveLength(0);
        await expect(fs.stat(path.join(repoRoot, 'agent-a', '.gemini', 'settings.json'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('Antigravity profile invokers converge through receipts and refuse resident edits', async () => {
        const
            agent = makeAgent('antigravity'),
            plan  = MCP_SERVERS.map(({key}) => ({
                key,
                name              : `neo-mjs-${key}`,
                enabled           : key === 'memory-core' || key === 'knowledge-base',
                command           : NODE_PATH,
                sourceRoot        : agentosRuntimeRoot,
                environment       : {},
                runtimeEnv        : [],
                requiredRuntimeEnv: [],
                secretEnv         : []
            })),
            launchAdmission = {
                issuer  : 'http://127.0.0.1:12345',
                identity: 'shared-login',
                grants  : Object.fromEntries(['memory-core', 'knowledge-base'].map(key => [key, mintLaunchGrant().capability]))
            },
            options = {agent, instanceHome: path.join(instanceRoot, agent.id, 'harness', 'antigravity'), targetRepoRoot: path.join(root, 'native-checkout'), plan,
                residentMcpEnv: {}, launchAdmission, processEnvironment: {HOME: root, PATH: '/usr/bin:/bin'}, fileSystem: fs};

        await fs.mkdir(options.instanceHome, {recursive: true});
        const first = await prepareAntigravityArtifacts(options);
        expect(first.artifacts.map(({status}) => status)).toEqual([
            WORKSPACE_ARTIFACT_STATES.CREATED,
            WORKSPACE_ARTIFACT_STATES.CREATED,
            WORKSPACE_ARTIFACT_STATES.CREATED
        ]);
        expect(JSON.parse(await read(path.join(options.instanceHome, 'app_storage.json')))).toEqual({
            autoCheckForUpdates: 'false'
        });
        expect(Object.keys(first.mcpServers).sort()).toEqual(MCP_SERVERS.map(({key}) => `neo-mjs-${key}`).sort());
        expect(first.projectMcpAllowRules).toHaveLength(MCP_SERVERS.length);
        for (const artifact of first.artifacts) expect((await fs.stat(artifact.path)).mode & 0o777).toBe(0o600);

        const checkout = path.join(root, 'native-checkout'), registryDirectory = path.join(root, 'native-projects');
        await fs.mkdir(checkout);
        await fs.mkdir(registryDirectory);
        const gitEnv = {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
        expect(spawnSync('git', ['-c', 'init.templateDir=', 'init', '-q', checkout], {env: gitEnv}).status).toBe(0);
        const exclusion = excludeManagedWorkspaceFiles({targetRepoRoot: checkout});
        await convergeAntigravityWorkspaceMcp({targetRepoRoot: checkout, instanceHome: options.instanceHome,
            mcpServers: first.mcpServers, exclusion});
        const registration = {registryDirectory, profileDirectory: options.instanceHome, projectRoot: checkout,
            name: 'managed fixture', projectMcpAllowRules: first.projectMcpAllowRules};
        const project = await registerAntigravityProject(registration);
        expect((await registerAntigravityProject(registration)).projectId).toBe(project.projectId);
        expect(JSON.parse(await read(path.join(checkout, '.agents/mcp_config.json'))).mcpServers).toEqual(first.mcpServers);
        const status = spawnSync('git', ['-C', checkout, 'status', '--short', '--untracked-files=all'], {env: gitEnv, encoding: 'utf8'});
        expect(status.status).toBe(0);
        expect(status.stdout).toBe('');
        const projectText = await read(path.join(registryDirectory, `${project.projectId}.json`));
        for (const grant of Object.values(launchAdmission.grants)) expect(projectText).not.toContain(grant);
        expect(projectText).not.toContain(launchAdmission.identity);

        const second = await prepareAntigravityArtifacts(options);
        expect(second.artifacts.map(({status}) => status)).toEqual([
            WORKSPACE_ARTIFACT_STATES.MATCH,
            WORKSPACE_ARTIFACT_STATES.MATCH,
            WORKSPACE_ARTIFACT_STATES.MATCH
        ]);

        const appStoragePath = path.join(options.instanceHome, 'app_storage.json');
        await fs.writeFile(appStoragePath, JSON.stringify({
            hubSurfaceColor    : 'dark',
            autoCheckForUpdates: 'true'
        }, null, 2) + '\n');
        const suppressed = await prepareAntigravityArtifacts(options);
        expect(suppressed.artifacts.map(({status}) => status)).toEqual([
            WORKSPACE_ARTIFACT_STATES.MATCH,
            WORKSPACE_ARTIFACT_STATES.MATCH,
            WORKSPACE_ARTIFACT_STATES.UPDATED
        ]);
        expect(JSON.parse(await read(appStoragePath))).toEqual({
            hubSurfaceColor    : 'dark',
            autoCheckForUpdates: 'false'
        });

        const
            disabled = await prepareAntigravityArtifacts({...options, plan: plan.map(server => ({...server, enabled: false}))});
        expect(disabled.artifacts.map(({status}) => status)).toEqual([
            WORKSPACE_ARTIFACT_STATES.UPDATED,
            WORKSPACE_ARTIFACT_STATES.UPDATED,
            WORKSPACE_ARTIFACT_STATES.MATCH
        ]);
        for (const artifact of first.artifacts.filter(item => item.path.endsWith('.sh'))) {
            await expect(fs.stat(artifact.path)).rejects.toMatchObject({code: 'ENOENT'})
        }

        await prepareAntigravityArtifacts(options);

        await fs.writeFile(appStoragePath, '{malformed-json');
        await expect(prepareAntigravityArtifacts(options)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        await fs.writeFile(appStoragePath, JSON.stringify({autoCheckForUpdates: 'false'}, null, 2) + '\n');

        await fs.writeFile(first.artifacts[0].path, '# resident edit\n');
        await expect(prepareAntigravityArtifacts(options)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
    });

    test('Antigravity memory loader upgrades a Fleet rendering, even the first one, and leaves an edited file to convergence', async () => {
        const
            filePath    = path.join(root, 'GEMINI.md'),
            memoryDir   = path.join(root, 'memory'),
            desired     = renderAntigravityMemoryLoader({identity: 'neo-example-seat', memoryDir}),
            loader      = {filePath, desiredContent: desired, ownedLabel: 'Antigravity memory loader', trustedRoot: root, fileSystem: fs},
            firstLoader = '# Fleet seat memory\n\nOperational identity for this managed workspace: @neo-example-seat.\n' +
                'Use the current Fleet-issued identity and loaded seat memory when legacy global harness notes differ.\n\n' +
                `@[Seat memory](${memoryDir}/MEMORY.md)\n@[Bearer identity](${memoryDir}/identity.md)\n`;

        expect(await refreshAntigravityMemoryLoader(loader)).toBeNull();

        await fs.writeFile(filePath, firstLoader);
        expect(await refreshAntigravityMemoryLoader(loader)).toMatchObject({status: WORKSPACE_ARTIFACT_STATES.UPDATED});
        expect(await fs.readFile(filePath, 'utf8')).toBe(desired);
        expect(await refreshAntigravityMemoryLoader(loader)).toBeNull();

        await fs.writeFile(filePath, renderAntigravityMemoryLoader({identity: 'neo-renamed-seat', memoryDir}));
        expect(await refreshAntigravityMemoryLoader(loader)).toMatchObject({status: WORKSPACE_ARTIFACT_STATES.UPDATED});
        expect(await fs.readFile(filePath, 'utf8')).toBe(desired);

        const edited = `${desired}A resident's own rule.\n`;
        await fs.writeFile(filePath, edited);
        expect(await refreshAntigravityMemoryLoader(loader)).toBeNull();
        expect(await fs.readFile(filePath, 'utf8')).toBe(edited);
    });

    test('Antigravity workspace merge preserves resident entries and refuses unreceipted Neo divergence', () => {
        const
            desired  = Object.fromEntries(MCP_SERVERS.map(({key}) => [`neo-mjs-${key}`, {command: '/usr/bin/false', disabled: true}])),
            initial  = JSON.parse(mergeAntigravityWorkspaceMcpConfig(null, desired)),
            existing = {name: 'resident', mcpServers: {...initial.mcpServers, 'other-tool': {command: 'tool'},
                'neo-mjs-local-helper': {command: 'custom'}}};

        existing.mcpServers['neo-mjs-memory-core'] = {command: '/resident/override'};
        expect(() => mergeAntigravityWorkspaceMcpConfig(JSON.stringify(existing), desired)).toThrow(/divergent Neo rows/);

        const updated = JSON.parse(mergeAntigravityWorkspaceMcpConfig(
            JSON.stringify(existing), desired, {...initial.mcpServers, 'neo-mjs-memory-core': {command: '/resident/override'}}
        ));
        expect(updated.name).toBe('resident');
        expect(updated.mcpServers['other-tool']).toEqual({command: 'tool'});
        expect(updated.mcpServers['neo-mjs-local-helper']).toEqual({command: 'custom'});
        expect(Object.keys(updated.mcpServers).filter(name => name.startsWith('neo-mjs-')).sort())
            .toEqual([...Object.keys(desired), 'neo-mjs-local-helper'].sort());
    });

    test('Antigravity workspace publication requires exclusion before effects and preserves resident changes', async () => {
        const targetRepoRoot = path.join(root, 'antigravity-checkout'),
              instanceHome   = path.join(instanceRoot, 'antigravity-profile'),
              file           = path.join(targetRepoRoot, '.agents/mcp_config.json'),
              servers        = Object.fromEntries(MCP_SERVERS.map(({key}) => [`neo-mjs-${key}`, {command: '/usr/bin/false', disabled: true}])),
              opts           = {targetRepoRoot, instanceHome, mcpServers: servers};
        await expect(convergeAntigravityWorkspaceMcp(opts)).rejects.toThrow(/exclusion proof/);
        await expect(fs.stat(targetRepoRoot)).rejects.toMatchObject({code: 'ENOENT'});
        await fs.mkdir(targetRepoRoot);
        await fs.mkdir(instanceHome, {recursive: true});
        const exclusion = {repoRoot: targetRepoRoot, paths: ['.agents/mcp_config.json', 'GEMINI.md'], verified: true};
        await expect(convergeAntigravityWorkspaceMcp({...opts, exclusion: {...exclusion, repoRoot: root}}))
            .rejects.toThrow(/exclusion proof/);

        const created = await convergeAntigravityWorkspaceMcp({...opts, exclusion});
        expect(created[0].status).toBe(WORKSPACE_ARTIFACT_STATES.CREATED);
        const resident = {...JSON.parse(await read(file)), note: 'resident-owned'};
        resident.mcpServers['neo-mjs-custom'] = {command: 'custom'};
        const residentText = JSON.stringify(resident);
        await fs.writeFile(file, residentText);
        const matched = await convergeAntigravityWorkspaceMcp({...opts, exclusion});
        expect(matched[0].status).toBe(WORKSPACE_ARTIFACT_STATES.MATCH);
        expect(await read(file)).toBe(residentText);

        const next    = {...servers, 'neo-mjs-memory-core': {command: '/bin/sh', args: ['-p', '-c', 'exit 78']}};
        const updated = await convergeAntigravityWorkspaceMcp({...opts, exclusion, mcpServers: next});
        expect(updated[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        const actual = JSON.parse(await read(file));
        expect(actual.note).toBe('resident-owned');
        expect(actual.mcpServers['neo-mjs-custom']).toEqual({command: 'custom'});
        actual.mcpServers['neo-mjs-memory-core'] = {command: '/resident/override'};
        const divergence = JSON.stringify(actual);
        await fs.writeFile(file, divergence);
        await expect(convergeAntigravityWorkspaceMcp({...opts, exclusion})).rejects.toThrow(/divergent Neo rows/);
        expect(await read(file)).toBe(divergence);
    });

    test('Antigravity workspace publication refuses symlinked receipt without touching its target', async () => {
        const targetRepoRoot = path.join(root, 'antigravity-checkout'),
              instanceHome   = path.join(instanceRoot, 'antigravity-profile'),
              foreign        = path.join(root, 'foreign.json'),
              mcpServers     = Object.fromEntries(MCP_SERVERS.map(({key}) => [`neo-mjs-${key}`, {disabled: true}]));
        await fs.mkdir(targetRepoRoot);
        await fs.mkdir(instanceHome, {recursive: true});
        await fs.writeFile(foreign, 'preserve');
        await fs.symlink(foreign, path.join(instanceHome, '.neo-fleet-antigravity-workspace.json'));
        await expect(convergeAntigravityWorkspaceMcp({targetRepoRoot, instanceHome, mcpServers,
            exclusion: {verified: true, repoRoot: targetRepoRoot, paths: ['.agents/mcp_config.json', 'GEMINI.md']}}))
            .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await read(foreign)).toBe('preserve');
        await expect(fs.stat(path.join(targetRepoRoot, '.agents'))).rejects.toMatchObject({code: 'ENOENT'});
    });

    test('Antigravity native preparation opens one receipt-owned project and preserves bearer Markdown', async () => {
        const opts              = options(makeAgent('antigravity')),
              registryDirectory = path.join(root, 'native-projects'),
              memoryDir         = path.join(instanceRoot, opts.agent.id, 'memory'),
              binaryPath        = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
        await trustCheckout({repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}, opts.targetRepoRoot);
        await fs.mkdir(registryDirectory);
        await fs.mkdir(memoryDir, {recursive: true});
        await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), '# Bearer notes\nKeep these exact bytes.\n');
        await fs.writeFile(path.join(memoryDir, 'identity.md'), '# Bearer self-story\nUntouched.\n');
        const capability = {harnessType: 'antigravity', binaryPath, launchBinaryPath: binaryPath,
            nativeRuntime: {available: true, fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}};
        const antigravityStart = {capability, registryDirectory,
            processEnvironment: {HOME: root, PATH: '/usr/bin:/bin'},
            exclusion         : excludeManagedWorkspaceFiles({targetRepoRoot: opts.targetRepoRoot})};
        const result = await prepareManagedAgentWorkspace({...opts, antigravityStart, launchAdmission: desktopAdmission()});
        expect(result.launchAdmissionBinding).toMatchObject({version: 2, kind: 'antigravity', identity: 'shared-login',
            instanceHome: result.instanceHome, workspaceRoot: opts.targetRepoRoot});
        expect(Object.keys(result.launchAdmissionBinding.invokerSha256).sort()).toEqual(Object.keys(result.launchAdmissionBinding.grants).sort());
        expect(result.antigravityProject).toMatchObject({name: opts.agent.id, root: opts.targetRepoRoot});
        const loader = await read(path.join(opts.targetRepoRoot, 'GEMINI.md'));
        expect(loader).toContain(`@[Seat memory](${path.join(memoryDir, 'MEMORY.md')})`);
        expect(loader).toContain(`@[Bearer identity](${path.join(memoryDir, 'identity.md')})`);
        expect(loader).toContain('@shared-login');
        expect(await read(path.join(memoryDir, 'MEMORY.md'))).toBe('# Bearer notes\nKeep these exact bytes.\n');
        expect(await read(path.join(memoryDir, 'identity.md'))).toBe('# Bearer self-story\nUntouched.\n');
        expect(JSON.parse(await read(path.join(opts.targetRepoRoot, '.agents/mcp_config.json'))).mcpServers)
            .toHaveProperty('neo-mjs-gitlab-workflow.disabled', true);
        const repeated = await prepareManagedAgentWorkspace({...opts, antigravityStart, launchAdmission: desktopAdmission()});
        expect(repeated.antigravityProject).toEqual(result.antigravityProject);
    });

    test('required arguments fail loud before any hydration', async () => {
        await expect(prepareManagedAgentWorkspace()).rejects.toThrow(/agent/);
        await expect(prepareManagedAgentWorkspace({
            ...options(makeAgent('codex')),
            targetRepoRoot: 'relative/repo'
        })).rejects.toThrow(/targetRepoRoot.*absolute/);
        expect(hydrationCalls).toHaveLength(0);
    });

    test('Kimi Code: birth emits the full seat artifact set, matrix-narrowed, with the memory layer', async () => {
        const
            opts   = options(makeAgent('kimi-code')),
            result = await prepareManagedAgentWorkspace(opts),
            config = await read(path.join(result.instanceHome, 'config.toml')),
            mcp    = JSON.parse(await read(path.join(opts.targetRepoRoot, '.kimi-code', 'mcp.json'))),
            hook   = await read(path.join(result.instanceHome, 'hooks', 'identityAnchorHook.mjs')),
            memory = await read(path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md'));

        // 9 artifacts: common seat memory directory + config.toml + mcp.json + 4 memory-layer files + hook + transport receipt.
        expect(result.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.CREATED));

        // The curated matrix narrows the wiring: gitlab stays OUT, the four enabled servers wire in.
        expect(Object.keys(mcp.mcpServers).sort()).toEqual(['neo-mjs-github-workflow', 'neo-mjs-knowledge-base', 'neo-mjs-memory-core', 'neo-mjs-neural-link']);
        expect(config).toContain('pattern  = "mcp__neo-mjs-memory-core__*"');
        expect(config).toContain('pattern  = "mcp__neo-mjs-github-workflow__*"');
        expect(config).not.toContain('mcp__neo-mjs-gitlab-workflow__*');

        // The identity-anchor hook pair is wired against the emitted script in the instance home.
        expect(config.match(/\[\[hooks\]\]/g)).toHaveLength(8); // SessionStart + 2 identity-anchor + 5 presence
        expect(config).toContain(`"${NODE_PATH}" "${path.join(result.instanceHome, 'hooks', 'identityAnchorHook.mjs')}"`);

        // The emitted hook is generated code with the seat memory dir baked in.
        expect(hook).toContain('GENERATED by ai/services/fleet/generateKimiSeatConfig.mjs');
        expect(hook).toContain(`const MEMORY_DIR  = "${path.join(instanceRoot, 'agent-a', 'memory')}";`);

        // The Grace-pattern layer lands capped + story-sovereign.
        expect(memory).toContain('<17KB');
        expect(memory).toContain('Weak-spots');
        expect((await read(path.join(instanceRoot, 'agent-a', 'memory', 'identity.md'))).length).toBeLessThan(600);
    });

    test('Kimi Code: re-entry is MATCH across all artifacts and bearer edits are never clobbered', async () => {
        const
            opts         = options(makeAgent('kimi-code')),
            first        = await prepareManagedAgentWorkspace(opts),
            identityPath = path.join(instanceRoot, 'agent-a', 'memory', 'identity.md'),
            indexPath    = path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md');

        // The bearer authors their layer after first boot — re-provisioning must not even flag it.
        await fs.writeFile(identityPath, '# Identity — MINE\n\nThe bearer wrote this.\n', 'utf8');
        await fs.writeFile(indexPath, '# Seat memory index\n\n- bearer-accreted line\n', 'utf8');

        const second = await prepareManagedAgentWorkspace(opts);

        expect(second.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.MATCH));
        expect(await read(identityPath)).toBe('# Identity — MINE\n\nThe bearer wrote this.\n');
        expect(await read(indexPath)).toContain('bearer-accreted line');
    });

    test('Kimi Code: divergence on Fleet-owned surfaces fails closed without overwrite', async () => {
        const
            opts       = options(makeAgent('kimi-code')),
            first      = await prepareManagedAgentWorkspace(opts),
            configPath = path.join(first.instanceHome, 'config.toml');

        await fs.writeFile(configPath, (await read(configPath)).replace('default_permission_mode = "auto"', 'default_permission_mode = "ask"'), 'utf8');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_DIVERGENT'
        });
        // The divergent file is left exactly as found — fail closed, never a silent repair.
        expect(await read(configPath)).toContain('default_permission_mode = "ask"');
    });

    test('OpenCode: birth emits the slim instructions layer + matrix-narrowed servers + wake hook + plant', async () => {
        const
            opts        = options(makeAgent('opencode')),
            result      = await prepareManagedAgentWorkspace(opts),
            jsoncSource = await read(path.join(opts.targetRepoRoot, 'opencode.jsonc')),
            config      = JSON.parse(jsoncSource.split('\n').filter(line => !line.trimStart().startsWith('//')).join('\n'));

        // 9 artifacts: common seat memory directory + opencode.jsonc + 4 memory-layer files + hook + plant + transport receipt.
        // The plant is a SIBLING artifact, not a payload inside the hook: the hook runs after the server
        // is listening, so a plant it installed could only be loaded by a later process. Converged here,
        // before spawn, at the seat's own plugins path.
        expect(result.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.CREATED));

        // The always-loaded slot carries the boot files ONLY; detail files load on demand by path.
        expect(config.instructions).toEqual([
            path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md'),
            path.join(instanceRoot, 'agent-a', 'memory', 'identity.md')
        ]);
        expect(Object.keys(config.mcp).sort()).toEqual(['neo-mjs-github-workflow', 'neo-mjs-knowledge-base', 'neo-mjs-memory-core', 'neo-mjs-neural-link']);
        // Permission allow-list covers the seat home, the managed repo, and the canonical checkout.
        expect(config.permission.external_directory[result.instanceHome + '/**']).toBe('allow');
        expect(config.permission.external_directory[opts.targetRepoRoot + '/**']).toBe('allow');
        expect(config.permission.external_directory['*']).toBe('ask');

        const hook = await read(path.join(result.instanceHome, 'write-wake-envelope.mjs'));
        expect(hook).toContain('GENERATED by ai/services/fleet/generateOpenCodeSeatConfig.mjs');

        // The seat's FIRST process must find the plant, so it lands in the seat's own plugins dir and
        // carries no base64 payload — the hook's own bytes prove the inlined shape is gone.
        const plantPath = path.join(result.instanceHome, 'opencode', 'plugins', 'neo-wake-envelope.mjs'),
              plant     = await read(plantPath);

        expect(plant, 'the plant is in the seat\'s own plugins dir before OpenCode ever starts').toContain('export const NeoWakeEnvelope');
        expect(
            plant.replace(/^\/\* GENERATED by generateOpenCodeSeatConfig — plant generation sha256:[0-9a-f]{64} \*\/\n/, ''),
            'and apart from its generation marker its bytes are the Brain copy, not a re-serialization'
        ).toBe(await read(path.join(PROJECT_ROOT, 'ai/services/fleet/opencodeWakeEnvelopePlugin.mjs')));
        expect(
            isUnmodifiedGeneration(plant),
            'the marker agrees with the body it stamps, which is what makes the file replaceable'
        ).toBe(true);
        expect(hook, 'and the hook carries no plant payload').not.toMatch(/[A-Za-z0-9+/]{500,}={0,2}/);

        expect(await read(path.join(instanceRoot, 'agent-a', 'memory', 'about-this-layer.md'))).toContain('Grace-pattern');
    });

    test('OpenCode: re-entry is MATCH and bearer edits are never clobbered', async () => {
        const
            opts   = options(makeAgent('opencode')),
            first  = await prepareManagedAgentWorkspace(opts),
            memory = path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md');

        await fs.writeFile(memory, '# bearer index\n', 'utf8');

        const second = await prepareManagedAgentWorkspace(opts);

        expect(second.artifacts.map(item => item.status)).toEqual(new Array(9).fill(WORKSPACE_ARTIFACT_STATES.MATCH));
        expect(await read(memory)).toBe('# bearer index\n');
    });

    test('OpenCode: an EARLIER GENERATION of the plant is replaced and reported UPDATED, not refused', async () => {
        // The gap the plant's own convergence exists to close. The Fleet's general text rule is
        // create-or-refuse, so without provenance the FIRST plant edit after provisioning is refused on
        // every seat: the file on disk is an earlier generation, and a bare byte-compare cannot tell that
        // from a hand edit. This arm is that earlier generation on disk.
        const
            opts      = options(makeAgent('opencode')),
            first     = await prepareManagedAgentWorkspace(opts),
            plantPath = path.join(first.instanceHome, 'opencode', 'plugins', 'neo-wake-envelope.mjs'),
            pristine  = await read(plantPath);

        // An EARLIER generation: a body from a previous emission, carrying a marker that agrees with it.
        // Built through the generator's own stamper so the marker is real rather than hand-forged.
        const earlier = stampWakeEnvelopePlant(pristine.replace(/^export default NeoWakeEnvelope;$/m, 'export default NeoWakeEnvelope;\n// an earlier generation\n'));

        await fs.writeFile(plantPath, earlier, 'utf8');

        const second = await prepareManagedAgentWorkspace(opts);

        expect(await read(plantPath), 'the seat now carries the CURRENT generation').toBe(pristine);
        expect(
            second.artifacts.find(artifact => artifact.path === plantPath).status,
            'and the receipt says the Fleet moved its own file forward'
        ).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
    });

    test('OpenCode: a hand-edited plant is refused, while a planted-but-edited one is refused too', async () => {
        // Both halves of the provenance rule. A file with no marker is a person's. So is one that KEPT
        // its marker and was edited underneath it — which is why the marker carries a content hash
        // rather than being a bare word.
        const
            opts      = options(makeAgent('opencode')),
            first     = await prepareManagedAgentWorkspace(opts),
            plantPath = path.join(first.instanceHome, 'opencode', 'plugins', 'neo-wake-envelope.mjs'),
            pristine  = await read(plantPath);

        await fs.writeFile(plantPath, '// hand edit\n', 'utf8');
        await expect(prepareManagedAgentWorkspace(opts)).rejects.toThrow(/hand-edited wake-envelope plant/);

        // marker kept, body changed underneath it: the hash no longer agrees
        await fs.writeFile(plantPath, `${pristine}\n// sneaky edit\n`, 'utf8');
        await expect(prepareManagedAgentWorkspace(opts)).rejects.toThrow(/hand-edited wake-envelope plant/);

        // and the refusal never clobbers: the file is still exactly what the person left
        expect(await read(plantPath)).toBe(`${pristine}\n// sneaky edit\n`);
    });

    test('remote adapters emit each harness exact grammar while Neural Link remains local', async () => {
        const cases = [{
            harnessType: 'codex',
            inspect    : async (opts, result) => {
                const source = await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'));

                expect(source).toMatch(/\[mcp_servers\."neo-mjs-memory-core"\][\s\S]*?url = "https:\/\/tenant\.example\.com\/agentos\/mc\/mcp"[\s\S]*?bearer_token_env_var = "NEO_MCP_REMOTE_TOKEN"/);
                expect(source).toMatch(/\[mcp_servers\."neo-mjs-knowledge-base"\][\s\S]*?url = "https:\/\/tenant\.example\.com\/agentos\/kb\/mcp"[\s\S]*?bearer_token_env_var = "NEO_MCP_REMOTE_TOKEN"/);
                expect(source).toMatch(/\[mcp_servers\."neo-mjs-neural-link"\][\s\S]*?command = /)
            }
        }, {
            harnessType: 'codex-desktop',
            inspect    : async (opts, result) => {
                const source = await read(path.join(opts.targetRepoRoot, '.codex', 'config.toml'));

                expect(source).toContain('bearer_token_env_var = "NEO_MCP_REMOTE_TOKEN"');
                expect(result.instanceHome).toContain('codex-desktop')
            }
        }, {
            harnessType: 'claude-code',
            inspect    : async (opts, result) => {
                const config = JSON.parse(await read(path.join(result.instanceHome, 'mcp-config.json')));

                expect(config.mcpServers['neo-mjs-memory-core']).toEqual({
                    type   : 'http',
                    url    : 'https://tenant.example.com/agentos/mc/mcp',
                    headers: {Authorization: 'Bearer ${NEO_MCP_REMOTE_TOKEN}'}
                });
                expect(config.mcpServers['neo-mjs-knowledge-base']).toEqual({
                    type   : 'http',
                    url    : 'https://tenant.example.com/agentos/kb/mcp',
                    headers: {Authorization: 'Bearer ${NEO_MCP_REMOTE_TOKEN}'}
                });
                expect(config.mcpServers['neo-mjs-neural-link'].command).toBe(NODE_PATH)
            }
        }, {
            // the remote form is the issuer's to hand over at launch; the profile only starts the launcher
            harnessType: 'claude-desktop',
            inspect    : async (opts, result) => {
                const config = JSON.parse(await read(path.join(result.instanceHome, 'claude_desktop_config.json')));

                expect(config.mcpServers['neo-mjs-memory-core'].args.slice(1)).toEqual(['--server', 'memory-core']);
                expect(config.mcpServers['neo-mjs-neural-link'].command).toBe(NODE_PATH)
            }
        }, {
            harnessType: 'kimi-code',
            inspect    : async opts => {
                const config = JSON.parse(await read(path.join(opts.targetRepoRoot, '.kimi-code', 'mcp.json')));

                expect(config.mcpServers['neo-mjs-memory-core']).toEqual({
                    url              : 'https://tenant.example.com/agentos/mc/mcp',
                    bearerTokenEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                    enabled          : true
                });
                expect(config.mcpServers['neo-mjs-knowledge-base']).toEqual({
                    url              : 'https://tenant.example.com/agentos/kb/mcp',
                    bearerTokenEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                    enabled          : true
                });
                expect(config.mcpServers['neo-mjs-neural-link'].command).toBe(NODE_PATH)
            }
        }, {
            harnessType: 'opencode',
            inspect    : async opts => {
                const config = parseJsonc(await read(path.join(opts.targetRepoRoot, 'opencode.jsonc')));

                expect(config.mcp['neo-mjs-memory-core']).toEqual({
                    type   : 'remote',
                    url    : 'https://tenant.example.com/agentos/mc/mcp',
                    enabled: true,
                    headers: {Authorization: 'Bearer {env:NEO_MCP_REMOTE_TOKEN}'},
                    oauth  : false
                });
                expect(config.mcp['neo-mjs-knowledge-base']).toEqual({
                    type   : 'remote',
                    url    : 'https://tenant.example.com/agentos/kb/mcp',
                    enabled: true,
                    headers: {Authorization: 'Bearer {env:NEO_MCP_REMOTE_TOKEN}'},
                    oauth  : false
                });
                expect(config.mcp['neo-mjs-neural-link'].type).toBe('local')
            }
        }];

        for (const {harnessType, inspect} of cases) {
            const opts = options(makeAgent(harnessType), `remote-${harnessType}`);

            opts.mcpTarget = tenantTarget();

            const result = await prepareManagedAgentWorkspace(opts);

            await inspect(opts, result);
            expect(result.mcpPlan.find(server => server.key === 'memory-core'))
                .toMatchObject({target: 'tenant', transport: 'streamable-http'});
            expect(result.mcpPlan.find(server => server.key === 'knowledge-base'))
                .toMatchObject({target: 'tenant', transport: 'streamable-http'});
            expect(result.mcpPlan.find(server => server.key === 'neural-link'))
                .toMatchObject({target: 'resident', transport: 'stdio'});
                expect(JSON.stringify(result.mcpPlan)).not.toContain(['remote', 'http'].join('-'));

            const receipt = JSON.parse(await read(path.join(result.instanceHome, harnessType === 'claude-desktop'
                ? '.neo-fleet-claude-desktop-profile.json' : '.neo-fleet-mcp-transport.json')));

            if (harnessType === 'claude-desktop') {
                expect(receipt).toEqual({version: 2, artifact: 'claude_desktop_config.json', sha256: expect.stringMatching(/^[a-f0-9]{64}$/), previous: null})
            } else {
                expect(Object.keys(receipt).sort()).toEqual(['adapter', 'artifact', 'projectionSha256', 'version']);
                expect(receipt.adapter).toBe(harnessType);
                expect(receipt.projectionSha256).toMatch(/^[a-f0-9]{64}$/);
            }
            expect(JSON.stringify(receipt)).not.toContain('tenant.example.com');
            expect(JSON.stringify(receipt)).not.toContain('NEO_MCP_REMOTE_TOKEN')
        }
    });

    test('transport transition is local-only → remote → different remote → local-only, preserving unrelated TOML bytes', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('codex', {mcpServers: localServers}), 'transition-codex'), mcpTarget: null},
            projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml');

        const local              = await prepareManagedAgentWorkspace(opts);
        const localBaseline      = await read(projectPath);
        const homePath           = path.join(local.instanceHome, 'config.toml');
        const homeBaseline       = await read(homePath);
        const operatorBlock      = '\n# operator bytes begin\n[mcp_servers."operator-local"]\ncommand = "custom --do-not-touch"\n# operator bytes end\n';
        const operatorArrayBlock = '# operator route policy\n[[operator."routes]#keep"]] # legal inline-commented array header\nname = "custom --do-not-touch"\n';
        const insertionAnchor    = '[mcp_servers."neo-mjs-neural-link"]';

        await fs.writeFile(
            projectPath,
            localBaseline.replace(insertionAnchor, operatorArrayBlock + insertionAnchor) + operatorBlock,
            'utf8'
        );

        opts.agent     = makeAgent('codex');
        opts.mcpTarget = tenantTarget();
        const firstRemote = await prepareManagedAgentWorkspace(opts);
        const firstSource = await read(projectPath);
        const receiptPath = path.join(firstRemote.instanceHome, '.neo-fleet-mcp-transport.json');

        expect(firstSource).toContain(operatorBlock);
        expect(firstSource).toContain(operatorArrayBlock);
        expect(firstSource).toContain('https://tenant.example.com/agentos/mc/mcp');
        expect(tomlMcpTable(firstSource, 'neo-mjs-memory-core')).not.toContain('command = ');
        expect(await read(homePath)).toContain('# Fleet-managed remote MCP project trust begin');
        expect(JSON.parse(await read(receiptPath)).adapter).toBe('codex');

        opts.mcpTarget = tenantTarget('https://other.example.com/agentos');
        await prepareManagedAgentWorkspace(opts);

        const secondSource = await read(projectPath);

        expect(secondSource).toContain(operatorBlock);
        expect(secondSource).toContain(operatorArrayBlock);
        expect(secondSource).toContain('https://other.example.com/agentos/mc/mcp');
        expect(secondSource).not.toContain('https://tenant.example.com/agentos/mc/mcp');

        opts.agent     = makeAgent('codex', {mcpServers: localServers});
        opts.mcpTarget = null;
        const backToLocal = await prepareManagedAgentWorkspace(opts);
        const localSource = await read(projectPath);

        expect(localSource).toContain(operatorBlock);
        expect(localSource).toContain(operatorArrayBlock);
        expect(tomlMcpTable(localSource, 'neo-mjs-memory-core')).toBe('');
        expect(tomlMcpTable(localSource, 'neo-mjs-knowledge-base')).toBe('');
        expect(localSource).not.toContain('https://other.example.com');
        expect(localSource.replace(operatorArrayBlock, '').replace(operatorBlock, '').trimEnd() + '\n').toBe(localBaseline);
        expect(await read(homePath)).toBe(homeBaseline);
        await expect(fs.stat(receiptPath)).rejects.toMatchObject({code: 'ENOENT'});
        expect(backToLocal.artifacts.some(item => item.ownedKeys === 'transport receipt removed')).toBe(true);
        expect(local.instanceHome).toBe(backToLocal.instanceHome)
    });

    test('fresh local-only Codex seat omits MC/KB tables, keeps valid stdio tables, and is MATCH on re-run', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('codex', {mcpServers: localServers}), 'fresh-local-codex'), mcpTarget: null},
            projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml');

        const first       = await prepareManagedAgentWorkspace(opts);
        const content     = await read(projectPath);
        const receiptPath = path.join(first.instanceHome, '.neo-fleet-mcp-transport.json');

        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).toBe('');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).toBe('');
        expect(content).not.toContain('neo-mjs-memory-core');
        expect(content).not.toContain('neo-mjs-knowledge-base');
        expect(tomlMcpTable(content, 'neo-mjs-neural-link')).toContain('command = ');
        expect(tomlMcpTable(content, 'neo-mjs-github-workflow')).toContain('command = ');
        expect(tomlMcpTable(content, 'neo-mjs-gitlab-workflow')).toContain('command = ');
        expect(content).not.toMatch(/url\s*=\s*null/);
        await expect(fs.stat(receiptPath)).rejects.toMatchObject({code: 'ENOENT'});

        const second = await prepareManagedAgentWorkspace(opts);
        expect(second.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
    });

    test('remote-to-local Codex transition retires MC/KB cleanly, preserves [mcp_servers.custom], removes transport receipt, and is MATCH on re-run', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('codex'), 'remote-to-local-codex'), mcpTarget: tenantTarget()},
            projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            customTable  = '\n[mcp_servers.custom]\ncommand = "custom-stdio-tool"\nargs = ["--flag"]\n';

        const remote      = await prepareManagedAgentWorkspace(opts);
        const receiptPath = path.join(remote.instanceHome, '.neo-fleet-mcp-transport.json');

        expect((await fs.stat(receiptPath)).isFile()).toBe(true);
        await fs.writeFile(projectPath, await read(projectPath) + customTable, 'utf8');

        opts.agent     = makeAgent('codex', {mcpServers: localServers});
        opts.mcpTarget = null;

        const retired = await prepareManagedAgentWorkspace(opts);
        const content = await read(projectPath);

        expect(retired.artifacts.find(item => item.path === projectPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(retired.artifacts.some(item => item.ownedKeys === 'transport receipt removed')).toBe(true);
        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).toBe('');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).toBe('');
        expect(content).not.toContain('neo-mjs-memory-core');
        expect(content).not.toContain('neo-mjs-knowledge-base');
        expect(content).not.toContain('https://tenant.example.com');
        expect(content).toContain(customTable.trim());
        expect(tomlMcpTable(content, 'neo-mjs-neural-link')).toContain('command = ');
        await expect(fs.stat(receiptPath)).rejects.toMatchObject({code: 'ENOENT'});

        const rerun = await prepareManagedAgentWorkspace(opts);
        expect(rerun.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
    });

    test('local-only-to-remote Codex transition appends valid streamable-http MC/KB tables with url and bearer_token_env_var', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('codex', {mcpServers: localServers}), 'local-to-remote-codex'), mcpTarget: null},
            projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml');

        await prepareManagedAgentWorkspace(opts);
        expect(tomlMcpTable(await read(projectPath), 'neo-mjs-memory-core')).toBe('');
        expect(tomlMcpTable(await read(projectPath), 'neo-mjs-knowledge-base')).toBe('');

        opts.agent     = makeAgent('codex');
        opts.mcpTarget = tenantTarget();

        const remote  = await prepareManagedAgentWorkspace(opts);
        const content = await read(projectPath);

        expect(remote.artifacts.find(item => item.path === projectPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).toContain('url = "https://tenant.example.com/agentos/mc/mcp"');
        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).toContain('bearer_token_env_var = "NEO_MCP_REMOTE_TOKEN"');
        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).not.toContain('command = ');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).toContain('url = "https://tenant.example.com/agentos/kb/mcp"');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).toContain('bearer_token_env_var = "NEO_MCP_REMOTE_TOKEN"');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).not.toContain('command = ');
        expect(tomlMcpTable(content, 'neo-mjs-neural-link')).toContain('command = ');
        expect((await fs.stat(path.join(remote.instanceHome, '.neo-fleet-mcp-transport.json'))).isFile()).toBe(true);

        const rerun = await prepareManagedAgentWorkspace(opts);
        expect(rerun.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
    });

    test('legacy markerless stdio Codex seat transitions cleanly to local-only without restoring resident MC/KB', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('codex', {mcpServers: localServers}), 'legacy-stdio-codex'), mcpTarget: null},
            projectPath  = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            customTable  = '\n[mcp_servers.custom]\ncommand = "custom-stdio-tool"\n';

        const seeded       = await prepareManagedAgentWorkspace(opts);
        const receiptPath  = path.join(seeded.instanceHome, '.neo-fleet-mcp-project.json');
        const legacyPlan   = createManagedAgentWorkspacePlan(logicalInput({harnessType: 'codex', mcpTarget: tenantTarget()}));
        const legacyTables = ['memory-core', 'knowledge-base'].map(key => {
            const server  = legacyPlan.mcpServers.find(entry => entry.key === key);
            const envVars = [...new Set([...server.runtimeEnv, ...Object.keys(opts.residentMcpEnv[key] || {})])];

            return [
                `[mcp_servers."${server.name}"]`,
                `command = ${JSON.stringify(NODE_PATH)}`,
                `args = ${JSON.stringify([path.join(agentosRuntimeRoot, server.entrypoint)])}`,
                `env_vars = ${JSON.stringify(envVars)}`,
                'startup_timeout_sec = 30',
                'tool_timeout_sec = 120'
            ].join('\n');
        }).join('\n\n');

        await fs.unlink(receiptPath);
        await fs.writeFile(projectPath, `${await read(projectPath)}\n${legacyTables}\n${customTable}`, 'utf8');

        const converged = await prepareManagedAgentWorkspace(opts);
        const content   = await read(projectPath);

        expect(converged.artifacts.find(item => item.path === projectPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(tomlMcpTable(content, 'neo-mjs-memory-core')).toBe('');
        expect(tomlMcpTable(content, 'neo-mjs-knowledge-base')).toBe('');
        expect(content).not.toContain('neo-mjs-memory-core');
        expect(content).not.toContain('neo-mjs-knowledge-base');
        expect(content).toContain(customTable.trim());
        expect(tomlMcpTable(content, 'neo-mjs-neural-link')).toContain('command = ');
        await expect(fs.stat(path.join(seeded.instanceHome, '.neo-fleet-mcp-transport.json'))).rejects.toMatchObject({code: 'ENOENT'});

        const rerun = await prepareManagedAgentWorkspace(opts);
        expect(rerun.artifacts.every(item => item.status === WORKSPACE_ARTIFACT_STATES.MATCH)).toBe(true);
    });

    test('a Claude Desktop profile keeps its operator content while the seat moves between local-only stdio and tenant MC/KB', async () => {
        const
            localServers = {'memory-core': false, 'knowledge-base': false},
            opts         = {...options(makeAgent('claude-desktop', {id: 'transition-claude-desktop', mcpServers: localServers})), mcpTarget: null},
            file         = path.join(instanceRoot, 'transition-claude-desktop/harness/claude-desktop/claude_desktop_config.json'),
            rows         = async () => JSON.parse(await read(file)).mcpServers;

        await prepareManagedAgentWorkspace(opts);
        await fs.writeFile(file, JSON.stringify({operatorOwned: {keep: true}, mcpServers: {foreign: {command: 'keep'}, ...await rows()}}));

        for (const [agentOverrides, mcpTarget] of [
            [{}, tenantTarget()],
            [{}, tenantTarget('https://other.example.com/agentos')],
            [{mcpServers: localServers}, null]
        ]) {
            const next = {
                ...opts,
                agent          : makeAgent('claude-desktop', {id: 'transition-claude-desktop', ...agentOverrides}),
                mcpTarget,
                launchAdmission: desktopAdmission()
            };

            await prepareManagedAgentWorkspace(next);

            const config = JSON.parse(await read(file));

            expect(config.operatorOwned).toEqual({keep: true});
            expect(config.mcpServers.foreign).toEqual({command: 'keep'});
            expect('NEO_PLANE_DATA_ROOT' in config.mcpServers['neo-mjs-neural-link'].env).toBe(true);
            expect(config.mcpServers['neo-mjs-neural-link'].env.NEO_FLEET_LAUNCH_GRANT).toBe(next.launchAdmission.grants['neural-link']);
            if (mcpTarget) {
                expect('NEO_PLANE_DATA_ROOT' in config.mcpServers['neo-mjs-memory-core'].env).toBe(false);
                expect(config.mcpServers['neo-mjs-memory-core'].env.NEO_FLEET_LAUNCH_GRANT).toBe(next.launchAdmission.grants['memory-core']);
            } else {
                expect(config.mcpServers['neo-mjs-memory-core']).toBeUndefined()
            }
            expect(JSON.stringify(config)).not.toContain('example.com')
        }
    });

    test('Claude, Kimi, and legal OpenCode JSONC preserve operator bytes across the full transport lifecycle', async () => {
        const
            strictOperatorBlock = '  "operatorOwned": {\n    "keep": true\n  },\n',
            jsoncOperatorBlock  = '  /* operator bytes include structural noise: } [ */\n  "operatorOwned": {\n    "keep": true, // legal JSONC inline comment\n  },\n',
            cases               = [{
                harnessType  : 'claude-code',
                artifactPath : (opts, result) => path.join(result.instanceHome, 'mcp-config.json'),
                operatorBlock: strictOperatorBlock
            }, {
                harnessType  : 'kimi-code',
                artifactPath : opts => path.join(opts.targetRepoRoot, '.kimi-code', 'mcp.json'),
                operatorBlock: strictOperatorBlock
            }, {
                harnessType  : 'opencode',
                artifactPath : opts => path.join(opts.targetRepoRoot, 'opencode.jsonc'),
                operatorBlock: jsoncOperatorBlock
            }];

        for (const entry of cases) {
            const
                id                = `transition-${entry.harnessType}`,
                opts              = {...options(makeAgent(entry.harnessType, {id}), id), mcpTarget: tenantTarget()},
                firstRemote       = await prepareManagedAgentWorkspace(opts),
                artifactPath      = entry.artifactPath(opts, firstRemote),
                firstBaseline     = await read(artifactPath),
                firstWithOperator = firstBaseline.replace('{\n', `{\n${entry.operatorBlock}`),
                receiptPath       = path.join(firstRemote.instanceHome, '.neo-fleet-mcp-transport.json');

            expect(firstBaseline, entry.harnessType).toContain('https://tenant.example.com/agentos/mc/mcp');
            expect(JSON.parse(await read(receiptPath)).adapter).toBe(entry.harnessType);

            await fs.writeFile(artifactPath, firstWithOperator, 'utf8');

            const edited = firstWithOperator.replace(
                'https://tenant.example.com/agentos/mc/mcp',
                'https://operator.example.com/agentos/mc/mcp'
            );

            await fs.writeFile(artifactPath, edited, 'utf8');
            opts.mcpTarget = tenantTarget('https://other.example.com/agentos');

            await expect(prepareManagedAgentWorkspace(opts), entry.harnessType).rejects.toMatchObject({
                code: 'FLEET_WORKSPACE_DIVERGENT'
            });
            expect(await read(artifactPath), entry.harnessType).toBe(edited);

            await fs.writeFile(artifactPath, firstWithOperator, 'utf8');
            await prepareManagedAgentWorkspace(opts);

            const secondSource = await read(artifactPath);

            expect(secondSource, entry.harnessType).toContain(entry.operatorBlock);
            expect(secondSource, entry.harnessType).toContain('https://other.example.com/agentos/mc/mcp');
            expect(secondSource, entry.harnessType).not.toContain('https://tenant.example.com/agentos/mc/mcp');

            opts.mcpTarget = tenantTarget('https://third.example.com/agentos');
            await prepareManagedAgentWorkspace(opts);

            const thirdSource = await read(artifactPath);

            expect(thirdSource, entry.harnessType).toContain(entry.operatorBlock);
            expect(thirdSource, entry.harnessType).toContain('https://third.example.com/agentos/mc/mcp');
            expect(thirdSource, entry.harnessType).not.toContain('https://other.example.com/agentos/mc/mcp')
        }
    });

    test('a receipt cannot authorize an operator-edited transport projection', async () => {
        const
            opts        = options(makeAgent('codex'), 'edited-remote'),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml');

        opts.mcpTarget = tenantTarget();
        await prepareManagedAgentWorkspace(opts);

        const edited = (await read(projectPath)).replace(
            'https://tenant.example.com/agentos/mc/mcp',
            'https://operator.example.com/agentos/mc/mcp'
        );

        await fs.writeFile(projectPath, edited, 'utf8');
        opts.mcpTarget = tenantTarget('https://other.example.com/agentos');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code: 'FLEET_WORKSPACE_DIVERGENT'
        });
        expect(await read(projectPath)).toBe(edited)
    });

    test('a transport receipt containing literal null is refused and leaves the MCP and receipt files untouched', async () => {
        const
            opts        = {...options(makeAgent('codex'), 'null-transport-receipt'), mcpTarget: tenantTarget()},
            first       = await prepareManagedAgentWorkspace(opts),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            receiptPath = path.join(first.instanceHome, '.neo-fleet-mcp-transport.json'),
            beforeMcp   = await read(projectPath);

        await fs.writeFile(receiptPath, 'null\n', 'utf8');
        opts.mcpTarget = tenantTarget('https://other.example.com/agentos');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            message : expect.stringContaining('receipt identity or shape differs'),
            artifact: expect.objectContaining({
                path     : receiptPath,
                ownedKeys: 'transport receipt',
                reason   : 'receipt identity or shape differs'
            })
        });
        expect(await read(projectPath)).toBe(beforeMcp);
        expect(await read(receiptPath)).toBe('null\n')
    });

    test('remote plan grammar rejects extra/secret fields, incomplete resources, and split deployment bases before hydration', async () => {
        const malformed = [{
            ...tenantTarget(),
            token: 'secret'
        }, {
            ...tenantTarget(),
            resources: {
                ...tenantTarget().resources,
                'memory-core': {
                    url    : 'https://tenant.example.com/agentos/mc/mcp',
                    headers: {Authorization: 'Bearer secret'}
                }
            }
        }, {
            ...tenantTarget(),
            resources: {
                'memory-core': {url: 'https://tenant.example.com/agentos/mc/mcp'}
            }
        }, {
            ...tenantTarget(),
            resources: {
                'memory-core'   : {url: 'https://tenant.example.com/agentos/mc/mcp'},
                'knowledge-base': {url: 'https://other.example.com/agentos/kb/mcp'}
            }
        }, {
            ...tenantTarget(),
            credentialEnvVar: 'GH_TOKEN'
        }, {
            ...tenantTarget(),
            credentialEnvVar: 'NOT VALID'
        }];

        for (const [index, mcpTarget] of malformed.entries()) {
            const opts = options(makeAgent('codex'), `malformed-${index}`);

            opts.mcpTarget = mcpTarget;

            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
                code: 'FLEET_WORKSPACE_UNSUPPORTED'
            })
        }

        expect(hydrationCalls).toHaveLength(0)
    });

    test('Claude Desktop refuses missing placement before hydration and symlinked local scope before publication', async () => {
        const missing = options(makeAgent('claude-desktop'));
        missing.residentMcpEnv = {};
        await expect(prepareManagedAgentWorkspace(missing)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_UNSUPPORTED'});
        expect(hydrationCalls).toHaveLength(0);
        const linked = options(makeAgent('claude-desktop'));
        await fs.mkdir(linked.claudeConfigRoot, {recursive: true});
        const original = path.join(root, 'foreign-config.json');
        await fs.writeFile(original, '{"custom":true}');
        await fs.symlink(original, path.join(linked.claudeConfigRoot, '.claude.json'));
        await expect(prepareManagedAgentWorkspace(linked)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await read(original)).toBe('{"custom":true}');
    });

    test('Claude Desktop refuses an observed rewrite of the profile or the shared config without losing the concurrent change', async () => {
        const rewrittenOnSecondRead = (target, content) => {
            let reads = 0;

            return new Proxy(fs, {get(fileSystem, key) {
                return key === 'readFile'
                    ? async (filePath, ...args) => {
                        if (filePath === target && ++reads === 2) await fs.writeFile(target, content);
                        return fileSystem.readFile(filePath, ...args)
                    }
                    : fileSystem[key]
            }})
        };

        const
            retiring     = options(makeAgent('claude-desktop')),
            {configPath} = await seedFormerLocalScope(retiring, {'neo-mjs-memory-core': {command: NODE_PATH, args: ['former']}});

        await expect(prepareManagedAgentWorkspace({...retiring, fileSystem: rewrittenOnSecondRead(configPath, '{"custom":2}')}))
            .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT', artifact: {path: configPath}});
        expect(await read(configPath)).toBe('{"custom":2}');

        const
            profiled = options(makeAgent('claude-desktop', {id: 'agent-p'})),
            home     = path.join(instanceRoot, 'agent-p/harness/claude-desktop'),
            profile  = path.join(home, 'claude_desktop_config.json');

        await fs.mkdir(home, {recursive: true});
        await fs.writeFile(profile, '{"mcpServers":{}}');
        await expect(prepareManagedAgentWorkspace({...profiled, fileSystem: rewrittenOnSecondRead(profile, '{"desktop":"wrote this"}')}))
            .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT', artifact: {path: profile}});
        expect(await read(profile)).toBe('{"desktop":"wrote this"}');
    });
});

test.describe('prepareManagedAgentWorkspace: the seat\'s instructions in its harness home', () => {
    const
        GATE     = /No AiConfig work without reading ADR-0019/,
        RECEIPT  = '.neo-fleet-seat-instructions.json',
        onRepo   = (agent, repoSlug) => ({...agent, metadata: {repo: {repoSlug}}}),
        sha256   = content => crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
        homeOf   = (result, harnessType) => path.join(result.instanceHome, harnessType === 'codex-desktop' ? 'codex-home' : '', harnessType === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md'),
        memoryOf = (rootPath, agentId) => path.join(rootPath, agentId, 'memory'),
        absent   = filePath => expect(fs.stat(filePath)).rejects.toMatchObject({code: 'ENOENT'});

    async function importCodexBootFiles(agent, bootFiles) {
        const
            home   = path.join(root, `import-home-${agent.id}`),
            source = path.join(home, '.codex', 'memories');

        await fs.mkdir(source, {recursive: true});
        for (const [name, content] of Object.entries(bootFiles)) await fs.writeFile(path.join(source, name), content);

        return importSeatMemory({agent: {...agent, memoryImport: source}, instanceRoot: path.resolve(instanceRoot), homeDir: home})
    }

    test('a Claude seat on the Brain gets the composition as <home>/CLAUDE.md with a receipt, and re-entry is MATCH', async () => {
        const
            agent    = onRepo(makeAgent('claude-code'), 'neomjs/neo-agent-brain'),
            first    = await prepareManagedAgentWorkspace(options(agent)),
            filePath = path.join(first.instanceHome, 'CLAUDE.md');

        expect(first.artifacts.at(-1)).toEqual({path: filePath, status: WORKSPACE_ARTIFACT_STATES.CREATED, ownedKeys: 'seat instructions'});
        expect(await read(filePath)).toMatch(GATE);
        expect(JSON.parse(await read(path.join(first.instanceHome, RECEIPT))))
            .toEqual({version: 1, artifact: 'CLAUDE.md', sha256: sha256(await read(filePath))});

        const second = await prepareManagedAgentWorkspace(options(agent));

        expect(second.artifacts.at(-1).status).toBe(WORKSPACE_ARTIFACT_STATES.MATCH)
    });

    test('a new Skills release replaces a file Fleet wrote; a person\'s edit refuses the start, naming the path', async () => {
        const
            agent    = onRepo(makeAgent('claude-code'), 'neomjs/neo-agent-brain'),
            first    = await prepareManagedAgentWorkspace(options(agent)),
            filePath = path.join(first.instanceHome, 'CLAUDE.md'),
            older    = '# An older generation Fleet wrote\n';

        // the file and its receipt agree on other bytes: Fleet's own earlier write
        await fs.writeFile(filePath, older);
        await fs.writeFile(path.join(first.instanceHome, RECEIPT), JSON.stringify({version: 1, artifact: 'CLAUDE.md', sha256: sha256(older)}));

        const updated = await prepareManagedAgentWorkspace(options(agent));

        expect(updated.artifacts.at(-1).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(await read(filePath)).toMatch(GATE);

        await fs.appendFile(filePath, '\nA rule of my own.\n');

        await expect(prepareManagedAgentWorkspace(options(agent))).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: filePath}
        })
    });

    test('a checkout carrying .claude/CLAUDE.md supplies a Claude seat\'s instructions: no home file, no artifact, the decision in the result', async () => {
        const opts = options(onRepo(makeAgent('claude-code'), 'neomjs/neo'));

        await fs.mkdir(path.join(opts.targetRepoRoot, '.claude'), {recursive: true});
        await fs.writeFile(path.join(opts.targetRepoRoot, '.claude', 'CLAUDE.md'), '# The repository\'s own\n');

        const result = await prepareManagedAgentWorkspace(opts);

        expect(result.artifacts.map(artifact => artifact.ownedKeys)).not.toContain('seat instructions');
        await absent(path.join(result.instanceHome, 'CLAUDE.md'));
        expect(result.seatInstructions).toEqual({state: 'repository-supplied', reason: `the checkout carries ${path.join('.claude', 'CLAUDE.md')}`})
    });

    test('Codex home AGENTS includes seat memory even when the checkout carries project AGENTS.md', async () => {
        const opts = options(onRepo(makeAgent('codex'), 'neomjs/neo'));

        await fs.mkdir(opts.targetRepoRoot, {recursive: true});
        await fs.writeFile(path.join(opts.targetRepoRoot, 'AGENTS.md'), '# The repository\'s own\n');

        const
            result    = await prepareManagedAgentWorkspace(opts),
            homeFile  = homeOf(result, 'codex'),
            memoryDir = path.join(instanceRoot, 'agent-a', 'memory'),
            homeText  = await read(homeFile);

        expect(result.artifacts.at(-1)).toMatchObject({path: homeFile, status: WORKSPACE_ARTIFACT_STATES.CREATED});
        expect(result.seatInstructions.state).toBe('projected');
        expect(homeText).toContain(await read(path.join(memoryDir, 'MEMORY.md')));
        expect(homeText).toContain(await read(path.join(memoryDir, 'identity.md')));
        expect(await read(path.join(opts.targetRepoRoot, 'AGENTS.md'))).toBe('# The repository\'s own\n')
    });

    test('once a Claude checkout supplies instructions, the Fleet-written home file is retired with its receipt', async () => {
        for (const [harnessType, repoFile] of [['claude-code', 'CLAUDE.md']]) {
            const
                opts     = options(onRepo(makeAgent(harnessType, {id: `retire-${harnessType}`}), 'neomjs/neo')),
                first    = await prepareManagedAgentWorkspace(opts),
                homeFile = homeOf(first, harnessType);

            expect(first.artifacts.at(-1), harnessType).toMatchObject({path: homeFile, status: WORKSPACE_ARTIFACT_STATES.CREATED});

            await fs.writeFile(path.join(opts.targetRepoRoot, repoFile), '# The repository\'s own\n');

            const second = await prepareManagedAgentWorkspace(opts);

            expect(second.artifacts.at(-1), harnessType).toEqual({path: homeFile, status: WORKSPACE_ARTIFACT_STATES.UPDATED, ownedKeys: 'seat instructions retired'});
            expect(second.seatInstructions.state, harnessType).toBe('repository-supplied');
            await absent(homeFile);
            await absent(path.join(first.instanceHome, RECEIPT))
        }
    });

    test('a Codex seat moved to an unsupported repository keeps its seat-memory home instructions', async () => {
        const
            first    = await prepareManagedAgentWorkspace(options(onRepo(makeAgent('codex'), 'neomjs/neo-agent-brain'))),
            homeFile = homeOf(first, 'codex'),
            moved    = await prepareManagedAgentWorkspace(options(onRepo(makeAgent('codex'), 'acme/app')));

        expect(moved.seatInstructions.state).toBe('projected');
        expect(moved.artifacts.at(-1)).toMatchObject({path: homeFile});
        expect(await read(homeFile)).toContain(await read(path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md')))
    });

    test('a home file edited after Fleet wrote it refuses the start once the seat no longer takes it, and keeps the edit', async () => {
        const
            opts     = options(onRepo(makeAgent('claude-code'), 'neomjs/neo')),
            first    = await prepareManagedAgentWorkspace(opts),
            homeFile = homeOf(first, 'claude-code');

        await fs.appendFile(homeFile, '\nA rule of my own.\n');
        const edited = await read(homeFile);
        await fs.writeFile(path.join(opts.targetRepoRoot, 'CLAUDE.md'), '# The repository\'s own\n');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: homeFile}
        });
        expect(await read(homeFile)).toBe(edited)
    });

    test('a home file Fleet never wrote stays when the checkout supplies the instructions, and the decision says so', async () => {
        const opts  = options(onRepo(makeAgent('claude-code'), 'neomjs/neo')),
              first = await prepareManagedAgentWorkspace({...opts, agent: onRepo(makeAgent('claude-code'), 'acme/app')}),
              home  = homeOf(first, 'claude-code');

        await fs.writeFile(home, '# The resident\'s own\n');
        await fs.writeFile(path.join(opts.targetRepoRoot, 'CLAUDE.md'), '# The repository\'s own\n');

        const result = await prepareManagedAgentWorkspace(opts);

        expect(await read(home)).toBe('# The resident\'s own\n');
        expect(result.seatInstructions).toMatchObject({state: 'repository-supplied', homeFile: `kept: ${home} was not written by Fleet`})
    });

    test('an AGENTS.md the harness cannot read never stands in for the composition; a symlink to a readable file does', async () => {
        const
            unreadable = typeof process.getuid === 'function' && process.getuid() !== 0,
            cases      = [
                ['a directory', async file => fs.mkdir(file), 'not a file'],
                ['a link to nothing', async file => fs.symlink(path.join(root, 'nowhere.md'), file), 'a link to nothing'],
                ...(unreadable ? [['an unreadable file', async file => {await fs.writeFile(file, '# locked\n'); await fs.chmod(file, 0o000)}, 'unreadable']] : [])
            ];

        for (const [label, place, why] of cases) {
            const opts = options(onRepo(makeAgent('codex', {id: `entry-${why.replace(/\W+/g, '-')}`}), 'neomjs/neo'));

            await fs.mkdir(opts.targetRepoRoot, {recursive: true});
            await place(path.join(opts.targetRepoRoot, 'AGENTS.md'));

            const result = await prepareManagedAgentWorkspace(opts);

            expect(result.artifacts.at(-1), label).toMatchObject({path: homeOf(result, 'codex'), status: WORKSPACE_ARTIFACT_STATES.CREATED});
            expect(result.seatInstructions, label).toMatchObject({state: 'projected', ignored: [`AGENTS.md (${why})`]})
        }

        const linked = options(onRepo(makeAgent('codex', {id: 'entry-linked'}), 'neomjs/neo'));

        await fs.mkdir(linked.targetRepoRoot, {recursive: true});
        await fs.writeFile(path.join(root, 'shared-agents.md'), '# Shared\n');
        await fs.symlink(path.join(root, 'shared-agents.md'), path.join(linked.targetRepoRoot, 'AGENTS.md'));

        const supplied   = await prepareManagedAgentWorkspace(linked),
              linkedHome = homeOf(supplied, 'codex');

        expect(supplied.seatInstructions.state).toBe('projected');
        expect(await read(linkedHome)).toContain(await read(path.join(instanceRoot, 'entry-linked', 'memory', 'MEMORY.md')))
    });

    test('a real composed start returns the instruction decision on the status it hands its caller, with no logger injected', async () => {
        const
            started   = [],
            lifecycle = agent => ({
                beginStart: () => new AbortController().signal,
                finishStart() {},
                isRunning                      : () => false,
                status                         : id => ({id, running: false, state: 'stopped'}),
                resolveHarnessGeneration       : async () => null,
                getInstanceRoot                : () => instanceRoot,
                resolveResidentMcpEnvironment  : () => options(makeAgent('claude-code')).residentMcpEnv,
                assertRemoteMcpCapability      : async () => ({harnessType: 'claude-code', binaryPath: '/bin/claude', launchBinaryPath: '/bin/claude'}),
                inspectPreparedRemoteMcpAdapter: async () => ({harnessType: 'claude-code', inspected: false}),
                getRegistry                    : () => ({getAgent: () => agent, getDefinition: () => agent, resolveCredential: () => 'ghp_fixture_only'}),
                setPendingDependencies         : () => true,
                start                          : (id, opts) => { started.push(id); return {id, running: true, state: 'running', cwd: opts.cwd} }
            }),
            start = async (agent, repoRoot) => startAgentProvisioned({
                lifecycleService: lifecycle(agent),
                tenantService   : {
                    resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: {id: 'plane', dataRoot: '/plane'}}),
                    probeSeatPlaneCredential  : async () => ({ok: true})
                },
                planeBase       : 'https://plane.example.test',
                agentId         : agent.id,
                managedRoot     : root,
                ensureRepo      : async () => ({repoPath: repoRoot}),
                prepareWorkspace: args => prepareManagedAgentWorkspace({...args, hydrateWorkspace: makeHydrate()}),
                // the seat's Git identity is its own spec's concern: here it resolves, and the checkout already has it
                resolveGitIdentity : async () => ({state: 'declared', source: 'declared', name: 'Composed Seat', email: 'composed@example.test'}),
                convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
                // and so is the harness's catalog
                readModelCatalog: async () => null,
                agentosRuntimeRoot,
                nodePath        : NODE_PATH
            }),
            // rows as the registry writes them: born with their seat home under the managed root
            supplied = {...makeAgent('claude-code', {id: 'composed-a'}), seatHome: path.join(root, 'composed-a'), metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}},
            outside  = {...makeAgent('claude-code', {id: 'composed-b'}), seatHome: path.join(root, 'composed-b'), metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}},
            suppliedRoot = path.join(repoRoot, 'composed-a');

        await fs.mkdir(suppliedRoot, {recursive: true});
        await fs.writeFile(path.join(suppliedRoot, 'CLAUDE.md'), '# The repository\'s own\n');

        expect(await start(supplied, suppliedRoot)).toMatchObject({
            state           : 'running',
            seatInstructions: {state: 'repository-supplied', reason: 'the checkout carries CLAUDE.md'}
        });
        expect(await start(outside, path.join(repoRoot, 'composed-b'))).toMatchObject({
            state           : 'running',
            seatInstructions: {state: 'not-applicable', reason: 'the Skills source declares no repository \'acme/app\''}
        });
        expect(started).toEqual(['composed-a', 'composed-b'])
    });

    test('Codex Desktop gets AGENTS.md inside its nested Codex home', async () => {
        const result = await prepareManagedAgentWorkspace(options(onRepo(makeAgent('codex-desktop'), 'neomjs/neo-agent-institution')));

        expect(result.artifacts.at(-1)).toMatchObject({
            path  : path.join(result.instanceHome, 'codex-home', 'AGENTS.md'),
            status: WORKSPACE_ARTIFACT_STATES.CREATED
        })
    });

    for (const harnessType of ['codex', 'codex-desktop']) {
        test(`${harnessType} imports common seat boot files into home AGENTS.md without moving its native memory folder`, async () => {
            const
                agent     = onRepo(makeAgent(harnessType, {id: `${harnessType}-memory`}), 'acme/app'),
                memory    = memoryOf(instanceRoot, agent.id),
                bootFiles = {
                    'MEMORY.md'  : '# Imported seat memory\nA durable fact from the seat.\n',
                    'identity.md': '# Imported seat identity\nThe seat owns this voice.\n'
                },
                imported   = await importCodexBootFiles(agent, bootFiles);

            await fs.mkdir(path.join(repoRoot, agent.id), {recursive: true});
            await fs.writeFile(path.join(repoRoot, agent.id, 'AGENTS.md'), '# Checkout project instructions\n');

            const
                opts         = options(agent),
                result       = await prepareManagedAgentWorkspace(opts),
                homeFile     = homeOf(result, harnessType),
                nativeHome   = harnessType === 'codex-desktop' ? path.join(result.instanceHome, 'codex-home') : result.instanceHome,
                nativeMemory = path.join(nativeHome, 'memories'),
                config       = await read(path.join(nativeHome, 'config.toml')),
                homeText     = await read(homeFile);

            expect(imported.destination).toBe(memory);
            expect(await read(path.join(memory, 'MEMORY.md'))).toBe(bootFiles['MEMORY.md']);
            expect(await read(path.join(memory, 'identity.md'))).toBe(bootFiles['identity.md']);
            expect(homeText).toContain(bootFiles['MEMORY.md'].trim());
            expect(homeText).toContain(bootFiles['identity.md'].trim());
            expect(result.seatInstructions.state).toBe('projected');
            expect(await read(path.join(repoRoot, agent.id, 'AGENTS.md'))).toBe('# Checkout project instructions\n');

            // Codex's vendor-owned loader remains enabled and separate from the shared Fleet seat memory.
            expect(config).toContain('memories = true');
            expect((await fs.readdir(nativeMemory)).sort()).toEqual([]);
            await expect(fs.stat(path.join(nativeMemory, 'MEMORY.md'))).rejects.toMatchObject({code: 'ENOENT'});
        })
    }

    test('the next prepare reflects seat-authored boot memory in home AGENTS.md', async () => {
        const
            agent  = onRepo(makeAgent('codex', {id: 'codex-memory-update'}), 'acme/app'),
            memory = memoryOf(instanceRoot, agent.id),
            home   = await importCodexBootFiles(agent, {'MEMORY.md': '# Initial memory\n', 'identity.md': '# Initial identity\n'});

        expect(home.destination).toBe(memory);

        const
            opts     = options(agent),
            first    = await prepareManagedAgentWorkspace(opts),
            homeFile = homeOf(first, 'codex'),
            before   = await read(homeFile);

        await fs.appendFile(path.join(memory, 'MEMORY.md'), '\nA new fact authored by this seat.\n');

        const second = await prepareManagedAgentWorkspace(opts),
              after  = await read(homeFile);

        expect(after).not.toBe(before);
        expect(after).toContain('A new fact authored by this seat.');
        expect(second.artifacts.find(artifact => artifact.path === homeFile).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED)
    });

    test('an unowned home AGENTS.md that matched before a memory change is preserved and refuses the update', async () => {
        const
            agent  = onRepo(makeAgent('codex', {id: 'codex-unowned-instructions'}), 'acme/app'),
            memory = memoryOf(instanceRoot, agent.id);

        await importCodexBootFiles(agent, {'MEMORY.md': '# Original boot memory\n', 'identity.md': '# Original identity\n'});

        const
            opts     = options(agent),
            first    = await prepareManagedAgentWorkspace(opts),
            homeFile = homeOf(first, 'codex'),
            receipt  = path.join(first.instanceHome, RECEIPT),
            matching = await read(homeFile);

        // Matching generated bytes alone are not proof that Fleet owns a home instruction file.
        await fs.unlink(receipt);

        const matchedAgain = await prepareManagedAgentWorkspace(opts);

        expect(matchedAgain.artifacts.find(artifact => artifact.path === homeFile).status).toBe(WORKSPACE_ARTIFACT_STATES.MATCH);
        expect(await read(homeFile)).toBe(matching);
        await absent(receipt);

        await fs.appendFile(path.join(memory, 'MEMORY.md'), '\nA later seat-owned change.\n');

        await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: homeFile, ownedKeys: 'seat instructions'}
        });
        expect(await read(homeFile)).toBe(matching);
        await absent(receipt)
    });

    test('Kimi and OpenCode loaders and OpenCode grants follow common seat memory across an agents-root move', async () => {
        const movedRoot = path.join(root, 'agents-root-moved');

        for (const harnessType of ['kimi-code', 'opencode']) {
            const
                id        = `memory-root-${harnessType}`,
                opts      = options(makeAgent(harnessType, {id})),
                first     = await prepareManagedAgentWorkspace(opts),
                oldSeat   = path.join(instanceRoot, id),
                oldMemory = path.join(oldSeat, 'memory'),
                newOpts   = {...opts, instanceRoot: movedRoot, previousInstanceRoot: instanceRoot},
                moved     = await prepareManagedAgentWorkspace(newOpts),
                newSeat   = path.join(movedRoot, id),
                newMemory = path.join(newSeat, 'memory');

            expect(first.instanceHome).toBe(path.join(oldSeat, 'harness', harnessType));
            expect(await fs.stat(path.join(newMemory, 'MEMORY.md'))).toBeTruthy();
            expect(await fs.stat(path.join(newMemory, 'identity.md'))).toBeTruthy();
            await absent(path.join(first.instanceHome, 'memory', 'MEMORY.md'));

            if (harnessType === 'kimi-code') {
                const hook = await read(path.join(moved.instanceHome, 'hooks', 'identityAnchorHook.mjs'));

                expect(hook).toContain(`const MEMORY_DIR  = "${newMemory}";`);
                expect(hook).not.toContain(oldMemory)
            } else {
                const
                    jsonc  = await read(path.join(opts.targetRepoRoot, 'opencode.jsonc')),
                    config = JSON.parse(jsonc.split('\n').filter(line => !line.trimStart().startsWith('//')).join('\n'));

                expect(config.instructions).toEqual([path.join(newMemory, 'MEMORY.md'), path.join(newMemory, 'identity.md')]);
                expect(config.instructions.join('\n')).not.toContain(oldMemory);
                expect(config.permission.external_directory[newMemory + '/**']).toBe('allow');
                expect(config.permission.external_directory[oldMemory + '/**']).not.toBe('allow')
            }
        }
    });

    test('a renamed seat\'s Kimi and OpenCode files rendered under its previous id are re-derived, not read as hand edits (#1173)', async () => {
        for (const harnessType of ['kimi-code', 'opencode']) {
            const
                previousId = `neo-${harnessType}`,
                id         = `${previousId}-renamed`,
                opts       = options(makeAgent(harnessType, {id: previousId})),
                first      = await prepareManagedAgentWorkspace(opts),
                oldMemory  = path.join(instanceRoot, previousId, 'memory'),
                newMemory  = path.join(instanceRoot, id, 'memory'),
                renamed    = {...options(makeAgent(harnessType, {id}), previousId), previousInstanceRoot: instanceRoot};

            // the rename copied the seat's folder under its new id; the checkout keeps its place
            await fs.cp(path.join(instanceRoot, previousId), path.join(instanceRoot, id), {recursive: true, verbatimSymlinks: true});

            await expect(prepareManagedAgentWorkspace(renamed), 'without the previous id, the old rendering is a hand edit')
                .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});

            const moved = await prepareManagedAgentWorkspace({...renamed, previousAgentId: previousId});

            expect(first.instanceHome).toBe(path.join(instanceRoot, previousId, 'harness', harnessType));
            expect(moved.instanceHome).toBe(path.join(instanceRoot, id, 'harness', harnessType));

            if (harnessType === 'kimi-code') {
                const hook = await read(path.join(moved.instanceHome, 'hooks', 'identityAnchorHook.mjs'));

                expect(hook).toContain(`const MEMORY_DIR  = "${newMemory}";`);
                expect(hook).not.toContain(oldMemory)
            } else {
                const
                    jsonc  = await read(path.join(renamed.targetRepoRoot, 'opencode.jsonc')),
                    config = JSON.parse(jsonc.split('\n').filter(line => !line.trimStart().startsWith('//')).join('\n'));

                expect(config.instructions).toEqual([path.join(newMemory, 'MEMORY.md'), path.join(newMemory, 'identity.md')]);
                expect(config.permission.external_directory[oldMemory + '/**']).not.toBe('allow')
            }
        }
    });

    test('a renamed Antigravity seat starts on its same project, and its loader rendered under the old id and login is re-derived; a hand-edited loader is still refused (#1173)', async () => {
        const
            previous          = makeAgent('antigravity', {id: 'neo-gemini-pro'}),
            agent             = makeAgent('antigravity', {id: 'neo-gemini-julia'}),
            opts              = options(previous),
            renamed           = {...options(agent, previous.id), previousInstanceRoot: instanceRoot, previousAgentId: previous.id},
            registryDirectory = path.join(root, '.gemini', 'config', 'projects'),
            binaryPath        = '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
            loaderPath        = path.join(opts.targetRepoRoot, 'GEMINI.md'),
            capability        = {harnessType: 'antigravity', binaryPath, launchBinaryPath: binaryPath, nativeRuntime: {available: true, fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}};

        await trustCheckout({repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}, opts.targetRepoRoot);
        await fs.mkdir(registryDirectory, {recursive: true});

        const
            antigravityStart = {capability, registryDirectory, processEnvironment: {HOME: root, PATH: '/usr/bin:/bin'},
                exclusion: excludeManagedWorkspaceFiles({targetRepoRoot: opts.targetRepoRoot})},
            first            = await prepareManagedAgentWorkspace({...opts, antigravityStart, launchAdmission: desktopAdmission('neo-gemini-pro')});

        await fs.cp(path.join(instanceRoot, previous.id), path.join(instanceRoot, agent.id), {recursive: true, verbatimSymlinks: true});
        await carrySeatSessions({harnessType: 'antigravity', instanceHome: path.join(instanceRoot, agent.id, 'harness', 'antigravity'),
            from: path.join(instanceRoot, previous.id), to: path.join(instanceRoot, agent.id), previousId: previous.id, id: agent.id, homeDir: root});

        const result = await prepareManagedAgentWorkspace({...renamed, antigravityStart, launchAdmission: desktopAdmission('neo-gemini-julia')}),
              loader = await read(loaderPath);

        expect(result.antigravityProject, 'the conversations stay with the same project').toEqual({...first.antigravityProject, name: 'neo-gemini-julia'});
        expect(result.artifacts.find(artifact => artifact.path === loaderPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(loader).toContain('@neo-gemini-julia');
        expect(loader).toContain(`@[Seat memory](${path.join(instanceRoot, agent.id, 'memory', 'MEMORY.md')})`);
        expect(loader).not.toContain('neo-gemini-pro');

        await fs.appendFile(loaderPath, 'A bearer line.\n');
        await expect(prepareManagedAgentWorkspace({...renamed, antigravityStart, launchAdmission: desktopAdmission('neo-gemini-julia')}))
            .rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});
        expect(await read(loaderPath)).toBe(`${loader}A bearer line.\n`)
    });

    test('a Codex seat on an unsupported repository still gets its seat-memory home file', async () => {
        const result = await prepareManagedAgentWorkspace(options(onRepo(makeAgent('codex'), 'acme/app')));

        expect(result.artifacts.at(-1)).toMatchObject({path: homeOf(result, 'codex'), status: WORKSPACE_ARTIFACT_STATES.CREATED});
        expect(result.seatInstructions.state).toBe('projected');
        expect(await read(homeOf(result, 'codex'))).toContain(await read(path.join(instanceRoot, 'agent-a', 'memory', 'MEMORY.md')))
    });

    test('populated legacy Kimi/OpenCode memory is preserved and refuses before writing a new seat-memory scaffold', async () => {
        const observedNewFiles = {};

        for (const harnessType of ['kimi-code', 'opencode']) {
            const
                agent       = makeAgent(harnessType, {id: `legacy-${harnessType}`}),
                opts        = options(agent),
                first       = await prepareManagedAgentWorkspace(opts),
                oldMemory   = path.join(first.instanceHome, 'memory'),
                seatMemory  = memoryOf(instanceRoot, agent.id),
                legacyFiles = {
                    'MEMORY.md'          : `# Existing ${harnessType} memory\nBearer-authored notes.\n`,
                    'identity.md'        : '# Existing identity\n',
                    'seat-pointers.md'   : '# Existing pointers\n',
                    'about-this-layer.md': '# Existing layer notes\n'
                };

            await fs.mkdir(oldMemory, {recursive: true});
            for (const [name, contents] of Object.entries(legacyFiles)) await fs.writeFile(path.join(oldMemory, name), contents);

            if (harnessType === 'kimi-code') {
                const hookPath = path.join(first.instanceHome, 'hooks', 'identityAnchorHook.mjs'),
                      hook     = (await read(hookPath)).split(seatMemory).join(oldMemory);

                await fs.writeFile(hookPath, hook)
            } else {
                const configPath = path.join(opts.targetRepoRoot, 'opencode.jsonc'),
                      config     = (await read(configPath)).split(seatMemory).join(oldMemory);

                await fs.writeFile(configPath, config)
            }

            await fs.rm(seatMemory, {recursive: true, force: true});

            await expect(prepareManagedAgentWorkspace(opts)).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});

            for (const [name, contents] of Object.entries(legacyFiles)) {
                expect(await read(path.join(oldMemory, name)), `${harnessType} ${name}`).toBe(contents)
            }

            observedNewFiles[harnessType] = await fs.readdir(seatMemory).catch(error => {
                if (error.code === 'ENOENT') return [];
                throw error
            })
        }

        expect(observedNewFiles).toEqual({'kimi-code': [], opencode: []})
    })
});

test.describe('prepareManagedAgentWorkspace: project MCP files recognised by recorded write (#1180)', () => {
    const PROJECT_RECEIPT = '.neo-fleet-mcp-project.json';

    test('records the owned projection beside the transport receipt and converges across consecutive plan changes without candidate helpers', async () => {
        const
            opts               = {...options(makeAgent('codex-desktop')), mcpTarget: tenantTarget()},
            first              = await prepareManagedAgentWorkspace(opts),
            projectPath        = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            transportReceipt   = path.join(first.instanceHome, '.neo-fleet-mcp-transport.json'),
            projectReceiptPath = path.join(first.instanceHome, PROJECT_RECEIPT),
            customBlock        = '\n# keep operator comment\n[mcp_servers."custom"]\ncommand = "custom-server"\n';

        const initialReceipt = JSON.parse(await read(projectReceiptPath));

        expect((await fs.stat(transportReceipt)).isFile()).toBe(true);
        expect(initialReceipt).toEqual({
            version : 1,
            artifact: 'config.toml',
            sha256  : expect.stringMatching(/^[a-f0-9]{64}$/),
            previous: null
        });

        // Simulate a seat whose project file was written two plan changes ago (an unbundled runtime path
        // that `priorPackagedCodexRuntime` does not recognise, plus an arbitrary earlier env_vars list that
        // `previousVocabularyPlan` / `previousPlacementPlan` do not enumerate) by recording that write first.
        const planOneOpts = {
            ...opts,
            nodePath: path.join(root, 'custom-runtime-v1', 'node')
        };
        await fs.mkdir(path.dirname(planOneOpts.nodePath), {recursive: true});
        await fs.writeFile(planOneOpts.nodePath, '#!/bin/sh\n', {mode: 0o755});

        const afterPlanOne    = await prepareManagedAgentWorkspace(planOneOpts);
        const receiptAfterOne = JSON.parse(await read(projectReceiptPath));

        expect(afterPlanOne.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(receiptAfterOne.previous).toBe(initialReceipt.sha256);
        expect(receiptAfterOne.sha256).not.toBe(initialReceipt.sha256);

        // Preserve non-Fleet entries in the same file while applying a second consecutive plan change
        // (switching to the current runtime + moving Neural Link to the home launcher via launchAdmission).
        await fs.writeFile(projectPath, await read(projectPath) + customBlock, 'utf8');

        const afterPlanTwo = await prepareManagedAgentWorkspace({
            ...opts,
            launchAdmission: desktopAdmission()
        });
        const receiptAfterTwo = JSON.parse(await read(projectReceiptPath));
        const convergedSource = await read(projectPath);

        expect(afterPlanTwo.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(convergedSource).toContain(customBlock);
        expect(convergedSource).toContain(NODE_PATH);
        expect(convergedSource).not.toContain('custom-runtime-v1');
        expect(tomlMcpTable(convergedSource, 'neo-mjs-neural-link')).toBe('');
        expect(receiptAfterTwo.previous).toBe(receiptAfterOne.sha256);
        expect(receiptAfterTwo.sha256).not.toBe(receiptAfterOne.sha256);
    });

    test('an interrupted project-file write converges on the next Start via the receipt previous digest', async () => {
        const
            opts               = options(makeAgent('claude-code')),
            first              = await prepareManagedAgentWorkspace(opts),
            projectPath        = path.join(first.instanceHome, 'mcp-config.json'),
            projectReceiptPath = path.join(first.instanceHome, PROJECT_RECEIPT),
            before             = await read(projectPath),
            failing            = new Proxy(fs, {
                get(fileSystem, key) {
                    return key === 'rename'
                        ? async (from, to) => {
                            if (to === projectPath) throw Object.assign(new Error('interrupted project write'), {code: 'EIO'});
                            return fileSystem.rename(from, to)
                        }
                        : fileSystem[key]
                }
            });

        const nextOpts = {
            ...opts,
            mcpTarget: tenantTarget(),
            runtime  : {execPath: NODE_PATH, versions: {electron: '43.5.0'}}
        };

        await expect(prepareManagedAgentWorkspace({...nextOpts, fileSystem: failing})).rejects.toThrow();
        expect(await read(projectPath)).toBe(before);

        const midReceipt = JSON.parse(await read(projectReceiptPath));
        expect(midReceipt.previous).toMatch(/^[a-f0-9]{64}$/);

        const recovered = await prepareManagedAgentWorkspace(nextOpts);
        expect(recovered.artifacts.find(item => item.path === projectPath).status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(await read(projectPath)).toContain('ELECTRON_RUN_AS_NODE');
    });

    test('a project file edited outside Fleet is refused and preserves non-Fleet entries', async () => {
        const
            opts        = options(makeAgent('codex')),
            first       = await prepareManagedAgentWorkspace(opts),
            projectPath = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            customTable = '\n# resident comment\n[mcp_servers."custom"]\ncommand = "keep"\n',
            edited      = (await read(projectPath)).replace('tool_timeout_sec = 120', 'tool_timeout_sec = 999') + customTable;

        expect((await fs.stat(path.join(first.instanceHome, PROJECT_RECEIPT))).isFile()).toBe(true);
        await fs.writeFile(projectPath, edited, 'utf8');

        await expect(prepareManagedAgentWorkspace({
            ...opts,
            runtime: {execPath: NODE_PATH, versions: {electron: '43.5.0'}}
        })).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: projectPath, status: WORKSPACE_ARTIFACT_STATES.DIVERGENT}
        });
        expect(await read(projectPath)).toBe(edited);
    });

    test('an existing pre-receipt seat migrates cleanly on its first Start via the fallback candidate list and writes the receipt', async () => {
        const
            opts               = options(makeAgent('codex'), 'pre-receipt-seat'),
            first              = await prepareManagedAgentWorkspace({...opts, runtime: {execPath: NODE_PATH, versions: {}}}),
            projectPath        = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            projectReceiptPath = path.join(first.instanceHome, PROJECT_RECEIPT),
            customTable        = '\n[mcp_servers."custom"]\ncommand = "keep"\n';

        // Simulate a seat created before `.neo-fleet-mcp-project.json` existed: remove the receipt and
        // leave the pre-Electron project config on disk alongside a custom non-Fleet MCP server.
        await fs.unlink(projectReceiptPath);
        await fs.writeFile(projectPath, await read(projectPath) + customTable, 'utf8');

        const migrated = await prepareManagedAgentWorkspace({
            ...opts,
            runtime: {execPath: NODE_PATH, versions: {electron: '43.5.0'}}
        });

        expect(migrated.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(await read(projectPath)).toContain('ELECTRON_RUN_AS_NODE');
        expect(await read(projectPath)).toContain(customTable);
        expect(JSON.parse(await read(projectReceiptPath))).toEqual({
            version : 1,
            artifact: 'config.toml',
            sha256  : expect.stringMatching(/^[a-f0-9]{64}$/),
            previous: expect.stringMatching(/^[a-f0-9]{64}$/)
        });
    });

    test('a stale receipt left behind by a rollback to a pre-receipt build still converges via the fallback candidate list and refreshes the receipt', async () => {
        const
            opts               = options(makeAgent('codex'), 'rollback-seat'),
            first              = await prepareManagedAgentWorkspace({...opts, runtime: {execPath: NODE_PATH, versions: {}}}),
            projectPath        = path.join(opts.targetRepoRoot, '.codex', 'config.toml'),
            projectReceiptPath = path.join(first.instanceHome, PROJECT_RECEIPT);

        // Simulate a seat that ran a receipt-writing build (`sha256: 'f'.repeat(64)`), rolled back to a
        // pre-receipt build that rewrote the project file to the recognized pre-Electron shape without
        // touching `.neo-fleet-mcp-project.json`, and then upgraded again.
        await fs.writeFile(projectReceiptPath, JSON.stringify({
            version : 1,
            artifact: 'config.toml',
            sha256  : 'f'.repeat(64),
            previous: null
        }, null, 2) + '\n', 'utf8');

        const upgraded = await prepareManagedAgentWorkspace({
            ...opts,
            runtime: {execPath: NODE_PATH, versions: {electron: '43.5.0'}}
        });
        const refreshedReceipt = JSON.parse(await read(projectReceiptPath));

        expect(upgraded.artifacts[0].status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);
        expect(await read(projectPath)).toContain('ELECTRON_RUN_AS_NODE');
        expect(refreshedReceipt.sha256).not.toBe('f'.repeat(64));
        expect(refreshedReceipt).toEqual({
            version : 1,
            artifact: 'config.toml',
            sha256  : expect.stringMatching(/^[a-f0-9]{64}$/),
            previous: expect.stringMatching(/^[a-f0-9]{64}$/)
        });
    });

    test('OpenCode Desktop routes admitted Neural Link into 0600 home config, migrates legacy 4-server JSONC bidirectionally, and refreshes stale packaged runtime permissions (#2230)', async () => {
        const
            agentId         = 'eos-nl-seat',
            opts            = options(makeAgent('opencode-desktop', {id: agentId}), agentId),
            projectPath     = path.join(opts.targetRepoRoot, 'opencode.jsonc'),
            issuer          = 'http://127.0.0.1:47199',
            grantA          = 'aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            grantB          = 'cccccccccccccccccccccccc.ddddddddddddddddddddddddddddddddddddddddddd',
            admissionA      = {issuer, identity: agentId, grants: {'neural-link': grantA}},
            admissionB      = {issuer, identity: agentId, grants: {'neural-link': grantB}},
            packagedOldRoot = path.join(opts.agentosRuntimeRoot, 'brain', 'runtime', 'oldhash111', 'host.runtime', 'Contents', 'Resources', 'organism'),
            packagedNewRoot = path.join(opts.agentosRuntimeRoot, 'brain', 'runtime', 'newhash222', 'host.runtime', 'Contents', 'Resources', 'organism');

        // Seed launcher + server entrypoints in both packaged runtime roots
        for (const rootDir of [packagedOldRoot, packagedNewRoot]) {
            for (const rel of [
                'ai/mcp/client/fleetMcpLauncher.mjs',
                'ai/mcp/server/memory-core/mcp-server.mjs',
                'ai/mcp/server/github-workflow/mcp-server.mjs',
                'ai/mcp/server/knowledge-base/mcp-server.mjs',
                'ai/mcp/server/neural-link/mcp-server.mjs'
            ]) {
                await fs.mkdir(path.dirname(path.join(rootDir, rel)), {recursive: true});
                await fs.writeFile(path.join(rootDir, rel), 'export {};\n', 'utf8');
            }
        }

        // 1. Pre-fix seat: all 4 servers in project opencode.jsonc at old packaged runtime, plus OpenCode's 0644 home file
        const first          = await prepareManagedAgentWorkspace({...opts, agentosRuntimeRoot: packagedOldRoot});
        const homeConfigPath = path.join(first.instanceHome, 'opencode', 'opencode.jsonc');
        await fs.mkdir(path.dirname(homeConfigPath), {recursive: true});
        await fs.writeFile(homeConfigPath, JSON.stringify({$schema: 'https://opencode.ai/config.json', theme: 'dark'}, null, 2) + '\n', {mode: 0o644});

        // Add operator JSONC comment, operator external_directory grant, and resident MCP entry
        const seededProject = (await read(projectPath))
            .replace('"*": "ask",', '"*": "ask",\n      "/operator/docs/**": "allow",')
            .replace('"mcp": {', '/* keep operator comment */\n  "mcp": {\n    "operator-tool": {"type": "local", "command": ["/bin/true"], "enabled": true},');
        await fs.writeFile(projectPath, seededProject, 'utf8');

        // 2. Upgrade to new packaged runtime WITH launch admission (exact live Eos transition!)
        const admitted = await prepareManagedAgentWorkspace({
            ...opts,
            agentosRuntimeRoot: packagedNewRoot,
            launchAdmission   : admissionA
        });

        expect(admitted.launchAdmissionBinding).toMatchObject({
            version          : 4,
            kind             : 'opencode',
            identity         : agentId,
            issuer,
            opencodeConfigDir: path.dirname(homeConfigPath),
            workspaceRoot    : opts.targetRepoRoot
        });

        const projectAfter = await read(projectPath);
        expect(projectAfter).toContain('/* keep operator comment */');
        expect(projectAfter).toContain('"operator-tool"');
        expect(projectAfter).toContain('"/operator/docs/**"');
        expect(projectAfter).toContain(`${packagedNewRoot}/**`);
        expect(projectAfter).not.toContain(`${packagedOldRoot}/**`);
        expect(projectAfter).not.toContain('"neo-mjs-neural-link"');

        const homeAfter = JSON.parse(await read(homeConfigPath));
        expect((await fs.stat(homeConfigPath)).mode & 0o777).toBe(0o600);
        expect(homeAfter.theme).toBe('dark');
        expect(homeAfter.mcp['neo-mjs-neural-link']).toMatchObject({
            type       : 'local',
            command    : [opts.nodePath, path.join(packagedNewRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'],
            enabled    : true,
            environment: expect.objectContaining({
                NEO_AGENT_IDENTITY     : agentId,
                NEO_FLEET_LAUNCH_ISSUER: issuer,
                NEO_FLEET_LAUNCH_GRANT : grantA
            })
        });

        // 3. Second admitted Start rotates grant cleanly via projection receipt
        const rotated = await prepareManagedAgentWorkspace({
            ...opts,
            agentosRuntimeRoot: packagedNewRoot,
            launchAdmission   : admissionB
        });
        expect(JSON.parse(await read(homeConfigPath)).mcp['neo-mjs-neural-link'].environment.NEO_FLEET_LAUNCH_GRANT).toBe(grantB);
        expect(rotated.artifacts.find(a => a.path === homeConfigPath)?.status).toBe(WORKSPACE_ARTIFACT_STATES.UPDATED);

        // 4. Unrecorded hand-edit to home launcher row refuses fail-closed
        const tampered = (await read(homeConfigPath)).replace(grantB, 'eeeeeeeeeeeeeeeeeeeeeeee.fffffffffffffffffffffffffffffffffffffffffff');
        await fs.writeFile(homeConfigPath, tampered, {mode: 0o600});
        await expect(prepareManagedAgentWorkspace({
            ...opts,
            agentosRuntimeRoot: packagedNewRoot,
            launchAdmission   : admissionA
        })).rejects.toMatchObject({code: 'FLEET_WORKSPACE_DIVERGENT'});

        // Restore recorded home config and transition back to non-admitted mode (neural-link returns to project, home row retires)
        await fs.writeFile(homeConfigPath, tampered.replace('eeeeeeeeeeeeeeeeeeeeeeee.fffffffffffffffffffffffffffffffffffffffffff', grantB), {mode: 0o600});
        await prepareManagedAgentWorkspace({
            ...opts,
            agentosRuntimeRoot: packagedNewRoot
        });
        expect(await read(projectPath)).toContain('"neo-mjs-neural-link"');
        expect(await read(projectPath)).toContain('"operator-tool"');
        const retiredHome = JSON.parse(await read(homeConfigPath));
        expect(retiredHome.theme).toBe('dark');
        expect(retiredHome.mcp).toBeUndefined();
    });
});
