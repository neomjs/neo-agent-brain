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
 * The ONE fleet↔identity display join seam: consumes the pre-joined `planeIdentity` projection
 * from `fleetPresenceStateAdapter` via `FleetControlBridge.fleetRoster()`, emitting `'unknown'`
 * explicitly whenever the plane cannot answer.
 */
test.describe('ai/services/fleet/resolveIdentityDisplay — plane-sourced fleet↔identity display join', () => {
    test('does not import static identityRoots, agentFamilyResolution, or harness family fallback', () => {
        const source = readFileSync(resolverSourcePath, 'utf8');

        expect(source).not.toMatch(/identityRoots/);
        expect(source).not.toMatch(/IDENTITIES/);
        expect(source).not.toMatch(/resolveResidentFamilyById/);
        expect(source).not.toMatch(/agentFamilyResolution/);
        expect(source).not.toMatch(/resolveHarnessFamily/);
    });

    test('resolves an outside operator roster strictly from pre-joined planeIdentity without leaking local team seeds', () => {
        const externalRoster = [
            {login: 'acme-alpha', family: 'claude'},
            {login: 'acme-beta',  family: 'gemini'},
            {login: 'acme-gamma', family: 'gpt'}
        ];

        for (const seat of externalRoster) {
            expect(resolveIdentityDisplay(seat.login, {
                planeIdentity: {family: seat.family, displayName: seat.login}
            })).toEqual({family: seat.family, engineTag: null});
        }

        // Local team handles with no planeIdentity answer never resolve from static seeds
        for (const localHandle of ['neo-gpt-euclid', '@neo-opus-ada', 'neo-gemini-julia']) {
            expect(resolveIdentityDisplay(localHandle, {planeIdentity: null})).toEqual({
                family   : UNKNOWN_IDENTITY_FAMILY,
                engineTag: null
            });
        }
    });

    test('absent or unclassified planeIdentity emits explicit unknown even when a single-vendor harness is passed', () => {
        expect(UNKNOWN_IDENTITY_FAMILY).toBe('unknown');

        for (const harnessType of ['codex', 'codex-desktop', 'claude-code', 'kimi-code', 'antigravity', 'opencode', 'native-neo', undefined, null]) {
            const absentResult = resolveIdentityDisplay('freshly-defined-fleet-agent', {harnessType, planeIdentity: null});

            expect(absentResult).toEqual({family: 'unknown', engineTag: null});
            expect(absentResult.family).not.toBeNull();
            expect(absentResult.family).not.toBe('');

            const unclassifiedResult = resolveIdentityDisplay('acme-alpha', {
                harnessType,
                planeIdentity: {family: null, displayName: 'Alpha'}
            });

            expect(unclassifiedResult).toEqual({family: 'unknown', engineTag: null});
        }

        // Omitted options, blank plane family, and non-string inputs all degrade cleanly to explicit unknown
        expect(resolveIdentityDisplay('freshly-defined-fleet-agent')).toEqual({family: 'unknown', engineTag: null});
        expect(resolveIdentityDisplay('acme-alpha', {planeIdentity: {family: '   ', displayName: 'Alpha'}})).toEqual({
            family   : 'unknown',
            engineTag: null
        });

        for (const badId of [null, undefined, 42, '   ']) {
            expect(resolveIdentityDisplay(badId)).toEqual({family: 'unknown', engineTag: null});
        }
    });
});
