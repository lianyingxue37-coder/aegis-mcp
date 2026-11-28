'use strict';

const api = '/api/admin/manual-qr';
const message = document.getElementById('message');
const list = document.getElementById('orders');
const tokenInput = document.getElementById('token');
let token = '';
const conflicts = {
  amount_mismatch: '实收金额与订单不一致，订单保持待核验。',
  duplicate_payment: '这笔交易已用于另一笔订单。',
  payment_mismatch: '此订单已由另一笔交易确认。',
};

async function request(path, options = {}) {
  const response = await fetch(api + path, {
    ...options,
    headers: { authorization: 'Bearer ' + token, ...(options.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) token = '';
    throw new Error(conflicts[data.error] || (response.status === 401 ? '管理员令牌无效。' : '请求失败，请稍后重试。'));
  }
  return data;
}

function renderOrder(order) {
  const item = document.createElement('li');
  const title = document.createElement('p');
  title.textContent = order.id + ' · ' + (order.plan === 'PRO_LIFETIME' ? 'Pro 终身版' : 'Pro 30 天')
    + ' · 应收 ¥' + (order.amount / 100).toFixed(2) + ' · ' + order.email;
  const note = document.createElement('p');
  note.textContent = '买家付款备注：' + order.payerNote;
  const form = document.createElement('form');
  form.innerHTML = '<label>账单完整交易号 <input name="reference" required maxlength="100"></label> '
    + '<label>实际到账（元） <input name="amount" inputmode="decimal" required></label> '
    + '<button>确认到账并发码</button>';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    const yuan = String(fields.get('amount')).trim();
    if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(yuan)) {
      message.textContent = '请输入账单显示的人民币实收金额。';
      return;
    }
    const [units, cents = ''] = yuan.split('.');
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await request('/' + order.id + '/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          paymentReference: String(fields.get('reference')).trim(),
          currency: 'cny',
          amount: Number(units) * 100 + Number(cents.padEnd(2, '0')),
        }),
      });
      item.remove();
      message.textContent = '订单已确认，买家可在订单页面查看授权码。';
    } catch (error) {
      message.textContent = error.message;
      button.disabled = false;
    }
  });
  item.append(title, note, form);
  return item;
}

document.getElementById('auth').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (tokenInput.value) token = tokenInput.value;
  tokenInput.value = '';
  list.replaceChildren();
  message.textContent = '正在查询…';
  try {
    const data = await request('');
    list.replaceChildren(...data.orders.map(renderOrder));
    message.textContent = (data.demo ? '本地演示。请使用模拟账单。' : '') + '待核验订单：' + data.orders.length;
    tokenInput.required = false;
  } catch (error) {
    message.textContent = error.message;
    tokenInput.required = !token;
  }
});
