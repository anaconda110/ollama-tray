// NewAPI 数据源（局域网 Ollama 中转网关）—— 数据看板的数据层
//
// 所有需登录的请求带 header: Authorization: Bearer <JWT>
//   POST {base}/api/user/login                          -> JWT
//   GET  {base}/api/user/self                           -> 当前用户信息
//   GET  {base}/api/data/                               -> 管理员全局聚合（时间桶 × 模型）
//   GET  {base}/api/log/                                -> 管理员全局调用日志（分页）
//   GET  {base}/api/log/stat                            -> 统计（quota/rpm/tpm）
//
// 注意：
//   - 时间戳参数单位是「秒」，这里统一用 Math.floor(ms / 1000)
//   - /api/data/ 与 /api/log/ 必须以尾斜杠结尾，否则会 301 多一跳
//   - NewAPI 的 quota 是它自己的计费口径，本项目仅作参考字段透传，不作为成本口径
//   - 端点只接受 http/https；公网 http 默认抛 INSECURE_ENDPOINT，需调用方显式传 allowInsecure
//   - 内网明文 http 免确认：目标落在 RFC1918 / 127/8 / 169.254/16（及 IPv6 回环、ULA、链路本地）时直接放行
//   - fetch 使用全局 fetch（主进程已绑定 Electron net.fetch），本模块不 require electron
//   - 每次请求带 15 s 超时（AbortController）；超时抛 code=TIMEOUT 的错误，由调用方重试

const REFRESH_COOKIE_NAME = 'new_api_refresh';
const AUTH_SESSION_LIMIT_GUIDE =
  'NewAPI 活跃登录会话已达上限：请到 NewAPI 网页端「登录会话」撤销其他会话，或重置密码后再试';

// 请求超时：断网、DNS 黑洞、服务端挂起时不让 login/refresh/看板永久 pending
// （与 lib/quota.js 的 REQUEST_TIMEOUT_MS 取同一 15 s）
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
let requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;

// 超时上限（毫秒）；测试里缩短到几十毫秒，非正数/非数字回退默认值
function setRequestTimeoutMs(ms) {
  const n = Number(ms);
  requestTimeoutMs = Number.isFinite(n) && n > 0 ? n : DEFAULT_REQUEST_TIMEOUT_MS;
}

function getRequestTimeoutMs() {
  return requestTimeoutMs;
}

let token = '';
let accessExpiresAt = 0;
let refreshToken = '';
let sessionId = '';
let baseUrl = '';

// ─── 端点校验（P13）：默认只允许 https；明文 http 必须显式确认 ──────────
// 管理员密码走 POST /api/user/login 的 JSON body，明文 http 会在局域网内裸奔。
const ENDPOINT_SCHEMES = new Set(['http:', 'https:']);

// 纯函数：主机名是否落在本地/私有网段。明文 http 只在这些网段免确认。
//   IPv4：10/8、172.16/12、192.168/16（RFC1918）、127/8（回环）、169.254/16（链路本地）
//   IPv6：::1、fc00::/7（ULA）、fe80::/10（链路本地）
//   域名：localhost / *.localhost 视为回环；其余域名一律按公网处理（不做 DNS 解析，
//   否则解析结果可随网络环境变化，判定不再可预测）
function isPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    if (host === '::1') return true;
    const head = parseInt(host.split(':')[0], 16);
    if (!Number.isFinite(head)) return false;
    return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
  }
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (!octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  const [a, b] = octets;
  if (a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

// 纯函数：解析并判定端点，不修改模块状态、不抛异常
// 返回 { ok, url, scheme, origin, insecure, privateHost }
//   insecure    —— 协议是明文 http
//   privateHost —— 主机名在本地/私有网段；insecure && privateHost 时免确认
function inspectEndpoint(url) {
  const raw = String(url || '').trim().replace(/\/+$/, '');
  if (!raw) return { ok: true, url: '', scheme: '', origin: '', insecure: false, privateHost: false };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false, url: raw, scheme: '', origin: '', insecure: false, privateHost: false,
      code: 'INVALID_ENDPOINT', reason: `NewAPI 地址不是合法 URL：${raw}`,
    };
  }
  const scheme = parsed.protocol;
  if (!ENDPOINT_SCHEMES.has(scheme)) {
    return {
      ok: false, url: raw, scheme, origin: '', insecure: false, privateHost: false,
      code: 'UNSUPPORTED_SCHEME', reason: `NewAPI 地址只支持 http/https，收到 ${scheme}`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false, url: raw, scheme, origin: '', insecure: false, privateHost: false,
      code: 'CREDENTIALS_IN_URL', reason: 'NewAPI 地址不能内嵌用户名/密码',
    };
  }
  return {
    ok: true,
    url: raw,
    scheme: scheme.slice(0, -1),
    origin: parsed.origin,
    insecure: scheme === 'http:',
    privateHost: isPrivateHost(parsed.hostname),
  };
}

