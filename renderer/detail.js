// detail.js —— NewAPI 数据看板（消耗明细页）
// 仅通过 preload 暴露的 window.api 访问主进程，不直接 require Node/Electron。
const $ = (id) => document.getElementById(id);

// 时间范围定义（与 lib/newapi-view.js 的 RANGES 对应；渲染层无法 require，故本地映射）
const RANGES = {
  '24h': { label: '今日', interval: 'hour' },
  '7d': { label: '7 天', interval: 'day' },
  '30d': { label: '30 天', interval: 'day' },
};
const RANGE_BUTTONS = [
  ['rangeToday', '24h'],
  ['range7d', '7d'],
  ['range30d', '30d'],
];

// ─── 页面状态 ───
const state = {
  range: '7d',          // 当前时间范围：24h / 7d / 30d
  tab: 'dashboard',     // 当前标签：dashboard / logs / quota
  sortKey: 'tokens',    // 模型表排序键
  sortAsc: false,       // 排序方向
  view: null,           // buildView 产出的看板对象
  user: null,           // newapi:status 返回的用户信息
  logs: null,           // 日志分页结果
  logsLoaded: false,    // 日志是否已加载（首次切到日志标签才拉取）
  logsLoading: false,
  logPage: 1,
  logPageSize: 50,
  logFilterModel: '',   // 服务端模型过滤（/api/log/ 的 model_name）
  logSortKey: 'ts',     // 日志表排序键：ts / model / tokens
  logSortDir: 'desc',   // 日志表排序方向：asc / desc
  hoverIndex: -1,       // 趋势图悬停桶下标
  refreshing: false,
  lastDashboardAt: 0,   // 上次看板数据时间，用于防抖重复请求
  lastRequestAt: 0,     // 上次发起看板请求的时间，用于忽略 detail-update 回声
  dashboardStale: false, // 在额度标签期间看板数据可能过期，切回时补拉
  quota: null,          // 最近一次拿到的 Ollama 额度快照
  quotaError: null,     // 额度错误码（NO_KEY / KEY_INVALID / FAILED）
  quotaAt: 0,           // 上次渲染额度的时间
  quotaRefreshing: false,
  booted: false,        // init 是否已跑完（用于延后应用托盘传来的初始标签）
  newapiFootNote: '',   // NewAPI 侧页脚文本（额度标签会临时改写页脚，切回时恢复）
};

// 标签决策层（renderer/detail-tabs.js，纯函数；缺失时退回单标签行为）
const DT = window.DetailTabs || {
  normalizeTab: (t) => (t === 'logs' || t === 'quota' ? t : 'dashboard'),
  planTabChange: (t) => ({
    tab: t === 'logs' || t === 'quota' ? t : 'dashboard',
    panels: { dashboard: t !== 'logs' && t !== 'quota', logs: t === 'logs', quota: t === 'quota' },
    drawChart: t !== 'logs' && t !== 'quota',
    loadLogs: false,
    refreshQuota: t === 'quota',
    rangeEnabled: t !== 'quota',
    reloadDashboard: false,
  }),
  planRangeChange: (t) => ({ reloadDashboard: t !== 'quota', reloadLogs: t === 'logs', markStale: t === 'quota' }),
  planReload: (t, loaded) => ({ reloadDashboard: t !== 'quota', reloadLogs: t === 'logs' && !!loaded, markStale: t === 'quota' }),
  planTick: (t, loaded) => ({ reloadDashboard: t !== 'quota', reloadLogs: t === 'logs' && !!loaded, syncQuota: t === 'quota' }),
};

// 托盘「详情」打开时携带的初始标签：
//   URL 查询参数（新窗口，不依赖 IPC 时序）+ IPC 推送（窗口已存在时切换）
let initialTab = DT.normalizeTab((() => {
  try {
    return new URLSearchParams(window.location.search).get('tab') || '';
  } catch (_) {
    return '';
  }
})());
// 用户在启动完成前手动点过标签：此时不要再被初始标签覆盖
let tabTouched = false;

// ─── 状态徽章 ───
function setStatus(text, kind) {
  const badge = $('statusBadge');
  const txt = $('statusText');
  if (badge) {
    badge.classList.remove('warn', 'error');
    if (kind === 'warn') badge.classList.add('warn');
    if (kind === 'error') badge.classList.add('error');
  }
  if (txt) txt.textContent = text;
}

