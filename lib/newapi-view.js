// NewAPI 数据看板的纯计算层
//
// 本模块只做数据整形，不访问网络、不依赖 electron / electron-store，便于单测。
// 输入来自 lib/newapi.js 的归一化行与统计，输出 renderer 直接消费的 view 对象。

const RANGES = {
  '24h': { ms: 86400000, interval: 'hour', label: '今日' },
  '7d': { ms: 604800000, interval: 'day', label: '7 天' },
  '30d': { ms: 2592000000, interval: 'day', label: '30 天' },
};

const MAX_BUCKETS = 800;

// 时间范围 -> 窗口（未知 range 回退 7d）
function rangeWindow(range, nowMs) {
  const key = RANGES[range] ? range : '7d';
  const def = RANGES[key];
  const endMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return {
    range: key,
    startMs: endMs - def.ms,
    endMs,
    interval: def.interval,
  };
}

// 向下对齐到桶起点：hour 对齐本地整点，day 对齐本地日 0 点
function alignDown(ts, interval) {
  const d = new Date(ts);
  if (interval === 'day') {
    d.setHours(0, 0, 0, 0);
  } else {
    d.setMinutes(0, 0, 0);
  }
  return d.getTime();
}

// 下一个桶起点：day 用日期 +1（跨 DST 也正确），hour 直接 +1h
function nextBucket(ts, interval) {
  if (interval === 'day') {
    const d = new Date(ts);
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  return ts + 3600000;
}

// 补齐缺失时间桶为 0。桶数上限 MAX_BUCKETS，防止范围过大导致数组爆炸。
function fillBuckets(buckets, startMs, endMs, interval) {
  const step = interval === 'day' ? 'day' : 'hour';
  const map = new Map();
  for (const b of buckets || []) {
    if (!b || !Number.isFinite(b.t)) continue;
    const key = alignDown(b.t, step);
    if (!map.has(key)) map.set(key, { tokens: 0, requests: 0 });
    const g = map.get(key);
    g.tokens += Number(b.tokens) || 0;
    g.requests += Number(b.requests) || 0;
  }

  const out = [];
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return out;

  let t = alignDown(startMs, step);
  while (t < endMs && out.length < MAX_BUCKETS) {
    const v = map.get(t);
    out.push({
      t,
      tokens: v ? v.tokens : 0,
      requests: v ? v.requests : 0,
    });
    t = nextBucket(t, step);
  }
  return out;
}

// 构建看板 view
function buildView({ rows, range, startMs, endMs, interval, stat, nowMs }) {
  const win = rangeWindow(range, nowMs);
  const from = Number.isFinite(startMs) ? startMs : win.startMs;
  const to = Number.isFinite(endMs) ? endMs : win.endMs;
  const step = interval === 'hour' || interval === 'day' ? interval : win.interval;
  const generatedAt = Number.isFinite(nowMs) ? nowMs : Date.now();

  // 这里直接内联聚合，避免与 newapi.js 互相 require
  const modelMap = new Map();
  let tokens = 0;
  let requests = 0;
  let cacheRead = 0;
  let cacheCreate = 0;
  let quota = 0;
  for (const r of rows || []) {
    if (!r) continue;
    const tk = Number(r.tokens) || 0;
    const rq = Number(r.requests) || 0;
    tokens += tk;
    requests += rq;
    cacheRead += Number(r.cacheRead) || 0;
    cacheCreate += Number(r.cacheCreate) || 0;
    quota += Number(r.quota) || 0;
    if (!r.model) continue;
    if (!modelMap.has(r.model)) {
      modelMap.set(r.model, {
        model: r.model,
        tokens: 0,
        requests: 0,
        cacheRead: 0,
        cacheCreate: 0,
        quota: 0,
      });
    }
    const m = modelMap.get(r.model);
    m.tokens += tk;
    m.requests += rq;
    m.cacheRead += Number(r.cacheRead) || 0;
    m.cacheCreate += Number(r.cacheCreate) || 0;
    m.quota += Number(r.quota) || 0;
  }

  const models = [...modelMap.values()];
  for (const m of models) {
    m.share = tokens > 0 ? Math.round((m.tokens / tokens) * 1000) / 10 : 0;
  }
  models.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

  // 时间桶聚合 + 补零
  const bucketMap = new Map();
  for (const r of rows || []) {
    if (!r || !Number.isFinite(r.bucketTs)) continue;
    if (!bucketMap.has(r.bucketTs)) bucketMap.set(r.bucketTs, { t: r.bucketTs, tokens: 0, requests: 0 });
    const b = bucketMap.get(r.bucketTs);
    b.tokens += Number(r.tokens) || 0;
    b.requests += Number(r.requests) || 0;
  }
  const buckets = fillBuckets([...bucketMap.values()], from, to, step);

  const st = stat || {};
  return {
    range: win.range,
    interval: step,
    from,
    to,
    summary: {
      tokens,
      requests,
      cacheRead,
      cacheCreate,
      quota,
      rpm: Number(st.rpm) || 0,
      tpm: Number(st.tpm) || 0,
    },
    models,
    buckets,
    series: {
      tokens: buckets.map((b) => ({ t: b.t, v: b.tokens })),
      requests: buckets.map((b) => ({ t: b.t, v: b.requests })),
    },
    generatedAt,
  };
}

module.exports = {
  RANGES,
  rangeWindow,
  fillBuckets,
  buildView,
};
