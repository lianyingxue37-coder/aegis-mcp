# aegis-mcp-guard

Zero-trust gateway for MCP servers. It sits between your agent (Claude Desktop,
Cursor, Windsurf, your own loop) and an MCP server as a transparent proxy:
risky `tools/call` requests are blocked or sent to a human for approval, a daily
budget trips a circuit breaker, and every call is audited.

AI Agent 的 MCP 零信任网关：拦截高危调用、移动端人工审批、日预算熔断、全量审计。

```
Agent  <--stdio/HTTP-->  aegis  <--stdio-->  MCP server (fs / postgres / shell ...)
```

## Install

Requires Node.js 20 or later.

```bash
npm install -g aegis-mcp-guard
aegis --demo          # local sandbox, no upstream server
```

Or run it without installing: `npx -y aegis-mcp-guard -- <server command...>`.

## Wrap an MCP server

`mcp.json` (Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "aegis-mcp-guard", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/path/to/work"],
      "env": { "AEGIS_KEY": "" }
    }
  }
}
```

Streamable HTTP servers: `aegis --http --url <mcp-endpoint> --port 8790`, then point
the agent at `http://127.0.0.1:8790`.

Run `aegis --help` for every option (`--allow-tool`, `--deny-tool`,
`--disable-rule`, `--daily-budget`, `--rules <file>`, `--snapshot-root`, ...).

## Plans

The community tier needs no key: high-risk calls are blocked and up to 1,000 calls a
day are audited. A Pro key from
<https://lianyingxue37-coder.github.io/aegis-mcp/#pricing> adds human approval,
the budget circuit breaker and unlimited auditing. Pro lifetime adds local file
snapshots with `aegis rollback <snapshotId> --snapshot-root <directory>`.

## Environment

| Variable | Purpose |
|---|---|
| `AEGIS_KEY` | License key (`AEGIS-PRO-...`). Empty means community tier. |
| `AEGIS_API_BASE` | License server. Defaults to the hosted Aegis-MCP service. |
| `AEGIS_HOME` | State directory for audit log, license cache and snapshots (default `~/.aegis`). |
| `AEGIS_DAILY_BUDGET_USD` | Daily cost circuit breaker. |
| `AEGIS_APPROVAL_TIMEOUT_MS` | How long to wait for a human decision (default 120000). |
| `AEGIS_SNAPSHOT_ROOT` | Opt in to file snapshots under this directory. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Approval cards via Telegram. |
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_CHAT_ID` | Approval cards via Feishu (Lark). |

Without an approval channel, calls that need approval are blocked.

## Links

- Source, rules and architecture: <https://github.com/lianyingxue37-coder/aegis-mcp>
- Issues: <https://github.com/lianyingxue37-coder/aegis-mcp/issues>

MIT licensed.