// ─── 格式化工具 ───
// 数字压缩为 K / M / B
function fmtNum(n) {
  if (n == null || isNaN(Number(n))) return '–';
  const v = Number(n);
  const abs = Math.abs(v);
  if (abs >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
}

// 完整数字（千分位），用于 title 提示
function fmtFull(n) {
  const v = Number(n);
  if (!isFinite(v)) return '–';
  return v.toLocaleString('zh-CN');
}

// 耗时（秒）
function fmtSecs(v) {
  const n = Number(v);
  if (!isFinite(n) || n < 0) return '–';
  return n < 10 ? (Math.round(n * 10) / 10).toFixed(1) + 's' : Math.round(n) + 's';
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

// 本地 HH:mm:ss
function fmtClock(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '–';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtClockFromNow() {
  return fmtClock(Date.now());
}

// 横轴刻度：hour → HH:mm，day → MM-DD
function fmtBucketLabel(ms, interval) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  if (interval === 'day') return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 悬停角标：日期 + 小时
function fmtBucketFull(ms, interval) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '–';
  const date = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (interval === 'day') return date;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 所有插入 DOM 的用户字符串都必须经过转义
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

// ─── 总览卡 ───
function setCard(id, value, fullValue) {
  const el = $(id);
  if (!el) return;
  el.textContent = value == null ? '–' : String(value);
  if (fullValue != null) el.title = fullValue;
}

function renderSummary(summary) {
  const s = summary || {};
  setCard('sumTokens', fmtNum(s.tokens), fmtFull(s.tokens));
  setCard('sumRequests', fmtNum(s.requests), fmtFull(s.requests));
  setCard('sumCacheRead', fmtNum(s.cacheRead), fmtFull(s.cacheRead));
  setCard('sumRpm', fmtNum(s.rpm), fmtFull(s.rpm));
  setCard('sumTpm', fmtNum(s.tpm), fmtFull(s.tpm));
}

// 剩余额度卡：NewAPI 的 user.quota 即「剩余额度」（钱包页口径，总额度=已用+剩余），
// 按 500000 quota = $1 换算；0 / -1 显示「不限」
function renderRemaining(user) {
  const el = $('sumRemaining');
  if (!el) return;
  const fmt = window.QuotaFormat;
  if (!fmt) {
    el.textContent = '–';
    return;
  }
  const r = fmt.formatRemaining(user && user.quota, user && user.usedQuota);
  el.textContent = r.text;
  el.title = r.title;
}

// ─── Ollama 额度（与托盘弹窗同源，渲染口径对齐 renderer/popup.js）───
let quotaTick = null;

function setQuotaStatus(text, kind) {
  const badge = $('qStatusBadge');
  const txt = $('qStatusText');
  if (badge) {
    badge.classList.remove('warn', 'error');
    if (kind === 'warn') badge.classList.add('warn');
    if (kind === 'error') badge.classList.add('error');
  }
  if (txt) txt.textContent = text;
}

// 倒计时：d h m，与弹窗一致（不足 1 分钟显示「已可重置」）
function fmtRemain(ms) {
  if (ms <= 0) return '已可重置';
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (d >= 1) return `${d}d${h}h${m}m`;
  if (h >= 1) return `${h}h${m}m`;
  return `${m}m`;
}

function quotaResetText(iso) {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!isFinite(t)) return '--';
  return fmtRemain(t - Date.now());
}

function renderQuotaResetText() {
  const q = state.quota;
  if (!q || (q.mode === 'credit' && q.monthly)) return;
  const a = $('qReset5h');
  const b = $('qResetWeek');
  if (a) a.textContent = quotaResetText(q.five_hour && q.five_hour.reset_at);
  if (b) b.textContent = quotaResetText(q.weekly && q.weekly.reset_at);
}

function startQuotaTick() {
  stopQuotaTick();
  renderQuotaResetText();
  quotaTick = setInterval(renderQuotaResetText, 1000);
}

function stopQuotaTick() {
  if (quotaTick) clearInterval(quotaTick);
  quotaTick = null;
}

// 渲染额度卡：结构对齐 popup.js（session-weekly 与 credit 两种模式）
function renderQuota(d) {
  if (!d) return;
  state.quota = d;
  state.quotaError = null;
  state.quotaAt = Date.now();

  const credit = d.mode === 'credit' && !!d.monthly;
  const p5 = $('qPct5h');
  const pw = $('qPctWeek');
  const f5 = $('qFill5h');
  const fw = $('qFillWeek');
  const hero = $('qHeroNum');
  const label = $('qHeroLabel');
  const plan = $('qPlanLabel');
  const row5 = $('qRow5h');
  const rowW = $('qRowWeek');
  const row5r = $('qRow5hReset');
  const rowWr = $('qRowWeekReset');

  if (credit) {
    const used = Number(d.monthly.used_pct) || 0;
    const bal = d.monthly.balance_usd;
    const allow = d.monthly.allowance_usd;
    if (hero) hero.textContent = String(used);
    if (label) label.textContent = '本期已用';
    if (plan) { plan.textContent = ''; plan.style.display = 'none'; }
    if ($('qLabel5h')) $('qLabel5h').textContent = '本期已用';
    if (p5) p5.textContent = `${used}%`;
    if (f5) f5.style.width = `${used}%`;
    if ($('qReset5h')) $('qReset5h').textContent = d.monthly.reset_at ? `重置 ${fmtResetDate(d.monthly.reset_at)}` : '--';
    if ($('qReset5hSuffix')) $('qReset5hSuffix').textContent = '';
    if ($('qLabelWeek')) $('qLabelWeek').textContent = '剩余';
    if (pw) {
      pw.textContent = bal != null && allow != null ? `$${bal.toFixed(2)} / $${allow.toFixed(2)}`
        : bal != null ? `$${bal.toFixed(2)}` : '';
      pw.classList.remove('warn');
    }
    if (fw) fw.style.width = allow > 0 && bal != null
      ? `${Math.min(100, Math.max(0, Math.round((bal / allow) * 100)))}%` : '0%';
    if ($('qResetWeek')) $('qResetWeek').parentElement.style.visibility = 'hidden';
    if (row5) row5.textContent = `${used}%`;
    if (rowW) rowW.textContent = bal != null ? `$${bal.toFixed(2)}` : '–';
    if (row5r) row5r.textContent = d.monthly.reset_at ? fmtResetDate(d.monthly.reset_at) : '–';
    if (rowWr) rowWr.textContent = allow != null ? `/ $${allow.toFixed(2)}` : '–';
    setQuotaStatus(used >= 90 ? '即将用尽' : used >= 70 ? '紧张' : '正常',
      used >= 70 ? 'warn' : '');
  } else {
    const five = d.five_hour || {};
    const week = d.weekly || {};
    const pct5 = Number(five.used_pct) || 0;
    const pctW = Number(week.used_pct) || 0;
    const planName = String(d.plan || '').trim();
    if (hero) hero.textContent = String(pct5);
    if (label) label.textContent = planName ? '5h 已用 ·' : '5h 已用';
    if (plan) {
      plan.textContent = planName;
      plan.style.display = planName ? '' : 'none';
    }
    if ($('qLabel5h')) $('qLabel5h').textContent = '5h';
    if ($('qLabelWeek')) $('qLabelWeek').textContent = '每周';
    if (p5) p5.textContent = `${pct5}%`;
    if (f5) f5.style.width = `${pct5}%`;
    if (pw) {
      pw.textContent = `${pctW}%`;
      pw.classList.toggle('warn', pctW >= 70);
    }
    if (fw) fw.style.width = `${pctW}%`;
    if ($('qReset5hSuffix')) $('qReset5hSuffix').textContent = '后重置';
    if ($('qResetWeekSuffix')) $('qResetWeekSuffix').textContent = '后重置';
    if ($('qResetWeek')) $('qResetWeek').parentElement.style.visibility = '';
    if (row5) row5.textContent = `${pct5}%`;
    if (rowW) rowW.textContent = `${pctW}%`;
    if (row5r) row5r.textContent = `${Math.max(0, 100 - pct5)}% · ${quotaResetText(five.reset_at)}`;
    if (rowWr) rowWr.textContent = `${Math.max(0, 100 - pctW)}% · ${quotaResetText(week.reset_at)}`;
    const status = pctW >= 90 ? '即将用尽' : pctW >= 70 ? '紧张' : '正常';
    setQuotaStatus(status, pctW >= 70 ? 'warn' : '');
  }

  const req = typeof d.requests24h === 'number' ? d.requests24h : null;
  const reqEl = $('qReq24h');
  if (reqEl) reqEl.textContent = req != null ? `24h 请求 ${req}` : '';
  const upd = $('qUpdated');
  if (upd) {
    const at = new Date(d.updated_at);
    const time = isNaN(at.getTime()) ? '--' : `${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}`;
    upd.textContent = `更新于 ${time}`;
  }

  // 对照表里的 NewAPI 钱包行（额度标签不依赖看板是否加载过）
  const remain = $('qRowRemain');
  if (remain) {
    const fmt = window.QuotaFormat;
    if (state.user && fmt) {
      const r = fmt.formatRemaining(state.user.quota, state.user.usedQuota);
      remain.textContent = r.text;
      remain.title = r.title;
    } else {
      remain.textContent = '–';
    }
  }

  startQuotaTick();
}

function renderQuotaError(code) {
  state.quotaError = code == null ? 'FAILED' : String(code);
  state.quotaAt = Date.now();
  stopQuotaTick();
  if ($('qHeroNum')) $('qHeroNum').textContent = '–';
  if ($('qPlanLabel')) { $('qPlanLabel').textContent = ''; $('qPlanLabel').style.display = 'none'; }
  if ($('qHeroLabel')) $('qHeroLabel').textContent = '5h 已用';
  if ($('qLabel5h')) $('qLabel5h').textContent = '5h';
  if ($('qLabelWeek')) $('qLabelWeek').textContent = '每周';
  if ($('qPct5h')) $('qPct5h').textContent = '–';
  if ($('qPctWeek')) { $('qPctWeek').textContent = '–'; $('qPctWeek').classList.remove('warn'); }
  if ($('qFill5h')) $('qFill5h').style.width = '0%';
  if ($('qFillWeek')) $('qFillWeek').style.width = '0%';
  if ($('qReset5h')) $('qReset5h').textContent = '--';
  if ($('qResetWeek')) { $('qResetWeek').textContent = '--'; $('qResetWeek').parentElement.style.visibility = ''; }
  if ($('qReset5hSuffix')) $('qReset5hSuffix').textContent = '后重置';
  if ($('qResetWeekSuffix')) $('qResetWeekSuffix').textContent = '后重置';
  if ($('qRow5h')) $('qRow5h').textContent = '–';
  if ($('qRowWeek')) $('qRowWeek').textContent = '–';
  if ($('qRow5hReset')) $('qRow5hReset').textContent = '–';
  if ($('qRowWeekReset')) $('qRowWeekReset').textContent = '–';
  if ($('qReq24h')) $('qReq24h').textContent = '';

  const c = state.quotaError;
  if (c === 'NO_KEY') {
    setQuotaStatus('未配置 Key', 'warn');
    if ($('qUpdated')) $('qUpdated').textContent = '请先设置 API Key';
  } else if (c === 'KEY_INVALID') {
    setQuotaStatus('Key 无效或过期', 'error');
    if ($('qUpdated')) $('qUpdated').textContent = 'Key 无效或过期';
  } else {
    setQuotaStatus('获取失败', 'error');
    if ($('qUpdated')) $('qUpdated').textContent = `获取失败（${c}）`;
  }
}

// 读取主进程已有额度状态（quota:state 会等待在途刷新，不额外打网络）
async function syncQuota() {
  const api = window.api || {};
  if (typeof api.getState !== 'function') {
    renderQuotaError('NO_KEY');
    return;
  }
  try {
    const st = await api.getState();
    if (st && st.quota) renderQuota(st.quota);
    else renderQuotaError((st && st.error) || 'NO_KEY');
  } catch (e) {
    renderQuotaError((e && e.message) || 'FAILED');
  }
}

// 用户主动刷新：强制拉一次（跳过主进程退避），结果同时会经 quota-update 推送回来
async function onQuotaRefresh() {
  if (state.quotaRefreshing) return;
  const api = window.api || {};
  if (typeof api.refresh !== 'function') {
    renderQuotaError('NO_KEY');
    return;
  }
  state.quotaRefreshing = true;
  const btn = $('qRefreshBtn');
  if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
  try {
    const r = await api.refresh();
    if (r && r.quota) renderQuota(r.quota);
    else if (r && r.error) renderQuotaError(r.error);
    else await syncQuota();
  } catch (e) {
    renderQuotaError((e && e.message) || 'FAILED');
  } finally {
    state.quotaRefreshing = false;
    if (btn) { btn.disabled = false; btn.textContent = '刷新额度'; }
  }
}

function updateQuotaFootNote() {
  const note = $('footNote');
  if (!note) return;
  const at = state.quotaAt ? fmtClock(state.quotaAt) : '--';
  note.textContent = `数据源：Ollama /api/balance（与托盘弹窗同源）· 更新于 ${at}`;
}
// ─── 模型表 ───
function compareModels(a, b) {
  const key = state.sortKey;
  if (key === 'model') {
    const r = String(a.model || '').localeCompare(String(b.model || ''));
    return state.sortAsc ? r : -r;
  }
  const av = Number(a[key]) || 0;
  const bv = Number(b[key]) || 0;
  return state.sortAsc ? av - bv : bv - av;
}

function renderModels(models) {
  const tbody = $('modelRows');
  if (!tbody) return;
  const list = Array.isArray(models) ? models : [];
  const sorted = [...list].sort(compareModels);
  if (!sorted.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无数据</td></tr>';
    return;
  }
  tbody.innerHTML = sorted.map((m) => {
    const share = Number(m.share) || 0;
    const width = Math.max(0, Math.min(100, share));
    return `<tr>
      <td class="model-cell" title="${escapeHtml(m.model)}">${escapeHtml(m.model || '–')}</td>
      <td class="num" title="${escapeHtml(fmtFull(m.tokens))}">${fmtNum(m.tokens)}</td>
      <td class="num" title="${escapeHtml(fmtFull(m.requests))}">${fmtNum(m.requests)}</td>
      <td class="num" title="${escapeHtml(fmtFull(m.cacheRead))}">${fmtNum(m.cacheRead)}</td>
      <td class="bar-cell"><span class="ratio-track" style="display:inline-block;width:90px;height:8px;border-radius:999px;background:#f0eae8;overflow:hidden;vertical-align:middle"><span class="ratio-bar" style="width:${width.toFixed(1)}%;vertical-align:top"></span></span><span class="share-num">${share.toFixed(1)}%</span></td>
    </tr>`;
  }).join('');
}

function syncSortHeaders() {
  document.querySelectorAll('#modelTable thead th').forEach((th) => {
    const key = th.dataset.key;
    const on = !!key && key === state.sortKey;
    th.classList.toggle('sorted', on);
    th.classList.toggle('sorted-asc', on && state.sortAsc);
    th.classList.toggle('sorted-desc', on && !state.sortAsc);
    if (on) th.setAttribute('aria-sort', state.sortAsc ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  });
}

function onSortClick(key) {
  if (!key) return;
  if (state.sortKey === key) {
    state.sortAsc = !state.sortAsc;
  } else {
    state.sortKey = key;
    state.sortAsc = key === 'model'; // 文本默认升序，数值默认降序
  }
  syncSortHeaders();
  if (state.view) renderModels(state.view.models);
}

// ─── 趋势图（原生 Canvas 2D，双轴：柱=token，线=请求数）───
let chartGeo = null;   // { left, plotW, slot, n, interval, buckets }
let tipEl = null;
let rafId = 0;

function scheduleDraw() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    drawChart();
  });
}

