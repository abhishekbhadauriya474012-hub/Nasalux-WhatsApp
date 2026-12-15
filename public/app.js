import { shopifyPanel } from './shopify.js';
const state = {
  queue: 'all',
  query: '',
  selectedOrderId: null,
  orders: [],
  counts: {
    awaiting: 0,
    needs_action: 0,
    confirmed: 0,
    on_hold: 0,
    customer_support: 0,
    all: 0,
  },
  detail: null,
  clock: null,
  alerts: [],
  openAlertsCount: 0,
  emails: [],
  mailboxMeta: { mode: 'local', mailboxDir: '' },
  activeModalTab: 'alerts',
  hermes: {
    enabled: true,
    mode: 'auto',
    modelConfigured: false,
    providerLabel: 'Rule Fallback',
  },
  auth: {
    authRequired: false,
    authenticated: true,
    mode: 'demo',
  },
  realtime: {
    status: 'connecting',
    lastEventId: 0,
    errorCount: 0,
    source: null,
    fallbackTimer: null,
    resyncTimer: null,
  },
  diagnostics: null,
  amountManuallyEdited: false,
};

const QUEUE_LABELS = {
  needs_action: 'Needs Action',
  awaiting: 'Awaiting Confirmation',
  confirmed: 'Confirmed',
  on_hold: 'On Hold',
  customer_support: 'Customer Support',
  all: 'All Orders',
};

const el = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(val)) {
        node.dataset[dk] = dv;
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (val === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(
      child instanceof Node ? child : document.createTextNode(String(child))
    );
  }
  return node;
}

function formatInr(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return '₹0';
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(num);
}

function formatIst(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  return (
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date) + ' IST'
  );
}

function updateIstClock() {
  const now = new Date();
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);
  el('istClock').textContent = formatted;
}

function showToast(message, variant = 'ok') {
  const container = el('toastContainer');
  (el('detailPane').open ? el('detailPane') : document.body).append(container);
  const toast = h('div', { className: `toast ${variant}` }, message);
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4200);
}

function setFeedback(elementId, message, variant = 'ok') {
  const box = el(elementId);
  if (!box) return;
  if (!message) {
    box.className = 'action-feedback hidden';
    box.textContent = '';
    return;
  }
  box.className = `action-feedback ${variant}`;
  box.textContent = message;
}

function getConfirmationBadgeInfo(order) {
  const label =
    order.confirmationBadge ||
    (order.confirmationSource === 'WHATSAPP'
      ? 'WhatsApp Confirmed'
      : order.confirmationSource === 'PHONE_MANUAL'
        ? 'Phone Confirmed (Manual)'
        : null);
  if (!label) return null;
  const cls =
    order.confirmationSource === 'PHONE_MANUAL'
      ? 'badge-src-phone'
      : 'badge-src-whatsapp';
  return { label, cls };
}

