// 详情窗「额度」标签的端到端截图与校验（非产品代码）。
// 运行：npx electron scripts/quota-tab-shot.js [输出目录]
// 复用主程序持久化的 NewAPI 会话（只 refresh，不重新 login）与 Ollama API Key，
// 走真实数据渲染；截图用 Electron capturePage，不移动光标、不碰托盘。
// 覆盖三条验收：
//   1. 停在「额度」标签 → 截图；点「看板」→ 截图（1 次点击切换）
//   2. 额度标签数值与 lib/quota.fetchQuota() 一致（与托盘弹窗同源）
//   3. 切到额度 → 关窗 → 按持久化 detailTab 重开 → 仍停在额度

const { app, BrowserWindow, ipcMain, safeStorage, net } = require('electron');
const Store = require('electron-store');
const path = require('path');
const os = require('os');
const fs = require('fs');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
app.setPath('userData', path.join(APPDATA, 'ollama-tray'));

const ROOT = path.join(__dirname, '..');
const newapi = require(path.join(ROOT, 'lib', 'newapi'));
const newapiView = require(path.join(ROOT, 'lib', 'newapi-view'));
const quotaLib = require(path.join(ROOT, 'lib', 'quota'));
const detailTab = require(path.join(ROOT, 'lib', 'detail-tab'));

const OUT_DIR = process.argv[2] || path.join(ROOT, 'dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 兜底超时：任何一步卡住都不要挂死终端
setTimeout(() => {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(path.join(OUT_DIR, 'timeout.txt'), 'timeout after 120s\n'); } catch {}
  app.exit(4);
}, 120000);

function decrypt(raw) {
  if (!raw) return '';
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return raw;
  try { return safeStorage.decryptString(Buffer.from(raw, 'base64')); } catch { return ''; }
}
function encrypt(raw) {
  if (!raw || !safeStorage || !safeStorage.isEncryptionAvailable()) return raw || '';
  return safeStorage.encryptString(raw).toString('base64');
}

let store = null;
let cfg = { baseUrl: '', username: '', hasCreds: false };
let sessionReady = false;
let latestQuota = null;
let lastTabWrite = null;
let newapiError = null;
let sessionFailed = false;

async function ensureSession() {
  if (sessionReady) return;
  newapi.setEndpoint(cfg.baseUrl);
  try {
    await newapi.refresh();
  } catch (e) {
    // refresh 失效（会话被撤销/服务端异常）时用保存的密码登录一次；
    // 仅截图脚本走这条兜底，产品代码仍然 refresh 优先（见 main.js ensureNewapiSession）
    const pw = decrypt(store.get('newapiPassword') || '');
    if (!pw) throw e;
    await newapi.login(cfg.username, pw);
  }
  const s = newapi.getSession();
  store.set('newapiRefreshToken', encrypt(s.refreshToken || ''));
  store.set('newapiSessionSid', s.sessionId || '');
  sessionReady = true;
}

async function buildView(range) {
  const at = Date.now();
  const win = newapiView.rangeWindow(range, at);
  const rows = await newapi.fetchDashboard({ startMs: win.startMs, endMs: win.endMs, interval: win.interval });
  let stat = null;
  try {
    stat = await newapi.fetchLogStat({ startMs: win.startMs, endMs: win.endMs });
  } catch { /* 统计失败不阻断 */ }
  return newapiView.buildView({
    rows, range: win.range, startMs: win.startMs, endMs: win.endMs,
    interval: win.interval, stat, nowMs: at,
  });
}

// 与 main.js openDetail 相同的窗口参数与「初始标签」推送顺序
function createDetailWindow(initialTab) {
  const win = new BrowserWindow({
    width: 1000,
    height: 780,
    show: true,
    backgroundColor: '#f7f4f2',
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true },
  });
  // 与 main.js 一致：初始标签走 URL 查询参数，避免依赖 IPC 时序
  win.loadFile(path.join(ROOT, 'renderer', 'detail.html'), { query: { tab: initialTab } });
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.send('detail-init-tab', initialTab);
  });
  return win;
}

async function waitFor(win, expr, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await win.webContents.executeJavaScript(expr);
      if (v) return v;
    } catch { /* 页面还在加载 */ }
    await sleep(250);
  }
  return null;
}

