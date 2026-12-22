'use strict';
// 托盘图标：4 个状态变体的进程内缓存 + 变体去重。
// 背景：每次刷新配额都会走到 updateTrayIcon，旧实现每轮都 nativeImage.createFromPath
// 重新读盘解码 PNG 再 setImage（Windows 上是一次 Shell_NotifyIcon 往返）。变体只有 4 个，
// 解码一次即可复用；变体没变时连 setImage 都跳过。
const path = require('path');

const TRAY_ICON_VARIANTS = {
  ok: 'tray-ok.png',
  warn: 'tray-warn.png',
  error: 'tray-error.png',
  idle: 'tray-idle.png',
};

const DEFAULT_VARIANT = 'idle';

function resolveVariant(variant) {
  return Object.prototype.hasOwnProperty.call(TRAY_ICON_VARIANTS, variant) ? variant : DEFAULT_VARIANT;
}

// 配额/错误码 -> 托盘变体。错误优先（未配置 Key 除外，那是 idle），其次按周额度阈值 70 / 90 分档。
function trayVariantFor(quota, errCode) {
  if (errCode) return errCode === 'NO_KEY' ? 'idle' : 'error';
  const weekly = quota && quota.weekly;
  if (!weekly || typeof weekly.used_pct !== 'number') return 'idle';
  const used = weekly.used_pct;
  return used >= 90 ? 'error' : used >= 70 ? 'warn' : 'ok';
}

// 依赖注入 nativeImage / assetsDir / templateImage，便于脱离 Electron 测试。
function createTrayIcons({ nativeImage, assetsDir, templateImage = false }) {
  const cache = new Map();
  let lastVariant = null;

  function load(variant) {
    const key = resolveVariant(variant);
    let icon = cache.get(key);
    if (!icon) {
      icon = nativeImage.createFromPath(path.join(assetsDir, TRAY_ICON_VARIANTS[key]));
      if (templateImage && typeof icon.setTemplateImage === 'function') icon.setTemplateImage(true);
      cache.set(key, icon);
    }
    return icon;
  }

  // 变体与上次不同才 setImage；返回是否真的设置过。
  function update(tray, variant) {
    const key = resolveVariant(variant);
    if (key === lastVariant) return false;
    lastVariant = key;
    tray.setImage(load(key));
    return true;
  }

  // 托盘被外部直接设置了图标（如 createTray 用 load('idle') 构造 Tray）时同步去重状态。
  function markApplied(variant) {
    lastVariant = variant == null ? null : resolveVariant(variant);
  }

  return {
    load,
    update,
    markApplied,
    size: () => cache.size,
  };
}

module.exports = { TRAY_ICON_VARIANTS, resolveVariant, trayVariantFor, createTrayIcons };