async function apiFetch(path, options = {}) {
  const config = {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  };
  const res = await fetch(path, config);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      state.auth.authenticated = false;
      disconnectRealtime();
      renderAuthUi();
    }
    const errMsg = (data && data.error) || `Request failed (${res.status})`;
    const err = new Error(errMsg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function renderAuthUi() {
  const { authRequired, authenticated, mode } = state.auth;
  const overlay = el('loginOverlay');
  const logoutBtn = el('logoutBtn');
  const modeBadge = el('loginModeBadge');

  if (modeBadge) {
    const m = String(mode || 'demo').toUpperCase();
    modeBadge.textContent = m;
    modeBadge.classList.toggle('live', m === 'LIVE');
  }

  const showLogin = Boolean(authRequired && !authenticated);
  overlay.classList.toggle('hidden', !showLogin);
  logoutBtn.classList.toggle('hidden', !(authRequired && authenticated));

  if (showLogin) {
    shopifyPanel.stop();
    disconnectRealtime();
    inboxRequest++;
    inboxSnapshot = '';
    el('inboxItems').replaceChildren();
    el('inboxCount').textContent = '...';
    el('detailPane').close();
    el('createOrderSection').close();
    const pwdInput = el('loginPasswordInput');
    if (pwdInput) setTimeout(() => pwdInput.focus(), 50);
  }
}

async function checkAuthSession() {
  try {
    const session = await apiFetch('/api/auth/session');
    state.auth = {
      authRequired: Boolean(session.authRequired),
      authenticated: Boolean(session.authenticated),
      mode: session.mode || 'demo',
    };
  } catch {
    state.auth = { authRequired: false, authenticated: true, mode: 'demo' };
  }
  renderAuthUi();
  return state.auth;
}

async function handleLoginSubmit(ev) {
  ev.preventDefault();
  const errBox = el('loginError');
  errBox.classList.add('hidden');
  errBox.textContent = '';

  const pwdInput = el('loginPasswordInput');
  const password = pwdInput.value;
  const btn = el('loginSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Signing in…';

  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    state.auth = {
      authRequired: Boolean(res.authRequired),
      authenticated: Boolean(res.authenticated),
      mode: res.mode || state.auth.mode,
    };
    pwdInput.value = '';
    renderAuthUi();
    showToast('Signed in to Nasalux Owner Dashboard.', 'ok');
    await loadDashboardData();
  } catch (err) {
    errBox.textContent = err.message || 'Invalid password';
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
}

async function handleLogout() {
  const btn = el('logoutBtn');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    state.auth = {
      authRequired: Boolean(res.authRequired),
      authenticated: false,
      mode: res.mode || state.auth.mode,
    };
    state.orders = [];
    state.detail = null;
    state.selectedOrderId = null;
    disconnectRealtime();
    el('detailContent').classList.add('hidden');
    el('detailEmpty').classList.remove('hidden');
    el('detailPane').close();
    renderOrderList();
    renderAuthUi();
    showToast('Logged out.', 'warn');
  } catch (err) {
    showToast(`Logout failed: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function handleBackupDb() {
  const btn = el('backupDbBtn');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Backing up…';
  try {
    const res = await apiFetch('/api/admin/backup', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const label = res.filename || res.backupPath || 'snapshot';
    showToast(`SQLite backup saved: ${label} (${res.sizeBytes ?? 0} bytes)`, 'ok');
  } catch (err) {
    showToast(`Backup failed: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function loadHealth() {
  try {
    const data = await apiFetch('/api/health');
    const mode = String(data.mode || 'demo').toUpperCase();
    const badge = el('modeBadge');
    document.body.classList.toggle('staging', Boolean(data.staging));
    el('stagingLink').classList.toggle('hidden', !data.staging);
    badge.textContent = data.automation ? (data.automation.enabled ? 'COD ON' : 'COD OFF') : data.staging ? 'STAGING' : mode;
    badge.classList.toggle('live', mode === 'LIVE');

    el('healthDot').className = 'status-dot ok';
    el('healthText').textContent = data.dbWalMode ? 'SQLite WAL Ready' : 'API Online';
  } catch {
    el('healthDot').className = 'status-dot err';
    el('healthText').textContent = 'API Offline';
  }
}

async function loadIntegrationsStatus() {
  try {
    const data = await apiFetch('/api/integrations/status');
    if (data.shopifyReadOnly && state.auth.authenticated) shopifyPanel.start(apiFetch);
    else shopifyPanel.stop();
    const summary = data.statusSummary || (data.whatsappConfigured ? 'WhatsApp: Meta Cloud API' : 'WhatsApp: Simulated');
    el('integrationStatusText').textContent = summary;
    el('integrationStatusPill').title = [
      data.shopifyReadOnly ? 'Shopify: Read-only sync active' :
        `Shopify: ${data.shopifyConfigured ? `Configured (${data.shopifyShopDomain || 'domain set'})` : 'Simulated/Unconfigured'}`,
      `WhatsApp: ${data.whatsappProvider || (data.whatsappConfigured ? 'Meta Cloud' : 'Simulated')}`,
      `Mailbox: ${data.mailboxMode || 'local'}`,
    ].join(' | ');
  } catch {
    el('integrationStatusText').textContent = 'WhatsApp: Status unavailable';
  }
}

function renderHermesToggle() {
  const btn = el('hermesToggleBtn');
  if (!btn) return;
  const { enabled, modelConfigured, providerLabel } = state.hermes;
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  btn.classList.toggle('on', Boolean(enabled));
  btn.classList.toggle('off', !enabled);
  if (!enabled) {
    btn.textContent = 'Hermes AI: OFF';
  } else {
    const modeLabel = modelConfigured ? 'Model-Backed' : 'Rule Fallback';
    btn.textContent = `Hermes AI: ON · ${modeLabel}`;
  }
  btn.title = providerLabel
    ? `Hermes Assistant (${providerLabel}) — click to toggle ON/OFF`
    : 'Toggle optional Hermes Customer-Support Assistant ON/OFF';
}

async function loadHermesSetting() {
  try {
    const data = await apiFetch('/api/settings/hermes');
    state.hermes = {
      enabled: Boolean(data.enabled),
      mode: data.mode || 'auto',
      modelConfigured: Boolean(data.modelConfigured),
      providerLabel: data.providerLabel || '',
    };
    renderHermesToggle();
  } catch {
    const btn = el('hermesToggleBtn');
    if (btn) btn.textContent = 'Hermes AI: N/A';
  }
}

async function toggleHermes() {
  const btn = el('hermesToggleBtn');
  btn.disabled = true;
  try {
    const nextEnabled = !state.hermes.enabled;
    const data = await apiFetch('/api/settings/hermes', {
      method: 'POST',
      body: JSON.stringify({ enabled: nextEnabled }),
    });
    state.hermes = {
      enabled: Boolean(data.enabled),
      mode: data.mode || 'auto',
      modelConfigured: Boolean(data.modelConfigured),
      providerLabel: data.providerLabel || '',
    };
    renderHermesToggle();
    if (state.detail) {
      renderHermesAssistant(state.detail.order, state.detail.messages || []);
    }
    showToast(
      state.hermes.enabled
        ? `Hermes AI turned ON (${state.hermes.modelConfigured ? 'Model-Backed' : 'Rule Fallback'}).`
        : 'Hermes AI turned OFF — core order workflow runs without AI.',
      state.hermes.enabled ? 'ok' : 'warn'
    );
  } catch (err) {
    showToast(`Failed to toggle Hermes AI: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function renderDemoClock(clock) {
  if (!clock) return;
  state.clock = clock;
  const badge = el('demoClockModeBadge');
  const isVirtual = clock.mode === 'virtual';
  badge.textContent = String(clock.mode || 'real').toUpperCase();
  badge.classList.toggle('virtual', isVirtual);
  el('demoClockIst').textContent = clock.nowIst || formatIst(clock.nowUtc);
}

async function loadDemoClock() {
  try {
    const clock = await apiFetch('/api/demo/clock');
    renderDemoClock(clock);
  } catch {
    // Non-fatal
  }
}

async function advanceDemoClock(hours) {
  try {
    const res = await apiFetch('/api/demo/clock/advance', {
      method: 'POST',
      body: JSON.stringify({ hours, runScheduler: true }),
    });
    renderDemoClock(res.clock);
    const t = res.tickResult || {};
    const summary = `+${hours}h • Reminders sent: ${t.remindersSent ?? 0}`;
    el('demoTickSummary').textContent = summary;
    showToast(summary, 'ok');
    await refreshWorkspace();
  } catch (err) {
    showToast(`Clock advance failed: ${err.message}`, 'err');
  }
}

async function resetDemoClock() {
  try {
    const res = await apiFetch('/api/demo/clock/reset', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    renderDemoClock(res.clock);
    el('demoTickSummary').textContent = 'Clock reset to real time';
    showToast('Demo clock reset to real time.', 'ok');
    await refreshWorkspace();
  } catch (err) {
    showToast(`Clock reset failed: ${err.message}`, 'err');
  }
}

async function runSchedulerTick() {
  try {
    const res = await apiFetch('/api/demo/scheduler/tick', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    renderDemoClock(res.clock);
    const summary = `Tick ran • Reminders sent: ${res.remindersSent ?? 0}`;
    el('demoTickSummary').textContent = summary;
    showToast(summary, 'ok');
    await refreshWorkspace();
  } catch (err) {
    showToast(`Scheduler tick failed: ${err.message}`, 'err');
  }
}

function renderCounts() {
  const keys = ['needs_action', 'awaiting', 'confirmed', 'on_hold', 'customer_support', 'all'];
  for (const key of keys) {
    const node = el(`count-${key}`);
    if (node) {
      const count = Number(state.counts[key] ?? 0);
      node.textContent = String(count);
      const button = node.closest('.queue-tab');
      button.classList.toggle('empty', count === 0);
      button.classList.toggle('attention', key === 'needs_action' && count > 0);
    }
  }
}

function renderQueueTabs() {
  const tabs = document.querySelectorAll('.queue-bar .queue-tab');
  for (const tab of tabs) {
    const isActive = tab.dataset.queue === state.queue;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  }
  el('listHeading').textContent = QUEUE_LABELS[state.queue] || 'Orders';
}

const promptLabels = new Map([
  ['order_confirmation_v1', 'Initial confirmation'],
  ['order_confirmation_reminder_1', 'First reminder'],
  ['order_confirmation_final_v1', 'Final reminder'],
]);

function nextStep(order) {
  if (!order.nextActionAt) return order.nextActionLabel;
  return [...promptLabels.values()][order.attemptsCount] || order.nextActionLabel;
}

function whatsappEvents(messages) {
  const events = [];
  const add = (at, title, text = '', kind = '') => events.push({ at, title, text, kind });
  for (const msg of messages) {
    if (msg.direction === 'INBOUND') {
      add(msg.createdAt, 'Customer reply', msg.body, 'reply');
      continue;
    }
    const label = msg.templateName === 'owner_manual_reply' ? 'Your reply' : promptLabels.get(msg.templateName) || 'WhatsApp message';
    const read = msg.readAt || msg.deliveryStatus === 'READ';
    const delivered = msg.deliveredAt || msg.deliveryStatus === 'DELIVERED';
    const unknown = read || delivered ? '' : 'Read status unknown';
    if (msg.sentAt || msg.deliveryStatus === 'SENT') {
      add(msg.sentAt || msg.createdAt, label + ' sent', unknown);
    }
    if (msg.deliveryStatus === 'QUEUED') add(msg.createdAt, label + ' queued', unknown);
    if (delivered) add(msg.deliveredAt, label + ' delivered', read ? '' : 'Read status unknown');
    if (read) add(msg.readAt, label + ' read');
    if (msg.failedAt || msg.deliveryStatus === 'FAILED') {
      add(msg.failedAt || msg.createdAt, label + ' failed', msg.failureReason, 'failed');
    }
  }
  return events.sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
}

function renderInlineOrder({ order, messages = [] }) {
  const events = whatsappEvents(messages);
  if (order.nextActionAt && !order.remindersStopped) {
    events.push({ at: order.nextActionAt, title: nextStep(order),
      text: order.isOverdue ? 'Overdue' : 'Scheduled', kind: 'scheduled' });
  }
  const confirmed = order.confirmationStatus === 'CUSTOMER_CONFIRMED';
  const stopped = order.remindersStopped && (order.attemptsCount >= 3 || order.confirmationStatus !== 'AWAITING_CONFIRMATION');
  const reminder = stopped ? 'Reminders stopped' : order.remindersStopped ? 'Reminders paused' : '';
  const summary = [confirmed ? 'Customer confirmed' : '', reminder].filter(Boolean).join(' · ');
  const history = h('div', { className: 'history' },
    h('h3', {}, 'WhatsApp timeline'),
    events.length ? h('ol', {}, events.map(event =>
      h('li', { className: event.kind },
        h('div', {}, h('strong', {}, event.title), event.text && h('span', {}, event.text)),
        event.at && h('time', { datetime: event.at }, formatIst(event.at)))
    )) : h('p', {}, 'No WhatsApp messages recorded.')
  );
  const info = h('div', { className: 'order-info' },
    h('div', { className: 'mobile-summary' }, h('strong', {}, order.customerName),
      h('span', {}, [order.phone, formatIst(order.createdAt), order.paymentMethod].filter(Boolean).join(' · '))),
    summary && h('strong', { className: confirmed ? 'confirmed' : '' }, summary),
    order.actionReason && order.needsAction ? h('span', {}, order.actionReason) : null,
    h('span', {}, 'Next action · ' + nextStep(order)),
    h('button', { className: 'btn btn-primary full-details', 'aria-haspopup': 'dialog',
      onClick: () => selectOrder(order.id) }, 'Open full details', h('span', { 'aria-hidden': 'true' }, '→'))
  );
  return h('div', { className: 'inline-order' }, history, info);
}

let expandedCard = null;
let inlineRequest = 0;

function collapseOrder() {
  inlineRequest++;
  if (!expandedCard) return;
  expandedCard.setAttribute('aria-expanded', 'false');
  expandedCard.nextElementSibling.inert = true;
  expandedCard = null;
}

async function toggleOrder(card, order) {
  const closing = expandedCard === card;
  collapseOrder();
  if (closing) return;
  const request = inlineRequest;
  const panel = card.nextElementSibling;
  const content = panel.firstElementChild;
  expandedCard = card;
  panel.inert = false;
  content.replaceChildren(h('div', { className: 'inline-loading' }, 'Loading WhatsApp timeline…'));
  card.setAttribute('aria-expanded', 'true');
  try {
    const data = await apiFetch('/api/orders/' + encodeURIComponent(order.id));
    if (request !== inlineRequest) return;
    if (data.order.id !== order.id) throw new Error('Order mismatch');
    content.replaceChildren(renderInlineOrder(data));
  } catch (error) {
    if (request !== inlineRequest) return;
    content.replaceChildren(h('div', { className: 'inline-loading' }, error.message,
      h('button', { className: 'btn btn-ghost', onClick: () => selectOrder(order.id) }, 'Open full details')));
  }
}

function buildOrderCardNodes(order) {
  const initials = (order.customerName || 'Customer').trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase() || 'C';
  const cell = (cls, value, sub) => h('span', { className: cls }, value, sub && h('small', {}, sub));
  const visClass = order.visibilityState || order.confirmationStatus;
  const visLabel = order.statusLabel || order.confirmationStatus
    .replace('CUSTOMER_CONFIRMED', 'Confirmed').replace('AWAITING_CONFIRMATION', 'Awaiting Confirmation')
    .replaceAll('_', ' ');
  const status = () => h('span', { className: 'pill ' + visClass }, visLabel);
  const subStatus = order.skipReason || order.actionReason || getConfirmationBadgeInfo(order)?.label ||
    `${order.attemptsCount ?? 0}/3 attempts · ${order.lastDeliveryStatus || 'NONE'}`;
  const card = h('button', {
    className: 'columns order-card',
    dataset: { id: order.id },
    'aria-haspopup': 'dialog',
    onClick: () => {
      const currentOrder = state.orders.find(o => String(o.id) === String(card.dataset.id)) || order;
      selectOrder(currentOrder.id);
    },
  },
    cell('number', order.orderNumber, formatIst(order.createdAt).split(',')[0]),
    h('span', { className: 'customer' },
      h('i', { 'aria-hidden': 'true' }, initials),
      cell('', order.customerName, order.phone || 'Missing phone')),
    cell('amount', formatInr(order.amountInr), order.paymentMethod),
    cell('confirmation', status(), subStatus),
    cell('next', nextStep(order), order.isOverdue ? 'Overdue' : (order.nextActionTimeIst || (order.lastReadStatusText && order.lastReadStatusText !== 'N/A' ? order.lastReadStatusText : ''))),
    h('span', { className: 'chevron', 'aria-hidden': 'true' })
  );
  const panel = h('div', { id: 'history-' + order.id, className: 'row-detail', inert: true,
    role: 'region', 'aria-label': 'Order ' + order.orderNumber }, h('div', { 'aria-live': 'polite' }));
  return { card, panel };
}

function patchOrderCard(card, order) {
  const fresh = buildOrderCardNodes(order).card;
  // Preserve button identity & click handler while updating inner cells cleanly
  while (card.firstChild) card.removeChild(card.firstChild);
  while (fresh.firstChild) card.appendChild(fresh.firstChild);
}

function orderMatchesCurrentFilter(order) {
  if (!order) return false;
  if (state.query.trim()) {
    const q = state.query.trim().toLowerCase();
    const hay = `${order.orderNumber || ''} ${order.customerName || ''} ${order.phone || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  const v = order.visibilityState;
  switch (state.queue) {
    case 'needs_action':
      return v === 'NEEDS_ACTION' || (Boolean(order.needsAction) && v !== 'CUSTOMER_SUPPORT' && v !== 'CANCELLED' && v !== 'PREPAID');
    case 'awaiting':
      return v === 'AWAITING_CONFIRMATION' || (!v && order.confirmationStatus === 'AWAITING_CONFIRMATION');
    case 'confirmed':
      return v === 'CONFIRMED' || (!v && order.confirmationStatus === 'CUSTOMER_CONFIRMED');
    case 'on_hold':
      return v === 'ON_HOLD';
    case 'customer_support':
      return v === 'CUSTOMER_SUPPORT';
    default:
      return true;
  }
}

function upsertOrderInList(order) {
  if (!order || !order.id) return;
  const idx = state.orders.findIndex(o => o.id === order.id);
  const matches = orderMatchesCurrentFilter(order);

  if (idx >= 0 && matches) {
    state.orders[idx] = order;
    const card = Array.from(el('orderList').children).find(
      node => node.classList?.contains('order-card') && node.dataset.id === String(order.id)
    );
    if (card) {
      patchOrderCard(card, order);
      if (expandedCard === card && state.selectedOrderId === order.id && state.detail) {
        const content = card.nextElementSibling?.firstElementChild;
        if (content) content.replaceChildren(renderInlineOrder({ order, messages: state.detail.messages || [] }));
      }
      return;
    }
  }
  if ((idx < 0 && matches) || (idx >= 0 && !matches)) {
    loadOrders();
  }
}

function renderOrderList() {
  const list = el('orderList');
  const prevExpandedId = expandedCard?.dataset.id ? String(expandedCard.dataset.id) : null;

  const total = state.orders.length;
  el('listCountLabel').textContent = `${total} order${total === 1 ? '' : 's'}`;

  if (total === 0) {
    collapseOrder();
    list.innerHTML = '';
    list.appendChild(
      h(
        'div',
        { className: 'empty-state' },
        state.query
          ? `No orders matching "${state.query}" in this queue.`
          : state.queue === 'needs_action'
            ? 'No orders need your action right now. Check other queues or All.'
            : 'No orders in this queue yet. Use "+ Test Order" to create one.'
      )
    );
    return;
  }

  // Reuse existing card+panel DOM nodes by order.id so expanded inline rows stay open without flicker
  const existingById = new Map();
  const children = Array.from(list.children);
  for (let i = 0; i < children.length; i += 1) {
    const node = children[i];
    if (node.classList?.contains('order-card') && node.dataset.id) {
      const panel = node.nextElementSibling?.classList?.contains('row-detail') ? node.nextElementSibling : null;
      existingById.set(String(node.dataset.id), { card: node, panel });
    }
  }

  const fragment = document.createDocumentFragment();
  let preservedExpandedCard = null;
  for (const order of state.orders) {
    const existing = existingById.get(String(order.id));
    if (existing && existing.panel) {
      patchOrderCard(existing.card, order);
      fragment.append(existing.card, existing.panel);
      if (prevExpandedId === String(order.id)) {
        preservedExpandedCard = existing.card;
      }
    } else {
      const { card, panel } = buildOrderCardNodes(order);
      fragment.append(card, panel);
    }
  }

  list.replaceChildren(fragment);
  if (preservedExpandedCard) {
    expandedCard = preservedExpandedCard;
  } else {
    expandedCard = null;
  }
}

let listRequest = 0;
async function loadOrders() {
  const request = ++listRequest;
  const params = new URLSearchParams();
  params.set('queue', state.queue);
  if (state.query.trim()) {
    params.set('q', state.query.trim());
  }

  try {
    const data = await apiFetch(`/api/orders?${params.toString()}`);
    if (request !== listRequest) return;
    state.orders = Array.isArray(data.orders) ? data.orders : [];
    state.counts = data.counts || state.counts;
    renderCounts();
    renderQueueTabs();
    renderOrderList();
  } catch (err) {
    if (request !== listRequest) return;
    collapseOrder();
    el('orderList').innerHTML = '';
    el('orderList').appendChild(
      h('div', { className: 'empty-state' }, `Failed to load orders: ${err.message}`)
    );
  }
}

let detailRequest = 0;

async function selectOrder(orderId) {
  pendingDecision = null;
  const pane = el('detailPane');
  state.selectedOrderId = orderId;
  state.detail = null;
  el('detailContent').classList.add('hidden');
  el('detailEmpty').classList.remove('hidden');
  pane.append(el('toastContainer'));
  el('mobileDetailOrderNum').textContent = 'Order details';
  for (const form of pane.querySelectorAll('form')) form.reset();
  for (const box of pane.querySelectorAll('.action-feedback')) box.classList.add('hidden');
  pane.showModal();
  pane.scrollTop = 0;
  await loadOrderDetail(orderId);
}

async function loadOrderDetail(orderId, background = false) {
  if (state.selectedOrderId !== orderId) return;
  const request = ++detailRequest;
  try {
    const data = await apiFetch('/api/orders/' + encodeURIComponent(orderId));
    if (request !== detailRequest || state.selectedOrderId !== orderId) return;
    if (background && (sendingReply || decidingChat || (data.replyBlocked === state.detail?.replyBlocked &&
        JSON.stringify(data.conversation) === JSON.stringify(state.detail?.conversation) &&
        JSON.stringify(data.messages) === JSON.stringify(state.detail?.messages)))) return;
    const chat = el('waMessages');
    const scrollTop = chat.scrollTop;
    const readingHistory = background && scrollTop + chat.clientHeight < chat.scrollHeight - 24;
    if (background && data.conversation?.revision !== state.detail?.conversation?.revision)
      setFeedback('waActionFeedback', 'Conversation updated. Review the latest message.', 'warn');
    state.detail = data;
    renderDetail(data);
    if (readingHistory) chat.scrollTop = scrollTop;
  } catch (err) {
    if (background || request !== detailRequest) return;
    if (!state.detail) el('detailPane').close();
    showToast('Failed to load order details: ' + err.message, 'err');
  }
}

function renderReminders(order, messages) {
  const steps = el('reminderSteps');
  steps.replaceChildren();
  for (const msg of messages) {
    if (msg.direction !== 'OUTBOUND' || !promptLabels.has(msg.templateName)) continue;
    steps.append(h('li', {}, h('strong', {}, promptLabels.get(msg.templateName)),
      h('span', {}, msg.deliveryStatus), h('time', {}, formatIst(msg.sentAt || msg.createdAt))));
  }
  const active = order.confirmationStatus === 'AWAITING_CONFIRMATION' && !order.remindersStopped;
  el('reminderState').textContent = active ? 'Active' : order.confirmationStatus === 'AWAITING_CONFIRMATION' && order.attemptsCount < 3 ? 'Paused' : 'Stopped';
  if (active && order.nextActionAt) {
    steps.append(h('li', { className: 'upcoming' }, h('strong', {}, nextStep(order)),
      h('span', {}, order.isOverdue ? 'Overdue' : 'Scheduled'), h('time', {}, formatIst(order.nextActionAt))));
  }
  if (!steps.children.length) steps.append(h('li', {}, 'No reminder activity'));
}

let sendingReply = false;
let decidingChat = false;
let pendingDecision = null;
const chatDecisions = {
  confirm: {
    title: 'Confirm Order',
    detail: 'Use this after the customer agrees. Marks the order as confirmed and stops reminders.',
    done: 'Order confirmed.',
  },
  cancel: {
    title: 'Cancel Order',
    detail: 'This cancels the local order and stops reminders. It does not cancel an order in Shopify or with a supplier.',
    done: 'Local order cancelled.',
  },
  end: {
    title: 'End Conversation',
    detail: 'Only this conversation will close. The order confirmation status stays unchanged.',
    done: 'Conversation ended. Order status unchanged.',
  },
};

function renderConversation(data) {
  const controls = data.conversation;
  const closed = data.order.conversationStatus === 'CLOSED';
  const busy = sendingReply || decidingChat;
  el('conversationActions').classList.toggle('hidden', !controls);
  el('ownerReplyForm').classList.toggle('hidden', closed);
  el('ownerReplyResolveCheckbox').closest('label').classList.toggle('hidden', Boolean(controls));
  el('cancelOrderBtn').classList.toggle('hidden', Boolean(controls));
  if (pendingDecision && (pendingDecision.id !== data.order.id || pendingDecision.revision !== controls?.revision)) {
    pendingDecision = null;
  }
  if (!controls) return;
  el('chatState').textContent = closed ? 'Conversation closed' : 'Conversation open';
  el('chatState').classList.toggle('closed', closed);
  el('chatActionHint').textContent = controls.sending ? 'Waiting for the pending message.'
    : closed ? 'A new customer message linked to this order will reopen the chat.'
    : 'These actions do not send a message.';
  el('chatButtons').classList.toggle('hidden', Boolean(pendingDecision) ||
    (closed && !controls.confirm && !controls.cancel));
  el('chatReview').classList.toggle('hidden', !pendingDecision);
  for (const button of el('chatButtons').querySelectorAll('button')) {
    const key = button.dataset.decision;
    button.disabled = busy || !controls[key];
    button.classList.toggle('hidden', key === 'end' && closed);
  }
  if (!pendingDecision) return;
  const option = chatDecisions[pendingDecision.action];
  el('chatQuestion').textContent = option.title + ' · ' + data.order.orderNumber;
  el('chatImpact').textContent = option.detail + (el('ownerReplyInput').value.trim() ? ' Your draft will not be sent.' : '');
  const apply = el('chatApply');
  apply.textContent = decidingChat ? 'Saving...' : option.title;
  apply.classList.toggle('btn-danger-outline', pendingDecision.action === 'cancel');
  apply.classList.toggle('btn-primary', pendingDecision.action !== 'cancel');
  apply.disabled = busy || !controls[pendingDecision.action];
  el('chatBack').disabled = busy;
}

function previewDecision(action) {
  const data = state.detail;
  if (!data || decidingChat || sendingReply || !data.conversation?.[action]) return;
  pendingDecision = {id:data.order.id, action, revision:data.conversation.revision};
  setFeedback('waActionFeedback', '');
  renderReplyControls(data);
  el('chatBack').focus();
}

async function applyDecision() {
  if (!pendingDecision || decidingChat || sendingReply || pendingDecision.id !== state.selectedOrderId) return;
  const {id, action, revision} = pendingDecision;
  decidingChat = true;
  renderReplyControls(state.detail);
  try {
    await apiFetch('/api/orders/' + encodeURIComponent(id) + '/conversation', {
      method:'POST', body:JSON.stringify({action, revision}),
    });
    if (state.selectedOrderId === id) {
      el('ownerReplyInput').value = '';
      setFeedback('waActionFeedback', chatDecisions[action].done, 'ok');
    }
    showToast(chatDecisions[action].done, 'ok');
  } catch (err) {
    const msg = err.status ? err.message : 'Could not verify the result. Refresh before trying again.';
    if (state.selectedOrderId === id) setFeedback('waActionFeedback', msg, 'err');
    showToast(msg, 'err');
  } finally {
    pendingDecision = null;
    try { await refreshWorkspace({orderId:state.selectedOrderId}); }
    finally {
      decidingChat = false;
      if (state.detail) renderReplyControls(state.detail);
    }
  }
}

function renderReplyControls(data) {
  renderConversation(data);
  const blocked = Boolean(data.replyBlocked) || decidingChat || Boolean(pendingDecision);
  const demo = state.auth.mode === 'demo';
  const hintEl = el('ownerReplyHint');
  hintEl.textContent = data.replyBlocked || (demo
    ? 'Demo only. No WhatsApp message will be sent.'
    : document.body.classList.contains('staging')
    ? 'Sends a real WhatsApp message to the number on this order.'
    : 'Sends a WhatsApp message to the customer on this order.');
  hintEl.dataset.blocked = data.replyBlocked ? 'true' : 'false';
  hintEl.classList.toggle('reply-blocked-hint', Boolean(data.replyBlocked));
  el('ownerReplyInput').disabled = blocked || sendingReply;
  el('ownerReplyResolveCheckbox').disabled = blocked || sendingReply || !data.order.needsAction;
  el('ownerReplySubmitBtn').disabled = blocked || sendingReply;
  el('ownerReplySubmitBtn').textContent = sendingReply ? 'Sending...' : demo ? 'Simulate Reply' : 'Send Reply';
}

function renderDetail(data) {
  const { order, messages = [], timeline = [] } = data;
  if (!order) return;

  renderReplyControls(data);
  el('detailEmpty').classList.add('hidden');
  el('detailContent').classList.remove('hidden');

  el('mobileDetailOrderNum').textContent = order.orderNumber;
  el('detailOrderNumber').textContent = order.orderNumber;

  const payBadge = el('detailPaymentBadge');
  payBadge.textContent = order.paymentMethod;
  payBadge.className = `badge ${order.paymentMethod === 'PREPAID' ? 'badge-prepaid' : 'badge-cod'}`;

  const srcBadgeEl = el('detailSourceBadge');
  const srcInfo = getConfirmationBadgeInfo(order);
  if (srcInfo) {
    srcBadgeEl.textContent = srcInfo.label;
    srcBadgeEl.className = `badge ${srcInfo.cls}`;
  } else {
    srcBadgeEl.className = 'badge hidden';
  }

  const shopifyLink = el('shopifyOrderLink');
  shopifyLink.href =
    order.shopifyOrderUrl ||
    `https://nasalux.store/admin/orders?query=${encodeURIComponent(order.orderNumber)}`;

  el('detailAmount').textContent = formatInr(order.amountInr);
  el('detailCustomerName').textContent = order.customerName;
  el('detailCustomerPhone').textContent = order.phone || 'Missing phone';
  el('detailCreatedAt').textContent = `Created ${formatIst(order.createdAt)}`;

  const needsBanner = el('needsActionBanner');
  if (order.needsAction || order.skipReason) {
    needsBanner.classList.remove('hidden');
    needsBanner.querySelector('strong').textContent = order.needsAction ? 'Needs Action:' : 'Status Note:';
    el('needsActionReason').textContent =
      order.actionReason || order.skipReason || 'Customer requested assistance.';
  } else {
    needsBanner.classList.add('hidden');
  }

  // Confirmation Status Card
  const confPill = el('detailConfirmationStatus');
  confPill.textContent = order.statusLabel || order.confirmationStatus;
  confPill.className = `status-pill status-${order.visibilityState || order.confirmationStatus}`;
  el('detailAttempts').textContent = `${order.attemptsCount ?? 0}/3 attempts`;

  el('detailConfirmationSource').textContent = srcInfo
    ? srcInfo.label
    : order.confirmationSource || '—';
  el('detailConfirmationNote').textContent = order.confirmationNote || '—';

  const nextParts = [order.nextActionLabel || '—'];
  if (order.nextActionTimeIst) nextParts.push(order.nextActionTimeIst);
  if (order.isOverdue) nextParts.push('(OVERDUE)');
  el('detailNextAction').textContent = nextParts.join(' · ');

  el('detailWhatsappOptIn').textContent =
    order.whatsappOptIn === false ? 'No (opted out / missing permission)' : 'Yes';

  el('detailDeliveryRead').textContent = `${order.lastDeliveryStatus || 'NONE'} · ${order.lastReadStatusText || 'N/A'}`;

  const remindersBtn = el('toggleRemindersBtn');
  if (order.remindersStopped) {
    remindersBtn.textContent = 'Resume Reminders';
    remindersBtn.disabled =
      order.confirmationStatus !== 'AWAITING_CONFIRMATION' ||
      (order.attemptsCount ?? 0) >= 3;
  } else {
    remindersBtn.textContent = 'Pause Reminders';
    remindersBtn.disabled = order.confirmationStatus !== 'AWAITING_CONFIRMATION';
  }

  // Items
  const itemsList = el('detailItemsList');
  itemsList.innerHTML = '';
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) {
    itemsList.appendChild(h('div', { className: 'item-row muted-text' }, 'No line items'));
  } else {
    for (const item of items) {
      itemsList.appendChild(
        h(
          'div',
          { className: 'item-row' },
          h('span', {}, `${item.title} × ${item.qty} (${formatInr(item.priceInr || 0)} each)`),
          h('span', { className: 'mono' }, formatInr((item.priceInr || 0) * (item.qty || 1)))
        )
      );
    }
  }

  // Hermes Assistant Card (Owner Review Only)
  renderHermesAssistant(order, messages);

  // WhatsApp Thread
  renderWhatsAppThread(order, messages);
  renderReminders(order, messages);

  // Per-order Diagnostics
  renderOrderDiagnostics(data);

  // Timeline
  renderTimeline(timeline);
}

function formatMs(val) {
  if (val === undefined || val === null || Number.isNaN(Number(val))) return '—';
  const num = Number(val);
  if (num >= 1000) return `${(num / 1000).toFixed(2)}s`;
  return `${Math.round(num)}ms`;
}

function renderOrderDiagnostics(data) {
  const container = el('orderDiagnosticsBody');
  if (!container) return;
  container.replaceChildren();

  const diag = data && data.diagnostics;
  if (!diag) {
    container.appendChild(
      h('div', { className: 'hint-text' }, 'No latency diagnostics recorded for this order yet.')
    );
    return;
  }

  const d = diag.durationsMs || {};
  container.appendChild(
    h(
      'div',
      { className: 'perf-card-box' },
      h('div', { className: 'perf-card-title' }, 'Order Stage Durations & Milestones'),
      h(
        'dl',
        { className: 'meta-dl' },
        h('div', {}, h('dt', {}, 'Order → Meta Accept'), h('dd', { className: 'mono' }, formatMs(d.orderToMetaAcceptMs))),
        h('div', {}, h('dt', {}, 'Meta Accept → Delivered'), h('dd', { className: 'mono' }, formatMs(d.metaAcceptToDeliveredMs))),
        h('div', {}, h('dt', {}, 'Customer Tap → Local'), h('dd', { className: 'mono' }, formatMs(d.customerTapToLocalProcessMs))),
        h('div', {}, h('dt', {}, 'Local → Receipt Accept'), h('dd', { className: 'mono' }, formatMs(d.localProcessToReceiptAcceptMs))),
        h('div', {}, h('dt', {}, 'Receipt Accept → Delivered'), h('dd', { className: 'mono' }, formatMs(d.receiptAcceptToDeliveredMs))),
        h('div', {}, h('dt', {}, 'Last Queue Drain / Meta RTT'), h('dd', { className: 'mono' }, `${formatMs(diag.lastQueueDrainMs)} / ${formatMs(diag.lastMetaApiMs)}`)),
        h('div', {}, h('dt', {}, 'SSE Clients Connected'), h('dd', { className: 'mono' }, String(diag.sseConnectedClients ?? 0)))
      )
    )
  );
}

function renderHermesAssistant(order, messages) {
  const card = el('hermesAssistantCard');
  if (!card) return;

  if (!state.hermes.enabled) {
    card.classList.add('hidden');
    return;
  }

  let analysis = order && order.latestHermesAnalysis;
  if (!analysis && Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && messages[i].hermesAnalysis) {
        analysis = messages[i].hermesAnalysis;
        break;
      }
    }
  }

  if (!analysis) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  el('hermesIntentBadge').textContent = analysis.intent || 'UNCLEAR';
  el('hermesLanguageBadge').textContent = analysis.language || 'unknown';

  const modeBadge = el('hermesModeBadge');
  modeBadge.textContent = analysis.modelBacked ? 'Model-Backed' : 'Rule Fallback';
  modeBadge.classList.toggle('model', Boolean(analysis.modelBacked));
  modeBadge.title = analysis.providerUsed ? `Provider: ${analysis.providerUsed}` : '';

  el('hermesOriginalText').textContent = analysis.originalText || '—';
  el('hermesSummaryText').textContent = analysis.summary || '—';
  el('hermesDraftText').textContent = analysis.suggestedDraft || '';
}

function formatMessageDeliveryText(msg, optimistic = false) {
  if (optimistic) return 'Sending… (queued)';
  const deliveryStatus = msg.deliveryStatus || 'SENT';
  const readText = msg.readStatusText || 'Read status unknown';
  return deliveryStatus === 'FAILED'
    ? `FAILED${msg.failureReason ? ` (${msg.failureReason})` : ''}`
    : `${deliveryStatus} · ${readText}`;
}

function getMessageDeliveryClass(msg, optimistic = false) {
  if (optimistic) return '';
  if (msg.deliveryStatus === 'FAILED') return 'failed';
  if (msg.deliveryStatus === 'READ') return 'read';
  return '';
}

function buildWhatsAppMessageNode(order, msg, { optimistic = false, clientRequestId = null } = {}) {
  const isInbound = msg.direction === 'INBOUND';
  const buttons = Array.isArray(msg.buttons) ? msg.buttons : [];
  const productsSummary = (order.items || [])
    .map((it) => `${it.title} ×${it.qty}`)
    .join(', ');

  const bubbleChildren = [h('div', { className: 'wa-msg-body' }, msg.body || '')];

  if (!isInbound && buttons.length > 0) {
    bubbleChildren.push(
      h(
        'div',
        { className: 'wa-order-summary' },
        h('div', {}, h('strong', {}, 'Order: '), h('span', { className: 'mono' }, order.orderNumber)),
        h('div', {}, h('strong', {}, 'Items: '), productsSummary || '—'),
        h(
          'div',
          {},
          h('strong', {}, 'Amount: '),
          `${formatInr(order.amountInr)} (${order.paymentMethod})`
        )
      )
    );
  }

  if (!isInbound) {
    const statusText = formatMessageDeliveryText(msg, optimistic);
    const statusCls = getMessageDeliveryClass(msg, optimistic);

    bubbleChildren.push(
      h(
        'div',
        { className: 'wa-delivery-bar' },
        h('span', { className: `wa-delivery-text ${statusCls}` }, statusText),
        optimistic
          ? null
          : h(
              'div',
              { className: 'wa-sim-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  onClick: () => handleMessageStatusUpdate(msg.id, order.id, 'DELIVERED'),
                },
                'Mark Delivered'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  onClick: () => handleMessageStatusUpdate(msg.id, order.id, 'READ'),
                },
                'Mark Read'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-danger-outline btn-xs',
                  onClick: () => handleMessageStatusUpdate(msg.id, order.id, 'FAILED'),
                },
                'Simulate Failed'
              )
            )
      )
    );
  }

  bubbleChildren.push(
    h(
      'div',
      { className: 'wa-msg-meta' },
      h('span', {}, msg.templateName ? `[${msg.templateName}]` : msg.direction),
      h('span', { className: 'wa-msg-time' }, optimistic ? 'Just now' : formatIst(msg.createdAt))
    )
  );

  const dataset = {};
  if (msg.id != null) dataset.messageId = String(msg.id);
  if (clientRequestId) dataset.clientRequestId = String(clientRequestId);

  const msgWrap = h(
    'div',
    {
      className: `wa-msg ${isInbound ? 'inbound' : 'outbound'}${optimistic ? ' optimistic' : ''}`,
      dataset,
    },
    h('div', { className: 'wa-bubble' }, bubbleChildren)
  );

  if (buttons.length > 0) {
    const btnRow = h(
      'div',
      { className: 'wa-buttons' },
      buttons.map((btn) =>
        h(
          'button',
          {
            type: 'button',
            className: `wa-action-btn${btn.id === 'help' ? ' help' : ''}`,
            onClick: (ev) =>
              handleWhatsAppButtonClick(ev.currentTarget, {
                orderId: msg.orderId || order.id,
                buttonId: btn.id,
                actionToken: msg.actionToken || order.actionToken,
                fromPhone: order.phone,
              }),
          },
          btn.label || (btn.id === 'confirm' ? 'Confirm order' : 'Need help')
        )
      )
    );
    msgWrap.appendChild(btnRow);
  }

  return msgWrap;
}

function patchMessageStatusNode(msgNode, msg) {
  if (!msgNode || !msg) return;
  msgNode.classList.remove('optimistic');
  if (msg.id != null) msgNode.dataset.messageId = String(msg.id);
  const statusEl = msgNode.querySelector('.wa-delivery-text');
  if (statusEl) {
    statusEl.textContent = formatMessageDeliveryText(msg, false);
    statusEl.className = `wa-delivery-text ${getMessageDeliveryClass(msg, false)}`.trim();
  }
  const timeEl = msgNode.querySelector('.wa-msg-time');
  if (timeEl && msg.createdAt) {
    timeEl.textContent = formatIst(msg.createdAt);
  }
}

function upsertWhatsAppMessage(order, msg, clientRequestId = null) {
  const container = el('waMessages');
  if (!container || !msg) return;
  const scrollTop = container.scrollTop;
  const readingHistory = scrollTop + container.clientHeight < container.scrollHeight - 24;

  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  const existingById = msg.id != null
    ? container.querySelector(`.wa-msg[data-message-id="${CSS.escape(String(msg.id))}"]`)
    : null;
  if (existingById) {
    patchMessageStatusNode(existingById, msg);
    if (readingHistory) container.scrollTop = scrollTop;
    return;
  }

  const existingOptimistic = clientRequestId
    ? container.querySelector(`.wa-msg[data-client-request-id="${CSS.escape(String(clientRequestId))}"]`)
    : null;
  if (existingOptimistic) {
    const fresh = buildWhatsAppMessageNode(order, msg, { optimistic: false, clientRequestId });
    existingOptimistic.replaceWith(fresh);
    if (readingHistory) container.scrollTop = scrollTop;
    else container.scrollTop = container.scrollHeight;
    return;
  }

  container.appendChild(buildWhatsAppMessageNode(order, msg, { optimistic: false, clientRequestId }));
  if (readingHistory) container.scrollTop = scrollTop;
  else container.scrollTop = container.scrollHeight;
}

function renderWhatsAppThread(order, messages) {
  const orderSummary = `${order.orderNumber} · ${formatInr(order.amountInr)} (${order.paymentMethod})`;
  el('waThreadPhone').textContent = `Customer: ${order.customerName} (${order.phone || 'Missing / invalid phone'}) · ${orderSummary}`;
  const container = el('waMessages');
  const scrollTop = container.scrollTop;
  const readingHistory = scrollTop + container.clientHeight < container.scrollHeight - 24;

  if (messages.length === 0) {
    const reasonText = order.skipReason || order.actionReason;
    const emptyText = reasonText
      ? `No WhatsApp messages sent for this order. Reason: ${reasonText}.`
      : 'No WhatsApp messages yet for this order.';
    container.replaceChildren(
      h(
        'div',
        { className: 'empty-state' },
        emptyText
      )
    );
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const msg of messages) {
    fragment.appendChild(buildWhatsAppMessageNode(order, msg));
  }
  container.replaceChildren(fragment);
  container.scrollTop = readingHistory ? scrollTop : container.scrollHeight;
}

function renderTimeline(timeline) {
  el('timelineCount').textContent = `${timeline.length} event${timeline.length === 1 ? '' : 's'}`;
  const list = el('timelineList');
  list.innerHTML = '';

  if (timeline.length === 0) {
    list.appendChild(h('li', { className: 'timeline-item muted-text' }, 'No timeline events yet.'));
    return;
  }

  for (const evt of timeline) {
    let detailStr = '';
    if (evt.details) {
      if (typeof evt.details === 'string') {
        detailStr = evt.details;
      } else {
        try {
          detailStr = JSON.stringify(evt.details);
        } catch {
          detailStr = String(evt.details);
        }
      }
    }

    list.appendChild(
      h(
        'li',
        { className: 'timeline-item' },
        h(
          'div',
          { className: 'timeline-head' },
          h('span', { className: 'timeline-type' }, evt.eventType),
          evt.actor ? h('span', { className: 'muted-text' }, `by ${evt.actor}`) : null,
          h('span', { className: 'timeline-time mono' }, formatIst(evt.createdAt))
        ),
        h('div', { className: 'timeline-detail' }, evt.summary || ''),
        detailStr && detailStr !== '{}' && detailStr !== 'null'
          ? h('div', { className: 'timeline-detail mono muted-text' }, detailStr)
          : null
      )
    );
  }
}

async function handleOpsError(err, orderId, prefix = '') {
  const msg = prefix ? `${prefix}: ${err.message}` : err.message;
  const hasUpdatedOrder = Boolean(err.data && err.data.order);
  const variant = hasUpdatedOrder ? 'warn' : 'err';
  setFeedback('opsFeedback', msg, variant);
  showToast(msg, variant);
  if (hasUpdatedOrder && orderId) {
    await refreshWorkspace({ orderId });
  }
}

async function handleOwnerReplySubmit(ev) {
  ev.preventDefault();
  const order = state.detail && state.detail.order;
  if (!order) return;

  const input = el('ownerReplyInput');
  const text = input.value.trim();
  if (!text) return;

  if (sendingReply || decidingChat || pendingDecision || state.detail.replyBlocked) return;
  const resolveAction = Boolean(!state.detail.conversation && order.needsAction && el('ownerReplyResolveCheckbox').checked);
  const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');

  // Optimistic instant UI bubble before awaiting network/Meta
  const container = el('waMessages');
  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();
  const optimisticNode = buildWhatsAppMessageNode(
    order,
    { direction: 'OUTBOUND', templateName: 'owner_manual_reply', body: text, deliveryStatus: 'QUEUED' },
    { optimistic: true, clientRequestId: requestId }
  );
  container.appendChild(optimisticNode);
  container.scrollTop = container.scrollHeight;

  const savedText = text;
  input.value = '';
  sendingReply = true;
  renderReplyControls(state.detail);

  try {
    const result = await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/owner-reply`, {
      method: 'POST',
      body: JSON.stringify({ text: savedText, resolveAction, requestId, clientRequestId: requestId }),
    });
    if (state.selectedOrderId !== order.id) return;
    el('ownerReplyResolveCheckbox').checked = false;

    if (result.message) {
      if (!state.detail.messages) state.detail.messages = [];
      if (!state.detail.messages.some(m => m.id === result.message.id)) {
        state.detail.messages.push(result.message);
      }
      upsertWhatsAppMessage(result.order || order, result.message, result.clientRequestId || requestId);
    }
    if (result.order) {
      state.detail.order = result.order;
      upsertOrderInList(result.order);
      renderReplyControls(state.detail);
      renderReminders(result.order, state.detail.messages || []);
    }

    const msg = state.auth.mode === 'demo'
      ? 'Demo reply recorded.'
      : result.message?.deliveryStatus === 'QUEUED'
        ? 'Reply queued for immediate WhatsApp send.'
        : 'Meta accepted the reply. Check the conversation for delivery status.';
    setFeedback('waActionFeedback', msg, 'ok');
    showToast(msg, 'ok');
    if (state.realtime.status !== 'live') {
      await refreshWorkspace({ orderId: (result.order || order).id });
    }
  } catch (err) {
    if (optimisticNode.isConnected) optimisticNode.remove();
    if (!input.value) input.value = savedText;
    if (state.selectedOrderId !== order.id) return;
    if (!err.status) err = new Error('Send outcome unknown. Check the conversation before retrying.');
    setFeedback('waActionFeedback', err.message, 'err');
    showToast(err.message, 'err');
    if (err.status !== 401 && state.realtime.status !== 'live') {
      await refreshWorkspace({ orderId: order.id });
    }
  } finally {
    sendingReply = false;
    if (state.detail) renderReplyControls(state.detail);
  }
}

async function handlePhoneConfirmSubmit(ev) {
  ev.preventDefault();
  const order = state.detail && state.detail.order;
  if (!order) return;

  const input = el('phoneConfirmNoteInput');
  const note = input.value.trim();
  if (!note) {
    setFeedback('opsFeedback', 'Phone confirmation requires a note.', 'err');
    return;
  }

  const btn = el('phoneConfirmSubmitBtn');
  btn.disabled = true;
  try {
    const res = await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/phone-confirm`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
    input.value = '';
    const msg = `Phone Confirmed (Manual): ${res.order.orderNumber} (${note}).`;
    setFeedback('opsFeedback', msg, 'ok');
    showToast(msg, 'ok');
    await refreshWorkspace({ orderId: order.id });
  } catch (err) {
    await handleOpsError(err, order.id);
  } finally {
    btn.disabled = false;
  }
}

async function handleResolveActionSubmit(ev) {
  ev.preventDefault();
  const order = state.detail && state.detail.order;
  if (!order) return;

  const input = el('resolveActionNoteInput');
  const note = input.value.trim();
  if (!note) {
    setFeedback('opsFeedback', 'Please enter a resolution note.', 'err');
    return;
  }

  const btn = el('resolveActionSubmitBtn');
  btn.disabled = true;
  try {
    await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/resolve-action`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
    input.value = '';
    const msg = `Action marked resolved: "${note}".`;
    setFeedback('opsFeedback', msg, 'ok');
    showToast(msg, 'ok');
    await refreshWorkspace({ orderId: order.id });
  } catch (err) {
    await handleOpsError(err, order.id);
  } finally {
    btn.disabled = false;
  }
}

async function handleToggleReminders() {
  const order = state.detail && state.detail.order;
  if (!order) return;

  const btn = el('toggleRemindersBtn');
  btn.disabled = true;
  try {
    if (order.remindersStopped) {
      await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/resume-reminders`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setFeedback('opsFeedback', 'Reminders resumed for this order.', 'ok');
      showToast('Reminders resumed.', 'ok');
    } else {
      await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/pause-reminders`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Paused by owner in dashboard' }),
      });
      setFeedback('opsFeedback', 'Reminders paused for this order.', 'warn');
      showToast('Reminders paused.', 'warn');
    }
    await refreshWorkspace({ orderId: order.id });
  } catch (err) {
    await handleOpsError(err, order.id);
  } finally {
    btn.disabled = false;
  }
}

async function handleMessageStatusUpdate(messageId, orderId, status) {
  try {
    const body = { messageId, status };
    if (status === 'FAILED') {
      body.failureReason = 'Simulated WhatsApp delivery failure';
    }
    const res = await apiFetch('/api/simulator/whatsapp/status', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const msg =
      status === 'FAILED'
        ? `Message marked FAILED — order placed ON_HOLD and owner alert created.`
        : `Message #${messageId} updated to ${res.message.deliveryStatus} (${res.message.readStatusText}).`;
    setFeedback('waActionFeedback', msg, status === 'FAILED' ? 'warn' : 'ok');
    showToast(msg, status === 'FAILED' ? 'warn' : 'ok');
    await refreshWorkspace({ orderId });
  } catch (err) {
    setFeedback('waActionFeedback', err.message, 'err');
    showToast(err.message, 'err');
  }
}

async function handleCustomerReplySubmit(ev) {
  ev.preventDefault();
  const order = state.detail && state.detail.order;
  if (!order) return;

  const input = el('waReplyInput');
  const text = input.value.trim();
  if (!text) return;

  if (!order.phone) {
    setFeedback('waActionFeedback', 'Cannot simulate customer reply without a phone number on this order.', 'err');
    return;
  }

  const bindOrder = el('waReplyBindOrderCheckbox').checked;
  const payload = {
    fromPhone: order.phone,
    text,
    ...(bindOrder ? { orderId: order.id } : {}),
  };

  const btn = el('sendReplyBtn');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/simulator/whatsapp/reply', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    input.value = '';
    const msg = res.ambiguous
      ? 'Message saved in WhatsApp Inbox. Select the matching order there.'
      : `Customer reply processed (${res.outcome}): status=${res.order ? res.order.confirmationStatus : 'updated'}.`;
    setFeedback('waActionFeedback', msg, 'warn');
    showToast(msg, 'warn');
    await refreshWorkspace({ orderId: order.id });
  } catch (err) {
    setFeedback('waActionFeedback', err.message, 'err');
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function handleWhatsAppButtonClick(btnEl, payload) {
  const origText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = 'Sending…';

  try {
    const res = await apiFetch('/api/simulator/whatsapp/button', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (res.idempotent) {
      const msg =
        payload.buttonId === 'confirm'
          ? 'Idempotent repeat click: order already CUSTOMER_CONFIRMED.'
          : 'Idempotent repeat click: help state preserved.';
      setFeedback('waActionFeedback', msg, 'warn');
      showToast(msg, 'warn');
    } else {
      const msg =
        payload.buttonId === 'confirm'
          ? `Order confirmed via WhatsApp! Status is now ${res.order.confirmationStatus}.`
          : `Help requested via WhatsApp. Order flagged for action (${res.order.confirmationStatus}).`;
      setFeedback('waActionFeedback', msg, 'ok');
      showToast(msg, 'ok');
    }

    await refreshWorkspace({ orderId: payload.orderId });
  } catch (err) {
    setFeedback('waActionFeedback', err.message, 'err');
    showToast(err.message, 'err');
  } finally {
    if (document.body.contains(btnEl)) {
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  }
}

async function handleCancelOrder() {
  const order = state.detail && state.detail.order;
  if (!order) return;

  const btn = el('cancelOrderBtn');
  btn.disabled = true;
  try {
    const res = await apiFetch(`/api/orders/${encodeURIComponent(order.id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Cancelled by operator in dashboard' }),
    });
    const msg = `Order ${res.order.orderNumber} cancelled (${res.order.confirmationStatus}).`;
    setFeedback('opsFeedback', msg, 'warn');
    showToast(msg, 'warn');

    await refreshWorkspace({ orderId: order.id });
  } catch (err) {
    await handleOpsError(err, order.id);
  } finally {
    btn.disabled = false;
  }
}

async function loadAlertsAndMailbox() {
  try {
    const [alertsRes, mailboxRes] = await Promise.all([
      apiFetch('/api/alerts?status=ALL'),
      apiFetch('/api/mailbox'),
    ]);
    state.alerts = Array.isArray(alertsRes.alerts) ? alertsRes.alerts : [];
    state.openAlertsCount = Number(alertsRes.openCount ?? 0);
    state.emails = Array.isArray(mailboxRes.emails) ? mailboxRes.emails : [];
    state.mailboxMeta = {
      mode: mailboxRes.mode || 'local',
      mailboxDir: mailboxRes.mailboxDir || '',
    };

    el('openAlertsBadge').textContent = String(state.openAlertsCount);
    el('modalAlertsCount').textContent = String(state.alerts.length);
    el('modalMailboxCount').textContent = String(state.emails.length);
    el('mailboxModeHint').textContent = `mode=${state.mailboxMeta.mode}${state.mailboxMeta.mailboxDir ? ` • ${state.mailboxMeta.mailboxDir}` : ''}`;

    renderAlertsList();
    renderMailboxList();
  } catch {
    // Non-fatal
  }
}

function renderAlertsList() {
  const list = el('alertsList');
  list.innerHTML = '';

  if (state.alerts.length === 0) {
    list.appendChild(h('div', { className: 'empty-state' }, 'No owner alerts yet.'));
    return;
  }

  for (const alert of state.alerts) {
    const isOpen = alert.status === 'OPEN';
    list.appendChild(
      h(
        'div',
        { className: `alert-card${isOpen ? ' open' : ''}` },
        h(
          'div',
          { className: 'alert-card-head' },
          h(
            'div',
            {},
            h('strong', {}, alert.title || alert.alertType),
            ' ',
            h(
              'span',
              { className: `status-pill mini ${isOpen ? 'status-ON_HOLD' : 'status-CUSTOMER_CONFIRMED'}` },
              alert.status
            )
          ),
          h('span', { className: 'mono muted-text' }, formatIst(alert.createdAt))
        ),
        h('div', {}, alert.message || ''),
        h(
          'div',
          { className: 'alert-card-meta' },
          h('span', { className: 'mono' }, `Attempts: ${alert.attemptsLabel || '—'}`),
          h('span', {}, `Last delivery: ${alert.lastDeliveryStatus || '—'}`),
          alert.orderLink
            ? h('span', { className: 'mono muted-text' }, alert.orderLink)
            : null
        ),
        h(
          'div',
          { className: 'ops-actions' },
          alert.orderId
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-ghost btn-sm',
                  onClick: async () => {
                    closeAlertsModal();
                    await selectOrder(alert.orderId);
                  },
                },
                `Open Order #${alert.orderId}`
              )
            : null,
          isOpen
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-primary btn-sm resolve-alert',
                  onClick: () => resolveAlert(alert.id),
                },
                'Resolve Alert'
              )
            : null
        )
      )
    );
  }
}

