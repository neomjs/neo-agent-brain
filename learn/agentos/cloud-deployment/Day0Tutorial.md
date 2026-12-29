# Day-0 Cloud Deployment Tutorial

> **Status - MVP first-run tutorial for #11728.** This is the linear PoC path for
> an external operator or fresh agent. It proves the adoption ladder without
> requiring private maintainer knowledge. Keep deeper rationale in the
> [Deployment Cookbook](../DeploymentCookbook.md) and the rest of this guide tree.

## Goal

At the end of this tutorial, a fresh operator has:

1. run a Dockerized remote-MCP healthcheck demo;
2. connected to Memory Core and Knowledge Base over StreamableHTTP;
3. queried Neo-shared KB content;
4. pushed one tenant repo payload through the KB repo-push MCP facade and
   reviewed the production repo-push client form;
5. emitted one client-side `parsed-chunk-v1` parser payload;
6. exercised the bulk/backfill path for work over the MCP volume gate;
7. identified the backup/redeploy handoff that must be verified before the
   deployment is treated as durable.

Milestones 0–5 use a disposable local fixture with a test provider.
For a deployed service behind Caddy or another ingress, use your deployment’s
[authenticated client](./ClientAuthentication.md). If the connection fails, the
[Connection Troubleshooting](./Troubleshooting.md) guide maps each
connect-error (Invalid Host, missing `Accept` header, the auth layers, the
`initialize` handshake) to its fix.

When using the optional ingress profile, `deploy/cloud/Caddyfile` binds
`tls internal` to `NEO_DEPLOY_HOSTNAME`, defaulting to `localhost`. Set
`NEO_DEPLOY_HOSTNAME` before starting the ingress service when testing a named
host. If you enable the `gitlab-pat` auth profile and compose reports unhealthy
KB/MC containers or `dependency <svc> failed to start`, see the
[Connection Troubleshooting](./Troubleshooting.md) entry for the required
healthcheck bearer token.

## Prerequisites

Run from a Brain checkout that contains the independent Cloud package and
repo-push client:

```bash
git clone https://github.com/neomjs/neo-agent-brain.git
cd neo-agent-brain
npm install
npm --prefix cloud ci
npm --prefix cloud run prepare:runtime
```

