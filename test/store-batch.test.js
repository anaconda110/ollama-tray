const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const { deepEqual, writeIfChanged, writeBatch, buildSnapshot } = require('../lib/store-batch');

// ─── 假 store：语义与 electron-store 一致（set(string|object)），记录每次落盘 ───
// 对象形式只记一次写：真实 conf 在对象形式下逐键改内存、循环结束才 _write 一次。
function createFakeStore(initial) {
  const data = JSON.parse(JSON.stringify(initial || {}));
  const writes = [];
  return {
    data,
    writes,
    get(key) { return data[key]; },
    set(key, value) {
      const patch = typeof key === 'object' ? key : { [key]: value };
      const clone = JSON.parse(JSON.stringify(patch)); // 模拟序列化：写入后与原对象无引用关系
      Object.assign(data, clone);
      writes.push(Object.keys(clone));
    },
  };
}

// ─── deepEqual ──────────────────────────────────────────
assert.strictEqual(deepEqual(1, 1), true);
assert.strictEqual(deepEqual('a', 'a'), true);
assert.strictEqual(deepEqual(NaN, NaN), true, 'NaN 与自身相等（JSON 里不会出现，但比较要保持一致）');
assert.strictEqual(deepEqual(0, false), false);
assert.strictEqual(deepEqual(null, {}), false);
assert.strictEqual(deepEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true, '键顺序不影响比较');
assert.strictEqual(deepEqual({ a: 1 }, { a: 1, b: undefined }), false, '键数量不同即不同');
assert.strictEqual(deepEqual({ a: 1, b: 2 }, { a: 1, b: 3 }), false);
assert.strictEqual(deepEqual([1, 2], [1, 2, 3]), false);
assert.strictEqual(deepEqual([1, 2], { 0: 1, 1: 2 }), false, '数组与对象不互通');

// ─── writeIfChanged ─────────────────────────────────────
const s1 = createFakeStore();
assert.strictEqual(writeIfChanged(s1, 'lang', 'zh'), true);
assert.strictEqual(s1.writes.length, 1);
assert.strictEqual(writeIfChanged(s1, 'lang', 'zh'), false, '同值不写');
assert.strictEqual(s1.writes.length, 1);
assert.strictEqual(writeIfChanged(s1, 'lang', 'en'), true);
assert.strictEqual(s1.writes.length, 2);
assert.strictEqual(writeIfChanged(s1, 'lang', undefined), false, 'undefined 不落盘');
assert.strictEqual(s1.writes.length, 2);

// ─── writeBatch：只写变化键，且合并成一次 set ──────────────
const s2 = createFakeStore({ sessionAnchorMs: 111, weeklyAnchorMs: 222, lang: 'zh' });
const n1 = writeBatch(s2, { sessionAnchorMs: 111, weeklyAnchorMs: 333, lang: 'zh', note: undefined });
assert.strictEqual(n1, 1, '只有 weeklyAnchorMs 变化');
assert.strictEqual(s2.writes.length, 1, '3 个键合并成 1 次落盘');
assert.deepStrictEqual(s2.writes[0], ['weeklyAnchorMs']);
assert.strictEqual(s2.data.weeklyAnchorMs, 333);
assert.strictEqual(s2.data.sessionAnchorMs, 111);

const n2 = writeBatch(s2, { sessionAnchorMs: 111, weeklyAnchorMs: 333, lang: 'zh' });
assert.strictEqual(n2, 0);
assert.strictEqual(s2.writes.length, 1, '全部未变时完全不落盘');
assert.strictEqual(writeBatch(s2, {}), 0);
assert.strictEqual(writeBatch(s2, null), 0);
assert.strictEqual(s2.writes.length, 1);

// ─── buildSnapshot：内容变化才落盘，ts 记为变化时刻 ─────────
const quotaA = {
  five_hour: { used_pct: 4, reset_at: '2026-12-22T10:00:00.000Z', resetSource: 'api' },
  weekly: { used_pct: 56, reset_at: '2026-12-28T00:00:00.000Z', resetSource: 'api' },
};
const s3 = createFakeStore();
const snap1 = buildSnapshot(s3, quotaA, 1_700_000_000_000);
assert.deepStrictEqual(snap1, { ...quotaA, ts: 1_700_000_000_000 });
writeBatch(s3, { lastQuotaSnapshot: snap1 });

const snap2 = buildSnapshot(s3, quotaA, 1_700_000_060_000);
assert.strictEqual(snap2, null, '只有 ts 不同：快照不重写');

const quotaB = {
  ...quotaA,
  five_hour: { ...quotaA.five_hour, used_pct: 9 },
};
const snap3 = buildSnapshot(s3, quotaB, 1_700_000_120_000);
assert.deepStrictEqual(snap3, { ...quotaB, ts: 1_700_000_120_000 }, 'usage 变化：ts 更新为本次变化时刻');

