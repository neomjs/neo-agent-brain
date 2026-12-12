import {expect, test}                    from '@playwright/test';
import {load}                            from 'js-yaml';
import {execFileSync, spawnSync}         from 'node:child_process';
import fs                                from 'node:fs';
import path                              from 'node:path';
import {canonicalizeSemanticGraphNodeId} from '../../../../../../ai/services/graph/conceptSpineCanonicalization.mjs';
import {FAMILY_RECORD_KIND_PREFIXES}     from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';

const script = 'ai/scripts/lint/lint-rem-filenames.mjs';

/**
 * @summary Exercise the CLI against an isolated Git index, including staged renames.
 * @param {Object} testInfo Playwright's per-test output owner.
 * @returns {Object} File, index and lint operations for this fixture.
 */
function fixture(testInfo) {
    const
        cwd = testInfo.outputPath('repo'),
        env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        git = (...args) => execFileSync('git', args, {cwd, env});

    fs.mkdirSync(cwd, {recursive: true});
    git('init', '--quiet');

    return {
        git,
        /** @summary Create an untracked module without giving it any executable content. */
        write(file) {
            const target = path.join(cwd, file);
            fs.mkdirSync(path.dirname(target), {recursive: true});
            fs.writeFileSync(target, '');
        },
        lint: () => spawnSync(process.execPath, [path.resolve(script)], {cwd, env, encoding: 'utf8'})
    }
}

test('Brain Lint runs the filename check on pull requests to dev before installing dependencies', () => {
    const
        workflow = load(fs.readFileSync('.github/workflows/brain-lint.yml', 'utf8')),
        steps    = workflow.jobs.lint.steps,
        check    = steps.find(step => step.run === `node ${script}`);

    expect(workflow.on.pull_request.branches).toContain('dev');
    expect(check).toMatchObject({if: '${{ !cancelled() }}'});
    expect(steps.indexOf(check)).toBeLessThan(steps.findIndex(step => step.id === 'install'));
});

test('only tracked source modules count, including the extension of a newly added CLASS name', ({}, testInfo) => {
    const
        {write, git, lint} = fixture(testInfo),
        file               = 'ai/graph/identityFamilyReceipt.mjs';

    write('ai/graph/identityFamilyProjection.mjs');
    write('src/identityFamilyReceipt/ordinary.mjs');
    write('src/identityFamilyReceipt.json');
    write('test/identityFamilyReceipt.mjs');
    git('add', '.');
    write(file);
    const clean = lint();
    expect(clean.status, clean.stderr).toBe(0);

    git('add', file);
    const result = lint();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(file);
    expect(result.stderr).toContain('identity-family-receipt-mjs');
    expect(result.stderr).toContain('"identity-family-receipt-"');
});

test('a rename into src reports the most specific reserved prefix and a rename out clears it', ({}, testInfo) => {
    const
        {write, git, lint} = fixture(testInfo),
        file               = 'src/identityFamilyLineageHead.mjs';

    write('src/ordinary.mjs');
    git('add', '.');
    git('mv', 'src/ordinary.mjs', file);
    const result = lint();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(file);
    expect(result.stderr).toContain('"identity-family-lineage-head-"');

    git('mv', file, 'src/ordinary.mjs');
    const clean = lint();
    expect(clean.status, clean.stderr).toBe(0);
});

test('every publication kind is checked in one pass, including nested and non-ASCII paths', ({}, testInfo) => {
    const
        {write, git, lint} = fixture(testInfo),
        files              = FAMILY_RECORD_KIND_PREFIXES.map(prefix => `src/Deep folder/Δ/${prefix}Éxample.mjs`);

    files.forEach(write);
    git('add', '.');
    const result = lint();
    expect(result.status).toBe(1);
    for (const file of files) {
        const id = canonicalizeSemanticGraphNodeId({id: `CLASS:${path.basename(file)}`});
        expect(result.stderr).toContain(file);
        expect(result.stderr).toContain(`"${id}"`);
    }
});
