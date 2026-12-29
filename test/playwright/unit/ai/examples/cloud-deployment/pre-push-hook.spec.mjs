import {test, expect}            from '@playwright/test';
import {execFileSync, spawnSync} from 'node:child_process';
import fs                        from 'node:fs';
import os                        from 'node:os';
import path                      from 'node:path';

const hook = path.resolve('ai/examples/cloud-deployment/pre-push-hook.sh');

/**
 * @summary Runs the shipped hook with disposable Git objects and a recording client.
 * The checkout supplies Git's repository format only. No refs, index or files are changed.
 */
test.describe('remote KB pre-push example', () => {
    let root, env;

    test.beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-push-')));
        const scripts = path.join(root, 'ai/scripts/maintenance');
        fs.mkdirSync(scripts, {recursive: true});
        fs.writeFileSync(path.join(scripts, 'kbPushClient.mjs'), 'process.stdin.pipe(process.stdout)');
        fs.writeFileSync(path.join(scripts, 'ingestTenant.mjs'), 'process.exit(91)');

        env = {
            PATH                    : process.env.PATH,
            HOME                    : root,
            TMPDIR                  : root,
            GIT_OBJECT_DIRECTORY    : path.join(root, 'objects'),
            GIT_OPTIONAL_LOCKS      : '0',
            GIT_CONFIG_NOSYSTEM     : '1',
            GIT_NO_LAZY_FETCH       : '1',
            NEO_AGENTOS_RUNTIME_ROOT: root,
            NEO_KB_MCP_URL          : 'https://fixture.invalid/mcp',
            NEO_KB_TENANT_ID        : 'tenant-a',
            NEO_KB_REPO_SLUG        : 'example/project'
        };
        fs.mkdirSync(env.GIT_OBJECT_DIRECTORY);
        expect(fs.realpathSync(git(['rev-parse', '--git-path', 'objects']))).toBe(env.GIT_OBJECT_DIRECTORY);
    });

    test.afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

    const git = (args, input) => execFileSync('git', args, {env, input, encoding: 'utf8'}).trim();

    /** @summary Builds a tree from [path, content, mode] tuples without touching the working tree. */
    function tree(entries) {
        const records = entries.map(([name, content, mode = '100644']) => {
            const id = git(['hash-object', '-w', '--stdin'], content);
            return mode + ' blob ' + id + '\t' + name + '\0';
        });
        return git(['mktree', '-z'], records.join(''));
    }

    const push = (base, head) => spawnSync('bash', [hook], {
        env, encoding: 'utf8', input: 'refs/heads/topic ' + head + ' refs/heads/topic ' + base + '\n'
    });

    test('a rename sends the original path as a tombstone and the destination from the pushed tree', () => {
        const oldName = 'old name.md', newName = 'naïve\nnew.md', gone = 'old\t日本語.md',
              base    = tree([[oldName, 'moved'], [gone, 'gone'], ['README.md', 'before']]),
              head    = tree([[newName, 'moved'], ['README.md', 'committed 🌍', '100755']]),
              result  = push(base, head);

        expect(result.status, result.stderr).toBe(0);
        const payload = JSON.parse(result.stdout);
        expect(payload).not.toHaveProperty('baseRevision');
        expect(payload).toMatchObject({tenantId: 'tenant-a', repoSlug: 'example/project', headRevision: head});
        expect(payload.files).toEqual([
            {sourcePath: 'README.md', content: 'committed 🌍'},
            {sourcePath: newName, content: 'moved'}
        ]);
        expect(payload.deleted).toEqual([
            {sourcePath: gone, repoSlug: 'example/project'},
            {sourcePath: oldName, repoSlug: 'example/project'}
        ]);
    });

    test('new ref and deletion-only pushes work, unchanged and removed refs send nothing', () => {
        const empty   = tree([]), zero = '0'.repeat(empty.length), head = tree([['missing.md', 'text']]);
        const created = push(zero, head), deleted = push(head, empty);
        expect(created.status, created.stderr).toBe(0);
        expect(deleted.status, deleted.stderr).toBe(0);
        expect(JSON.parse(created.stdout).files).toEqual([{sourcePath: 'missing.md', content: 'text'}]);
        expect(JSON.parse(deleted.stdout)).toMatchObject({
            files: [], deleted: [{sourcePath: 'missing.md', repoSlug: 'example/project'}]
        });
        for (const target of [head, zero]) {
            const result = push(head, target);
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).not.toContain('"files"');
        }
    });

    test('a missing runtime refuses early and a client failure stops the push', () => {
        const base = tree([]), head = tree([['changed.md', 'text']]);
        fs.writeFileSync(path.join(root, 'ai/scripts/maintenance/kbPushClient.mjs'), 'process.exit(17)');
        expect(push(base, head).status).toBe(17);
        delete env.NEO_AGENTOS_RUNTIME_ROOT;
        expect(push(base, head).status).toBe(2);
    });

    test('an unreadable range or unsupported blob fails before any partial submission', () => {
        const base = tree([['gone.md', 'gone']]);
        for (const head of [
            '1'.repeat(base.length),
            tree([['binary', Buffer.from([0, 1])]]),
            tree([['invalid', Buffer.from([0xff])]]),
            tree([['link', 'target', '120000']])
        ]) {
            const result = push(base, head);
            expect(result.status).not.toBe(0);
            expect(result.stdout).toBe('');
        }
    });
});
