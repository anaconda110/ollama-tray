const I18N = {
  zh: {
    settingsTitle: '设置 API Key',
    settingsSubtitle: '用于安全获取 Ollama Cloud 账号的用量配额',
    keyLabel: '粘贴 Ollama Cloud API Key',
    keyHint: 'Key 仅保存在本机安全存储中（Electron safeStorage 加密），不会上传。未设置时会自动读取本机 Maka 凭据库中的 Ollama Cloud key。',
    openSite: '打开 API Keys 页面',
    siteOpened: '已在浏览器打开 ollama.com/settings/keys',
    save: '保存并刷新',
    clear: '清除',
    saved: '已保存，正在刷新…',
    saveOk: '已保存并刷新成功',
    saveInvalid: 'Key 无效或已过期，请检查后重试',
    saveFailed: '已保存，但刷新失败（网络或接口异常）',
    cleared: '已清除本地 Key',
    clearedVault: '已清除本地 Key；仍检测到 Maka/环境变量 Key',
    needKey: '请先粘贴 API Key',
    prefsTitle: '刷新设置',
    refreshInterval: '自动刷新间隔（秒，最小 10）',
    popupStale: '弹窗打开时超过多久自动刷新（秒，最小 5）',
    prefsSave: '保存刷新设置',
    prefsSaved: '刷新设置已保存',
    prefsInvalid: '请输入有效数字（刷新间隔 ≥10，弹窗过期 ≥5）',
    newapiTitle: 'NewAPI 数据看板（可选 · 实验性）',
    newapiUrl: 'NewAPI 地址',
    newapiUser: '管理员账号',
    newapiPass: '管理员密码',
    newapiHint: '可选实验功能：用管理员账号登录自建 NewAPI（v1.0+），在独立窗口查看全局的按模型 token/请求量、用量趋势和逐条使用日志。只展示 NewAPI 的原始统计，不做成本估算。凭证仅存本机加密存储。',
    newapiSave: '保存 NewAPI 配置',
    newapiClear: '清除',
    newapiSaved: 'NewAPI 配置已保存',
    newapiCleared: 'NewAPI 配置已清除',
  },
  en: {
    settingsTitle: 'Set API Key',
    settingsSubtitle: 'Used to securely fetch your Ollama Cloud usage quota',
    keyLabel: 'Paste Ollama Cloud API Key',
    keyHint: 'Key is stored locally in encrypted storage (Electron safeStorage) and never uploaded. If unset, the Ollama Cloud key in the local Maka credential vault is used automatically.',
    openSite: 'Open API Keys page',
    siteOpened: 'Opened ollama.com/settings/keys in browser',
    save: 'Save & Refresh',
    clear: 'Clear',
    saved: 'Saved, refreshing…',
    saveOk: 'Saved and refreshed',
    saveInvalid: 'Key invalid or expired — please check and retry',
    saveFailed: 'Saved, but refresh failed (network or API error)',
    cleared: 'Local key cleared',
    clearedVault: 'Local key cleared; a Maka/env key is still in use',
    needKey: 'Please paste an API key first',
    prefsTitle: 'Refresh settings',
    refreshInterval: 'Auto-refresh interval (sec, min 10)',
    popupStale: 'Refresh on popup if older than (sec, min 5)',
    prefsSave: 'Save refresh settings',
    prefsSaved: 'Refresh settings saved',
    prefsInvalid: 'Enter valid numbers (interval >= 10, stale >= 5)',
    newapiTitle: 'NewAPI Dashboard (optional · experimental)',
    newapiUrl: 'NewAPI base URL',
    newapiUser: 'Admin username',
    newapiPass: 'Admin password',
    newapiHint: 'Optional experimental feature: sign in to a self-hosted NewAPI (v1.0+) with an admin account to view global per-model tokens/requests, usage trends and raw request logs in a separate window. Shows NewAPI stats as-is, no cost estimation. Credentials stored locally (encrypted).',
    newapiSave: 'Save NewAPI config',
    newapiClear: 'Clear',
    newapiSaved: 'NewAPI config saved',
    newapiCleared: 'NewAPI config cleared',
  },
};

let currentLang = 'zh';

function setLang(lang) {
  currentLang = lang === 'zh' ? 'zh' : 'en';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (I18N[currentLang][key]) el.textContent = I18N[currentLang][key];
  });
  document.getElementById('langZh').classList.toggle('active', currentLang === 'zh');
  document.getElementById('langEn').classList.toggle('active', currentLang === 'en');
}

