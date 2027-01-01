import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpSeatServiceTest'}
});

import {test, expect}    from '@playwright/test';
import Neo               from 'neo.mjs/src/Neo.mjs';
import * as core         from 'neo.mjs/src/core/_export.mjs';
import LoginService      from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import OptionService     from '../../../../../../../ai/services/fleet/acp/OptionService.mjs';
import PermissionService from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import SeatService       from '../../../../../../../ai/services/fleet/acp/SeatService.mjs';

const
    A = 'owner:conn-1:1001',
    B = 'owner:conn-1:2002';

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

        for (const nobody of [null, {}, {ownerPrincipal: '@neo-opus-ada'}, {ownerPrincipal: ''}]) {
            expect(service.actorOf(nobody)).toBeNull();
            expect(service.decidesForSeat(nobody, 'ada')).toEqual({ok: false, reason: 'no-principal'})
        }
    });

    test('answering, signing in and setting options ask this one rule', () => {
        for (const each of [LoginService, OptionService, PermissionService]) {
            expect(each).toBeInstanceOf(SeatService);
            expect(each.decidesForSeat).toBe(SeatService.prototype.decidesForSeat)
        }
    })
});
