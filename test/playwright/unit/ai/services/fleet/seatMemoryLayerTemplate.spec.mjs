import {test, expect} from '@playwright/test';
import {
    isAntigravityMemoryLoader,
    renderAntigravityMemoryLoader,
    renderCodexMemoryBootSection,
    renderMemoryIndexMd,
    renderAboutThisLayerMd
} from '../../../../../../ai/services/fleet/seatMemoryLayerTemplate.mjs';

test.describe('seatMemoryLayerTemplate — Codex home instruction memory', () => {
    test('Codex birth files describe only the supported AGENTS.md loading mechanism', () => {
        for (const harness of ['codex', 'codex-desktop']) {
            const index = renderMemoryIndexMd({harness}),
                  about = renderAboutThisLayerMd({harness});

            expect(index).toContain('AGENTS.md');
            expect(index).not.toContain('seat-pointers.md');
            expect(index).not.toMatch(/17KB|24\.6KB|post-compact|post-compact reload/i);
            expect(about).toContain('AGENTS.md');
            expect(about).toContain('complete contents inline');
            expect(about).toContain("detail: 'summary'");
            expect(about).toContain("plus `agentIdentity` when author-scoped");
            expect(about).toMatch(/post-compaction\s+reload has not been verified/);
            expect(about).not.toMatch(/17KB|24\.6KB|wc -c/i)
        }
    });

    test('the projected section carries each complete boot file in the declared load order', () => {
        const bootFiles = {
            'MEMORY.md'  : '# Exact memory bytes\nsecond line\n',
            'identity.md': '# Bearer identity\nkept verbatim\n'
        },
              section = renderCodexMemoryBootSection({bootFiles, memoryDir: '/seat/memory'});

        expect(section).toContain('Source directory: `/seat/memory`');
        expect(section).toContain('Resolve relative file references against this directory.');
        expect(section.indexOf('### MEMORY.md')).toBeLessThan(section.indexOf('### identity.md'));
        expect(section).toContain(bootFiles['MEMORY.md']);
        expect(section).toContain(bootFiles['identity.md'])
    });

    test('the projection renderer requires a resolvable source directory', () => {
        expect(() => renderCodexMemoryBootSection({bootFiles: {'MEMORY.md': '', 'identity.md': ''}}))
            .toThrow("'memoryDir' must be an absolute path")
    })
});

test.describe('seatMemoryLayerTemplate — Antigravity native Markdown memory', () => {
    test('birth files describe only the native workspace GEMINI.md includes', () => {
        const
            index = renderMemoryIndexMd({harness: 'antigravity'}),
            about = renderAboutThisLayerMd({harness: 'antigravity'});

        expect(index).toContain('GEMINI.md');
        expect(index).toContain('identity.md');
        expect(about).toContain('GEMINI.md');
        expect(about).toContain('@include');
        expect(about).toContain('MEMORY.md');
        expect(about).toContain('identity.md');
        expect(about).toContain("detail: 'summary'");
        expect(about).toContain("plus `agentIdentity` when author-scoped");
        expect(`${index}\n${about}`).not.toMatch(/AGENTS\.md|opencode\.jsonc|config\.toml|PostCompact|17KB|24\.6KB|post-compact/i)
    });

    test('the GEMINI.md loader carries the guard card for its own seat in under 2 KB', () => {
        const loader = renderAntigravityMemoryLoader({identity: 'neo-example-seat', memoryDir: '/seats/neo-example-seat/memory'});

        expect(loader).toContain('"Subagent helper for @neo-example-seat: a bounded task helper, not @neo-example-seat and never a copy."');
        expect(loader).toContain('**One writer per checkout.**');
        expect(loader).toContain('`Model: "flash"`');
        expect(loader).toContain('`ESCALATE_TO_CARBON: <blocker and files>`');
        expect(loader).toContain('**No `schedule` polling.**');
        expect(loader).toMatch(/\n\n@\[Seat memory\]\(\/seats\/neo-example-seat\/memory\/MEMORY\.md\)\n@\[Bearer identity\]\(\/seats\/neo-example-seat\/memory\/identity\.md\)\n$/);
        expect(new Set(loader.match(/@[\w-]+/g))).toEqual(new Set(['@neo-example-seat']));
        expect(Buffer.byteLength(loader)).toBeLessThan(2048)
    });

    test('a GEMINI.md is a Fleet rendering only while nobody has edited it', () => {
        const loader = renderAntigravityMemoryLoader({identity: 'neo-example-seat', memoryDir: '/seats/neo-example-seat/memory'});

        expect(isAntigravityMemoryLoader(loader)).toBe(true);
        expect(isAntigravityMemoryLoader(renderAntigravityMemoryLoader({identity: 'neo-other-seat', memoryDir: '/elsewhere/memory'}))).toBe(true);
        expect(isAntigravityMemoryLoader(`${loader}A resident's own rule.\n`)).toBe(false);
        expect(isAntigravityMemoryLoader(loader.replace('One writer per checkout', 'Two writers per checkout'))).toBe(false);
        expect(isAntigravityMemoryLoader('# Project rules\n\nUse tabs.\n')).toBe(false)
    });
});