// 设置端点：非法 scheme、或公网明文 http 未确认，直接抛错（code 供 IPC 透传）
// allowInsecure=true 只应由用户显式确认后传入；内网 http 无需确认（见 isPrivateHost）。
function setEndpoint(url, { allowInsecure = false } = {}) {
  const ep = inspectEndpoint(url);
  if (!ep.ok) throw newApiError(ep.reason, { code: ep.code });
  if (ep.insecure && !ep.privateHost && !allowInsecure) {
    throw newApiError('NewAPI 地址使用明文 http 且指向公网：管理员密码会以明文传输，需要显式确认后才能使用', {
      code: 'INSECURE_ENDPOINT',
    });
  }
  baseUrl = ep.url;
  return ep;
}

function getEndpoint() {
  return baseUrl;
}

// 纯函数：公网明文 http 是否仍需用户显式确认。
// 内网 http（privateHost）返回 false —— 这是 main.js saveConfig 决定是否弹窗的唯一判据。
function needsInsecureConfirmation(ep, confirmedOrigin = '') {
  if (!ep || !ep.ok || !ep.insecure || ep.privateHost) return false;
  return ep.origin !== String(confirmedOrigin || '');
}

// ─── 会话状态：refresh token 由调用方负责持久化（本模块不依赖 electron）──────
function setSession(session = {}) {
  refreshToken = String(session.refreshToken || '');
  sessionId = String(session.sid || session.sessionId || '');
}

function getSession() {
  return { refreshToken, sessionId };
}

function getAccessToken() {
  return token;
}

function getAccessExpiresAt() {
  return accessExpiresAt;
}

function clearSession() {
  token = '';
  accessExpiresAt = 0;
  refreshToken = '';
  sessionId = '';
}

// 从 Set-Cookie 里取指定 cookie 的值；兼容 getSetCookie() 与单条 header
function cookieValue(headers, name) {
  if (!headers) return '';
  let lines = [];
  if (typeof headers.getSetCookie === 'function') {
    lines = headers.getSetCookie() || [];
  } else if (typeof headers.get === 'function') {
    const raw = headers.get('set-cookie');
    if (raw) lines = [raw];
  }
  for (const line of lines) {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0 && pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
  }
  return '';
}

// NewAPI 错误带上 status/code，调用方据此区分「会话失效」与「网络/服务异常」
function newApiError(message, { status = 0, code = '', serverMessage = '', path = '' } = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.serverMessage = serverMessage;
  err.path = path;
  return err;
}

function authHeaders() {
  return { Authorization: `Bearer ${token}`, Accept: 'application/json' };
}

