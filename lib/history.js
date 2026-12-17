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

// 下一个周一 00:00 UTC（周额度固定重置点）
function nextMondayUtcReset(ts) {
  const d = new Date(ts);
  const daysToMon = (8 - d.getUTCDay()) % 7;
  const todayUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  let anchor = todayUtcMidnight + daysToMon * 86400000;
  if (anchor <= ts) anchor += WEEK;
  return anchor;
}

function parseResetTs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

// 解析某条采样所属额度窗口的结束时间（即 resets_at）。
// 新记录带 reset_at，直接采用；旧记录没有时回退：
//   · 5h 会话窗口实测对齐 epoch 5h 网格（与 2026-12 实测 resets_at 完全吻合）
//   · 周窗口固定周一 00:00 UTC
function windowEnd(ts, resetAt, windowMs) {
  // 允许 5 分钟时钟偏差；同时排除 credit 月度周期（远大于 5h/7d）误入窗口模型
  if (typeof resetAt === 'number' && Number.isFinite(resetAt)
      && resetAt > ts && resetAt - ts <= windowMs + 300_000) {
    return resetAt;
  }
  if (windowMs === FIVE_H) return (Math.floor(ts / FIVE_H) + 1) * FIVE_H;
  if (windowMs === WEEK) return nextMondayUtcReset(ts);
  return ts + windowMs;
}

function sessionWindowEnd(rec) {
  // credit 计划（月度 USD 余额）没有 5h/周窗口：不套用窗口归零，保持旧的重置检测
  if (!rec || rec.credit) return null;
  return windowEnd(rec.ts, rec.sr, FIVE_H);
}

function weeklyWindowEnd(rec) {
  if (!rec || rec.credit) return null;
  return windowEnd(rec.ts, rec.wr, WEEK);
}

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
        // 窗口结束时间（记录时由 applyFixedResetAnchor 写入；旧记录为 null）
        sr: parseResetTs(r.session_reset_at),
        wr: parseResetTs(r.weekly_reset_at),
        // credit 计划月度余额制：不参与 5h/周窗口模型
        credit: r.mode === 'credit',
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

// 两条采样是否属于不同窗口（通过 reset_at / 网格判定；credit 记录返回 null 不参与）
function endChanged(prevRec, rec, endOf) {
  if (!endOf) return false;
  const a = endOf(prevRec);
  const b = endOf(rec);
  return a != null && b != null && a !== b;
}

// 相邻采样是否跨了窗口：优先按窗口结束时间（reset_at / 网格）判断；
// 再兜底「用量下降」或「采样间隔超过窗口长度」。
function crossedWindow(prevRec, rec, field, windowMs, endOf) {
  if (endChanged(prevRec, rec, endOf)) return true;
  return isResetStep(prevRec[field], rec[field], rec.ts - prevRec.ts, windowMs);
}

// 按「跨窗口」识别新窗口起点（无 endOf 时沿用旧的下降/间隔规则）
function detectResets(records, field, windowMs, endOf) {
  const out = [];
  let prev = null;
  for (const r of records) {
    const v = r[field];
    if (prev) {
      if (endChanged(prev, r, endOf)) {
        // 跨窗口边界取上一窗口的 reset_at（钳制在两次采样之间）
        const boundary = endOf(prev);
        out.push(Math.min(Math.max(boundary, prev.ts), r.ts));
      } else if (isResetStep(prev[field], v, r.ts - prev.ts, windowMs)) {
        out.push(r.ts);
      }
    }
    prev = r;
  }
  return out;
}

function currentWindowStats(records, field, windowMs, endOf) {
  if (!records.length) return null;
  let start = 0;
  let peak = records[0][field];
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1];
    const r = records[i];
    const v = r[field];
    if (crossedWindow(prev, r, field, windowMs, endOf)) {
      start = i;
      peak = v;
    } else if (v > peak) {
      peak = v;
    }
  }
  const win = records.slice(start);
  const lastRec = win[win.length - 1];
  // 已知窗口结束时间（reset_at / 网格）时，起点取窗口真实起点；否则退回首个采样点
  const endTs = endOf ? endOf(lastRec) : null;
  const startTs = endTs != null ? endTs - windowMs : win[0].ts;
  return {
    start: startTs,
    end: lastRec.ts,
    used: lastRec[field],
    peak,
    samples: win.length,
  };
}

