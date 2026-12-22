const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { isWindowAlive, ensureUsableWindow, safeSend } = require('../lib/popup-guard');

function run() {
  // ─── isWindowAlive ────────────────────────────────────
  assert.strictEqual(isWindowAlive(null), false, 'null 不可用');
  assert.strictEqual(isWindowAlive(undefined), false, 'undefined 不可用');
  assert.strictEqual(isWindowAlive({}), false, '缺 isDestroyed 视为不可用');
  assert.strictEqual(isWindowAlive({ isDestroyed: () => false }), true);
  assert.strictEqual(isWindowAlive({ isDestroyed: () => true }), false, '已销毁不可用');

  // ─── ensureUsableWindow：存活复用 ─────────────────────
  const live = { isDestroyed: () => false, id: 'live' };
  let ref = live;
  let creates = 0;
  const state = {
    get: () => ref,
    set: (w) => { ref = w; },
    create: () => { creates += 1; return { isDestroyed: () => false, id: 'fresh' }; },
  };
  let r = ensureUsableWindow(state);
  assert.strictEqual(r.window.id, 'live', '存活窗口直接复用');
  assert.strictEqual(r.created, false);
  assert.strictEqual(r.staleDestroyed, false);
  assert.strictEqual(creates, 0, '存活时不得重建');

  // ─── ensureUsableWindow：已销毁自愈 ───────────────────
  ref = { isDestroyed: () => true, id: 'dead' };
  r = ensureUsableWindow(state);
  assert.strictEqual(r.window.id, 'fresh', '已销毁必须重建');
  assert.strictEqual(r.created, true);
  assert.strictEqual(r.staleDestroyed, true, '标记旧引用已销毁');
  assert.strictEqual(ref.id, 'fresh', '重建结果写回引用');
  assert.strictEqual(creates, 1);

  // ─── ensureUsableWindow：null 引用首次创建 ────────────
  ref = null;
  r = ensureUsableWindow(state);
  assert.strictEqual(r.window.id, 'fresh');
  assert.strictEqual(r.staleDestroyed, false, 'null 不是 stale');
  assert.strictEqual(creates, 2);

  // ─── ensureUsableWindow：create 抛错时引用不悬挂 ──────
  ref = { isDestroyed: () => true };
  let threw = false;
  try {
    ensureUsableWindow({
      get: () => ref,
      set: (w) => { ref = w; },
      create: () => { throw new Error('boom'); },
    });
  } catch (e) {
    threw = e.message === 'boom';
  }
  assert.ok(threw, 'create 异常必须上抛');
  assert.strictEqual(ref, null, '异常后引用置空，不悬挂已销毁窗口');

  // ─── safeSend ─────────────────────────────────────────
  let sent = [];
  const alive = { isDestroyed: () => false, webContents: { send: (...a) => sent.push(a) } };
  assert.strictEqual(safeSend(alive, (wc) => wc.send('quota-update', 1)), true);
  assert.deepStrictEqual(sent, [['quota-update', 1]]);

  const dead = { isDestroyed: () => true, webContents: { send: () => sent.push('dead') } };
  assert.strictEqual(safeSend(dead, (wc) => wc.send('x')), false, '已销毁不发送');
  assert.strictEqual(sent.length, 1, '已销毁窗口未产生发送');

  // 销毁瞬间 webContents 抛错也不外泄
  const racy = { isDestroyed: () => false, webContents: { send: () => { throw new Error('destroyed'); } } };
  assert.strictEqual(safeSend(racy, (wc) => wc.send('x')), false, 'send 抛错被吞并返回 false');

  // ─── main.js 接线回归（main.js 依赖 electron，只能做源码断言）───
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(/const \{[^}]*ensureUsableWindow[^}]*\} = require\('\.\/lib\/popup-guard'\)/.test(main), 'main.js 必须引入守卫');

  const showBody = main.slice(main.indexOf('function showPopup('), main.indexOf('function hidePopup('));
  assert.ok(showBody.includes('ensurePopupWindow()'), 'showPopup 必须先自愈再取尺寸');
  assert.ok(showBody.indexOf('ensurePopupWindow()') < showBody.indexOf('win.getSize()'), '自愈必须在 getSize() 之前');
  assert.ok(!/if \(!popupWindow \|\| !tray\) return;/.test(showBody), '旧的直接 return 守卫已移除');

  const activateBody = main.slice(main.indexOf("app.on('activate'"));
  const destroyIdx = activateBody.indexOf('popupWindow.destroy()');
  const createIdx = activateBody.indexOf('createPopupWindow()');
  assert.ok(destroyIdx !== -1, 'activate 必须销毁旧窗口');
  assert.ok(destroyIdx < createIdx, 'activate 必须先销毁再重建');
  assert.ok(!/getAllWindows\(\)\.length === 0/.test(activateBody), 'activate 不再受“无窗口”条件限制');

  console.log('popup-guard tests passed');
}

run();
