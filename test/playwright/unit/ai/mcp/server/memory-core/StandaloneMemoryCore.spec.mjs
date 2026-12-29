import {setup}                        from '../../../../../setup.mjs';

setup();

import {test, expect}                  from '@playwright/test';
import * as acorn                      from 'acorn';
import {Client}                        from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport}          from '@modelcontextprotocol/sdk/client/stdio.js';
import {InitializeRequestParamsSchema} from '@modelcontextprotocol/sdk/types.js';
import {execFileSync, spawn}           from 'node:child_process';
import fs                              from 'node:fs';
import os                              from 'node:os';
import path                            from 'node:path';
import {fileURLToPath}                 from 'node:url';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager                 from 'neo.mjs/src/manager/Instance.mjs';
import {derivePlaneMemberPaths}        from '../../../../../../../ai/planeConfig.mjs';
import {appendWalMemory}               from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import StandaloneSqliteIndex           from '../../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {
    normalizeGitRemoteOrigin,
    resolveStandaloneWorkspaceKey
}                                     from '../../../../../../../ai/services/memory-core/helpers/standaloneWorkspaceKey.mjs';
import {
    DEFAULT_STANDALONE_PLANE_ID,
    launch,
    parseStandaloneArgs,
    standalonePlacement
}                                     from '../../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import * as standaloneConfigModule     from '../../../../../../../ai/mcp/server/memory-core/standaloneConfigBase.mjs';
import StandaloneConfigBase, {
    STANDALONE_PLANE_MEMBER_PATHS,
    createStandaloneConfig,
    defaultStandaloneDataRoot
}                                     from '../../../../../../../ai/mcp/server/memory-core/standaloneConfigBase.mjs';
import StandaloneServer from '../../../../../../../ai/mcp/server/memory-core/standaloneServer.mjs';
import {
    STANDALONE_APPROVED_TOOLS,
    createStandaloneToolService,
    normalizeStandaloneHarnessName
}                         from '../../../../../../../ai/mcp/server/memory-core/standaloneToolService.mjs';

void core;
void InstanceManager;

const STANDALONE_BIN = fileURLToPath(
    new URL('../../../../../../../ai/mcp/server/memory-core/standalone.mjs', import.meta.url)
);
const REPO_ROOT     = path.resolve(path.dirname(STANDALONE_BIN), '../../../..');
const ADR_0019_PATH = path.join(REPO_ROOT, 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md');

/**
 * @summary Creates a temporary test directory removed by the caller's cleanup block.
 * @param {String} prefix Directory prefix.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @summary Walks static and literal dynamic ESM imports recursively within `ai/` to collect bare package and file specifiers.
 * @param {String[]} entryFiles Absolute entry file paths.
 * @returns {{bareSpecifiers: Set<String>, visitedFiles: Set<String>}}
 */
function collectTransitiveImportClosure(entryFiles) {
    const visitedFiles   = new Set();
    const bareSpecifiers = new Set();
    const queue          = entryFiles.map(item => path.resolve(item));

    const recordSpecifier = (fromFile, specifier) => {
        if (typeof specifier !== 'string' || !specifier) {
            return;
        }
        if (specifier.startsWith('.')) {
            const candidate = path.resolve(path.dirname(fromFile), specifier);
            if (fs.existsSync(candidate) && !visitedFiles.has(candidate)) {
                queue.push(candidate);
            }
            return;
        }
        bareSpecifiers.add(specifier);
    };

    const walkAst = (node, fromFile) => {
        if (!node || typeof node !== 'object') {
            return;
        }
        if (
            (node.type === 'ImportDeclaration' ||
                node.type === 'ExportNamedDeclaration' ||
                node.type === 'ExportAllDeclaration') &&
            node.source?.type === 'Literal'
        ) {
            recordSpecifier(fromFile, node.source.value);
        } else if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
            recordSpecifier(fromFile, node.source.value);
        }

        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'start' || key === 'end') {
                continue;
            }
            if (Array.isArray(value)) {
                value.forEach(child => walkAst(child, fromFile));
            } else if (value && typeof value === 'object') {
                walkAst(value, fromFile);
            }
        }
    };

    while (queue.length > 0) {
        const current = queue.shift();
        if (visitedFiles.has(current) || !current.endsWith('.mjs') || !fs.existsSync(current)) {
            continue;
        }
        visitedFiles.add(current);
        const source = fs.readFileSync(current, 'utf8');
        const ast    = acorn.parse(source, {
            allowHashBang: true,
            ecmaVersion  : 'latest',
            sourceType   : 'module'
        });
        walkAst(ast, current);
    }

    return {bareSpecifiers, visitedFiles};
}

/**
 * @summary Connects a real MCP SDK `Client` to `standalone.mjs` over stdio against an isolated temp plane root.
 * @param {Object} options
 * @param {String} options.dataRoot Isolated plane data root.
 * @param {String} [options.workspace='test-org/standalone-app'] Explicit workspace slug or path.
 * @param {String} [options.sessionId] Optional default session ID.
 * @param {{name: String, version: String}} [options.clientInfo] MCP client identity sent during `initialize`.
 * @returns {Promise<{client: Client, close: Function, transport: StdioClientTransport}>}
 */
async function connectStandaloneStdioClient({
    dataRoot,
    workspace  = 'test-org/standalone-app',
    sessionId,
    clientInfo = {name: 'standalone-memory-core-spec-client', version: '1.0.0'}
}) {
    const cliArgs = [STANDALONE_BIN, '--data-root', dataRoot, '--workspace', workspace];
    if (sessionId) {
        cliArgs.push('--session-id', sessionId);
    }

    const transport = new StdioClientTransport({
        command: process.execPath,
        args   : cliArgs,
        cwd    : REPO_ROOT,
        stderr : 'pipe'
    });

    const client = new Client(clientInfo);

    await client.connect(transport);

    return {
        client,
        transport,
        async close() {
            await client.close();
        }
    };
}

