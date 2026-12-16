const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  listHistoryFiles,
  historyFilesSignature,
  loadHistoryRecords,
  sliceRange,
  isResetStep,
  detectResets,
  currentWindowStats,
  downsample,
  buildHistoryView,
  FIVE_H,
  WEEK,
} = require('../lib/history');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-tray-history-test-'));
try {
  const current = path.join(tmp, 'quota-history.jsonl');
  const archive = path.join(tmp, 'quota-history-2026-12-01T00-00-00.jsonl');
  const ignored = path.join(tmp, 'cost-detail-history.jsonl');
  fs.writeFileSync(
    current,
    [
      JSON.stringify({ ts: 1000, session_usage: 10, weekly_usage: 20, requests24h: 100 }),
      JSON.stringify({ ts: 2000, session_usage: 20, weekly_usage: 30, requests24h: 110 }),
      JSON.stringify({ ts: 3000, session_usage: 60, weekly_usage: 50, requests24h: 120 }),
      JSON.stringify({ ts: 4000, session_usage: 0, weekly_usage: 50, requests24h: 130 }),
      'not-json',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    archive,
    [
      JSON.stringify({ ts: 4000, session_usage: 99, weekly_usage: 99, requests24h: 999 }), // duplicate ts
      JSON.stringify({ ts: 5000, session_usage: 0, weekly_usage: 0, requests24h: 140 }),
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(ignored, JSON.stringify({ ts: 6000, session_usage: 5, weekly_usage: 5 }), 'utf8');

  // 文件列表只匹配 quota-history*.jsonl
  const files = listHistoryFiles(tmp);
  assert.strictEqual(files.length, 2);
  assert.ok(files.some((f) => f.endsWith('quota-history.jsonl')));
  assert.ok(files.some((f) => f.endsWith('quota-history-2026-12-01T00-00-00.jsonl')));
  assert.ok(historyFilesSignature(tmp).includes('quota-history.jsonl'));

  // 读取合并、去重、排序
  const records = loadHistoryRecords(tmp);
  assert.strictEqual(records.length, 5, '重复 ts 去重后 5 条');
  assert.deepStrictEqual(records.map((r) => r.ts), [1000, 2000, 3000, 4000, 5000]);
  assert.strictEqual(records[3].s, 0, '重复 ts 保留首次出现的记录');

  // 重置点检测：用量骤降
  assert.deepStrictEqual(detectResets(records, 's', FIVE_H), [4000]);
  assert.deepStrictEqual(detectResets(records, 'w', WEEK), [5000]);
  // 采样间隔超过窗口长度也识别为新窗口
  assert.deepStrictEqual(detectResets(records.slice(0, 2), 's', 500), [2000]);

  // 同一窗口内用量只增不减：任何下降都视为窗口重置（1%→0% 也算）
  assert.strictEqual(isResetStep(1, 0, 60_000, FIVE_H), true);
  assert.strictEqual(isResetStep(2, 1, 60_000, FIVE_H), true);
  assert.strictEqual(isResetStep(16, 14, 60_000, WEEK), true);
  assert.strictEqual(isResetStep(14, 16, 60_000, FIVE_H), false);
  assert.strictEqual(isResetStep(14, 14, FIVE_H + 1, FIVE_H), true);
  // 小幅下降（非归零）同样切分窗口
  const smallDrop = [
    { ts: 1_000, s: 16, w: 20, req: 1 },
    { ts: 61_000, s: 14, w: 20, req: 2 },
    { ts: 121_000, s: 15, w: 20, req: 3 },
  ];
  assert.deepStrictEqual(detectResets(smallDrop, 's', FIVE_H), [61_000]);
  const winSmall = currentWindowStats(smallDrop, 's', FIVE_H);
  assert.strictEqual(winSmall.start, 61_000);
  assert.strictEqual(winSmall.used, 15);
  assert.strictEqual(winSmall.peak, 15);
  const oneToOneZero = [
    { ts: 1_000, s: 1, w: 30, req: 1 },
    { ts: 61_000, s: 1, w: 30, req: 2 },
    { ts: 121_000, s: 0, w: 30, req: 3 },
    { ts: 181_000, s: 0, w: 30, req: 4 },
  ];
  assert.deepStrictEqual(detectResets(oneToOneZero, 's', FIVE_H), [121_000]);
  const winAfterOne = currentWindowStats(oneToOneZero, 's', FIVE_H);
  assert.strictEqual(winAfterOne.start, 121_000);
  assert.strictEqual(winAfterOne.used, 0);
  assert.strictEqual(winAfterOne.peak, 0);
  const winBeforeOne = currentWindowStats(oneToOneZero.slice(0, 2), 's', FIVE_H);
  assert.strictEqual(winBeforeOne.start, 1_000);
  assert.strictEqual(winBeforeOne.peak, 1);

  // 当前窗口统计
  const cs = currentWindowStats(records, 's', FIVE_H);
  assert.strictEqual(cs.start, 4000);
  assert.strictEqual(cs.used, 0);
  assert.strictEqual(cs.peak, 0);
  const cw = currentWindowStats(records, 'w', WEEK);
  assert.strictEqual(cw.start, 5000);

  // 视图构建
  const view = buildHistoryView(records, 'all', 10000);
  assert.strictEqual(view.points.length, 5);
  assert.strictEqual(view.from, 1000);
  assert.strictEqual(view.to, 5000);
  assert.deepStrictEqual(view.resets.session, [4000]);
  assert.deepStrictEqual(view.resets.weekly, [5000]);
  assert.strictEqual(view.stats.totalRecords, 5);
  assert.strictEqual(view.stats.latest.req, 140);
  assert.deepStrictEqual(view.stats.range, {
    sessionPeak: 60,
    weeklyPeak: 50,
    sessionWindows: 2,
    weeklyWindows: 2,
  });

  // 时间范围过滤
  const now = 1000 + 24 * 3600000;
  const recent = Array.from({ length: 5 }, (_, i) => ({
    ts: now - (4 - i) * 3600000,
    s: i * 10,
    w: i * 5,
    req: i,
  }));
  const day = buildHistoryView(recent, '24h', now);
  assert.strictEqual(day.points.length, 5);
  const noData = buildHistoryView(recent, '24h', now + 3 * 86400000);
  assert.strictEqual(noData.points.length, 0);
  assert.strictEqual(noData.from, null);
  assert.strictEqual(sliceRange([], '7d', now).length, 0);

  // 降采样保留首尾与极值形态
  const big = Array.from({ length: 20000 }, (_, i) => ({
    ts: i * 1000,
    s: i === 12345 ? 100 : i % 5,
    w: i === 15000 ? 100 : i % 7,
    req: i,
  }));
  const sampled = downsample(big, 4800);
  assert.ok(sampled.length > 0 && sampled.length <= 7200, `sample size=${sampled.length}`);
  assert.strictEqual(sampled[0].ts, big[0].ts);
  assert.strictEqual(sampled[sampled.length - 1].ts, big[big.length - 1].ts);
  assert.ok(sampled.some((r) => r.s === 100), '保留 session 峰值');
  assert.ok(sampled.some((r) => r.w === 100), '保留 weekly 峰值');
  assert.ok(sampled.every((r, i) => i === 0 || r.ts >= sampled[i - 1].ts), '保持时间顺序');

  console.log('✅ history tests passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
