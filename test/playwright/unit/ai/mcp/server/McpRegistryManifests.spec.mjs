import {test, expect}                                      from '@playwright/test';
import {execFileSync}                                      from 'node:child_process';
import fs                                                  from 'fs-extra';
import os                                                  from 'node:os';
import path                                                from 'path';
import {load}                                              from 'js-yaml';
import {PACK_TARGETS, packMcpServer, resolvePublishTarget} from '../../../../../../ai/scripts/setup/packMcpServer.mjs';

const MCP_SERVERS = [
    'file-system',
    'github-workflow',
    'gitlab-workflow',
    'knowledge-base',
    'memory-core',
    'neural-link'
];

const STANDALONE_NPM_SERVERS = new Map([
    ['memory-core', 'neo-memory-core'],
    ['neural-link', 'neo-neural-link']
]);

const ALLOWED_SERVER_KEYS = new Set([
    '$schema',
    '_meta',
    'description',
    'icons',
    'name',
    'packages',
    'remotes',
    'repository',
    'title',
    'version',
    'websiteUrl'
]);

const ALLOWED_REPOSITORY_KEYS = new Set([
    'id',
    'source',
    'subfolder',
    'url'
]);

test.describe('MCP Registry server.json manifests', () => {
    for (const serverDir of MCP_SERVERS) {
        test(`${serverDir}/server.json adheres to the 2025-12-11 MCP Registry schema and matches openapi.yaml`, async () => {
            const repoRoot     = process.cwd();
            const subfolder    = `ai/mcp/server/${serverDir}`;
            const manifestPath = path.join(repoRoot, subfolder, 'server.json');
            const openapiPath  = path.join(repoRoot, subfolder, 'openapi.yaml');

            expect(await fs.pathExists(manifestPath)).toBe(true);
            expect(await fs.pathExists(openapiPath)).toBe(true);

            const manifest = await fs.readJSON(manifestPath);
            const openapi  = load(await fs.readFile(openapiPath, 'utf8'));

            for (const key of Object.keys(manifest)) {
                expect(ALLOWED_SERVER_KEYS.has(key)).toBe(true);
            }

            expect(manifest.$schema).toBe('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
            expect(manifest.name).toBe(`io.github.neomjs/${serverDir}`);
            expect(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(manifest.name)).toBe(true);
            expect(manifest.name.length).toBeGreaterThanOrEqual(3);
            expect(manifest.name.length).toBeLessThanOrEqual(200);

            expect(typeof manifest.title).toBe('string');
            expect(manifest.title.length).toBeGreaterThanOrEqual(1);
            expect(manifest.title.length).toBeLessThanOrEqual(100);

            expect(typeof manifest.description).toBe('string');
            expect(manifest.description.length).toBeGreaterThanOrEqual(1);
            expect(manifest.description.length).toBeLessThanOrEqual(100);

            expect(manifest.version).toBe(String(openapi.info.version));
            expect(/^[0-9]+\.[0-9]+\.[0-9]+/.test(manifest.version)).toBe(true);

            expect(manifest.websiteUrl).toBe('https://neomjs.com');

            expect(typeof manifest.repository).toBe('object');
            for (const key of Object.keys(manifest.repository)) {
                expect(ALLOWED_REPOSITORY_KEYS.has(key)).toBe(true);
            }
            expect(manifest.repository.id).toBe('1344062228');
            expect(manifest.repository.source).toBe('github');
            expect(manifest.repository.url).toBe('https://github.com/neomjs/neo-agent-brain');
            expect(manifest.repository.subfolder).toBe(subfolder);
            expect(await fs.pathExists(path.join(repoRoot, manifest.repository.subfolder))).toBe(true);

            const expectedNpmPackage = STANDALONE_NPM_SERVERS.get(serverDir);

            if (expectedNpmPackage) {
                expect(Array.isArray(manifest.packages)).toBe(true);
                expect(manifest.packages).toHaveLength(1);
                expect(manifest.packages[0]).toEqual({
                    registryType: 'npm',
                    identifier  : expectedNpmPackage,
                    version     : manifest.version,
                    transport   : {type: 'stdio'}
                });

                const out = await fs.mkdtemp(path.join(os.tmpdir(), `mcp-registry-${serverDir}-`));

                try {
                    const packed = await packMcpServer({target: serverDir, out});

                    expect(packed.manifest.name).toBe(expectedNpmPackage);
                    expect(packed.manifest.version).toBe(manifest.version);
                    expect(packed.manifest.mcpName).toBe(manifest.name);
                    expect(packed.manifest.keywords).toEqual(PACK_TARGETS[serverDir].keywords);
                } finally {
                    await fs.remove(out);
                }
            } else {
                expect(manifest.packages).toBeUndefined();
            }
        });
    }

    test('publish-mcp-registry workflow exposes only standalone-packaged servers in inputs.server', async () => {
        const workflowPath = path.join(process.cwd(), '.github/workflows/publish-mcp-registry.yml');
        const workflow     = load(await fs.readFile(workflowPath, 'utf8'));
        const options      = workflow.on?.workflow_dispatch?.inputs?.server?.options;

        expect(workflow.on?.workflow_dispatch?.inputs?.server?.default).toBe('neural-link');
        expect(options).toEqual(['neural-link', 'memory-core', 'all']);
        expect(workflow.on?.workflow_call?.inputs?.server?.type).toBe('string');
    });

    test('publish-mcp-npm workflow gives the publishing credential to one job, on dev, with only the tarball', async () => {
        const workflowPath              = path.join(process.cwd(), '.github/workflows/publish-mcp-npm.yml');
        const source                    = await fs.readFile(workflowPath, 'utf8');
        const workflow                  = load(source);
        const {pack, publish, registry} = workflow.jobs;

        expect(workflow.on.push).toEqual({
            branches: ['dev'],
            paths   : [
                'ai/mcp/server/neural-link/server.json',
                'ai/mcp/server/memory-core/server.json'
            ]
        });
        expect(workflow.on.workflow_dispatch.inputs.server.options).toEqual(['neural-link', 'memory-core']);
        expect(workflow.env).toBeUndefined();
        expect(workflow.permissions).toEqual({contents: 'read'});
        expect(source).not.toContain('secrets.');

        expect(pack.permissions).toBeUndefined();
        expect(pack.environment).toBeUndefined();
        expect(pack.outputs.server).toBe('${{ steps.pack.outputs.server }}');
        expect(pack.steps[0].with?.['fetch-depth']).toBe(0);

        expect(publish.needs).toBe('pack');
        expect(publish.if).toContain("github.ref == 'refs/heads/dev'");
        expect(publish.environment).toBe('npm-publish');
        expect(publish.permissions).toEqual({'id-token': 'write'});
        expect(publish.env.TARGET_SERVER).toBe('${{ needs.pack.outputs.server }}');
        expect(publish.steps.some(step => step.uses?.startsWith('actions/checkout'))).toBe(false);

        expect(registry.needs).toEqual(['pack', 'publish']);
        expect(registry.uses).toBe('./.github/workflows/publish-mcp-registry.yml');
        expect(registry.with).toEqual({server: '${{ needs.pack.outputs.server }}'});
    });

    test('resolvePublishTarget resolves single standalone targets and fails closed on dual-manifest or unmatched pushes', () => {
        expect(resolvePublishTarget({eventName: 'workflow_dispatch', inputServer: 'neural-link'})).toBe('neural-link');
        expect(resolvePublishTarget({eventName: 'workflow_dispatch', inputServer: 'memory-core'})).toBe('memory-core');
        expect(() => resolvePublishTarget({eventName: 'workflow_dispatch', inputServer: 'all'})).toThrow(/invalid workflow_dispatch server/i);
        expect(() => resolvePublishTarget({eventName: 'workflow_dispatch', inputServer: ''})).toThrow(/invalid workflow_dispatch server/i);

        expect(resolvePublishTarget({
            eventName   : 'push',
            changedFiles: ['README.md', 'ai/mcp/server/neural-link/server.json']
        })).toBe('neural-link');
        expect(resolvePublishTarget({
            eventName   : 'push',
            changedFiles: ['ai/mcp/server/memory-core/server.json']
        })).toBe('memory-core');

        expect(() => resolvePublishTarget({
            eventName   : 'push',
            changedFiles: [
                'ai/mcp/server/neural-link/server.json',
                'ai/mcp/server/memory-core/server.json'
            ]
        })).toThrow(/multiple standalone MCP server\.json manifests/i);

        expect(() => resolvePublishTarget({
            eventName   : 'push',
            changedFiles: ['ai/mcp/server/github-workflow/server.json']
        })).toThrow(/no standalone MCP server\.json manifest/i);

        expect(() => resolvePublishTarget({
            eventName   : 'push',
            changedFiles: []
        })).toThrow(/no standalone MCP server\.json manifest/i);

        expect(() => resolvePublishTarget({eventName: 'pull_request', inputServer: 'neural-link'})).toThrow(/unsupported event/i);

        const cliPath      = path.join(process.cwd(), 'ai/scripts/setup/packMcpServer.mjs');
        const resolvedPush = execFileSync(process.execPath, [
            cliPath,
            '--resolve-target',
            '--event', 'push',
            '--changed-files', 'ai/mcp/server/memory-core/server.json'
        ], {encoding: 'utf8'}).trim();
        expect(resolvedPush).toBe('memory-core');

        const resolvedDispatch = execFileSync(process.execPath, [
            cliPath,
            '--resolve-target',
            '--event', 'workflow_dispatch',
            '--input-server', 'neural-link'
        ], {encoding: 'utf8'}).trim();
        expect(resolvedDispatch).toBe('neural-link');

        expect(() => execFileSync(process.execPath, [
            cliPath,
            '--resolve-target',
            '--event', 'push',
            '--changed-files',
            'ai/mcp/server/neural-link/server.json',
            'ai/mcp/server/memory-core/server.json'
        ], {encoding: 'utf8', stdio: 'pipe'})).toThrow();
    });

    test('every standalone PACK_TARGETS entry declares >= 8 unique lowercase kebab-case npm keywords including core MCP terms', () => {
        const kebabCase = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

        expect(Object.keys(PACK_TARGETS).sort()).toEqual([...STANDALONE_NPM_SERVERS.keys()].sort());

        for (const [target, spec] of Object.entries(PACK_TARGETS)) {
            expect(Array.isArray(spec.keywords), `${target}: keywords must be an array`).toBe(true);
            expect(spec.keywords.length, `${target}: expected >= 8 keywords`).toBeGreaterThanOrEqual(8);
            expect(new Set(spec.keywords).size, `${target}: keywords must be unique`).toBe(spec.keywords.length);

            for (const keyword of spec.keywords) {
                expect(keyword, `${target}: "${keyword}" must be lowercase kebab-case`).toMatch(kebabCase);
            }

            expect(spec.keywords, `${target}: must include "mcp"`).toContain('mcp');
            expect(spec.keywords, `${target}: must include "model-context-protocol"`).toContain('model-context-protocol');
        }
    });
});