function ensureTip() {
  if (tipEl && document.body.contains(tipEl)) return tipEl;
  tipEl = document.createElement('div');
  tipEl.className = 'chart-tip';
  tipEl.style.cssText = [
    'position:fixed', 'z-index:20', 'pointer-events:none', 'display:none',
    'padding:5px 9px', 'border-radius:8px', 'background:rgba(42,31,31,0.92)',
    'color:#fff', 'font-size:11px', 'line-height:1.5', 'white-space:nowrap',
    'box-shadow:0 4px 14px rgba(0,0,0,0.18)',
  ].join(';');
  document.body.appendChild(tipEl);
  return tipEl;
}

function showTip(clientX, clientY, text) {
  const el = ensureTip();
  el.textContent = text;
  el.style.display = 'block';
  const pad = 12;
  const rect = el.getBoundingClientRect();
  let x = clientX + pad;
  let y = clientY + pad;
  if (x + rect.width > window.innerWidth - 4) x = clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 4) y = clientY - rect.height - pad;
  el.style.left = Math.max(4, x) + 'px';
  el.style.top = Math.max(4, y) + 'px';
}

function hideTip() {
  if (tipEl) tipEl.style.display = 'none';
}

function clearHover() {
  if (state.hoverIndex === -1) return;
  state.hoverIndex = -1;
  hideTip();
  drawChart();
}

