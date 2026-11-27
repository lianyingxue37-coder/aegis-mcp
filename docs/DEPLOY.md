# 部署手册

## 0. 本地跑通（无需任何 key）

```bash
npm test                       # 4 组测试：规则 / 透传 / 白名单 / 审计
npm run dev:billing            # http://localhost:8787  打开官网与沙盒
```

billing 在无 key 时：Stripe 走 demo 结账、Supabase 用内存、Resend 打印到控制台。

## 1. 环境变量

复制 `.env.example` → `.env`，按下面顺序填：

| 变量 | 在哪拿 | 没有会怎样 |
|---|---|---|
| `STRIPE_SECRET_KEY` | Stripe Dashboard → Developers → API keys | 结账走 demo 模式，不发真卡 |
| `STRIPE_WEBHOOK_SECRET` | Stripe → Webhooks → 你的 endpoint | webhook 不验签（仅限本地） |
| `STRIPE_PRICE_PRO` / `_TEAM` | Stripe → Products → 价格 ID | 用内置 price_data 现建价格 |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project settings → API | license 存内存，重启丢失 |
| `RESEND_API_KEY` | resend.com → API Keys | 邮件打印到 stdout |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | @BotFather 建 bot；chat id 用 getUpdates 拿 | 高危调用直接阻断，不询问 |
| `PUBLIC_BASE_URL` | 你的域名 | success_url 指向 localhost |

Supabase 先跑 `billing/supabase/schema.sql`。

## 2. 部署 billing（Render / Railway / Fly）

**Render**：
1. New → Web Service → 连 GitHub 仓库
2. Build: `npm install`；Start: `node billing/billing_server.js`
3. 环境变量全填上；Health check path: `/api/health`
4. 绑定域名后把 `PUBLIC_BASE_URL` 改成正式域名，重启

**Stripe webhook**：
- Endpoint: `https://你的域名/webhook/stripe`
- 事件：`checkout.session.completed`、`invoice.paid`
- 把签名密钥填进 `STRIPE_WEBHOOK_SECRET`

**验证**：
```bash
curl https://你的域名/api/health
# {"ok":true,"integrations":{"stripe":true,"supabase":true,"resend":true,...}}
```

## 3. 官网（GitHub Pages）

`auto_deploy.js` 会把 `web/` 子树推到 `gh-pages` 并开启 Pages：

```bash
node auto_deploy.js --dry-run   # 先看计划
node auto_deploy.js             # 真推
```

官网是静态页，`/api/*` 请求需要反代到 billing。两种做法：

- **推荐**：Vercel 建一个 project，`rewrites` 把 `/api/*` 转到 Render 域名
- 或者把 `web/` 一并交给 Render 托管（billing 已经带静态文件服务）

## 4. 发布 npm

```bash
# 第一次
npm login
npm publish --workspace cli --access public

# 之后用 token（auto_deploy.js 会自动用 NPM_TOKEN）
NPM_TOKEN=npm_xxx node auto_deploy.js
```

发布后接入方式变成：

```json
{
  "mcpServers": {
    "aegis-fs": {
      "command": "npx",
      "args": ["-y", "@aegis-mcp/cli", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "C:\\work"],
      "env": { "AEGIS_KEY": "AEGIS-PRO-..." }
    }
  }
}
```

## 5. 上线检查清单

- [ ] `npm test` 全绿
- [ ] `/api/health` 四项集成都为 true
- [ ] Stripe 测试卡走通一单，收到 license 邮件
- [ ] `AEGIS_KEY` 校验：`curl /api/license/verify?key=...` 返回 `valid:true`
- [ ] Telegram bot 能收到审批卡片，点批准后 CLI 放行
- [ ] 审计文件 `~/.aegis/audit.jsonl` 有记录且不含明文密钥
- [ ] 备份 Supabase 的 `aegis_licenses` 表
