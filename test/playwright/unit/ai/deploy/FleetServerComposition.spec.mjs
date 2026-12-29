import {test, expect}        from '@playwright/test';
import {execFileSync, spawnSync} from 'node:child_process';
import fs                    from 'node:fs';
import os                    from 'node:os';
import path                  from 'node:path';
import process               from 'node:process';
import {load as yamlLoad}    from 'js-yaml';
import {credentialEnvEntries} from '../../../../../ai/services/fleet/credentialStep.mjs';
import {renderEnvFile}        from '../../../../../ai/services/fleet/hostEffects.mjs';

const
    repoRoot      = path.resolve(process.cwd()),
    deployDir     = path.join(repoRoot, 'deploy/cloud'),
    basePath      = path.join(deployDir, 'docker-compose.yml'),
    overlayPath   = path.join(deployDir, 'docker-compose.local-agent-os.yml'),
    baseSource    = fs.readFileSync(basePath, 'utf8'),
    overlaySource = fs.readFileSync(overlayPath, 'utf8'),
    cloudCaddy    = fs.readFileSync(path.join(deployDir, 'Caddyfile'), 'utf8'),
    localCaddy    = fs.readFileSync(path.join(deployDir, 'ingress-local/Caddyfile'), 'utf8'),
    compose       = yamlLoad(baseSource),
    fleet         = compose.services['fleet-server'],
    hasDockerCompose = () => spawnSync('docker', ['compose', 'version'], {stdio: 'ignore'}).status === 0;

