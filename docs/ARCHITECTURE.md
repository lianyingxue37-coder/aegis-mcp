# 架构说明

```
┌──────────────┐   JSON-RPC 2.0    ┌───────────────────┐    JSON-RPC 2.0   ┌────────────────┐
│ Agent        │ ────────────────► │  Aegis CLI        │ ────────────────► │ MCP Server     │
│ Claude/Cursor│ ◄──────────────── │  (stdio / HTTP)   │ ◄──────────────── │ fs / pg / sh   │
└──────────────┘                   └─────────┬─────────┘                   └────────────────┘
                                             │
                    ┌────────────────────────┼────────────────────────┐
                    │                        │                        │
              ┌─────▼─────┐          ┌───────▼───────┐        ┌───────▼───────┐
              │ RuleEngine│          │ Budget        │        │ Audit         │
              │ 12 rules  │          │ daily cap     │        │ JSONL + digest│
              └─────┬─────┘          └───────┬───────┘        └───────────────┘
                    │                        │
                    │ ask/block              │ exceeded
                    ▼                        ▼
              ┌───────────────┐        ┌───────────────┐
              │ Approver      │        │ circuit break │
              │ Telegram/飞书 │        │ close upstream│
              └───────────────┘        └───────────────┘
```

## 数据流（一次 tools/call）

1. Agent 写出 `{"method":"tools/call","params":{"name":…,"arguments":…}}`
2. CLI 解析 → `Guard.inspect()`
3. `Budget.check()`：当日调用数 / 成本超限 → 直接返回 `-32000`，不转发
4. `RuleEngine.evaluate()`：对 `JSON.stringify(arguments)` 跑 12 条正则
5. 命中 `ask` 且套餐含审批 → `Approver.ask()` 挂起，Telegram 内联键盘等待
6. 批准 → 转发；拒绝/超时 → 返回 `-32001`
7. `Audit.write()`：写 JSONL（参数只存 SHA-256 摘要，不落原始密钥）
8. 未命中规则 → 原样转发，零延迟损耗

## 关键设计取舍

| 决策 | 理由 |
|---|---|
| 参数只存摘要 | 审计不能变成第二个泄密点；需要复现时用 requestId 关联人工审批记录 |
| 规则用正则而非 LLM | 拦截必须在毫秒级、可离线、可预测，LLM 判定留作后续可选项 |
| 预算熔断在转发前 | 超限时连上游都不碰，避免"已经扣了 token 才拦" |
| 离线宽限 7 天 | 断网时 Pro 功能不会立刻失效，但超过 7 天 fail closed |
| 免费版直接阻断而非放行 | 安全产品的默认必须是失败关闭 |

## 计费面

```
Stripe Checkout ──► webhook ──► issue license ──► Supabase ──► Resend 发信
                                        │
                                        └──► CLI 每 24h 校验一次（缓存 + 7 天宽限）
```

`billing_server.js` 不依赖任何 npm 包：Stripe / Supabase / Resend 全部走 REST。
缺 key 时分别降级为 demo 结账、内存存储、控制台打印。

## 已知边界

- HTTP 模式目前只代理单条 JSON-RPC（不走 SSE 流式）；流式响应需要再做一层 SSE 透传
- 飞书只发卡片，回收审批需要公网回调；Telegram 是唯一可长轮询闭环的通道
- 规则是文本匹配，语义型攻击（把 `DROP` 拆成拼接）需要配合上游的最小权限