function showStatus(text, type) {
  const msg = document.getElementById('statusMsg');
  msg.textContent = text;
  msg.className = 'status-msg ' + (type || '');
  setTimeout(() => { msg.textContent = ''; msg.className = 'status-msg'; }, 3000);
}

async function init() {
  const lang = await window.api.getLang();
  setLang(lang);
  const initData = await new Promise((resolve) => {
    window.api.onSettingsInit((data) => resolve(data));
    setTimeout(async () => {
      if (!resolve._called) {
        const r = await window.api.hasKey();
        resolve(r);
      }
    }, 50);
  });
  if (initData.hasKey) {
    const savedText = currentLang === 'zh' ? '（已配置 Key，粘贴可覆盖）' : '(Key configured; paste to override)';
    document.getElementById('keyInput').placeholder = savedText;
  }
}

document.getElementById('openSiteBtn').addEventListener('click', async () => {
  await window.api.openKeysPage();
  showStatus(I18N[currentLang].siteOpened, 'ok');
});
document.getElementById('saveBtn').addEventListener('click', async () => {
  const key = document.getElementById('keyInput').value.trim();
  if (!key) { showStatus(I18N[currentLang].needKey, 'error'); return; }
  showStatus(I18N[currentLang].saved, 'ok');
  const result = await window.api.saveKey(key);
  if (result && result.ok) showStatus(I18N[currentLang].saveOk, 'ok');
  else if (result && (result.error === 'KEY_INVALID' || result.error === 'KEY_FORMAT')) {
    showStatus(I18N[currentLang].saveInvalid, 'error');
  } else showStatus(I18N[currentLang].saveFailed, 'error');
});
document.getElementById('clearBtn').addEventListener('click', async () => {
  document.getElementById('keyInput').value = '';
  const r = await window.api.clearKey();
  showStatus(r && r.hasKey ? I18N[currentLang].clearedVault : I18N[currentLang].cleared, 'ok');
});

// ─── 刷新设置 ───
async function loadPrefs() {
  if (!window.api.getPrefs) return;
  try {
    const p = await window.api.getPrefs();
    document.getElementById('refreshIntervalInput').value = p.refreshInterval || 60;
    document.getElementById('popupStaleInput').value = p.popupRefreshStaleSec || 30;
  } catch {}
}
document.getElementById('prefsSaveBtn').addEventListener('click', async () => {
  const refreshInterval = Number(document.getElementById('refreshIntervalInput').value);
  const popupRefreshStaleSec = Number(document.getElementById('popupStaleInput').value);
  if (!Number.isFinite(refreshInterval) || refreshInterval < 10 || !Number.isFinite(popupRefreshStaleSec) || popupRefreshStaleSec < 5) {
    showStatus(I18N[currentLang].prefsInvalid, 'error');
    return;
  }
  const r = await window.api.savePrefs({ refreshInterval, popupRefreshStaleSec });
  showStatus(r && r.ok ? I18N[currentLang].prefsSaved : 'Failed', r && r.ok ? 'ok' : 'error');
});
document.getElementById('langZh').addEventListener('click', async () => { await window.api.setLang('zh'); setLang('zh'); });
document.getElementById('langEn').addEventListener('click', async () => { await window.api.setLang('en'); setLang('en'); });

// ─── NewAPI 配置 ───
async function loadNewapiConfig() {
  const r = await window.api.newapiConfig();
  const cfg = r?.config || {};
  if (cfg.baseUrl) document.getElementById('newapiUrlInput').value = cfg.baseUrl;
  if (cfg.username) document.getElementById('newapiUserInput').value = cfg.username;
  if (cfg.hasCreds) document.getElementById('newapiPassInput').placeholder = '（已保存，留空保持不变）';
}
document.getElementById('newapiSaveBtn').addEventListener('click', async () => {
  const baseUrl = document.getElementById('newapiUrlInput').value.trim();
  const username = document.getElementById('newapiUserInput').value.trim();
  const password = document.getElementById('newapiPassInput').value;
  if (!baseUrl || !username || !password) { showStatus(I18N[currentLang].needKey, 'error'); return; }
  const r = await window.api.newapiSaveConfig({ baseUrl, username, password });
  showStatus(r?.ok ? I18N[currentLang].newapiSaved : 'Failed', r?.ok ? 'ok' : 'error');
});
document.getElementById('newapiClearBtn').addEventListener('click', async () => {
  document.getElementById('newapiUrlInput').value = '';
  document.getElementById('newapiUserInput').value = '';
  document.getElementById('newapiPassInput').value = '';
  await window.api.newapiClearConfig();
  showStatus(I18N[currentLang].newapiCleared, 'ok');
});

init();
loadPrefs();
loadNewapiConfig();