async function readQuotaDom(win) {
  return win.webContents.executeJavaScript(`(() => {
    const t = (id) => { const el = document.getElementById(id); return el ? el.textContent.trim() : null; };
    const activeTab = [...document.querySelectorAll('#detailTabs .tab')].find((b) => b.classList.contains('active'));
    return {
      activeTab: activeTab ? activeTab.id : null,
      activeTabText: activeTab ? activeTab.textContent.trim() : null,
      panels: {
        dashboard: !document.getElementById('panelDashboard').hasAttribute('hidden'),
        logs: !document.getElementById('panelLogs').hasAttribute('hidden'),
        quota: !document.getElementById('panelQuota').hasAttribute('hidden'),
      },
      hero: t('qHeroNum'),
      heroLabel: t('qHeroLabel'),
      pct5h: t('qPct5h'),
      pctWeek: t('qPctWeek'),
      reset5h: t('qReset5h'),
      resetWeek: t('qResetWeek'),
      updated: t('qUpdated'),
      req24h: t('qReq24h'),
      row5h: t('qRow5h'),
      rowWeek: t('qRowWeek'),
      rowRemain: t('qRowRemain'),
      status: t('qStatusText'),
      rangeDisabled: [...document.querySelectorAll('.range-btn')].every((b) => b.disabled),
      footNote: t('footNote'),
    };
  })()`);
}

