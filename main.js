const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, safeStorage, shell, net, Notification, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { fetchQuota, setSecureKey, getApiKey, initStore, setFetchImpl, validateApiKey } = require('./lib/quota');
const newapi = require('./lib/newapi');
const newapiView = require('./lib/newapi-view');
const dashboardLib = require('./lib/dashboard');
const historyLib = require('./lib/history');
const detailTab = require('./lib/detail-tab');
const { writeBatch, writeIfChanged, buildSnapshot } = require('./lib/store-batch');
const { createTrayIcons, trayVariantFor } = require('./lib/tray-icon');
const { isWindowAlive, ensureUsableWindow, safeSend } = require('./lib/popup-guard');
const secretStore = require('./lib/secret-store');

// 用 Chromium 网络栈替换 Node 全局 fetch：本机 Kaspersky TLS 拦截会让 Node 的 undici
// fetch 对 api.ollama.com 间歇性抛 SELF_SIGNED_CERT_IN_CHAIN；net.fetch 走系统信任链，
// 实测同机 10/10 成功。绑到全局以避免各处传递。在 app ready 之前调用也可用。
setFetchImpl((...args) => net.fetch(...args));

const store = new Store({
  name: 'ollama-tray-config',
  schema: {
    apiKey: {
      type: 'string',
      default: '',
    },
    lang: {
      type: 'string',
      default: '',
    },
    refreshInterval: {
      type: 'number',
      default: 60,
      minimum: 10,
    },
    popupRefreshStaleSec: {
      type: 'number',
      default: 30,
      minimum: 5,
    },
    /** 5h 会话窗口重置锚点（ms 时间戳）；0=未锚定 */
    sessionAnchorMs: {
      type: 'number',
      default: 0,
    },
    /** 7d 每周窗口重置锚点（ms 时间戳）；0=未锚定 */
    weeklyAnchorMs: {
      type: 'number',
      default: 0,
    },
    /** NewAPI 凭证 + 地址（可选，用于 NewAPI 数据看板） */
    newapiBaseUrl: { type: 'string', default: '' },
    newapiUsername: { type: 'string', default: '' },
    newapiPassword: { type: 'string', default: '' },
    /** 用户已显式确认可以使用明文 http 的 NewAPI origin（P13）；换地址会重新确认 */
    newapiInsecureOrigin: { type: 'string', default: '' },
    /** NewAPI 会话刷新令牌（safeStorage 加密后存 base64），用于续期而不新建会话 */
    newapiRefreshToken: { type: 'string', default: '' },
    newapiSessionSid: { type: 'string', default: '' },
    /** 上次 Ollama usage 采样（用于计算 5h/周额度变化与成本分摊）；仅内容变化时落盘，ts = 该次变化时间 */
    lastQuotaSnapshot: { type: 'object', default: {} },
    /** 额度告警状态（按周窗口 reset_at 去重，避免重复弹通知） */
    alertState: { type: 'object', default: {} },
    /** 详情窗上次停留的标签（dashboard / logs / quota），托盘「详情」重开时定位 */
    detailTab: { type: 'string', default: 'dashboard', enum: ['dashboard', 'logs', 'quota'] },
  },
});

initStore(store, safeStorage);
loadNewapiSession();

// ─── NewAPI 密码安全存取（P14：safeStorage 不可用时拒绝明文落盘）──────────
// 保存（用户主动）遇到 NO_SAFE_STORAGE 会抛错，由 IPC 转成 { ok:false }；
// refresh token 是后台续期副产品，不能因此中断会话，只告警并留在内存。
let safeStorageWarned = false;
function warnSafeStorageUnavailable(context) {
  log(`safeStorage unavailable: refusing to persist ${context} in plaintext`);
  if (safeStorageWarned) return;
  safeStorageWarned = true;
  const zh = getLang() === 'zh';
  showNotification(
    zh ? '凭据未写入磁盘' : 'Credential not saved',
    zh
      ? '本机安全存储（safeStorage）不可用，已拒绝以明文保存 NewAPI 凭据；本次会话仅在内存中有效。'
      : 'OS secure storage (safeStorage) is unavailable. NewAPI credentials were not written to disk in plaintext and only live in memory for this session.'
  );
}
function setNewapiPassword(raw) {
  secretStore.setSecret(store, safeStorage, 'newapiPassword', raw);
}
function getNewapiPassword() {
  return secretStore.getSecret(store, safeStorage, 'newapiPassword').value;
}

// ─── NewAPI refresh token 安全存取 + 跨启动会话恢复 ─────────────────────
function setNewapiRefreshToken(raw) {
  try {
    secretStore.setSecret(store, safeStorage, 'newapiRefreshToken', raw);
    return true;
  } catch (e) {
    if (e && e.code === secretStore.NO_SAFE_STORAGE) {
      warnSafeStorageUnavailable('NewAPI refresh token');
      return false;
    }
    throw e;
  }
}
function getNewapiRefreshToken() {
  return secretStore.getSecret(store, safeStorage, 'newapiRefreshToken').value;
}
// 启动时把持久化的 refresh token 还给数据层，后续用 refresh 续期而不是重新登录
function loadNewapiSession() {
  newapi.setSession({
    refreshToken: getNewapiRefreshToken(),
    sid: store.get('newapiSessionSid') || '',
  });
}
// 把数据层当前的 refresh token / sid / access token 同步到 store 与本地缓存
function persistNewapiSession() {
  const s = newapi.getSession();
  setNewapiRefreshToken(s.refreshToken || '');
  store.set('newapiSessionSid', s.sessionId || '');
  newapiToken = newapi.getAccessToken() || newapiToken;
  newapiTokenExpiresAt = newapi.getAccessExpiresAt() || newapiTokenExpiresAt;
}
const newapiConfig = () => {
  const baseUrl = store.get('newapiBaseUrl') || '';
  const ep = newapi.inspectEndpoint(baseUrl);
  const confirmedOrigin = store.get('newapiInsecureOrigin') || '';
  return {
    baseUrl,
    username: store.get('newapiUsername') || '',
    password: getNewapiPassword(),
    // 内网明文 http（RFC1918 / 回环 / 链路本地）免确认，不看 newapiInsecureOrigin
    allowInsecure: !!(ep.ok && ep.insecure && !newapi.needsInsecureConfirmation(ep, confirmedOrigin)),
    hasCreds: !!(baseUrl && store.get('newapiUsername') && getNewapiPassword()),
  };
};

