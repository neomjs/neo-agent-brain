import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpQuirksTest'}
});

import {test, expect}                                     from '@playwright/test';
import Neo                                                from 'neo.mjs/src/Neo.mjs';
import {applyAcpAgentQuirks, OPENCODE_LEGACY_MCP_SERVERS} from '../../../../../../../ai/services/fleet/acp/quirks/index.mjs';

const EXPECTED_DISABLED_LEGACY_MCP = Object.freeze({
    'neo-mjs-memory-core'    : {enabled: false},
    'neo-mjs-knowledge-base' : {enabled: false},
    'neo-mjs-github-workflow': {enabled: false},
    'neo-mjs-neural-link'    : {enabled: false}
});

/**
 * @summary Unit tests for per-agent ACP launch/environment quirk defaults.
 */
test.describe('ai/services/fleet/acp/quirks/index', () => {
    test('sets permission.edit=ask and disables all four legacy opencode.jsonc MCP servers when OPENCODE_CONFIG_CONTENT is absent', () => {
        expect(OPENCODE_LEGACY_MCP_SERVERS).toEqual([
            'neo-mjs-memory-core',
            'neo-mjs-knowledge-base',
            'neo-mjs-github-workflow',
            'neo-mjs-neural-link'
        ]);

        const input  = {HOME: '/tmp/home'},
              result = applyAcpAgentQuirks({acpAgent: 'opencode', env: input});

        expect(result).not.toBe(input);
        expect(input.OPENCODE_CONFIG_CONTENT).toBeUndefined();
        expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT)).toEqual({
            permission: {edit: 'ask'},
            mcp       : EXPECTED_DISABLED_LEGACY_MCP
        })
    });

    test('merges permission.edit=ask and disabled legacy MCP rows without clobbering existing model, permission, or sibling mcp keys', () => {
        const result = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {
                OPENCODE_CONFIG_CONTENT: JSON.stringify({
                    model     : 'opencode/demo-model',
                    permission: {bash: 'ask'},
                    mcp       : {custom: {type: 'local', command: ['custom-mcp'], enabled: true}}
                })
            }
        });

        expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT)).toEqual({
            model     : 'opencode/demo-model',
            permission: {bash: 'ask', edit: 'ask'},
            mcp       : {
                ...EXPECTED_DISABLED_LEGACY_MCP,
                custom: {type: 'local', command: ['custom-mcp'], enabled: true}
            }
        })
    });

    test('preserves explicit caller permission.edit policy while still disabling legacy MCP rows, and ignores malformed JSON fail-closed', () => {
        const explicit = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {
                OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: {edit: 'deny'}})
            }
        });
        expect(JSON.parse(explicit.OPENCODE_CONFIG_CONTENT)).toEqual({
            permission: {edit: 'deny'},
            mcp       : EXPECTED_DISABLED_LEGACY_MCP
        });

        const malformed = applyAcpAgentQuirks({
            acpAgent: 'opencode',
            env     : {OPENCODE_CONFIG_CONTENT: '{not-json'}
        });
        expect(malformed.OPENCODE_CONFIG_CONTENT).toBe('{not-json')
    });

    test('sets KIMI_CODE_HOME for kimi-code from instanceHome, XDG_CONFIG_HOME, or HOME without overriding explicit values', () => {
        expect(applyAcpAgentQuirks({
            acpAgent    : 'kimi-code',
            instanceHome: '/seats/iris/harness/kimi-code',
            env         : {HOME: '/host/home', XDG_CONFIG_HOME: '/xdg/home'}
        })).toEqual({
            HOME           : '/host/home',
            XDG_CONFIG_HOME: '/xdg/home',
            KIMI_CODE_HOME : '/seats/iris/harness/kimi-code'
        });

        expect(applyAcpAgentQuirks({
            acpAgent: 'kimi-code',
            env     : {HOME: '/tmp/walk-home'}
        })).toEqual({
            HOME          : '/tmp/walk-home',
            KIMI_CODE_HOME: '/tmp/walk-home'
        });

        expect(applyAcpAgentQuirks({
            acpAgent    : 'kimi-code',
            instanceHome: '/seats/iris/harness/kimi-code',
            env         : {KIMI_CODE_HOME: '/explicit/kimi'}
        })).toEqual({
            KIMI_CODE_HOME: '/explicit/kimi'
        })
    });

    test('leaves unrelated agents and empty agent ids untouched', () => {
        expect(applyAcpAgentQuirks({acpAgent: 'codex', env: {A: '1'}})).toEqual({A: '1'});
        expect(applyAcpAgentQuirks({acpAgent: null,    env: {A: '1'}})).toEqual({A: '1'})
    });

    test('kiro sets KIRO_HOME from the isolated XDG_CONFIG_HOME and preserves an explicit KIRO_HOME', () => {
        const input  = {HOME: '/tmp/home', XDG_CONFIG_HOME: '/seats/kiro/harness/acp'},
              result = applyAcpAgentQuirks({acpAgent: 'kiro', env: input});

        expect(result).toEqual({...input, KIRO_HOME: '/seats/kiro/harness/acp'});
        expect(input.KIRO_HOME).toBeUndefined();

        expect(applyAcpAgentQuirks({
            acpAgent: 'kiro',
            env     : {XDG_CONFIG_HOME: '/seats/kiro/harness/acp', KIRO_HOME: '/explicit/kiro'}
        }).KIRO_HOME).toBe('/explicit/kiro');

        expect(applyAcpAgentQuirks({acpAgent: 'kiro', env: {HOME: '/tmp/home'}})).toEqual({HOME: '/tmp/home'})
    })
});
