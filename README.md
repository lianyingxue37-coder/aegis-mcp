# Aegis-MCP

**Zero-trust security & budget circuit breaker for AI agents that speak MCP.**

Agents (Claude Desktop, Cursor, Windsurf, your own loops) reach databases, shells and
files through MCP servers. A single hallucinated `DROP TABLE` or an injected
"please read ~/.ssh/id_rsa" is enough to end the day. Aegis sits *between* the agent
and the MCP server as a transparent proxy:

```
Agent  <--stdio/HTTP-->  Aegis proxy  <--stdio-->  MCP server (fs / postgres / shell ...)
                              |
                              +-- risk rules  -> block / ask a human
                              +-- budget      -> circuit break
                              +-- audit log   -> every tools/call
```

## What it does

| Capability | Community | Pro monthly | Pro lifetime |
|---|---|---|---|
| Transparent stdio/HTTP proxy | yes | yes | yes |
| Rule-based destructive-call interception | yes (block) | yes (approval) | yes (approval) |
| Daily audit limit | 1,000 | unlimited | unlimited |
| Mobile approval (Telegram / Feishu) | – | yes | yes |
| Dynamic budget circuit breaker | – | yes | yes |
| Nodes | 1 | 3 | 3 |
| Local file snapshot and restore | – | – | yes |

Pro monthly is ¥15/month in mainland China and $9/month elsewhere. Pro lifetime is
¥69 or $39 as a one-time purchase. The billing server determines the country and
currency; the website language setting does not change the price region.

## Quick start (local)

```bash
npm install
cp .env.example .env      # optional: fill keys later
npm test                  # proxy/rule/budget tests against a mock MCP server
```

Wrap a real MCP server:

```bash
# syntax
node cli/cli.js -- <command> [args...]

# filesystem server
node cli/cli.js -- npx -y @modelcontextprotocol/server-filesystem C:\work

# run the control plane
npm run dev:billing       # http://localhost:8787
```

Then point Claude Desktop's `mcp.json` at `node <path>/cli/cli.js -- <server>`.

For a Streamable HTTP MCP server, use `node cli/cli.js --http --url <mcp-endpoint>`.
The loopback proxy supports GET event streams, guarded POST calls, and session DELETE.

Pro lifetime and Team can opt in to file snapshots with `--snapshot-root <directory>`.
The gateway copies existing regular files before recognized write, edit or delete
calls in that directory. To restore a snapshot use
`node cli/cli.js rollback <snapshotId> --snapshot-root <directory>`.
This supports local single-file recovery. It cannot reconstruct changes made by shell
commands, mutations on a remote server, or a Git worktree as a whole.

## Repo layout

```
cli/      stdio proxy: JSON-RPC pipe, rules, approval, budget, audit, license
billing/  built-in HTTP server + Stripe webhooks + Supabase + Resend license delivery
web/      single-file marketing site, live sandbox, mcp.json generator
docs/     architecture, rules, deployment
auto_deploy.js  create GitHub repos, push, enable Pages, npm publish
```

## Environment

See `.env.example`. Nothing is required for local tests: missing Supabase falls back
to an in-memory store, Resend is optional for email delivery, missing Telegram keeps
high-risk calls blocked instead of prompted.

## License

MIT for the community core. Pro capabilities are gated by license key checks in
`cli/lib/license.js` and enforced server-side in `billing/`.