test.describe('Standalone Memory Core MCP Server', () => {
    test('AC-1: standaloneConfigBase derives exact 3 plane members without Tier-1 inheritance, boots coherently, fails closed on partial relocation, and records ADR 0019 §10.7', async () => {
        const derivedPaths = derivePlaneMemberPaths({
            descriptorData: StandaloneConfigBase.config.data,
            anchor        : defaultStandaloneDataRoot
        });

        expect(derivedPaths).toEqual([...STANDALONE_PLANE_MEMBER_PATHS]);
        expect(new Set(derivedPaths)).toEqual(new Set(['memoryWal.dirProd', 'standaloneIndexPath', 'logPath']));

        const rawProvider = Neo.create(StandaloneConfigBase);
        try {
            expect(rawProvider.getParent()).toBeNull();
        } finally {
            rawProvider.destroy();
        }

        const tempRoot         = makeTempDir('mc-standalone-ac1-');
        const badTarget        = makeTempDir('mc-standalone-partial-');
        const secondTempHome   = makeTempDir('mc-standalone-fake-home-');
        const serveHome        = makeTempDir('mc-standalone-serve-home-');
        const foreignPlaneRoot = makeTempDir('mc-standalone-foreign-plane-');
        const badTransportCfg  = path.join(tempRoot, 'bad-transport.json');

        try {
            // RA-4a: DEFAULT_STANDALONE_PLANE_ID is exported from standalone.mjs only; config leaf defaults derive from standalonePlacement.
            expect('DEFAULT_STANDALONE_PLANE_ID' in standaloneConfigModule).toBe(false);
            const canonicalPlacement = standalonePlacement();
            expect(StandaloneConfigBase.config.data.plane.id.default).toBe(canonicalPlacement.NEO_PLANE_ID);
            expect(StandaloneConfigBase.config.data.plane.dataRoot.default).toBe(canonicalPlacement.NEO_PLANE_DATA_ROOT);
            // A durable plane other than the host's canonical one, by construction: pinned, no env.
            expect(StandaloneConfigBase.config.data.plane.standalone.default).toBe(true);
            expect(StandaloneConfigBase.config.data.plane.standalone.env).toBeFalsy();
            expect(StandaloneConfigBase.config.data.memoryWal.dirProd.default).toBe(canonicalPlacement.NEO_MEMORY_WAL_DIR);
            expect(StandaloneConfigBase.config.data.standaloneIndexPath.default).toBe(canonicalPlacement.NEO_MC_STANDALONE_INDEX_PATH);
            expect(StandaloneConfigBase.config.data.logPath.default).toBe(canonicalPlacement.NEO_MC_LOG_PATH);
            expect(StandaloneConfigBase.config.data.transport.env).toBeNull();

            const placement = standalonePlacement({
                homedir  : '/Users/example',
                dataRoot : tempRoot,
                workspace: 'acme/widget'
            });

            expect(placement).toEqual({
                NEO_PLANE_ID                : DEFAULT_STANDALONE_PLANE_ID,
                NEO_PLANE_DATA_ROOT         : path.resolve(tempRoot),
                NEO_MEMORY_WAL_DIR          : path.join(path.resolve(tempRoot), 'wal'),
                NEO_MC_STANDALONE_INDEX_PATH: path.join(path.resolve(tempRoot), 'index.sqlite'),
                NEO_MC_LOG_PATH             : path.join(path.resolve(tempRoot), 'logs'),
                NEO_MC_WORKSPACE            : 'acme/widget'
            });

            // Launcher placement wins over any inherited NEO_PLANE_DATA_ROOT from another deployment.
            const spawnCalls = [];
            launch({
                argv   : ['--workspace', 'acme/widget'],
                env    : {NEO_PLANE_DATA_ROOT: '/foreign/deployment/.neo-ai-data', PATH: '/usr/bin'},
                homedir: tempRoot,
                spawnFn: (cmd, args, opts) => {
                    spawnCalls.push({cmd, args, opts});
                    return {};
                }
            });
            expect(spawnCalls).toHaveLength(1);
            expect(spawnCalls[0].opts.env.NEO_PLANE_DATA_ROOT).toBe(path.join(tempRoot, '.neo-ai', 'memory-core'));
            expect(spawnCalls[0].opts.env.NEO_PLANE_ID).toBe(DEFAULT_STANDALONE_PLANE_ID);

            // Transport stays pinned to 'stdio' even when NEO_TRANSPORT is set in envOverrides.
            const isolatedCfg = createStandaloneConfig({
                envOverrides: {
                    ...placement,
                    NEO_TRANSPORT: 'streamable-http'
                }
            });
            expect(isolatedCfg.transport).toBe('stdio');

            const server = Neo.create(StandaloneServer, {
                aiConfig     : isolatedCfg,
                connectOnBoot: false
            });

            try {
                await server.ready();
                expect(server.getPlaneMembers()).toHaveLength(3);
                expect(fs.existsSync(path.join(tempRoot, 'index.sqlite'))).toBe(true);
                // Shared createLogger writes daily mc-standalone-YYYY-MM-DD.log inside the logPath directory.
                const logFiles = fs.readdirSync(path.join(tempRoot, 'logs'));
                expect(logFiles.some(name => /^mc-standalone-\d{4}-\d{2}-\d{2}\.log$/.test(name))).toBe(true);
            } finally {
                server.destroy();
                isolatedCfg.destroy();
            }

            // Non-stdio transport overlay fails closed at boot.
            fs.writeFileSync(badTransportCfg, JSON.stringify({transport: 'streamable-http'}), 'utf8');
            const badTransportProvider = createStandaloneConfig({envOverrides: placement});
            const badTransportServer   = Neo.create(StandaloneServer, {
                aiConfig     : badTransportProvider,
                configFile   : badTransportCfg,
                connectOnBoot: false
            });
            try {
                await expect(badTransportServer.ready()).rejects.toThrow(/supports only "stdio" transport/);
            } finally {
                badTransportServer.destroy();
                badTransportProvider.destroy();
            }

            // Direct `--serve` entry path beats inherited foreign NEO_PLANE_DATA_ROOT / NEO_MEMORY_WAL_DIR / NEO_TRANSPORT.
            const foreignWalDir  = path.join(foreignPlaneRoot, 'memory-wal');
            const foreignLogDir  = path.join(foreignPlaneRoot, 'logs');
            const serveTransport = new StdioClientTransport({
                command: process.execPath,
                args   : [STANDALONE_BIN, '--serve', '--workspace', 'probe/ws'],
                cwd    : REPO_ROOT,
                stderr : 'pipe',
                env    : {
                    ...process.env,
                    HOME               : serveHome,
                    NEO_PLANE_ID       : 'neo-local-canonical',
                    NEO_PLANE_DATA_ROOT: foreignPlaneRoot,
                    NEO_MEMORY_WAL_DIR : foreignWalDir,
                    NEO_MC_LOG_PATH    : foreignLogDir,
                    NEO_TRANSPORT      : 'streamable-http'
                }
            });
            const serveClient = new Client({name: 'standalone-serve-probe', version: '1.0.0'});
            await serveClient.connect(serveTransport);
            try {
                const serveHealth = (await serveClient.callTool({name: 'healthcheck', arguments: {}})).structuredContent;
                expect(serveHealth.plane.id).toBe(DEFAULT_STANDALONE_PLANE_ID);
                expect(serveHealth.plane.dataRoot).toBe(path.join(serveHome, '.neo-ai', 'memory-core'));
                expect(serveHealth.workspace).toBe('probe/ws');

                const serveWrite = await serveClient.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Direct --serve entry path isolation check.',
                        decisionContext: 'Verify standalonePlacement overrides inherited foreign NEO_MEMORY_WAL_DIR.',
                        response       : 'Wrote under standalone root without touching foreign plane.',
                        agent          : 'free-text-agent'
                    }
                });
                expect(serveWrite.isError).toBeFalsy();
            } finally {
                await serveClient.close();
            }
            expect(fs.existsSync(foreignWalDir)).toBe(false);
            expect(fs.existsSync(foreignLogDir)).toBe(false);
            expect(fs.existsSync(path.join(serveHome, '.neo-ai', 'memory-core', 'wal'))).toBe(true);

            // Partial relocation (dataRoot moved to badTarget while standaloneIndexPath stays on its default under secondTempHome —
            // outside badTarget, still resolved === default so assertPlaneMemberCoherence flags it, and never touching real ~/.neo-ai).
            const partialCfg = createStandaloneConfig({
                homedir     : secondTempHome,
                envOverrides: {
                    NEO_PLANE_ID       : DEFAULT_STANDALONE_PLANE_ID,
                    NEO_PLANE_DATA_ROOT: badTarget,
                    NEO_MEMORY_WAL_DIR : path.join(badTarget, 'wal'),
                    NEO_MC_LOG_PATH    : path.join(badTarget, 'logs')
                }
            });
            expect(partialCfg.standaloneIndexPath).toBe(path.join(secondTempHome, '.neo-ai', 'memory-core', 'index.sqlite'));

            const brokenServer = Neo.create(StandaloneServer, {
                aiConfig     : partialCfg,
                connectOnBoot: false
            });

            try {
                await expect(brokenServer.ready()).rejects.toThrow(/assertPlaneMemberCoherence/);
                expect(fs.existsSync(path.join(badTarget, 'logs'))).toBe(false);
                expect(fs.existsSync(path.join(secondTempHome, '.neo-ai'))).toBe(false);
            } finally {
                brokenServer.destroy();
                partialCfg.destroy();
            }

            const adrText = fs.readFileSync(ADR_0019_PATH, 'utf8');
            expect(adrText).toContain('Standalone Memory Core package (`npx`; its `bin` is `ai/mcp/server/memory-core/standalone.mjs`)');
            expect(adrText).toContain('neo-standalone-memory-core');
            expect(adrText).toContain('NEO_MC_STANDALONE_INDEX_PATH');
        } finally {
            fs.rmSync(tempRoot, {recursive: true, force: true});
            fs.rmSync(badTarget, {recursive: true, force: true});
            fs.rmSync(secondTempHome, {recursive: true, force: true});
            fs.rmSync(serveHome, {recursive: true, force: true});
            fs.rmSync(foreignPlaneRoot, {recursive: true, force: true});
        }
    });

    test('AC-2: standaloneWorkspaceKey follows explicit-slug -> git-remote -> git-toplevel -> cwd and healthcheck reports plane, workspace, and storage gauges', async () => {
        expect(normalizeGitRemoteOrigin('git@github.com:NeoMJS/Neo.git')).toBe('github.com/neomjs/neo');
        expect(normalizeGitRemoteOrigin('https://user:secret-token@github.com/NeoMJS/Neo.git/')).toBe('github.com/neomjs/neo');
        expect(normalizeGitRemoteOrigin('ssh://git@github.com:22/NeoMJS/Neo.git')).toBe('github.com/neomjs/neo');
        expect(normalizeGitRemoteOrigin('https://gitlab.example.org:8443/Group/Sub/Repo.git')).toBe('gitlab.example.org:8443/group/sub/repo');

        const tempDir     = makeTempDir('mc-standalone-ws-');
        const realTempDir = fs.realpathSync(tempDir);

        try {
            // 1. explicit-slug wins over git-remote
            const slugResult = resolveStandaloneWorkspaceKey({
                explicitWorkspace: 'custom-team/service-a',
                cwd              : tempDir,
                execGit          : () => 'git@github.com:NeoMJS/Neo.git'
            });
            expect(slugResult).toEqual({
                workspace      : 'custom-team/service-a',
                workspaceSource: 'explicit-slug'
            });

            // 2. git-remote wins when explicitWorkspace is omitted or is a filesystem path ('.')
            const remoteFromDot = resolveStandaloneWorkspaceKey({
                explicitWorkspace: '.',
                cwd              : tempDir,
                execGit          : args => args.includes('get-url') ? 'https://tok@github.com/NeoMJS/Neo-Agent-Brain.git/' : null
            });
            expect(remoteFromDot).toEqual({
                workspace      : 'github.com/neomjs/neo-agent-brain',
                workspaceSource: 'git-remote'
            });

            // 3. git-toplevel wins when origin remote is absent
            const topLevelResult = resolveStandaloneWorkspaceKey({
                cwd    : tempDir,
                execGit: args => args.includes('--show-toplevel') ? tempDir : null
            });
            expect(topLevelResult).toEqual({
                workspace      : realTempDir,
                workspaceSource: 'git-toplevel'
            });

            // 4. cwd fallback outside git
            const cwdResult = resolveStandaloneWorkspaceKey({
                cwd    : tempDir,
                execGit: () => null
            });
            expect(cwdResult).toEqual({
                workspace      : realTempDir,
                workspaceSource: 'cwd'
            });

            // Verify healthcheck payload contract on StandaloneServer
            const dataRoot = makeTempDir('mc-standalone-hc-');
            const cfg      = createStandaloneConfig({
                envOverrides: standalonePlacement({dataRoot})
            });
            const server = Neo.create(StandaloneServer, {
                aiConfig     : cfg,
                connectOnBoot: false,
                cwd          : tempDir,
                execGit      : args => args.includes('get-url') ? 'git@github.com:NeoMJS/Neo.git' : null
            });

            try {
                await server.ready();
                const health = await server.getToolService().callTool('healthcheck', {});

                expect(health.status).toBe('healthy');
                expect(health.mode).toBe('standalone');
                expect(health.plane).toEqual({
                    id      : DEFAULT_STANDALONE_PLANE_ID,
                    dataRoot: path.resolve(dataRoot)
                });
                expect(health.workspace).toBe('github.com/neomjs/neo');
                expect(health.workspaceSource).toBe('git-remote');
                expect(health.storage).toEqual({
                    walBytes       : 0,
                    indexBytes     : expect.any(Number),
                    memoryCount    : 0,
                    retentionPolicy: 'none-v1'
                });
                expect(health.storage.indexBytes).toBeGreaterThan(0);
            } finally {
                server.destroy();
                cfg.destroy();
                fs.rmSync(dataRoot, {recursive: true, force: true});
            }
        } finally {
            fs.rmSync(tempDir, {recursive: true, force: true});
        }
    });

    test('AC-3: stdio MCP surface exposes exact 7 tools, fails closed on non-profile tools, emits workflow instructions, and imports zero heavy dependencies', async () => {
        const entryFiles = [
            STANDALONE_BIN,
            path.join(REPO_ROOT, 'ai/mcp/server/memory-core/standaloneServer.mjs'),
            path.join(REPO_ROOT, 'ai/mcp/server/memory-core/standaloneToolService.mjs'),
            path.join(REPO_ROOT, 'ai/mcp/server/memory-core/standaloneConfigBase.mjs'),
            path.join(REPO_ROOT, 'ai/services/memory-core/helpers/standaloneSqliteIndex.mjs'),
            path.join(REPO_ROOT, 'ai/services/memory-core/helpers/standaloneWorkspaceKey.mjs')
        ];

        const {bareSpecifiers, visitedFiles} = collectTransitiveImportClosure(entryFiles);
        const visitedBasenames               = [...visitedFiles].map(file => path.basename(file));

        expect(bareSpecifiers.has('better-sqlite3')).toBe(false);
        expect(bareSpecifiers.has('chromadb')).toBe(false);
        expect(visitedBasenames).not.toContain('GraphService.mjs');
        expect(visitedBasenames).not.toContain('MemoryService.mjs');
        expect(visitedBasenames).not.toContain('SessionService.mjs');
        expect(visitedBasenames).not.toContain('ChromaManager.mjs');

        expect(parseStandaloneArgs([
            '--serve',
            '--workspace', 'org/repo',
            '--data-root=/tmp/mc',
            '--session-id', 'sess-42',
            '--config=/tmp/custom.json',
            '--debug'
        ])).toMatchObject({
            configFile: '/tmp/custom.json',
            dataRoot  : '/tmp/mc',
            debug     : true,
            mode      : 'serve',
            sessionId : 'sess-42',
            workspace : 'org/repo'
        });

        const helpOut = execFileSync(process.execPath, [STANDALONE_BIN, '--help'], {encoding: 'utf8'});
        expect(helpOut).toContain('Usage: neo-memory-core');
        expect(helpOut).toContain('--data-root');

        const dataRoot = makeTempDir('mc-standalone-stdio-ac3-');
        const session  = await connectStandaloneStdioClient({
            dataRoot,
            workspace: 'acme/standalone-suite'
        });

        try {
            const instructions = session.client.getInstructions() || '';
            expect(instructions).toContain('query_recent_turns');
            expect(instructions).toContain('add_memory');

            const listed    = await session.client.listTools();
            const toolNames = listed.tools.map(tool => tool.name);

            expect(toolNames).toHaveLength(7);
            expect(toolNames).toEqual([...STANDALONE_APPROVED_TOOLS]);

            for (const forbiddenTool of ['query_summaries', 'list_messages', 'delete_message']) {
                const denied = await session.client.callTool({
                    name     : forbiddenTool,
                    arguments: {}
                });
                expect(denied.isError).toBe(true);
                expect(denied.structuredContent?.code).toBe('POLICY_REFUSED');
            }

            const handbookAllowed = await session.client.callTool({
                name     : 'get_mcp_tool_handbook',
                arguments: {toolId: 'query_raw_memories'}
            });
            expect(handbookAllowed.isError).toBeFalsy();
            expect(handbookAllowed.structuredContent?.found).toBe(true);
            expect(handbookAllowed.structuredContent?.inputSchema?.properties?.workspace?.type).toBe('string');

            const handbookDenied = await session.client.callTool({
                name     : 'get_mcp_tool_handbook',
                arguments: {toolId: 'delete_message'}
            });
            expect(handbookDenied.structuredContent?.found).toBe(false);
            expect(handbookDenied.structuredContent?.code).toBe('POLICY_REFUSED');
        } finally {
            await session.close();
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-4: persists unmarked canonical WAL across stdio sessions, serves FTS5 BM25 recall without distance/compositeScore, isolates workspaces, catches up concurrent WAL appends via byte watermark, and rebuilds deleted index.sqlite losslessly', async () => {
        const dataRoot  = makeTempDir('mc-standalone-ac4-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');

        try {
            // Session 1: write two episodic memories in workspace-alpha over real stdio MCP.
            const session1 = await connectStandaloneStdioClient({
                dataRoot,
                workspace: 'org/workspace-alpha',
                sessionId: 'session-alpha-1'
            });

            let firstWriteReceipt;
            try {
                const res1 = await session1.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Configure standalone SQLite FTS5 lexical memory index over canonical WAL segments.',
                        decisionContext: 'Selected node:sqlite DatabaseSync with WAL journal mode and unicode61 FTS5 tokenizer for ADR-0019 §10.7 compliance.',
                        response       : 'Implemented byte-watermark sync and verified zero Chroma or native C++ addon dependencies.',
                        agent          : 'codex-cli',
                        model          : 'gpt-5',
                        amountToolCalls: 4,
                        toolsUsed      : ['read_file', 'write_file']
                    }
                });
                expect(res1.isError).toBeFalsy();
                firstWriteReceipt = res1.structuredContent;
                expect(firstWriteReceipt.persisted).toBe(true);
                expect(firstWriteReceipt.sessionId).toBe('session-alpha-1');
                expect(firstWriteReceipt.workspace).toBe('org/workspace-alpha');

                const res2 = await session1.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Verify deterministic git remote workspace normalization.',
                        decisionContext: 'Normalized SSH and HTTPS origin URLs identically to lowercase host/owner/repo.',
                        response       : 'Added precedence chain explicit-slug -> git-remote -> git-toplevel -> cwd.'
                    }
                });
                expect(res2.isError).toBeFalsy();
            } finally {
                await session1.close();
            }

            // Inspect WAL directory: canonical wal-YYYY-MM-DD.jsonl present; .embedded.jsonl and .graph.jsonl strictly absent!
            const walEntries = fs.readdirSync(walDir);
            const walFiles   = walEntries.filter(name => /^wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
            expect(walFiles.length).toBeGreaterThanOrEqual(1);
            expect(walEntries.some(name => name.endsWith('.embedded.jsonl'))).toBe(false);
            expect(walEntries.some(name => name.endsWith('.graph.jsonl'))).toBe(false);

            const walLines = fs.readFileSync(path.join(walDir, walFiles[0]), 'utf8').trim().split('\n').map(line => JSON.parse(line));
            expect(walLines).toHaveLength(2);
            expect(walLines[0].workspace).toBe('org/workspace-alpha');
            expect(walLines[0].workspaceSource).toBe('explicit-slug');
            expect(walLines[0].graphProjectionVersion).toBe(1);
            // Keep metadata.agent for display, omit unverified agentIdentity until promotion's rostered --owner stamps it.
            expect(walLines[0].metadata.agent).toBe('codex-cli');
            expect('agentIdentity' in walLines[0]).toBe(false);
            expect('agentIdentity' in (walLines[0].graphProjection?.memoryProperties || {})).toBe(false);

            // Write one memory in a second workspace ('org/workspace-beta') to verify default workspace isolation.
            const sessionBeta = await connectStandaloneStdioClient({
                dataRoot,
                workspace: 'org/workspace-beta',
                sessionId: 'session-beta-1'
            });
            try {
                await sessionBeta.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Unrelated beta workspace deployment note.',
                        decisionContext: 'Scoped strictly to workspace-beta.',
                        response       : 'Should never leak into workspace-alpha default queries.'
                    }
                });
            } finally {
                await sessionBeta.close();
            }

            // Session 2: reconnect in workspace-alpha and verify cross-session recall + live concurrent WAL catch-up.
            const session2 = await connectStandaloneStdioClient({
                dataRoot,
                workspace: 'org/workspace-alpha',
                sessionId: 'session-alpha-2'
            });

            try {
                const recentSummary = (await session2.client.callTool({
                    name     : 'query_recent_turns',
                    arguments: {limit: 10, detail: 'summary'}
                })).structuredContent;

                expect(recentSummary.count).toBe(2);
                expect(recentSummary.summaryFallback).toBe(true);
                expect(recentSummary.turns[0].summaryFallback).toBe(true);
                expect(recentSummary.turns[0].summary.length).toBeGreaterThan(10);
                expect(recentSummary.turns.every(turn => turn.workspace === 'org/workspace-alpha')).toBe(true);

                // Opt-in cross-workspace recall with workspace: '*'
                const recentAll = (await session2.client.callTool({
                    name     : 'query_recent_turns',
                    arguments: {workspace: '*', limit: 10, detail: 'full'}
                })).structuredContent;
                expect(recentAll.count).toBe(3);

                // Lexical FTS5 search including punctuation & boolean operator tokens (must never throw FTS5 syntax error!)
                const searchHits = (await session2.client.callTool({
                    name     : 'query_raw_memories',
                    arguments: {
                        query   : 'ADR-0019 §10.7 "unicode61" wal:segments? AND NOT broken (v1)',
                        nResults: 5,
                        detail  : 'full'
                    }
                })).structuredContent;

                expect(searchHits.retrievalMode).toBe('lexical-fts5');
                expect(searchHits.count).toBeGreaterThanOrEqual(1);
                const topHit = searchHits.results[0];
                expect(topHit.id).toBe(firstWriteReceipt.id);
                expect(typeof topHit.bm25Score).toBe('number');
                expect(topHit.lexicalRankScore).toBeGreaterThan(0);
                expect(topHit.lexicalRankScore).toBeLessThanOrEqual(1);
                expect(topHit.summaryFallback).toBe(true);
                expect('distance' in topHit).toBe(false);
                expect('compositeScore' in topHit).toBe(false);

                // lexicalRankScore (|bm25| / (1 + |bm25|)) rises with relevance and never rises down the ranked list.
                const sessionRank = await connectStandaloneStdioClient({
                    dataRoot,
                    workspace: 'org/workspace-rank',
                    sessionId: 'session-rank-1'
                });
                try {
                    await sessionRank.client.callTool({
                        name     : 'add_memory',
                        arguments: {
                            prompt         : 'Weak mention of quaternionic in a long unrelated maintenance log entry with many filler words.',
                            decisionContext: 'Routine filesystem cleanup across alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima.',
                            response       : 'Completed routine archival sweep across mike november oscar papa quebec romeo sierra tango uniform victor whiskey.'
                        }
                    });
                    await sessionRank.client.callTool({
                        name     : 'add_memory',
                        arguments: {
                            prompt         : 'Medium quaternionic algebra notes for camera rotation interpolation.',
                            decisionContext: 'Compared Euler gimbal lock against quaternionic slerp normalization across viewport frames.',
                            response       : 'Verified unit norm preservation under repeated frame composition.'
                        }
                    });
                    await sessionRank.client.callTool({
                        name     : 'add_memory',
                        arguments: {
                            prompt         : 'Quaternionic rotor derivation: quaternionic multiplication and quaternionic conjugate.',
                            decisionContext: 'Quaternionic basis products stabilize quaternionic orientation updates.',
                            response       : 'Shipped quaternionic slerp kernel.'
                        }
                    });

                    const ranked = (await sessionRank.client.callTool({
                        name     : 'query_raw_memories',
                        arguments: {query: 'quaternionic', nResults: 10}
                    })).structuredContent;

                    expect(ranked.count).toBe(3);
                    expect(ranked.results[0].lexicalRankScore).toBeGreaterThan(ranked.results[2].lexicalRankScore);
                    for (let i = 0; i < ranked.results.length - 1; i++) {
                        expect(ranked.results[i].bm25Score).toBeLessThanOrEqual(ranked.results[i + 1].bm25Score);
                        expect(ranked.results[i].lexicalRankScore).toBeGreaterThanOrEqual(ranked.results[i + 1].lexicalRankScore);
                    }
                } finally {
                    await sessionRank.close();
                }

                // Punctuation-only query with zero alphanumeric tokens returns empty array cleanly
                const emptySearch = (await session2.client.callTool({
                    name     : 'query_raw_memories',
                    arguments: {query: '::: ??? --- "/"'}
                })).structuredContent;
                expect(emptySearch.count).toBe(0);
                expect(emptySearch.results).toEqual([]);

                // Chronological session recall
                const sessionRecall = (await session2.client.callTool({
                    name     : 'get_session_memories',
                    arguments: {sessionId: 'session-alpha-1'}
                })).structuredContent;
                expect(sessionRecall.count).toBe(2);
                expect(sessionRecall.memories[0].id).toBe(firstWriteReceipt.id);

                // Live concurrent WAL append while Session 2 is ALREADY open (no restart!):
                await appendWalMemory({
                    id             : 'concurrent-external-wal-1',
                    timestamp      : Date.now() + 50,
                    workspace      : 'org/workspace-alpha',
                    workspaceSource: 'explicit-slug',
                    metadata       : {
                        prompt         : 'Concurrent external harness wrote hotfix quorum telemetry.',
                        thought        : 'Appended directly to WAL while Session 2 SQLite handle was open.',
                        response       : 'Caught up incrementally via stat.size byte watermark.',
                        sessionId      : 'session-external-live',
                        type           : 'agent-interaction',
                        workspace      : 'org/workspace-alpha',
                        workspaceSource: 'explicit-slug'
                    },
                    document              : 'Concurrent external harness wrote hotfix quorum telemetry.',
                    graphProjectionVersion: 1
                }, {
                    dir    : walDir,
                    planeId: DEFAULT_STANDALONE_PLANE_ID
                });

                const liveSearch = (await session2.client.callTool({
                    name     : 'query_raw_memories',
                    arguments: {query: 'hotfix quorum telemetry'}
                })).structuredContent;
                expect(liveSearch.count).toBe(1);
                expect(liveSearch.results[0].id).toBe('concurrent-external-wal-1');

                const healthAfterLiveAppend = (await session2.client.callTool({
                    name     : 'healthcheck',
                    arguments: {}
                })).structuredContent;
                expect(healthAfterLiveAppend.storage.memoryCount).toBe(7);
                expect(healthAfterLiveAppend.storage.walBytes).toBeGreaterThan(0);
            } finally {
                await session2.close();
            }

            // Inspect index_meta watermarks, then delete index.sqlite (+ -wal/-shm) and verify lossless rebuild from WAL!
            const inspector = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const meta          = inspector.getIndexMeta();
                const latestWalFile = fs.readdirSync(walDir).filter(name => /^wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().at(-1);
                const latestWalSize = fs.statSync(path.join(walDir, latestWalFile)).size;

                expect(meta.latestSegmentKey).toBe(latestWalFile.slice(4, -6));
                expect(Number(meta.latestSegmentBytes)).toBe(latestWalSize);
            } finally {
                inspector.close();
            }

            for (const suffix of ['', '-wal', '-shm']) {
                fs.rmSync(`${indexPath}${suffix}`, {force: true});
            }
            expect(fs.existsSync(indexPath)).toBe(false);

            const rebuiltIndex = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expect(rebuiltIndex.getStorageStats().memoryCount).toBe(7);
                const rebuiltHits = rebuiltIndex.queryRawMemories({
                    query    : 'hotfix quorum telemetry',
                    workspace: 'org/workspace-alpha'
                });
                expect(rebuiltHits.count).toBe(1);
                expect(rebuiltHits.results[0].id).toBe('concurrent-external-wal-1');

                // Partial trailing JSONL write without newline must NOT advance watermark until completed with '\n'
                const latestWalFile = fs.readdirSync(walDir).filter(name => /^wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().at(-1);
                const latestWalPath = path.join(walDir, latestWalFile);
                const preSize       = fs.statSync(latestWalPath).size;
                const partialRecord = JSON.stringify({
                    id             : 'partial-trailing-wal-1',
                    timestamp      : Date.now() + 100,
                    workspace      : 'org/workspace-alpha',
                    workspaceSource: 'explicit-slug',
                    metadata       : {
                        prompt   : 'Partial trailing atomic line test.',
                        thought  : 'Buffered before newline arrives.',
                        response : 'Indexed only once newline completes the JSONL record.',
                        sessionId: 'session-partial'
                    }
                });

                fs.appendFileSync(latestWalPath, partialRecord, 'utf8');
                expect(rebuiltIndex.getStorageStats().memoryCount).toBe(7);
                expect(Number(rebuiltIndex.getIndexMeta().latestSegmentBytes)).toBe(preSize);

                fs.appendFileSync(latestWalPath, '\n', 'utf8');
                expect(rebuiltIndex.getStorageStats().memoryCount).toBe(8);
                expect(Number(rebuiltIndex.getIndexMeta().latestSegmentBytes)).toBe(fs.statSync(latestWalPath).size);
            } finally {
                rebuiltIndex.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-5 (#2835): stamps metadata.harness from MCP initialize clientInfo.name on every turn, uses it as agent fallback, preserves explicit agent and unknown client names, and groups cleanly in getExplorerStats()', async () => {
        // 1. Harness normalization matrix: real MCP clientInfo.name values normalize; unknown non-empty names stay verbatim; blanks return null.
        expect(normalizeStandaloneHarnessName('claude-code')).toBe('claude-code');
        expect(normalizeStandaloneHarnessName('codex-mcp-client')).toBe('codex');
        expect(normalizeStandaloneHarnessName('antigravity-client')).toBe('antigravity');
        expect(normalizeStandaloneHarnessName('gemini-cli-mcp-client')).toBe('gemini-cli');
        expect(normalizeStandaloneHarnessName('cursor-vscode')).toBe('cursor');
        expect(normalizeStandaloneHarnessName('opencode')).toBe('opencode');
        expect(normalizeStandaloneHarnessName('  custom-ide-harness  ')).toBe('custom-ide-harness');
        expect(normalizeStandaloneHarnessName('   ')).toBeNull();
        expect(normalizeStandaloneHarnessName(null)).toBeNull();

        // 2. Protocol-rejected malformed initialize (missing clientInfo) fails at the MCP SDK schema boundary —
        //    both in schema parsing and over live stdio JSON-RPC.
        const parsedMalformed = InitializeRequestParamsSchema.safeParse({
            protocolVersion: '2025-03-26',
            capabilities   : {}
        });
        expect(parsedMalformed.success).toBe(false);

        const dataRoot = makeTempDir('mc-standalone-ac5-');

        try {
            const malformedResponse = await new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [
                    STANDALONE_BIN,
                    '--data-root', dataRoot,
                    '--workspace', 'org/harness-stamp'
                ], {
                    cwd  : REPO_ROOT,
                    stdio: ['pipe', 'pipe', 'pipe']
                });

                let   stdout = '';
                const timer  = setTimeout(() => {
                    child.kill('SIGKILL');
                    reject(new Error('Timed out waiting for malformed initialize JSON-RPC error response.'));
                }, 15000);

                child.stdout.on('data', chunk => {
                    stdout += chunk.toString('utf8');
                    const newlineIndex = stdout.indexOf('\n');
                    if (newlineIndex !== -1) {
                        clearTimeout(timer);
                        const line = stdout.slice(0, newlineIndex).trim();
                        child.kill('SIGTERM');
                        resolve(JSON.parse(line));
                    }
                });

                child.on('error', err => {
                    clearTimeout(timer);
                    reject(err);
                });

                child.stdin.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id     : 1,
                    method : 'initialize',
                    params : {
                        protocolVersion: '2025-03-26',
                        capabilities   : {}
                    }
                })}\n`);
            });

            expect(malformedResponse.result).toBeUndefined();
            expect(malformedResponse.error?.code).toBe(-32603);
            expect(malformedResponse.error?.message).toMatch(/clientInfo/i);

            // 3. Real stdio MCP clients against the same workspace using actual clientInfo.name values:
            //    - claude-code: omitted agent, blank agent, and explicit agent ('@neo-gemini-julia')
            //    - codex-mcp-client -> 'codex': omitted agent and explicit agent ('assistant')
            //    - antigravity-client -> 'antigravity': omitted agent
            //    - custom-ide-harness -> preserved verbatim: omitted agent
            let claudeOmittedId;
            let claudeBlankId;
            let claudeExplicitId;
            let codexOmittedId;
            let codexExplicitId;
            let antigravityId;
            let customClientId;

            const clientA = await connectStandaloneStdioClient({
                dataRoot,
                workspace : 'org/harness-stamp',
                sessionId : 'session-harness-shared',
                clientInfo: {name: 'claude-code', version: '2.1.212'}
            });

            try {
                const r1 = await clientA.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe alpha omitted agent.',
                        decisionContext: 'Verify handshake clientInfo.name stamps default agent and metadata.harness.',
                        response       : 'Persisted with normalized claude-code stamp.'
                    }
                });
                expect(r1.isError).toBeFalsy();
                claudeOmittedId = r1.structuredContent.id;

                const r2 = await clientA.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe beta blank whitespace agent.',
                        decisionContext: 'Verify blank whitespace agent falls back to handshake clientInfo.',
                        response       : 'Persisted with normalized claude-code stamp.',
                        agent          : '   '
                    }
                });
                expect(r2.isError).toBeFalsy();
                claudeBlankId = r2.structuredContent.id;

                const r3 = await clientA.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe gamma explicit caller agent.',
                        decisionContext: 'Verify explicit agent stays verbatim while metadata.harness records claude-code.',
                        response       : 'Persisted with explicit @neo-gemini-julia agent and claude-code harness.',
                        agent          : '@neo-gemini-julia'
                    }
                });
                expect(r3.isError).toBeFalsy();
                claudeExplicitId = r3.structuredContent.id;
            } finally {
                await clientA.close();
            }

            const clientCodex = await connectStandaloneStdioClient({
                dataRoot,
                workspace : 'org/harness-stamp',
                sessionId : 'session-harness-shared',
                clientInfo: {name: 'codex-mcp-client', version: '0.180.0'}
            });

            try {
                const rc1 = await clientCodex.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe codex omitted agent.',
                        decisionContext: 'Verify codex-mcp-client normalizes to codex.',
                        response       : 'Persisted with codex harness.'
                    }
                });
                expect(rc1.isError).toBeFalsy();
                codexOmittedId = rc1.structuredContent.id;

                const rc2 = await clientCodex.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe codex explicit agent.',
                        decisionContext: 'Verify explicit assistant agent still groups under codex harness.',
                        response       : 'Persisted with assistant agent and codex harness.',
                        agent          : 'assistant'
                    }
                });
                expect(rc2.isError).toBeFalsy();
                codexExplicitId = rc2.structuredContent.id;
            } finally {
                await clientCodex.close();
            }

            const clientAntigravity = await connectStandaloneStdioClient({
                dataRoot,
                workspace : 'org/harness-stamp',
                sessionId : 'session-harness-shared',
                clientInfo: {name: 'antigravity-client', version: '1.0.0'}
            });

            try {
                const ra1 = await clientAntigravity.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe antigravity omitted agent.',
                        decisionContext: 'Verify antigravity-client normalizes to antigravity.',
                        response       : 'Persisted with antigravity harness.'
                    }
                });
                expect(ra1.isError).toBeFalsy();
                antigravityId = ra1.structuredContent.id;
            } finally {
                await clientAntigravity.close();
            }

            const clientB = await connectStandaloneStdioClient({
                dataRoot,
                workspace : 'org/harness-stamp',
                sessionId : 'session-harness-shared',
                clientInfo: {name: 'custom-ide-harness', version: '0.9.4'}
            });

            try {
                const r4 = await clientB.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : 'Harness stamp probe delta unrecognized client name.',
                        decisionContext: 'Verify unrecognized non-empty clientInfo.name is preserved verbatim.',
                        response       : 'Persisted with custom-ide-harness stamp.'
                    }
                });
                expect(r4.isError).toBeFalsy();
                customClientId = r4.structuredContent.id;

                // Readback check 1: query_recent_turns({detail: 'full'}) emits stamped agent; summary omits it.
                const recentSummary = (await clientB.client.callTool({
                    name     : 'query_recent_turns',
                    arguments: {limit: 10, detail: 'summary'}
                })).structuredContent;
                expect(recentSummary.count).toBe(7);
                expect(recentSummary.turns.every(turn => !('agent' in turn))).toBe(true);

                const recentFull = (await clientB.client.callTool({
                    name     : 'query_recent_turns',
                    arguments: {limit: 10, detail: 'full'}
                })).structuredContent;
                const recentById = new Map(recentFull.turns.map(turn => [turn.id, turn]));
                expect(recentById.get(claudeOmittedId)?.agent).toBe('claude-code');
                expect(recentById.get(claudeBlankId)?.agent).toBe('claude-code');
                expect(recentById.get(claudeExplicitId)?.agent).toBe('@neo-gemini-julia');
                expect(recentById.get(codexOmittedId)?.agent).toBe('codex');
                expect(recentById.get(codexExplicitId)?.agent).toBe('assistant');
                expect(recentById.get(antigravityId)?.agent).toBe('antigravity');
                expect(recentById.get(customClientId)?.agent).toBe('custom-ide-harness');

                // Readback check 2: query_raw_memories returns stamped agent and metadata.harness without clientVersion.
                const rawHits = (await clientB.client.callTool({
                    name     : 'query_raw_memories',
                    arguments: {query: 'Harness stamp probe', nResults: 10, detail: 'full'}
                })).structuredContent;
                const rawById = new Map(rawHits.results.map(item => [item.id, item]));
                expect(rawById.get(claudeOmittedId)?.agent).toBe('claude-code');
                expect(rawById.get(claudeOmittedId)?.metadata?.harness).toBe('claude-code');
                expect(rawById.get(claudeOmittedId)?.metadata?.clientVersion).toBeUndefined();
                expect(rawById.get(claudeBlankId)?.agent).toBe('claude-code');
                expect(rawById.get(claudeBlankId)?.metadata?.harness).toBe('claude-code');
                expect(rawById.get(claudeExplicitId)?.agent).toBe('@neo-gemini-julia');
                expect(rawById.get(claudeExplicitId)?.metadata?.harness).toBe('claude-code');
                expect(rawById.get(codexExplicitId)?.agent).toBe('assistant');
                expect(rawById.get(codexExplicitId)?.metadata?.harness).toBe('codex');
                expect(rawById.get(antigravityId)?.agent).toBe('antigravity');
                expect(rawById.get(antigravityId)?.metadata?.harness).toBe('antigravity');
                expect(rawById.get(customClientId)?.agent).toBe('custom-ide-harness');
                expect(rawById.get(customClientId)?.metadata?.harness).toBe('custom-ide-harness');
                expect(rawById.get(customClientId)?.metadata?.clientVersion).toBeUndefined();

                // Readback check 3: get_session_memories returns stamped agent directly.
                const sessionMem = (await clientB.client.callTool({
                    name     : 'get_session_memories',
                    arguments: {sessionId: 'session-harness-shared'}
                })).structuredContent;
                const sessionById = new Map(sessionMem.memories.map(item => [item.id, item]));
                expect(sessionById.get(claudeOmittedId)?.agent).toBe('claude-code');
                expect(sessionById.get(claudeExplicitId)?.agent).toBe('@neo-gemini-julia');
                expect(sessionById.get(claudeExplicitId)?.metadata?.harness).toBe('claude-code');
                expect(sessionById.get(customClientId)?.agent).toBe('custom-ide-harness');
            } finally {
                await clientB.close();
            }

            // Readback check 4: Explorer stats group explicit-agent turns under their handshake harness!
            const explorerIdx = new StandaloneSqliteIndex({
                indexPath: path.join(dataRoot, 'index.sqlite'),
                walDir   : path.join(dataRoot, 'wal')
            });
            try {
                const stats = explorerIdx.getExplorerStats({workspace: 'org/harness-stamp'});
                expect(stats.totalTurns).toBe(7);
                expect(stats.byHarness).toEqual({
                    'antigravity'       : 1,
                    'claude-code'       : 3,
                    'codex'             : 2,
                    'custom-ide-harness': 1
                });
            } finally {
                explorerIdx.close();
            }

            // 4. Direct tool fixture without a captured clientInfo (and with blank clientInfo.name)
            //    exercises the null absent-stamp fallback cleanly without confusing it with malformed initialize.
            const directRoot = makeTempDir('mc-standalone-ac5-direct-');
            const directCfg  = createStandaloneConfig({
                envOverrides: standalonePlacement({dataRoot: directRoot, workspace: 'org/direct-fallback'})
            });
            const directIndex = new StandaloneSqliteIndex({
                indexPath: directCfg.standaloneIndexPath,
                walDir   : directCfg.memoryWal.dirProd
            });
            const noStampFacade = createStandaloneToolService({
                getConfig       : () => directCfg,
                getSqliteIndex  : () => directIndex,
                getWorkspaceInfo: () => ({workspace: 'org/direct-fallback', workspaceSource: 'explicit-slug'}),
                runHealthcheck  : async () => ({status: 'healthy'})
            });
            const blankFacade = createStandaloneToolService({
                getClientInfo   : () => ({name: '   ', version: '1.0.0'}),
                getConfig       : () => directCfg,
                getSqliteIndex  : () => directIndex,
                getWorkspaceInfo: () => ({workspace: 'org/direct-fallback', workspaceSource: 'explicit-slug'}),
                runHealthcheck  : async () => ({status: 'healthy'})
            });

            try {
                const noStampRes = await noStampFacade.callTool('add_memory', {
                    prompt         : 'Direct fixture fallback absent clientInfo.',
                    decisionContext: 'Verify null agent fallback when no handshake stamp exists.',
                    response       : 'Persisted with null agent.',
                    sessionId      : 'session-direct-fallback'
                });
                const blankRes = await blankFacade.callTool('add_memory', {
                    prompt         : 'Direct fixture fallback blank clientInfo name.',
                    decisionContext: 'Verify null agent fallback when clientInfo.name is whitespace.',
                    response       : 'Persisted with null agent.',
                    sessionId      : 'session-direct-fallback'
                });
                const explicitDirectRes = await noStampFacade.callTool('add_memory', {
                    prompt         : 'Direct fixture fallback explicit caller agent.',
                    decisionContext: 'Verify explicit agent survives even without handshake stamp.',
                    response       : 'Persisted with direct-agent.',
                    sessionId      : 'session-direct-fallback',
                    agent          : 'direct-agent'
                });

                const directRecent = await noStampFacade.callTool('query_recent_turns', {
                    limit : 10,
                    detail: 'full'
                });
                const directById = new Map(directRecent.turns.map(turn => [turn.id, turn]));
                expect(directById.get(noStampRes.id)?.agent).toBeNull();
                expect(directById.get(blankRes.id)?.agent).toBeNull();
                expect(directById.get(explicitDirectRes.id)?.agent).toBe('direct-agent');

                const directRaw = await noStampFacade.callTool('query_raw_memories', {
                    query   : 'Direct fixture fallback',
                    nResults: 10,
                    detail  : 'full'
                });
                const directRawById = new Map(directRaw.results.map(item => [item.id, item]));
                expect(directRawById.get(noStampRes.id)?.agent).toBeNull();
                expect(directRawById.get(blankRes.id)?.agent).toBeNull();
                expect(directRawById.get(explicitDirectRes.id)?.agent).toBe('direct-agent');

                const directSession = await noStampFacade.callTool('get_session_memories', {
                    sessionId: 'session-direct-fallback'
                });
                const directSessionById = new Map(directSession.memories.map(item => [item.id, item]));
                expect(directSessionById.get(noStampRes.id)?.agent).toBeNull();
                expect(directSessionById.get(blankRes.id)?.agent).toBeNull();
                expect(directSessionById.get(explicitDirectRes.id)?.agent).toBe('direct-agent');
            } finally {
                blankFacade.destroy();
                noStampFacade.destroy();
                directIndex.close();
                directCfg.destroy();
                fs.rmSync(directRoot, {recursive: true, force: true});
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-6: projection redaction matrix across query_raw_memories and query_recent_turns omits private thought/decisionContext on public and summary cells while preserving non-private metadata', async () => {
        const dataRoot       = makeTempDir('mc-standalone-ac6-stdio-');
        const directWalRoot  = makeTempDir('mc-standalone-ac6-wal-');
        const workspace      = 'org/redaction-matrix';
        const sessionId      = 'session-redaction-1';
        const promptAnchor   = 'zephyr-public-prompt-anchor-9182';
        const responseAnchor = 'cobalt-public-response-anchor-4417';
        const canary         = 'CANARY_PRIVATE_DECISION_CONTEXT_7f3c91a0';

        try {
            // (a) Live stdio MCP 8-cell matrix: {query_raw_memories, query_recent_turns} x {summary, full} x {public, private}
            const session = await connectStandaloneStdioClient({
                dataRoot,
                workspace,
                sessionId,
                clientInfo: {name: 'claude-code', version: '2.1.212'}
            });

            try {
                const writeRes = await session.client.callTool({
                    name     : 'add_memory',
                    arguments: {
                        prompt         : `Summarize ${promptAnchor} deployment checklist.`,
                        decisionContext: `Internal reasoning containing ${canary} must never leak into public or summary projections.`,
                        response       : `Completed ${responseAnchor} verification.`,
                        agent          : '@redaction-tester',
                        model          : 'test-model-v1',
                        amountToolCalls: 2,
                        toolsUsed      : ['read_file', 'grep_search'],
                        decisions      : ['Keep non-private metadata intact'],
                        failures       : ['None'],
                        artifacts      : ['ai/services/memory-core/helpers/standaloneSqliteIndex.mjs']
                    }
                });
                expect(writeRes.isError).toBeFalsy();
                const writtenId = writeRes.structuredContent.id;

                const details     = ['summary', 'full'];
                const projections = ['public', 'private'];

                for (const detail of details) {
                    for (const projection of projections) {
                        const rawRes = (await session.client.callTool({
                            name     : 'query_raw_memories',
                            arguments: {
                                query   : promptAnchor,
                                nResults: 5,
                                detail,
                                projection
                            }
                        })).structuredContent;

                        expect(rawRes.count).toBe(1);
                        const rawItem       = rawRes.results[0];
                        const rawSerialized = JSON.stringify(rawRes);
                        expect(rawItem.id).toBe(writtenId);

                        const recentRes = (await session.client.callTool({
                            name     : 'query_recent_turns',
                            arguments: {
                                limit: 5,
                                detail,
                                projection
                            }
                        })).structuredContent;

                        expect(recentRes.count).toBe(1);
                        const recentTurn       = recentRes.turns[0];
                        const recentSerialized = JSON.stringify(recentRes);
                        expect(recentTurn.id).toBe(writtenId);

                        if (detail === 'summary' || projection === 'public') {
                            expect(rawSerialized).not.toContain(canary);
                            expect(recentSerialized).not.toContain(canary);
                            expect('decisionContext' in rawItem).toBe(false);
                            expect('thought' in rawItem).toBe(false);
                            expect('decisionContext' in recentTurn).toBe(false);
                            expect('thought' in recentTurn).toBe(false);

                            if (detail === 'full' && projection === 'public') {
                                expect(rawItem.prompt).toContain(promptAnchor);
                                expect(rawItem.response).toContain(responseAnchor);
                                expect(rawItem.metadata).toBeTruthy();
                                expect('thought' in rawItem.metadata).toBe(false);
                                expect('decisionContext' in rawItem.metadata).toBe(false);
                                expect(rawItem.metadata.workspace).toBe(workspace);
                                expect(rawItem.metadata.sessionId).toBe(sessionId);
                                expect(rawItem.metadata.agent).toBe('@redaction-tester');
                                expect(rawItem.metadata.harness).toBe('claude-code');
                                expect(rawItem.metadata.model).toBe('test-model-v1');
                                expect(rawItem.metadata.prompt).toContain(promptAnchor);
                                expect(rawItem.metadata.response).toContain(responseAnchor);
                                expect(rawItem.metadata.amountToolCalls).toBe(2);
                                expect(rawItem.metadata.decisions).toEqual(['Keep non-private metadata intact']);
                                expect(rawItem.metadata.failures).toEqual(['None']);
                                expect(rawItem.metadata.artifacts).toEqual(['ai/services/memory-core/helpers/standaloneSqliteIndex.mjs']);
                            } else {
                                expect('metadata' in rawItem).toBe(false);
                            }
                        } else {
                            // detail === 'full' && projection === 'private'
                            expect(rawItem.decisionContext).toContain(canary);
                            expect(rawItem.thought).toContain(canary);
                            expect(rawItem.metadata?.thought).toContain(canary);
                            expect(recentTurn.decisionContext).toContain(canary);
                            expect(recentTurn.thought).toContain(canary);
                        }
                    }
                }
            } finally {
                await session.close();
            }

            // (b) Direct WAL record containing BOTH metadata.thought and metadata.decisionContext,
            //     plus non-object/null/array metadata safety checks on StandaloneSqliteIndex#queryRawMemories.
            const walDir        = path.join(directWalRoot, 'wal');
            const indexPath     = path.join(directWalRoot, 'index.sqlite');
            const thoughtCanary = 'CANARY_WAL_THOUGHT_8a11e2b4';
            const contextCanary = 'CANARY_WAL_DECISION_CONTEXT_9d44f0c7';
            const walAnchor     = 'obsidian-dual-alias-anchor-5521';

            await appendWalMemory({
                id             : 'dual-alias-wal-record-1',
                timestamp      : Date.now(),
                workspace,
                workspaceSource: 'explicit-slug',
                metadata       : {
                    prompt         : `Inspect ${walAnchor} dual alias record.`,
                    response       : 'Verified dual alias redaction.',
                    thought        : `Private thought alias ${thoughtCanary}.`,
                    decisionContext: `Private decisionContext alias ${contextCanary}.`,
                    sessionId      : 'session-wal-dual',
                    timestamp      : Date.now(),
                    type           : 'agent-interaction',
                    workspace,
                    workspaceSource: 'explicit-slug',
                    agent          : 'direct-wal-agent',
                    harness        : 'codex',
                    model          : 'gpt-5',
                    amountToolCalls: 3,
                    toolsUsed      : JSON.stringify(['read_file']),
                    decisions      : ['Strip both aliases on public projection']
                },
                document              : `Inspect ${walAnchor} dual alias record.`,
                graphProjectionVersion: 1
            }, {
                dir    : walDir,
                planeId: DEFAULT_STANDALONE_PLANE_ID
            });

            const directIndex = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const publicRes = directIndex.queryRawMemories({
                    query     : walAnchor,
                    workspace,
                    detail    : 'full',
                    projection: 'public'
                });
                expect(publicRes.count).toBe(1);
                const publicItem       = publicRes.results[0];
                const publicSerialized = JSON.stringify(publicRes);

                expect(publicSerialized).not.toContain(thoughtCanary);
                expect(publicSerialized).not.toContain(contextCanary);
                expect('thought' in publicItem).toBe(false);
                expect('decisionContext' in publicItem).toBe(false);
                expect('thought' in publicItem.metadata).toBe(false);
                expect('decisionContext' in publicItem.metadata).toBe(false);
                expect(publicItem.metadata.workspace).toBe(workspace);
                expect(publicItem.metadata.workspaceSource).toBe('explicit-slug');
                expect(publicItem.metadata.sessionId).toBe('session-wal-dual');
                expect(publicItem.metadata.agent).toBe('direct-wal-agent');
                expect(publicItem.metadata.harness).toBe('codex');
                expect(publicItem.metadata.model).toBe('gpt-5');
                expect(publicItem.metadata.prompt).toContain(walAnchor);
                expect(publicItem.metadata.response).toBe('Verified dual alias redaction.');
                expect(publicItem.metadata.amountToolCalls).toBe(3);
                expect(publicItem.metadata.decisions).toEqual(['Strip both aliases on public projection']);

                for (const opts of [{detail: 'full', projection: 'private'}, {detail: 'full'}]) {
                    const privateRes  = directIndex.queryRawMemories({query: walAnchor, workspace, ...opts});
                    expect(privateRes.count).toBe(1);
                    const privateItem = privateRes.results[0];

                    expect(privateItem.thought).toContain(thoughtCanary);
                    expect(privateItem.decisionContext).toContain(thoughtCanary);
                    expect(privateItem.metadata.thought).toContain(thoughtCanary);
                    expect(privateItem.metadata.decisionContext).toContain(contextCanary);
                }

                // Non-object / null / array metadata_json must never throw under projection: 'public'
                for (const rawMetadataJson of ['null', '"scalar-meta"', '[1,2,3]']) {
                    directIndex.db.prepare('UPDATE memories SET metadata_json = ? WHERE id = ?')
                        .run(rawMetadataJson, 'dual-alias-wal-record-1');

                    const safeRes = directIndex.queryRawMemories({
                        query     : walAnchor,
                        workspace,
                        detail    : 'full',
                        projection: 'public'
                    });
                    expect(safeRes.count).toBe(1);
                    expect('thought' in safeRes.results[0]).toBe(false);
                    expect('decisionContext' in safeRes.results[0]).toBe(false);
                    expect(safeRes.results[0].metadata).toEqual(JSON.parse(rawMetadataJson));
                }
            } finally {
                directIndex.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
            fs.rmSync(directWalRoot, {recursive: true, force: true});
        }
    });
});
