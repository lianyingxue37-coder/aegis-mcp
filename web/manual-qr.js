'use strict';

function createManualQrWidget(api, applyKey) {
  const dialog = document.getElementById('manual-qr-dialog');
  const form = document.getElementById('manual-form');
  const image = document.getElementById('manual-image');
  const amount = document.getElementById('manual-amount');
  const instructions = document.getElementById('manual-instructions');
  const message = document.getElementById('manual-status');
  const license = document.getElementById('manual-license');
  const resume = document.getElementById('resume-manual-order');
  const newOrder = document.getElementById('manual-new-order');
  const submit = form.querySelector('button');
  const buttons = document.querySelectorAll('[data-qr-plan]');
  const orderPath = '/api/orders/manual-qr';
  const storageKey = 'aegis-manual-order';
  let offer;
  let prices;
  let plan;
  let current;
  let timer;
  let generation = 0;

  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(saved?.id) && /^[a-zA-Z0-9_-]{43}$/.test(saved?.accessToken)
      && Number.isSafeInteger(saved.amount)) current = saved;
  } catch { /* Session storage is optional. */ }

  function showAmount(fen, id = '') {
    amount.textContent = '¥' + (fen / 100).toFixed(2) + (id ? ' · ' + id : '');
  }

  function store(order) {
    current = order;
    try {
      if (order) sessionStorage.setItem(storageKey, JSON.stringify(order));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The order can still be checked while the page remains open. */ }
    resume.hidden = !order;
  }

  async function poll(version) {
    const order = current;
    if (!dialog.open || !order || version !== generation) return;
    try {
      const response = await fetch(api(orderPath + '/' + order.id), {
        headers: { authorization: 'Bearer ' + order.accessToken },
        signal: AbortSignal.timeout(7000),
      });
      if (version !== generation) return;
      if (response.status === 404) {
        message.textContent = '订单已无法查询。请保存订单编号并联系商家。';
        newOrder.hidden = false;
        return;
      }
      if (!response.ok) throw new Error('order lookup failed');
      const result = await response.json();
      if (version !== generation) return;
      if (result.status === 'paid' && result.key) {
        message.textContent = '已确认到账。授权码已填入接入配置。';
        license.textContent = result.key;
        license.hidden = false;
        newOrder.hidden = false;
        applyKey(result.key);
        return;
      }
      message.textContent = '等待商家核验到账。请保留此页面，可关闭弹窗稍后查看。';
    } catch {
      if (version === generation) message.textContent = '暂时无法查询订单，正在重试。';
    }
    if (dialog.open && version === generation) timer = setTimeout(() => poll(version), 2500);
  }

  function showOrder() {
    if (!current) return;
    if (!dialog.open) dialog.showModal();
    showAmount(current.amount, current.id);
    form.hidden = image.hidden = instructions.hidden = true;
    newOrder.hidden = license.hidden = true;
    license.textContent = '';
    message.textContent = '等待商家核验到账。请保留此页面，可关闭弹窗稍后查看。';
    clearTimeout(timer);
    poll(++generation);
  }

  function showOffer(nextPlan) {
    if (!offer || !Number.isSafeInteger(prices?.[nextPlan])) return;
    if (current) return showOrder();
    plan = nextPlan;
    showAmount(prices[plan]);
    message.textContent = '';
    form.reset();
    form.hidden = instructions.hidden = false;
    newOrder.hidden = license.hidden = true;
    image.hidden = true;
    image.removeAttribute('src');
    instructions.textContent = offer.demo
      ? '本地演示，请输入模拟付款信息。无需转账。'
      : '请扫码付款，然后提交核验。月付授权有效 30 天，到期后需重新下单。';
    if (!offer.demo && offer.images?.[plan]) {
      const url = new URL(offer.images[plan]);
      if (url.protocol === 'https:') {
        image.src = url.href;
        image.hidden = false;
      }
    }
    if (!dialog.open) dialog.showModal();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (current || submit.disabled) return;
    submit.disabled = true;
    const data = new FormData(form);
    try {
      const response = await fetch(api(orderPath), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan, email: data.get('email'), payerNote: data.get('payerNote') }),
        signal: AbortSignal.timeout(15000),
      });
      const order = await response.json();
      if (!response.ok || !order.id || !order.accessToken) throw new Error('order creation failed');
      store({ id: order.id, accessToken: order.accessToken, amount: order.amount });
      if (dialog.open) showOrder();
    } catch {
      message.textContent = '提交失败，请检查填写内容并重试。';
    } finally {
      submit.disabled = false;
    }
  });
  buttons.forEach((button) => button.addEventListener('click', () => showOffer(button.dataset.qrPlan)));
  resume.addEventListener('click', showOrder);
  newOrder.addEventListener('click', () => { store(null); dialog.close(); });
  document.getElementById('manual-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { ++generation; clearTimeout(timer); });
  store(current);

  return {
    configure(value, catalog) {
      offer = value;
      prices = catalog;
      buttons.forEach((button) => { button.hidden = !offer; });
    },
  };
}
