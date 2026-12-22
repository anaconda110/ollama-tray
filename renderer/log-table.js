// 日志表纯逻辑（渲染层与 node 单测共用，无 DOM 依赖）
// - formatDateTime: 统一 YYYY-MM-DD HH:mm:ss（跨天不丢日期）
// - sortLogs: 时间 / 模型 / 用量 三列，升/降序；同值时按 id 倒序保持稳定
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LogTable = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const SORT_KEYS = ['ts', 'model', 'tokens'];

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatDateTime(ms) {
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '–';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
      `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function keyValue(item, key) {
    const it = item || {};
    if (key === 'model') return String(it.model || '').toLowerCase();
    if (key === 'tokens') return (Number(it.prompt) || 0) + (Number(it.completion) || 0);
    return Number(it.ts) || 0;
  }

  function compareLogs(a, b, key) {
    const av = keyValue(a, key);
    const bv = keyValue(b, key);
    if (typeof av === 'string') return av.localeCompare(bv);
    return av - bv;
  }

  function sortLogs(items, key, dir) {
    const k = SORT_KEYS.includes(key) ? key : 'ts';
    const sign = dir === 'asc' ? 1 : -1;
    const arr = Array.isArray(items) ? items.slice() : [];
    return arr.sort((a, b) => {
      const r = compareLogs(a, b, k);
      if (r !== 0) return r * sign;
      return (Number(b && b.id) || 0) - (Number(a && a.id) || 0);
    });
  }

  return { SORT_KEYS, formatDateTime, compareLogs, sortLogs };
}));
