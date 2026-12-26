import {test, expect} from '@playwright/test';
import {spawnSync}    from 'node:child_process';
import fs             from 'node:fs';
import path           from 'node:path';
import Database       from 'better-sqlite3';

import {
    buildGraphFormerLoginIndex,
    expandGraphAgentIdentityVariants,
    hasFormerLoginMentionCandidate,
    readGraphAgentIdentityNodes,
    resolveGraphAgentIdentityAlias,
    resolveGraphFormerLoginMentions
} from '../../../../../../ai/services/graph/graphIdentityAliases.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..');

function createGraphDb() {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
    `);
    return db;
}

function seedIdentity(db, id, properties) {
    db.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
        id,
        JSON.stringify({
            id,
            label: 'AgentIdentity',
            properties
        })
    );
}

test.describe('ai/services/graph/graphIdentityAliases — graph-backed former-login & alias resolution', () => {
    test('pure consumers import without bootstrapping Neo or AiConfig', () => {
        const child = spawnSync(process.execPath, ['--input-type=module', '--eval', [
            'await import("./ai/services/graph/graphIdentityAliases.mjs");',
            'await import("./ai/scripts/lifecycle/revalidationSweep.mjs");',
            'process.stdout.write("IMPORT_SAFE");'
        ].join(' ')], {
            cwd     : REPO_ROOT,
            encoding: 'utf8'
        });

        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout).toBe('IMPORT_SAFE');
    });

    test('runtime consumers and helper have zero imports of identityRoots, identityRootsMigration, or retired agentFamilyResolution', () => {
        expect(fs.existsSync(path.join(REPO_ROOT, 'ai/services/graph/agentFamilyResolution.mjs'))).toBe(false);

        const files = [
            'ai/services/graph/graphIdentityAliases.mjs',
            'ai/services/knowledge-base/SearchService.mjs',
            'ai/services/memory-core/SummaryService.mjs',
            'ai/services/fleet/wireFleetOpenWorkSource.mjs',
            'ai/services/graph/GoldenPathSynthesizer.mjs'
        ];

        for (const relPath of files) {
            const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
            expect(source, `${relPath} must not import identityRoots.mjs`).not.toMatch(/from\s+['"][^'"]*identityRoots(?:\.mjs)?['"]/);
            expect(source, `${relPath} must not import identityRootsMigration.mjs`).not.toMatch(/from\s+['"][^'"]*identityRootsMigration(?:\.mjs)?['"]/);
            expect(source, `${relPath} must not import agentFamilyResolution.mjs`).not.toMatch(/from\s+['"][^'"]*agentFamilyResolution(?:\.mjs)?['"]/);
        }
    });

    test('resolves custom non-Neo tenant formerLogins from SQLite graph nodes and ignores absent Neo static handles', () => {
        const db = createGraphDb();

        try {
            seedIdentity(db, '@acme-orion', {
                accountType : 'agent',
                displayName : 'Orion',
                githubLogin : '@acme-orion',
                formerLogins: ['@acme-orion-v1', 'acme-orion-legacy']
            });
            seedIdentity(db, '@acme-lyra', {
                accountType : 'agent',
                displayName : 'Lyra',
                githubLogin : '@acme-lyra',
                formerLogins: ['@acme-lyra-old']
            });

            expect(resolveGraphAgentIdentityAlias(db, '@acme-orion-v1')).toEqual({
                id          : '@acme-orion',
                githubLogin : 'acme-orion',
                displayName : 'Orion',
                formerLogin : '@acme-orion-v1',
                formerLogins: ['@acme-orion-v1', '@acme-orion-legacy'],
                notice      : '@acme-orion-v1 resolved to @acme-orion (Orion)'
            });
            expect(resolveGraphAgentIdentityAlias(db, 'ACME-ORION-LEGACY')).toMatchObject({
                id         : '@acme-orion',
                githubLogin: 'acme-orion',
                displayName: 'Orion',
                formerLogin: '@acme-orion-legacy'
            });
            expect(resolveGraphAgentIdentityAlias(db, 'AGENT:@acme-lyra-old')).toMatchObject({
                id         : '@acme-lyra',
                githubLogin: 'acme-lyra',
                displayName: 'Lyra',
                formerLogin: '@acme-lyra-old'
            });

            // Current handles and unseeded Neo static handles return null
            expect(resolveGraphAgentIdentityAlias(db, '@acme-orion')).toBeNull();
            expect(resolveGraphAgentIdentityAlias(db, '@neo-fable')).toBeNull();
            expect(resolveGraphAgentIdentityAlias(db, '@neo-gpt')).toBeNull();
            expect(resolveGraphAgentIdentityAlias(db, '@neo-gemini-pro')).toBeNull();

            // Bidirectional variant expansion for custom tenant identities
            expect([...expandGraphAgentIdentityVariants(db, '@acme-orion')].sort()).toEqual([
                'acme-orion',
                'acme-orion-legacy',
                'acme-orion-v1'
            ]);
            expect([...expandGraphAgentIdentityVariants(db, 'acme-orion-v1')].sort()).toEqual([
                'acme-orion',
                'acme-orion-legacy',
                'acme-orion-v1'
            ]);
            // Unseeded Neo handle degrades to exact self-match only
            expect([...expandGraphAgentIdentityVariants(db, '@neo-gpt-euclid')]).toEqual(['neo-gpt-euclid']);
            expect(expandGraphAgentIdentityVariants(db, null)).toBeNull();
            expect(expandGraphAgentIdentityVariants(db, '')).toBeNull();
        } finally {
            db.close();
        }
    });

    test('resolveGraphFormerLoginMentions matches whole-token @-prefixed handles and ignores sibling prefixes, emails, paths, or bare ids', () => {
        const db = createGraphDb();

        try {
            seedIdentity(db, '@acme-orion', {
                accountType : 'agent',
                displayName : 'Orion',
                githubLogin : '@acme-orion',
                formerLogins: ['@acme-old']
            });
            seedIdentity(db, '@acme-lyra', {
                accountType : 'agent',
                displayName : 'Lyra',
                githubLogin : '@acme-lyra',
                formerLogins: ['@acme-lyra-v1']
            });

            const resolved = resolveGraphFormerLoginMentions(
                db,
                'What did @acme-old and @acme-lyra-v1 build with @acme-old-two and acme-old@acme.example?'
            );

            expect(resolved.aliases.map(a => ({formerLogin: a.formerLogin, id: a.id, displayName: a.displayName}))).toEqual([
                {formerLogin: '@acme-old',     id: '@acme-orion', displayName: 'Orion'},
                {formerLogin: '@acme-lyra-v1', id: '@acme-lyra',  displayName: 'Lyra'}
            ]);
            expect(resolved.expandedQuery).toContain('@acme-orion Orion');
            expect(resolved.expandedQuery).toContain('@acme-lyra Lyra');
            expect(resolved.notice).toBe(
                'Identity alias resolution: @acme-old resolves to @acme-orion (Orion); @acme-lyra-v1 resolves to @acme-lyra (Lyra).'
            );

            for (const nonMention of [
                'Ask @acme-old-two or email acme-old@acme.example',
                'the seat folder ~/.acme-ai/agents/acme-old/memory',
                'registry id acme-old beside githubUsername acme-orion',
                'What did @neo-fable build?'
            ]) {
                const unchanged = resolveGraphFormerLoginMentions(db, nonMention);
                expect(unchanged.aliases, nonMention).toEqual([]);
                expect(unchanged.expandedQuery, nonMention).toBe(nonMention);
                expect(unchanged.notice, nonMention).toBeNull();
            }

            expect(hasFormerLoginMentionCandidate('How does KB work?')).toBe(false);
            expect(hasFormerLoginMentionCandidate('email foo@bar.com')).toBe(false);
            expect(hasFormerLoginMentionCandidate('What did @acme-old build?')).toBe(true);
        } finally {
            db.close();
        }
    });

    test('fails closed on ambiguous formerLogins and reclaimed live logins, and degrades cleanly when graph is absent or unreadable', () => {
        const nodes = [
            {
                id        : '@acme-alpha',
                label     : 'AgentIdentity',
                properties: {
                    displayName : 'Alpha',
                    githubLogin : '@acme-alpha',
                    formerLogins: ['@acme-shared', '@acme-reclaimed', '@acme-alpha-only']
                }
            },
            {
                id        : '@acme-beta',
                label     : 'AgentIdentity',
                properties: {
                    displayName : 'Beta',
                    githubLogin : '@acme-beta',
                    formerLogins: ['@acme-shared']
                }
            },
            {
                id        : '@acme-reclaimed',
                label     : 'AgentIdentity',
                properties: {
                    displayName: 'Reclaimed Owner',
                    githubLogin: '@acme-reclaimed'
                }
            }
        ];

        const index = buildGraphFormerLoginIndex(nodes);
        expect(index.uniqueFormerByLower.has('acme-shared')).toBe(false);
        expect(index.uniqueFormerByLower.has('acme-reclaimed')).toBe(false);
        expect(index.uniqueFormerByLower.get('acme-alpha-only')?.id).toBe('@acme-alpha');

        // Ambiguous and reclaimed aliases never resolve or cross-expand
        expect(resolveGraphAgentIdentityAlias(nodes, '@acme-shared')).toBeNull();
        expect(resolveGraphAgentIdentityAlias(nodes, '@acme-reclaimed')).toBeNull();
        expect([...expandGraphAgentIdentityVariants(nodes, '@acme-shared')]).toEqual(['acme-shared']);
        expect([...expandGraphAgentIdentityVariants(nodes, '@acme-reclaimed')]).toEqual(['acme-reclaimed']);
        expect([...expandGraphAgentIdentityVariants(nodes, '@acme-alpha')].sort()).toEqual(['acme-alpha', 'acme-alpha-only']);

        // Absent / closed / unreadable store degrades cleanly
        expect(readGraphAgentIdentityNodes(null)).toEqual([]);
        expect(readGraphAgentIdentityNodes({db: null})).toEqual([]);
        expect(resolveGraphAgentIdentityAlias(null, '@acme-alpha-only')).toBeNull();
        expect([...expandGraphAgentIdentityVariants(null, '@acme-alpha')]).toEqual(['acme-alpha']);
        expect(resolveGraphFormerLoginMentions(null, 'What did @acme-alpha-only ship?')).toEqual({
            aliases      : [],
            expandedQuery: 'What did @acme-alpha-only ship?',
            notice       : null
        });
    });

    test('is row-order independent when one seat githubLogin spells another seat canonical ID, excludes foreign canonical IDs through current and former input, and preserves unique login expansion', () => {
        const
            rowA = {
                id        : '@river',
                label     : 'AgentIdentity',
                properties: {
                    accountType : 'agent',
                    displayName : 'River',
                    githubLogin : 'river-new',
                    formerLogins: ['river-old']
                }
            },
            rowB = {
                id        : '@river-new',
                label     : 'AgentIdentity',
                properties: {
                    accountType : 'agent',
                    displayName : 'River New',
                    githubLogin : 'second-current',
                    formerLogins: []
                }
            },
            rowUnique = {
                id        : '@cedar',
                label     : 'AgentIdentity',
                properties: {
                    accountType : 'agent',
                    displayName : 'Cedar',
                    githubLogin : 'cedar-gh',
                    formerLogins: ['cedar-old']
                }
            };

        for (const order of [
            [rowA, rowB, rowUnique],
            [rowB, rowA, rowUnique]
        ]) {
            const db = createGraphDb();

            try {
                for (const node of order) {
                    seedIdentity(db, node.id, node.properties);
                }

                for (const source of [order, db]) {
                    // Row A current and former inputs never emit Row B's canonical ID ('river-new')
                    expect([...expandGraphAgentIdentityVariants(source, '@river')].sort()).toEqual(['river', 'river-old']);
                    expect([...expandGraphAgentIdentityVariants(source, 'river')].sort()).toEqual(['river', 'river-old']);
                    expect([...expandGraphAgentIdentityVariants(source, '@river-old')].sort()).toEqual(['river', 'river-old']);
                    expect([...expandGraphAgentIdentityVariants(source, 'river-old')].sort()).toEqual(['river', 'river-old']);

                    // Generic lookup on colliding spelling declines ambiguous cross-seat expansion
                    expect([...expandGraphAgentIdentityVariants(source, '@river-new')]).toEqual(['river-new']);
                    expect([...expandGraphAgentIdentityVariants(source, 'river-new')]).toEqual(['river-new']);

                    // Caller-known namespace lookup resolves deterministically without emitting foreign canonical IDs
                    expect([...expandGraphAgentIdentityVariants(source, '@river-new', {matchBy: 'identity'})].sort()).toEqual([
                        'river-new',
                        'second-current'
                    ]);
                    expect([...expandGraphAgentIdentityVariants(source, '@river', {matchBy: 'identity'})].sort()).toEqual([
                        'river',
                        'river-old'
                    ]);
                    expect([...expandGraphAgentIdentityVariants(source, 'river-new', {matchBy: 'login'})].sort()).toEqual([
                        'river',
                        'river-old'
                    ]);
                    expect([...expandGraphAgentIdentityVariants(source, 'second-current', {matchBy: 'login'})].sort()).toEqual([
                        'river-new',
                        'second-current'
                    ]);

                    // Row B unique current login resolves Row B without bleeding into Row A
                    expect([...expandGraphAgentIdentityVariants(source, '@second-current')].sort()).toEqual([
                        'river-new',
                        'second-current'
                    ]);

                    // Existing unique non-colliding login expansion stays intact
                    expect([...expandGraphAgentIdentityVariants(source, '@cedar')].sort()).toEqual([
                        'cedar',
                        'cedar-gh',
                        'cedar-old'
                    ]);
                    expect([...expandGraphAgentIdentityVariants(source, '@cedar-old')].sort()).toEqual([
                        'cedar',
                        'cedar-gh',
                        'cedar-old'
                    ]);

                    // Negative control stays self-only
                    expect([...expandGraphAgentIdentityVariants(source, '@lake')]).toEqual(['lake']);

                    // Former-login alias and mention helpers stay deterministic and ignore live colliding handles
                    expect(resolveGraphAgentIdentityAlias(source, '@river-old')).toMatchObject({
                        id         : '@river',
                        githubLogin: 'river-new',
                        formerLogin: '@river-old'
                    });
                    expect(resolveGraphAgentIdentityAlias(source, '@river-new')).toBeNull();
                    expect(resolveGraphAgentIdentityAlias(source, '@lake')).toBeNull();

                    const mentions = resolveGraphFormerLoginMentions(source, 'Ask @river-old, @river-new, and @lake');
                    expect(mentions.aliases.map(alias => ({formerLogin: alias.formerLogin, id: alias.id}))).toEqual([
                        {formerLogin: '@river-old', id: '@river'}
                    ]);
                    expect(mentions.expandedQuery).toBe('Ask @river-old, @river-new, and @lake (@river River)');
                }
            } finally {
                db.close();
            }
        }
    });
});
