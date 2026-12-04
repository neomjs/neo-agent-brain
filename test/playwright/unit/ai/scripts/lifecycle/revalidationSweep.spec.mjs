import {setup} from '../../../../setup.mjs';

const appName = 'RevalidationSweepTest';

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

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    SWEEP_VERSION,
    bodyMatches,
    buildNotificationBody,
    parseArgs,
    resolveIdentitiesForFamily,
    resolveIdentityForFamily,
    revalidationSweep
} from '../../../../../../ai/scripts/lifecycle/revalidationSweep.mjs';
import {compileFoundingFamilySeed} from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {familyMembershipKey}       from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';

const TARGET = {planeId: 'revalidation-sweep-fixture', dataRoot: '/fixture/revalidation-sweep'};

/**
 * @summary Builds a coherent admitted-family observation (`{source, members}`) matching the
 * live member population without importing or falling back to `identityRoots.mjs`.
 */
function buildQualifiedObservation(entries = []) {
    const
        withSubject = entries.map((entry, index) => ({
            ...entry,
            subject: {
                authProvider   : 'github',
                providerBaseUrl: 'https://api.github.com',
                providerUserId : String(entry.providerUserId ?? (1000 + index))
            }
        })),
        founding = compileFoundingFamilySeed({
            identities: withSubject.map(entry => ({
                id        : entry.id,
                type      : 'AgentIdentity',
                properties: {accountType: 'agent', modelFamily: entry.family}
            })),
            subjects: withSubject.map(entry => ({
                identityKey: entry.id,
                subject    : entry.subject
            }))
        }),
        revision = 1 + withSubject.length,
        subjects = withSubject.map((entry, index) => {
            const binding = {
                subject    : {...entry.subject, providerUsername: entry.id.replace(/^@/, '')},
                seatId     : `seat-${entry.subject.providerUserId}`,
                incarnation: `inc-${entry.subject.providerUserId}`
            };
            const bindingId = familyMembershipKey({planeId: TARGET.planeId, ...binding});
            return {
                subject           : entry.subject,
                membershipRevision: 1,
                admissionRevision : 1,
                bindings          : [{bindingId, binding, currentSeatId: binding.seatId}],
                source            : {
                    baselineSince: 10,
                    revision,
                    memberships : [{bindingId, since: 10, until: null}],
                    declarations: [{
                        admissionId      : `admission-${entry.subject.providerUserId}`,
                        bindingId,
                        operatorPrincipal: 'operator',
                        since            : 10,
                        revision         : 2 + index,
                        family           : entry.family,
                        model            : null
                    }],
                    corrections: []
                }
            };
        }),
        subjectBindings = withSubject.map(entry => ({
            identityId    : entry.id,
            subject       : entry.subject,
            formerBaseUrls: []
        })),
        members = withSubject.map(entry => ({
            id        : entry.id,
            type      : 'AgentIdentity',
            properties: {
                accountType        : 'agent',
                participationStatus: entry.participationStatus ?? 'active',
                since              : entry.since ?? null
            }
        }));

    return {
        source: {
            state: 'available',
            subjectBindings,
            snapshot: {
                version           : 1,
                target            : TARGET,
                revision,
                baselineSince     : 10,
                founding,
                foundingRevision  : 1,
                foundingProvenance: {
                    sourceRevision: 'reviewed-fixture',
                    installedAt   : 1,
                    issuer        : 'fixture-fleet',
                    lineageHead   : 'identity-family-lineage-head-' + 'a'.repeat(64)
                },
                counts: {
                    subjects        : subjects.length,
                    admittedSubjects: subjects.length,
                    memberships     : subjects.length,
                    declarations    : subjects.length,
                    corrections     : 0
                },
                subjects
            }
        },
        members
    };
}

function buildStandardRosterContext({geminiSince = '2026-05-18T00:00:00.000Z'} = {}) {
    return buildQualifiedObservation([
        {id: '@neo-gemini-julia',    family: 'gemini', providerUserId: '2001', since: geminiSince},
        {id: '@neo-gemini-maryam',   family: 'gemini', providerUserId: '2002', since: geminiSince},
        {id: '@neo-opus-ada',        family: 'claude', providerUserId: '3001'},
        {id: '@neo-opus-grace',      family: 'claude', providerUserId: '3002'},
        {id: '@neo-opus-vega',       family: 'claude', providerUserId: '3003'},
        {id: '@neo-fable-mnemosyne', family: 'claude', providerUserId: '3004'},
        {id: '@neo-fable-clio',      family: 'claude', providerUserId: '3005'}
    ]);
}

