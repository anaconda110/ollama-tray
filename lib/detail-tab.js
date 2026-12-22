// detailTab 持久化：记住详情窗上次停留的标签，供托盘「详情」重开时定位。
// 纯函数 + store 适配，无 Electron 依赖，供 node 单测直接 require。
const DETAIL_TABS = Object.freeze(['dashboard', 'logs', 'quota']);
const DEFAULT_DETAIL_TAB = 'dashboard';

// 非法值（旧版本遗留、手改配置、undefined）一律回落到看板
function normalizeDetailTab(tab) {
  return DETAIL_TABS.includes(tab) ? tab : DEFAULT_DETAIL_TAB;
}

// 从 electron-store 读取；store 缺失或未初始化时回落到默认值
function loadDetailTab(store) {
  if (!store || typeof store.get !== 'function') return DEFAULT_DETAIL_TAB;
  return normalizeDetailTab(store.get('detailTab'));
}

// 写入并返回归一化后的值（写回的是归一化结果，避免脏值进配置文件）
function saveDetailTab(store, tab) {
  const value = normalizeDetailTab(tab);
  if (store && typeof store.set === 'function') store.set('detailTab', value);
  return value;
}

module.exports = {
  DETAIL_TABS,
  DEFAULT_DETAIL_TAB,
  normalizeDetailTab,
  loadDetailTab,
  saveDetailTab,
};
