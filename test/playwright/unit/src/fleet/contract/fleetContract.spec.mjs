import {test, expect}  from '@playwright/test';
import {execFileSync}  from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse}         from 'acorn';
import * as contract   from 'neo-agent-brain/fleet-contract';

const root         = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const contractRoot = path.join(root, 'src/fleet/contract');

/**
 * @summary Follows the public entry's actual module graph and rejects any runtime dependency.
 * The entry's relative exports are the positive control: an empty walk cannot pass.
 * @returns {string[]} Absolute module paths.
 */
function clientModules() {
    const seen  = new Set();
    const visit = file => {
        if (seen.has(file)) return;
        seen.add(file);
        const ast  = parse(fs.readFileSync(file, 'utf8'), {ecmaVersion: 'latest', sourceType: 'module'});
        const walk = node => {
            if (!node || typeof node !== 'object') return;
            expect(node.type, 'the public contract has no dynamic loader').not.toBe('ImportExpression');
            if (node.type === 'Identifier') {
                expect(['process', 'require', 'globalThis', 'fetch', 'eval'], 'no ambient runtime authority')
                    .not.toContain(node.name);
            }
            for (const value of Object.values(node)) {
                if (Array.isArray(value)) value.forEach(walk);
                else if (value && typeof value === 'object') walk(value);
            }
        };
        walk(ast);
        for (const node of ast.body) {
            if (!node.source) continue;
            const specifier = node.source.value;
            expect(specifier.startsWith('.'), 'no package or Node builtin in the client graph').toBe(true);
            const resolved = path.resolve(path.dirname(file), specifier);
            expect(resolved.startsWith(contractRoot + path.sep)).toBe(true);
            visit(resolved);
        }
    };
    visit(path.join(contractRoot, 'index.mjs'));
    return [...seen];
}