test.describe('Neo.ai.scripts.revalidationSweep', () => {
    test.describe('parseArgs (commander-backed)', () => {
        test('defaults to dry-run with neomjs/neo repo', () => {
            const args = parseArgs(['--family', 'gemini']);
            expect(args.family).toBe('gemini');
            expect(args.dryRun).toBe(true);
            expect(args.repo).toBe('neomjs/neo');
        });

        test('--apply flips dryRun to false', () => {
            const args = parseArgs(['--family', 'gemini', '--apply']);
            expect(args.dryRun).toBe(false);
        });

        test('parses since / until / repo', () => {
            const args = parseArgs([
                '--family', 'gpt',
                '--since', '2026-01-01T00:00:00.000Z',
                '--until', '2026-02-01T00:00:00.000Z',
                '--repo', 'foo/bar'
            ]);
            expect(args.family).toBe('gpt');
            expect(args.since).toBe('2026-01-01T00:00:00.000Z');
            expect(args.until).toBe('2026-02-01T00:00:00.000Z');
            expect(args.repo).toBe('foo/bar');
        });

        test('short flags -f and -r work alongside long forms', () => {
            const args = parseArgs(['-f', 'gemini', '-r', 'foo/bar', '--apply']);
            expect(args.family).toBe('gemini');
            expect(args.repo).toBe('foo/bar');
            expect(args.dryRun).toBe(false);
        });

        test('--dry-run is an accepted no-op (default behavior)', () => {
            const args = parseArgs(['--family', 'gemini', '--dry-run']);
            expect(args.dryRun).toBe(true);
        });

        test('rejects unknown flag (commander unknown-option semantics)', () => {
            // Operator typo like `--aply` would silently degrade to dry-run with the
            // hand-rolled parser; commander rejects with code `commander.unknownOption`.
            expect(() => parseArgs(['--family', 'gemini', '--aply'])).toThrow();
        });

        test('rejects missing required --family (commander missing-required-option)', () => {
            expect(() => parseArgs(['--since', '2026-01-01T00:00:00.000Z'])).toThrow();
        });

        test('rejects --family with no value (commander missing-arg semantics)', () => {
            // Trailing required-option with no value triggers commander missing-arg.
            expect(() => parseArgs(['--family'])).toThrow();
        });
    });

    test.describe('bodyMatches', () => {
        test('matches body with Unresolved Liveness section naming the family', () => {
            const body = [
                '## Some Section',
                '...',
                '## Unresolved Liveness',
                '- `gemini`: participationStatus operator_benched since 2026-05-18T00:00:00.000Z ...',
                '',
                '## Next Section'
            ].join('\n');
            expect(bodyMatches(body, 'gemini')).toBe(true);
        });

        test('does not match when family is only in Signal Ledger, not Liveness', () => {
            const body = [
                '## Signal Ledger',
                '- `gemini`: APPROVED by @neo-gemini-julia',
                '',
                '## Unresolved Liveness',
                '(empty)'
            ].join('\n');
            expect(bodyMatches(body, 'gemini')).toBe(false);
        });

        test('does not match when no Unresolved Liveness section exists', () => {
            expect(bodyMatches('## Some Section\nblah\n## Other\ncontent', 'gemini')).toBe(false);
        });

        test('does not match empty / null body', () => {
            expect(bodyMatches('',   'gemini')).toBe(false);
            expect(bodyMatches(null, 'gemini')).toBe(false);
        });

        test('matches gpt family in Liveness section without spilling onto gemini', () => {
            const body = '## Unresolved Liveness\n- `gpt`: operator_benched ...';
            expect(bodyMatches(body, 'gpt')).toBe(true);
            expect(bodyMatches(body, 'gemini')).toBe(false);
        });
    });

    test.describe('resolveIdentityForFamily', () => {
        test('resolves gemini family to @neo-gemini-julia and fans out to both active Gemini identities', () => {
            const context  = buildStandardRosterContext();
            const identity = resolveIdentityForFamily('gemini', context);
            expect(identity.id).toBe('@neo-gemini-julia');
            expect(identity.properties.modelFamily).toBe('gemini');
            expect(resolveIdentitiesForFamily('gemini', context).map(entry => entry.id)).toEqual([
                '@neo-gemini-julia',
                '@neo-gemini-maryam'
            ]);
        });

        test('resolves claude family to @neo-opus-ada', () => {
            const context  = buildStandardRosterContext();
            const identity = resolveIdentityForFamily('claude', context);
            expect(identity.id).toBe('@neo-opus-ada');
        });

        test('fans out to all active Claude identities without double-counting the family', () => {
            const context          = buildStandardRosterContext();
            const claudeIdentities = resolveIdentitiesForFamily('claude', context);

            expect(claudeIdentities.map(identity => identity.id)).toEqual([
                '@neo-opus-ada',
                '@neo-opus-grace',
                '@neo-opus-vega',
                '@neo-fable-mnemosyne',
                '@neo-fable-clio'
            ]);
            expect(resolveIdentityForFamily('claude', context).id).toBe('@neo-opus-ada');
            expect(claudeIdentities.every(identity => identity.properties.participationStatus === 'active')).toBe(true);
            expect(claudeIdentities.every(identity => identity.properties.modelFamily === 'claude')).toBe(true);
        });

        test('throws on unknown family', () => {
            const context = buildStandardRosterContext();
            expect(() => resolveIdentityForFamily('unknown-family', context)).toThrow(/No AgentIdentity/);
        });

        test('fails closed on missing or unavailable source and missing members instead of falling back to identityRoots', () => {
            const context = buildStandardRosterContext();

            try {
                resolveIdentitiesForFamily('gemini');
                expect.unreachable('Expected family-source-uninitialized');
            } catch (error) {
                expect(error.code).toBe('family-source-uninitialized');
            }

            try {
                resolveIdentityForFamily('claude', {
                    source : {state: 'unavailable', code: 'publication-restore-fenced'},
                    members: context.members
                });
                expect.unreachable('Expected publication-restore-fenced');
            } catch (error) {
                expect(error.code).toBe('publication-restore-fenced');
            }

            try {
                resolveIdentitiesForFamily('gemini', {source: context.source, members: null});
                expect.unreachable('Expected member-population-unavailable');
            } catch (error) {
                expect(error.code).toBe('member-population-unavailable');
            }

            // Flat modelFamily on an unbound member row never confers family membership
            const unboundWithFlat = [
                ...context.members,
                {id: '@unbound-spoof', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'spoof-fam', participationStatus: 'active'}}
            ];
            expect(() => resolveIdentitiesForFamily('spoof-fam', {source: context.source, members: unboundWithFlat}))
                .toThrow(/No AgentIdentity/);
        });
    });

    test.describe('buildNotificationBody', () => {
        test('includes identity + family + since + signal options + version', () => {
            const body = buildNotificationBody({
                family       : 'gemini',
                identityLogin: '@neo-gemini-julia',
                since        : '2026-05-18T00:00:00.000Z',
                sweepAt      : '2026-06-01T12:00:00.000Z'
            });
            expect(body).toContain('@neo-gemini-julia');
            expect(body).toContain('`gemini`');
            expect(body).toContain('2026-05-18T00:00:00.000Z');
            expect(body).toContain('2026-06-01T12:00:00.000Z');
            expect(body).toContain('[GRADUATION_APPROVED');
            expect(body).toContain('[GRADUATION_DEFERRED');
            expect(body).toContain('[GRADUATION_ABSTAIN');
            expect(body).toContain('Epic #11796 AC6');
            expect(body).toContain(`v${SWEEP_VERSION}`);
        });

        test('includes same-family aggregation note for multi-active notification fan-out', () => {
            const body = buildNotificationBody({
                family        : 'claude',
                identityLogins: ['@neo-opus-ada', '@neo-opus-grace', '@neo-opus-vega'],
                since         : '2026-05-18T00:00:00.000Z',
                sweepAt       : '2026-06-01T12:00:00.000Z'
            });
            expect(body).toContain('@neo-opus-ada, @neo-opus-grace, @neo-opus-vega');
            expect(body).toContain('Same-family aggregation note');
            expect(body).toContain('no active same-family identity holds unresolved DEFERRED / VETO');
        });
    });

    test.describe('revalidationSweep end-to-end (mock io)', () => {
        test('emits DRY_RUN_WOULD_NOTIFY for matching candidates without posting', async () => {
            const {source: familySource, members} = buildStandardRosterContext();
            const fakeIo = {
                searchIssues: () => [
                    { number: 11796, title: 'Epic A', body: '## Unresolved Liveness\n- `gemini`: bench since X' },
                    { number: 12000, title: 'No-match', body: '## Signal Ledger\n- `gemini`: APPROVED' }
                ],
                postComment: () => { throw new Error('should not post during dry-run'); }
            };
            const result = await revalidationSweep({
                family: 'gemini',
                since : '2026-05-18T00:00:00.000Z',
                until : '2026-06-01T00:00:00.000Z',
                dryRun: true,
                io    : fakeIo,
                familySource,
                members
            });
            expect(result.candidates).toBe(2);
            expect(result.matches).toBe(1);
            expect(result.results.length).toBe(1);
            expect(result.results[0].action).toBe('DRY_RUN_WOULD_NOTIFY');
            expect(result.results[0].number).toBe(11796);
        });

        test('calls postComment and emits NOTIFIED when not dry-run', async () => {
            const {source: familySource, members} = buildStandardRosterContext();
            const postedNumbers = [];
            const fakeIo        = {
                searchIssues: () => [
                    { number: 11796, title: 'Epic A', body: '## Unresolved Liveness\n- `gemini`: bench since X' }
                ],
                postComment : ({ number, body }) => {
                    postedNumbers.push(number);
                    expect(body).toContain('@neo-gemini-julia, @neo-gemini-maryam');
                }
            };
            const result = await revalidationSweep({
                family: 'gemini',
                since : '2026-05-18T00:00:00.000Z',
                until : '2026-06-01T00:00:00.000Z',
                dryRun: false,
                io    : fakeIo,
                familySource,
                members
            });
            expect(postedNumbers).toEqual([11796]);
            expect(result.results[0].action).toBe('NOTIFIED');
        });

        test('uses live member participationSince when --since omitted', async () => {
            const {source: familySource, members} = buildStandardRosterContext({geminiSince: '2026-05-20T00:00:00.000Z'});
            let   captured = null;
            const fakeIo   = {
                searchIssues: (args) => { captured = args; return []; },
                postComment : () => {}
            };
            await revalidationSweep({
                family: 'gemini',
                until : '2026-06-01T00:00:00.000Z',
                dryRun: true,
                io    : fakeIo,
                familySource,
                members
            });

            expect(captured.since).toBe('2026-05-20T00:00:00.000Z');
        });

        test('throws when family is omitted', async () => {
            await expect(revalidationSweep({ since: '2026-01-01T00:00:00.000Z' }))
                .rejects.toThrow(/requires --family/);
        });

        test('throws when neither --since nor member participationSince is present (active family)', async () => {
            const {source: familySource, members} = buildStandardRosterContext();
            // claude is currently `active` with since: null; a same-family sibling activation is
            // not a family reactivation window unless --since is explicit.
            await expect(revalidationSweep({
                family: 'claude',
                io    : { searchIssues: () => [], postComment: () => {} },
                familySource,
                members
            })).rejects.toThrow(/no participationStatus\.since/);
        });

        test('notifies all active identities when a multi-active family sweep is explicit', async () => {
            const {source: familySource, members} = buildStandardRosterContext();
            const fakeIo = {
                searchIssues: () => [
                    { number: 12400, title: 'Claude family liveness', body: '## Unresolved Liveness\n- `claude`: bench since X' }
                ],
                postComment : () => { throw new Error('should not post during dry-run'); }
            };
            const result = await revalidationSweep({
                family: 'claude',
                since : '2026-05-18T00:00:00.000Z',
                until : '2026-06-01T00:00:00.000Z',
                dryRun: true,
                io    : fakeIo,
                familySource,
                members
            });
            expect(result.identityLogin).toBe('@neo-opus-ada');
            expect(result.identityLogins).toEqual(['@neo-opus-ada', '@neo-opus-grace', '@neo-opus-vega', '@neo-fable-mnemosyne', '@neo-fable-clio']);
            expect(result.results[0].notification).toContain('@neo-opus-ada, @neo-opus-grace, @neo-opus-vega, @neo-fable-mnemosyne, @neo-fable-clio');
        });

        test('returns empty results when no candidates match', async () => {
            const {source: familySource, members} = buildStandardRosterContext();
            const fakeIo = {
                searchIssues: () => [
                    { number: 1, title: 'No liveness', body: '## Other\nbody' }
                ],
                postComment : () => { throw new Error('should not post'); }
            };
            const result = await revalidationSweep({
                family: 'gemini',
                since : '2026-05-18T00:00:00.000Z',
                dryRun: true,
                io    : fakeIo,
                familySource,
                members
            });
            expect(result.candidates).toBe(1);
            expect(result.matches).toBe(0);
            expect(result.results).toEqual([]);
        });

        test('fails closed by code when family source is unavailable', async () => {
            let searched = false;
            await expect(revalidationSweep({
                family      : 'gemini',
                since       : '2026-05-18T00:00:00.000Z',
                dryRun      : true,
                familySource: {state: 'unavailable', code: 'publication-not-provisioned'},
                members     : buildStandardRosterContext().members,
                io          : {
                    searchIssues: () => { searched = true; return []; },
                    postComment : () => {}
                }
            })).rejects.toMatchObject({code: 'publication-not-provisioned'});
            expect(searched).toBe(false);
        });
    });
});