// 默认值 {} 不能被当成「已采样」
assert.deepStrictEqual(
  buildSnapshot(createFakeStore({ lastQuotaSnapshot: {} }), quotaA, 42),
  { ...quotaA, ts: 42 },
);

// ─── 一轮刷新 = 锚点 + 快照合并成一次写（P5 验收）─────────────
// 复现 main.js refreshQuota 的新路径：applyFixedResetAnchor 只算锚点，
// buildSnapshot 决定快照，writeBatch 比较后合并落盘。
function simulateRefresh(store, { quota, sessionAnchorMs, weeklyAnchorMs, nowMs }) {
  const updates = { sessionAnchorMs, weeklyAnchorMs };
  const snapshot = buildSnapshot(store, quota, nowMs);
  if (snapshot) updates.lastQuotaSnapshot = snapshot;
  return writeBatch(store, updates);
}

const s4 = createFakeStore();
const t0 = 1_700_000_000_000;

// 第 1 轮：锚点与快照都要写 -> 1 次落盘（旧实现是 3 次：session、weekly、snapshot）
assert.strictEqual(simulateRefresh(s4, {
  quota: quotaA, sessionAnchorMs: 1_700_010_800_000, weeklyAnchorMs: 1_700_006_400_000, nowMs: t0,
}), 3);
assert.strictEqual(s4.writes.length, 1);
assert.deepStrictEqual(s4.writes[0].sort(), ['lastQuotaSnapshot', 'sessionAnchorMs', 'weeklyAnchorMs']);

// 第 2 轮：同一份数据（api 权威 resets_at 稳定）-> 0 次落盘
assert.strictEqual(simulateRefresh(s4, {
  quota: { ...quotaA },
  sessionAnchorMs: 1_700_010_800_000,
  weeklyAnchorMs: 1_700_006_400_000,
  nowMs: t0 + 60_000,
}), 0);
assert.strictEqual(s4.writes.length, 1);

// 第 3 轮：只有 usage 变了 -> 1 次落盘，且只带 lastQuotaSnapshot
assert.strictEqual(simulateRefresh(s4, {
  quota: quotaB, sessionAnchorMs: 1_700_010_800_000, weeklyAnchorMs: 1_700_006_400_000, nowMs: t0 + 120_000,
}), 1);
assert.strictEqual(s4.writes.length, 2);
assert.deepStrictEqual(s4.writes[1], ['lastQuotaSnapshot']);
assert.strictEqual(s4.data.lastQuotaSnapshot.ts, t0 + 120_000);

// 三轮合计 2 次写；旧路径（3 键 × 3 轮）是 9 次
const oldPathWrites = 3 * 3;
assert.ok(s4.writes.length <= oldPathWrites);

// ─── 真实 conf（electron-store 的引擎）验证「对象形式 = 一次 _write」──
const Conf = createRequire(require.resolve('electron-store'))('conf');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-tray-store-'));
try {
  const real = new Conf({ cwd: tmpDir, configName: 'ollama-tray-config' });
  let diskWrites = 0;
  real._write = function countedWrite(value) {
    diskWrites += 1;
    return Conf.prototype._write.call(this, value);
  };

  const quota = {
    five_hour: { used_pct: 12, reset_at: '2026-12-22T15:00:00.000Z', resetSource: 'api' },
    weekly: { used_pct: 34, reset_at: '2026-12-28T00:00:00.000Z', resetSource: 'api' },
  };
  const nowMs = 1_700_000_000_000;
  const firstSnap = buildSnapshot(real, quota, nowMs);
  assert.ok(firstSnap, '空 store 首次刷新必须生成快照');
  const written = writeBatch(real, {
    sessionAnchorMs: 1_700_010_800_000,
    weeklyAnchorMs: 1_700_006_400_000,
    lastQuotaSnapshot: firstSnap,
  });
  assert.strictEqual(written, 3);
  assert.strictEqual(diskWrites, 1, 'store.set(object) 只触发一次原子写');

  const onDisk = JSON.parse(fs.readFileSync(real.path, 'utf8'));
  assert.strictEqual(onDisk.sessionAnchorMs, 1_700_010_800_000);
  assert.strictEqual(onDisk.weeklyAnchorMs, 1_700_006_400_000);
  assert.strictEqual(onDisk.lastQuotaSnapshot.ts, nowMs);
  assert.strictEqual(onDisk.lastQuotaSnapshot.five_hour.used_pct, 12);

  // 第二轮同样的数据：不碰磁盘（快照为 null 表示不更新，不能把 null 写进去）
  const nextSnap = buildSnapshot(real, quota, nowMs + 60_000);
  assert.strictEqual(nextSnap, null);
  assert.strictEqual(writeBatch(real, {
    sessionAnchorMs: 1_700_010_800_000,
    weeklyAnchorMs: 1_700_006_400_000,
  }), 0);
  assert.strictEqual(diskWrites, 1);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('✅ store-batch tests passed');
