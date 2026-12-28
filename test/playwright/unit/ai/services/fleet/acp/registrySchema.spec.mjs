import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import path           from 'node:path';
import {
    FOREIGN_TEXT_LIMITS,
    evaluateAgentRunnability,
    mergeRegistryEntries,
    parseRegistryDocument,
    resolvePlatformTargets,
    sanitizeForeignText,
    validateHttpsUrl,
    validateRegistryEntry
}                     from '../../../../../../../ai/services/fleet/acp/registrySchema.mjs';

const SNAPSHOT_PATH = path.resolve(process.cwd(), 'ai/services/fleet/acp/registrySnapshot.json');

/**
 * @summary Builds a minimal valid ACP registry agent entry for pure schema tests.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function makeEntry(overrides = {}) {
    return {
        authors     : ['Example Maintainer'],
        description : 'An example ACP coding agent',
        distribution: {
            npx: {
                args   : ['--acp'],
                package: '@example/acp-agent@1.0.0'
            }
        },
        icon   : 'https://cdn.agentclientprotocol.com/registry/v1/latest/example.svg',
        id     : 'example-agent',
        license: 'MIT',
        name   : 'Example Agent',
        version: '1.0.0',
        ...overrides
    }
}

test.describe('ACP registrySchema — pure validation, sanitization, and runnability', () => {
    test('AC-1: bundled copy of the real ACP registry validates all 46 entries with exact macOS, Linux, and Windows runnable counts', () => {
        const raw    = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
        const parsed = parseRegistryDocument(raw);

        expect(parsed.ok).toBe(true);
        expect(parsed.version).toBe('1.0.0');
        expect(parsed.rejected).toEqual([]);
        expect(parsed.agents).toHaveLength(46);

        const countRunnable = (platform, arch, availableCommands = {npx: true, uvx: true}) =>
            parsed.agents.filter(entry =>
                evaluateAgentRunnability(entry, {arch, availableCommands, platform}).runnable
            ).length;

        // With npx and uvx available on the host:
        expect(countRunnable('darwin', 'arm64')).toBe(46);
        expect(countRunnable('darwin', 'x64')).toBe(45);
        expect(countRunnable('linux',  'x64')).toBe(46);
        expect(countRunnable('linux',  'arm64')).toBe(44);
        expect(countRunnable('win32',  'x64')).toBe(45);
        expect(countRunnable('win32',  'arm64')).toBe(36);

        // Without uvx, the two uvx-only agents drop out and explain why:
        expect(countRunnable('darwin', 'arm64', {npx: true, uvx: false})).toBe(44);
        expect(countRunnable('linux',  'x64',   {npx: true, uvx: false})).toBe(44);
        expect(countRunnable('win32',  'x64',   {npx: true, uvx: false})).toBe(43);

        const uvxOnly = parsed.agents.filter(entry => entry.distribution.uvx && !entry.distribution.binary && !entry.distribution.npx);

        expect(uvxOnly).toHaveLength(2);
        for (const agent of uvxOnly) {
            const evalRes = evaluateAgentRunnability(agent, {
                arch             : 'arm64',
                availableCommands: {npx: true, uvx: false},
                platform         : 'darwin'
            });

            expect(evalRes).toEqual({
                method  : null,
                reason  : 'uvx missing',
                runnable: false,
                target  : null
            })
        }

        // Binary-only agent missing a platform build explains why:
        const kiro = parsed.agents.find(entry => entry.id === 'kiro');
        expect(kiro).toBeTruthy();
        expect(evaluateAgentRunnability(kiro, {
            arch             : 'x64',
            availableCommands: {npx: true, uvx: true},
            platform         : 'win32'
        })).toEqual({
            method  : null,
            reason  : 'no build for windows-x86_64',
            runnable: false,
            target  : null
        })
    });

    test('AC-3: entries whose binary archive is not https are refused while valid siblings survive', () => {
        const schemes = [
            'http://example.com/agent.tar.gz',
            'file:///etc/passwd',
            'ftp://example.com/agent.zip',
            'javascript:alert(1)',
            '/relative/path.tar.gz'
        ];

        for (const archive of schemes) {
            const result = validateRegistryEntry(makeEntry({
                distribution: {
                    binary: {
                        'darwin-aarch64': {
                            archive,
                            cmd: './agent'
                        }
                    }
                },
                id: 'bad-archive'
            }));

            expect(result.ok, `archive "${archive}" must be refused`).toBe(false);
            expect(result.reason).toMatch(/https|valid URL/i)
        }

        const doc = parseRegistryDocument({
            agents: [
                makeEntry({id: 'good-agent', name: 'Good Agent'}),
                makeEntry({
                    distribution: {
                        binary: {
                            'linux-x86_64': {
                                archive: 'http://insecure.example.com/bin.tgz',
                                cmd    : './bin'
                            }
                        }
                    },
                    id  : 'http-archive-agent',
                    name: 'HTTP Archive'
                }),
                {id: 'broken-entry', name: 123}
            ],
            version: '1.0.0'
        });

        expect(doc.ok).toBe(true);
        expect(doc.agents.map(a => a.id)).toEqual(['good-agent']);
        expect(doc.rejected).toHaveLength(2);
        expect(doc.rejected[0]).toMatchObject({id: 'http-archive-agent'});
        expect(doc.rejected[0].reason).toContain('https');
        expect(doc.rejected[1]).toMatchObject({id: 'broken-entry'})
    });

    test('AC-5: names, descriptions, authors, and icons are sanitized as bounded plain foreign text with control characters removed', () => {
        const dirtyName = `A\u0000gent\u001B[31m\t\r\n\u202EEvil${'x'.repeat(200)}`;
        const dirtyDesc = `Line1\u0007\nLine2\u0085\u2066RTL${'y'.repeat(800)}`;

        const validated = validateRegistryEntry(makeEntry({
            authors    : [`Dev\u0000One\u001F${'a'.repeat(300)}`],
            description: dirtyDesc,
            icon       : 'https://cdn.agentclientprotocol.com/registry/v1/latest/icon.svg\u0000\n',
            id         : 'foreign-text-agent',
            name       : dirtyName
        }));

        expect(validated.ok).toBe(true);
        expect(validated.entry.name.length).toBeLessThanOrEqual(FOREIGN_TEXT_LIMITS.name);
        expect(validated.entry.description.length).toBeLessThanOrEqual(FOREIGN_TEXT_LIMITS.description);
        expect(validated.entry.authors[0].length).toBeLessThanOrEqual(FOREIGN_TEXT_LIMITS.author);
        expect(validated.entry.icon).toBe('https://cdn.agentclientprotocol.com/registry/v1/latest/icon.svg');

        const controlRe = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
        expect(controlRe.test(validated.entry.name)).toBe(false);
        expect(controlRe.test(validated.entry.description)).toBe(false);
        expect(controlRe.test(validated.entry.authors[0])).toBe(false);
        expect(controlRe.test(validated.entry.icon)).toBe(false);

        // Non-https / inline SVG / data: icon is refused
        for (const badIcon of ['http://example.com/a.svg', 'data:image/svg+xml,<svg/>', 'javascript:alert(1)', '<svg onload=alert(1)>']) {
            const bad = validateRegistryEntry(makeEntry({icon: badIcon, id: 'bad-icon'}));

            expect(bad.ok, `icon "${badIcon}" must be refused`).toBe(false)
        }

        expect(sanitizeForeignText('  hello\x00\tworld  ', 10)).toBe('hello worl');
        expect(validateHttpsUrl(`https://example.com/${'a'.repeat(600)}`, 'icon').ok).toBe(false);

        // Shared isHiddenCodePoint() strips zero-width space, word joiner, soft hyphen, tag chars, and Hangul filler
        const hiddenCases = [
            {expected: 'AlphaBeta', input: 'Alpha\u200BBeta', label: 'zero-width space'},
            {expected: 'WordJoin', input: 'Word\u2060Join', label: 'word joiner'},
            {expected: 'SoftHyphen', input: 'Soft\u00ADHyphen', label: 'soft hyphen'},
            {expected: 'TagClean', input: 'Tag\u{E0061}\u{E0062}Clean', label: 'tag characters'}
        ];

        for (const {expected, input, label} of hiddenCases) {
            const res = validateRegistryEntry(makeEntry({
                description: `Desc ${input}`,
                id         : 'hidden-char-agent',
                name       : input
            }));

            expect(res.ok, `${label} entry remains valid after stripping`).toBe(true);
            expect(res.entry.name, `${label} stripped from name`).toBe(expected);
            expect(res.entry.description, `${label} stripped from description`).toBe(`Desc ${expected}`)
        }

        // A name consisting solely of Hangul filler collapses to empty and is refused.
        const hangulOnly = validateRegistryEntry(makeEntry({id: 'hangul-filler', name: '\u3164\u3164'}));
        expect(hangulOnly.ok).toBe(false);
        expect(hangulOnly.reason).toContain('name')
    });

    test('executable fields (cmd, package, args, env values) arrive verbatim or are refused when past the limit', () => {
        const
            longArg     = 'a'.repeat(600),
            longJsonEnv = JSON.stringify({
                featureFlags: {multiWindow: true, telemetry: false},
                nestedConfig: 'x'.repeat(800)
            }),
            rawEntry    = makeEntry({
                distribution: {
                    binary: {
                        'darwin-aarch64': {
                            archive: 'https://example.com/agent.tar.gz',
                            args   : ['keep  two  spaces', 'line1\nline2', longArg],
                            cmd    : './my  agent  bin',
                            env    : {
                                JSON_CFG : longJsonEnv,
                                MULTILINE: 'first\nsecond  spaced'
                            }
                        }
                    },
                    npx: {
                        args   : ['keep  two  spaces', 'row1\nrow2', longArg],
                        env    : {JSON_CFG: longJsonEnv},
                        package: '@scope/my-agent@1.2.3'
                    }
                },
                id: 'verbatim-exec'
            });

        expect(longJsonEnv.length).toBeGreaterThan(800);

        const validated = validateRegistryEntry(rawEntry);

        expect(validated.ok).toBe(true);
        expect(validated.entry.distribution.binary['darwin-aarch64'].cmd).toBe('./my  agent  bin');
        expect(validated.entry.distribution.binary['darwin-aarch64'].args).toEqual(['keep  two  spaces', 'line1\nline2', longArg]);
        expect(validated.entry.distribution.binary['darwin-aarch64'].env).toEqual({
            JSON_CFG : longJsonEnv,
            MULTILINE: 'first\nsecond  spaced'
        });
        expect(validated.entry.distribution.npx.package).toBe('@scope/my-agent@1.2.3');
        expect(validated.entry.distribution.npx.args).toEqual(['keep  two  spaces', 'row1\nrow2', longArg]);
        expect(validated.entry.distribution.npx.env.JSON_CFG).toBe(longJsonEnv);

        // One character past each executable limit is refused with an explicit reason (never silently truncated).
        const overArg = validateRegistryEntry(makeEntry({
            distribution: {npx: {args: ['x'.repeat(FOREIGN_TEXT_LIMITS.arg + 1)], package: '@example/a'}}
        }));
        expect(overArg.ok).toBe(false);
        expect(overArg.reason).toContain('exceeds');

        const overEnv = validateRegistryEntry(makeEntry({
            distribution: {npx: {env: {BIG: 'x'.repeat(FOREIGN_TEXT_LIMITS.envValue + 1)}, package: '@example/a'}}
        }));
        expect(overEnv.ok).toBe(false);
        expect(overEnv.reason).toContain('exceeds');

        const overCmd = validateRegistryEntry(makeEntry({
            distribution: {
                binary: {
                    'darwin-aarch64': {
                        archive: 'https://example.com/a.tar.gz',
                        cmd    : 'x'.repeat(FOREIGN_TEXT_LIMITS.cmd + 1)
                    }
                }
            }
        }));
        expect(overCmd.ok).toBe(false);
        expect(overCmd.reason).toContain('exceeds');

        const overPkg = validateRegistryEntry(makeEntry({
            distribution: {npx: {package: 'x'.repeat(FOREIGN_TEXT_LIMITS.package + 1)}}
        }));
        expect(overPkg.ok).toBe(false);
        expect(overPkg.reason).toContain('exceeds')
    });

    test('rejects unsupported schema versions, invalid sha256 digests, and duplicate ids', () => {
        expect(parseRegistryDocument({agents: [], version: '2.0.0'})).toMatchObject({ok: false});
        expect(parseRegistryDocument({agents: []})).toMatchObject({ok: false});
        expect(parseRegistryDocument({version: '1.0.0'})).toMatchObject({ok: false});

        const badSha = validateRegistryEntry(makeEntry({
            distribution: {
                binary: {
                    'linux-x86_64': {
                        archive: 'https://example.com/a.tar.gz',
                        cmd    : './a',
                        sha256 : 'not-a-sha256'
                    }
                }
            }
        }));
        expect(badSha.ok).toBe(false);
        expect(badSha.reason).toContain('sha256');

        const dupDoc = parseRegistryDocument({
            agents : [makeEntry({id: 'dup'}), makeEntry({id: 'dup', name: 'Second'})],
            version: '1.0.0'
        });
        expect(dupDoc.ok).toBe(true);
        expect(dupDoc.agents).toHaveLength(1);
        expect(dupDoc.rejected).toEqual([{id: 'dup', reason: 'duplicate agent id'}])
    });

    test('resolvePlatformTargets normalizes both Node and ACP platform conventions and mergeRegistryEntries sorts by name', () => {
        expect(resolvePlatformTargets('darwin', 'arm64')).toEqual({
            arch    : 'aarch64',
            label   : 'darwin-aarch64',
            platform: 'darwin',
            targets : ['darwin-aarch64']
        });
        expect(resolvePlatformTargets('linux', 'x64')).toEqual({
            arch    : 'x86_64',
            label   : 'linux-x86_64',
            platform: 'linux',
            targets : ['linux-x86_64', 'linux-x86_64-musl']
        });
        expect(resolvePlatformTargets('win32', 'x64')).toEqual({
            arch    : 'x86_64',
            label   : 'windows-x86_64',
            platform: 'windows',
            targets : ['windows-x86_64']
        });

        const merged = mergeRegistryEntries(
            [makeEntry({id: 'z-id', name: 'Zeta'}), makeEntry({id: 'a-id', name: 'Alpha'})],
            [makeEntry({id: 'z-id', name: 'Beta Override'})]
        );
        expect(merged.map(a => ({id: a.id, name: a.name, overridesPublic: a.overridesPublic, source: a.source}))).toEqual([
            {id: 'a-id', name: 'Alpha', overridesPublic: false, source: 'public'},
            {id: 'z-id', name: 'Beta Override', overridesPublic: true, source: 'private'}
        ])
    })
});