> **Deploy images source the Brain independently.** The `deploy/cloud` images build by
> cloning `neo-agent-brain` at a pinned ref (`NEO_REF`), so they do **not** require a
> co-located checkout — any operator or CI host can build them. This Brain checkout is for
> running the tutorial's commands and for dev iteration (`--build-arg NEO_SOURCE=local`,
> with this repository's root as the build context). `NEO_REF` must be a **full commit SHA**:
> a channel name makes the source layer cache-stable, so the build would silently package
> the commit that channel pointed at the first time it ran (#16635). Resolve once with
> `export NEO_REVISION=$(git ls-remote https://github.com/neomjs/neo-agent-brain.git dev | cut -f1)`;
> Compose maps that single pin to both internal Docker arguments.

Required local tools:

| Tool | Check | Expected output |
|---|---|---|
| Node.js 24+ | `node --version` | `v24...` |
| npm | `npm --version` | a version string |
| Docker Compose | `docker compose version` | a Compose version string |

Container runtime choices:

| Runtime | Fit | Setup hint |
|---|---|---|
| Docker Desktop | macOS / Windows desktop default. | Install Docker Desktop and start it before running `docker compose`. |
| Docker Engine | Linux host or server default. | Install the Docker Engine and Compose plugin from your distribution or Docker packages. |
| Colima | Open-source macOS VM runtime with Docker-compatible sockets. | Install `colima` plus Docker CLI tooling, then start a VM before running this tutorial. |
| Podman | Docker-compatible alternative for teams already standardized on Podman. | Enable Docker-compatible Compose support and verify `docker compose version`. |
| OrbStack | macOS desktop runtime with Docker-compatible CLI integration. | Install OrbStack, start it, and verify `docker compose version`. |

All commands in this guide use Docker's canonical no-dash `docker compose`
form. If your runtime only exposes the legacy `docker-compose` binary, wire it
as a Docker CLI plugin before continuing.

For local macOS VM runtimes such as Colima, size the VM for the Agent OS stack:
use roughly 16 GiB as the practical minimum for Chroma + KB + MC +
Orchestrator, and 24+ GiB when loading local chat models alongside the stack.

> **Colima bind-mount gotcha (macOS).** Colima only bind-mounts paths the VM is
> configured to share — your home directory by default. If the deployment (and its
> bind-mounted data dirs) sits **outside** a mounted path, the mounts silently resolve
> to empty VM-local directories: containers start, but your data is not where you expect
> and does not persist on the host — and a `colima restart` does **not** fix it. Keep the
> deployment under a mounted path (somewhere under `$HOME`), or add its parent to Colima's
> mounts (`colima start --mount <path>:w`) before deploying. Verify with
> `colima list`/the mount table that your deploy path is actually shared.

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `docker: command not found` | Docker is not installed in this environment. | Install Docker Desktop / Docker Engine or run the tutorial on a Docker-capable host. |
| `docker: unknown command: docker compose` | Docker CLI is installed, but the Compose plugin path is not wired. This is common after `brew install docker docker-compose` on macOS. | `mkdir -p ~/.docker/cli-plugins && ln -sf "$(brew --prefix)/bin/docker-compose" ~/.docker/cli-plugins/docker-compose` |
| `Cannot connect to the Docker daemon` | Docker is installed but not running or not accessible. | Start Docker and verify `docker info`. |
| `npm ERR!` during install | Dependencies are missing or the registry is unavailable. | Retry after network recovery; do not continue with a partial `node_modules`. |

## Milestone 0 - Runnable Remote-MCP Healthcheck Demo

Start the Day 0 fixture stack. It uses the same Dockerized topology as the
integration harness: Chroma, a deterministic OpenAI-compatible provider mock
that serves embeddings plus chat completions, KB, and MC.

```bash
export NEO_DAY0_PROJECT="neo-day0"

docker compose \
  -p "$NEO_DAY0_PROJECT" \
  -f deploy/cloud/docker-compose.test.yml \
  up --build -d --wait chroma embedding-server kb-server mc-server
```

Define this Bash function once in the same shell you’ll use for the tutorial.
Run it from the Brain checkout root so Node can load the installed client.
It sends the demo identity only to the fixture. Each call opens a fresh
connection, so the query in Milestone 1 checks what a second client can read.

```bash
day0_call() {
  node --input-type=module - "$@" <<'NODE'
import {readFileSync} from 'node:fs';
import Neo from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import Client from './ai/mcp/client/Client.mjs';
import {decodeToolResult, hasIngestFailure} from './ai/scripts/maintenance/kbPushClient.mjs';

const [port, identity, tool, file] = process.argv.slice(2);
if (!['13000', '13001'].includes(port)) throw new Error('Use a Day 0 fixture port');
const client = Neo.create(Client, {
  serverName: 'day0',
  connectionConfig: {
    transportType: 'streamable-http',
    url: `http://127.0.0.1:${port}/mcp`,
    transportOptions: {requestInit: {headers: {'X-PREFERRED-USERNAME': identity}}}
  }
});
try {
  await client.ready();
  const result = await client.callTool(tool, file ? JSON.parse(readFileSync(file, 'utf8')) : {});
  const text = result.content?.find(item => item.type === 'text')?.text;
  const payload = result.structuredContent ?? text ?? result.content;
  console.log(typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
  const failedImport = tool === 'ingest_source_files' && hasIngestFailure(result.structuredContent ?? decodeToolResult(result));
  if (result.isError || failedImport) process.exitCode = 1;
} finally {
  await client.close();
}
NODE
}
```

The fixture publishes these local endpoints:

| Service | URL |
|---|---|
| KB MCP | `http://127.0.0.1:13000/mcp` |
| MC MCP | `http://127.0.0.1:13001/mcp` |
| Chroma heartbeat | `http://127.0.0.1:18080/api/v2/heartbeat` |

Call both healthchecks:

```bash
day0_call 13000 day0-operator healthcheck
day0_call 13001 day0-operator healthcheck
```