let tray = null;
let popupWindow = null;
let settingsWindow = null;
let isPopupVisible = false;
let hideTimer = null;
let currentQuota = null;
let lastFetchedAt = 0;
let refreshTimer = null;
// 失败指数退避：断网 / 限流时避免狂刷（30s→1m→2m→4m→8m→10m 封顶）
let failCount = 0;
let nextRetryAt = 0;
let refreshPromise = null; // 并发守卫 + 让并发调用方共享同一次刷新结果
let lastError = null; // 最近一次刷新失败原因（供 IPC / 弹窗读取）
let lastTrayBounds = null; // 上次托盘图标位置（供 second-instance 弹窗定位）
const OLLAMA_KEYS_URL = 'https://ollama.com/settings/keys';

// ─── 固定锚点（滚动窗口 5h / 7d）────────────────────────
// 5h 会话：整点滚动窗口。实测验证：最近一次 Ollama 显示「北京14:13 → 重置15:00」，
// 即下一个重置点为「北京整点网格」（每 5h 一个整点），故用北京时区(+8)网格。
// 倒计时 = 距下一个北京整点网格点，恒 <= 5h。
// 周额度：每周一 00:00 UTC（北京 08:00）固定重置。
const FIVE_H = 5 * 60 * 60 * 1000;
const BEIJING_OFFSET = 8 * 60 * 60 * 1000; // UTC+8
let lastWeeklyPct = null;
let lastSessionPct = null;

// 5h 会话锚点：滚动窗口，相位随活动期不同。用持久化锚点 +5h 推进，保持相位。
// 校准种子：最近实测重置 = 北京 18:00（2026-08-25 18:00 = 2026-08-25 10:00 UTC）。
const SESSION_ANCHOR_SEED = Date.UTC(2026, 7, 25, 10, 0, 0); // 月 0-based：7=8 月

function nextMondayUtcReset(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcDay = d.getUTCDay(); // 0=Sun .. 1=Mon .. 6=Sat
  const daysToMon = (8 - utcDay) % 7;
  const todayUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  let anchor = todayUtcMidnight + daysToMon * 86400000;
  if (anchor <= nowMs) anchor += 7 * 86400000;
  return anchor;
}

// 只计算并返回锚点，不落盘：调用方（refreshQuota）把锚点与 usage 快照
// 一起交给 writeBatch，比较后合并成最多一次 electron-store 全量写。
function applyFixedResetAnchor(quota) {
  const now = Date.now();
  const sPct = quota.five_hour.used_pct;
  const wPct = quota.weekly.used_pct;

  // 2026-10-07 起 /api/balance 直接返回权威 resets_at：有则优先采用，不再自行推算锚点
  const sApiReset = quota.five_hour.resetSource === 'api' && quota.five_hour.reset_at
    ? new Date(quota.five_hour.reset_at).getTime() : 0;
  const wApiReset = quota.weekly.resetSource === 'api' && quota.weekly.reset_at
    ? new Date(quota.weekly.reset_at).getTime() : 0;

  // 5h：持久化整点锚点 +5h 滚动，保持相位；usage 大幅下降（>50%）= 窗口重置，沿用旧相位 +5h
  let sAnchor = store.get('sessionAnchorMs');
  const sessionReset = lastSessionPct !== null && sPct < lastSessionPct * 0.5;
  if (sApiReset > 0) {
    sAnchor = sApiReset;
  } else {
    if (!sAnchor || sAnchor <= now || sessionReset) {
      let base = sAnchor && (now - sAnchor) <= 7 * 24 * 3_600_000 ? sAnchor : SESSION_ANCHOR_SEED;
      let ref = base;
      while (ref <= now) ref += FIVE_H;
      sAnchor = ref;
    }
  }
  lastSessionPct = sPct;

  // 周额度：固定周一 00:00 UTC；窗口重置或锚点已过期时重新锚定
  let wAnchor = store.get('weeklyAnchorMs');
  const weeklyReset = lastWeeklyPct !== null && wPct < lastWeeklyPct * 0.5;
  if (wApiReset > 0) {
    wAnchor = wApiReset;
  } else if (!wAnchor || wAnchor <= now || weeklyReset) {
    wAnchor = nextMondayUtcReset();
  }
  lastWeeklyPct = wPct;

  quota.five_hour.reset_at = new Date(sAnchor).toISOString();
  quota.weekly.reset_at = new Date(wAnchor).toISOString();

  return { sessionAnchorMs: sAnchor, weeklyAnchorMs: wAnchor };
}

// ─── 配额历史日志（JSONL 追加）─────────────────────────
const HISTORY_FILE = () => path.join(app.getPath('userData'), 'quota-history.jsonl');

