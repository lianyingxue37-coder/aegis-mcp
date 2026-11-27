'use strict';

const https = require('https');
const http = require('http');

function requestJson(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: options.method || 'GET',
        headers: { 'content-type': 'application/json', ...(options.headers || {}) },
        timeout: options.timeout || 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null });
          } catch (error) {
            reject(new Error(`bad JSON from ${url}: ${error.message}`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Human-in-the-loop approval.
 * Telegram is the primary channel (inline keyboard + long-poll getUpdates).
 * Feishu cards can be sent, but approving requires a public callback URL, so the
 * CLI reports it as send-only and the caller blocks.
 */
class Approver {
  constructor(config = {}) {
    this.telegramToken = config.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
    this.telegramChat = config.telegramChat || process.env.TELEGRAM_CHAT_ID || '';
    this.feishuAppId = config.feishuAppId || process.env.FEISHU_APP_ID || '';
    this.feishuAppSecret = config.feishuAppSecret || process.env.FEISHU_APP_SECRET || '';
    this.feishuChat = config.feishuChat || process.env.FEISHU_CHAT_ID || '';
    this.timeoutMs = config.timeoutMs || Number(process.env.AEGIS_APPROVAL_TIMEOUT_MS || 120000);
    this.offset = 0;
  }

  get channel() {
    if (this.telegramToken && this.telegramChat) return 'telegram';
    if (this.feishuAppId && this.feishuAppSecret && this.feishuChat) return 'feishu';
    return 'none';
  }

  async ask({ id, tool, argsPreview, severity }) {
    if (this.channel === 'telegram') return this.askTelegram({ id, tool, argsPreview, severity });
    if (this.channel === 'feishu') {
      await this.sendFeishu({ id, tool, argsPreview, severity });
      return { status: 'unavailable', detail: 'feishu card sent; approval requires a public callback, call blocked' };
    }
    return { status: 'unavailable', detail: 'no approval channel configured' };
  }

  async askTelegram({ id, tool, argsPreview, severity }) {
    const text =
      `🛡️ *Aegis 拦截到一个高危调用*\n\n` +
      `规则级别：*${severity}*\n` +
      `工具：\`${tool}\`\n` +
      `参数预览：\n\`\`\`\n${String(argsPreview).slice(0, 600)}\n\`\`\`\n\n` +
      `批准后立即放行，拒绝则返回错误给 Agent。`;

    const send = await requestJson(`https://api.telegram.org/bot${this.telegramToken}/sendMessage`, { method: 'POST' }, {
      chat_id: this.telegramChat,
      text,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ 批准', callback_data: `aegis:${id}:approve` },
          { text: '⛔ 拒绝', callback_data: `aegis:${id}:deny` },
        ]],
      },
    }).catch((error) => ({ status: 0, json: { description: error.message } }));

    if (send.status !== 200) {
      return { status: 'unavailable', detail: `telegram send failed: ${send.json?.description || send.status}` };
    }

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1500);
      const updates = await requestJson(
        `https://api.telegram.org/bot${this.telegramToken}/getUpdates?timeout=0&offset=${this.offset}`,
      ).catch(() => null);
      if (!updates || !Array.isArray(updates.json?.result)) continue;
      for (const update of updates.json.result) {
        this.offset = Math.max(this.offset, update.update_id + 1);
        const data = update.callback_query?.data;
        if (!data || !data.startsWith('aegis:')) continue;
        const [, requestId, verdict] = data.split(':');
        if (requestId !== id) continue;
        return { status: verdict === 'approve' ? 'approved' : 'denied', detail: `telegram:${verdict}` };
      }
    }
    return { status: 'timeout', detail: `no human response in ${Math.round(this.timeoutMs / 1000)}s` };
  }

  async sendFeishu({ tool, argsPreview, severity }) {
    try {
      const tokenRes = await requestJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', { method: 'POST' }, {
        app_id: this.feishuAppId,
        app_secret: this.feishuAppSecret,
      });
      const token = tokenRes.json?.tenant_access_token;
      if (!token) return;
      await requestJson('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }, {
        receive_id: this.feishuChat,
        msg_type: 'text',
        content: JSON.stringify({ text: `[Aegis ${severity}] ${tool}\n${String(argsPreview).slice(0, 600)}` }),
      });
    } catch {
      /* best effort */
    }
  }
}

module.exports = { Approver };
