/**
 * @module ai/daemons/wake/nativeWakeEnrollment
 * @summary Private, symlink-safe JSON file reads for host wake state.
 */
import {constants} from 'node:fs';
import fs          from 'node:fs/promises';

/** @summary Reads a private regular host record without following a final symlink. */
export async function readPrivateWakeJson(file) {
    let handle;
    try {
        handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 1024 * 1024) throw new Error('Invalid private wake record');
        return JSON.parse(await handle.readFile('utf8'))
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error
    } finally { await handle?.close() }
}
