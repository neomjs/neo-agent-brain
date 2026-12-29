#!/usr/bin/env bash
#
# pre-push hook — Cloud-Native KB ingestion (Epic #11624).
# Streams the changed files of a `git push` into the tenant's Knowledge Base.
#
# Install:  cp ai/examples/cloud-deployment/pre-push-hook.sh .git/hooks/pre-push
#           chmod +x .git/hooks/pre-push
# Contract: learn/agentos/cloud-deployment/HookWiring.md
#
set -euo pipefail

TENANT_ID="${NEO_KB_TENANT_ID:-example-tenant}"
REPO_SLUG="${NEO_KB_REPO_SLUG:-example/repo}"
MCP_URL="${NEO_KB_MCP_URL:-}"

fail_runtime_root() {
    printf '%s\n' "[kb-pre-push] $1" >&2
    exit 2
}

AGENTOS_ROOT="${NEO_AGENTOS_RUNTIME_ROOT:-}"

[ -n "$AGENTOS_ROOT" ] ||
    fail_runtime_root "NEO_AGENTOS_RUNTIME_ROOT is required and must name the absolute neo-agent-brain checkout"
[[ "$AGENTOS_ROOT" = /* ]] ||
    fail_runtime_root "NEO_AGENTOS_RUNTIME_ROOT must be absolute: $AGENTOS_ROOT"
[ -d "$AGENTOS_ROOT" ] ||
    fail_runtime_root "NEO_AGENTOS_RUNTIME_ROOT is not a directory: $AGENTOS_ROOT"

PUSH_CLIENT="$AGENTOS_ROOT/ai/scripts/maintenance/kbPushClient.mjs"
INGEST_CLI="$AGENTOS_ROOT/ai/scripts/maintenance/ingestTenant.mjs"

[ -f "$PUSH_CLIENT" ] || fail_runtime_root "KB push client not found: $PUSH_CLIENT"
[ -f "$INGEST_CLI" ]  || fail_runtime_root "tenant ingest CLI not found: $INGEST_CLI"

build_remote_envelope() {
    # Git's NUL-delimited raw diff pairs each literal path with its pushed blob ID.
    # A rename becomes a deletion and an addition, even when rename detection is configured.
    node -e '
        const {execFileSync} = require("node:child_process");
        const [base, headRevision, tenantId, repoSlug] = process.argv.slice(1);
        const decoder = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
        const git = (...args) => execFileSync("git", args, {
            maxBuffer: require("node:buffer").constants.MAX_STRING_LENGTH,
            stdio: ["ignore", "pipe", "inherit"]
        });
        const delta = git("diff", "--raw", "--no-abbrev", "--no-renames", "-z", base, headRevision, "--");
        if (!delta.length) process.exit(0);

        const fields = decoder.decode(delta).split("\0");
        const files = [], deleted = [];
        for (let i = 0; i < fields.length - 1; i += 2) {
            const [, mode, , oid, status] = fields[i].split(" ");
            const sourcePath = fields[i + 1];
            if (status === "D") {
                deleted.push({sourcePath, repoSlug});
                continue;
            }
            if (mode !== "100644" && mode !== "100755") {
                throw new Error("Expected a regular Git file: " + JSON.stringify(sourcePath));
            }
            const bytes = git("cat-file", "blob", oid);
            if (bytes.includes(0)) throw new Error("Binary file: " + JSON.stringify(sourcePath));
            files.push({sourcePath, content: decoder.decode(bytes)});
        }
        process.stdout.write(JSON.stringify({tenantId, repoSlug, files, deleted, headRevision}));
    ' -- "$base" "$local_sha" "$TENANT_ID" "$REPO_SLUG"
}

# git feeds pre-push "<local-ref> <local-sha> <remote-ref> <remote-sha>" lines on stdin.
while read -r local_ref local_sha remote_ref remote_sha; do
    [[ "$local_sha" =~ ^0+$ ]] && continue          # branch deletion — nothing to ingest

    if [[ "$remote_sha" =~ ^0+$ ]]; then
        base="$(git hash-object -t tree /dev/null)"  # new branch — diff from the empty tree
    else
        base="$remote_sha"
    fi

    if [ -n "$MCP_URL" ]; then
        envelope="$(build_remote_envelope)"
        if [ -z "$envelope" ]; then
            echo "[kb-pre-push] no changed or deleted files to ingest"
            continue
        fi

        printf '%s\n' "$envelope" | \
            NEO_KB_MCP_URL="$MCP_URL" \
            NEO_KB_TENANT_ID="$TENANT_ID" \
            NEO_KB_REPO_SLUG="$REPO_SLUG" \
            node "$PUSH_CLIENT" --from-stdin
        continue
    fi

    changed="$(git diff --name-only --diff-filter=ACMR "$base" "$local_sha" || true)"
    deleted="$(git diff --name-only --diff-filter=D    "$base" "$local_sha" || true)"

    if [ -n "$changed" ]; then
        # Stream each changed file as a raw ingest record — {sourcePath, content} JSONL —
        # into the bulk facade. With no parserId on the record, the server applies its
        # raw-text fallback (one whole-file chunk); a deployment with a registered parser
        # adds the matching parserId here to chunk per that parser's contract instead.
        while IFS= read -r f; do
            [ -f "$f" ] || continue
            node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({sourcePath:process.argv[1],content:fs.readFileSync(process.argv[1],"utf8")})+"\n")' "$f"
        done <<< "$changed" | node "$INGEST_CLI" "$TENANT_ID" --from-stdin
    else
        echo "[kb-pre-push] no changed files to ingest"
    fi

    # --- Local bulk fallback limitation ---
    # The bulk CLI ingests changed files only. To propagate deletions in tenant mode,
    # set NEO_KB_MCP_URL so the hook uses ai:kb-push-client and sends an
    # ingest_source_files envelope with explicit tombstones.
    if [ -n "$deleted" ]; then
        echo "[kb-pre-push] $(printf '%s\n' "$deleted" | grep -c .) deleted path(s) — wire deletion signaling per HookWiring.md"
    fi
done
