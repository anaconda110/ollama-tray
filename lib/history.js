// 配额历史数据读取与聚合（纯 Node，便于单测）
// 数据源：userData/quota-history*.jsonl（当前文件 + 轮转归档）

const fs = require('fs');
const path = require('path');

const FIVE_H = 5 * 3600000;
const WEEK = 7 * 86400000;
const RANGE_MS = {
  '24h': 86400000,
  '7d': 7 * 86400000,
  '30d': 30 * 86400000,
  all: 0,
};

function listHistoryFiles(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => /^quota-history.*\.jsonl$/.test(f))
      .map((f) => path.join(dir, f))
      .sort((a, b) => {
        const ba = path.basename(a);
        const bb = path.basename(b);
        const ca = ba === 'quota-history.jsonl' ? 0 : 1;
        const cb = bb === 'quota-history.jsonl' ? 0 : 1;
        return ca - cb || ba.localeCompare(bb);
      });
  } catch {
    return [];
  }
}

function historyFilesSignature(dir) {
  return listHistoryFiles(dir)
    .map((f) => {
      try {
        const st = fs.statSync(f);
        return `${path.basename(f)}:${st.size}:${Math.round(st.mtimeMs)}`;
      } catch {
        return `${path.basename(f)}:missing`;
      }
    })
    .join('|');
}

function clampPct(v) {
  return Math.min(100, Math.max(0, v));
}

// 读取全部历史文件，按 ts 去重并升序排序
function loadHistoryRecords(dir) {
  const files = listHistoryFiles(dir);
  const seen = new Set();
  const records = [];
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof r.ts !== 'number') continue;
      if (typeof r.session_usage !== 'number' || typeof r.weekly_usage !== 'number') continue;
      if (seen.has(r.ts)) continue;
      seen.add(r.ts);
      records.push({
        ts: r.ts,
        s: clampPct(r.session_usage),
        w: clampPct(r.weekly_usage),
        req: typeof r.requests24h === 'number' ? r.requests24h : null,
      });
    }
  }
  records.sort((a, b) => a.ts - b.ts);
  return records;
}

function sliceRange(records, range, now = Date.now()) {
  const ms = RANGE_MS[range];
  if (!ms) return records.slice();
  const cutoff = now - ms;
  if (!records.length || records[records.length - 1].ts < cutoff) return [];
  let idx = records.findIndex((r) => r.ts >= cutoff);
  if (idx < 0) return [];
  if (idx > 0) idx -= 1; // 多带一个范围前采样点，曲线从左边开始连续
  return records.slice(idx);
}

// 判断相邻采样间是否发生了窗口重置：
// 同一额度窗口内用量只增不减，任何下降都视为新窗口；额度恢复时通常直接归零。
// 采样间隔超过窗口长度也视为跨窗口。
function isResetStep(prevV, v, gapMs, windowMs) {
  if (v < prevV) return true;
  return gapMs > windowMs;
}

// 按「用量下降」或「采样间隔超过窗口长度」识别新窗口起点
function detectResets(records, field, windowMs) {
  const out = [];
  let prev = null;
  for (const r of records) {
    const v = r[field];
    if (prev && isResetStep(prev.v, v, r.ts - prev.ts, windowMs)) out.push(r.ts);
    prev = { ts: r.ts, v };
  }
  return out;
}

function currentWindowStats(records, field, windowMs) {
  if (!records.length) return null;
  let start = 0;
  let peak = records[0][field];
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1];
    const r = records[i];
    const v = r[field];
    if (isResetStep(prev[field], v, r.ts - prev.ts, windowMs)) {
      start = i;
      peak = v;
    } else if (v > peak) {
      peak = v;
    }
  }
  const win = records.slice(start);
  return {
    start: win[0].ts,
    end: win[win.length - 1].ts,
    used: win[win.length - 1][field],
    peak,
    samples: win.length,
  };
}

// 降采样：每个时间桶保留首尾 + session/weekly 极值点，保留峰值与重置突降形态
function downsample(records, maxPoints = 4800) {
  if (records.length <= maxPoints) return records;
  const buckets = Math.max(1, Math.floor(maxPoints / 4));
  const out = [];
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor((b * records.length) / buckets);
    const end = Math.floor(((b + 1) * records.length) / buckets);
    if (end <= start) continue;
    const first = records[start];
    const last = records[end - 1];
    let minS = first, maxS = first, minW = first, maxW = first;
    for (let i = start + 1; i < end; i++) {
      const r = records[i];
      if (r.s < minS.s) minS = r;
      if (r.s > maxS.s) maxS = r;
      if (r.w < minW.w) minW = r;
      if (r.w > maxW.w) maxW = r;
    }
    const cands = [first, last, minS, maxS, minW, maxW].sort((a, b2) => a.ts - b2.ts);
    const seen = new Set();
    for (const r of cands) {
      if (seen.has(r.ts)) continue;
      seen.add(r.ts);
      out.push(r);
    }
  }
  return out;
}

function buildHistoryView(records, range = '7d', now = Date.now()) {
  const sliced = sliceRange(records, range, now);
  const from = sliced.length ? sliced[0].ts : null;
  const to = sliced.length ? sliced[sliced.length - 1].ts : null;
  const allSessionResets = detectResets(records, 's', FIVE_H);
  const allWeeklyResets = detectResets(records, 'w', WEEK);
  const inRange = (t) => from !== null && t >= from && t <= to;
  const points = downsample(sliced, 4800).map((r) => ({ t: r.ts, s: r.s, w: r.w, req: r.req }));
  const latest = records.length ? records[records.length - 1] : null;

  // 所选区间统计：峰值与窗口数
  let sessionPeak = null;
  let weeklyPeak = null;
  let sessionWindows = 0;
  let weeklyWindows = 0;
  for (let i = 0; i < sliced.length; i++) {
    const r = sliced[i];
    if (sessionPeak === null || r.s > sessionPeak) sessionPeak = r.s;
    if (weeklyPeak === null || r.w > weeklyPeak) weeklyPeak = r.w;
    const prev = i > 0 ? sliced[i - 1] : null;
    if (!prev || isResetStep(prev.s, r.s, r.ts - prev.ts, FIVE_H)) sessionWindows++;
    if (!prev || isResetStep(prev.w, r.w, r.ts - prev.ts, WEEK)) weeklyWindows++;
  }

  return {
    range,
    from,
    to,
    points,
    resets: {
      session: allSessionResets.filter(inRange),
      weekly: allWeeklyResets.filter(inRange),
    },
    stats: {
      totalRecords: records.length,
      totalFrom: records.length ? records[0].ts : null,
      totalTo: latest ? latest.ts : null,
      latest: latest
        ? { ts: latest.ts, s: latest.s, w: latest.w, req: latest.req }
        : null,
      currentSession: currentWindowStats(records, 's', FIVE_H),
      currentWeekly: currentWindowStats(records, 'w', WEEK),
      range: { sessionPeak, weeklyPeak, sessionWindows, weeklyWindows },
    },
  };
}

module.exports = {
  FIVE_H,
  WEEK,
  RANGE_MS,
  listHistoryFiles,
  historyFilesSignature,
  loadHistoryRecords,
  sliceRange,
  isResetStep,
  detectResets,
  currentWindowStats,
  downsample,
  buildHistoryView,
};
