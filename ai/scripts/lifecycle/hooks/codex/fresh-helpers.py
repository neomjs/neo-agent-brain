"""Policy body embedded in each resident's hash-reviewed Codex PreToolUse command."""
import json
import sqlite3
import sys
from pathlib import Path

MODELS = set()  # Filled from Fleet's allowed helper models before hashing.
GUIDANCE = ('Start a new helper with fork_turns="none" and explicit model '
            '"gpt-6-luna" or "gpt-6.1-terra" (5.6 Luna/Terra also allowed). '
            'Pass only a short, self-contained brief.')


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
    if len(rows) != 1 or rows[0][1] not in MODELS:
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
        return (args.get("model") in MODELS and args.get("fork_turns") == "none"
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
