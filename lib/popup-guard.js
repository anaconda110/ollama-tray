'use strict';

// 弹窗生命周期守卫：BrowserWindow 被 destroy（系统关机、显示器重排、窗口被关）后
// 引用仍留在 popupWindow 上，此时再调 getSize()/showInactive()/webContents.send()
// 会抛 "Object has been destroyed"。这里提供两件事：
//   1) isWindowAlive  —— 统一的可用性判定（null / 已销毁 / 缺 isDestroyed 都算不可用）
//   2) ensureUsableWindow —— 可用则复用，已销毁则清引用后重建（自愈）
//   3) safeSend —— 只对存活窗口发送 IPC，销毁瞬间也不炸

function isWindowAlive(win) {
  return !!win && typeof win.isDestroyed === 'function' && !win.isDestroyed();
}

// state: { get(): win|null, set(win|null): void, create(): win|null }
// 返回 { window, created, staleDestroyed }；create 抛错时不吞，引用先置空再抛。
function ensureUsableWindow(state) {
  const current = state.get();
  if (isWindowAlive(current)) {
    return { window: current, created: false, staleDestroyed: false };
  }
  const staleDestroyed = !!current;
  if (current) state.set(null);
  const next = state.create();
  state.set(next || null);
  return { window: state.get(), created: !!next, staleDestroyed };
}

// 只对存活窗口执行 send；返回是否真的发出。
// send(webContents) 由调用方传入，便于测试时替换。
function safeSend(win, send) {
  if (!isWindowAlive(win)) return false;
  try {
    send(win.webContents);
    return true;
  } catch {
    return false;
  }
}

module.exports = { isWindowAlive, ensureUsableWindow, safeSend };
