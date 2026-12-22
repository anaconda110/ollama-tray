// 用本机已保存的 NewAPI 凭证，验证「登录 → 用户 → 看板 → 日志 → 统计」整条链路。
// 运行：npx electron scripts/probe-newapi.js
// 输出只打印结构与统计值，不打印密码与 token。

const { app, safeStorage } = require('electron');
const Store = require('electron-store');
const path = require('path');
const os = require('os');

// 开发版 Electron 与打包版的 userData 目录名可能不同（productName vs name），
// 这里显式指向打包版实际使用的目录，保证读到同一份配置。
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
app.setPath('userData', path.join(APPDATA, 'ollama-tray'));

const ROOT = path.join(__dirname, '..');
const newapi = require(path.join(ROOT, 'lib', 'newapi'));
const view = require(path.join(ROOT, 'lib', 'newapi-view'));

function decrypt(raw) {
  if (!raw) return '';
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return raw;
  try { return safeStorage.decryptString(Buffer.from(raw, 'base64')); } catch { return ''; }
}

function encrypt(raw) {
  if (!raw || !safeStorage || !safeStorage.isEncryptionAvailable()) return raw || '';
  return safeStorage.encryptString(raw).toString('base64');
}

function brief(obj, depth = 0) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return { __array: obj.length, first: obj.length ? brief(obj[0], depth + 1) : null };
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (depth >= 2) { out[k] = Array.isArray(v) ? `[${v.length}]` : typeof v; continue; }
    out[k] = brief(v, depth + 1);
  }
  return out;
}

app.whenReady().then(async () => {
  const store = new Store({ name: 'ollama-tray-config' });
  const baseUrl = store.get('newapiBaseUrl') || '';
  const username = store.get('newapiUsername') || '';
  const password = decrypt(store.get('newapiPassword') || '');

  console.log('userData:', app.getPath('userData'));
  console.log('配置:', { baseUrl, username, hasPassword: !!password });
  if (!baseUrl || !username || !password) {
    console.error('缺少 NewAPI 配置，请先在设置页填写地址/账号/密码。');
    app.exit(2);
    return;
  }

  let failed = 0;
  const step = async (name, fn) => {
    try {
      const t0 = Date.now();
      const r = await fn();
      console.log(`\n[OK] ${name} (${Date.now() - t0}ms)`);
      console.log(JSON.stringify(brief(r), null, 2));
      return r;
    } catch (e) {
      failed++;
      console.log(`\n[FAIL] ${name}: ${e && e.message ? e.message : e}`);
      if (e && e.code === 'AUTH_SESSION_LIMIT') console.log(`   ${newapi.AUTH_SESSION_LIMIT_GUIDE}`);
      return null;
    }
  };

  const ep = newapi.inspectEndpoint(baseUrl);
  newapi.setEndpoint(baseUrl, {
    allowInsecure: ep.ok && ep.insecure && (ep.privateHost || ep.origin === (store.get('newapiInsecureOrigin') || '')),
  });
  // 优先复用上次留下的 refresh token：/api/user/auth/refresh 不新建服务端会话
  newapi.setSession({
    refreshToken: decrypt(store.get('newapiRefreshToken') || ''),
    sid: store.get('newapiSessionSid') || '',
  });
  const persistSession = () => {
    const s = newapi.getSession();
    store.set('newapiRefreshToken', encrypt(s.refreshToken || ''));
    store.set('newapiSessionSid', s.sessionId || '');
  };

  await step('auth (refresh 优先)', async () => {
    if (newapi.getSession().refreshToken) {
      try {
        const r = await newapi.refresh();
        persistSession();
        return { path: 'refresh', expiresAt: r.expiresAt, user: r.user && r.user.username };
      } catch (e) {
        console.log(`   refresh 失败（${(e && (e.code || e.status || e.message)) || e}），回退到 login`);
        newapi.clearSession();
      }
    }
    const r = await newapi.login(username, password);
    persistSession();
    return { path: 'login', token: r && r.token ? 'present' : 'MISSING', user: r && r.user };
  });

  await step('fetchSelf', () => newapi.fetchSelf());

  const now = Date.now();
  for (const range of Object.keys(view.RANGES)) {
    await step(`dashboard ${range}`, async () => {
      const win = view.rangeWindow(range, now);
      const rows = await newapi.fetchDashboard(win);
      const stat = await newapi.fetchLogStat(win).catch(() => null);
      const v = view.buildView({
        rows, range, startMs: win.startMs, endMs: win.endMs,
        interval: win.interval, stat, nowMs: now,
      });
      return {
        rows: rows.length,
        models: v.models.length,
        buckets: v.buckets.length,
        summary: v.summary,
        topModels: v.models.slice(0, 3),
      };
    });
  }

  await step('logs page1', async () => {
    const win = view.rangeWindow('24h', now);
    const r = await newapi.fetchLogs({ startMs: win.startMs, endMs: win.endMs, page: 1, pageSize: 20 });
    return { page: r.page, pageSize: r.pageSize, total: r.total, firstItem: r.items && r.items[0] };
  });

  console.log(`\n=== 完成：${failed} 个步骤失败 ===`);
  app.exit(failed ? 1 : 0);
});
