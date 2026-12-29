import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpQuirksTest'}
});

import {test, expect}        from '@playwright/test';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import {applyAcpAgentQuirks} from '../../../../../../../ai/services/fleet/acp/quirks/index.mjs';

/**
 * @summary Unit tests for per-agent ACP launch/environment quirk defaults.
 */
test.describe('ai/services/fleet/acp/quirks/index', () => {
    test('sets permission.edit=ask default for opencode when OPENCODE_CONFIG_CONTENT is absent', () => {
        const input  = {HOME: '/tmp/home'},
              result = applyAcpAgentQuirks({acpAgent: 'opencode', env: input});

        expect(result).not.toBe(input);
        expect(input.OPENCODE_CONFIG_CONTENT).toBeUndefined();
        expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT)).toEqual({
            permission: {edit: 'ask'}
        })
    });

    test('merges permission.edit=ask without clobbering existing model or sibling permission keys', () => {
        const result = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {
                OPENCODE_CONFIG_CONTENT: JSON.stringify({
                    model     : 'opencode/demo-model',
                    permission: {bash: 'ask'}
                })
            }
        });

        expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT)).toEqual({
            model     : 'opencode/demo-model',
            permission: {bash: 'ask', edit: 'ask'}
        })
    });

    test('preserves explicit caller permission.edit policy and ignores malformed JSON fail-closed', () => {
        const explicit = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {
                OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: {edit: 'deny'}})
            }
        });
        expect(JSON.parse(explicit.OPENCODE_CONFIG_CONTENT)).toEqual({permission: {edit: 'deny'}});

        const malformed = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {OPENCODE_CONFIG_CONTENT: '{not-json'}
        });
        expect(malformed.OPENCODE_CONFIG_CONTENT).toBe('{not-json')
    });

    test('leaves unrelated agents and empty agent ids untouched', () => {
        expect(applyAcpAgentQuirks({acpAgent: 'codex', env: {A: '1'}})).toEqual({A: '1'});
        expect(applyAcpAgentQuirks({acpAgent: null,    env: {A: '1'}})).toEqual({A: '1'})
    })
});