Expected output from each command includes:

```json
{
  "status": "healthy"
}
```

If Docker is unavailable, the host cannot execute the Docker proof. That is an
environment blocker, not a Neo deployment result.

The healthcheck proves MCP transport, auth stamping, Chroma connectivity, and
provider configuration visibility. It is not by itself a full model-readiness
proof. The integration suite also exercises the same cloud profile through
`test/playwright/integration/CloudProviderReadiness.integration.spec.mjs`, which
calls the deployed Memory Core container against explicit mocked provider
endpoints for:

- OpenAI-compatible `/v1/embeddings`
- streaming OpenAI-compatible `/v1/chat/completions`
- the Dream/REM graph-mutator provider dispatch seam

For production, provider/auth/storage ownership starts at the Tier-1
`ai/config.template.mjs` contract. KB and MC consume that shared provider and
auth shape, while keeping server-local boundaries for ports, collection names,
SQLite paths, and MCP transport details. The two supported cloud-provider
profiles are intentionally distinct:

| Profile | Selectors | Endpoint shape | Use when |
|---|---|---|---|
| Native Ollama | `NEO_MODEL_PROVIDER=ollama`, `NEO_EMBEDDING_PROVIDER=ollama` | Ollama `/api/chat` and `/api/embed` | The deployment exposes a real Ollama service and you want native Ollama request semantics. |
| OpenAI-compatible fallback | `NEO_MODEL_PROVIDER=openAiCompatible`, `NEO_EMBEDDING_PROVIDER=openAiCompatible` | `/v1/chat/completions` and `/v1/embeddings` | The deployment runs MLX, LM Studio, [llama.cpp](./LlamaCppProfile.md), managed OpenAI-compatible infrastructure, or an Ollama endpoint that intentionally exposes the OpenAI-compatible surface. |

Do not mix the selectors accidentally. A native Ollama deployment should prove
the native routes; an OpenAI-compatible deployment should prove both `/v1`
routes. Container health or embeddings-only success is not enough to hand a
cloud deployment to agents. For llama.cpp, run the dedicated
[llama.cpp profile](./LlamaCppProfile.md) before treating the backend as
Agent OS-ready.

