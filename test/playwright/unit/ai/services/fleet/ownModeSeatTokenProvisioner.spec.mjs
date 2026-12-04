import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {
    readSeatTokenRegistry,
    verifySeatToken
} from '../../../../../../ai/mcp/server/shared/helpers/seatToken.mjs';
import {
    createOwnModeSeatTokenProvisioner,
    ensureOwnModeSeatTokenRegistry,
    provisionOwnModeSeatToken
} from '../../../../../../ai/services/fleet/ownModeSeatTokenProvisioner.mjs';

test.describe('ownModeSeatTokenProvisioner', () => {
    const tempDirs = [];

    function makeTempRegistryPath() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-own-mode-seat-tokens-'));
        tempDirs.push(dir);
        return path.join(dir, 'nested', 'registry.json')
    }

    test.afterEach(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), {recursive: true, force: true})
        }
    });

    test('ensureOwnModeSeatTokenRegistry creates generation 1 when missing, reuses when matching, and fails closed on wrong planeId or corrupt file', async () => {
        const registryPath = makeTempRegistryPath();
        const planeId      = 'own-plane-alpha';

        const created = await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        expect(created.created).toBe(true);
        expect(created.registry.planeId).toBe(planeId);
        expect(created.registry.generation).toBe(1);
        expect(created.registry.rows).toEqual([]);
        expect(fs.existsSync(registryPath)).toBe(true);

        const reused = await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        expect(reused.created).toBe(false);
        expect(reused.registry.planeId).toBe(planeId);
        expect(reused.registry.generation).toBe(1);

        await expect(ensureOwnModeSeatTokenRegistry({registryPath, planeId: 'wrong-plane'}))
            .rejects.toThrow(/wrong planeId/);

        fs.writeFileSync(registryPath, '{not valid json', 'utf8');
        await expect(ensureOwnModeSeatTokenRegistry({registryPath, planeId})).rejects.toThrow();

        fs.writeFileSync(registryPath, '{"planeId": "own-plane-alpha"}', 'utf8');
        await expect(ensureOwnModeSeatTokenRegistry({registryPath, planeId}))
            .rejects.toThrow(/not a valid seat-token registry/)
    });

    test('provisionOwnModeSeatToken preserves sibling seats across generations and rotates prior tokens into previousGenerationHashes', async () => {
        const registryPath = makeTempRegistryPath();
        const planeId      = 'own-plane-beta';

        const firstJulia = await provisionOwnModeSeatToken({
            registryPath,
            planeId,
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia',
            now                : '2026-12-04T10:00:00.000Z'
        });

        expect(firstJulia.generation).toBe(1);
        expect(firstJulia.planeId).toBe(planeId);

        const firstAda = await provisionOwnModeSeatToken({
            registryPath,
            planeId,
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-opus-ada',
            now                : '2026-12-04T10:01:00.000Z'
        });

        expect(firstAda.generation).toBe(2);

        const gen2Registry = readSeatTokenRegistry(registryPath);

        expect(gen2Registry.rows).toHaveLength(2);
        expect(verifySeatToken({token: firstJulia.token, registry: gen2Registry, planeId})).toMatchObject({
            ok : true,
            row: {agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia'}
        });
        expect(verifySeatToken({token: firstAda.token, registry: gen2Registry, planeId})).toMatchObject({
            ok : true,
            row: {agentIdentityNodeId: 'AGENT_IDENTITY:@neo-opus-ada'}
        });

        // Re-provisioning Julia rotates her token into previousGenerationHashes while keeping Ada valid.
        const secondJulia = await provisionOwnModeSeatToken({
            registryPath,
            planeId,
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia',
            now                : '2026-12-04T10:02:00.000Z'
        });

        expect(secondJulia.generation).toBe(3);
        expect(secondJulia.token).not.toBe(firstJulia.token);

        const gen3Registry = readSeatTokenRegistry(registryPath);

        expect(gen3Registry.rows).toHaveLength(2);
        expect(verifySeatToken({token: firstJulia.token, registry: gen3Registry, planeId}))
            .toEqual({ok: false, reason: 'stale-generation'});
        expect(verifySeatToken({token: secondJulia.token, registry: gen3Registry, planeId})).toMatchObject({
            ok : true,
            row: {agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia'}
        });
        expect(verifySeatToken({token: firstAda.token, registry: gen3Registry, planeId})).toMatchObject({
            ok : true,
            row: {agentIdentityNodeId: 'AGENT_IDENTITY:@neo-opus-ada'}
        });

        await expect(provisionOwnModeSeatToken({
            registryPath,
            planeId            : 'wrong-plane',
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-opus-grace'
        })).rejects.toThrow(/wrong planeId/)
    });

    test('concurrent Promise.all provisioning serializes under file mutex without lost updates', async () => {
        const registryPath = makeTempRegistryPath();
        const planeId      = 'own-plane-concurrent';
        const subjects     = [
            'AGENT_IDENTITY:@neo-gemini-julia',
            'AGENT_IDENTITY:@neo-opus-ada',
            'AGENT_IDENTITY:@neo-gpt-emmy',
            'AGENT_IDENTITY:@neo-fable-clio',
            'AGENT_IDENTITY:@neo-opus-grace'
        ];

        const results  = await Promise.all(subjects.map(agentIdentityNodeId => provisionOwnModeSeatToken({
            registryPath,
            planeId,
            agentIdentityNodeId
        })));
        const registry = readSeatTokenRegistry(registryPath);

        expect(registry.generation).toBe(subjects.length);
        expect(registry.rows).toHaveLength(subjects.length);

        for (const result of results) {
            expect(verifySeatToken({token: result.token, registry, planeId})).toMatchObject({
                ok : true,
                row: {agentIdentityNodeId: result.agentIdentityNodeId}
            })
        }
    });

    test('createOwnModeSeatTokenProvisioner validates inputs up front and returns raw tokens', async () => {
        expect(() => createOwnModeSeatTokenProvisioner({registryPath: '', planeId: 'p'})).toThrow(/registryPath/);
        expect(() => createOwnModeSeatTokenProvisioner({registryPath: '/tmp/r.json', planeId: ' '})).toThrow(/planeId/);

        const registryPath = makeTempRegistryPath();
        const planeId      = 'own-plane-factory';
        const provision    = createOwnModeSeatTokenProvisioner({
            registryPath,
            planeId,
            now: () => '2026-12-04T12:00:00.000Z'
        });

        const token    = await provision({agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gpt-euclid'});
        const registry = readSeatTokenRegistry(registryPath);

        expect(typeof token).toBe('string');
        expect(token.length).toBeGreaterThan(20);
        expect(registry.rows[0].mintedAt).toBe('2026-12-04T12:00:00.000Z');
        expect(verifySeatToken({token, registry, planeId})).toMatchObject({
            ok : true,
            row: {agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gpt-euclid'}
        })
    })
});