app.whenReady().then(async () => {
  // 脚本会主动关窗验证「重开停在额度」，不能让 Electron 默认在最后一个窗口关闭时退出
  app.on('window-all-closed', () => {});
  fs.mkdirSync(OUT_DIR, { recursive: true });
  store = new Store({ name: 'ollama-tray-config' });
  quotaLib.initStore(store, safeStorage);
  quotaLib.setFetchImpl((...args) => net.fetch(...args));
  // lib/newapi 走全局 fetch：与主进程一样用 Chromium 网络栈，避免本机 TLS 拦截
  global.fetch = (...args) => net.fetch(...args);

  const refreshRaw = decrypt(store.get('newapiRefreshToken') || '');
  cfg = {
    baseUrl: store.get('newapiBaseUrl') || '',
    username: store.get('newapiUsername') || '',
    hasCreds: !!store.get('newapiBaseUrl') && !!refreshRaw,
  };

  // Ollama 额度：真实拉一次，作为「与托盘弹窗一致」的对照基准
  try {
    latestQuota = await quotaLib.fetchQuota();
  } catch (e) {
    latestQuota = null;
    console.log('quota fetch failed:', (e && e.message) || e);
  }

  if (cfg.hasCreds) {
    newapi.setSession({ refreshToken: refreshRaw, sid: store.get('newapiSessionSid') || '' });
    try {
      await ensureSession();
    } catch (e) {
      newapiError = {
        status: e && e.status,
        code: e && e.code,
        message: e && e.message,
        serverMessage: e && e.serverMessage,
      };
      console.log('newapi session refresh failed:', JSON.stringify(newapiError));
      sessionFailed = true;
    }
  }

  let user = null;
  if (cfg.hasCreds) {
    try { user = await newapi.fetchSelf(); } catch { /* 用户信息失败不影响额度标签 */ }
  }

  ipcMain.handle('app:getLang', () => 'zh');
  // 与产品一致：凭证存在但会话失败时返回 ok:false + code，渲染层展示真实错误
  ipcMain.handle('newapi:status', async () => {
    if (!cfg.hasCreds) return { ok: false, error: 'NO_CONFIG', config: { hasCreds: false } };
    const config = { hasCreds: true, baseUrl: cfg.baseUrl, username: cfg.username };
    if (sessionFailed) return { ok: false, code: (newapiError && (newapiError.code || newapiError.message)) || 'FAILED', config };
    return { ok: true, config, user };
  });
  const dashboard = async (range) => {
    if (!cfg.hasCreds) return { ok: false, code: 'NO_CONFIG' };
    if (sessionFailed) return { ok: false, code: (newapiError && (newapiError.code || newapiError.message)) || 'FAILED' };
    try {
      await ensureSession();
      return { ok: true, view: await buildView(range), user };
    } catch (e) {
      return { ok: false, code: e.message };
    }
  };
  ipcMain.handle('newapi:dashboard', (_e, range) => dashboard(range));
  ipcMain.handle('detail:refresh', () => dashboard('7d'));
  ipcMain.handle('newapi:logs', async (_e, opts) => {
    if (!cfg.hasCreds) return { ok: false, code: 'NO_CONFIG' };
    if (sessionFailed) return { ok: false, code: (newapiError && (newapiError.code || newapiError.message)) || 'FAILED' };
    try {
      await ensureSession();
      const win = newapiView.rangeWindow(opts && opts.range, Date.now());
      const result = await newapi.fetchLogs({
        startMs: win.startMs, endMs: win.endMs,
        page: (opts && opts.page) || 1,
        pageSize: (opts && opts.pageSize) || 20,
        model: (opts && opts.model) || '',
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, code: e.message };
    }
  });
  ipcMain.handle('quota:state', async () => (
    latestQuota ? { ok: true, quota: latestQuota, error: null } : { ok: false, quota: null, error: 'NO_KEY' }
  ));
  ipcMain.handle('quota:refresh', async () => {
    try {
      latestQuota = await quotaLib.fetchQuota();
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send('quota-update', latestQuota, 'zh');
      }
      return { ok: true, quota: latestQuota, error: null };
    } catch (e) {
      return { ok: false, quota: latestQuota, error: (e && e.message) || 'FAILED' };
    }
  });
  ipcMain.on('detail:set-tab', (_e, tab) => {
    lastTabWrite = detailTab.saveDetailTab(store, tab);
  });

  // ── 1) 打开到「额度」标签（模拟托盘「详情」：store 里已存 quota）
  detailTab.saveDetailTab(store, 'quota');
  let win = createDetailWindow(detailTab.loadDetailTab(store));
  await waitFor(win, `(() => { const el = document.getElementById('qHeroNum'); return el && el.textContent.trim() !== '–'; })()`);
  await sleep(1200);
  const quotaShot = path.join(OUT_DIR, 'detail-quota-tab.png');
  fs.writeFileSync(quotaShot, (await win.webContents.capturePage()).toPNG());
  const quotaDom = await readQuotaDom(win);

  // ── 2) 一次点击切到「看板」
  await win.webContents.executeJavaScript(`document.getElementById('tabDashboard').click(); true`);
  await waitFor(win, `!document.getElementById('panelDashboard').hasAttribute('hidden')`);
  await sleep(2500);
  const dashShot = path.join(OUT_DIR, 'detail-dashboard-tab.png');
  fs.writeFileSync(dashShot, (await win.webContents.capturePage()).toPNG());
  const dashDom = await readQuotaDom(win);

  // ── 3) 切回额度 → 关窗 → 按持久化值重开 → 应停在额度
  await win.webContents.executeJavaScript(`document.getElementById('tabQuota').click(); true`);
  await sleep(600);
  const tabBeforeClose = (await readQuotaDom(win)).activeTab;
  win.close();
  await sleep(800);
  const persisted = detailTab.loadDetailTab(store);
  win = createDetailWindow(persisted);
  await waitFor(win, `(() => { const el = document.getElementById('qHeroNum'); return el && el.textContent.trim() !== '–'; })()`);
  await sleep(800);
  const reopenShot = path.join(OUT_DIR, 'detail-reopen-quota-tab.png');
  fs.writeFileSync(reopenShot, (await win.webContents.capturePage()).toPNG());
  const reopenDom = await readQuotaDom(win);

  // 键盘：Ctrl+Tab 从额度切到看板（在渲染进程派发合成 KeyboardEvent，不碰系统输入）
  await win.webContents.executeJavaScript(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true }));
    return true;
  })()`);
  await sleep(500);
  const afterCtrlTab = (await readQuotaDom(win)).activeTab;

  const summary = {
    newapiConfigured: cfg.hasCreds,
    newapiError,
    quotaSource: latestQuota ? {
      mode: latestQuota.mode,
      five_hour_pct: latestQuota.five_hour && latestQuota.five_hour.used_pct,
      weekly_pct: latestQuota.weekly && latestQuota.weekly.used_pct,
      updated_at: latestQuota.updated_at,
      requests24h: latestQuota.requests24h,
    } : null,
    quotaDom,
    dashDom,
    persistence: { tabBeforeClose, persisted, reopenedTab: reopenDom.activeTab, lastTabWrite },
    keyboard: { afterCtrlTab },
    screenshots: { quotaShot, dashShot, reopenShot },
  };
  const summaryPath = path.join(OUT_DIR, 'summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify(summary, null, 2));
  // app.exit 不等待 stdout 刷新，先等一拍再退出
  await sleep(300);
  app.exit(0);
}).catch((e) => {
  try { fs.writeFileSync(path.join(OUT_DIR, 'error.txt'), String((e && e.stack) || e)); } catch {}
  console.error('shot failed:', (e && e.stack) || e);
  app.exit(1);
});
