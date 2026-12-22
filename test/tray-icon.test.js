const { TRAY_ICON_VARIANTS, resolveVariant, trayVariantFor, createTrayIcons } = require('../lib/tray-icon');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// ─── 变体解析：未知/空值一律回落到 idle ───────────────────
assert.strictEqual(resolveVariant('ok'), 'ok');
assert.strictEqual(resolveVariant('error'), 'error');
assert.strictEqual(resolveVariant('bogus'), 'idle');
assert.strictEqual(resolveVariant(undefined), 'idle');
assert.strictEqual(resolveVariant(''), 'idle');
assert.strictEqual(resolveVariant('constructor'), 'idle', '原型链属性不算变体');

// 4 个变体各自指向一个真实存在的 PNG
const assetsDir = path.join(__dirname, '..', 'assets');
assert.strictEqual(Object.keys(TRAY_ICON_VARIANTS).length, 4);
for (const [variant, file] of Object.entries(TRAY_ICON_VARIANTS)) {
  assert.ok(fs.existsSync(path.join(assetsDir, file)), `${variant} -> ${file} 应存在`);
}

// ─── 变体判定：错误优先，其次 70 / 90 两档 ─────────────────
const q = (pct) => ({ weekly: { used_pct: pct } });
assert.strictEqual(trayVariantFor(q(0), null), 'ok');
assert.strictEqual(trayVariantFor(q(69), null), 'ok');
assert.strictEqual(trayVariantFor(q(70), null), 'warn');
assert.strictEqual(trayVariantFor(q(89), null), 'warn');
assert.strictEqual(trayVariantFor(q(90), null), 'error');
assert.strictEqual(trayVariantFor(q(100), null), 'error');
assert.strictEqual(trayVariantFor(q(95), 'TIMEOUT'), 'error', '错误码压过额度（非 NO_KEY）');
assert.strictEqual(trayVariantFor(q(95), 'FAILED'), 'error');
assert.strictEqual(trayVariantFor(q(95), 'KEY_INVALID'), 'error');
assert.strictEqual(trayVariantFor(q(95), 'NO_KEY'), 'idle', '未配置 Key 不是故障态');
assert.strictEqual(trayVariantFor(null, 'FAILED'), 'error', '失败时即使没有 quota 也走 error');
assert.strictEqual(trayVariantFor(null, null), 'idle');
assert.strictEqual(trayVariantFor({ weekly: { used_pct: '88' } }, null), 'idle', '非数字不算');
assert.strictEqual(trayVariantFor({}, null), 'idle');

// ─── 缓存与去重：假 nativeImage / 假 Tray 计数 ─────────────
function makeHarness({ templateImage = false } = {}) {
  const decodeCalls = [];
  const nativeImage = {
    createFromPath(p) {
      decodeCalls.push(p);
      return { path: p, template: false, setTemplateImage(v) { this.template = v; } };
    },
  };
  const tray = { images: [], setImage(img) { this.images.push(img); } };
  const icons = createTrayIcons({ nativeImage, assetsDir: '/app/assets', templateImage });
  return { tray, icons, decodeCalls };
}

// 1) 首轮 4 个变体各解码一次
{
  const { tray, icons, decodeCalls } = makeHarness();
  assert.strictEqual(icons.update(tray, 'ok'), true);
  assert.strictEqual(icons.update(tray, 'warn'), true);
  assert.strictEqual(icons.update(tray, 'error'), true);
  assert.strictEqual(icons.update(tray, 'idle'), true);
  assert.strictEqual(decodeCalls.length, 4, '4 个变体只解码 4 次');
  assert.deepStrictEqual(decodeCalls.map((p) => path.basename(p)).sort(), [
    'tray-error.png', 'tray-idle.png', 'tray-ok.png', 'tray-warn.png',
  ]);
  assert.strictEqual(tray.images.length, 4);
  assert.strictEqual(icons.size(), 4);
  const prefix = path.join('/app/assets') + path.sep;
  assert.ok(decodeCalls.every((p) => p.startsWith(prefix)), '路径由 assetsDir 拼接');
}

