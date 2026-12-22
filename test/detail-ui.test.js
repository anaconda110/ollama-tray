const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { formatRemaining, QUOTA_PER_DOLLAR } = require('../renderer/quota-format');
const { createAutoRefresh, DEFAULT_INTERVAL_MS } = require('../renderer/auto-refresh');

function run() {
  // ─── 额度换算（500000 quota = $1）────────────────────────
  assert.strictEqual(QUOTA_PER_DOLLAR, 500000);

  // NewAPI 的 quota 本身就是「剩余额度」（钱包页口径），usedQuota 只进 title
  const r = formatRemaining(1000000, 250000);
  assert.strictEqual(r.unlimited, false);
  assert.strictEqual(r.dollars, 2);
  assert.strictEqual(r.text, '$2.00');
  assert.ok(r.title.includes('剩余 quota=1000000'), r.title);
  assert.ok(r.title.includes('已用=250000'), r.title);
  assert.ok(/500000 quota = \$1/.test(r.title), r.title);

  // usedQuota 不参与相减：已用再多也不改变剩余额度
  assert.strictEqual(formatRemaining(1000000, 999999).text, '$2.00');
  assert.strictEqual(formatRemaining(1000000, 0).text, '$2.00');

  // 真实量级：quota=798,249,995 -> $1,596.50（相减会得到负数，这里必须不退化成 0）
  const real = formatRemaining(798249995, 1448229082);
  assert.strictEqual(real.text, '$1,596.50');
  assert.ok(real.title.includes('剩余 quota=798249995'), real.title);

  // 0 / -1 / 非法一律「不限」
  assert.strictEqual(formatRemaining(0, 123).unlimited, true);
  assert.strictEqual(formatRemaining(0, 123).text, '不限');
  assert.strictEqual(formatRemaining(-1, 123).text, '不限');
  assert.strictEqual(formatRemaining(undefined, 0).text, '不限');
  assert.strictEqual(formatRemaining('abc', 0).text, '不限');

  // ─── 自动刷新定时器 ─────────────────────────────────────
  assert.strictEqual(DEFAULT_INTERVAL_MS, 60000);

  let nextId = 1;
  const timers = new Map();
  const setIntervalFn = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; };
  const clearIntervalFn = (id) => { timers.delete(id); };
  let ticks = 0;
  const ar = createAutoRefresh({ intervalMs: 1234, onTick: () => { ticks++; }, setIntervalFn, clearIntervalFn });

  assert.strictEqual(ar.isRunning(), false);
  assert.strictEqual(ar.start(), true);
  assert.strictEqual(ar.start(), false, 'start 幂等，不重复建定时器');
  assert.strictEqual(timers.size, 1);
  assert.strictEqual([...timers.values()][0].ms, 1234, 'intervalMs 透传');

  // 定时器到点回调
  [...timers.values()][0].fn();
  assert.strictEqual(ticks, 1);

  // 隐藏：暂停并清理
  assert.deepStrictEqual(ar.onVisibility(true), { ticked: false, running: false });
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(ar.isRunning(), false);

  // 回到前台：立即刷新一次并恢复定时器
  assert.deepStrictEqual(ar.onVisibility(false), { ticked: true, running: true });
  assert.strictEqual(ticks, 2);
  assert.strictEqual(timers.size, 1);

  // 已在前台再次触发可见事件：仍只有 1 个定时器
  ar.onVisibility(false);
  assert.strictEqual(timers.size, 1);

  // 窗口关闭：stop 清理
  assert.strictEqual(ar.stop(), true);
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(ar.isRunning(), false);
  assert.strictEqual(ar.stop(), false, '重复 stop 无副作用');

  // 缺少注入依赖时报错
  assert.throws(() => createAutoRefresh({ onTick: () => {} }), /setIntervalFn/);

  // ─── 看板刷新间隔来自设置页偏好（#2）──────────────────
  {
    const root = path.join(__dirname, '..');
    const detailSrc = fs.readFileSync(path.join(root, 'renderer', 'detail.js'), 'utf8');
    assert.ok(!detailSrc.includes('60 * 1000'), 'detail.js 不再写死 60 秒');
    assert.ok(detailSrc.includes('window.api.getPrefs'), 'init 读 settings:getPrefs 取初值');
    assert.ok(detailSrc.includes('prefs.refreshInterval'), '间隔取 prefs.refreshInterval');
    assert.ok(detailSrc.includes('onPrefsChanged'), '订阅 prefs-changed');
    assert.ok(detailSrc.includes('intervalMs: autoRefreshSec * 1000'), '定时器使用变量间隔');
    assert.ok(/applyRefreshInterval[\s\S]{0,300}stopAutoRefresh\(\);[\s\S]{0,80}startAutoRefresh\(\);/.test(detailSrc),
      '收到新间隔后 stop 再 start');

    const preloadSrc = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
    assert.ok(preloadSrc.includes("ipcRenderer.on('prefs-changed'"), 'preload 暴露 onPrefsChanged');

    const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("broadcastDetailQuota('prefs-changed'"), 'settings:savePrefs 广播 prefs-changed');
  }

  console.log('✅ detail UI tests passed');
}

run();