// 把某字段的采样转成绘图序列，并在每个窗口结束时补一个 0 值点：
// 同一窗口内曲线只增不减，窗口结束时用量归零；
// 若两次采样间跨过多个窗口（如关机/休眠），每个窗口边界都补 0。
function buildWindowSeries(records, field, windowMs, endOf) {
  const out = [];
  let prev = null;
  for (const r of records) {
    const v = r[field];
    if (typeof v !== 'number') continue;
    const end = endOf(r);
    if (prev && end != null && prev.end != null && end !== prev.end) {
      const start = end - windowMs;
      const pushZero = (t) => {
        if (!Number.isFinite(t)) return;
        if (t === r.ts) {
          if (v === 0) return; // 该采样自身就是 0 点，无需重复补
          t = r.ts - 1;
        }
        if (t < prev.ts || t > r.ts) return;
        const last = out[out.length - 1];
        if (last && last.t >= t) return;
        out.push({ t, v: 0, synthetic: true });
      };
      if (end > prev.end) {
        const before = out.length;
        let t = prev.end;
        let guard = 0;
        while (t < start - 1 && guard++ < 100_000) {
          pushZero(t);
          t += windowMs;
        }
        pushZero(start);
        // 窗口重叠（reset 相位前移）：至少在上一窗口结束点归零
        if (out.length === before) pushZero(prev.end);
      } else if (r.ts > prev.ts) {
        // reset_at 异常提前 / 相位改变：退化为在当前采样处切窗
        pushZero(r.ts);
      }
    }
    out.push({ t: r.ts, v, synthetic: false });
    prev = { ts: r.ts, v, end };
  }
  return out;
}

// 序列降采样：桶内保留首尾与极值（窗口内单调递增，极值即窗口峰值/归零边界）
function downsampleSeries(points, maxPoints = 4800) {
  if (points.length <= maxPoints) return points;
  const buckets = Math.max(1, Math.floor(maxPoints / 4));
  const out = [];
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor((b * points.length) / buckets);
    const end = Math.floor(((b + 1) * points.length) / buckets);
    if (end <= start) continue;
    const first = points[start];
    const last = points[end - 1];
    let minP = first;
    let maxP = first;
    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      if (p.v < minP.v) minP = p;
      if (p.v > maxP.v) maxP = p;
    }
    const cands = [first, last, minP, maxP].sort((a, b2) => a.t - b2.t);
    const seen = new Set();
    for (const p of cands) {
      if (seen.has(p.t)) continue;
      seen.add(p.t);
      out.push(p);
    }
  }
  return out;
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
  const allSessionResets = detectResets(records, 's', FIVE_H, sessionWindowEnd);
  const allWeeklyResets = detectResets(records, 'w', WEEK, weeklyWindowEnd);
  const inRange = (t) => from !== null && t >= from && t <= to;
  const points = downsample(sliced, 4800).map((r) => ({ t: r.ts, s: r.s, w: r.w, req: r.req }));
  const sessionSeries = downsampleSeries(buildWindowSeries(sliced, 's', FIVE_H, sessionWindowEnd), 4800);
  const weeklySeries = downsampleSeries(buildWindowSeries(sliced, 'w', WEEK, weeklyWindowEnd), 4800);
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
    if (!prev || crossedWindow(prev, r, 's', FIVE_H, sessionWindowEnd)) sessionWindows++;
    if (!prev || crossedWindow(prev, r, 'w', WEEK, weeklyWindowEnd)) weeklyWindows++;
  }

  return {
    range,
    from,
    to,
    points,
    // 分离后的绘图序列（含窗口结束时的 0 值点），供前端双分区绘制
    series: {
      session: sessionSeries,
      weekly: weeklySeries,
    },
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
      currentSession: currentWindowStats(records, 's', FIVE_H, sessionWindowEnd),
      currentWeekly: currentWindowStats(records, 'w', WEEK, weeklyWindowEnd),
      range: { sessionPeak, weeklyPeak, sessionWindows, weeklyWindows },
    },
  };
}

module.exports = {
  FIVE_H,
  WEEK,
  RANGE_MS,
  nextMondayUtcReset,
  windowEnd,
  sessionWindowEnd,
  weeklyWindowEnd,
  listHistoryFiles,
  historyFilesSignature,
  loadHistoryRecords,
  sliceRange,
  isResetStep,
  detectResets,
  currentWindowStats,
  buildWindowSeries,
  downsampleSeries,
  downsample,
  buildHistoryView,
};
