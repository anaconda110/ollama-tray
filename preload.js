const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onQuotaUpdate: (callback) => ipcRenderer.on('quota-update', (_e, data, lang) => callback(data, lang)),
  onQuotaError: (callback) => ipcRenderer.on('quota-error', (_e, code, lang) => callback(code, lang)),
  onQuotaRefreshing: (callback) => ipcRenderer.on('quota-refreshing', (_e, lang) => callback(lang)),
  onLangChange: (callback) => ipcRenderer.on('quota-lang', (_e, lang) => callback(lang)),
  onSettingsInit: (callback) => ipcRenderer.on('settings-init', (_e, data) => callback(data)),
  onDetailUpdate: (callback) => ipcRenderer.on('detail-update', (_e, cost, logs) => callback(cost, logs)),
  getState: () => ipcRenderer.invoke('quota:state'),
  refresh: () => ipcRenderer.invoke('quota:refresh'),
  saveKey: (key) => ipcRenderer.invoke('settings:saveKey', key),
  clearKey: () => ipcRenderer.invoke('settings:clearKey'),
  hasKey: () => ipcRenderer.invoke('settings:hasKey'),
  getPrefs: () => ipcRenderer.invoke('settings:getPrefs'),
  savePrefs: (prefs) => ipcRenderer.invoke('settings:savePrefs', prefs),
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
