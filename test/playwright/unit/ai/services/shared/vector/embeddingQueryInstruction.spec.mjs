import { setup } from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'EmbeddingQueryInstructionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}         from '@playwright/test';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import * as core              from 'neo.mjs/src/core/_export.mjs';
import {withQueryInstruction} from '../../../../../../../ai/services/shared/vector/embeddingQueryInstruction.mjs';
import aiConfig               from '../../../../../../../ai/mcp/server/memory-core/config.template.mjs';
import {snapshotAiConfig}     from '../../memory-core/util.mjs';

test.describe('Neo.ai.services.shared.vector.embeddingQueryInstruction (#2337)', () => {
    test('puts the provider\'s own instruction in front of a question, a newline before Query: and no space after it', () => {
        const restoreConfig = snapshotAiConfig(aiConfig, {
            embeddingQueryInstruction                   : 'gemini task',
            'ollama.embeddingQueryInstruction'          : 'ollama task',
            'openAiCompatible.embeddingQueryInstruction': 'openai task'
        });

        try {
            expect(withQueryInstruction('defrag heal design', 'openAiCompatible'))
                .toBe('Instruct: openai task\nQuery:defrag heal design');
            expect(withQueryInstruction('defrag heal design', 'ollama'))
                .toBe('Instruct: ollama task\nQuery:defrag heal design');
            expect(withQueryInstruction('defrag heal design', 'gemini'))
                .toBe('Instruct: gemini task\nQuery:defrag heal design');
            // `embedText` refuses this provider by name; the question must not hide that behind an instruction.
            expect(withQueryInstruction('defrag heal design', 'unknown')).toBe('defrag heal design');
        } finally {
            restoreConfig();
        }
    });

    test('an empty instruction embeds the question byte for byte, whitespace included', () => {
        const question      = '  heal  design\n',
              restoreConfig = snapshotAiConfig(aiConfig, {
                  embeddingQueryInstruction                   : '',
                  'ollama.embeddingQueryInstruction'          : '',
                  'openAiCompatible.embeddingQueryInstruction': ''
              });

        try {
            ['openAiCompatible', 'ollama', 'gemini'].forEach(provider => {
                expect(withQueryInstruction(question, provider)).toBe(question);
            });
        } finally {
            restoreConfig();
        }
    });
});
