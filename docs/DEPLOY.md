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
| `TRUSTED_CLIENT_IP_HEADER` | 可信反向代理覆盖写入的客户端 IP 头；**Render 上填 `cf-connecting-ip`** | 使用直连来源 IP 查询国家（在 Render 上是内网代理 IP，所有访客都会落到默认国家） |
| `DEFAULT_BILLING_COUNTRY` | 两位国家码，例如 `US` | `US` |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project settings → API | license 存内存，重启丢失 |
| `RESEND_API_KEY` | resend.com → API Keys | 仅在网页显示授权码 |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | @BotFather 建 bot；chat id 用 getUpdates 拿 | 高危调用直接阻断，不询问 |
| `PUBLIC_BASE_URL` | 你的域名 | success_url 指向 localhost |

首次部署或升级地区定价前，在 Supabase SQL Editor 运行 `billing/supabase/schema.sql`（可重复执行），再运行 `billing/supabase/verify.sql`，所有行的 `ok` 都应为 `true`。生产库包含两张表：`aegis_licenses`（授权码）和 `aegis_manual_orders`（扫码订单），以及原子核销函数 `aegis_confirm_manual_order`。

地区定价只按服务端获取的国家码选币种：`CN` 为 CNY（¥15/月、¥69 终身），其他地区为 USD（$9/月、$39 终身）。网页端提交套餐代码，不提交国家或币种。设置 `TRUSTED_COUNTRY_HEADER` 或 `TRUSTED_CLIENT_IP_HEADER` 前，必须确保 billing 源站只能经由对应的 CDN/代理访问，并由代理覆盖这些头；否则客户端可能伪造地区头。没有可信国家头时，服务端把客户端公网 IP 发送给 `api.country.is` 查询国家，查询失败使用 `DEFAULT_BILLING_COUNTRY`。

## 2. 部署 billing（Render / Railway / Fly）

**Render**：
仓库的 `render.yaml` 可用于创建 Blueprint。现有服务 `aegis-mcp-u7o1.onrender.com` 是手动创建的，Render 不会自动同步 `render.yaml`，要把其中的变量手动填进 Dashboard → Environment。手动配置步骤：

1. New → Web Service → 连 GitHub 仓库
2. Build: `npm install`；Start: `node billing/billing_server.js`
3. 配置需要的环境变量；Health check path: `/api/health`
4. 设置 `FRONTEND_URL` 为 GitHub Pages 官网地址；并在 `web/index.html` 的 `aegis-api-base` meta 中写入 billing 服务 URL，例如 `https://你的服务.onrender.com`
5. 设置 `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`。Render 前面是 Cloudflare，客户端自带的 `CF-Connecting-IP` 会被 Cloudflare 以 403 拒绝，所以这个头不能伪造；`True-Client-IP`、`CF-IPCountry`、`X-Forwarded-For` 都会透传客户端的值，不要信任它们。设置后 `/api/health` 的 `clientIpDetected` 应为 `true`
6. 绑定域名后把 `PUBLIC_BASE_URL` 改成正式域名，重启；同时更新 `cli/lib/license.js` 的 `DEFAULT_API_BASE` 并发新版 CLI

**保活与监控**：
- Render 免费实例空闲 15 分钟后休眠，冷启动约 1 分钟，可能让 Stripe webhook 和官网价格请求超时。Supabase 免费项目 7 天没有 API 请求会暂停。
- `.github/workflows/keepalive.yml` 每 10 分钟请求一次 `/api/health?deep=1`。这个深度检查会实际查询两张表，因此同时让 Supabase 保持活跃。数据库不通或生产环境未配置 Supabase 时返回 503，工作流失败后 GitHub 会发邮件提醒。
- GitHub 定时任务可能延迟；仓库 60 天无提交时会被自动停用。一个免费实例全月不休眠约 744 小时，免费额度为每个工作区 750 小时/月，同一工作区不要再放第二个常驻免费服务。正式收款后建议升级 Render 付费实例，免去休眠。
- 换成自定义域名后，在仓库 Settings → Secrets and variables → Actions → Variables 新建 `BILLING_HEALTH_URL`。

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
# 第一次（npm 要求账号开启 2FA，发布时会要求输入一次性验证码）
cd cli
npm pack --dry-run             # 确认只打包 cli.js、lib/、rules.json、README.md
npm login
npm publish --access public

# 之后：改 cli/package.json 的 version，打同名 tag 由 release.yml 发布
git tag v0.1.1 && git push origin v0.1.1
```

CI 发布需要仓库 Secret `NPM_TOKEN`（npm 的 granular access token，有效期有限，过期要更新）。也可以在 npm 包设置里把本仓库的 `release.yml` 配置为 Trusted Publisher，之后不再需要长期 token。`release.yml` 带 `--provenance`，npm 页面会显示该版本来自哪个提交。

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
- [ ] Supabase 运行 `verify.sql` 全部 `ok = true`
- [ ] `/api/health?deep=1` 返回 200、`database: "ok"`、`clientIpDetected: true`
- [ ] 中国大陆网络打开官网显示 ¥15 / ¥69，海外网络显示 $9 / $39
- [ ] GitHub Actions 的 keepalive 工作流已运行且为绿色
- [ ] `/api/health` 四项集成都为 true
- [ ] Stripe 测试卡走通一单，收到 license 邮件
- [ ] `AEGIS_KEY` 校验：`curl /api/license/verify?key=...` 返回 `valid:true`
- [ ] Telegram bot 能收到审批卡片，点批准后 CLI 放行
- [ ] 审计文件 `~/.aegis/audit.jsonl` 有记录且不含明文密钥
- [ ] 备份 Supabase 的 `aegis_licenses` 表
