const { contextBridge, ipcRenderer } = require('electron');

// 详情窗初始标签：主进程在 did-finish-load 时推送，渲染层可能在之后才订阅，
// 因此在 preload 侧缓存最后一次值并在订阅时回放，避免丢消息。
let detailInitTab = null;
const detailInitTabListeners = [];
ipcRenderer.on('detail-init-tab', (_e, tab) => {
  detailInitTab = tab;
  for (const fn of detailInitTabListeners) fn(tab);
});

contextBridge.exposeInMainWorld('api', {
  onQuotaUpdate: (callback) => ipcRenderer.on('quota-update', (_e, data, lang) => callback(data, lang)),
  onQuotaError: (callback) => ipcRenderer.on('quota-error', (_e, code, lang) => callback(code, lang)),
  onQuotaRefreshing: (callback) => ipcRenderer.on('quota-refreshing', (_e, lang) => callback(lang)),
  onLangChange: (callback) => ipcRenderer.on('quota-lang', (_e, lang) => callback(lang)),
  onSettingsInit: (callback) => ipcRenderer.on('settings-init', (_e, data) => callback(data)),
  onDetailUpdate: (callback) => ipcRenderer.on('detail-update', (_e, cost, logs) => callback(cost, logs)),
  // 详情窗标签：初始标签 + 停留标签持久化
  onDetailInitTab: (callback) => {
    detailInitTabListeners.push(callback);
    if (detailInitTab) callback(detailInitTab);
  },
  setDetailTab: (tab) => ipcRenderer.send('detail:set-tab', tab),
  getState: () => ipcRenderer.invoke('quota:state'),
  refresh: () => ipcRenderer.invoke('quota:refresh'),
  saveKey: (key) => ipcRenderer.invoke('settings:saveKey', key),
  clearKey: () => ipcRenderer.invoke('settings:clearKey'),
  hasKey: () => ipcRenderer.invoke('settings:hasKey'),
  getPrefs: () => ipcRenderer.invoke('settings:getPrefs'),
  savePrefs: (prefs) => ipcRenderer.invoke('settings:savePrefs', prefs),
  // 设置页保存偏好后主进程广播，看板按新的刷新间隔重建定时器
  onPrefsChanged: (callback) => ipcRenderer.on('prefs-changed', (_e, prefs) => callback(prefs)),
  openKeysPage: () => ipcRenderer.invoke('settings:openKeysPage'),
  getLang: () => ipcRenderer.invoke('app:getLang'),
  setLang: (lang) => ipcRenderer.invoke('settings:setLang', lang),
  // 额度历史
  openHistory: () => ipcRenderer.invoke('history:open'),
  loadHistory: (range) => ipcRenderer.invoke('history:load', range),
  // 数据看板（NewAPI）
  detailRefresh: () => ipcRenderer.invoke('detail:refresh'),
  newapiStatus: () => ipcRenderer.invoke('newapi:status'),
  newapiDashboard: (range) => ipcRenderer.invoke('newapi:dashboard', range),
  newapiLogs: (opts) => ipcRenderer.invoke('newapi:logs', opts),
  newapiSaveConfig: (cfg) => ipcRenderer.invoke('newapi:saveConfig', cfg),
  newapiClearConfig: () => ipcRenderer.invoke('newapi:clearConfig'),
  newapiConfig: () => ipcRenderer.invoke('newapi:config'),
});
