import {test, expect}                 from '@playwright/test';
import fs                             from 'node:fs/promises';
import os                             from 'node:os';
import path                           from 'node:path';
import {parse as parseToml}           from 'smol-toml';
import {prepareManagedAgentWorkspace} from '../../../../../../ai/services/fleet/prepareManagedAgentWorkspace.mjs';
import {LAUNCHABLE_HARNESS_TYPES}     from '../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';
import {isSelfOwningHarness}          from '../../../../../../src/fleet/contract/harnessTypes.mjs';

/**
 * @summary A seat folder copied to another agents root, on real temp folders: every Fleet-owned file
 * that names the old home is re-derived for the new one when the preparation is told the previous root,
 * and only then. Each family that prepares a workspace, with local-only stdio and with remote MCP.
 */

const MCP_ENTRYPOINTS = [
    'ai/mcp/server/memory-core/mcp-server.mjs',
    'ai/mcp/server/knowledge-base/mcp-server.mjs',
    'ai/mcp/server/neural-link/mcp-server.mjs',
    'ai/mcp/server/github-workflow/mcp-server.mjs',
    'ai/mcp/server/gitlab-workflow/mcp-server.mjs'
];

// Antigravity prepares no workspace (its own test below), and self-owning harnesses render no harness config files.
const PREPARED_HARNESS_TYPES = LAUNCHABLE_HARNESS_TYPES.filter(harnessType => harnessType !== 'antigravity' && !isSelfOwningHarness(harnessType));

const tenantTarget = (endpoint = 'https://tenant.example.com/agentos') => ({
    kind            : 'tenant',
    credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
    resources       : {'memory-core': {url: `${endpoint}/mc/mcp`}, 'knowledge-base': {url: `${endpoint}/kb/mcp`}}
});

// One reservation for every Start of a test: the profile rows name no path of the seat, so a moved seat's rows
// stay what they were.
const DESKTOP_ADMISSION = Object.freeze({
    issuer  : 'http://127.0.0.1:47123',
    identity: 'shared-login',
    grants  : Object.fromEntries(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow', 'gitlab-workflow']
        .map(key => [key, `${'g'.repeat(22)}.${key.replace(/-/g, '_').padEnd(43, 's')}`]))
});

let root, runtime;

test.beforeEach(async () => {
    root    = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'relocated-seat-')));
    runtime = path.join(root, 'installed-neo');

    await fs.mkdir(path.join(runtime, 'ai/mcp/client'), {recursive: true});
    await fs.writeFile(path.join(runtime, 'ai/mcp/client/stdioToStreamableHttp.mjs'), '// installed Neo bridge entrypoint\n');
    await fs.writeFile(path.join(runtime, 'ai/mcp/client/fleetMcpLauncher.mjs'), '// installed Neo launcher entrypoint\n');

    for (const relativePath of MCP_ENTRYPOINTS) {
        await fs.mkdir(path.dirname(path.join(runtime, relativePath)), {recursive: true});
        await fs.writeFile(path.join(runtime, relativePath), '// installed canonical entrypoint\n')
    }
});

test.afterEach(async () => {
    await fs.rm(root, {recursive: true, force: true})
});

/**
 * @summary The preparation a Start runs for one seat under one agents root: the checkout sits in the
 * seat's folder, the way the Fleet lays it out.
 */
