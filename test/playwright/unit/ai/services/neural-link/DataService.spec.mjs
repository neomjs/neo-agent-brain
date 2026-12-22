import {setup} from '../../../../setup.mjs';

const appName = 'DataServiceTest';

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

import {readFileSync}    from 'node:fs';
import {resolve}         from 'node:path';
import {test, expect}    from '@playwright/test';
import Neo               from 'neo.mjs/src/Neo.mjs';
import * as core         from 'neo.mjs/src/core/_export.mjs';
import * as yaml         from 'js-yaml';
import Ajv               from 'ajv';

/**
 * @summary Coverage for `get_record` / `DataService.getRecord` numeric and string `recordId` keys
 * (neo-agent-brain#2490).
 *
 * Stores whose key field declares no type hold numeric keys such as `3` (not `'3'`), so
 * `GetRecordRequest.recordId` must accept both `string` and `number` and `DataService.getRecord`
 * must forward each value unchanged to `ConnectionService.call`.
 */
test.describe('Neo.ai.services.neural-link.DataService — getRecord recordId', () => {
    let DataService, ConnectionService, calls, originalCall, originalReady, validate;

    test.beforeAll(async () => {
        (await import('../../../../../../ai/mcp/server/neural-link/config.template.mjs')).default.data.autoConnect = false;

        ConnectionService       = (await import('../../../../../../ai/services/neural-link/ConnectionService.mjs')).default;
        originalReady           = ConnectionService.ready;
        ConnectionService.ready = async () => {};
        DataService             = (await import('../../../../../../ai/services/neural-link/DataService.mjs')).default;

        const specPath = resolve(process.cwd(), 'ai/mcp/server/neural-link/openapi.yaml');
        const spec     = yaml.load(readFileSync(specPath, 'utf8'));
        const ajv      = new Ajv({strict: false});
        validate       = ajv.compile(spec.components.schemas.GetRecordRequest);
    });

    test.afterAll(() => {
        ConnectionService.ready = originalReady;
    });

    test.beforeEach(() => {
        calls                  = [];
        originalCall           = ConnectionService.call;
        ConnectionService.call = async (sessionId, op, payload) => {
            calls.push({sessionId, op, payload});
            return {success: true};
        };
    });

    test.afterEach(() => {
        ConnectionService.call = originalCall;
    });

    test('validates numeric recordId and forwards the number unchanged', async () => {
        expect(validate({recordId: 3, storeId: 'cards'})).toBe(true);
        await DataService.getRecord({recordId: 3, storeId: 'cards', sessionId: 's1'});
        expect(calls).toEqual([{
            sessionId: 's1',
            op       : 'get_record',
            payload  : {recordId: 3, storeId: 'cards'}
        }]);
        expect(typeof calls[0].payload.recordId).toBe('number');
    });

    test('validates string recordId and forwards the string unchanged', async () => {
        expect(validate({recordId: '3', storeId: 'cards'})).toBe(true);
        await DataService.getRecord({recordId: '3', storeId: 'cards', sessionId: 's1'});
        expect(calls).toEqual([{
            sessionId: 's1',
            op       : 'get_record',
            payload  : {recordId: '3', storeId: 'cards'}
        }]);
        expect(typeof calls[0].payload.recordId).toBe('string');
    });

    test('rejects boolean and object recordId values', () => {
        expect(validate({recordId: true})).toBe(false);
        expect(validate({recordId: {id: 3}})).toBe(false);
    });
});
