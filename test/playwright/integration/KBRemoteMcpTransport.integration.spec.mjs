import {test, expect}         from '@playwright/test';
import {spawn}                from 'node:child_process';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import {callJsonTool, createIdentityClient, getReadiness} from './fixtures/mcpClient.mjs';

const __filename  = fileURLToPath(import.meta.url);
const __dirname   = path.dirname(__filename);
const repoRoot    = path.resolve(__dirname, '../../..');
const SERVER_PATH = path.join(repoRoot, 'ai/mcp/server/knowledge-base/mcp-server.mjs');
const KB_URL      = process.env.NEO_INTEGRATION_KB_URL || 'http://127.0.0.1:13000';

test.describe('KB Remote MCP Transport (#11644)', () => {
    test('validates KB remote transport with session persistence across multiple tools', async () => {
        const readiness = await getReadiness();
        test.skip(readiness.dockerAvailable === false, `Docker unavailable: ${readiness.reason}`);
        expect(readiness.servicesReady, readiness.reason).toBe(true);

        const client = await createIdentityClient({
            baseUrl   : KB_URL,
            clientName: 'neo-integration-kb-remote',
            identity  : 'kb-remote-user'
        });

        try {
            const health = await callJsonTool(client, 'healthcheck');
            expect(health.status).toBe('healthy');

            const documents = await callJsonTool(client, 'list_documents', {
                limit : 1,
                offset: 0
            });
            expect(documents).toBeDefined();

            const query = await callJsonTool(client, 'query_documents', {
                query: 'What is Neo.mjs?',
                limit: 2
            });
            expect(query).toBeDefined();
            if (query.message) {
                expect(typeof query.message).toBe('string');
            } else {
                expect(Array.isArray(query.results)).toBe(true);
            }
        } finally {
            await client.close();
        }
    });

    test('refuses retired stdio transport and exits non-zero with UNSUPPORTED_TRANSPORT', async () => {
        const result = await new Promise((resolve, reject) => {
            const child = spawn('node', [SERVER_PATH], {
                env: {
                    ...process.env,
                    NEO_TRANSPORT: 'stdio'
                },
                stdio: ['ignore', 'pipe', 'pipe']
            });

            let stdout = '';
            let stderr = '';

            child.stdout.on('data', chunk => {
                stdout += chunk.toString();
            });
            child.stderr.on('data', chunk => {
                stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (code, signal) => resolve({code, signal, stdout, stderr}));
        });

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('UNSUPPORTED_TRANSPORT');
        expect(result.stderr).toMatch(/Transport "stdio" is retired/);
        expect(result.stdout).toBe('');
    });
});
