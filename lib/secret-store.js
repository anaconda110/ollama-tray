// 凭据落盘策略（P14）
//
// 规则：
//   - safeStorage 可用：只写密文（encryptString → base64），读时 decryptString
//   - safeStorage 不可用：拒绝写入任何非空明文（抛 NO_SAFE_STORAGE），调用方决定
//     是报错还是只保留在内存；清空（空串）永远允许，方便用户主动清除残留
//   - 读取：不可用时兼容旧版本遗留的明文值（已经在盘上，读出来才能让用户改掉）；
//     可用时只认密文，解密失败返回空串，绝不把密文当明文返回
//
// 本模块不 require electron：safeStorage 由调用方注入，便于单测。

const NO_SAFE_STORAGE = 'NO_SAFE_STORAGE';

function isEncryptionAvailable(safeStorage) {
  try {
    return !!(safeStorage
      && typeof safeStorage.isEncryptionAvailable === 'function'
      && safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function noSafeStorageError() {
  const err = new Error('本机安全存储（safeStorage）不可用，拒绝以明文保存凭据');
  err.code = NO_SAFE_STORAGE;
  return err;
}

// 写入：返回 { ok, encrypted, cleared }；不可用时对非空值抛 NO_SAFE_STORAGE
function setSecret(store, safeStorage, key, raw) {
  if (!store) throw new Error('Store not initialized');
  const value = String(raw || '');
  if (!value) {
    store.set(key, '');
    return { ok: true, encrypted: false, cleared: true };
  }
  if (!isEncryptionAvailable(safeStorage)) throw noSafeStorageError();
  store.set(key, safeStorage.encryptString(value).toString('base64'));
  return { ok: true, encrypted: true, cleared: false };
}

// 读取：返回 { value, encrypted, decryptFailed }
function getSecret(store, safeStorage, key) {
  const raw = store.get(key) || '';
  if (!raw) return { value: '', encrypted: false, decryptFailed: false };
  if (!isEncryptionAvailable(safeStorage)) {
    // 旧版本在无 keyring 环境写下的明文：可读，但后续写入会被拒绝
    return { value: raw, encrypted: false, decryptFailed: false };
  }
  try {
    return {
      value: safeStorage.decryptString(Buffer.from(raw, 'base64')),
      encrypted: true,
      decryptFailed: false,
    };
  } catch {
    return { value: '', encrypted: false, decryptFailed: true };
  }
}

module.exports = {
  NO_SAFE_STORAGE,
  isEncryptionAvailable,
  setSecret,
  getSecret,
};
