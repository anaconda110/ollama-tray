#!/usr/bin/env node
// analyze-history.js — 分析 ollama-tray 配额历史（quota-history*.jsonl）
// 用法：node scripts/analyze-history.js [历史文件路径]
// 默认读取 %APPDATA%\ollama-tray\quota-history*.jsonl（含轮转归档），按 ts 去重合并。
// 输出：全部汇总 / 按重置切分的 5h 窗口 / 按重置切分的周窗口
const fs = require('fs');
const path = require('path');

const FIVE_H = 5 * 3600000;
const WEEK = 7 * 86400000;

const dir = path.join(process.env.APPDATA || '', 'ollama-tray');
let files;
if (process.argv[2]) {
  files = [process.argv[2]];
} else {
  try {
    files = fs.readdirSync(dir)
      .filter((f) => /^quota-history.*\.jsonl$/.test(f))
      .map((f) => path.join(dir, f));
  } catch {
    files = [];
  }
}

const existing = files.filter((f) => fs.existsSync(f));
if (!existing.length) {
  console.error('历史文件不存在:', process.argv[2] || dir);
  process.exit(1);
}

const seen = new Set();
const records = [];
for (const f of existing) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (typeof r.ts !== 'number' || seen.has(r.ts)) continue;
    seen.add(r.ts);
    records.push(r);
  }
}
records.sort((a, b) => a.ts - b.ts);

if (!records.length) { console.log('无历史数据'); process.exit(0); }

// 北京时间显示（不依赖本机时区）
function fmt(ts) {
  const d = new Date(ts + 8 * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function fmtShort(ts) {
  const d = new Date(ts + 8 * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

const first = records[0];
const last = records[records.length - 1];
const sVals = records.map((r) => r.session_usage).filter((v) => typeof v === 'number');
const wVals = records.map((r) => r.weekly_usage).filter((v) => typeof v === 'number');
const rVals = records.map((r) => r.requests24h).filter((v) => typeof v === 'number');
const sources = {};
const modes = {};
for (const r of records) {
  const s = r.source || '(old)';
  const m = r.mode || '(old)';
  sources[s] = (sources[s] || 0) + 1;
  modes[m] = (modes[m] || 0) + 1;
}

console.log('════════ 全部数据汇总 ════════');
console.log(`记录数        : ${records.length}`);
console.log(`文件数        : ${existing.length}`);
console.log(`时间跨度      : ${fmt(first.ts)} ~ ${fmt(last.ts)} (北京时间)`);
console.log(`session 首→末 : ${first.session_usage}% → ${last.session_usage}%`);
console.log(`weekly  首→末 : ${first.weekly_usage}% → ${last.weekly_usage}%`);
if (sVals.length) console.log(`session 最小/最大: ${Math.min(...sVals)}% / ${Math.max(...sVals)}%`);
if (wVals.length) console.log(`weekly  最小/最大: ${Math.min(...wVals)}% / ${Math.max(...wVals)}%`);
if (rVals.length) console.log(`24h 请求 首→末  : ${rVals[0]} → ${rVals[rVals.length - 1]}`);
console.log(`数据来源      : ${Object.entries(sources).map(([k, v]) => `${k}=${v}`).join(', ')}`);
console.log(`模式          : ${Object.entries(modes).map(([k, v]) => `${k}=${v}`).join(', ')}`);
console.log('');

// 按「用量重置（大幅下降）」或「采样间隔超过窗口长度」切分窗口。
// 不再使用固定 5h 网格：窗口相位由 API resets_at 决定，可能随活动期变化。
function splitWindows(field, windowMs, isReset) {
  const wins = [];
  let cur = null;
  let prev = null;
  for (const r of records) {
    const v = r[field];
    if (typeof v !== 'number') continue;
    const gap = prev ? r.ts - prev.ts : 0;
    // 同一窗口内用量只增不减：任何下降都视为新窗口（额度恢复时通常直接归零）
    const drop = prev && typeof prev[field] === 'number' && v < prev[field];
    if (!cur || drop || gap > windowMs) {
      if (cur) wins.push(cur);
      cur = { start: r.ts, end: r.ts, n: 0, first: v, last: v, max: v };
    }
    cur.end = r.ts;
    cur.n++;
    cur.last = v;
    cur.max = Math.max(cur.max, v);
    prev = r;
  }
  if (cur) wins.push(cur);
  return wins;
}

const fiveWins = splitWindows('session_usage', FIVE_H);
console.log(`==== 5h 会话窗口（按重置切分，共 ${fiveWins.length} 个）====`);
for (const w of fiveWins) {
  const hours = ((w.end - w.start) / 3600000).toFixed(1);
  console.log(
    `[${fmtShort(w.start)} ~ ${fmtShort(w.end)}]  跨度${hours.padStart(5)}h  记录${String(w.n).padStart(3)}  session ${w.first}%→${w.last}% (峰值${w.max}%)`
  );
}
console.log('');

const weekWins = splitWindows('weekly_usage', WEEK);
console.log(`==== 周窗口（按重置切分，共 ${weekWins.length} 个）====`);
for (const w of weekWins) {
  const days = ((w.end - w.start) / 86400000).toFixed(1);
  console.log(
    `[${fmtShort(w.start)} ~ ${fmtShort(w.end)}]  跨度${days.padStart(4)}d  记录数 ${String(w.n).padStart(3)}  weekly ${w.first}%→${w.last}% (峰值${w.max}%)`
  );
}
console.log('');
console.log('注：session_usage 为 5h 额度使用%，weekly_usage 为周额度使用%。');
