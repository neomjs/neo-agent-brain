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
import SeatService                      from '../../../../../../../ai/services/fleet/acp/SeatService.mjs';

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

    test('answering, signing in, setting options and prompting ask this one rule', () => {
        for (const each of [LoginService, OptionService, PermissionService, PromptService]) {
            expect(each).toBeInstanceOf(SeatService);
            expect(each.decidesForSeat).toBe(SeatService.prototype.decidesForSeat)
        }
    })
});