test.describe('optional Fleet server composition', () => {
    test('the base fleet profile owns one entrypoint, root, volume, secret, and authenticated healthcheck', () => {
        expect(fleet.profiles).toEqual(['fleet']);
        expect(fleet.build.args.SERVICE_ENTRYPOINT).toBe('ai/services/fleet/fleetServer.mjs');
        expect(fleet.environment).toContain('NEO_MCP_LISTEN_HOST=0.0.0.0');
        expect(fleet.environment).toContain('NEO_FLEET_DATA_DIR=/app/.neo-ai-data/fleet');
        expect(fleet.environment).toContain('NEO_AUTH_MODE=${NEO_AUTH_MODE:-github-pat}');
        expect(fleet.environment).toContain('NEO_AUTH_PROVIDER_BOOTSTRAP_PAT_FILE=/run/secrets/mcp-auth-token');
        expect(fleet.environment).toContain('NEO_MCP_HEALTHCHECK_TOKEN_FILE=/run/secrets/mcp-auth-token');
        // Restart-durable admission cache: fleet owns its path exclusively — the
        // one-writer-per-path deployment contract, pinned here so it cannot silently regress.
        expect(fleet.environment).toContain('NEO_AUTH_PAT_DISK_CACHE_PATH=/app/.neo-ai-data/auth/fleet-pat-validation-cache.json');
        expect(fleet.volumes).toEqual([
            'fleet-server-plane-root:/app/.neo-ai-data',
            'fleet-data:/app/.neo-ai-data/fleet',
            'auth-cache-data:/app/.neo-ai-data/auth',
            'shared-deployment-state-data:/app/.neo-ai-data/deployment-state:ro'
        ]);
        expect(fleet.secrets).toEqual(['mcp-auth-token']);
        expect(fleet.expose).toEqual(['8083']);
        expect(fleet).not.toHaveProperty('ports');
        expect(compose.volumes).toHaveProperty('fleet-data');
        expect(compose.volumes).toHaveProperty('auth-cache-data');
        expect(compose.secrets['mcp-auth-token']).toEqual({environment: 'NEO_MCP_HEALTHCHECK_TOKEN'});
        expect(fleet.healthcheck.test).toContain('./ai/scripts/diagnostics/fleetHealthcheck.mjs');
        expect(fleet.healthcheck.test).toContain('/app/.neo-ai-data/fleet')
    });

    test('ingress stays independent of Fleet and both Caddy variants preserve exact paths', () => {
        expect(compose.services.ingress.depends_on).not.toContain('fleet-server');

        for (const source of [cloudCaddy, localCaddy]) {
            expect(source).toContain('@fleet path /fleet /fleet/probe');
            expect(source).toContain('reverse_proxy @fleet fleet-server:8083');
            expect(source).not.toMatch(/handle_path\s+\/fleet/);
            expect(source).toMatch(/handle_errors\s+502\s*\{[\s\S]*?respond @fleet 404/);
            expect(source).toMatch(/request_header -X-Preferred-Username[\s\S]*?@fleet path/);
            expect(source).toMatch(/respond 404\s*\n\s*\}/)
        }
    });

    test('only a local MC POST transport refusal emits a bounded diagnostic', () => {
        const image = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', compose.services.ingress.image], {
            encoding: 'utf8', timeout: 5000
        });
        test.skip(image.status !== 0, 'the Docker daemon or locally cached Compose ingress image is unavailable');

        // Use the real Caddyfile and resolve its upstreams to closed ports inside this container.
        const output = execFileSync('docker', [
            'run', '--rm', '-i', '--pull=never', '--network', 'none', '--add-host', 'mc-server:127.0.0.1',
            '--add-host', 'fleet-server:127.0.0.1', '--entrypoint', 'sh', image.stdout.trim(), '-ec', `
                cat > /tmp/Caddyfile
                caddy start --config /tmp/Caddyfile --adapter caddyfile > /tmp/caddy.log 2>&1 || { cat /tmp/caddy.log; exit 1; }
                probe() {
                    wget -S -O /dev/null -T 3 --header 'Mcp-Session-Id: private-mc-probe' "$@" 2>&1 |
                        awk '$1 == "HTTP/1.1" { print $1, $2 }'
                }
                probe --post-data=private-mc-probe 'http://127.0.0.1:8080/mc/mcp?q=private-mc-probe'
                probe --post-data=private-mc-probe 'http://127.0.0.1:8080/mc/service?q=private-mc-probe'
                probe http://127.0.0.1:8080/mc/mcp
                probe http://127.0.0.1:8080/mc/service
                probe http://127.0.0.1:8080/fleet/probe
                caddy stop
                cat /tmp/caddy.log
            `
        ], {input: localCaddy, encoding: 'utf8', timeout: 20000});

        const statuses = Array.from(output.matchAll(/^HTTP\/1\.1 (\d{3})/gm), match => Number(match[1])),
              requests = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
                  .filter(entry => entry.logger?.startsWith('http.log.'));

        expect(statuses).toEqual([502, 502, 502, 502, 404]);
        expect(output).not.toContain('private-mc-probe');
        expect(requests).toEqual(Array(2).fill({
            category: 'connection_refused',
            duration: expect.any(Number),
            level   : 'error',
            logger  : 'http.log.access.mc_gateway',
            msg     : expect.any(String),
            service : 'memory-core',
            status  : 502,
            ts      : expect.any(Number)
        }))
    });

    test('the local profile elects Fleet without changing the ingress dependency gate', () => {
        expect(overlaySource).toMatch(/\n  fleet-server:\n    restart: unless-stopped/);
        expect(overlaySource).toMatch(/fleet-server:[\s\S]*?<<: \*local-auth/);
        expect(overlaySource).toMatch(/fleet-server:[\s\S]*?NEO_PUBLIC_URL: http:\/\/127\.0\.0\.1:3102\/fleet/);
        expect(overlaySource).toMatch(/fleet-server:[\s\S]*?secrets:\n      - mcp-auth-token/);

        const ingressBlock = overlaySource.split('\n  ingress:')[1];
        expect(ingressBlock).not.toMatch(/fleet-server:\s*\n\s+condition:/)
    });

    test('local MCP receivers admit only the Compose Host names their callers use', () => {
        test.skip(!hasDockerCompose(), 'docker compose CLI unavailable');

        const rendered = JSON.parse(execFileSync('docker', [
            'compose',
            '--env-file', '/dev/null',
            '-f', basePath,
            '-f', overlayPath,
            '--profile', 'cloud',
            '--profile', 'fleet',
            'config', '--format', 'json'
        ], {
            cwd     : repoRoot,
            encoding: 'utf8',
            env     : {
                PATH                              : process.env.PATH,
                NEO_MCP_AUTH_TOKEN_FILE           : '/dev/null',
                NEO_FLEET_PLANE_TOKEN_FILE        : '/dev/null',
                NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: '/dev/null',
                NEO_DEPLOY_PROJECT_NAME           : 'neo-fleet-host-allowlist-spec'
            }
        }));

        const kbHosts = rendered.services['kb-server'].environment.NEO_MCP_ALLOWED_HOSTS,
              mcHosts = rendered.services['mc-server'].environment.NEO_MCP_ALLOWED_HOSTS;

        expect(kbHosts).toBe('kb-server');
        expect(mcHosts).toBe('mc-server,ingress');
        expect([kbHosts, mcHosts]).not.toContain('*')
    });

    test('local overlay honors empty wake self-base from one-PAT setup and preserves defaults when omitted', () => {
        test.skip(!hasDockerCompose(), 'docker compose CLI unavailable');

        const
            tmpDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-compose-wake-')),
            homeDir   = process.env.HOME || os.homedir(),
            onePatEnv = path.join(tmpDir, 'one-pat.env'),
            armedEnv  = path.join(tmpDir, 'armed.env'),
            render    = envFile => JSON.parse(execFileSync('docker', [
                'compose', '--env-file', envFile, '-f', basePath, '-f', overlayPath,
                '--profile', 'cloud', '--profile', 'fleet', 'config', '--format', 'json'
            ], {cwd: repoRoot, encoding: 'utf8', env: {PATH: process.env.PATH, HOME: homeDir}}));

        try {
            fs.writeFileSync(onePatEnv, renderEnvFile({
                ...credentialEnvEntries({preset: null, secretsDir: tmpDir}),
                NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: '/dev/null'
            }));
            fs.writeFileSync(armedEnv, renderEnvFile({
                NEO_MCP_AUTH_TOKEN_FILE           : '/dev/null',
                NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: '/dev/null'
            }));

            const onePat = render(onePatEnv), armed = render(armedEnv);

            expect(onePat.services['fleet-server'].environment.NEO_FLEET_WAKE_SELF_BASE).toBe('');
            expect(onePat.secrets['fleet-plane-token'].file).toBe('/dev/null');
            expect(armed.services['fleet-server'].environment.NEO_FLEET_WAKE_SELF_BASE).toBe('http://fleet-server:8083');
            expect(armed.secrets['fleet-plane-token'].file).toBe(path.resolve(homeDir, '.neo-ai/secrets/fleet-plane-token'))
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    });

    test('Compose profile membership excludes Fleet headlessly and includes it only when selected', () => {
        test.skip(!hasDockerCompose(), 'docker compose CLI unavailable');

        const render = profiles => execFileSync('docker', [
            'compose',
            '--env-file', '/dev/null',
            '-f', basePath,
            ...profiles.flatMap(profile => ['--profile', profile]),
            'config', '--format', 'json'
        ], {
            cwd     : repoRoot,
            encoding: 'utf8',
            env     : {
                PATH                     : process.env.PATH,
                NEO_MCP_HEALTHCHECK_TOKEN: 'composition-fixture-token',
                NEO_DEPLOY_PROJECT_NAME  : 'neo-fleet-composition-spec'
            }
        });

        const headless  = JSON.parse(render([])),
              withFleet = JSON.parse(render(['fleet'])),
              fleetEnv  = withFleet.services['fleet-server'].environment;

        expect(headless.services).not.toHaveProperty('fleet-server');
        expect(withFleet.services).toHaveProperty('fleet-server');
        expect(fleetEnv.NEO_AUTH_MODE).toBe('github-pat');
        expect(fleetEnv.NEO_AUTH_PROVIDER_BOOTSTRAP_PAT_FILE).toBe('/run/secrets/mcp-auth-token');
        expect(fleetEnv.NEO_MCP_HEALTHCHECK_TOKEN_FILE).toBe('/run/secrets/mcp-auth-token');
        expect(JSON.stringify(withFleet)).not.toContain('composition-fixture-token')
    })
});
