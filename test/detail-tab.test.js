const assert = require('assert');

const detailTab = require('../lib/detail-tab');
const {
  TABS,
  DEFAULT_TAB,
  normalizeTab,
  planTabChange,
  planRangeChange,
  planReload,
  planTick,
} = require('../renderer/detail-tabs');

// 最小 store 替身：记录写入，读回最后写入值
function fakeStore(initial) {
  const data = { ...(initial || {}) };
  return {
    data,
    get: (k) => data[k],
    set: (k, v) => { data[k] = v; },
  };
}

function run() {
  // ─── detailTab 持久化（lib/detail-tab.js）────────────────
  assert.deepStrictEqual([...detailTab.DETAIL_TABS], ['dashboard', 'logs', 'quota']);
  assert.strictEqual(detailTab.DEFAULT_DETAIL_TAB, 'dashboard');

  assert.strictEqual(detailTab.normalizeDetailTab('dashboard'), 'dashboard');
  assert.strictEqual(detailTab.normalizeDetailTab('logs'), 'logs');
  assert.strictEqual(detailTab.normalizeDetailTab('quota'), 'quota');
  assert.strictEqual(detailTab.normalizeDetailTab('QUOTA'), 'dashboard', '大小写不匹配回落默认');
  assert.strictEqual(detailTab.normalizeDetailTab(''), 'dashboard');
  assert.strictEqual(detailTab.normalizeDetailTab(undefined), 'dashboard');
  assert.strictEqual(detailTab.normalizeDetailTab(null), 'dashboard');
  assert.strictEqual(detailTab.normalizeDetailTab(42), 'dashboard');

  // 空 store / 未初始化 store：读默认，不抛错
  assert.strictEqual(detailTab.loadDetailTab(), 'dashboard');
  assert.strictEqual(detailTab.loadDetailTab(null), 'dashboard');
  assert.strictEqual(detailTab.loadDetailTab({}), 'dashboard');
  assert.strictEqual(detailTab.loadDetailTab(fakeStore()), 'dashboard');

  // 读写往返：写入归一化后的值
  const store = fakeStore();
  assert.strictEqual(detailTab.saveDetailTab(store, 'quota'), 'quota');
  assert.strictEqual(store.data.detailTab, 'quota');
  assert.strictEqual(detailTab.loadDetailTab(store), 'quota');

  assert.strictEqual(detailTab.saveDetailTab(store, 'nope'), 'dashboard');
  assert.strictEqual(store.data.detailTab, 'dashboard', '脏值写回时被归一化');
  assert.strictEqual(detailTab.loadDetailTab(store), 'dashboard');

  // 配置里已有脏值：读取时回落，不修改配置
  assert.strictEqual(detailTab.loadDetailTab(fakeStore({ detailTab: 'bogus' })), 'dashboard');

  // ─── 渲染层标签决策（renderer/detail-tabs.js）────────────
  assert.deepStrictEqual(TABS, ['dashboard', 'logs', 'quota']);
  assert.strictEqual(DEFAULT_TAB, 'dashboard');
  assert.strictEqual(normalizeTab('quota'), 'quota');
  assert.strictEqual(normalizeTab('x'), 'dashboard');

  // 切到额度：只显示额度面板，不拉日志、不重绘 canvas、范围按钮禁用
  const toQuota = planTabChange('quota', { logsLoaded: false, dashboardStale: false });
  assert.deepStrictEqual(toQuota.panels, { dashboard: false, logs: false, quota: true });
  assert.strictEqual(toQuota.drawChart, false);
  assert.strictEqual(toQuota.loadLogs, false);
  assert.strictEqual(toQuota.refreshQuota, true);
  assert.strictEqual(toQuota.rangeEnabled, false);
  assert.strictEqual(toQuota.reloadDashboard, false);

  // 额度 → 看板：补拉被标脏的看板 + 重绘 canvas
  const backToDash = planTabChange('dashboard', { logsLoaded: true, dashboardStale: true });
  assert.deepStrictEqual(backToDash.panels, { dashboard: true, logs: false, quota: false });
  assert.strictEqual(backToDash.drawChart, true);
  assert.strictEqual(backToDash.rangeEnabled, true);
  assert.strictEqual(backToDash.reloadDashboard, true, '标脏后切回必须补拉');
  assert.strictEqual(backToDash.refreshQuota, false);
  assert.strictEqual(
    planTabChange('dashboard', { dashboardStale: false }).reloadDashboard,
    false,
    '未标脏时不重复请求'
  );

  // 额度 → 日志：首次进入才拉日志
  const toLogs = planTabChange('logs', { logsLoaded: false, dashboardStale: true });
  assert.deepStrictEqual(toLogs.panels, { dashboard: false, logs: true, quota: false });
  assert.strictEqual(toLogs.loadLogs, true);
  assert.strictEqual(toLogs.drawChart, false);
  assert.strictEqual(toLogs.rangeEnabled, true);
  assert.strictEqual(planTabChange('logs', { logsLoaded: true }).loadLogs, false);

  // 非法标签：回落到看板
  assert.strictEqual(planTabChange('bogus').tab, 'dashboard');
  assert.strictEqual(planTabChange(undefined).tab, 'dashboard');

  // 改时间范围：额度标签下不发请求，只标脏
  assert.deepStrictEqual(planRangeChange('quota'), { reloadDashboard: false, reloadLogs: false, markStale: true });
  assert.deepStrictEqual(planRangeChange('dashboard'), { reloadDashboard: true, reloadLogs: false, markStale: false });
  assert.deepStrictEqual(planRangeChange('logs'), { reloadDashboard: true, reloadLogs: true, markStale: false });

  // detail-update 延迟重载：额度标签跳过看板，日志标签按已加载情况补拉
  assert.deepStrictEqual(planReload('quota', true), { reloadDashboard: false, reloadLogs: false, markStale: true });
  assert.deepStrictEqual(planReload('dashboard', true), { reloadDashboard: true, reloadLogs: false, markStale: false });
  assert.deepStrictEqual(planReload('logs', true), { reloadDashboard: true, reloadLogs: true, markStale: false });
  assert.deepStrictEqual(planReload('logs', false), { reloadDashboard: true, reloadLogs: false, markStale: false });

  // 60s 自动刷新：额度标签只同步额度，不打 NewAPI
  assert.deepStrictEqual(planTick('quota', true), { reloadDashboard: false, reloadLogs: false, syncQuota: true });
  assert.deepStrictEqual(planTick('dashboard', true), { reloadDashboard: true, reloadLogs: false, syncQuota: false });
  assert.deepStrictEqual(planTick('logs', true), { reloadDashboard: true, reloadLogs: true, syncQuota: false });
  assert.deepStrictEqual(planTick('logs', false), { reloadDashboard: true, reloadLogs: false, syncQuota: false });

  console.log('✅ detail tab tests passed');
}

run();