// 2) 变体没变不 setImage（复现刷新循环：同一额度连刷 60 轮）
{
  const { tray, icons, decodeCalls } = makeHarness();
  for (let i = 0; i < 60; i++) icons.update(tray, 'ok');
  assert.strictEqual(tray.images.length, 1, '同变体只 setImage 一次');
  assert.strictEqual(decodeCalls.length, 1, '同变体只解码一次');
}

// 3) 变体交替：只在切换时 setImage，且不重复解码
{
  const { tray, icons, decodeCalls } = makeHarness();
  const seq = ['ok', 'ok', 'warn', 'warn', 'warn', 'ok', 'idle', 'ok', 'warn'];
  const flips = [];
  seq.forEach((v, i) => { if (icons.update(tray, v)) flips.push(i); });
  assert.deepStrictEqual(flips, [0, 2, 5, 6, 7, 8]);
  assert.strictEqual(tray.images.length, 6);
  assert.strictEqual(decodeCalls.length, 3, 'ok / warn / idle 各解码一次');
  assert.strictEqual(icons.size(), 3);
}

// 4) 未知变体共享 idle 缓存项
{
  const { tray, icons, decodeCalls } = makeHarness();
  icons.update(tray, 'ok');
  icons.update(tray, 'nope');
  assert.strictEqual(tray.images.length, 2);
  assert.strictEqual(decodeCalls.length, 2, 'nope 走 idle，解码 idle 一次');
  assert.strictEqual(path.basename(tray.images[1].path), 'tray-idle.png');
  icons.update(tray, 'idle');
  assert.strictEqual(tray.images.length, 2, 'idle 已应用过，不再 setImage');
}

// 5) load 直接取用缓存，返回同一对象
{
  const { icons, decodeCalls } = makeHarness();
  const a = icons.load('warn');
  const b = icons.load('warn');
  assert.strictEqual(a, b);
  assert.strictEqual(decodeCalls.length, 1);
}

// 6) darwin 模板图标只设置一次（解码时）
{
  const { icons, decodeCalls } = makeHarness({ templateImage: true });
  const icon = icons.load('error');
  icons.load('error');
  assert.strictEqual(icon.template, true);
  assert.strictEqual(decodeCalls.length, 1);
  const plain = makeHarness({ templateImage: false });
  assert.strictEqual(plain.icons.load('error').template, false);
}

// 7) markApplied：托盘构造时已带图标，首个同变体更新跳过
{
  const { tray, icons, decodeCalls } = makeHarness();
  icons.markApplied('idle');
  assert.strictEqual(icons.update(tray, 'idle'), false);
  assert.strictEqual(tray.images.length, 0);
  assert.strictEqual(decodeCalls.length, 0);
  assert.strictEqual(icons.update(tray, 'ok'), true);
}

// 8) main.js 接线：走缓存、不再每轮 createFromPath
{
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes("require('./lib/tray-icon')"), 'main.js 引入 lib/tray-icon');
  assert.ok(mainSrc.includes('trayIcons.update(tray, trayVariantFor(quota, errCode))'), 'updateTrayIcon 走缓存 + 变体判定');
  assert.ok(mainSrc.includes("trayIcons.markApplied('idle')"), 'createTray 后同步去重状态');
  assert.ok(!/tray\.setImage\(/.test(mainSrc), 'main.js 不再直接 setImage');
  assert.ok(!/function loadTrayIcon[\s\S]{0,200}createFromPath/.test(mainSrc), 'loadTrayIcon 不再直接解码');
}

// 9) main.js 接线：#39 tooltip 两处设置（构造托盘 + 每次刷新）
{
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.strictEqual((mainSrc.match(/tray\.setToolTip\(/g) || []).length, 2, 'createTray 与 updateTrayIcon 各设一次');
  assert.strictEqual((mainSrc.match(/tray\.setToolTip\(t\('tooltip'\)\)/g) || []).length, 2, '两处都用 I18N.tooltip');
}

console.log('tray-icon tests passed');