For the production profile, the same readiness idea is encoded in
[`deploy/cloud/docker-compose.yml`](https://github.com/neomjs/neo-agent-brain/blob/dev/deploy/cloud/docker-compose.yml): Chroma
must be healthy before KB and MC start. The day-0 proof above is the operator
check that the remote KB and MC MCP endpoints themselves answer before the
deployment is handed to agents.

## Milestone 1 - Memory Core Connection

Check that Memory Core reports a database connection for the same demo identity.

```bash
day0_call 13001 day0-operator healthcheck
```

Expected payload fields:

```json
{
  "status": "healthy",
  "database": {
    "connection": {
      "connected": true,
      "engines": { "chroma": true }
    }
  },
  "providers": {
    "auth": {
      "configured": "proxy-header"
    }
  }
}
```

Then write and query one memory from the same identity:

```bash
cat > /tmp/day0-memory.json <<'JSON'
{
  "prompt": "day-0 tutorial smoke",
  "decisionContext": "Use the fixture identity so a fresh client can find the same turn.",
  "response": "memory-core-ok",
  "agent": "day0-operator"
}
JSON

day0_call 13001 day0-operator add_memory /tmp/day0-memory.json
```

The write returns a memory ID. The fixture indexes the turn asynchronously.
Run the query with the same identity. If the turn is still pending, repeat
the query after the next drain without submitting another write.

```bash
cat > /tmp/day0-memory-query.json <<'JSON'
{
  "query": "day-0 tutorial smoke",
  "nResults": 3
}
JSON

day0_call 13001 day0-operator query_raw_memories /tmp/day0-memory-query.json
```

Expected result: at least one returned memory includes `memory-core-ok`.

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `401 Unauthorized: Missing proxy identity header` | `NEO_AUTH_TRUST_PROXY_IDENTITY=true` but no trusted identity header reached the MCP server. | Verify ingress header stripping/injection and use the same auth path as real agents. |
| `database.connected: false` | MC cannot reach Chroma or SQLite graph storage. | Check `NEO_CHROMA_HOST`, `NEO_CHROMA_PORT`, `NEO_MEMORY_DB_PATH`, and container networking. |

## Milestone 2 - Knowledge Base Connection Over Neo-Shared Content

Check the Knowledge Base connection on the other fixture port.

```bash
day0_call 13000 day0-operator healthcheck
```

Expected payload fields:

```json
{
  "status": "healthy",
  "database": {
    "connection": {
      "connected": true,
      "collections": {
        "knowledgeBase": {
          "exists": true
        }
      }
    }
  },
  "features": {
    "embedding": true
  }
}
```

Seed the Neo-shared corpus once inside the KB container before querying it:

```bash
docker compose \
  -p "$NEO_DAY0_PROJECT" \
  -f deploy/cloud/docker-compose.test.yml \
  exec -T kb-server \
  node ./ai/scripts/maintenance/syncKnowledgeBase.mjs
```

For a production compose stack, use the same one-shot form against the deployed
`kb-server`. This is an operator-triggered seed/import, not the periodic cloud
orchestrator `kbSync` lane; `NEO_ORCHESTRATOR_KB_SYNC_ENABLED` remains `false`
per [ADR 0014](https://github.com/neomjs/neo-agent-brain/blob/dev/learn/agentos/decisions/0014-cloud-deployment-topology-and-scheduler-task-taxonomy.md).

Then query Neo-shared content:

```bash
cat > /tmp/day0-kb-query.json <<'JSON'
{
  "query": "cloud deployment tenant ingestion model",
  "type": "guide",
  "limit": 3
}
JSON

day0_call 13000 day0-operator ask_knowledge_base /tmp/day0-kb-query.json
```

Check the returned references for indexed source paths. The fixture’s chat
provider echoes up to 240 characters of its input. Use a real provider to
evaluate answer quality and whether the most relevant guide ranks first.

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `collection does not exist` | The KB collection was not initialized. | Run the one-shot `kb-server` sync above, or inspect KB startup logs. |
| Empty answer with healthy DB | The curated Neo content is not indexed. | Verify the image contains the Neo source trees and re-run the one-shot Neo-shared KB sync before tenant onboarding. |
| `Tool not found: ask_knowledge_base` | The endpoint is not the KB MCP server. | Verify `/kb/mcp` routing and `NEO_PUBLIC_URL`. |

## Milestone 3 - Tenant Repo Ingestion

Pick a secret-free tenant tuple:

```bash
export NEO_KB_TENANT_ID="client-org"
export NEO_KB_REPO_SLUG="neomjs/create-app"
export NEO_KB_INGEST_TOKEN="<repo-push-automation-token>"
```

Start with one file. This first import has no previous revision to compare.
On later pushes, list removed paths in `deleted` so the server can apply
those deletions without deriving them from a revision range.

```bash
cat > /tmp/day0-envelope.json <<'JSON'
{
  "tenantId": "client-org",
  "repoSlug": "neomjs/create-app",
  "files": [
    {
      "sourcePath": "docs/hello.md",
      "content": "# Hello from the tenant repo\n\nThis chunk proves day-0 tenant ingestion."
    }
  ],
  "deleted": []
}
JSON
```

Submit it to the local fixture through the MCP tool helper. The helper sends
the trusted tenant identity header, so the server can stamp the tenant context:

```bash
day0_call 13000 "$NEO_KB_TENANT_ID" ingest_source_files /tmp/day0-envelope.json
```

Production repo-push automation should use the deployable client and token
flow from [Hook Wiring](./HookWiring.md):

```bash
npm run ai:kb-push-client -- \
  --url "https://agent-os.example.com/kb/mcp" \
  --tenant-id "$NEO_KB_TENANT_ID" \
  --repo-slug "$NEO_KB_REPO_SLUG" \
  --from-file /tmp/day0-envelope.json
```

Expected output:

```json
{
  "ingested": 1,
  "errors": []
}
```

Then query the tenant phrase:

```bash
cat > /tmp/day0-tenant-query.json <<'JSON'
{
  "query": "Hello from the tenant repo day-0 tenant ingestion",
  "type": "all",
  "limit": 3
}
JSON

day0_call 13000 "$NEO_KB_TENANT_ID" ask_knowledge_base /tmp/day0-tenant-query.json
```

Look for `docs/hello.md` in the references. The mock provider’s echo alone
doesn’t prove retrieval. The same query from a different tenant must never
return private tenant content.

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| HTTP `401` / `Unauthorized` | Missing, expired, or wrong-audience repo-push token. | Refresh the automation identity token and verify the audience/resource matches the public KB MCP URL. |
| `KB_INGEST_TENANT_MISMATCH` | Payload tenant claim conflicts with authenticated tenant context. | Fix the token/identity mapping or remove the client-side tenant claim. |
| `KB_INGEST_VOLUME_EXCEEDED` | The payload exceeded `mcpSyncMaxChunks`. | Split the envelope or use Milestone 5's bulk path. |
| `errors` is non-empty | The import reported a failure even if some files were stored. | Check each `{code, message}` before retrying. For `KB_REVISION_BOUNDARY_UNAVAILABLE`, omit revision bounds on the first upload. |

## Milestone 4 - One Client-Side Parser

From the Brain checkout root, read the example workspace’s `.proto` file and
submit its contents as a single `parsed-chunk-v1` record. Node’s built-in file
reader is enough for this example.

```bash
node - <<'NODE' > /tmp/day0-proto-envelope.json
const fs = require('fs');
const content = fs.readFileSync('ai/examples/cloud-deployment/minimal-external-workspace/proto/example.proto', 'utf8');

process.stdout.write(JSON.stringify({
  tenantId: 'client-org',
  repoSlug: 'neomjs/create-app',
  files: [{
    sourcePath: 'proto/example.proto',
    parsedChunks: [{
      schemaVersion: '1.0.0',
      tenantId: 'client-org',
      repoSlug: 'neomjs/create-app',
      rootKind: 'external-source',
      sourcePath: 'proto/example.proto',
      content,
      hashInputs: ['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion'],
      parserId: 'proto-client-day0',
      parserVersion: '1.0.0',
      kind: 'schema',
      name: 'example.proto'
    }]
  }]
}));
NODE

day0_call 13000 "$NEO_KB_TENANT_ID" ingest_source_files /tmp/day0-proto-envelope.json
```

Expected output:

```json
{
  "ingested": 1,
  "errors": []
}
```

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `KB_PARSED_CHUNK_INVALID` | The record violates `parsed-chunk-v1`. | Validate against [`parsed-chunk-v1.schema.json`](../../../ai/services/knowledge-base/parser/parsed-chunk-v1.schema.json); remove unknown top-level fields. |
| `KB_PARSED_CHUNK_EMBEDDING_REJECTED` | The client sent an `embedding` field. | Remove embeddings; the KB server owns embedding generation. |
| Parser output accepted but query misses it | Tenant identity, visibility, or repo slug does not match the query context. | Query as the same authenticated tenant and verify `repoSlug`. |

## Milestone 5 - Bulk / Volume-Gate Path

The MCP path is for bounded push deltas. To prove the operator response to the
volume gate, first know the failure:

```json
{
  "code": "KB_INGEST_VOLUME_EXCEEDED",
  "batchSize": 312,
  "threshold": 50
}
```

The response is either split into smaller repo-push envelopes or run a
deployment-host bulk import. In the local fixture, run the bulk CLI inside the
KB container so it uses the same container-local embedding and Chroma endpoints:

```bash
node - <<'NODE' > /tmp/day0-bulk.jsonl
for (let i = 0; i < 3; i++) {
  process.stdout.write(JSON.stringify({
    schemaVersion: '1.0.0',
    tenantId: 'client-org',
    repoSlug: 'neomjs/create-app',
    rootKind: 'external-source',
    sourcePath: `bulk/doc-${i}.md`,
    content: `# Bulk doc ${i}\n\nBulk import smoke record ${i}.`,
    hashInputs: ['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion'],
    parserId: 'bulk-day0',
    parserVersion: '1.0.0',
    kind: 'doc-section',
    name: `Bulk doc ${i}`
  }) + '\n');
}
NODE

