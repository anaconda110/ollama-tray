// 看板自动刷新定时器（渲染层与 node 单测共用，不直接摸 DOM）
// - start() 幂等：重复调用只保留一个 interval
// - visibility 隐藏时 stop，回到前台先 onTick 一次再 start
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AutoRefresh = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_INTERVAL_MS = 60 * 1000;

  function createAutoRefresh({ intervalMs = DEFAULT_INTERVAL_MS, onTick, setIntervalFn, clearIntervalFn } = {}) {
    if (typeof onTick !== 'function') throw new Error('createAutoRefresh 需要 onTick');
    if (typeof setIntervalFn !== 'function' || typeof clearIntervalFn !== 'function') {
      throw new Error('createAutoRefresh 需要 setIntervalFn/clearIntervalFn');
    }
    let timer = null;
    let running = false;

    function start() {
      if (running) return false;
      running = true;
      timer = setIntervalFn(onTick, intervalMs);
      return true;
    }

    function stop() {
      if (!running) return false;
      running = false;
      if (timer != null) clearIntervalFn(timer);
      timer = null;
      return true;
    }

    // hidden=true 暂停；hidden=false 立即刷新一次再恢复定时器
    function onVisibility(hidden) {
      if (hidden) {
        stop();
        return { ticked: false, running: false };
      }
      onTick();
      start();
      return { ticked: true, running: true };
    }

    return {
      start,
      stop,
      onVisibility,
      isRunning: () => running,
      intervalMs,
    };
  }

  return { DEFAULT_INTERVAL_MS, createAutoRefresh };
}));
