import {test, expect}     from '@playwright/test';
import fs                 from 'node:fs';
import path               from 'node:path';
import {load as loadYaml} from 'js-yaml';

const
    repoRoot            = path.resolve(process.cwd()),
    claimWorkflowPath   = path.join(repoRoot, '.github/workflows/claim-responder.yml'),
    mergeWorkflowPath   = path.join(repoRoot, '.github/workflows/merge-comment.yml'),
    releaseWorkflowPath = path.join(repoRoot, '.github/workflows/release-held-runs.yml'),
    contributingPath    = path.join(repoRoot, 'CONTRIBUTING.md'),
    LEGACY_ENGINE_SHA   = '049850eda36e203580f8f00bbce6943e86419311',
    HEX_SHA_RE          = /^[0-9a-f]{40}$/,
    PERMISSION_RANK     = Object.freeze({none: 0, read: 1, write: 2}),
    CALLED_CLAIM_PERMS  = Object.freeze({
        actions        : 'write',
        checks         : 'read',
        contents       : 'read',
        issues         : 'write',
        'pull-requests': 'write',
        statuses       : 'read'
    }),
    CALLED_MERGE_PERMS   = Object.freeze({
        contents       : 'read',
        issues         : 'read',
        'pull-requests': 'write'
    });

/**
 * @summary Loads and parses a GitHub Actions workflow YAML file alongside its raw text.
 * @param {String} filePath Absolute path to the workflow YAML file.
 * @returns {{doc: Object, raw: String}}
 */
function readWorkflow(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    return {doc: loadYaml(raw), raw}
}

/**
 * @summary Extracts the immutable 40-lowercase-hex commit SHA from an Engine reusable-workflow `uses` reference.
 * @param {String|undefined} uses Workflow job `uses` value.
 * @param {String} expectedWorkflowFile Expected workflow filename under `neomjs/neo/.github/workflows/`.
 * @returns {String|null} The 40-character lowercase hex SHA when valid, or `null` on path or ref mismatch.
 */
function extractPinnedEngineWorkflowSha(uses, expectedWorkflowFile) {
    if (typeof uses !== 'string') return null;

    const prefix = `neomjs/neo/.github/workflows/${expectedWorkflowFile}@`;

    if (!uses.startsWith(prefix)) return null;

    const ref = uses.slice(prefix.length);

    return HEX_SHA_RE.test(ref) ? ref : null
}

/**
 * @summary Validates that Engine reusable-workflow callers pin one shared immutable 40-hex SHA in lockstep and reject the legacy SHA.
 * @param {Array<{file: String, uses: String|undefined}>} callers Workflow filenames paired with their job `uses` strings.
 * @returns {{sha: String|null, violations: String[]}} Shared pinned SHA when valid, plus mismatch descriptions (empty when valid).
 */
function validatePinnedEngineWorkflowCallers(callers) {
    const
        violations = [],
        pins       = [];

    for (const {file, uses} of callers) {
        const sha = extractPinnedEngineWorkflowSha(uses, file);

        if (!sha) {
            violations.push(`${file}: expected immutable 40-hex pin on neomjs/neo/.github/workflows/${file}@<40-hex>, got '${uses ?? ''}'`);
            continue
        }

        if (sha === LEGACY_ENGINE_SHA) {
            violations.push(`${file}: pins superseded legacy Engine SHA ${LEGACY_ENGINE_SHA}`)
        }

        pins.push({file, sha})
    }

    const uniqueShas = [...new Set(pins.map(({sha}) => sha))];

    if (uniqueShas.length > 1) {
        violations.push(
            `Engine workflow callers must pin one shared SHA in lockstep, found skew: ${pins.map(({file, sha}) => `${file}@${sha}`).join(', ')}`
        )
    }

    return {
        sha: violations.length === 0 && uniqueShas.length === 1 ? uniqueShas[0] : null,
        violations
    }
}

/**
 * @summary Evaluates whether a caller workflow's explicit token permissions cover every scope requested by a called reusable workflow.
 * @param {Object} callerPermissions Top-level `permissions` mapping declared by the thin caller workflow.
 * @param {Object} calledPermissions Top-level `permissions` mapping declared by the canonical reusable workflow.
 * @returns {String[]} Human-readable mismatch descriptions; empty when the caller ceiling satisfies the called workflow.
 */
