"""Policy body embedded in each resident's hash-reviewed Codex PreToolUse command."""
import json
import os
import sqlite3
import stat
import sys
import time
from pathlib import Path

MODELS = set()  # Filled from Fleet's allowed helper models before hashing.
GUIDANCE = ('Start a new helper with fork_turns="none" and explicit model '
            '"gpt-6-luna" or "gpt-6.1-terra" (5.6 Luna/Terra also allowed). '
            'Pass only a short, self-contained brief.')


def distinct_fields(pairs):
    """Reject ambiguous policy records instead of letting the last duplicate win."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate policy field")
    return result


def private_record(file):
    """Read bounded operator data beside the harness. Never follow links or block on a FIFO."""
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= 256):
            return None
        raw = os.read(fd, 257)
        return json.loads(raw.decode("utf-8"), object_pairs_hook=distinct_fields) if len(raw) == info.st_size else None
    finally:
        os.close(fd)


def eligible(home, model):
    """Recheck the optional Desktop grant on each new request, including follow-ups."""
    if model in MODELS:
        return True
    if model != "gpt-6.3-astra" or home.parts[-3:] != ("harness", "codex-desktop", "codex-home"):
        return False
    try:
        if not home.is_absolute() or home.resolve(strict=True) != home:
            return False
        seat = home.parents[2]
        if private_record(seat / ".neo-codex-helper-policy.json") != {"policy": "fresh-terra-luna"}:
            return False
        grant = private_record(seat / ".neo-codex-helper-window.json")
        if not isinstance(grant, dict) or set(grant) != {"seat", "model", "start", "end"}:
            return False
        start, end = grant["start"], grant["end"]
        return (grant["seat"] == seat.name and grant["model"] == model
                and type(start) is int and type(end) is int
                and 0 < end - start <= 6 * 3600 and start <= time.time() < end)
    except (OSError, ValueError, RuntimeError):
        return False


def can_continue(home, session, tool, args):
    # A closed helper can be reloaded using the caller's current configuration.
    # Only an existing, open, fresh-history child with a known model qualifies.
    if tool == "resume_agent":
        return False
    target_id = args.get("id") if tool == "send_input" else None
    target_path = args.get("target") if tool == "followup_task" else None
    if not (target_id or target_path) or not session:
        return False
    db = sqlite3.connect((home / "state_5.sqlite").as_uri() + "?mode=ro", uri=True, timeout=.5)
    try:
        caller = db.execute("SELECT agent_path FROM threads WHERE id=?", (session,)).fetchone()
        if not caller:
            return False
        caller_path = caller[0] or "/root"
        if target_path and not target_path.startswith("/"):
            target_path = caller_path + "/" + target_path
        rows = db.execute("""
            WITH RECURSIVE ancestors(id) AS (
                SELECT ? UNION SELECT e.parent_thread_id FROM thread_spawn_edges e
                JOIN ancestors a ON a.id=e.child_thread_id
            ), family(id) AS (
                SELECT id FROM ancestors WHERE id NOT IN (SELECT child_thread_id FROM thread_spawn_edges)
                UNION SELECT e.child_thread_id FROM thread_spawn_edges e JOIN family f ON f.id=e.parent_thread_id
            )
            SELECT t.id, t.model, t.rollout_path FROM threads t JOIN family f ON f.id=t.id
            JOIN thread_spawn_edges e ON e.child_thread_id=t.id
            WHERE e.status='open' AND t.archived=0 AND t.thread_source='subagent'
              AND (t.id=? OR t.agent_path=?)
            LIMIT 2
        """, (session, target_id, target_path)).fetchall()
    finally:
        db.close()
    if len(rows) != 1 or not eligible(home, rows[0][1]):
        return False
    child_id, _, rollout = rows[0]
    source = Path(rollout).resolve(strict=True)
    if not source.is_relative_to((home / "sessions").resolve()):
        return False
    with source.open("rb") as stream:
        meta = json.loads(stream.readline(2 * 1024 * 1024))
    p = meta["payload"]
    return (meta["type"] == "session_meta" and p["id"] == child_id and p.get("parent_thread_id")
            and not p.get("forked_from_id") and not p.get("subagent_history_start_ordinal"))


def decision(event, home):
    tool = event["tool_name"]
    for namespace in ("multi_agent_v1", "multi_agent_v2", "collaboration", "functions"):
        if tool.startswith(namespace):
            tool = tool[len(namespace):].lstrip("._/")
            break
    args = event["tool_input"]
    if tool in ("Agent", "spawn_agent"):
        return (args.get("fork_turns") == "none" and eligible(home, args.get("model"))
                and not args.get("agent_type") and not args.get("fork_context"))
    if tool in ("followup_task", "send_input", "resume_agent"):
        return can_continue(home, event.get("session_id"), tool, args)
    # Includes CSV / bulk spawning, where per-child model and history cannot be pinned.
    return False


if __name__ == "__main__":
    try:
        permitted = decision(json.load(sys.stdin), Path(sys.argv[1]))
    except Exception:
        permitted = False
    if not permitted:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny",
            "permissionDecisionReason": "Neo GPT helper policy. " + GUIDANCE}}))