function renderMailboxList() {
  const list = el('mailboxList');
  list.innerHTML = '';

  if (state.emails.length === 0) {
    list.appendChild(h('div', { className: 'empty-state' }, 'Local test mailbox is empty.'));
    return;
  }

  for (const email of state.emails) {
    list.appendChild(
      h(
        'div',
        { className: 'email-card' },
        h(
          'div',
          { className: 'email-card-head' },
          h('strong', {}, email.subject || '(No subject)'),
          h('span', { className: 'mono muted-text' }, formatIst(email.createdAt))
        ),
        h(
          'div',
          { className: 'email-card-meta' },
          h('span', { className: 'mono' }, `To: ${email.toEmail}`),
          h('span', {}, `Transport: ${email.transport}`),
          email.orderId
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  onClick: async () => {
                    closeAlertsModal();
                    await selectOrder(email.orderId);
                  },
                },
                `Open Order #${email.orderId}`
              )
            : null
        ),
        h('pre', { className: 'email-body-pre' }, email.bodyText || '')
      )
    );
  }
}

async function resolveAlert(alertId) {
  try {
    await apiFetch(`/api/alerts/${encodeURIComponent(alertId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ note: 'Resolved in dashboard' }),
    });
    showToast(`Alert #${alertId} resolved.`, 'ok');
    await loadAlertsAndMailbox();
  } catch (err) {
    showToast(`Failed to resolve alert: ${err.message}`, 'err');
  }
}

async function clearMailbox() {
  try {
    const res = await apiFetch('/api/mailbox', { method: 'DELETE' });
    showToast(`Cleared ${res.deletedCount ?? 0} mailbox message(s).`, 'ok');
    await loadAlertsAndMailbox();
  } catch (err) {
    showToast(`Failed to clear mailbox: ${err.message}`, 'err');
  }
}

function openAlertsModal(tab = 'alerts') {
  state.activeModalTab = tab;
  switchModalTab(tab);
  el('alertsMailboxModal').classList.remove('hidden');
  loadAlertsAndMailbox();
}

function closeAlertsModal() {
  el('alertsMailboxModal').classList.add('hidden');
}

function switchModalTab(tab) {
  state.activeModalTab = tab;
  for (const btn of document.querySelectorAll('.modal-tab')) {
    const active = btn.dataset.panel === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  el('alertsPanel').classList.toggle('hidden', tab !== 'alerts');
  el('mailboxPanel').classList.toggle('hidden', tab !== 'mailbox');
}

function setSimulatorDrawerOpen(open) {
  const simPanel = el('simulatorPanel');
  const toggleBtn = el('toggleSimDrawerBtn');
  simPanel.classList.toggle('hidden', !open);
  toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function syncAmountFromLineItem() {
  if (state.amountManuallyEdited) return;
  const qty = Number(el('itemQtyInput').value) || 0;
  const price = Number(el('itemPriceInput').value) || 0;
  if (qty > 0 && price > 0) {
    el('amountInrInput').value = String(Math.round(qty * price));
  }
}

function applyPreset(type) {
  state.amountManuallyEdited = false;
  el('whatsappOptInCheckbox').checked = true;
  if (type === 'COD') {
    el('customerNameInput').value = 'Aarav Sharma';
    el('phoneInput').value = '+919876543210';
    el('paymentMethodSelect').value = 'COD';
    el('itemTitleInput').value = 'Nasalux Magnetic Nasal Strips (30 Pack)';
    el('itemQtyInput').value = '1';
    el('itemPriceInput').value = '799';
    el('amountInrInput').value = '799';
  } else {
    el('customerNameInput').value = 'Priya Nair';
    el('phoneInput').value = '+919811223344';
    el('paymentMethodSelect').value = 'PREPAID';
    el('itemTitleInput').value = 'Nasalux Sleep Starter Kit';
    el('itemQtyInput').value = '2';
    el('itemPriceInput').value = '649';
    el('amountInrInput').value = '1298';
  }
}

async function handleCreateOrderSubmit(ev) {
  ev.preventDefault();
  const errBox = el('createOrderError');
  errBox.classList.add('hidden');
  errBox.textContent = '';

  const customerName = el('customerNameInput').value.trim();
  const phone = el('phoneInput').value.trim();
  const paymentMethod = el('paymentMethodSelect').value;
  const orderNumber = el('orderNumberInput').value.trim();
  const whatsappOptIn = el('whatsappOptInCheckbox').checked;
  const title = el('itemTitleInput').value.trim();
  const qty = Number(el('itemQtyInput').value);
  const priceInr = Number(el('itemPriceInput').value);
  const amountInr = Number(el('amountInrInput').value);

  const payload = {
    customerName,
    phone,
    whatsappOptIn,
    paymentMethod,
    amountInr,
    items: [{ title, qty, priceInr }],
  };
  if (orderNumber) {
    payload.orderNumber = orderNumber;
  }

  const submitBtn = el('submitOrderBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Creating…';

  try {
    const res = await apiFetch('/api/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    const msg = res.message
      ? `Created ${res.order.orderNumber} with a simulated WhatsApp prompt.`
      : `Created ${res.order.orderNumber} ON_HOLD (no WhatsApp sent; owner alert created).`;
    showToast(msg, res.message ? 'ok' : 'warn');
    el('orderNumberInput').value = '';
    el('createOrderSection').close();
    state.query = '';
    el('searchInput').value = '';
    el('clearSearchBtn').classList.add('hidden');

    if (res.order.needsAction) {
      state.queue = 'needs_action';
    } else if (state.queue !== 'awaiting' && state.queue !== 'all') {
      state.queue = 'awaiting';
    }
    await Promise.all([refreshWorkspace({ orderId: null }), selectOrder(res.order.id)]);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Create order & simulate WhatsApp';
  }
}

let inboxRequest = 0;
let inboxSnapshot = '';
let assigningReply = false;

function inboxRow(item) {
  const select = h('select', { 'aria-label': 'Choose order for ' + item.phone, required: true },
    h('option', { value: '' }, item.orders.length ? 'Select an order' : 'No eligible orders'),
    item.orders.map(order => h('option', { value: order.id },
      [order.orderNumber, order.customerName, formatInr(order.amountInr), formatIst(order.createdAt),
        order.status.replaceAll('_', ' ')].join(' · '))));
  select.disabled = !item.orders.length;
  const assign = h('button', {type:'submit', className:'btn btn-primary btn-sm', disabled:true}, 'Assign to order');
  select.addEventListener('change', () => { assign.disabled = !select.value; });
  const row = h('form', {className:'inbox-row', dataset:{inboxId:item.id}},
    h('div', {}, h('strong', {}, item.phone), h('time', {}, formatIst(item.receivedAt)), h('p', {}, item.body)),
    select, assign);
  row.addEventListener('submit', async event => {
    event.preventDefault();
    if (!select.value || assigningReply) return;
    assigningReply = true;
    select.disabled = assign.disabled = true;
    try {
      const result = await apiFetch('/api/whatsapp-inbox/' + encodeURIComponent(item.id) + '/assign', {
        method:'POST', body:JSON.stringify({orderId:select.value}),
      });
      row.remove();
      await refreshWorkspace({orderId:null});
      await selectOrder(result.order.id);
      showToast('Message assigned to ' + result.order.orderNumber + '.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
      if (err.status === 409) await loadReplyInbox();
    } finally {
      assigningReply = false;
      select.disabled = assign.disabled = false;
    }
  });
  return row;
}

async function loadReplyInbox() {
  const request = ++inboxRequest;
  const list = el('inboxItems');
  try {
    const {items} = await apiFetch('/api/whatsapp-inbox');
    if (request !== inboxRequest || !state.auth.authenticated) return;
    el('inboxCount').textContent = items.length + ' unassigned';
    el('replyInbox').classList.toggle('pending', items.length > 0);
    const snapshot = JSON.stringify(items);
    if (snapshot === inboxSnapshot) return;
    inboxSnapshot = snapshot;
    const selections = new Map(Array.from(list.querySelectorAll('form'), form =>
      [form.dataset.inboxId, form.querySelector('select').value]));
    list.replaceChildren(...items.map(item => {
      const row = inboxRow(item);
      const value = selections.get(item.id);
      if (value && item.orders.some(o => o.id === value)) {
        row.querySelector('select').value = value;
        row.querySelector('button').disabled = false;
      }
      return row;
    }));
    if (!items.length) list.append(h('p', {className:'hint-text'}, 'No messages waiting for an order.'));
  } catch {
    if (request === inboxRequest) el('inboxCount').textContent = 'Refresh needed';
  }
}

async function refreshWorkspace({ orderId = state.selectedOrderId } = {}) {
  await loadReplyInbox();
  await Promise.all([
    loadOrders(),
    loadAlertsAndMailbox(),
    loadDemoClock(),
    loadHermesSetting(),
    loadPerfDiagnostics(),
  ]);
  if (orderId) {
    await loadOrderDetail(orderId);
  }
}

function renderRealtimeStatus() {
  const pill = el('realtimePill');
  const dot = el('realtimeDot');
  const text = el('realtimeText');
  const info = el('realtimeSettingsInfo');
  const status = state.realtime.status;

  if (pill && dot && text) {
    pill.classList.remove('live', 'reconnecting');
    if (status === 'live') {
      pill.classList.add('live');
      dot.className = 'status-dot ok';
      text.textContent = 'Live';
    } else if (status === 'reconnecting') {
      pill.classList.add('reconnecting');
      dot.className = 'status-dot warn';
      text.textContent = 'Reconnecting';
    } else if (status === 'polling') {
      pill.classList.add('reconnecting');
      dot.className = 'status-dot warn';
      text.textContent = 'Polling';
    } else {
      dot.className = 'status-dot';
      text.textContent = 'Connecting';
    }
  }
  if (info) {
    info.textContent = `Stream: ${status.toUpperCase()}${state.realtime.lastEventId ? ` (event #${state.realtime.lastEventId})` : ''}`;
  }
}

function renderPerfDiagnostics(perf) {
  if (!perf) return;
  state.diagnostics = perf;

  const badge = el('perfSummaryBadge');
  const updated = el('perfUpdatedAt');
  const grid = el('perfGrid');
  const tracesBox = el('perfRecentTraces');
  if (!grid || !tracesBox) return;

  const q = perf.queue || {};
  const m = perf.messages || {};
  const l = perf.latency || {};
  const r = perf.realtime || {};

  if (badge) {
    badge.textContent = `${q.mode || 'local'} · ${q.health || 'ok'} · poll ${formatMs(q.currentIntervalMs)} · p50 local ${formatMs(l.p50LocalProcessingMs)}`;
  }
  if (updated) {
    updated.textContent = `Updated ${formatIst(perf.serverTimeUtc || new Date().toISOString())}`;
  }

  grid.replaceChildren(
    h(
      'div',
      { className: 'perf-card-box' },
      h('div', { className: 'perf-card-title' }, 'SSE & Realtime'),
      h(
        'dl',
        { className: 'meta-dl' },
        h('div', {}, h('dt', {}, 'Transport'), h('dd', { className: 'mono' }, r.transport || 'sse')),
        h('div', {}, h('dt', {}, 'Connected Clients'), h('dd', { className: 'mono' }, String(r.connectedClients ?? 0))),
        h('div', {}, h('dt', {}, 'Last Event ID'), h('dd', { className: 'mono' }, String(r.lastEventId ?? 0)))
      )
    ),
    h(
      'div',
      { className: 'perf-card-box' },
      h('div', { className: 'perf-card-title' }, 'Queue Health'),
      h(
        'dl',
        { className: 'meta-dl' },
        h('div', {}, h('dt', {}, 'Mode / State'), h('dd', { className: 'mono' }, `${q.mode || 'local'} (${q.activityMode || q.health || 'ok'})`)),
        h('div', {}, h('dt', {}, 'Poll Interval'), h('dd', { className: 'mono' }, formatMs(q.currentIntervalMs))),
        h('div', {}, h('dt', {}, 'Pulls (Empty)'), h('dd', { className: 'mono' }, `${q.totalPullRequests ?? 0} (${q.emptyPullRequests ?? 0})`)),
        h('div', {}, h('dt', {}, 'Last Poll'), h('dd', { className: 'mono' }, formatIst(q.lastPollAt))),
        h('div', {}, h('dt', {}, 'Errors'), h('dd', { className: 'mono' }, q.consecutiveErrors ? `${q.consecutiveErrors}: ${q.lastError || ''}` : '0'))
      )
    ),
    h(
      'div',
      { className: 'perf-card-box' },
      h('div', { className: 'perf-card-title' }, 'Outbound & Latency'),
      h(
        'dl',
        { className: 'meta-dl' },
        h('div', {}, h('dt', {}, 'Pending / Failed'), h('dd', { className: 'mono' }, `${m.pendingCount ?? 0} / ${m.failedCount ?? 0}`)),
        h('div', {}, h('dt', {}, 'Local p50 / p95'), h('dd', { className: 'mono' }, `${formatMs(l.p50LocalProcessingMs)} / ${formatMs(l.p95LocalProcessingMs)}`)),
        h('div', {}, h('dt', {}, 'Meta RTT p50 / p95'), h('dd', { className: 'mono' }, `${formatMs(l.p50MetaApiRttMs)} / ${formatMs(l.p95MetaApiRttMs)}`)),
        h('div', {}, h('dt', {}, 'Ext Delivery Avg'), h('dd', { className: 'mono' }, formatMs(l.avgExternalDeliveryMs)))
      )
    )
  );

  tracesBox.replaceChildren();
  const recent = Array.isArray(l.recentTraces) ? l.recentTraces : [];
  if (recent.length > 0) {
    tracesBox.appendChild(h('div', { className: 'perf-card-title' }, `Recent Traces (${l.sampleCount ?? recent.length} samples)`));
    for (const tr of recent.slice(0, 6)) {
      const parts = [
        tr.queueWaitMs != null ? `queue=${formatMs(tr.queueWaitMs)}` : null,
        tr.metaRttMs != null ? `meta=${formatMs(tr.metaRttMs)}` : null,
        tr.edgeToLocalMs != null ? `edge→local=${formatMs(tr.edgeToLocalMs)}` : null,
        tr.externalDeliveryMs != null ? `ext=${formatMs(tr.externalDeliveryMs)}` : null,
        tr.totalLocalMs != null ? `total=${formatMs(tr.totalLocalMs)}` : null,
      ].filter(Boolean);
      tracesBox.appendChild(
        h(
          'div',
          { className: 'perf-trace-row' },
          h('strong', { className: 'mono' }, `${tr.traceType || tr.stage || tr.eventType || 'trace'}${tr.orderId ? ` · ${tr.orderId}` : ''}`),
          h('span', { className: 'mono muted-text' }, parts.join(' · ') || 'ok'),
          tr.createdAt ? h('span', { className: 'mono muted-text' }, formatIst(tr.createdAt)) : null
        )
      );
    }
  }
}

async function loadPerfDiagnostics() {
  try {
    const perf = await apiFetch('/api/diagnostics/perf');
    renderPerfDiagnostics(perf);
  } catch {
    const badge = el('perfSummaryBadge');
    if (badge && !state.diagnostics) badge.textContent = 'Unavailable';
  }
}

function stopFallbackPolling() {
  if (state.realtime.fallbackTimer) {
    clearInterval(state.realtime.fallbackTimer);
    state.realtime.fallbackTimer = null;
  }
}

function startFallbackPolling() {
  if (state.realtime.fallbackTimer) return;
  state.realtime.fallbackTimer = setInterval(async () => {
    if (!state.auth.authenticated || document.hidden) return;
    if (!assigningReply && !el('detailPane').open) {
      await Promise.all([loadReplyInbox(), loadOrders()]);
    }
    if (state.detail && el('detailPane').open && !sendingReply && !decidingChat && state.selectedOrderId) {
      await loadOrderDetail(state.selectedOrderId, true);
    }
  }, 15000);
}

function scheduleResync() {
  if (state.realtime.resyncTimer) return;
  state.realtime.resyncTimer = setTimeout(async () => {
    state.realtime.resyncTimer = null;
    if (!state.auth.authenticated) return;
    await refreshWorkspace({ orderId: state.selectedOrderId });
  }, 250);
}

function disconnectRealtime() {
  stopFallbackPolling();
  if (state.realtime.resyncTimer) {
    clearTimeout(state.realtime.resyncTimer);
    state.realtime.resyncTimer = null;
  }
  if (state.realtime.source) {
    state.realtime.source.close();
    state.realtime.source = null;
  }
  state.realtime.status = 'connecting';
  renderRealtimeStatus();
}

function handleSseEvent(type, ev) {
  if (ev.lastEventId) {
    const parsed = Number(ev.lastEventId);
    if (Number.isFinite(parsed) && parsed > state.realtime.lastEventId) {
      state.realtime.lastEventId = parsed;
    }
  }
  let payload = null;
  try {
    payload = ev.data ? JSON.parse(ev.data) : null;
  } catch {
    payload = null;
  }

  if (type === 'connected') {
    state.realtime.status = 'live';
    state.realtime.errorCount = 0;
    stopFallbackPolling();
    renderRealtimeStatus();
    return;
  }

  if (type === 'resync') {
    scheduleResync();
    return;
  }

  if (type === 'order.updated' && payload && payload.order) {
    const updatedOrder = payload.order;
    upsertOrderInList(updatedOrder);
    if (state.selectedOrderId === updatedOrder.id && state.detail) {
      state.detail.order = updatedOrder;
      renderDetail(state.detail);
    }
    loadOrders();
    return;
  }

  if ((type === 'message.created' || type === 'message.status') && payload && payload.message) {
    const { orderId, message, clientRequestId } = payload;
    if (state.selectedOrderId === orderId && state.detail) {
      const msgs = state.detail.messages || (state.detail.messages = []);
      const idx = msgs.findIndex(m => m.id === message.id);
      if (idx >= 0) msgs[idx] = message;
      else msgs.push(message);

      upsertWhatsAppMessage(state.detail.order, message, clientRequestId || null);
      renderReminders(state.detail.order, msgs);
      if (message.hermesAnalysis) {
        renderHermesAssistant(state.detail.order, msgs);
      }
      el('detailDeliveryRead').textContent =
        `${message.deliveryStatus || 'NONE'} · ${message.readStatusText || 'N/A'}`;
      if (type === 'message.created' && message.direction === 'INBOUND') {
        loadOrderDetail(orderId, true);
      }
    }
    if (expandedCard && expandedCard.dataset.id === String(orderId)) {
      const targetCard = expandedCard;
      apiFetch('/api/orders/' + encodeURIComponent(orderId))
        .then((fresh) => {
          if (expandedCard === targetCard && fresh && fresh.order) {
            const content = targetCard.nextElementSibling?.firstElementChild;
            if (content) content.replaceChildren(renderInlineOrder(fresh));
          }
        })
        .catch(() => {});
    }
    return;
  }

  if (type === 'inbox.updated') {
    if (payload && typeof payload.pendingCount === 'number') {
      el('inboxCount').textContent = `${payload.pendingCount} unassigned`;
      el('replyInbox').classList.toggle('pending', payload.pendingCount > 0);
    }
    loadReplyInbox();
    return;
  }

  if ((type === 'alert.created' || type === 'alert.resolved') && payload) {
    if (typeof payload.openCount === 'number') {
      state.openAlertsCount = payload.openCount;
      el('openAlertsBadge').textContent = String(payload.openCount);
    }
    if (!el('alertsMailboxModal').classList.contains('hidden')) {
      loadAlertsAndMailbox();
    }
    return;
  }

  if (type === 'diagnostics.updated' && payload) {
    const merged = {
      ...(state.diagnostics || {}),
      serverTimeUtc: new Date().toISOString(),
      queue: payload.queue || state.diagnostics?.queue,
      messages: payload.messages || state.diagnostics?.messages,
      latency: {
        ...(state.diagnostics?.latency || {}),
        ...(payload.latency || {}),
      },
    };
    renderPerfDiagnostics(merged);
  }
}

function connectRealtime() {
  if (state.auth.authRequired && !state.auth.authenticated) return;
  if (typeof EventSource === 'undefined') {
    state.realtime.status = 'polling';
    renderRealtimeStatus();
    startFallbackPolling();
    return;
  }
  if (state.realtime.source && state.realtime.source.readyState !== EventSource.CLOSED) {
    return;
  }

  const sinceSuffix = state.realtime.lastEventId
    ? `?sinceId=${encodeURIComponent(state.realtime.lastEventId)}`
    : '';
  const source = new EventSource(`/api/events${sinceSuffix}`);
  state.realtime.source = source;
  state.realtime.status = 'connecting';
  renderRealtimeStatus();

  source.onopen = () => {
    state.realtime.status = 'live';
    state.realtime.errorCount = 0;
    stopFallbackPolling();
    renderRealtimeStatus();
  };

  source.onerror = () => {
    state.realtime.errorCount += 1;
    state.realtime.status = state.realtime.errorCount >= 2 ? 'polling' : 'reconnecting';
    renderRealtimeStatus();
    startFallbackPolling();
  };

  const eventTypes = [
    'connected',
    'resync',
    'order.updated',
    'message.created',
    'message.status',
    'inbox.updated',
    'alert.created',
    'alert.resolved',
    'diagnostics.updated',
  ];
  for (const type of eventTypes) {
    source.addEventListener(type, (ev) => handleSseEvent(type, ev));
  }
}

function bindEvents() {
  el('toggleSimDrawerBtn').addEventListener('click', () => {
    const isHidden = el('simulatorPanel').classList.contains('hidden');
    setSimulatorDrawerOpen(isHidden);
  });

  const createPane = el('createOrderSection');
  el('toggleCreateBtn').addEventListener('click', () => {
    createPane.showModal();
    createPane.scrollTop = 0;
  });
  el('closeCreateBtn').addEventListener('click', () => createPane.close());
  createPane.addEventListener('click', event => {
    if (event.target === createPane && event.clientX < createPane.getBoundingClientRect().left) createPane.close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open], .modal-backdrop:not(.hidden)') &&
        !el('simulatorPanel').classList.contains('hidden')) {
      setSimulatorDrawerOpen(false);
      el('toggleSimDrawerBtn').focus();
    }
  });

  el('presetCodBtn').addEventListener('click', () => applyPreset('COD'));
  el('presetPrepaidBtn').addEventListener('click', () => applyPreset('PREPAID'));

  el('itemQtyInput').addEventListener('input', syncAmountFromLineItem);
  el('itemPriceInput').addEventListener('input', syncAmountFromLineItem);
  el('amountInrInput').addEventListener('input', () => {
    state.amountManuallyEdited = true;
  });

  el('createOrderForm').addEventListener('submit', handleCreateOrderSubmit);

  document.querySelector('.queue-bar').addEventListener('click', (ev) => {
    const tab = ev.target.closest('.queue-tab');
    if (!tab) return;
    collapseOrder();
    state.queue = tab.dataset.queue === state.queue ? 'all' : tab.dataset.queue;
    renderQueueTabs();
    loadOrders();
  });

  let searchTimer = null;
  const searchInput = el('searchInput');
  const clearBtn = el('clearSearchBtn');

  searchInput.addEventListener('input', () => {
    collapseOrder();
    state.query = searchInput.value;
    clearBtn.classList.toggle('hidden', !state.query);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      loadOrders();
    }, 200);
  });

  clearBtn.addEventListener('click', () => {
    collapseOrder();
    searchInput.value = '';
    state.query = '';
    clearBtn.classList.add('hidden');
    loadOrders();
  });

  el('refreshBtn').addEventListener('click', () => refreshWorkspace());

  const pane = el('detailPane');
  pane.addEventListener('click', event => {
    if (event.target === pane && event.clientX < pane.getBoundingClientRect().left) pane.close();
  });
  pane.addEventListener('close', () => {
    if (pane.open) return;
    const id = state.selectedOrderId;
    state.selectedOrderId = null;
    state.detail = null;
    detailRequest++;
    document.body.append(el('toastContainer'));
    const row = Array.from(el('orderList').children).find(node => node.dataset.id === String(id));
    const trigger = row === expandedCard && row?.nextElementSibling.querySelector('.full-details');
    (trigger || row || searchInput).focus({ preventScroll: true });
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('.settings')) document.querySelector('.settings').open = false;
  });
  el('backToListBtn').addEventListener('click', () => {
    el('detailPane').close();
  });

  el('ownerReplyForm').addEventListener('submit', handleOwnerReplySubmit);
  for (const button of el('chatButtons').querySelectorAll('button')) {
    button.addEventListener('click', () => previewDecision(button.dataset.decision));
  }
  el('chatApply').addEventListener('click', applyDecision);
  el('chatBack').addEventListener('click', () => {
    if (decidingChat || !state.detail) return;
    pendingDecision = null;
    renderReplyControls(state.detail);
  });
  el('hermesToggleBtn').addEventListener('click', toggleHermes);
  el('copyHermesDraftBtn').addEventListener('click', () => {
    const draft = el('hermesDraftText').textContent || '';
    const replyInput = el('ownerReplyInput');
    replyInput.value = draft;
    replyInput.focus();
    showToast('Draft copied to Reply box — review and click Send Reply.', 'ok');
  });
  el('phoneConfirmForm').addEventListener('submit', handlePhoneConfirmSubmit);
  el('resolveActionForm').addEventListener('submit', handleResolveActionSubmit);
  el('toggleRemindersBtn').addEventListener('click', handleToggleReminders);

  el('waReplyForm').addEventListener('submit', handleCustomerReplySubmit);
  el('cancelOrderBtn').addEventListener('click', handleCancelOrder);

  // Demo Clock buttons
  for (const btn of document.querySelectorAll('.demo-advance-btn')) {
    btn.addEventListener('click', () => advanceDemoClock(Number(btn.dataset.hours)));
  }
  el('resetClockBtn').addEventListener('click', resetDemoClock);
  el('runTickBtn').addEventListener('click', runSchedulerTick);

  el('loginForm').addEventListener('submit', handleLoginSubmit);
  el('logoutBtn').addEventListener('click', handleLogout);
  el('backupDbBtn').addEventListener('click', handleBackupDb);
  el('refreshPerfBtn').addEventListener('click', loadPerfDiagnostics);
  el('perfDiagnosticsFoldout').addEventListener('toggle', () => {
    if (el('perfDiagnosticsFoldout').open) loadPerfDiagnostics();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (!state.auth.authRequired || state.auth.authenticated)) {
      if (state.realtime.status !== 'live') {
        connectRealtime();
        refreshWorkspace({ orderId: state.selectedOrderId });
      }
    }
  });
  window.addEventListener('pagehide', disconnectRealtime);
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted && (!state.auth.authRequired || state.auth.authenticated)) {
      connectRealtime();
      refreshWorkspace({ orderId: state.selectedOrderId });
    }
  });

  // Alerts & Mailbox modal
  el('openAlertsBtn').addEventListener('click', () => openAlertsModal('alerts'));
  el('closeAlertsModalBtn').addEventListener('click', closeAlertsModal);
  el('refreshAlertsMailboxBtn').addEventListener('click', loadAlertsAndMailbox);
  el('clearMailboxBtn').addEventListener('click', clearMailbox);
  el('alertsMailboxModal').addEventListener('click', (ev) => {
    if (ev.target === el('alertsMailboxModal')) {
      closeAlertsModal();
    }
  });
  for (const btn of document.querySelectorAll('.modal-tab')) {
    btn.addEventListener('click', () => switchModalTab(btn.dataset.panel));
  }
}

async function loadDashboardData() {
  connectRealtime();
  await Promise.all([
    loadReplyInbox(),
    loadHealth(),
    loadIntegrationsStatus(),
    loadHermesSetting(),
    loadDemoClock(),
    loadOrders(),
    loadAlertsAndMailbox(),
    loadPerfDiagnostics(),
  ]);

  const urlOrderId = new URLSearchParams(window.location.search).get('orderId');
  if (urlOrderId) {
    const parsedId = Number(urlOrderId);
    await selectOrder(Number.isFinite(parsedId) ? parsedId : urlOrderId);
  }
}

async function init() {
  updateIstClock();
  setInterval(updateIstClock, 1000);
  renderRealtimeStatus();
  bindEvents();

  await loadHealth();
  const session = await checkAuthSession();
  if (!session.authRequired || session.authenticated) {
    await loadDashboardData();
  }
}

init();