function drawChart() {
  const canvas = $('trendChart');
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, canvas.clientWidth || (canvas.parentElement && canvas.parentElement.clientWidth) || 800);
  const h = Math.max(1, canvas.clientHeight || 220);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.font = '11px "PingFang SC", "Segoe UI", system-ui, sans-serif';

  const view = state.view;
  const buckets = view && Array.isArray(view.buckets) ? view.buckets : [];
  const interval = (view && view.interval) || RANGES[state.range].interval;
  const pad = { l: 54, r: 54, t: 16, b: 26 };
  const plotW = Math.max(1, w - pad.l - pad.r);
  const plotH = Math.max(1, h - pad.t - pad.b);

  if (!buckets.length) {
    chartGeo = null;
    ctx.fillStyle = '#b8b0b0';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('暂无数据', w / 2, h / 2);
    ctx.textBaseline = 'alphabetic';
    return;
  }

  const n = buckets.length;
  const slot = plotW / n;
  let maxTok = 0;
  let maxReq = 0;
  for (const b of buckets) {
    if ((b.tokens || 0) > maxTok) maxTok = b.tokens || 0;
    if ((b.requests || 0) > maxReq) maxReq = b.requests || 0;
  }
  if (!(maxTok > 0)) maxTok = 1;
  if (!(maxReq > 0)) maxReq = 1;

  // 网格线 + 左右双轴刻度
  const steps = 4;
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= steps; i++) {
    const y = pad.t + (plotH / steps) * i;
    ctx.strokeStyle = '#f0eae8';
    ctx.beginPath();
    ctx.moveTo(pad.l, y + 0.5);
    ctx.lineTo(pad.l + plotW, y + 0.5);
    ctx.stroke();
    const ratio = 1 - i / steps;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#b8b0b0';
    ctx.fillText(fmtNum(maxTok * ratio), pad.l - 8, y);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#9db3d8';
    ctx.fillText(fmtNum(maxReq * ratio), pad.l + plotW + 8, y);
  }
  ctx.textBaseline = 'alphabetic';

  // 柱状：token（左轴）
  const barW = Math.max(1, Math.min(26, slot * 0.62));
  buckets.forEach((b, i) => {
    const tokens = b.tokens || 0;
    const cx = pad.l + slot * i + slot / 2;
    const bh = (tokens / maxTok) * plotH;
    const y = pad.t + plotH - bh;
    const x = cx - barW / 2;
    const hovered = i === state.hoverIndex;
    const grad = ctx.createLinearGradient(0, y, 0, pad.t + plotH);
    if (hovered) {
      grad.addColorStop(0, '#ff3d75');
      grad.addColorStop(1, '#ff6f9c');
    } else {
      grad.addColorStop(0, '#ff5e8a');
      grad.addColorStop(1, '#ffb3c7');
    }
    ctx.fillStyle = grad;
    const height = Math.max(bh, tokens > 0 ? 1 : 0);
    ctx.beginPath();
    if (height > 0) {
      const r = Math.min(4, barW / 2, height / 2);
      if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, barW, height, r);
      else ctx.rect(x, y, barW, height);
      ctx.fill();
    }
  });

  // 折线：请求数（右轴）
  ctx.strokeStyle = '#5b8def';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  buckets.forEach((b, i) => {
    const cx = pad.l + slot * i + slot / 2;
    const y = pad.t + plotH - ((b.requests || 0) / maxReq) * plotH;
    if (i === 0) ctx.moveTo(cx, y);
    else ctx.lineTo(cx, y);
  });
  ctx.stroke();
  if (n <= 60) {
    ctx.fillStyle = '#5b8def';
    buckets.forEach((b, i) => {
      const cx = pad.l + slot * i + slot / 2;
      const y = pad.t + plotH - ((b.requests || 0) / maxReq) * plotH;
      ctx.beginPath();
      ctx.arc(cx, y, 2, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // 悬停竖线
  if (state.hoverIndex >= 0 && state.hoverIndex < n) {
    const cx = pad.l + slot * state.hoverIndex + slot / 2;
    ctx.strokeStyle = 'rgba(42,31,31,0.28)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, pad.t);
    ctx.lineTo(cx, pad.t + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 横轴标签（最多约 6 个）
  ctx.fillStyle = '#b8b0b0';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const labelStep = Math.max(1, Math.ceil(n / 6));
  for (let i = 0; i < n; i += labelStep) {
    const cx = pad.l + slot * i + slot / 2;
    ctx.fillText(fmtBucketLabel(buckets[i].t, interval), cx, pad.t + plotH + 8);
  }
  ctx.textBaseline = 'alphabetic';

  chartGeo = { left: pad.l, plotW, slot, n, interval, buckets };
}

function onChartMove(e) {
  const canvas = $('trendChart');
  const g = chartGeo;
  if (!canvas || !g) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  if (x < g.left || x > g.left + g.plotW) {
    clearHover();
    return;
  }
  let idx = Math.floor((x - g.left) / g.slot);
  if (idx < 0) idx = 0;
  if (idx >= g.n) idx = g.n - 1;
  state.hoverIndex = idx;
  drawChart();
  const b = g.buckets[idx];
  showTip(
    e.clientX,
    e.clientY,
    `${fmtBucketFull(b.t, g.interval)} · token ${fmtFull(b.tokens)} · 请求 ${fmtFull(b.requests)}`
  );
}

function onChartLeave() {
  clearHover();
}

// ─── 日志表 ───
// 模型过滤走服务端（model_name，total 随过滤变化）；服务端日志接口无排序参数，
// 排序对当前页结果集生效，排序键/方向在翻页后保持。
function renderLogs() {
  const tbody = $('logRows');
  const info = $('logPageInfo');
  const prev = $('logPrev');
  const next = $('logNext');
  const res = state.logs;

  if (!res) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="9" class="empty">暂无日志</td></tr>';
    if (info) info.textContent = '第 1 / 1 页，共 0 条';
    if (prev) prev.disabled = true;
    if (next) next.disabled = true;
    return;
  }

  const pageSize = Number(res.pageSize) || state.logPageSize || 1;
  const total = Number(res.total) || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.max(1, Number(res.page) || state.logPage || 1);
  const filter = state.logFilterModel;
  const all = Array.isArray(res.items) ? res.items : [];
  const items = window.LogTable ? window.LogTable.sortLogs(all, state.logSortKey, state.logSortDir) : all;

  if (tbody) {
    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty">${filter ? '没有匹配的模型（服务端过滤）' : '暂无日志'}</td></tr>`;
    } else {
      tbody.innerHTML = items.map((it) => {
        const streamText = it.stream ? '流式' : '非流式';
        const used = (Number(it.prompt) || 0) + (Number(it.completion) || 0);
        const timeText = window.LogTable ? window.LogTable.formatDateTime(it.ts) : fmtClock(it.ts);
        return `<tr>
          <td class="time-cell">${escapeHtml(timeText)}</td>
          <td class="model-cell" title="${escapeHtml(it.model)}">${escapeHtml(it.model || '–')}</td>
          <td>${escapeHtml(it.tokenName || '–')}</td>
          <td class="num" title="${escapeHtml(fmtFull(used))}">${fmtNum(used)}</td>
          <td class="num" title="${escapeHtml(fmtFull(it.prompt))}">${fmtNum(it.prompt)}</td>
          <td class="num" title="${escapeHtml(fmtFull(it.completion))}">${fmtNum(it.completion)}</td>
          <td class="num">${escapeHtml(fmtSecs(it.useTime))}</td>
          <td><span class="tag${it.stream ? ' tag--ok' : ''}">${streamText}</span></td>
          <td>${escapeHtml(it.channel || '–')}</td>
        </tr>`;
      }).join('');
    }
  }

  if (info) {
    let text = `第 ${page} / ${totalPages} 页，共 ${total} 条`;
    if (filter) text += `（服务端过滤：${filter}）`;
    info.textContent = text;
  }
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= totalPages;
}

// 排序表头箭头/aria-sort 指示
function syncLogSortHeaders() {
  document.querySelectorAll('#logTable thead th[data-key]').forEach((th) => {
    const on = th.dataset.key === state.logSortKey;
    th.classList.toggle('sorted-asc', on && state.logSortDir === 'asc');
    th.classList.toggle('sorted-desc', on && state.logSortDir === 'desc');
    if (on) th.setAttribute('aria-sort', state.logSortDir === 'asc' ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  });
}

function onLogSortClick(key) {
  if (!window.LogTable || !window.LogTable.SORT_KEYS.includes(key)) return;
  if (state.logSortKey === key) {
    state.logSortDir = state.logSortDir === 'asc' ? 'desc' : 'asc';
  } else {
    state.logSortKey = key;
    state.logSortDir = key === 'ts' ? 'desc' : 'asc';
  }
  syncLogSortHeaders();
  if (state.logs) renderLogs();
}

function setLogBusy(busy) {
  const prev = $('logPrev');
  const next = $('logNext');
  if (busy) {
    if (prev) prev.disabled = true;
    if (next) next.disabled = true;
  }
}

let logsSeq = 0;
let logFilterTimer = null;

// 模型过滤：输入防抖 300ms，改过滤条件后回到第 1 页
function onLogFilterInput() {
  const el = $('logFilterModel');
  const value = el ? String(el.value || '').trim() : '';
  if (logFilterTimer) clearTimeout(logFilterTimer);
  logFilterTimer = setTimeout(() => {
    logFilterTimer = null;
    if (value === state.logFilterModel) return;
    state.logFilterModel = value;
    state.logPage = 1;
    state.logsLoaded = false;
    if (state.tab === 'logs') void loadLogs(1);
  }, 300);
}

async function loadLogs(page) {
  const fn = window.api && window.api.newapiLogs;
  if (typeof fn !== 'function') {
    handleError('NO_NEWAPI');
    return;
  }
  const seq = ++logsSeq;
  const range = state.range;
  const targetPage = Math.max(1, Number(page) || 1);
  state.logsLoading = true;
  setLogBusy(true);
  let ok = false;
  const info = $('logPageInfo');
  if (info) info.textContent = '加载中…';
  try {
    const r = await fn({ range, page: targetPage, pageSize: state.logPageSize, model: state.logFilterModel });
    if (seq !== logsSeq) return; // 已有更新的请求，丢弃旧结果
    if (r && r.ok && r.result) {
      ok = true;
      state.logs = r.result;
      state.logPage = Number(r.result.page) || targetPage;
      state.logsLoaded = true;
      setStatus(`日志已更新 ${fmtClockFromNow()}`, '');
    } else {
      if (info) info.textContent = '加载失败';
      handleError((r && r.code) || 'FAILED');
    }
  } catch (e) {
    if (seq !== logsSeq) return;
    if (info) info.textContent = '加载失败';
    handleError((e && e.message) || 'FAILED');
  } finally {
    if (seq === logsSeq) {
      state.logsLoading = false;
      // 成功后或已有旧数据时重绘（恢复分页按钮状态）；首次加载失败保留「加载失败」提示
      if (ok || state.logs) renderLogs();
    }
  }
}

function onLogPrev() {
  if (state.logsLoading) return;
  const res = state.logs;
  if (!res) return;
  const page = Number(res.page) || state.logPage || 1;
  if (page <= 1) return;
  void loadLogs(page - 1);
}

function onLogNext() {
  if (state.logsLoading) return;
  const res = state.logs;
  if (!res) return;
  const pageSize = Number(res.pageSize) || state.logPageSize || 1;
  const total = Number(res.total) || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Number(res.page) || state.logPage || 1;
  if (page >= totalPages) return;
  void loadLogs(page + 1);
}

// ─── 看板加载 ───
let dashInFlight = null;
let dashInFlightRange = null;
let dashSeq = 0;

// 把 buildView 产出的 view 应用到页面（看板与兼容刷新共用）
// user 由主进程随看板一起返回，用于同步「剩余额度」卡
function applyView(view, user) {
  if (!view) return;
  if (user) state.user = user;
  state.range = RANGES[view.range] ? view.range : state.range;
  syncRangeButtons();
  state.view = view;
  state.hoverIndex = -1;
  hideTip();
  renderSummary(view.summary);
  renderRemaining(state.user);
  renderModels(view.models);
  drawChart();
  updateFootNote(view);
  state.lastDashboardAt = Date.now();
}

function loadDashboard(range) {
  const target = RANGES[range] ? range : '7d';
  if (dashInFlight && dashInFlightRange === target) return dashInFlight;

  const fn = window.api && window.api.newapiDashboard;
  if (typeof fn !== 'function') {
    handleError('NO_NEWAPI');
    return Promise.resolve();
  }

  const seq = ++dashSeq;
  state.lastRequestAt = Date.now();
  setStatus('加载中…');
  const p = (async () => {
    try {
      const r = await fn(target);
      if (seq !== dashSeq) return; // 已有更新的请求，丢弃旧结果
      if (r && r.ok && r.view) {
        applyView(r.view, r.user);
        setStatus(`已更新 ${fmtClockFromNow()}`, '');
      } else {
        handleError((r && r.code) || 'FAILED');
      }
    } catch (e) {
      if (seq !== dashSeq) return;
      handleError((e && e.message) || 'FAILED');
    }
  })();

  dashInFlight = p;
  dashInFlightRange = target;
  p.finally(() => {
    if (dashInFlight === p) {
      dashInFlight = null;
      dashInFlightRange = null;
    }
  });
  return p;
}

// NewAPI 侧页脚：单独记录，额度标签临时改写页脚后切回能恢复原文
function setNewapiFootNote(text) {
  state.newapiFootNote = String(text == null ? '' : text);
  const note = $('footNote');
  if (note) note.textContent = state.newapiFootNote;
}

function updateFootNote(view) {
  if (!$('footNote')) return;
  const label = (RANGES[view.range] && RANGES[view.range].label) || view.range || '';
  const when = view.generatedAt ? new Date(view.generatedAt) : new Date();
  let text = `数据源：NewAPI 全局数据看板 · 区间：${label} · 更新于 ${fmtClock(when.getTime())}`;
  if (state.user && state.user.username) {
    text += ` · 账号：${state.user.username}`;
  }
  setNewapiFootNote(text);
}

// ─── 错误处理 ───
function handleError(code) {
  const c = code == null ? '' : String(code);
  if (c === 'NO_NEWAPI' || c === 'NO_CONFIG') {
    setStatus('未配置 NewAPI 凭证', 'warn');
    setNewapiFootNote('未配置 NewAPI 凭证：请到「设置」页填写 NewAPI 服务器地址、管理员账号与密码。');
    return;
  }
  if (c.includes('AUTH_SESSION_LIMIT')) {
    setStatus('登录会话已达上限', 'error');
    setNewapiFootNote('NewAPI 活跃登录会话已达上限：请到 NewAPI 网页端「登录会话」撤销其他会话（或重置密码），再点刷新。');
    return;
  }
  setStatus(c ? `错误：${c}` : '获取失败', 'error');
  setNewapiFootNote(`请求 NewAPI 失败（${c || '未知错误'}）。请检查网络与服务器地址后重试。`);
}

// ─── 空状态 ───
function renderEmpty() {
  renderSummary({});
  setCard('sumRemaining', '–');
  renderModels([]);
  state.view = null;
  state.hoverIndex = -1;
  hideTip();
  drawChart();
  state.logs = null;
  state.logsLoaded = false;
  renderLogs();
}

// ─── 时间范围 / 标签 ───
function syncRangeButtons() {
  // 额度标签不消费 NewAPI 时间范围：按钮置灰（保留占位，工具条不抖动）
  const enabled = state.tab !== 'quota';
  for (const [id, range] of RANGE_BUTTONS) {
    const btn = $(id);
    if (!btn) continue;
    const on = range === state.range;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.disabled = !enabled;
  }
}

function setRange(range) {
  if (!RANGES[range]) return;
  if (state.tab === 'quota') return; // 额度标签下按钮已禁用，双击/键盘误触直接忽略
  if (range === state.range) {
    syncRangeButtons();
    return;
  }
  const plan = DT.planRangeChange(state.tab);
  state.range = range;
  state.logsLoaded = false; // 范围变了，日志需按新范围重拉
  syncRangeButtons();
  if (plan.markStale) state.dashboardStale = true;
  if (plan.reloadDashboard) void loadDashboard(range);
  if (plan.reloadLogs) void loadLogs(1);
}

function showPanel(el, visible) {
  if (!el) return;
  el.classList.toggle('hidden', !visible);
  if (visible) {
    el.hidden = false;
    el.removeAttribute('hidden');
    el.style.display = '';
  } else {
    el.hidden = true;
    el.setAttribute('hidden', '');
    el.style.display = 'none';
  }
}

function setTab(tab) {
  const plan = DT.planTabChange(tab, {
    logsLoaded: state.logsLoaded,
    dashboardStale: state.dashboardStale,
  });
  const next = plan.tab;
  const prev = state.tab;
  state.tab = next;

  const tabs = { dashboard: $('tabDashboard'), logs: $('tabLogs'), quota: $('tabQuota') };
  for (const [name, btn] of Object.entries(tabs)) {
    if (!btn) continue;
    const on = next === name;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.tabIndex = on ? 0 : -1; // roving tabindex：Tab 键停在当前标签，方向键移动
  }
  showPanel($('panelDashboard'), plan.panels.dashboard);
  showPanel($('panelLogs'), plan.panels.logs);
  showPanel($('panelQuota'), plan.panels.quota);
  // 总览卡是 NewAPI 口径：额度标签下隐藏，避免无关数字占屏
  const summary = document.querySelector('.summary');
  if (summary) summary.style.display = plan.panels.quota ? 'none' : '';

  syncRangeButtons();
  if (plan.drawChart) scheduleDraw(); // 面板隐藏时 canvas 尺寸为 0，切回需重绘
  if (plan.loadLogs) void loadLogs(1);

  if (plan.panels.quota) {
    updateQuotaFootNote();
    void syncQuota();
    // 快照超过 30 秒：后台补拉一次，让数值与托盘弹窗同节奏
    const at = state.quota && state.quota.updated_at ? new Date(state.quota.updated_at).getTime() : 0;
    if (!at || Date.now() - at > 30_000) void onQuotaRefresh();
  } else {
    stopQuotaTick();
    if (state.view) updateFootNote(state.view);
    else if (state.newapiFootNote) setNewapiFootNote(state.newapiFootNote);
  }
  if (plan.reloadDashboard) void loadDashboard(state.range);
  if (plan.panels.dashboard) state.dashboardStale = false;

  // 记住停留的标签，供托盘「详情」下次打开时定位
  if (prev !== next && window.api && typeof window.api.setDetailTab === 'function') {
    window.api.setDetailTab(next);
  }
}

// 方向键在标签间移动（roving tabindex 配套；Enter/Space 由按钮原生处理）
function onTabKeydown(e) {
  const order = ['dashboard', 'logs', 'quota'];
  const i = order.indexOf(state.tab);
  if (i < 0) return;
  let target = null;
  if (e.key === 'ArrowRight') target = order[(i + 1) % order.length];
  else if (e.key === 'ArrowLeft') target = order[(i - 1 + order.length) % order.length];
  else if (e.key === 'Home') target = order[0];
  else if (e.key === 'End') target = order[order.length - 1];
  if (!target) return;
  e.preventDefault();
  tabTouched = true;
  setTab(target);
  const btn = { dashboard: $('tabDashboard'), logs: $('tabLogs'), quota: $('tabQuota') }[target];
  if (btn) btn.focus();
}

// Ctrl+Tab / Ctrl+Shift+Tab 循环切换（详情窗内全局生效）
function onWindowKeydown(e) {
  if (!e.ctrlKey || e.key !== 'Tab') return;
  e.preventDefault();
  const order = ['dashboard', 'logs', 'quota'];
  const i = Math.max(0, order.indexOf(state.tab));
  const step = e.shiftKey ? -1 : 1;
  tabTouched = true;
  setTab(order[(i + step + order.length) % order.length]);
}

// ─── 刷新 ───
let reloadTimer = null;

function scheduleReload() {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (Date.now() - state.lastDashboardAt < 1000) return; // 刚拉过，避免重复请求
    const plan = DT.planReload(state.tab, state.logsLoaded);
    if (plan.markStale) state.dashboardStale = true;
    if (plan.reloadDashboard) void loadDashboard(state.range);
    if (plan.reloadLogs) void loadLogs(state.logPage);
  }, 200);
}

async function onRefresh() {
  // 额度标签下顶部「刷新」只刷新额度，不去拉看不见的看板
  if (state.tab === 'quota') {
    await onQuotaRefresh();
    return;
  }
  if (state.refreshing) return;
  state.refreshing = true;
  setStatus('刷新中…');
  try {
    let handled = false;
    // detail:refresh 为保留接口（主进程返回 7d 看板视图）；仅 7d 时直接消费，避免重复请求
    if (state.range === '7d' && window.api && typeof window.api.detailRefresh === 'function') {
      try {
        const r = await window.api.detailRefresh();
        if (r && r.ok && r.view && r.view.range === '7d') {
          applyView(r.view, r.user);
          setStatus(`已更新 ${fmtClockFromNow()}`, '');
          handled = true;
        } else if (r && r.ok === false) {
          handleError(r.code || r.error || 'FAILED');
          handled = true;
        }
      } catch (_) { /* 回退到看板接口 */ }
    }
    if (!handled) await loadDashboard(state.range);
    if (state.tab === 'logs' && state.logsLoaded) await loadLogs(state.logPage);
  } finally {
    state.refreshing = false;
  }
}

// ─── 自动刷新 ───
// 间隔来自设置页 prefs.refreshInterval（默认 60 秒，下限 10 秒）；
// 窗口隐藏时暂停，回到前台立即刷新一次再恢复；窗口关闭时清理。
const DEFAULT_AUTO_REFRESH_SEC = 60;
const MIN_AUTO_REFRESH_SEC = 10;
let autoRefreshSec = DEFAULT_AUTO_REFRESH_SEC;
let autoRefresh = null;

// 设置页改了刷新间隔：换算成秒；已在跑且值变了就按新周期重启（stop -> start）
function applyRefreshInterval(sec) {
  const n = Math.round(Number(sec));
  const next = Number.isFinite(n) && n > 0
    ? Math.max(MIN_AUTO_REFRESH_SEC, n)
    : DEFAULT_AUTO_REFRESH_SEC;
  if (next === autoRefreshSec) return;
  autoRefreshSec = next;
  if (autoRefresh) {
    stopAutoRefresh();
    startAutoRefresh();
  }
}

function tickRefresh() {
  if (document.hidden) return;
  const plan = DT.planTick(state.tab, state.logsLoaded);
  if (plan.syncQuota) void syncQuota();
  if (plan.reloadDashboard) void loadDashboard(state.range);
  if (plan.reloadLogs) void loadLogs(state.logPage);
}

function startAutoRefresh() {
  const mod = window.AutoRefresh;
  if (!mod || autoRefresh) return;
  autoRefresh = mod.createAutoRefresh({
    intervalMs: autoRefreshSec * 1000,
    onTick: tickRefresh,
    setIntervalFn: (fn, ms) => window.setInterval(fn, ms),
    clearIntervalFn: (id) => window.clearInterval(id),
  });
  autoRefresh.start();
}

function stopAutoRefresh() {
  if (autoRefresh) {
    autoRefresh.stop();
    autoRefresh = null;
  }
}

// ─── 事件绑定 ───
function bindEvents() {
  const refresh = $('refreshBtn');
  if (refresh) refresh.addEventListener('click', onRefresh);

  for (const [id, range] of RANGE_BUTTONS) {
    const btn = $(id);
    if (btn) btn.addEventListener('click', () => setRange(range));
  }

  const tDash = $('tabDashboard');
  const tLogs = $('tabLogs');
  const tQuota = $('tabQuota');
  if (tDash) tDash.addEventListener('click', () => { tabTouched = true; setTab('dashboard'); });
  if (tLogs) tLogs.addEventListener('click', () => { tabTouched = true; setTab('logs'); });
  if (tQuota) tQuota.addEventListener('click', () => { tabTouched = true; setTab('quota'); });
  const tablist = $('detailTabs');
  if (tablist) tablist.addEventListener('keydown', onTabKeydown);
  window.addEventListener('keydown', onWindowKeydown);

  const qBtn = $('qRefreshBtn');
  if (qBtn) qBtn.addEventListener('click', () => void onQuotaRefresh());

  document.querySelectorAll('#modelTable thead th').forEach((th) => {
    if (!th.dataset.key) return;
    th.addEventListener('click', () => onSortClick(th.dataset.key));
  });

  const canvas = $('trendChart');
  if (canvas) {
    canvas.addEventListener('mousemove', onChartMove);
    canvas.addEventListener('mouseleave', onChartLeave);
  }

  const prev = $('logPrev');
  const next = $('logNext');
  if (prev) prev.addEventListener('click', onLogPrev);
  if (next) next.addEventListener('click', onLogNext);

  const filter = $('logFilterModel');
  if (filter) filter.addEventListener('input', onLogFilterInput);

  document.querySelectorAll('#logTable thead th[data-key]').forEach((th) => {
    th.addEventListener('click', () => onLogSortClick(th.dataset.key));
  });

  window.addEventListener('resize', scheduleDraw);
  if (typeof ResizeObserver === 'function' && canvas) {
    try {
      new ResizeObserver(() => scheduleDraw()).observe(canvas);
    } catch (_) { /* 忽略：不支持时仅依赖 resize 事件 */ }
  }

  // 主进程在每次看板数据更新后广播 detail-update；自己的请求也会触发，2 秒内视为回声
  if (window.api && typeof window.api.onDetailUpdate === 'function') {
    window.api.onDetailUpdate((payload) => {
      if (dashInFlight || Date.now() - state.lastRequestAt < 2000) return;
      if (payload && payload.view) {
        applyView(payload.view, payload.user);
        setStatus(`已更新 ${fmtClockFromNow()}`, '');
        return;
      }
      scheduleReload();
    });
  }

  // 额度推送：主进程 refreshQuota 成功后推 quota-update，失败推 quota-error
  if (window.api && typeof window.api.onQuotaUpdate === 'function') {
    window.api.onQuotaUpdate((data) => {
      if (!data) return;
      renderQuota(data);
      if (state.tab === 'quota') updateQuotaFootNote();
    });
  }
  if (window.api && typeof window.api.onQuotaError === 'function') {
    window.api.onQuotaError((code) => {
      renderQuotaError(code);
      if (state.tab === 'quota') updateQuotaFootNote();
    });
  }

  // 托盘「详情」带来的初始标签（窗口重开/重新聚焦时也会推送）
  if (window.api && typeof window.api.onDetailInitTab === 'function') {
    window.api.onDetailInitTab((tab) => {
      const next = DT.normalizeTab(tab);
      if (!state.booted) { initialTab = next; return; }
      setTab(next);
    });
  }

  // 设置页保存后广播新的刷新间隔（先订阅再读初值，避免两次读取之间丢消息）
  if (window.api && typeof window.api.onPrefsChanged === 'function') {
    window.api.onPrefsChanged((prefs) => {
      applyRefreshInterval(prefs && prefs.refreshInterval);
    });
  }

  // 可见性：隐藏暂停定时器，回到前台立即刷新一次再恢复
  document.addEventListener('visibilitychange', () => {
    if (autoRefresh) autoRefresh.onVisibility(document.hidden);
  });
  window.addEventListener('pagehide', stopAutoRefresh);
  window.addEventListener('beforeunload', stopAutoRefresh);
}

// ─── 初始化 ───
// 收尾：标记已启动；若停在额度标签，补渲染一次（拿到 NewAPI 钱包行）或补拉额度
function finishBoot() {
  state.booted = true;
  // 启动期间到达的初始标签（IPC 晚于首次 setTab）在这里补应用
  if (!tabTouched && initialTab !== state.tab) setTab(initialTab);
  if (state.tab === 'quota') {
    // 启动期间 handleError 可能改写页脚（NewAPI 故障时），额度标签下要改回额度口径
    updateQuotaFootNote();
    if (state.quota) renderQuota(state.quota);
    else void syncQuota();
  }
}

async function init() {
  bindEvents();
  // 自动刷新间隔取自设置页偏好（settings:getPrefs，无新 IPC）；取不到按默认 60 秒
  const prefsFn = window.api && window.api.getPrefs;
  if (typeof prefsFn === 'function') {
    try {
      const prefs = await prefsFn();
      applyRefreshInterval(prefs && prefs.refreshInterval);
    } catch (_) { /* 用默认间隔 */ }
  }
  const footEl = $('footNote');
  state.newapiFootNote = footEl ? footEl.textContent : '';
  syncRangeButtons();
  syncSortHeaders();
  syncLogSortHeaders();
  setTab(initialTab);
  renderEmpty();

  const statusFn = window.api && window.api.newapiStatus;
  if (typeof statusFn !== 'function') {
    handleError('NO_NEWAPI');
    finishBoot();
    return;
  }

  let st = null;
  try {
    st = await statusFn();
  } catch (e) {
    st = { ok: false, code: (e && e.message) || 'FAILED' };
  }
  if (!st) {
    handleError('FAILED');
    finishBoot();
    return;
  }
  if (st.ok === false) {
    handleError(st.code || st.error || 'FAILED');
    finishBoot(); // NewAPI 不可用不影响额度标签
    return;
  }

  state.user = st.user || null;
  renderRemaining(state.user);
  const cfg = st.config || {};
  if (!cfg.hasCreds) {
    setStatus('未配置 NewAPI 凭证', 'warn');
    setNewapiFootNote('未配置 NewAPI 凭证：请到「设置」页填写 NewAPI 服务器地址、管理员账号与密码。');
    renderEmpty();
    finishBoot();
    return;
  }

  await loadDashboard(state.range);
  startAutoRefresh();
  // 若用户在状态请求返回前就切到了日志标签（已在加载中则不重复请求）
  if (state.tab === 'logs' && !state.logsLoaded && !state.logsLoading) void loadLogs(1);
  finishBoot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