test.describe('installed Fleet client contract', () => {
    test('keeps the entire import graph client-safe and private policy unexported', () => {
        const modules = clientModules();
        expect(modules.length).toBeGreaterThan(1);
        expect(modules).toContain(path.join(contractRoot, 'wire.mjs'));
        expect(modules).toContain(path.join(contractRoot, 'mcpServers.mjs'));
        for (const name of ['REMOTE_MCP_CREDENTIAL_ENV_VAR', 'normalizeMcpTarget',
            'FLEET_CREDENTIAL_METHODS', 'resolveFleetBearer']) {
            expect(contract).not.toHaveProperty(name);
        }
    });

    test('offers caller-owned catalogs while rejecting unknown vocabulary', () => {
        const harnesses = contract.listHarnessTypes();
        const original  = harnesses[0].label;
        harnesses[0].label = 'changed by caller';
        expect(contract.listHarnessTypes()[0].label).toBe(original);
        expect(contract.resolveHarnessType('unknown-harness')).toBeNull();
        expect(() => contract.normalizeMcpOverrides({unknown: true})).toThrow(/Unknown MCP server/);
        expect(() => contract.normalizeMcpOverrides({'memory-core': 'yes'})).toThrow(/must be boolean/);
        expect(contract.normalizeMcpOverrides(contract.defaultMcpMatrix())).toBeNull();
        expect(contract.resolveMcpMatrix({'memory-core': 'yes'})['memory-core']).toBe(false);
    });

    test("a seat's forge picks its catalog: its own workflow server defaults on, another forge's off", () => {
        const gitlab = contract.mcpCatalogFor('gitlab');

        expect(contract.defaultMcpMatrix(contract.mcpCatalogFor('github'))).toEqual(contract.defaultMcpMatrix());
        expect(contract.defaultMcpMatrix(contract.mcpCatalogFor())).toEqual(contract.defaultMcpMatrix());
        expect(contract.defaultMcpMatrix(gitlab)).toEqual({...contract.defaultMcpMatrix(), 'github-workflow': false, 'gitlab-workflow': true});
        // one catalog both ways: on a GitLab seat, GitHub's server is the override and GitLab's the default
        expect(contract.normalizeMcpOverrides({'github-workflow': true}, gitlab)).toEqual({'github-workflow': true});
        expect(contract.normalizeMcpOverrides({'gitlab-workflow': true}, gitlab)).toBeNull();
        expect(() => contract.mcpCatalogFor('bitbucket')).toThrow(/Unknown forge/);
        expect(() => contract.mcpCatalogFor('constructor')).toThrow(/Unknown forge/);
    });

    test('public harness capabilities preserve tenant support without exposing target policy', () => {
        const supported = ['antigravity', 'codex', 'codex-desktop', 'claude-code', 'claude-desktop', 'opencode', 'opencode-desktop', 'kimi-code', 'acp'];
        for (const entry of contract.listHarnessTypes()) {
            expect(entry.tenantMcpTarget).toBe(supported.includes(entry.type));
            expect(contract.supportsTenantMcpTarget(entry.type)).toBe(entry.tenantMcpTarget);
        }
        for (const type of ['unknown', 'constructor', null, undefined]) {
            expect(contract.supportsTenantMcpTarget(type)).toBe(false);
        }
        const copy = contract.resolveHarnessType('codex');
        copy.tenantMcpTarget = false;
        expect(contract.supportsTenantMcpTarget('codex')).toBe(true);
        expect(contract.resolveHarnessType('codex').tenantMcpTarget).toBe(true);
    });

    test('where each harness reads a declared model and effort is one public fact, null where Fleet cannot set them', () => {
        const declared = {'claude-code': 'args', codex: 'codex-config', 'codex-desktop': 'codex-config'};

        for (const entry of contract.listHarnessTypes()) {
            expect(entry.seatSettings, entry.type).toBe(declared[entry.type] ?? null);
            expect(contract.resolveHarnessSeatSettings(entry.type)).toBe(entry.seatSettings);
        }

        // the Claude app passes its own flags on every session, which outrank anything Fleet could write
        expect(contract.resolveHarnessSeatSettings('claude-desktop')).toBeNull();
        expect(contract.resolveHarnessSeatSettings('unknown')).toBeNull();
    });

    test('public harness families stay explicit, caller-owned and unknown for any-provider harnesses', () => {
        expect(contract.listHarnessTypes().map(({type, modelFamily}) => [type, modelFamily])).toEqual([
            ['codex', 'gpt'], ['codex-desktop', 'gpt'],
            ['claude-code', 'claude'], ['claude-desktop', 'claude'],
            ['opencode', null], ['opencode-desktop', null], ['kimi-code', 'kimi'], ['antigravity', 'gemini'], ['acp', null], ['native-neo', null]
        ]);
        expect(contract.resolveHarnessFamily('codex-desktop')).toBe('gpt');
        const copy = contract.resolveHarnessType('codex-desktop');
        copy.modelFamily = 'claude';
        expect(contract.resolveHarnessFamily('codex-desktop')).toBe('gpt');
        for (const type of ['opencode', 'opencode-desktop', 'native-neo', 'unknown', 'constructor', null, undefined]) {
            expect(contract.resolveHarnessFamily(type)).toBeNull();
        }
    });

    test('each harness type names its product and whether it runs as an app or a command line', () => {
        expect(contract.listHarnessTypes().map(({type, product, runsAs}) => [type, product, runsAs])).toEqual([
            ['codex', 'codex', 'cli'], ['codex-desktop', 'codex', 'app'],
            ['claude-code', 'claude', 'cli'], ['claude-desktop', 'claude', 'app'],
            ['opencode', 'opencode', 'cli'], ['opencode-desktop', 'opencode', 'app'], ['kimi-code', 'kimi-code', 'cli'],
            ['antigravity', 'antigravity', 'app'], ['acp', 'acp', 'cli'], ['native-neo', 'native-neo', null]
        ]);
    });

    test('products list one choice each, in catalog order, with their types as caller-owned copies', () => {
        const products = contract.listHarnessProducts();

        expect(products.map(({product, label, types}) => [product, label, types.map(entry => entry.type)])).toEqual([
            ['codex', 'Codex', ['codex', 'codex-desktop']],
            ['claude', 'Claude', ['claude-code', 'claude-desktop']],
            ['opencode', 'OpenCode', ['opencode', 'opencode-desktop']],
            ['kimi-code', 'Kimi Code', ['kimi-code']],
            ['antigravity', 'Antigravity', ['antigravity']],
            ['acp', 'ACP Agent', ['acp']],
            ['native-neo', 'Native', ['native-neo']]
        ]);

        products[0].types[0].runsAs = 'changed by caller';
        expect(contract.listHarnessProducts()[0].types[0].runsAs).toBe('cli');
        expect(contract.resolveHarnessType('codex').runsAs).toBe('cli');
    });

    test('preserves fail-closed negotiation and response validation', () => {
        const offer = contract.createFleetWireOffer();
        expect(contract.selectFleetWireContract(offer).ok).toBe(true);
        expect(contract.selectFleetWireContract({versions: [999], capabilities: []}).state)
            .toBe(contract.FLEET_WIRE_RESPONSE_STATES.unsupportedProtocol);
        expect(contract.selectFleetWireContract({versions: offer.versions, capabilities: []}).state)
            .toBe(contract.FLEET_WIRE_RESPONSE_STATES.unsupportedCapability);
        expect(() => contract.createFleetWireRequest('getManager', {})).toThrow(/not on the client contract/);

        const response = contract.createFleetWireResponse(contract.FLEET_WIRE_RESPONSE_STATES.ok, {result: []});
        expect(contract.inspectFleetWireResponse(response, offer)).toEqual({ok: true});
        expect(contract.inspectFleetWireResponse({...response, ok: false}, offer).ok).toBe(false);
        expect(contract.inspectFleetWireResponse({
            ...response,
            protocol: {...response.protocol, capabilities: [...response.protocol.capabilities, 'unoffered']}
        }, offer).ok).toBe(false);

        const hex64 = 'a'.repeat(64);
        expect(contract.parseStartAgentWireRequest({agentId: 'julia', trialGenerationId: hex64})).toEqual({
            ok: true, agentId: 'julia', options: {trialGenerationId: hex64}
        });
        expect(contract.parseStartAgentWireRequest({agentId: 'julia', trialGenerationId: ''}).status).toBe('rejected');
        expect(contract.parseStartAgentWireRequest({agentId: 'julia', activateNativeWake: true, expectedStartedAt: '2026-12-24T01:00:00.000Z'})).toEqual({
            ok: true, agentId: 'julia', options: {activateNativeWake: true, expectedStartedAt: '2026-12-24T01:00:00.000Z'}
        });
        expect(contract.parseStartAgentWireRequest({agentId: 'julia', trialGenerationId: hex64, extra: 1}).status).toBe('rejected');
        expect(contract.parseRestartAgentWireRequest({agentId: 'julia', trialGenerationId: hex64})).toEqual({
            ok: true, agentId: 'julia', options: {trialGenerationId: hex64}
        });
        expect(contract.parseRestartAgentWireRequest({agentId: 'julia', expectedRuntimeGeneration: hex64, trialGenerationId: hex64})).toEqual({
            ok: true, agentId: 'julia', options: {expectedRuntimeGeneration: hex64, trialGenerationId: hex64}
        });
        expect(contract.parseRestartAgentWireRequest({agentId: 'julia'}).status).toBe('rejected');
        expect(contract.parseRestartAgentWireRequest({agentId: 'julia', expectedRuntimeGeneration: 'bad'}).status).toBe('rejected')
    });

    test('loads from an isolated node_modules package with no Brain dependencies or runtime root', () => {
        const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-contract-package-'));
        try {
            const installed = path.join(consumer, 'node_modules/neo-agent-brain');
            fs.mkdirSync(path.join(installed, 'src/fleet'), {recursive: true});
            fs.copyFileSync(path.join(root, 'package.json'), path.join(installed, 'package.json'));
            fs.cpSync(contractRoot, path.join(installed, 'src/fleet/contract'), {recursive: true});
            const program = [
                "const before = typeof globalThis.Neo;",
                "const contract = await import('neo-agent-brain/fleet-contract');",
                "let privateImport;",
                "try { await import('neo-agent-brain/ai/services/fleet/fleetLaunchContract.mjs'); }",
                "catch (error) { privateImport = error.code; }",
                "console.log(JSON.stringify({before, after: typeof globalThis.Neo, privateImport,",
                "valid: contract.selectFleetWireContract(contract.createFleetWireOffer()).ok,",
                "globals: Object.keys(globalThis).filter(key => key.startsWith('Neo'))}));"
            ].join('\n');
            const output = execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                cwd: consumer, encoding: 'utf8', env: {PATH: process.env.PATH}
            });
            expect(JSON.parse(output)).toEqual({
                before: 'undefined', after: 'undefined', privateImport: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
                valid : true, globals: []
            });
            expect(fs.existsSync(path.join(installed, 'ai'))).toBe(false);
            expect(fs.existsSync(path.join(consumer, '.neo-ai-data'))).toBe(false);
        } finally {
            fs.rmSync(consumer, {recursive: true, force: true});
        }
    });
});