function parseOther(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

// 统一请求：负责网络错误、HTTP 错误、NewAPI 包封(success=false)的统一处理
// raw=true 时返回 { payload, headers }，供登录/刷新读取 Set-Cookie。
async function requestJson(path, {
  method = 'GET', body, auth = true, rateLimitMessage = 'NewAPI 请求限流，稍后再试', headers: extraHeaders, raw = false,
} = {}) {
  if (!baseUrl) throw newApiError('未设置 NewAPI 地址', { path });
  const headers = auth ? authHeaders() : { Accept: 'application/json' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  // 超时用 AbortController：fetch 挂起时在 requestTimeoutMs 后中断，抛 TIMEOUT 交给调用方重试
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), requestTimeoutMs);
  try {
    res = await fetch(baseUrl + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
  } catch (e) {
    if (ac.signal.aborted) {
      throw newApiError(
        `NewAPI 请求超时 TIMEOUT（${requestTimeoutMs} ms，${path}）：${(e && e.message) || e}`,
        { code: 'TIMEOUT', path },
      );
    }
    throw newApiError(`NewAPI 网络请求失败（${path}）：${(e && e.message) || e}`, { path });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    if (res.status === 429) throw newApiError(rateLimitMessage, { status: 429, code: 'RATE_LIMITED', path });
    // 读响应体拿服务端 code（如 AUTH_SESSION_LIMIT），不要吞掉
    let code = '';
    let serverMessage = '';
    try {
      const errPayload = await res.json();
      code = String((errPayload && errPayload.code) || '');
      serverMessage = String((errPayload && (errPayload.message_key || errPayload.message)) || '');
    } catch {
      /* 非 JSON 错误体：保留 HTTP 状态即可 */
    }
    throw newApiError(
      `NewAPI 请求失败 HTTP ${res.status}（${path}）${code ? ` ${code}` : ''}`,
      { status: res.status, code, serverMessage, path },
    );
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw newApiError(`NewAPI 响应不是合法 JSON（${path}）`, { status: res.status, path });
  }

  if (payload && payload.success === false) {
    throw newApiError(payload.message || `NewAPI 请求失败（${path}）`, {
      status: res.status,
      code: String(payload.code || ''),
      serverMessage: String(payload.message_key || payload.message || ''),
      path,
    });
  }
  return raw ? { payload: payload || {}, headers: res.headers } : (payload || {});
}

// 登录：成功后保存 token 与 baseUrl，返回 { token, user, expiresAt, refreshToken, sid }
// expiresAt 是 token 过期时间（毫秒），0 表示响应里没给，由调用方按保守值兜底。
async function login(username, password, url, endpointOptions = {}) {
  if (url) setEndpoint(url, endpointOptions);
  const { payload, headers } = await requestJson('/api/user/login', {
    method: 'POST',
    auth: false,
    raw: true,
    rateLimitMessage: 'NewAPI 登录限流，稍后再试',
    body: {
      username: String(username || '').trim(),
      password: String(password || ''),
    },
  });

  const data = payload.data || {};

  // 新版开启二次验证时登录不直接发 token，会返回验证流程信息
  if (data.require_verification || data.require_2fa || payload.require_verification) {
    throw new Error('NewAPI 账号启用了二次验证，本工具暂不支持，请先在网页端关闭二次验证');
  }

  // token 位置在不同 NewAPI 版本不一致，按顺序兼容提取
  const tk = data.access_token || payload.access_token || data.token || data.accessToken;
  if (!tk) {
    // v0.9.x 及更早：登录只返回用户信息，需再用 session cookie 换长期 token，鉴权还要 New-Api-User
    if (data.id) {
      throw new Error('NewAPI 版本过旧（v0.9 及以前），登录流程不兼容；请升级到 v1.0 或更新版本');
    }
    throw new Error(payload.message || 'NewAPI 登录失败：响应中缺少 token');
  }

  token = tk;
  const user = data.user || data.user_info || data.userInfo || null;
  // access_expires_at 是 unix 秒（v1.0 默认 15 分钟）；个别版本可能给毫秒，按量级判断
  const exp = Number(data.access_expires_at) || 0;
  accessExpiresAt = exp > 0 ? (exp > 1e12 ? exp : exp * 1000) : 0;
  // 持久化 refresh token：后续用 /api/user/auth/refresh 续期，避免每次 login 新建会话
  const rt = cookieValue(headers, REFRESH_COOKIE_NAME);
  if (rt) refreshToken = rt;
  const sid = (data.session && data.session.sid) || '';
  if (sid) sessionId = String(sid);
  return { token: tk, user, expiresAt: accessExpiresAt, refreshToken, sid: sessionId };
}

// 用 refresh cookie 续期：不新建服务端会话（NewAPI 单用户活跃会话默认上限 50）
async function refresh() {
  if (!baseUrl) throw newApiError('未设置 NewAPI 地址', { path: '/api/user/auth/refresh' });
  if (!refreshToken) {
    throw newApiError('没有可用的 NewAPI 会话刷新令牌', {
      status: 401, code: 'NO_REFRESH_TOKEN', path: '/api/user/auth/refresh',
    });
  }
  const extra = { Cookie: `${REFRESH_COOKIE_NAME}=${refreshToken}`, Origin: baseUrl };
  if (sessionId) extra['X-Auth-Session'] = sessionId;
  const { payload, headers } = await requestJson('/api/user/auth/refresh', {
    method: 'POST',
    auth: false,
    raw: true,
    headers: extra,
  });
  const d = payload.data || {};
  const tk = d.access_token || '';
  if (!tk) {
    throw newApiError('NewAPI 刷新失败：响应中缺少 token', {
      status: 200, code: 'NO_ACCESS_TOKEN', path: '/api/user/auth/refresh',
    });
  }
  token = tk;
  const exp = Number(d.access_expires_at) || 0;
  accessExpiresAt = exp > 0 ? (exp > 1e12 ? exp : exp * 1000) : 0;
  const rotated = cookieValue(headers, REFRESH_COOKIE_NAME);
  if (rotated) refreshToken = rotated;
  const sid = (d.session && d.session.sid) || '';
  if (sid) sessionId = String(sid);
  return { token: tk, user: d.user || null, expiresAt: accessExpiresAt, refreshToken, sid: sessionId };
}

// 吊销当前会话（配置变更/清除凭证时调用，主动释放服务端会话名额）
async function logout() {
  if (!baseUrl || !refreshToken) {
    clearSession();
    return false;
  }
  const extra = { Cookie: `${REFRESH_COOKIE_NAME}=${refreshToken}`, Origin: baseUrl };
  if (sessionId) extra['X-Auth-Session'] = sessionId;
  let ok = false;
  try {
    await requestJson('/api/user/auth/logout', {
      method: 'POST', auth: false, raw: true, headers: extra,
    });
    ok = true;
  } catch {
    ok = false;
  } finally {
    clearSession();
  }
  return ok;
}

function ensureLogin() {
  if (!token) throw new Error('未登录 NewAPI');
}

// 当前用户信息
async function fetchSelf() {
  ensureLogin();
  const payload = await requestJson('/api/user/self');
  const d = payload.data || {};
  return {
    id: d.id || 0,
    username: d.username || '',
    role: d.role || 0,
    quota: d.quota || 0,
    usedQuota: d.used_quota || 0,
    requestCount: d.request_count || 0,
    group: d.group || '',
  };
}

// 数据看板（管理员全局聚合）
// 返回归一化行：[{ model, bucketTs, tokens, requests, cacheRead, cacheCreate, quota }]
async function fetchDashboard({ startMs, endMs, interval } = {}) {
  ensureLogin();
  const start = Math.floor((startMs || 0) / 1000);
  const end = Math.floor((endMs || 0) / 1000);
  const dt = interval === 'day' ? 'day' : 'hour';
  // 必须带尾斜杠，否则 301
  const path = `/api/data/?start_timestamp=${start}&end_timestamp=${end}&default_time=${dt}`;
  const payload = await requestJson(path);
  const list = Array.isArray(payload.data) ? payload.data : [];

  return list.map((it) => ({
    model: it.model_name || '',
    bucketTs: (Number(it.created_at) || 0) * 1000,
    tokens: Number(it.token_used) || 0,
    requests: Number(it.count) || 0,
    cacheRead: Number(it.cache_read_tokens) || 0,
    cacheCreate: Number(it.cache_creation_tokens) || 0,
    quota: Number(it.quota) || 0,
  }));
}

// 使用日志（管理员全局），分页
// model 走服务端过滤：NewAPI /api/log/ 支持 model_name，total 会随过滤变化
// 返回 { page, pageSize, total, items:[归一化条目] }
async function fetchLogs({ startMs, endMs, page, pageSize, model } = {}) {
  ensureLogin();
  const p = Number(page) || 1;
  const ps = Number(pageSize) || 20;
  const start = Math.floor((startMs || 0) / 1000);
  const end = Math.floor((endMs || 0) / 1000);
  const modelName = String(model || '').trim().slice(0, 100);
  // 必须带尾斜杠
  let path = `/api/log/?p=${p}&page_size=${ps}&start_timestamp=${start}&end_timestamp=${end}`;
  if (modelName) path += `&model_name=${encodeURIComponent(modelName)}`;
  const payload = await requestJson(path);
  const d = payload.data || {};
  const rawItems = Array.isArray(d.items) ? d.items : [];

  const items = rawItems.map((it) => {
    const other = parseOther(it.other);
    return {
      id: it.id,
      ts: (Number(it.created_at) || 0) * 1000,
      user: it.username || '',
      tokenName: it.token_name || '',
      model: it.model_name || '',
      prompt: Number(it.prompt_tokens) || 0,
      completion: Number(it.completion_tokens) || 0,
      useTime: Number(it.use_time) || 0,
      stream: !!it.is_stream,
      channel: it.channel_name || '',
      group: it.group || '',
      requestId: it.request_id || '',
      cacheTokens: Number(other.cache_tokens) || 0,
      path: other.request_path || '',
    };
  });

  return {
    page: Number(d.page) || p,
    pageSize: Number(d.page_size) || ps,
    total: Number(d.total) || 0,
    items,
  };
}

// 统计：quota / rpm / tpm
async function fetchLogStat({ startMs, endMs } = {}) {
  ensureLogin();
  const start = Math.floor((startMs || 0) / 1000);
  const end = Math.floor((endMs || 0) / 1000);
  const path = `/api/log/stat?p=1&page_size=1&start_timestamp=${start}&end_timestamp=${end}`;
  const payload = await requestJson(path);
  const d = payload.data || {};
  return {
    quota: Number(d.quota) || 0,
    rpm: Number(d.rpm) || 0,
    tpm: Number(d.tpm) || 0,
  };
}

// 纯函数：按模型聚合（rows 为 fetchDashboard 输出）
// 返回 [{ model, tokens, requests, cacheRead, cacheCreate, quota, share }]，按 tokens 降序
function aggregateByModel(rows) {
  const map = new Map();
  for (const r of rows || []) {
    if (!r || !r.model) continue;
    if (!map.has(r.model)) {
      map.set(r.model, {
        model: r.model,
        tokens: 0,
        requests: 0,
        cacheRead: 0,
        cacheCreate: 0,
        quota: 0,
      });
    }
    const g = map.get(r.model);
    g.tokens += Number(r.tokens) || 0;
    g.requests += Number(r.requests) || 0;
    g.cacheRead += Number(r.cacheRead) || 0;
    g.cacheCreate += Number(r.cacheCreate) || 0;
    g.quota += Number(r.quota) || 0;
  }

  const arr = [...map.values()];
  const total = arr.reduce((s, m) => s + m.tokens, 0);
  for (const m of arr) {
    m.share = total > 0 ? Math.round((m.tokens / total) * 1000) / 10 : 0;
  }
  arr.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);
  return arr;
}

// 纯函数：按时间桶聚合（rows 为 fetchDashboard 输出）
// 返回 [{ t, tokens, requests }]，按 t 升序
function aggregateByBucket(rows) {
  const map = new Map();
  for (const r of rows || []) {
    if (!r || !Number.isFinite(r.bucketTs)) continue;
    const t = r.bucketTs;
    if (!map.has(t)) map.set(t, { t, tokens: 0, requests: 0 });
    const g = map.get(t);
    g.tokens += Number(r.tokens) || 0;
    g.requests += Number(r.requests) || 0;
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}

module.exports = {
  inspectEndpoint,
  isPrivateHost,
  needsInsecureConfirmation,
  setEndpoint,
  setRequestTimeoutMs,
  getRequestTimeoutMs,
  getEndpoint,
  setSession,
  getSession,
  getAccessToken,
  getAccessExpiresAt,
  clearSession,
  login,
  refresh,
  logout,
  fetchSelf,
  fetchDashboard,
  fetchLogs,
  fetchLogStat,
  aggregateByModel,
  aggregateByBucket,
  AUTH_SESSION_LIMIT_GUIDE,
};
