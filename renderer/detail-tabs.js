// 详情窗标签切换的纯决策层（无 DOM 依赖，渲染层与 node 单测共用）
//
// 三个标签：dashboard（看板）/ logs（使用日志）/ quota（Ollama 额度）。
// 这里只回答「切到某个标签时该做什么」，detail.js 负责真正调用。
// 关键点：额度标签不显示 NewAPI 数据，因此不触发看板请求、不重绘 canvas、
// 不禁用时间范围按钮；离开额度标签时若看板被标脏，需要补拉一次。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DetailTabs = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const TABS = ['dashboard', 'logs', 'quota'];
  const DEFAULT_TAB = 'dashboard';

  function normalizeTab(tab) {
    return TABS.includes(tab) ? tab : DEFAULT_TAB;
  }

  // 切标签：返回该显示哪个面板、要不要重绘/补拉/同步额度、范围按钮是否可用
  function planTabChange(next, opts) {
    const o = opts || {};
    const tab = normalizeTab(next);
    const stale = !!o.dashboardStale;
    return {
      tab,
      panels: {
        dashboard: tab === 'dashboard',
        logs: tab === 'logs',
        quota: tab === 'quota',
      },
      // canvas 在隐藏面板里尺寸为 0，切回看板必须重绘
      drawChart: tab === 'dashboard',
      // 日志首次进入才拉取（与既有行为一致）
      loadLogs: tab === 'logs' && !o.logsLoaded,
      // 进入额度标签：读一次主进程已有状态（不强制打网络）
      refreshQuota: tab === 'quota',
      // 时间范围只对 NewAPI 视图有意义
      rangeEnabled: tab !== 'quota',
      reloadDashboard: tab === 'dashboard' && stale,
    };
  }

  // 改时间范围：额度标签下不发请求，只把看板标脏，切回时再拉
  function planRangeChange(tab) {
    const t = normalizeTab(tab);
    return {
      reloadDashboard: t !== 'quota',
      reloadLogs: t === 'logs',
      markStale: t === 'quota',
    };
  }

  // detail-update 广播触发的延迟重载：同样跳过额度标签
  function planReload(tab, logsLoaded) {
    const t = normalizeTab(tab);
    return {
      reloadDashboard: t !== 'quota',
      reloadLogs: t === 'logs' && !!logsLoaded,
      markStale: t === 'quota',
    };
  }

  // 60s 自动刷新：额度标签下只同步额度状态，不消耗 NewAPI 请求
  function planTick(tab, logsLoaded) {
    const t = normalizeTab(tab);
    return {
      reloadDashboard: t !== 'quota',
      reloadLogs: t === 'logs' && !!logsLoaded,
      syncQuota: t === 'quota',
    };
  }

  return { TABS, DEFAULT_TAB, normalizeTab, planTabChange, planRangeChange, planReload, planTick };
}));