function findPermissionCeilingViolations(callerPermissions, calledPermissions) {
    const violations = [];

    for (const [scope, requiredLevel] of Object.entries(calledPermissions)) {
        const
            grantedLevel = callerPermissions?.[scope] ?? 'none',
            grantedRank  = PERMISSION_RANK[grantedLevel] ?? -1,
            requiredRank = PERMISSION_RANK[requiredLevel] ?? Number.POSITIVE_INFINITY;

        if (grantedRank < requiredRank) {
            violations.push(`${scope}: requested '${requiredLevel}', allowed '${grantedLevel}'`)
        }
    }

    return violations
}

test.describe('claim-responder and merge-comment workflow caller contract', () => {
    test('claim-responder routes author returns and scheduled checks with only the required permissions', () => {
        const {doc} = readWorkflow(claimWorkflowPath);

        expect(doc.name).toBe('Claim responder');
        expect(Object.keys(doc.on).sort()).toEqual(['issue_comment', 'pull_request_target', 'schedule']);
        expect(doc.on.schedule).toEqual([{cron: '17 */6 * * *'}]);
        expect(doc.on.issue_comment).toEqual({types: ['created']});
        expect(doc.on.pull_request_target).toEqual({types: ['opened', 'reopened', 'edited', 'closed']});
        expect(doc.permissions).toEqual(CALLED_CLAIM_PERMS);
        expect(findPermissionCeilingViolations(doc.permissions, CALLED_CLAIM_PERMS)).toEqual([]);

        const writeScopes = Object.entries(doc.permissions).filter(([, level]) => level === 'write').map(([scope]) => scope).sort();
        expect(writeScopes).toEqual(['actions', 'issues', 'pull-requests']);

        const
            condition = String(doc.jobs?.respond?.if ?? ''),
            arms      = condition.replace(/\s+/g, ' ').split(' || ( ').map(arm => arm.replace(/ \)$/, ''));

        // A PR author can return after closure. Only issue claims need the open-state check.
        expect(arms).toContain("github.event_name == 'schedule'");
        expect(arms).toContain([
            "github.event_name == 'issue_comment'",
            'github.event.issue.pull_request',
            "github.event.comment.user.type == 'User'",
            'github.event.comment.user.id == github.event.issue.user.id',
            "contains(github.event.comment.body, '/claim')"
        ].join(' && '));
        expect(condition).toContain('!github.event.issue.pull_request');
        expect(condition).toContain("github.event.issue.state == 'open'");
        expect(condition).toContain("github.event.comment.user.type != 'Bot'");
        expect(condition).toContain('["COLLABORATOR","MEMBER","OWNER"]');
        const labels = Array.from(condition.matchAll(/contains\(github\.event\.issue\.labels\.\*\.name, '([^']+)'\)/g), match => match[1]);
        expect(labels.sort()).toEqual(['good first issue', 'help appreciated', 'help wanted']);
        expect(condition).toContain("github.event_name == 'pull_request_target'");
        expect(condition).toContain("github.event.pull_request.user.type != 'Bot'");
    });

    test('new pushes use the same pinned Engine evaluator without a local queue or manual inputs', () => {
        const {doc, raw} = readWorkflow(releaseWorkflowPath);

        expect(doc.on).toEqual({pull_request_target: {types: ['opened', 'reopened', 'synchronize']}});
        expect(doc.permissions).toEqual({
            actions        : 'write',
            contents       : 'read',
            issues         : 'read',
            'pull-requests': 'read'
        });
        expect(doc.concurrency).toBeUndefined();
        expect(doc.jobs).toEqual({
            release: {
                if  : `github.event.pull_request.user.type != 'Bot' && !contains(fromJSON('["COLLABORATOR","MEMBER","OWNER"]'), github.event.pull_request.author_association)`,
                uses: expect.stringMatching(/^neomjs\/neo\/\.github\/workflows\/release-held-runs\.yml@[0-9a-f]{40}$/)
            }
        });
        expect(raw).not.toContain('actions/checkout');
        expect(raw).not.toContain('pull_request.head');
        expect(raw).not.toContain(LEGACY_ENGINE_SHA);
    });

    test('claim-responder, merge-comment, and release-held-runs pin one shared immutable Engine SHA with zero local concurrency, inputs, or steps', () => {
        const
            claim        = readWorkflow(claimWorkflowPath),
            merge        = readWorkflow(mergeWorkflowPath),
            release      = readWorkflow(releaseWorkflowPath),
            claimEntries = Object.entries(claim.doc.jobs ?? {}),
            mergeEntries = Object.entries(merge.doc.jobs ?? {});

        expect(claim.doc.concurrency).toBeUndefined();
        expect(claimEntries).toHaveLength(1);
        expect(claimEntries[0][0]).toBe('respond');

        const respond = claimEntries[0][1];
        expect(respond.concurrency).toBeUndefined();
        expect(respond.with).toBeUndefined();
        expect(respond.secrets).toBeUndefined();
        expect(respond.steps).toBeUndefined();
        expect(respond['runs-on']).toBeUndefined();
        expect(claim.raw).not.toContain('actions/checkout');
        expect(claim.raw).not.toContain('pull_request.head');
        expect(claim.raw).not.toContain(LEGACY_ENGINE_SHA);
        expect(claim.raw).not.toContain('sparse checkout');

        expect(merge.doc.name).toBe('Merge comment');
        expect(Object.keys(merge.doc.on).sort()).toEqual(['pull_request_target']);
        expect(merge.doc.on.pull_request_target).toEqual({types: ['closed']});
        expect(merge.doc.permissions).toEqual(CALLED_MERGE_PERMS);
        expect(findPermissionCeilingViolations(merge.doc.permissions, CALLED_MERGE_PERMS)).toEqual([]);
        expect(merge.doc.concurrency).toBeUndefined();
        expect(mergeEntries).toHaveLength(1);
        expect(mergeEntries[0][0]).toBe('comment');

        const comment = mergeEntries[0][1];
        expect(comment.concurrency).toBeUndefined();
        expect(comment.with).toBeUndefined();
        expect(comment.steps).toBeUndefined();
        expect(comment['runs-on']).toBeUndefined();
        expect(merge.raw).not.toContain('actions/checkout');
        expect(merge.raw).not.toContain('pull_request.head');
        expect(merge.raw).not.toContain(LEGACY_ENGINE_SHA);

        const pinValidation = validatePinnedEngineWorkflowCallers([
            {file: 'claim-responder.yml',   uses: respond.uses},
            {file: 'merge-comment.yml',     uses: comment.uses},
            {file: 'release-held-runs.yml', uses: release.doc.jobs?.release?.uses}
        ]);

        expect(pinValidation.violations).toEqual([]);
        expect(pinValidation.sha).toMatch(HEX_SHA_RE);
    });

    test('Engine workflow pin validator accepts lockstep SHA bumps and rejects skew, mutable refs, wrong paths, and the legacy SHA', () => {
        const
            priorSha  = '3a1c247551a378c11434bbee7fe3063043d0840f',
            bumpedSha = '836a91a5de9472d98761942742200dcf7f052d13';

        expect(validatePinnedEngineWorkflowCallers([
            {file: 'claim-responder.yml',   uses: `neomjs/neo/.github/workflows/claim-responder.yml@${bumpedSha}`},
            {file: 'merge-comment.yml',     uses: `neomjs/neo/.github/workflows/merge-comment.yml@${bumpedSha}`},
            {file: 'release-held-runs.yml', uses: `neomjs/neo/.github/workflows/release-held-runs.yml@${bumpedSha}`}
        ])).toEqual({sha: bumpedSha, violations: []});

        const skewed = validatePinnedEngineWorkflowCallers([
            {file: 'claim-responder.yml',   uses: `neomjs/neo/.github/workflows/claim-responder.yml@${priorSha}`},
            {file: 'merge-comment.yml',     uses: `neomjs/neo/.github/workflows/merge-comment.yml@${bumpedSha}`},
            {file: 'release-held-runs.yml', uses: `neomjs/neo/.github/workflows/release-held-runs.yml@${bumpedSha}`}
        ]);
        expect(skewed.sha).toBeNull();
        expect(skewed.violations).toEqual([
            `Engine workflow callers must pin one shared SHA in lockstep, found skew: claim-responder.yml@${priorSha}, merge-comment.yml@${bumpedSha}, release-held-runs.yml@${bumpedSha}`
        ]);

        const mutableAndMalformed = validatePinnedEngineWorkflowCallers([
            {file: 'claim-responder.yml',   uses: 'neomjs/neo/.github/workflows/claim-responder.yml@dev'},
            {file: 'merge-comment.yml',     uses: 'neomjs/neo/.github/workflows/merge-comment.yml@v2.37.11'},
            {file: 'release-held-runs.yml', uses: `neomjs/neo/.github/workflows/claim-responder.yml@${bumpedSha}`}
        ]);
        expect(mutableAndMalformed.sha).toBeNull();
        expect(mutableAndMalformed.violations).toHaveLength(3);
        expect(extractPinnedEngineWorkflowSha(`neomjs/neo/.github/workflows/claim-responder.yml@${bumpedSha.slice(0, 12)}`, 'claim-responder.yml')).toBeNull();
        expect(extractPinnedEngineWorkflowSha(`neomjs/neo/.github/workflows/claim-responder.yml@${bumpedSha.toUpperCase()}`, 'claim-responder.yml')).toBeNull();

        const legacy = validatePinnedEngineWorkflowCallers([
            {file: 'claim-responder.yml',   uses: `neomjs/neo/.github/workflows/claim-responder.yml@${LEGACY_ENGINE_SHA}`},
            {file: 'merge-comment.yml',     uses: `neomjs/neo/.github/workflows/merge-comment.yml@${LEGACY_ENGINE_SHA}`},
            {file: 'release-held-runs.yml', uses: `neomjs/neo/.github/workflows/release-held-runs.yml@${LEGACY_ENGINE_SHA}`}
        ]);
        expect(legacy.sha).toBeNull();
        expect(legacy.violations).toEqual([
            `claim-responder.yml: pins superseded legacy Engine SHA ${LEGACY_ENGINE_SHA}`,
            `merge-comment.yml: pins superseded legacy Engine SHA ${LEGACY_ENGINE_SHA}`,
            `release-held-runs.yml: pins superseded legacy Engine SHA ${LEGACY_ENGINE_SHA}`
        ]);
    });

    test('only read access to Actions cannot cover the nested held-run job', () => {
        const {doc} = readWorkflow(claimWorkflowPath);

        expect(findPermissionCeilingViolations({...doc.permissions, actions: 'read'}, CALLED_CLAIM_PERMS)).toEqual([
            "actions: requested 'write', allowed 'read'"
        ])
    });

    test('permission-ceiling validator catches omitted read scopes before GitHub Actions rejects workflow_call at startup', () => {
        const legacyThreeScopeCaller = {
            contents       : 'read',
            issues         : 'write',
            'pull-requests': 'write'
        };

        expect(findPermissionCeilingViolations(legacyThreeScopeCaller, CALLED_CLAIM_PERMS)).toEqual([
            "actions: requested 'write', allowed 'none'",
            "checks: requested 'read', allowed 'none'",
            "statuses: requested 'read', allowed 'none'"
        ]);
    });

    test('CONTRIBUTING.md publishes the canonical 24-hour claim contract with grandfathering and zero stale 3-day rhetoric', () => {
        const guide = fs.readFileSync(contributingPath, 'utf8');

        const flow = guide.replace(/\s+/g, ' ');
        expect(flow).toMatch(/comment `\/claim` on the issue.*?wait for the bot to accept/i);
        expect(flow).toMatch(/held.*?reserves nothing.*?time alone/i);
        expect(flow).toMatch(/claim the issue.*?once the bot accepts.*?`\/claim` on the same pull request/i);
        expect(flow).not.toMatch(/pull request can claim a free ticket|assigns the author of a qualifying pull request/i);

        // Positive contract anchors
        expect(guide).toContain('2026-12-26T10:00:00Z');
        expect(guide).toContain('first valid eligible claim comment');
        expect(guide).toContain('current reopen epoch');
        expect(guide).toContain('edit timestamp governs');
        expect(guide).toContain('24 hours');
        expect(guide).toContain('substantive, ready-for-review');
        expect(guide).toContain('protected through CI, reviewer, and merge waits');
        expect(guide).toContain('CHANGES_REQUESTED');
        expect(guide).toContain('substantive file-changing commit');
        expect(guide).toContain('/extend-claim @user until <ISO-8601>');
        expect(guide).toContain('/unclaim');
        expect(guide).toContain('Historical grandfathering');
        expect(guide).toContain('oldest eligible pull request');
        expect(guide).toContain('never automatic merge or automatic closure');
        expect(guide).toContain('https://github.com/neomjs/neo/blob/dev/CONTRIBUTING.md');
        expect(guide).toContain('learn/agentos/decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md');
        expect(guide).toContain('https://github.com/neomjs/neo-agent-brain/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+-is%3Ablocked+label%3A%22good+first+issue%22');
        expect(guide).toContain('https://github.com/neomjs/neo-agent-brain/issues?q=is%3Aissue+is%3Aopen+-is%3Ablocked+label%3A%22help+wanted%22');

        // Negative guards: superseded 3-day / comment-reset / first-PR-race rules must never return
        expect(guide).not.toMatch(/a claim lasts 3 days/i);
        expect(guide).not.toMatch(/any comment you leave on the ticket starts the 3 days again/i);
        expect(guide).not.toMatch(/merge the first approve-worthy PR/i);
        expect(guide).not.toMatch(/existing 3-day ticket-claim rules/i);
    });
});
