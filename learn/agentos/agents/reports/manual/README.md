# Manual ACP Walk Reports

Place hand-run `npm run ai:acp-walk` JSON reports here (`<agent-id>.json`) to populate the
**Servers**, **Permission**, **Restart**, **Wake**, **Tried by**, and **Date** columns of
[`../README.md`](../README.md).

## Recording a walk

```bash
npm run ai:acp-walk -- --agent <id> --out learn/agentos/agents/reports/manual/<id>.json
```

Add `"triedBy": "@your-handle"` at the top level of the generated JSON file, then regenerate the
table:

```bash
node ./ai/scripts/diagnostics/updateAcpAgentTable.mjs
```

Reports older than 90 days are automatically marked `(old)` in the table until a fresh walk is
submitted.
