// NewAPI 看板装载：三次请求互不依赖，并发发出（3 RTT → 1 RTT）
//
// 必需项：fetchDashboard 失败直接抛出，看板无法成形。
// 可选项：fetchLogStat（rpm/tpm 总览）与 fetchSelf（剩余额度卡）失败时回调 onError，
//         对应字段降级为 null，不阻断看板。
// 本模块不访问网络、不依赖 electron，便于单测：三个 fetch* 全部由调用方注入。

const viewLib = require('./newapi-view');

// 可选项包装：失败只回调，不向 Promise.all 抛错
function optional(name, task, onError) {
  return Promise.resolve()
    .then(task)
    .catch((e) => {
      if (typeof onError === 'function') onError(name, e);
      return null;
    });
}

// range -> 并发拉 dashboard + stat + self -> buildView
// 返回 { view, user }；user 在 fetchSelf 失败时为 null
async function loadDashboard({ range, nowMs, fetchDashboard, fetchLogStat, fetchSelf, onError } = {}) {
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  const win = viewLib.rangeWindow(range, at);
  const [rows, stat, user] = await Promise.all([
    Promise.resolve().then(() =>
      fetchDashboard({ startMs: win.startMs, endMs: win.endMs, interval: win.interval })
    ),
    optional('stat', () => fetchLogStat({ startMs: win.startMs, endMs: win.endMs }), onError),
    optional('self', () => fetchSelf(), onError),
  ]);
  const view = viewLib.buildView({
    rows: Array.isArray(rows) ? rows : [],
    range: win.range,
    startMs: win.startMs,
    endMs: win.endMs,
    interval: win.interval,
    stat,
    nowMs: at,
  });
  return { view, user: user || null };
}

module.exports = { loadDashboard };
