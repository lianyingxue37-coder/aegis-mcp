# 部署手册

## 0. 本地跑通（无需任何 key）

```bash
npm test                       # 4 组测试：规则 / 透传 / 白名单 / 审计
npm run dev:billing            # http://localhost:8787  打开官网与沙盒
```

billing 本地开发时可通过 `ALLOW_DEMO_CHECKOUT=true` 演示购买。生产环境设置 `NODE_ENV=production`。Supabase 缺少 key 时用内存，Resend 缺少 key 时仅在网页显示授权码。

## 1. 环境变量

复制 `.env.example` → `.env`，按下面顺序填：

| 变量 | 在哪拿 | 没有会怎样 |
|---|---|---|
| `STRIPE_SECRET_KEY` | Stripe Dashboard → Developers → API keys | 没有 Stripe 时生产结账会关闭；本地可显式开启 demo |
| `ALLOW_DEMO_CHECKOUT` | 仅本地开发使用 | 生产环境不启用 demo 结账 |
| `STRIPE_WEBHOOK_SECRET` | Stripe → Webhooks → 你的 endpoint | Stripe 结账关闭，webhook 拒绝接收事件 |
| `FRONTEND_URL` | GitHub Pages 官网地址 | Stripe 返回地址默认指向 billing 服务 |
| `TRUSTED_COUNTRY_HEADER` | 可信 CDN/边缘代理提供的国家码头 | 后端通过公网 IP 查询国家，未知时使用默认国家 |
| `TRUSTED_CLIENT_IP_HEADER` | 可信反向代理覆盖写入的客户端 IP 头 | 使用直连来源 IP 查询国家 |
| `DEFAULT_BILLING_COUNTRY` | 两位国家码，例如 `US` | `US` |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project settings → API | license 存内存，重启丢失 |
| `RESEND_API_KEY` | resend.com → API Keys | 仅在网页显示授权码 |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | @BotFather 建 bot；chat id 用 getUpdates 拿 | 高危调用直接阻断，不询问 |
| `PUBLIC_BASE_URL` | 你的域名 | success_url 指向 localhost |

首次部署或升级地区定价前，在 Supabase SQL Editor 运行 `billing/supabase/schema.sql`。

地区定价只按服务端获取的国家码选币种：`CN` 为 CNY（¥15/月、¥69 终身），其他地区为 USD（$9/月、$39 终身）。网页端提交套餐代码，不提交国家或币种。设置 `TRUSTED_COUNTRY_HEADER` 或 `TRUSTED_CLIENT_IP_HEADER` 前，必须确保 billing 源站只能经由对应的 CDN/代理访问，并由代理覆盖这些头；否则客户端可能伪造地区头。没有可信国家头时，服务端把客户端公网 IP 发送给 `api.country.is` 查询国家，查询失败使用 `DEFAULT_BILLING_COUNTRY`。

## 2. 部署 billing（Render / Railway / Fly）

**Render**：
仓库的 `render.yaml` 可用于创建 Blueprint。也可以手动配置现有 Web Service：

1. New → Web Service → 连 GitHub 仓库
2. Build: `npm install`；Start: `node billing/billing_server.js`
3. 配置需要的环境变量；Health check path: `/api/health`
4. 设置 `FRONTEND_URL` 为 GitHub Pages 官网地址；并在 `web/index.html` 的 `aegis-api-base` meta 中写入 billing 服务 URL，例如 `https://你的服务.onrender.com`
5. 绑定域名后把 `PUBLIC_BASE_URL` 改成正式域名，重启

**Stripe webhook**：
- Endpoint: `https://你的域名/webhook/stripe`
- 事件：`checkout.session.completed`、`checkout.session.async_payment_succeeded`、`invoice.paid`、`customer.subscription.deleted`
- 把签名密钥填进 `STRIPE_WEBHOOK_SECRET`

**验证**：
```bash
curl https://你的域名/api/health
# {"ok":true,"integrations":{"stripe":true,"supabase":true,"resend":true,...}}
```

## 3. 官网（GitHub Pages）

发布官网时，将 `web/` 的内容提交到 `gh-pages` 分支根目录。仓库的 Settings → Pages 应设置为从 `gh-pages` 的 `/ (root)` 发布。

官网是静态页。网页默认不启用结账；在 `web/index.html` 的 `aegis-api-base` meta 中配置可访问的 billing URL 后，页面会请求 `/api/region` 并启用结账按钮。billing 服务按配置的 `FRONTEND_URL` 允许官网跨域访问。

- 也可以把 `web/` 一并交给 Render 托管（billing 已经带静态文件服务），这时保留空的 API base 即可。

### 人民币扫码与人工核验

准备可用于网站销售软件的商家收款渠道。为 ¥15 和 ¥69 两个套餐分别配置可访问的 HTTPS 二维码图，运行最新的 Supabase schema，再设置：

- `MANUAL_QR_ENABLED=true`
- `MANUAL_QR_MONTHLY_URL` 和 `MANUAL_QR_LIFETIME_URL`
- `MANUAL_QR_ADMIN_TOKEN`，使用至少 32 个随机字符，仅存于后端
- `SUPABASE_URL` 和 `SUPABASE_SERVICE_ROLE_KEY`

网页只向结算地区为 CN 的访问者展示扫码选项。买家提交后，在 billing 域名下的 `/admin/manual-qr` 输入管理员令牌，核对商家账单中的完整交易号和实收金额，再确认发码。月付扫码授权有效 30 天，需要再次下单续期。Stripe 订阅继续自动续费。Telegram 和 Resend 分别用于可选的新订单通知与授权邮件。

本地演示可设置 `MANUAL_QR_DEMO=true`、`DEFAULT_BILLING_COUNTRY=CN` 和演示管理员令牌。它使用内存，不显示可付款二维码。使用 `npm test` 可运行模拟扫码核验、Stripe 签名回归、HTTP 流式代理和文件回滚测试。

## 4. 发布 npm

```bash
# 第一次
npm login
npm publish --workspace cli --access public

# 之后用 token（auto_deploy.js 会自动用 NPM_TOKEN）
NPM_TOKEN=npm_xxx node auto_deploy.js
```

现有 GitHub 版本可直接使用本地源码。将示例路径换为自己机器上 `cli.js` 的绝对路径：

```json
{
  "mcpServers": {
    "aegis-fs": {
      "command": "node",
      "args": ["C:\\Aegis-MCP\\cli\\cli.js", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "C:\\work"],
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