cat /tmp/day0-bulk.jsonl | docker compose \
  -p "$NEO_DAY0_PROJECT" \
  -f deploy/cloud/docker-compose.test.yml \
  exec -T kb-server \
  node ./ai/scripts/maintenance/ingestTenant.mjs client-org --from-stdin --batch-size 2
```

Expected output:

```json
{
  "tenantId": "client-org",
  "ingested": 3,
  "errors": []
}
```

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `Deferred: heavy-maintenance lease held by ...` | Another heavy KB job is active. | Retry after the holder completes. |
| `KB_INGEST_CLI_JSONL_PARSE_FAILED` | A JSONL line is malformed. | Fix the line; the CLI reports parse errors without hiding sibling records. |
| Non-zero CLI exit | One or more records failed. | Inspect the printed `errors` array before retrying. |

## Milestone 6 - Optional Pull Mode / Server-Side Tenant Repo Sync

Push (Milestone 3) is the primary tenant-ingestion path — tenant repo workflow drives the publish cadence under a service-account identity, and the deployment never holds tenant-repo credentials. Pull mode is the **additive alternative** for tenants who want the deployment to own the ingestion cadence (orchestrator polls the tenant repo on a schedule rather than waiting on a `pre-push` hook).

The substrate that powers pull mode shipped via Epic [#11731](https://github.com/neomjs/neo/issues/11731) — clone-trust + credential-boundary contract (`TenantRepoAccessContract` + `GitMirror`), envelope builder, scheduler lane, `RawRepoSource`, `branchRef`, `file:` credentialRef, Tier-1 `tenantRepoMirrorRoot` fallback. Read [Tenant Ingestion Model](./TenantIngestionModel.md) for the operator decision model and [Hook Wiring](./HookWiring.md) for the push-vs-pull selection guide.

**Skip this milestone if push covers your tenant content.** Pull is additive, not a prerequisite for the Day-0 operator handoff.

If pull mode applies to your deployment, configure one tenant repo as a smoke. The pull-mode polling config resolves through the same three tiers as the rest of tenant config: the `kb-config:<tenantId>` graph node → the `kb-config.yaml` bootstrap (`tenants.<id>.tenantRepos`) → the local `config.mjs` `aiConfig.tenantRepos[]` default. `kb-config.yaml` is the canonical bootstrap tier; the `config.mjs` overlay below remains the Tier-3 default fallback.

```js
// In <NEO_SOURCE_DIR>/ai/mcp/server/knowledge-base/config.mjs (operator overlay — Tier-3 default):
tenantRepos: [
    {
        tenantId      : 'client-org',
        repoSlug      : 'client-org/example-repo',
        cloneUrl      : 'https://git.example.com/client-org/example-repo.git',  // clean URL; no userinfo@
        credentialRef : 'env:NEO_TENANT_EXAMPLE_TOKEN',                          // reference-only; resolved at GIT_ASKPASS time
        branchRef     : 'main'                                                   // optional; defaults to 'HEAD' = remote default
    }
]
```

Set the credential at the deployment env (compose, k8s Secret, or `file:/run/secrets/<name>` per [#12046](https://github.com/neomjs/neo/pull/12046)):

```bash
export NEO_TENANT_EXAMPLE_TOKEN="<read-only-repo-access-token>"
```

Trigger the first sync:

```bash
node ai/scripts/maintenance/syncTenantRepos.mjs --repo-slug client-org/example-repo
```

Expected output:

```json
{
  "status": "completed",
  "details": {
    "repoCount": 1,
    "completedCount": 1,
    "repos": [{"tenantId": "client-org", "repoSlug": "client-org/example-repo", "status": "active", "lastIngestedRev": "<sha>"}]
  }
}
```

With your [authenticated KB client](./ClientAuthentication.md), call
`ask_knowledge_base` as the tenant you configured. Ask about a phrase unique
to the synced repository and verify the returned source path. The earlier
fixture query checks a different repository.

Failure signatures:

| Signature | Meaning | Fix |
|---|---|---|
| `KB_GITMIRROR_CLONE_FAILED` | Clone subprocess failed (network, auth, missing repo, or — Day-0 — missing `git` binary in older deploy images per [#12036](https://github.com/neomjs/neo/issues/12036)). | Verify `read_repository` scope on the token; verify deploy image is built from current `deploy/cloud/Dockerfile` (post-#12037 ships `git`). |
| `KB_TENANT_REPO_CREDENTIAL_REF_REQUIRED` / `KB_GITMIRROR_CREDENTIAL_REF_INVALID` | `credentialRef` missing or doesn't resolve at runtime. | Confirm the env var name matches the `credentialRef` exactly; for `file:` scheme, confirm the file exists + is non-empty. |
| `KB_TENANT_REPO_MIRROR_ROOT_REQUIRED` | No per-repo `mirrorRoot`, no Tier-1 default, no env var. | Set `NEO_TENANT_REPO_MIRROR_ROOT=/app/.neo-ai-data` in compose env (the canonical default, env-bound to `aiConfig.orchestrator.tenantRepoMirrorRoot` per [#12050](https://github.com/neomjs/neo/pull/12050)). |

### Operator-owned Custom Source (genuinely orthogonal)

A separate operator pattern: the deployment owns the source territory entirely — running its own full-corpus build over a repo it has on disk, *not* polling a tenant repo through `tenantRepos[]`. That's a [Custom Source](./CustomSources.md) workflow (`Source.extract` + `SourceRegistry`), distinct from pull mode. Both can coexist in a single deployment (pull-mode for tenant-owned repos + Custom-Source for operator-owned content territories).

Expected day-0 result for this milestone is one of:

```text
pull mode configured for <tenantId>/<repoSlug>; first sync completed at <sha>
```

or:

```text
skipped — push (Milestone 3) covers our tenant content
```

or:

```text
operator-owned Custom Source registered intentionally
```

## Milestone 7 - Backup, Redeploy, Handoff

Before handing the deployment to agents, prove the Memory Core store survives a
container rebuild and that KB content can be regenerated or re-pushed.

Record the two orchestrator-state hashes from the running container before the
recreate:

```bash
docker compose exec -T orchestrator node --input-type=module -e '
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";

