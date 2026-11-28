import {spawn} from 'node:child_process';

/**
 * @summary Run a bounded sequence of native configuration requests in one Codex home.
 * Keep the Fleet home lock until the child exits, including cancellation and protocol failures.
 * @param {Object} options Selected CLI binary, private home, working directory and optional Start signal.
 * @param {Function} operation Receives an initialized, sequential JSON-RPC request function.
 * @returns {Promise<*>} The operation's result after the process has exited.
 */
export async function withCodexAppServer({binary, home, cwd, signal}, operation) {
    signal?.throwIfAborted();
    const child = spawn(binary, ['app-server'], {cwd, env: {HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin'},
        stdio: ['pipe', 'pipe', 'ignore']});
    let   buffer = '', id = 0, pending, failure;
    const exited = new Promise(resolve => child.once('close', resolve));
    const fail   = error => {
        failure = error;
        pending?.reject(error);
        child.kill('SIGKILL')
    };
    const abort   = () => fail(new Error('Codex configuration operation cancelled'));
    const timer   = setTimeout(() => fail(new Error('Codex configuration operation timed out')), 15000);
    const send    = message => child.stdin.write(JSON.stringify(message) + '\n');
    const request = (method, params) => new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        pending = {id: ++id, resolve, reject};
        send({id, method, params})
    });
    signal?.addEventListener('abort', abort, {once: true});
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', () => {
        failure = new Error('Codex configuration server exited');
        pending?.reject(failure)
    });
    child.stdout.setEncoding('utf8').on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 4 * 1024 * 1024) return fail(new Error('Codex configuration response exceeds limit'));
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            if (!line.trim()) continue;
            let response;
            try { response = JSON.parse(line) } catch { return fail(new Error('Invalid Codex configuration response')) }
            if (pending && response.id === pending.id) {
                const current = pending;
                pending = null;
                if (response.error) current.reject(new Error('Codex refused the configuration request'));
                else current.resolve(response.result)
            }
        }
    });
    try {
        await request('initialize', {clientInfo: {name: 'neo-fleet', version:'1'}, capabilities:{}});
        send({method:'initialized'});
        return await operation(request)
    } finally {
        signal?.removeEventListener('abort', abort);
        child.stdin.end();
        child.kill('SIGTERM');
        const kill = setTimeout(() => child.kill('SIGKILL'), 1000);
        await exited;
        clearTimeout(kill);
        clearTimeout(timer)
    }
}
