import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpSeatServiceTest'}
});

import {test, expect}                   from '@playwright/test';
import fs                               from 'node:fs';
import os                               from 'node:os';
import path                             from 'node:path';
import Neo                              from 'neo.mjs/src/Neo.mjs';
import * as core                        from 'neo.mjs/src/core/_export.mjs';
import FleetRegistryService             from '../../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import SeatOperatorRegistryService      from '../../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {unwiredManualFamilyActResponse} from '../../../../../../../ai/services/fleet/familyManualAct.mjs';
import LoginService                     from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import OptionService                    from '../../../../../../../ai/services/fleet/acp/OptionService.mjs';
import PermissionService                from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import PromptService                    from '../../../../../../../ai/services/fleet/acp/PromptService.mjs';
import SeatService, {
    isNonEmptyString,
    isPlainObject
}                                         from '../../../../../../../ai/services/fleet/acp/SeatService.mjs';

const
    A     = 'owner:conn-1:1001',
    B     = 'owner:conn-1:2002',
    LOCAL = {local: true, runsHere: seatId => seatId === 'ada', viewer: '@clio'};

test.describe('Neo.ai.services.fleet.acp.SeatService', () => {
    const registry = {operatesSeat: (principal, seatId) => seatId !== 'ada' ? {operates: false, reason: 'unknown-seat'} : principal === A ? {operates: true} : {operates: false, reason: 'other-operator'}};

    let service;

    test.beforeEach(() => {
        service = Neo.create(SeatService, {registry})
    });

    test.afterEach(() => {
        service.destroy()
    });

    test('only who operates a seat decides for it, under the name the server stamped', () => {
        expect(service.decidesForSeat({ownerPrincipal: A}, 'ada')).toEqual({actor: A, ok: true});
        expect(service.decidesForSeat({ownerPrincipal: B}, 'ada')).toEqual({ok: false, reason: 'other-operator'});
        expect(service.decidesForSeat({ownerPrincipal: A}, 'bob')).toEqual({ok: false, reason: 'unknown-seat'})
    });

    test('a login, an empty admission and none are nobody, and the registry is not even asked', () => {
        service.registry = {operatesSeat: () => {throw new Error('asked')}};

        for (const nobody of [null, {}, {ownerPrincipal: '@neo-opus-ada'}, {ownerPrincipal: ''}, {local: true}, {viewer: '@clio'}]) {
            expect(service.actorOf(nobody)).toBeNull();
            expect(service.decidesForSeat(nobody, 'ada')).toEqual({ok: false, reason: 'no-principal'})
        }
    });

    test('whoever holds this computer\'s bearer decides for a seat that runs here and no other, and the registry is not asked', () => {
        service.registry = {operatesSeat: () => {throw new Error('asked')}};

        expect(service.decidesForSeat(LOCAL, 'ada')).toEqual({actor: 'local:@clio', ok: true});
        expect(service.decidesForSeat(LOCAL, 'bob')).toEqual({ok: false, reason: 'not-running-here'})
    });

    test('custody is never ownership: no lookup, define, assignment, transfer or manual act accepts it', () => {
        const
            dir     = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-custody-')),
            actor   = service.actorOf(LOCAL),
            host    = {actor: 'os-user:host-admin', apply: true},
            confirm = {
                family          : 'gpt',
                model           : null,
                newFamily       : true,
                retryToken      : 'retry-1',
                seatId          : 'ada',
                target          : {dataRoot: '/served-root', planeId: 'plane'},
                unattestedReason: 'operator-verified-without-bound-model'
            };

        FleetRegistryService.dataDir        = dir;
        SeatOperatorRegistryService.dataDir = dir;

        try {
            FleetRegistryService.defineAgent({credential: `ghp_${'x'.repeat(36)}`, githubUsername: 'ada', harnessType: 'codex'}, LOCAL);

            expect(actor).toBe('local:@clio');
            expect(SeatOperatorRegistryService.operatorOf('ada')).toEqual({principal: null, state: 'ok'});
            expect(FleetRegistryService.operatesSeat(actor, 'ada')).toEqual({operates: false, reason: 'no-principal'});
            expect(FleetRegistryService.seatsOperatedBy(actor)).toEqual({seats: [], state: 'ok'});
            expect(SeatOperatorRegistryService.assign({...host, principal: actor, seatExists: () => true, seats: ['ada']})).toMatchObject({ok: false, refused: 'no-principal'});
            expect(SeatOperatorRegistryService.transfer({...host, from: A, seat: 'ada', to: actor})).toMatchObject({ok: false, refused: 'no-principal'});
            expect(unwiredManualFamilyActResponse('confirm', confirm, LOCAL)).toMatchObject({code: 'no-principal', status: 'refused'})
        } finally {
            FleetRegistryService.dataDir        = null;
            SeatOperatorRegistryService.dataDir = null;
            fs.rmSync(dir, {force: true, recursive: true})
        }
    });

    test('answering, signing in, setting options and prompting ask this one rule and share one seat registry', () => {
        for (const each of [LoginService, OptionService, PermissionService, PromptService]) {
            expect(each).toBeInstanceOf(SeatService);
            expect(each.decidesForSeat).toBe(SeatService.prototype.decidesForSeat)
        }

        for (const each of [LoginService, OptionService, PromptService]) {
            expect(each.registerSeat).toBe(SeatService.prototype.registerSeat);
            expect(each.unregisterSeat).toBe(SeatService.prototype.unregisterSeat);
            expect(each.getSeat).toBe(SeatService.prototype.getSeat)
        }
    });

    test('shared seat registry validates inputs, runs lifecycle hooks, isolates stale cleanups, and cleans up on destroy', () => {
        const events = [];

        class HookedSeatService extends SeatService {
            static config = {
                className: 'Test.Unit.Acp.HookedSeatService'
            }

            onSeatRegistered(entry) {
                events.push(`reg:${entry.id}:${entry.seat.tag}`);
                return () => events.push(`clean:${entry.id}:${entry.seat.tag}`)
            }

            onSeatUnregistered(entry) {
                events.push(`unreg:${entry.id}:${entry.seat.tag}`)
            }
        }

        Neo.setupClass(HookedSeatService);

        const
            hooked = Neo.create(HookedSeatService, {registry}),
            seat1  = {tag: 'one'},
            seat2  = {tag: 'two'},
            seat3  = {tag: 'three'};

        try {
            expect(isPlainObject({a: 1})).toBe(true);
            expect(isPlainObject(null)).toBe(false);
            expect(isPlainObject([])).toBe(false);
            expect(isNonEmptyString(' ok ')).toBe(true);
            expect(isNonEmptyString('   ')).toBe(false);
            expect(isNonEmptyString(42)).toBe(false);

            expect(() => hooked.registerSeat('', seat1)).toThrow(TypeError);
            expect(() => hooked.registerSeat('seat-a', null)).toThrow(TypeError);

            const unreg1 = hooked.registerSeat(' seat-a ', seat1);

            expect(hooked.getSeat('seat-a')).toBe(seat1);
            expect(hooked.getSeat(' seat-a ')).toBe(seat1);
            expect(events).toEqual(['reg:seat-a:one']);

            // Replacing detaches seat1; calling stale unreg1 must not detach seat2.
            const unreg2 = hooked.registerSeat('seat-a', seat2);

            expect(hooked.getSeat('seat-a')).toBe(seat2);
            expect(events).toEqual(['reg:seat-a:one', 'unreg:seat-a:one', 'clean:seat-a:one', 'reg:seat-a:two']);

            unreg1();
            expect(hooked.getSeat('seat-a')).toBe(seat2);

            unreg2();
            unreg2(); // idempotent
            expect(hooked.getSeat('seat-a')).toBeNull();
            expect(events).toEqual([
                'reg:seat-a:one', 'unreg:seat-a:one', 'clean:seat-a:one',
                'reg:seat-a:two', 'unreg:seat-a:two', 'clean:seat-a:two'
            ]);

            // Destroy unregisters all remaining seats cleanly.
            hooked.registerSeat('seat-b', seat3);
            hooked.destroy();
            expect(events.slice(-3)).toEqual(['reg:seat-b:three', 'unreg:seat-b:three', 'clean:seat-b:three'])
        } finally {
            hooked.isDestroyed || hooked.destroy()
        }
    })
});
