import {setup} from '../../../../setup.mjs';

const appName = 'ResolveIdentityDisplayTest';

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

import {readFileSync}                                    from 'node:fs';
import path                                              from 'node:path';
import {test, expect}                                    from '@playwright/test';
import Neo                                               from 'neo.mjs/src/Neo.mjs';
import * as core                                         from 'neo.mjs/src/core/_export.mjs';
import {resolveIdentityDisplay, UNKNOWN_IDENTITY_FAMILY} from '../../../../../../ai/services/fleet/resolveIdentityDisplay.mjs';

const resolverSourcePath = path.resolve(
    import.meta.dirname,
    '../../../../../../ai/services/fleet/resolveIdentityDisplay.mjs'
);

/**
 * The ONE fleet↔identity display join seam: reads display family from the connected plane
 * (pre-joined `planeIdentity`, `presence` rows, or `identityNodes`), falling back only to a
 * declared single-vendor harness and otherwise emitting `'unknown'` explicitly.
 */
test.describe('ai/services/fleet/resolveIdentityDisplay — plane-sourced fleet↔identity display join', () => {
    test('does not import static identityRoots or agentFamilyResolution', () => {
        const source = readFileSync(resolverSourcePath, 'utf8');

        expect(source).not.toMatch(/identityRoots/);
        expect(source).not.toMatch(/IDENTITIES/);
        expect(source).not.toMatch(/resolveResidentFamilyById/);
        expect(source).not.toMatch(/agentFamilyResolution/);
    });

    test('resolves an outside operator roster from planeIdentity, presence, and identityNodes without leaking local team seeds', () => {
        const externalRoster = [
            {login: 'acme-alpha', id: '@acme-alpha', family: 'claude', conflictingHarness: 'codex-desktop'},
            {login: 'acme-beta',  id: '@acme-beta',  family: 'gemini', conflictingHarness: 'claude-code'},
            {login: 'acme-gamma', id: '@acme-gamma', family: 'gpt',    conflictingHarness: 'antigravity'}
        ];

        // 1. Pre-joined planeIdentity (from fleetPresenceStateAdapter entry.identityDisplay)
        for (const seat of externalRoster) {
            expect(resolveIdentityDisplay(seat.login, {
                planeIdentity: {family: seat.family, displayName: seat.login},
                harnessType  : seat.conflictingHarness
            })).toEqual({family: seat.family, engineTag: null});
        }

        // 2. Plane who_is_online payload ({agents: [...]}) and adapter output ({states: [...]})
        const presencePayload = {
            agents: externalRoster.map(seat => ({identity: seat.id, family: seat.family, state: 'online'}))
        };
        const presenceStates = {
            states: externalRoster.map(seat => ({
                agentId        : seat.login,
                identityDisplay: {family: seat.family, displayName: seat.login}
            }))
        };

        for (const seat of externalRoster) {
            expect(resolveIdentityDisplay(seat.login, {
                presence   : presencePayload,
                harnessType: seat.conflictingHarness
            })).toEqual({family: seat.family, engineTag: null});

            expect(resolveIdentityDisplay(seat.id, {
                presence   : presenceStates,
                harnessType: seat.conflictingHarness
            })).toEqual({family: seat.family, engineTag: null});
        }

        // 3. Plane-read AgentIdentity graph nodes
        const identityNodes = [
            {id: '@acme-alpha', type: 'AgentIdentity', properties: {modelFamily: 'claude', githubLogin: 'acme-alpha'}},
            {id: '@acme-beta',  type: 'AgentIdentity', properties: {modelFamily: 'gemini', githubLogin: '@acme-beta'}},
            {id: '@acme-gamma-node', type: 'AgentIdentity', properties: {modelFamily: 'gpt', githubLogin: 'acme-gamma'}}
        ];

        for (const seat of externalRoster) {
            expect(resolveIdentityDisplay(seat.login, {
                identityNodes,
                harnessType: seat.conflictingHarness
            })).toEqual({family: seat.family, engineTag: null});
        }

        // Local team handles absent from the outside operator's plane must NOT resolve from static seeds
        for (const localHandle of ['neo-gpt-euclid', '@neo-opus-ada', 'neo-gemini-julia']) {
            expect(resolveIdentityDisplay(localHandle, {
                presence     : presencePayload,
                identityNodes,
                harnessType  : 'opencode'
            })).toEqual({family: UNKNOWN_IDENTITY_FAMILY, engineTag: null});
        }
    });

    test('falls back to a declared single-vendor harness only when the plane has no answer', () => {
        for (const [harnessType, family] of [
            ['codex-desktop', 'gpt'],
            ['claude-code', 'claude'],
            ['kimi-code', 'kimi'],
            ['antigravity', 'gemini']
        ]) {
            expect(resolveIdentityDisplay('freshly-defined-fleet-agent', {harnessType})).toEqual({
                family,
                engineTag: null
            });
        }
    });

    test('any-provider, unknown, or absent harness and unanswered plane rows emit explicit unknown — never null or empty string', () => {
        expect(UNKNOWN_IDENTITY_FAMILY).toBe('unknown');

        for (const harnessType of ['opencode', 'native-neo', 'unknown-harness', undefined, null]) {
            const result = resolveIdentityDisplay('freshly-defined-fleet-agent', {harnessType});

            expect(result).toEqual({family: 'unknown', engineTag: null});
            expect(result.family).not.toBeNull();
            expect(result.family).not.toBe('');
        }

        // Omitted options and plane row with family: null
        expect(resolveIdentityDisplay('freshly-defined-fleet-agent')).toEqual({family: 'unknown', engineTag: null});
        expect(resolveIdentityDisplay('acme-alpha', {
            planeIdentity: {family: null, displayName: 'Alpha'},
            harnessType  : 'opencode'
        })).toEqual({family: 'unknown', engineTag: null});

        // Non-string / absent inputs degrade cleanly to explicit unknown
        for (const badId of [null, undefined, 42, '   ']) {
            expect(resolveIdentityDisplay(badId)).toEqual({family: 'unknown', engineTag: null});
        }
    });
});