// 简单运行日志（userData/app.log）
const LOG_FILE = () => path.join(app.getPath('userData'), 'app.log');
function log(msg) {
  try { fs.appendFileSync(LOG_FILE(), `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch {}
}

// 历史文件按大小轮转：当前文件超限时改名归档，保留旧数据供 analyze-history 读取
const HISTORY_MAX_BYTES = 20 * 1024 * 1024;
let lastRotateCheck = 0;
function rotateHistoryIfNeeded(force = false) {
  const now = Date.now();
  if (!force && now - lastRotateCheck < 60_000) return;
  lastRotateCheck = now;
  try {
    const f = HISTORY_FILE();
    if (!fs.existsSync(f)) return;
    const st = fs.statSync(f);
    if (st.size < HISTORY_MAX_BYTES) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const archive = path.join(app.getPath('userData'), `quota-history-${stamp}.jsonl`);
    fs.renameSync(f, archive);
    log(`history rotated size=${st.size} -> ${path.basename(archive)}`);
  } catch (e) {
    log(`history rotate failed: ${e}`);
  }
}

function appendHistory(quota) {
  try {
    rotateHistoryIfNeeded();
    const rec = {
      ts: Date.now(),
      iso: new Date().toISOString(),
      session_usage: quota.five_hour.used_pct,
      weekly_usage: quota.weekly.used_pct,
      // 当前窗口结束时间（权威 resets_at / 本地锚点），供历史图表在窗口结束时归零
      session_reset_at: quota.five_hour.reset_at || null,
      weekly_reset_at: quota.weekly.reset_at || null,
      cost: quota.cost ?? null,
      period: quota.periodType ?? null,
      // 数据来源与模式（balance=新 /api/balance；usage=旧结构兜底；credit=USD 余额制）
      source: quota.source ?? null,
      mode: quota.mode ?? null,
      requests24h: quota.requests24h ?? null,
    };
    fs.appendFileSync(HISTORY_FILE(), JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.error('写入配额历史失败:', e);
  }
}

function openHistoryFile() {
  const f = HISTORY_FILE();
  if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
  shell.openPath(f);
}

// ─── 多语言 ─────────────────────────────────────────────
const I18N = {
  zh: {
    tooltip: 'Ollama · 用量',
    refresh: '立即刷新',
    history: '额度历史',
    historyFile: '打开历史原始文件',
    detail: 'NewAPI 数据看板',
    settings: '设置 API Key…',
    about: '关于',
    quit: '退出',
    statusOk: '正常',
    statusTight: '紧张',
    statusExhausted: '即将用尽',
    statusExpired: 'Key 无效或过期',
    statusFailed: '获取失败',
    statusIncomplete: '未配置 Key',
    label5h: '5h',
    labelWeekly: '每周',
    updated: '刚刚更新',
    openAtLogin: '开机启动',
  },
  en: {
    tooltip: 'Ollama · Usage',
    refresh: 'Refresh Now',
    history: 'Quota History',
    historyFile: 'Open raw history file',
    detail: 'NewAPI Dashboard',
    settings: 'Set API Key…',
    about: 'About',
    quit: 'Quit',
    statusOk: 'Healthy',
    statusTight: 'Tight',
    statusExhausted: 'Almost exhausted',
    statusExpired: 'Key invalid/expired',
    statusFailed: 'Fetch failed',
    statusIncomplete: 'No key configured',
    label5h: '5h',
    labelWeekly: 'Weekly',
    updated: 'Updated just now',
    openAtLogin: 'Open at login',
  },
};

function getLang() {
  return store.get('lang') || (app.getLocale().startsWith('zh') ? 'zh' : 'en');
}
function t(key) {
  return (I18N[getLang()] || I18N.en)[key] || key;
}

// ─── 额度告警通知（周额度 >=70% / >=90%，按窗口 reset_at 去重）──────
function showNotification(title, body) {
  try {
    if (!Notification.isSupported()) return;
    new Notification({
      title,
      body,
      icon: path.join(__dirname, 'assets', 'ollama-icon.png'),
    }).show();
  } catch (e) {
    log(`notification failed: ${e && e.message ? e.message : e}`);
  }
}

function maybeNotifyQuota(quota) {
  const weekly = quota && quota.weekly;
  if (!weekly || typeof weekly.used_pct !== 'number') return;
  const resetAt = weekly.reset_at || '';
  let state = store.get('alertState') || {};
  if (!state || typeof state !== 'object' || state.weeklyResetAt !== resetAt) {
    state = { weeklyResetAt: resetAt, alerted: [] };
  }
  const alerted = Array.isArray(state.alerted) ? state.alerted : [];
  const crossed = [70, 90].filter((th) => weekly.used_pct >= th && !alerted.includes(th));
  if (!crossed.length) return;
  for (const th of crossed) alerted.push(th);
  const top = Math.max(...crossed);
  const zh = getLang() === 'zh';
  showNotification(
    zh ? 'Ollama 额度提醒' : 'Ollama quota alert',
    zh
      ? `每周额度已用 ${weekly.used_pct}%，已触发 ${top}% 提醒阈值`
      : `Weekly quota at ${weekly.used_pct}% (crossed ${top}% alert threshold)`
  );
  store.set('alertState', { weeklyResetAt: resetAt, alerted });
}

// ─── 托盘图标（状态角标）────────────────────────────────
// 4 个变体的 nativeImage 进程内缓存一次；变体没变就不 setImage。
const trayIcons = createTrayIcons({
  nativeImage,
  assetsDir: path.join(__dirname, 'assets'),
  templateImage: process.platform === 'darwin',
});
function loadTrayIcon(variant) {
  return trayIcons.load(variant);
}
function updateTrayIcon(quota, errCode) {
  if (!tray) return;
  trayIcons.update(tray, trayVariantFor(quota, errCode));
}

function buildTrayMenu() {
  if (!tray) return;
  const items = [
    { label: t('refresh'), click: () => refreshQuota(true) },
    { type: 'separator' },
    { label: t('history'), click: () => openHistoryWindow() },
    { label: t('historyFile'), click: () => openHistoryFile() },
  ];
  // 数据看板属于可选功能：仅在配置了 NewAPI 凭证时显示入口
  // 打开时定位到上次停留的标签（额度 Tab 不需要 NewAPI 凭证，但仍由本项承载）
  if (newapiConfig().hasCreds) {
    items.push({ label: t('detail'), click: () => openDetail(detailTab.loadDetailTab(store)) });
  }
  items.push(
    { type: 'separator' },
    { label: t('settings'), click: () => openSettings() },
    {
      label: t('openAtLogin'),
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { type: 'separator' },
    { label: t('about'), click: () => openAbout() },
    { type: 'separator' },
    { label: t('quit'), click: () => app.quit() }
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  tray = new Tray(loadTrayIcon('idle'));
  trayIcons.markApplied('idle'); // 构造时已带 idle 图标，避免首轮刷新重复 setImage
  buildTrayMenu();

  tray.on('mouse-enter', (_e, position) => {
    if (position) lastTrayBounds = position;
    clearTimeout(hideTimer);
    showPopup(position || lastTrayBounds);
  });
  tray.on('mouse-leave', () => {
    hideTimer = setTimeout(() => hidePopup(), 200);
  });
  tray.on('click', (_e, bounds) => {
    if (bounds) lastTrayBounds = bounds;
    if (isPopupVisible) hidePopup();
    else showPopup(bounds || lastTrayBounds);
  });
}

// ─── 弹出窗口 ──────────────────────────────────────────
function getPopupStaleMs() {
  return Math.max(5, store.get('popupRefreshStaleSec') || 30) * 1000;
}
function maybeRefreshOnPopupShow() {
  if (Date.now() - lastFetchedAt > getPopupStaleMs()) void refreshQuota();
}

function createPopupWindow() {
  const win = new BrowserWindow({
    width: 360,
    height: 456,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  popupWindow = win;
  win.loadFile(path.join(__dirname, 'renderer', 'popup.html'));
  win.on('mouseleave', () => { hideTimer = setTimeout(() => hidePopup(), 200); });
  win.on('mouseenter', () => { clearTimeout(hideTimer); });
  // 窗口被 destroy 后清掉引用，避免后续 getSize()/send() 打到已销毁对象。
  // 按实例比对：旧窗口延迟到达的 closed 不得把已重建的新引用抹掉。
  win.on('closed', () => {
    if (popupWindow === win) {
      popupWindow = null;
      isPopupVisible = false;
    }
  });
  return win;
}

// 拿到可用弹窗：存活则复用；引用还在但已销毁则重建（自愈）
function ensurePopupWindow() {
  const res = ensureUsableWindow({
    get: () => popupWindow,
    set: (win) => { popupWindow = win; },
    create: () => createPopupWindow(),
  });
  if (res.staleDestroyed) log('popup window was destroyed, recreated');
  return res.window;
}

function showPopup(position) {
  if (!tray) return;
  // popupWindow 可能已被 destroy：先自愈重建，再定位/显示，否则 getSize() 会抛
  const win = ensurePopupWindow();
  if (!isWindowAlive(win)) return;
  if (!position) position = lastTrayBounds || { x: 0, y: 0 };
  const [width, height] = win.getSize();
  const display = screen.getDisplayNearestPoint(position);
  let x = Math.round(position.x - width / 2);
  let y = Math.round(position.y - height - 8);
  const wa = display.workArea;
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - width - 8));
  if (y < wa.y + 8) y = position.y + 32;
  win.setPosition(x, y, false);
  win.showInactive();
  win.setAlwaysOnTop(true, 'floating');
  isPopupVisible = true;
  if (lastError) safeSend(win, (wc) => wc.send('quota-error', lastError, getLang()));
  else if (currentQuota) safeSend(win, (wc) => wc.send('quota-update', currentQuota, getLang()));
  maybeRefreshOnPopupShow();
}
function hidePopup() {
  if (!isWindowAlive(popupWindow)) { popupWindow = null; isPopupVisible = false; return; }
  popupWindow.hide();
  isPopupVisible = false;
}

// ─── 设置窗口 ──────────────────────────────────────────
function openSettings() {
  if (settingsWindow) { settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({
    width: 520,
    height: 760,
    resizable: true,
    minimizable: false,
    maximizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
    icon: nativeImage.createFromPath(path.join(__dirname, 'assets', 'ollama-icon.png')),
  });
  settingsWindow.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWindow.once('ready-to-show', () => {
    settingsWindow.show();
    settingsWindow.webContents.send('settings-init', {
      hasKey: !!getApiKey(),
      lang: getLang(),
    });
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

// ─── 关于窗口 ──────────────────────────────────────────
function openAbout() {
  const aboutWindow = new BrowserWindow({
    width: 420,
    height: 240,
    resizable: false,
    minimizable: false,
    maximizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
    icon: nativeImage.createFromPath(path.join(__dirname, 'assets', 'ollama-icon.png')),
  });
  aboutWindow.loadFile(path.join(__dirname, 'renderer', 'about.html'));
  // 版本号取自 package.json，避免 HTML 里硬编码过时
  aboutWindow.webContents.on('did-finish-load', () => {
    aboutWindow.webContents
      .executeJavaScript(`document.querySelector('.ver').textContent = 'v${app.getVersion()}'`)
      .catch(() => {});
  });
}

// ─── 额度历史窗口（本地快照趋势图，不依赖 NewAPI）──────────────
let historyWindow = null;
let historyCache = null;
const HISTORY_RANGES = new Set(['24h', '7d', '30d', 'all']);

function openHistoryWindow() {
  if (historyWindow && !historyWindow.isDestroyed()) {
    historyWindow.show();
    historyWindow.focus();
    return;
  }
  historyWindow = new BrowserWindow({
    width: 1000,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    resizable: true,
    minimizable: true,
    maximizable: true,
    backgroundColor: '#f7f4f2',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
    icon: nativeImage.createFromPath(path.join(__dirname, 'assets', 'ollama-icon.png')),
  });
  historyWindow.loadFile(path.join(__dirname, 'renderer', 'history.html'));
  historyWindow.once('ready-to-show', () => {
    if (historyWindow && !historyWindow.isDestroyed()) historyWindow.show();
  });
  historyWindow.on('closed', () => { historyWindow = null; });
}

function loadHistoryView(range) {
  const dir = app.getPath('userData');
  const sig = historyLib.historyFilesSignature(dir);
  if (!historyCache || historyCache.sig !== sig) {
    historyCache = { sig, records: historyLib.loadHistoryRecords(dir) };
  }
  const r = HISTORY_RANGES.has(range) ? range : '7d';
  return historyLib.buildHistoryView(historyCache.records, r, Date.now());
}

// ─── NewAPI 会话缓存（refresh 优先，401 时续期重试一次）─────────────────
// NewAPI v1.0 每次 login 都新建一条 30 天会话，单用户活跃会话默认上限 50
// （AUTH_SESSION_LIMIT）。登录响应里的 new_api_refresh cookie 持久化后，
// 统一用 /api/user/auth/refresh 续期，只有 refresh 失效时才重新 login。
// access_token 默认 15 分钟过期：TTL 取响应里的 access_expires_at，缺失按 10 分钟兜底，
// 且总在过期前 60 秒提前续期。
const NEWAPI_TOKEN_FALLBACK_TTL_MS = 10 * 60 * 1000;
const NEWAPI_TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
let newapiToken = '';
let newapiTokenExpiresAt = 0;
let newapiLoginPromise = null;

// 只清内存里的 access token（保留 refresh token，供 401 后走 refresh）
function resetNewapiSession() {
  newapiToken = '';
  newapiTokenExpiresAt = 0;
}

// 会话彻底失效：连同持久化的 refresh token 一起清掉
function dropNewapiSession() {
  resetNewapiSession();
  newapi.clearSession();
  setNewapiRefreshToken('');
  store.set('newapiSessionSid', '');
}

// 鉴权失效判断：401，或 AUTH_UNAUTHORIZED / AUTH_SESSION_MISMATCH / AUTH_SESSION_REVOKED
function isNewapiAuthError(e) {
  if (!e) return false;
  if (Number(e.status) === 401) return true;
  const code = String(e.code || '');
  if (code === 'AUTH_UNAUTHORIZED' || code === 'AUTH_SESSION_MISMATCH' || code === 'AUTH_SESSION_REVOKED') return true;
  const msg = String(e.message || e);
  return /401|unauthorized|未登录/i.test(msg);
}

// 确保拿到可用 access token：有 refresh token 先 refresh（不新建会话），失败再 login；
// 并发调用共享同一次续期，避免触发登录限流。
async function ensureNewapiSession(force) {
  const cfg = newapiConfig();
  if (!cfg.hasCreds) throw new Error('NO_CONFIG');
  const fresh = !!newapiToken && Date.now() < newapiTokenExpiresAt - NEWAPI_TOKEN_REFRESH_MARGIN_MS;
  if (!force && fresh) return newapiToken;
  if (newapiLoginPromise) return newapiLoginPromise;
  newapiLoginPromise = (async () => {
    // 启动/续期路径：内网 http 由 setEndpoint 自行放行（ep.privateHost），公网 http 才需要
    // newapiInsecureOrigin 里记录的确认；这里传 cfg.allowInsecure 只是把确认状态带过去。
    newapi.setEndpoint(cfg.baseUrl, { allowInsecure: cfg.allowInsecure });
    if (newapi.getSession().refreshToken) {
      try {
        await newapi.refresh();
        persistNewapiSession();
        return newapiToken;
      } catch (e) {
        // 网络/服务异常直接抛出：不要误判成会话失效而多 login 一条会话
        if (!isNewapiAuthError(e)) throw e;
        dropNewapiSession();
      }
    }
    const r = await newapi.login(cfg.username, cfg.password);
    // 契约：login 返回 { token, expiresAt }；兼容旧实现直接返回 token 字符串
    newapiToken = (r && r.token) || (typeof r === 'string' ? r : '');
    const exp = (r && Number(r.expiresAt)) || 0;
    newapiTokenExpiresAt = exp > 0 ? exp : Date.now() + NEWAPI_TOKEN_FALLBACK_TTL_MS;
    persistNewapiSession();
    return newapiToken;
  })().finally(() => { newapiLoginPromise = null; });
  return newapiLoginPromise;
}

// 统一请求包装：token 过期（401）时清 access token 并续期（refresh 优先）后重试一次
async function withNewapiSession(fn) {
  await ensureNewapiSession(false);
  const usedToken = newapi.getAccessToken();
  try {
    return await fn();
  } catch (e) {
    if (!isNewapiAuthError(e)) throw e;
    // 看板三路并发时可能同时收到 401：晚到的 401 不再清掉别人刚续上的 token，
    // 否则会多走一次 refresh；直接用新 token 重试
    if (newapi.getAccessToken() === usedToken) {
      resetNewapiSession();
      await ensureNewapiSession(true);
    }
    return await fn();
  }
}

// ─── NewAPI 数据看板聚合 ────────────────────────────────
// 看板 IPC 共用：dashboard/stat/self 三路并发（3 RTT → 1 RTT），成功返回
// { ok, view, user }，失败返回 { ok:false, code }；stat/self 失败不阻断看板
async function dashboardResult(range) {
  try {
    const { view, user } = await dashboardLib.loadDashboard({
      range,
      nowMs: Date.now(),
      fetchDashboard: (p) => withNewapiSession(() => newapi.fetchDashboard(p)),
      fetchLogStat: (p) => withNewapiSession(() => newapi.fetchLogStat(p)),
      // 剩余额度卡随看板一起刷新（quota/usedQuota 来自 /api/user/self）
      fetchSelf: () => withNewapiSession(() => newapi.fetchSelf()),
      onError: (kind, e) => log(`newapi ${kind} failed: ${e && e.message || e}`),
    });
    broadcastDetailUpdate({ view, user });
    return { ok: true, view, user };
  } catch (e) {
    const code = (e && e.message) || 'FAILED';
    log(`newapi dashboard failed (${range}): ${code}`);
    return { ok: false, code };
  }
}

// 看板数据更新后推给详情窗口；渲染层用 lastRequestAt 过滤自己请求的回声，避免自激
function broadcastDetailUpdate(payload) {
  if (!detailWindow || detailWindow.isDestroyed()) return;
  try {
    detailWindow.webContents.send('detail-update', payload);
  } catch (e) {
    log(`detail-update send failed: ${e && e.message || e}`);
  }
}

// 额度更新/失败后同步给详情窗（额度标签与托盘弹窗同源）
function broadcastDetailQuota(channel, ...args) {
  if (!detailWindow || detailWindow.isDestroyed()) return;
  try {
    detailWindow.webContents.send(channel, ...args);
  } catch (e) {
    log(`${channel} send failed: ${e && e.message || e}`);
  }
}

// ─── 数据看板窗口 ──────────────────────────────────────
let detailWindow = null;

// tab 缺省时读持久化的上次标签；显式传入则以其为准
function openDetail(tab) {
  const target = detailTab.normalizeDetailTab(tab || detailTab.loadDetailTab(store));
  if (detailWindow && !detailWindow.isDestroyed()) {
    detailWindow.show();
    detailWindow.focus();
    broadcastDetailQuota('detail-init-tab', target);
    return;
  }
  detailWindow = new BrowserWindow({
    width: 1000,
    height: 780,
    resizable: true,
    minimizable: true,
    maximizable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
    icon: nativeImage.createFromPath(path.join(__dirname, 'assets', 'ollama-icon.png')),
  });
  // 初始标签同时走 URL 查询参数（渲染层读取，不依赖 IPC 时序）与 did-finish-load 推送
  detailWindow.loadFile(path.join(__dirname, 'renderer', 'detail.html'), { query: { tab: target } });
  // 页面加载完再推初始标签，避免渲染层还没订阅；preload 会缓存并在订阅时回放
  detailWindow.webContents.on('did-finish-load', () => {
    broadcastDetailQuota('detail-init-tab', target);
  });
  detailWindow.once('ready-to-show', () => {
    detailWindow.show();
    // 初始数据由 detail.js 通过 newapiDashboard() 拉取，避免这里重复请求
  });
  detailWindow.on('closed', () => { detailWindow = null; });
}

// ─── 刷新配额 ──────────────────────────────────────────
function refreshQuota(force) {
  if (refreshPromise) return refreshPromise; // 并发调用共享同一次刷新结果
  // 失败退避中：非强制(手动)刷新则跳过，防止断网/限流时狂刷
  if (!force && Date.now() < nextRetryAt) {
    return Promise.resolve({ ok: false, quota: currentQuota, error: lastError || 'BACKOFF' });
  }

  refreshPromise = (async () => {
    if (popupWindow && isPopupVisible) {
      safeSend(popupWindow, (wc) => wc.send('quota-refreshing', getLang()));
    }
    try {
      currentQuota = await fetchQuota();
      lastFetchedAt = Date.now();
      failCount = 0;
      nextRetryAt = 0;
      lastError = null;
      // 锚点 + usage 快照：比较后写、合并成一次全量写（都没变化时 0 次落盘）
      const updates = applyFixedResetAnchor(currentQuota);
      const snapshot = buildSnapshot(store, currentQuota, Date.now());
      if (snapshot) updates.lastQuotaSnapshot = snapshot;
      writeBatch(store, updates);
      updateTrayIcon(currentQuota);
      appendHistory(currentQuota);
      maybeNotifyQuota(currentQuota);
      if (popupWindow && isPopupVisible) {
        safeSend(popupWindow, (wc) => wc.send('quota-update', currentQuota, getLang()));
      }
      // 详情窗「额度」标签与弹窗同源：打开着就一起刷新
      broadcastDetailQuota('quota-update', currentQuota, getLang());
      return { ok: true, quota: currentQuota, error: null };
    } catch (e) {
      console.error('刷新配额失败:', e);
      const code = (e && e.message) || 'FAILED';
      lastError = code;
      // 指数退避：30s 起，每次 ×2，封顶 10 分钟
      failCount += 1;
      const delay = Math.min(30_000 * Math.pow(2, failCount - 1), 600_000);
      nextRetryAt = Date.now() + delay;
      log(`refresh failed code=${code} retryIn=${(delay / 1000).toFixed(0)}s err=${String(e && e.message || e)}`);
      updateTrayIcon(null, code);
      if (popupWindow && isPopupVisible) {
        safeSend(popupWindow, (wc) => wc.send('quota-error', code, getLang()));
      }
      broadcastDetailQuota('quota-error', code, getLang());
      return { ok: false, quota: currentQuota, error: code };
    }
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

function scheduleRefreshTimer() {
  if (refreshTimer) clearInterval(refreshTimer);
  const interval = Math.max(10, store.get('refreshInterval') || 60) * 1000;
  refreshTimer = setInterval(() => { void refreshQuota(); }, interval);
}

// 强制刷新：若已有刷新在途，等它结束后再按最新配置/Key 重新抓一次
async function forceRefresh() {
  if (refreshPromise) {
    try { await refreshPromise; } catch {}
  }
  return refreshQuota(true);
}

// ─── IPC ───────────────────────────────────────────────
ipcMain.handle('quota:state', async () => {
  if (refreshPromise) {
    try { await refreshPromise; } catch {}
  }
  return { ok: !lastError && !!currentQuota, quota: currentQuota, error: lastError };
});
ipcMain.handle('quota:refresh', async () => await forceRefresh()); // 用户主动刷新：强制，跳过退避
ipcMain.handle('settings:saveKey', async (_e, key) => {
  const trimmed = String(key || '').trim();
  if (!validateApiKey(trimmed).ok) return { ok: false, error: 'KEY_FORMAT' };
  setSecureKey(trimmed);
  return await forceRefresh();
});
ipcMain.handle('settings:clearKey', async () => {
  setSecureKey('');
  currentQuota = null;
  lastFetchedAt = 0;
  lastError = 'NO_KEY';
  failCount = 0;
  nextRetryAt = 0;
  writeIfChanged(store, 'lastQuotaSnapshot', {});
  updateTrayIcon(null, 'NO_KEY');
  if (popupWindow && isPopupVisible) {
    safeSend(popupWindow, (wc) => wc.send('quota-error', 'NO_KEY', getLang()));
  }
  broadcastDetailQuota('quota-error', 'NO_KEY', getLang());
  return { ok: true, hasKey: !!getApiKey() };
});
ipcMain.handle('settings:hasKey', async () => ({ hasKey: !!getApiKey() }));
ipcMain.handle('settings:getPrefs', async () => ({
  refreshInterval: store.get('refreshInterval') || 60,
  popupRefreshStaleSec: store.get('popupRefreshStaleSec') || 30,
}));
ipcMain.handle('settings:savePrefs', async (_e, prefs) => {
  const refreshInterval = Math.max(10, Math.round(Number(prefs && prefs.refreshInterval) || 60));
  const popupRefreshStaleSec = Math.max(5, Math.round(Number(prefs && prefs.popupRefreshStaleSec) || 30));
  store.set('refreshInterval', refreshInterval);
  store.set('popupRefreshStaleSec', popupRefreshStaleSec);
  scheduleRefreshTimer();
  return { ok: true, refreshInterval, popupRefreshStaleSec };
});
ipcMain.handle('settings:setLang', async (_e, lang) => {
  store.set('lang', lang === 'zh' ? 'zh' : 'en');
  buildTrayMenu();
  if (popupWindow) {
    safeSend(popupWindow, (wc) => wc.send('quota-lang', getLang()));
  }
  if (historyWindow && !historyWindow.isDestroyed()) {
    historyWindow.webContents.send('quota-lang', getLang());
  }
  return { ok: true, lang: getLang() };
});
ipcMain.handle('settings:openKeysPage', async () => {
  await shell.openExternal(OLLAMA_KEYS_URL);
  return { ok: true };
});
ipcMain.handle('app:getLang', () => getLang());

// ─── NewAPI 凭证 + 数据看板 IPC ───────────────────────────
// 窗口可能已销毁：没有 parent 时退回无父窗口的对话框
function showMessageBox(win, options) {
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

// 公网明文 http 首次保存需要用户显式确认（P13）：确认的 origin 存进 newapiInsecureOrigin，同源后续不再弹。
// 内网 http（RFC1918 / 回环 / 链路本地）不走这里，见 lib/newapi.js 的 isPrivateHost。
// 渲染层无法自行放行：确认只能来自这个原生对话框。
async function confirmInsecureEndpoint(win, url) {
  const zh = getLang() === 'zh';
  const { response } = await showMessageBox(win, {
    type: 'warning',
    buttons: zh ? ['取消', '仍要使用明文 http'] : ['Cancel', 'Use plaintext http'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: zh ? 'NewAPI 地址不是 https' : 'NewAPI URL is not https',
    message: zh ? `将以明文 http 连接 ${url}` : `Connecting to ${url} over plaintext http`,
    detail: zh
      ? '管理员账号和密码会以明文经过网络，同网段的任何人都可能截获。建议先给 NewAPI 配置 https 再保存。'
      : 'The admin username and password will travel unencrypted; anyone on the same network can capture them. Configure https for NewAPI first if possible.',
  });
  return response === 1;
}

// 保存被拒时用原生对话框告知原因（渲染层只显示通用的 Failed）
async function showNewapiSaveError(win, detail) {
  const zh = getLang() === 'zh';
  await showMessageBox(win, {
    type: 'error',
    buttons: [zh ? '知道了' : 'OK'],
    defaultId: 0,
    noLink: true,
    title: zh ? 'NewAPI 配置未保存' : 'NewAPI config not saved',
    message: zh ? '配置未保存' : 'Configuration was not saved',
    detail,
  });
}

ipcMain.handle('newapi:saveConfig', async (e, { baseUrl, username, password } = {}) => {
  const win = BrowserWindow.fromWebContents(e.sender) || undefined;
  const ep = newapi.inspectEndpoint(baseUrl);
  if (!ep.ok) {
    await showNewapiSaveError(win, ep.reason);
    return { ok: false, error: ep.code, message: ep.reason };
  }
  const pwd = String(password || '');
  // P14：safeStorage 不可用时拒绝把管理员密码写成明文
  if (pwd && !secretStore.isEncryptionAvailable(safeStorage)) {
    warnSafeStorageUnavailable('NewAPI password');
    const detail = getLang() === 'zh'
      ? '本机安全存储（safeStorage）不可用（Linux 上通常是缺少 keyring）。为免管理员密码明文落盘，本次配置未保存。请先安装/启用系统密钥环后重试。'
      : 'OS secure storage (safeStorage) is unavailable (usually a missing keyring on Linux). The config was not saved to avoid writing the admin password in plaintext. Install/enable a system keyring and retry.';
    await showNewapiSaveError(win, detail);
    return {
      ok: false,
      error: secretStore.NO_SAFE_STORAGE,
      message: '本机安全存储（safeStorage）不可用，拒绝以明文保存 NewAPI 密码',
    };
  }
  // P13 + 内网豁免：公网 http 需要用户显式确认；内网 http（RFC1918 / 回环 / 链路本地）
  // 同一局域网内已经是私有信道，直接放行，不弹 confirmInsecureEndpoint。
  const confirmedOrigin = store.get('newapiInsecureOrigin') || '';
  let insecureConfirmed = !newapi.needsInsecureConfirmation(ep, confirmedOrigin);
  if (!insecureConfirmed) {
    insecureConfirmed = await confirmInsecureEndpoint(win, ep.url);
    if (!insecureConfirmed) {
      return { ok: false, error: 'INSECURE_ENDPOINT', requiresConfirmation: true };
    }
  }
  // 凭证变更前先吊销本应用旧会话，主动释放服务端会话名额（失败不影响保存）
  try { await newapi.logout(); } catch { /* 忽略：旧会话可能已失效 */ }
  store.set('newapiInsecureOrigin', ep.insecure && !ep.privateHost && insecureConfirmed ? ep.origin : '');
  store.set('newapiBaseUrl', ep.url);
  store.set('newapiUsername', String(username || '').trim());
  setNewapiPassword(pwd);
  dropNewapiSession(); // 凭证变更：丢弃旧 token 与 refresh token
  buildTrayMenu();
  return { ok: true, config: newapiConfig() };
});
ipcMain.handle('newapi:clearConfig', async () => {
  try { await newapi.logout(); } catch { /* 忽略 */ }
  store.set('newapiBaseUrl', '');
  store.set('newapiUsername', '');
  store.set('newapiPassword', '');
  store.set('newapiInsecureOrigin', '');
  dropNewapiSession();
  buildTrayMenu();
  return { ok: true, config: newapiConfig() };
});
ipcMain.handle('newapi:config', async () => ({ config: newapiConfig() }));

// 登录态 + 当前用户信息
ipcMain.handle('newapi:status', async () => {
  const cfg = newapiConfig();
  const config = { hasCreds: cfg.hasCreds, baseUrl: cfg.baseUrl, username: cfg.username };
  if (!cfg.hasCreds) return { ok: false, config, user: null, error: 'NO_CONFIG' };
  try {
    const user = await withNewapiSession(() => newapi.fetchSelf());
    return { ok: true, config, user };
  } catch (e) {
    const code = (e && e.message) || 'FAILED';
    log(`newapi status failed: ${code}`);
    return { ok: false, config, user: null, error: code };
  }
});

// 数据看板：时间窗口 → 全局聚合行 + stat → view
ipcMain.handle('newapi:dashboard', async (_e, range) => dashboardResult(range));

// 使用日志：分页
ipcMain.handle('newapi:logs', async (_e, opts) => {
  const { range, page, pageSize, model } = opts || {};
  try {
    const win = newapiView.rangeWindow(range, Date.now());
    const result = await withNewapiSession(() => newapi.fetchLogs({
      startMs: win.startMs,
      endMs: win.endMs,
      page: Math.max(1, Math.round(Number(page) || 1)),
      pageSize: Math.min(200, Math.max(1, Math.round(Number(pageSize) || 50))),
      // 服务端模型过滤（model_name），total 随过滤变化
      model: String(model || '').trim().slice(0, 100),
    }));
    return { ok: true, result };
  } catch (e) {
    const code = (e && e.message) || 'FAILED';
    log(`newapi logs failed: ${code}`);
    return { ok: false, code };
  }
});

ipcMain.handle('history:open', async () => { openHistoryWindow(); return { ok: true }; });
ipcMain.handle('history:load', async (_e, range) => loadHistoryView(range));
// 兼容旧渲染层：detail:refresh 返回默认 7d 看板视图
ipcMain.handle('detail:refresh', async () => dashboardResult('7d'));
ipcMain.handle('detail:open', async () => { openDetail(); return { ok: true }; });
// 详情窗切换标签后持久化，供托盘「详情」下次打开定位；只接受详情窗自己的发送方
ipcMain.on('detail:set-tab', (e, tab) => {
  if (!detailWindow || detailWindow.isDestroyed() || e.sender !== detailWindow.webContents) return;
  detailTab.saveDetailTab(store, tab);
});

// ─── 生命周期 ──────────────────────────────────────────
// 单实例锁：避免重复打开多个托盘图标
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // showPopup 内部已做存活判定与自愈，不再需要外部 isDestroyed 预检
    if (tray) showPopup(lastTrayBounds);
  });
  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('com.anaconda110.ollama-tray');
    createTray();
    createPopupWindow();
    refreshQuota();
    scheduleRefreshTimer();
  });
}

app.on('window-all-closed', () => {
  // 托盘常驻应用：窗口关闭不退出（由托盘菜单「退出」结束进程）
});
app.on('activate', () => {
  // 重建前先销毁旧窗口：旧引用可能已 destroy，存活时也避免叠出第二个 popup
  if (isWindowAlive(popupWindow)) {
    popupWindow.destroy();
  }
  popupWindow = null;
  isPopupVisible = false;
  createPopupWindow();
});

if (process.platform === 'darwin') app.dock.hide();