for (const name of ["orchestrator-state.json", "tenant-repo-sync-revisions.json"]) {
    const filePath = join(process.env.NEO_AI_ORCHESTRATOR_DIR, name);
    const digest   = createHash("sha256").update(readFileSync(filePath)).digest("hex");

    console.log(`${digest}  ${name}`);
}
'
```

Save both output lines, run the same command after the recreated orchestrator
starts, and compare the digests. The command uses the Node runtime guaranteed by
the shipped orchestrator image rather than assuming a separate checksum utility.

Minimum handoff checklist:

```text
[ ] shared-sqlite-data volume or managed graph-store path is persistent.
[ ] shared-handoff-data is mounted by orchestrator and mc-server at the configured handoff path.
[ ] orchestrator-state is mounted at NEO_AI_ORCHESTRATOR_DIR; record both state-file
    hashes with the command above before redeploy.
[ ] after a successful golden-path cycle, get_sandman_handoff({"sections":"all"}) returns non-null content.
[ ] backup bundles write to the redeploy-safe backup mount.
[ ] after docker compose down && docker compose up --build, MC healthcheck is healthy.
[ ] the memory written in Milestone 1 can still be queried.
[ ] get_sandman_handoff({"sections":"all"}) still returns the pre-redeploy handoff until the next cycle replaces it.
[ ] the orchestrator state/revision values and hashes still match after the
    recreated orchestrator starts; stale PID/lease artifacts did not block boot.
