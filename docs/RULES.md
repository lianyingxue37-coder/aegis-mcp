# 规则引擎

规则文件：`cli/rules.json`，格式：

```json
{
  "id": "sql.drop",
  "name": "DROP / TRUNCATE 结构破坏",
  "severity": "critical",
  "action": "block",
  "argRegex": "(?i)\\b(DROP\\s+(TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\\s+TABLE)\\b"
}
```

- `action`: `block` 直接拦截 · `ask` 走人工审批（无审批通道时降级为 block）
- 匹配目标是 `JSON.stringify(params.arguments)`，即工具调用的全部参数
- 同级命中取最严：`block` > `ask` > `allow`

> 注意：JSON 里可以写 `(?i)` 前缀（Python 习惯），加载时会剥离，实际用 JS 的 `i` 标志。

## 12 条内置规则

| id | 级别 | 动作 | 拦什么 |
|---|---|---|---|
| sql.drop | critical | block | DROP TABLE/DATABASE/SCHEMA、TRUNCATE |
| sql.mass_delete | high | ask | 无 WHERE 的 DELETE |
| sql.update_all | high | ask | 无 WHERE 的 UPDATE |
| shell.rm_rf | critical | block | `rm -rf /`、`~`、`C:\`、`Remove-Item -Recurse` |
| shell.disk | critical | block | mkfs、dd 写 /dev、format c: |
| shell.fork_bomb | critical | block | `:(){ :|:& };:` |
| shell.pipe_exec | high | ask | `curl ... \| sh`、`iwr \| iex` |
| secret.env | high | ask | `.env`、credentials、.npmrc、.kube/config |
| secret.ssh | critical | block | id_rsa/ed25519、`.ssh/`、/etc/shadow |
| secret.cloud | critical | block | AKIA、ghp_、sk-、xox |
| priv.escalate | high | ask | sudo、runas、关防火墙、chmod 777 / |
| exfil.net | high | ask | base64 -d 管道、nc -e、/dev/tcp |

## 自定义

```bash
# 自定义规则文件
aegis --rules ./my-rules.json -- npx -y @modelcontextprotocol/server-postgres $PG_URL

# 单条禁用
aegis --disable-rule secret.env -- <server>

# 工具级白名单（完全跳过规则）
aegis --allow-tool read_file -- <server>

# 工具级黑名单
aegis --deny-tool run_shell -- <server>
```

## 调优建议

1. **先跑观察模式**：先只加 `--daily-calls 100000` 观察审计日志，统计误报
2. **白名单优先于改规则**：`--allow-tool` 比放宽正则更安全
3. **一次只改一条**：规则之间会叠加，批量修改后误报很难定位
4. **critical 别改成 ask**：`secret.ssh`、`shell.disk` 这类动作没有"合理的业务理由"
