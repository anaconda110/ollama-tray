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
//   - fetch 使用全局 fetch（主进程已绑定 Electron net.fetch），本模块不 require electron

let token = '';
let baseUrl = '';

function setEndpoint(url) {
  baseUrl = String(url || '').trim().replace(/\/+$/, '');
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
async function requestJson(path, { method = 'GET', body, auth = true, rateLimitMessage = 'NewAPI 请求限流，稍后再试' } = {}) {
  if (!baseUrl) throw new Error('未设置 NewAPI 地址');
  const headers = auth ? authHeaders() : { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(baseUrl + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`NewAPI 网络请求失败（${path}）：${(e && e.message) || e}`);
  }

  if (!res.ok) {
    if (res.status === 429) throw new Error(rateLimitMessage);
    throw new Error(`NewAPI 请求失败 HTTP ${res.status}（${path}）`);
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`NewAPI 响应不是合法 JSON（${path}）`);
  }

  if (payload && payload.success === false) {
    throw new Error(payload.message || `NewAPI 请求失败（${path}）`);
  }
  return payload || {};
}

// 登录：成功后保存 token 与 baseUrl，返回 { token, user, expiresAt }
// expiresAt 是 token 过期时间（毫秒），0 表示响应里没给，由调用方按保守值兜底。
async function login(username, password, url) {
  if (url) setEndpoint(url);
  const payload = await requestJson('/api/user/login', {
    method: 'POST',
    auth: false,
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
  const expiresAt = exp > 0 ? (exp > 1e12 ? exp : exp * 1000) : 0;
  return { token: tk, user, expiresAt };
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
// 返回 { page, pageSize, total, items:[归一化条目] }
async function fetchLogs({ startMs, endMs, page, pageSize } = {}) {
  ensureLogin();
  const p = Number(page) || 1;
  const ps = Number(pageSize) || 20;
  const start = Math.floor((startMs || 0) / 1000);
  const end = Math.floor((endMs || 0) / 1000);
  // 必须带尾斜杠
  const path = `/api/log/?p=${p}&page_size=${ps}&start_timestamp=${start}&end_timestamp=${end}`;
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
  setEndpoint,
  login,
  fetchSelf,
  fetchDashboard,
  fetchLogs,
  fetchLogStat,
  aggregateByModel,
  aggregateByBucket,
};