[ ] KB Neo-shared content is either still present or re-synced successfully.
[ ] tenant content is either still present or re-pushed by the hook/CI job.
[ ] endpoint URLs, token source, tenant id, repo slug, and known failure signatures are documented for the next agent.
```

Use your [authenticated Memory Core client](./ClientAuthentication.md) on the
deployment to call `get_sandman_handoff` with `{"sections":"all"}`. The default
response includes only `goldenPath` and leaves `content` null.

Run it after the orchestrator reports a successful `golden-path` cycle and
record `path`, `mtimeMs`, plus a hash of `content`. Run it again immediately
after the recreate, before another Golden Path cycle can replace the artifact.
`content` must remain non-null and its recorded hash and `mtimeMs` must match.
The returned container path must be the configured
`/app/.neo-ai-data/handoff/sandman_handoff.md`. A
`reason: "handoff-not-found"` envelope is a failed persistence proof, not an
acceptable empty state.

Production compose persistence is documented in the
[Deployment Cookbook](../DeploymentCookbook.md). Do not treat a demo stack that
uses tmpfs or disposable test volumes as durable evidence.

## Final Operator Handoff

Record this small state bundle before the first real agent session uses the
deployment:

```text
MC URL:
KB URL:
Auth mode: proxy-header | OIDC
Tenant id:
Repo slug:
Repo-push token source:
Last successful MC healthcheck:
Last successful KB healthcheck:
Last successful tenant push:
Backup location:
Known skipped milestones:
```

If any milestone is skipped, name the blocker explicitly. A future agent should
never have to infer whether the deployment is incomplete, unauthenticated demo
only, or intentionally deferred.

## What a healthy containerized stack still does not do

Every milestone above can pass, every healthcheck can report green, and the
deployment can still have **no wake delivery and no host-bound effects**. That is
not a defect — it is the three-role split working as designed. The container plane
is one role; the host side is **two**, and conflating them is what leaves a
deployment silently deaf:

| Role | Runs | Owns |
|---|---|---|
| `container-plane` | the Compose stack you just brought up | every graph, corpus, and maintenance lane |
| `host-edge` | a second process on the host, started separately | host/session/desktop effects |
| `wake-receiver` | a **third** process on the host, started separately | durable acceptance of signed wakes and local harness delivery |

Nothing in the containerized stack announces the second half, which is exactly how
a machine runs for hours with wake dead while everything reports healthy. If your
deployment needs host-bound effects, the host edge is a separate, explicit step:

```sh
npm run ai:host-edge
```

**That command does not give you wake delivery.** The host side owns wake, but the
process that accepts it is the receiver, and `ai:host-edge` neither starts nor
supervises it — a deployment that runs only the command above is exactly as deaf
as the containerized stack, and just as quiet about it. Wake needs its own
process, with a route manifest, a state directory, and a port:

```sh
npm run ai:wake-receiver -- --manifest … --state-dir … --host … --port …
```

Neither is an installer — the macOS LaunchAgents are optional supervision over
those same commands. Their platform reach differs: the host edge runs anywhere
Node runs, while the wake receiver is POSIX-only because it refuses a manifest
carrying group or other permission bits, which Windows cannot express. Full
procedure, platform matrix, the complete receiver invocation, and the
signed-route setup:
[`ai/scripts/lifecycle/local-agent-os/README.md`](../../../ai/scripts/lifecycle/local-agent-os/README.md).

**A containerized-only deployment is a valid choice** — plenty of installs want
exactly that. It simply does not get wakes, and now it says so rather than leaving
you to discover it from missing messages.

## Related

- [Connection Troubleshooting](./Troubleshooting.md) - the connect-error ladder + deployment gotchas (Caddyfile rebuild, network-internal ports, the two auth layers) for when a connection does not work.
- [Deployment Cookbook](../DeploymentCookbook.md) - deployment authority and service topology.
- [Overview](./Overview.md) - cloud ingestion concepts and tenant/Neo-shared split.
- [llama.cpp Profile](./LlamaCppProfile.md) - OpenAI-compatible llama.cpp provider profile and dual-residency smoke.
- [Tenant Ingestion Model](./TenantIngestionModel.md) - repo identity, parser dispatch, and source-family inventory.
- [Hook Wiring](./HookWiring.md) - `ai:kb-push-client`, `ingest_source_files`, and bulk ingestion.
- [Custom Parsers](./CustomParsers.md) - client-side `parsed-chunk-v1` parser contract.
- [Security](./Security.md) - tenant stamping, spoof rejection, and parser trust.
