import fs                from 'node:fs/promises';
import {constants}       from 'node:fs';
import path              from 'node:path';
import {withOutboxLock}  from '../../daemons/wake/outboxLock.mjs';
import {writeFileAtomic} from '../shared/atomicFileWrite.mjs';

/**
 * @summary Edit the seat's user hook declarations under the same lock as earlier Fleet wake writers.
 * @param {String} home Canonical Codex home.
 * @param {Function} update Mutates the event map and returns true only when the file needs writing.
 */
export async function updateCodexHooksFile(home, update) {
    const file = path.join(home, 'hooks.json');
    if (await fs.realpath(home) !== home || !(await fs.lstat(home)).isDirectory()) {
        throw new Error('Codex seat home must be a real directory')
    }
    await withOutboxLock(`${file}.neo-wake`, async () => {
        let config = {}, handle;
        try {
            handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            if (!(await handle.stat()).isFile()) throw new Error('Codex hooks config must be a regular file');
            config = JSON.parse(await handle.readFile('utf8'))
        } catch (error) {
            if (error.code === 'ELOOP') throw new Error('Codex hooks config must be a regular file', {cause: error});
            if (error.code !== 'ENOENT') throw error
        } finally {
            await handle?.close()
        }
        if (!config || typeof config !== 'object' || Array.isArray(config) ||
            (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)))) {
            throw new Error('Invalid Codex hooks config')
        }
        config.hooks ??= {};
        if (update(config.hooks)) {
            await writeFileAtomic(file, JSON.stringify(config, null, 2) + '\n', {mode: 0o600, preserveMode: true})
        }
    })
}
