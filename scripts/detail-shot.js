// 用真实 NewAPI 数据加载看板页并截图，验证 UI 渲染（不改动应用本身）。
// 运行：npx electron scripts/detail-shot.js [输出路径]
// 会话来源：复用主程序持久化的 new_api_refresh（走 /api/user/auth/refresh），
// 不在这里重新 login——否则每跑一次截图就会多一条服务端会话，累积触发 409 AUTH_SESSION_LIMIT。
// 没有可复用会话时会跳过并提示「需要先运行主程序登录一次」。

const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const Store = require('electron-store');
const path = require('path');
const os = require('os');
const fs = require('fs');

// 与打包版保持同一份配置目录
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
app.setPath('userData', path.join(APPDATA, 'ollama-tray'));

const ROOT = path.join(__dirname, '..');
const newapi = require(path.join(ROOT, 'lib', 'newapi'));
const newapiView = require(path.join(ROOT, 'lib', 'newapi-view'));

const OUT = process.argv[2] || path.join(ROOT, 'dist', 'detail-shot.png');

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

// 只续期既有会话，不新建：refresh 轮换后的 token 写回配置，供下次复用
async function ensureSession() {
  if (sessionReady) return;
  const ep = newapi.inspectEndpoint(cfg.baseUrl);
  newapi.setEndpoint(cfg.baseUrl, {
    allowInsecure: ep.ok && ep.insecure && (ep.privateHost || ep.origin === (store.get('newapiInsecureOrigin') || '')),
  });
  await newapi.refresh();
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

app.whenReady().then(async () => {
  store = new Store({ name: 'ollama-tray-config' });
  const refreshRaw = decrypt(store.get('newapiRefreshToken') || '');
  cfg = {
    baseUrl: store.get('newapiBaseUrl') || '',
    username: store.get('newapiUsername') || '',
    hasCreds: !!(store.get('newapiBaseUrl') || '') && !!refreshRaw,
  };
  if (!cfg.hasCreds) {
    console.log('需要先运行主程序登录一次：配置里没有可复用的 NewAPI 会话（newapiRefreshToken 缺失或无法解密），跳过截图。');
    app.exit(2);
    return;
  }
  newapi.setSession({ refreshToken: refreshRaw, sid: store.get('newapiSessionSid') || '' });
  try {
    await ensureSession();
  } catch (e) {
    console.log(`需要先运行主程序登录一次：会话续期失败（${(e && (e.code || e.status || e.message)) || e}），跳过截图。`);
    app.exit(2);
    return;
  }

  ipcMain.handle('newapi:status', async () => {
    if (!cfg.hasCreds) return { ok: false, error: 'NO_CONFIG', config: { hasCreds: false } };
    try {
      await ensureSession();
      const u = await newapi.fetchSelf();
      return { ok: true, config: { hasCreds: true, baseUrl: cfg.baseUrl, username: cfg.username }, user: u };
    } catch (e) {
      return { ok: false, code: e.message, config: { hasCreds: true, baseUrl: cfg.baseUrl, username: cfg.username } };
    }
  });

  const dashboard = async (range) => {
    try {
      await ensureSession();
      return { ok: true, view: await buildView(range) };
    } catch (e) {
      return { ok: false, code: e.message };
    }
  };

  ipcMain.handle('newapi:dashboard', (_e, range) => dashboard(range));
  ipcMain.handle('detail:refresh', () => dashboard('7d'));
  ipcMain.handle('newapi:logs', async (_e, opts) => {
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
  ipcMain.handle('newapi:config', async () => ({ config: { hasCreds: cfg.hasCreds, baseUrl: cfg.baseUrl, username: cfg.username } }));
  ipcMain.handle('app:getLang', () => 'zh');

  const win = new BrowserWindow({
    width: 1000,
    height: 780,
    show: true,
    backgroundColor: '#f7f4f2',
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true },
  });

  await win.loadFile(path.join(ROOT, 'renderer', 'detail.html'));
  await new Promise((r) => setTimeout(r, 4000));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const dashImg = await win.webContents.capturePage();
  fs.writeFileSync(OUT, dashImg.toPNG());
  console.log('saved:', OUT);

  // 再截一张「使用日志」标签页
  const logsOut = OUT.replace(/\.png$/i, '-logs.png');
  try {
    const diag = await win.webContents.executeJavaScript(`(() => {
      const t = document.getElementById('tabLogs');
      const p = document.getElementById('panelLogs');
      const before = { tabClass: t ? t.className : 'MISSING', panelHidden: p ? p.hasAttribute('hidden') : 'MISSING' };
      if (t) t.click();
      return { before, after: {
        tabClass: t ? t.className : 'MISSING',
        panelHidden: p ? p.hasAttribute('hidden') : 'MISSING',
        dashHidden: document.getElementById('panelDashboard') ? document.getElementById('panelDashboard').hasAttribute('hidden') : 'MISSING',
      }};
    })()`);
    console.log('tab diag:', JSON.stringify(diag));
    await new Promise((r) => setTimeout(r, 2500));
    const logsImg = await win.webContents.capturePage();
    fs.writeFileSync(logsOut, logsImg.toPNG());
    console.log('saved:', logsOut);
  } catch (e) {
    console.log('logs tab screenshot skipped:', e && e.message);
  }

  app.exit(0);
});