function prepare({agent, agentsRoot, remote, previousInstanceRoot, previousAgentId}) {
    return prepareManagedAgentWorkspace({
        agent,
        targetRepoRoot    : path.join(agentsRoot, agent.id, 'neomjs', 'neo'),
        instanceRoot      : agentsRoot,
        agentosRuntimeRoot: runtime,
        nodePath          : process.execPath,
        claudeConfigRoot  : path.join(root, 'operator'),
        hydrateWorkspace  : async ({projectRoot}) => { await fs.mkdir(projectRoot, {recursive: true}); return {hydrated: true} },
        residentMcpEnv    : Object.fromEntries(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow'].map(key => [key, {NEO_PLANE_DATA_ROOT: path.join(root, 'plane')}])),
        ...(remote && {mcpTarget: tenantTarget()}),
        ...(agent.harnessType === 'claude-desktop' && {remoteMcpCapability: {
            harnessType     : 'claude-desktop',
            binaryPath      : '/Applications/Claude.app/Contents/MacOS/Claude',
            launchBinaryPath: '/Applications/Claude.app/Contents/MacOS/Claude',
            bridge          : {kind: 'neo-stdio-streamable-http', command: process.execPath, entrypoint: path.join(runtime, 'ai/mcp/client/stdioToStreamableHttp.mjs')}
        }, launchAdmission: DESKTOP_ADMISSION}),
        ...(previousInstanceRoot && {previousInstanceRoot}),
        ...(previousAgentId && {previousAgentId})
    })
}

/**
 * @summary Every file beneath a folder whose text names the given path, relative and sorted.
 */
async function filesNaming(dir, needle) {
    const hits = [];

    for (const entry of await fs.readdir(dir, {recursive: true, withFileTypes: true})) {
        if (!entry.isFile()) continue;

        const file = path.join(entry.parentPath, entry.name);

        if ((await fs.readFile(file, 'utf8')).includes(needle)) hits.push(path.relative(dir, file))
    }

    return hits.sort()
}

const LOCAL_STDIO_MCP = Object.freeze({
    'memory-core'    : false,
    'knowledge-base' : false,
    'neural-link'    : true,
    'github-workflow': true,
    'gitlab-workflow': false
});

/**
 * @summary A seat prepared under root A, then its folder copied under each of the given roots.
 */
async function preparedAndCopied({harnessType, remote, copies}) {
    const
        agent = {id: 'seat-a', githubUsername: 'shared-login', harnessType, mcpServers: remote ? null : LOCAL_STDIO_MCP},
        rootA = path.join(root, 'A');

    await prepare({agent, agentsRoot: rootA, remote});

    if (harnessType.startsWith('codex')) {
        await fs.appendFile(path.join(rootA, agent.id, 'memory', 'MEMORY.md'), '\nBearer-authored relocation note.\n');
        await prepare({agent, agentsRoot: rootA, remote})
    }

    for (const copy of copies) {
        await fs.cp(path.join(rootA, agent.id), path.join(copy, agent.id), {recursive: true, verbatimSymlinks: true})
    }

    return {agent, rootA}
}

const outcomeOf = promise => promise.then(() => 'converged', error => error.code ?? error.name);

for (const harnessType of PREPARED_HARNESS_TYPES) {
    for (const remote of [false, true]) {
        // A local-only stdio Codex seat can re-render its receipt-owned home instructions without an old-root hint.
        const requiresPreviousRoot = !(harnessType.startsWith('codex') && !remote);
        const label                = `${harnessType} seat (${remote ? 'remote' : 'local-only stdio'} MCP)`;

        test(`a copied ${label} converges at its new root when told the previous one, and only then`, async () => {
            const
                rootB          = path.join(root, 'B'),
                rootUntold     = path.join(root, 'untold'),
                {agent, rootA} = await preparedAndCopied({harnessType, remote, copies: [rootB, rootUntold]});

            const memoryBefore = harnessType.startsWith('codex')
                ? await fs.readFile(path.join(rootB, agent.id, 'memory', 'MEMORY.md'))
                : null;

            expect(await outcomeOf(prepare({agent, agentsRoot: rootUntold, remote})), 'untold, a pinned old path is still a divergence').toBe(requiresPreviousRoot ? 'FLEET_WORKSPACE_DIVERGENT' : 'converged');

            const first = await prepare({agent, agentsRoot: rootB, remote, previousInstanceRoot: rootA});

            expect(first.instanceHome.startsWith(path.join(rootB, agent.id) + path.sep)).toBe(true);
            expect(await filesNaming(path.join(rootB, agent.id), rootA), 'no Fleet-owned file names the old root').toEqual([]);
            expect(first.artifacts.some(artifact => artifact.status === 'UPDATED'), 'the move is reported as Fleet moving its own files').toBe(true);

            const second = await prepare({agent, agentsRoot: rootB, remote, previousInstanceRoot: rootA});

            expect(second.artifacts.filter(artifact => artifact.status !== 'MATCH'), 'a second Start converges as a match').toEqual([]);

            if (memoryBefore) {
                expect(await fs.readFile(path.join(rootB, agent.id, 'memory', 'MEMORY.md'))).toEqual(memoryBefore);
                expect(await fs.readFile(path.join(rootA, agent.id, 'memory', 'MEMORY.md'))).toEqual(memoryBefore)
            }
        });

        test(`a copied ${label} whose pinned file names neither home still refuses when told the previous root`, async () => {
            const
                rootB          = path.join(root, 'B'),
                {agent, rootA} = await preparedAndCopied({harnessType, remote, copies: [rootB]}),
                [edited]       = await filesNaming(path.join(rootB, agent.id), rootA),
                editedPath     = path.join(rootB, agent.id, edited);

            await fs.writeFile(editedPath, (await fs.readFile(editedPath, 'utf8')).replaceAll(rootA, path.join(root, 'elsewhere')));

            expect(await outcomeOf(prepare({agent, agentsRoot: rootB, remote, previousInstanceRoot: rootA})), edited).toBe('FLEET_WORKSPACE_DIVERGENT')
        })
    }
}

for (const harnessType of PREPARED_HARNESS_TYPES) {
    for (const remote of [false, true]) {
        const label = `${harnessType} seat (${remote ? 'remote' : 'local-only stdio'} MCP)`;

        test(`a ${label} renamed in place converges under its new id when told the previous one, and only then (#1173)`, async () => {
            const
                {agent, rootA} = await preparedAndCopied({harnessType, remote, copies: []}),
                oldSeat        = path.join(rootA, agent.id),
                renamed        = {...agent, id: 'seat-b'},
                untold         = {...agent, id: 'seat-c'};

            // a rename copies the seat's folder, its checkout included, under the new id
            for (const {id} of [renamed, untold]) {
                await fs.cp(oldSeat, path.join(rootA, id), {recursive: true, verbatimSymlinks: true})
            }

            expect(await outcomeOf(prepare({agent: untold, agentsRoot: rootA, remote})), 'untold, a rendering under the old id is a hand edit')
                .toBe(harnessType.startsWith('codex') && !remote ? 'converged' : 'FLEET_WORKSPACE_DIVERGENT');

            const first = await prepare({agent: renamed, agentsRoot: rootA, remote, previousInstanceRoot: rootA, previousAgentId: agent.id});

            expect(first.instanceHome.startsWith(path.join(rootA, renamed.id) + path.sep)).toBe(true);
            expect(await filesNaming(path.join(rootA, renamed.id), oldSeat), 'no Fleet-owned file names the old seat folder').toEqual([]);

            const checkout = path.join(rootA, renamed.id, 'neomjs', 'neo');

            if (harnessType.startsWith('claude')) {
                const settings = JSON.parse(await fs.readFile(path.join(checkout, '.claude', 'settings.local.json'), 'utf8'));

                expect(settings.autoMemoryDirectory, 'the memory key rendered under the old id is replaced').toBe(path.join(rootA, renamed.id, 'memory'))
            }

            if (harnessType.startsWith('codex') && remote) {
                const home = path.join(first.instanceHome, ...(harnessType === 'codex-desktop' ? ['codex-home'] : []), 'config.toml');

                expect(parseToml(await fs.readFile(home, 'utf8')).projects, 'the trust block names the renamed checkout').toEqual({[checkout]: {trust_level: 'trusted'}})
            }

            const second = await prepare({agent: renamed, agentsRoot: rootA, remote, previousInstanceRoot: rootA, previousAgentId: agent.id});

            expect(second.artifacts.filter(artifact => artifact.status !== 'MATCH'), 'a second Start converges as a match').toEqual([])
        })
    }
}

for (const [harnessType, file, container] of [['opencode', 'neomjs/neo/opencode.jsonc', 'mcp'], ['kimi-code', 'neomjs/neo/.kimi-code/mcp.json', 'mcpServers']]) {
    test(`an operator's own ${harnessType} MCP entry stays as written, even when it copies a Fleet entry line for line`, async () => {
        const
            rootB          = path.join(root, 'B'),
            {agent, rootA} = await preparedAndCopied({harnessType, remote: false, copies: [rootB]}),
            filePath       = path.join(rootB, agent.id, file),
            source         = await fs.readFile(filePath, 'utf8'),
            fleetEntry     = source.match(new RegExp(`\\n( +)"neo-mjs-neural-link": \\{[\\s\\S]*?\\n\\1\\}`))[0],
            operatorEntry  = fleetEntry.replace('"neo-mjs-neural-link"', '"operator-custom"');

        // the operator's entry sits first in the container, a byte copy of the Fleet's under another name
        await fs.writeFile(filePath, source.replace(`"${container}": {`, `"${container}": {${operatorEntry},`));

        await prepare({agent, agentsRoot: rootB, remote: false, previousInstanceRoot: rootA});

        const relocated = await fs.readFile(filePath, 'utf8');

        expect(relocated, 'the operator entry is byte-identical').toContain(operatorEntry);
        expect(relocated.match(new RegExp(`\\n( +)"neo-mjs-neural-link": \\{[\\s\\S]*?\\n\\1\\}`))[0], 'the Fleet entry moved').not.toContain(rootA)
    })
}

test('a destination checkout the operator distrusts in Codex refuses the moved trust block, and the file stays as it was', async () => {
    const
        rootB          = path.join(root, 'B'),
        {agent, rootA} = await preparedAndCopied({harnessType: 'codex-desktop', remote: true, copies: [rootB]}),
        homeConfig     = path.join(rootB, agent.id, 'harness', 'codex-desktop', 'codex-home', 'config.toml'),
        distrust       = `${await fs.readFile(homeConfig, 'utf8')}\n[projects.${JSON.stringify(path.join(rootB, agent.id, 'neomjs', 'neo'))}]\ntrust_level = "untrusted"\n`;

    await fs.writeFile(homeConfig, distrust);

    expect(await outcomeOf(prepare({agent, agentsRoot: rootB, remote: true, previousInstanceRoot: rootA}))).toBe('FLEET_WORKSPACE_DIVERGENT');
    expect(await fs.readFile(homeConfig, 'utf8')).toBe(distrust)
});

test('a moved Codex trust block leaves one valid table for the new checkout', async () => {
    const
        rootB          = path.join(root, 'B'),
        {agent, rootA} = await preparedAndCopied({harnessType: 'codex', remote: true, copies: [rootB]});

    await prepare({agent, agentsRoot: rootB, remote: true, previousInstanceRoot: rootA});

    const projects = parseToml(await fs.readFile(path.join(rootB, agent.id, 'harness', 'codex', 'config.toml'), 'utf8')).projects;

    expect(projects).toEqual({[path.join(rootB, agent.id, 'neomjs', 'neo')]: {trust_level: 'trusted'}})
});

test('antigravity prepares no workspace, so a relocation has nothing to converge', async () => {
    const
        agent = {id: 'seat-a', githubUsername: 'shared-login', harnessType: 'antigravity', mcpServers: null},
        err   = await prepare({agent, agentsRoot: path.join(root, 'A'), remote: true}).catch(error => error);

    expect(err.code).toBe('FLEET_WORKSPACE_UNSUPPORTED');
    expect(err.message).toContain('Antigravity requires a measured installed app')
});

test('a previous root equal to this one is no relocation, and a relative one is refused', async () => {
    const
        agent = {id: 'seat-a', githubUsername: 'shared-login', harnessType: 'claude-code', mcpServers: LOCAL_STDIO_MCP},
        rootA = path.join(root, 'A');

    await prepare({agent, agentsRoot: rootA, remote: false});

    expect(await outcomeOf(prepare({agent, agentsRoot: rootA, remote: false, previousInstanceRoot: rootA}))).toBe('converged');
    expect(await outcomeOf(prepare({agent, agentsRoot: rootA, remote: false, previousInstanceRoot: 'relative/A'}))).toBe('FLEET_WORKSPACE_PREPARATION_FAILED')
});
