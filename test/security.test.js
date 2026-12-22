// 安全默认值回归测试（P13 端点策略 / P14 凭据落盘 / P15 CSP）
// 手工断言风格，参考 test/newapi.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const newapi = require('../lib/newapi');
const secretStore = require('../lib/secret-store');

// ─── 内存 store / fake safeStorage ────────────────────────
function memoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get: (key) => (map.has(key) ? map.get(key) : undefined),
    set: (key, value) => { map.set(key, value); },
    raw: map,
  };
}

function fakeSafeStorage(available, { failDecrypt = false, failEncrypt = false } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => {
      if (failEncrypt) throw new Error('encrypt failed');
      return Buffer.from(`enc:${plain}`, 'utf8');
    },
    decryptString: (buf) => {
      if (failDecrypt) throw new Error('decrypt failed');
      return Buffer.from(buf).toString('utf8').replace(/^enc:/, '');
    },
  };
}

function expectThrowsCode(fn, code, label) {
  assert.throws(fn, (e) => e && e.code === code, label);
}

function run() {
  // ─── P13：inspectEndpoint ───────────────────────────────
  const https = newapi.inspectEndpoint('https://newapi.example.com/');
  assert.strictEqual(https.ok, true);
  assert.strictEqual(https.url, 'https://newapi.example.com', '尾斜杠被去掉');
  assert.strictEqual(https.scheme, 'https');
  assert.strictEqual(https.origin, 'https://newapi.example.com', 'origin 用于确认状态匹配');
  assert.strictEqual(https.insecure, false);

  const http = newapi.inspectEndpoint('  http://192.168.6.229:3000//  ');
  assert.strictEqual(http.ok, true);
  assert.strictEqual(http.url, 'http://192.168.6.229:3000');
  assert.strictEqual(http.scheme, 'http');
  assert.strictEqual(http.origin, 'http://192.168.6.229:3000');
  assert.strictEqual(http.insecure, true, 'http 被标记为 insecure');

  // 换端口 / 换主机就是换 origin：确认过 A 不等于确认过 B
  assert.notStrictEqual(
    newapi.inspectEndpoint('http://192.168.6.229:3001').origin,
    http.origin,
    '不同端口 origin 不同'
  );
  assert.strictEqual(
    newapi.inspectEndpoint('http://192.168.6.229:3000/some/path').origin,
    http.origin,
    '同源不同路径 origin 相同'
  );

  const empty = newapi.inspectEndpoint('');
  assert.deepStrictEqual(empty, { ok: true, url: '', scheme: '', origin: '', insecure: false, privateHost: false });

  const ftp = newapi.inspectEndpoint('ftp://newapi.example.com');
  assert.strictEqual(ftp.ok, false);
  assert.strictEqual(ftp.code, 'UNSUPPORTED_SCHEME');

  const garbage = newapi.inspectEndpoint('://newapi.example.com');
  assert.strictEqual(garbage.ok, false);
  assert.strictEqual(garbage.code, 'INVALID_ENDPOINT', '缺 scheme 视为非法，不做隐式补全');

  const creds = newapi.inspectEndpoint('https://root:pass@newapi.example.com');
  assert.strictEqual(creds.ok, false);
  assert.strictEqual(creds.code, 'CREDENTIALS_IN_URL');

  // ─── P13：setEndpoint 默认拒绝明文 http ─────────────────
  newapi.setEndpoint('https://a.example.com');
  assert.strictEqual(newapi.getEndpoint(), 'https://a.example.com');

  expectThrowsCode(() => newapi.setEndpoint('http://a.example.com'), 'INSECURE_ENDPOINT', '默认拒绝 http');
  assert.strictEqual(newapi.getEndpoint(), 'https://a.example.com', '被拒后端点保持不变');

  newapi.setEndpoint('http://a.example.com:3000', { allowInsecure: true });
  assert.strictEqual(newapi.getEndpoint(), 'http://a.example.com:3000', '显式确认后允许 http');

  expectThrowsCode(() => newapi.setEndpoint('ftp://a.example.com'), 'UNSUPPORTED_SCHEME');

  // ─── Item 82：内网明文 http 免确认（三分支）─────────────
  // 分支 1：RFC1918 / 127/8 / 169.254/16 不传 allowInsecure 也放行
  const privCases = [
    'http://10.0.0.5:3000',
    'http://172.16.0.1:3000',
    'http://172.31.255.254:3000',
    'http://192.168.6.229:3000',
    'http://127.0.0.1:3000',
    'http://169.254.10.20:3000',
    'http://localhost:3000',
    'http://[::1]:3000',
  ];
  for (const u of privCases) {
    const ep = newapi.inspectEndpoint(u);
    assert.strictEqual(ep.ok, true, `${u} 应合法`);
    assert.strictEqual(ep.insecure, true, `${u} 仍是明文 http`);
    assert.strictEqual(ep.privateHost, true, `${u} 应判定为内网`);
    assert.strictEqual(newapi.needsInsecureConfirmation(ep, ''), false, `${u} 内网不需要确认`);
    newapi.setEndpoint(u); // 不传 allowInsecure，不得抛 INSECURE_ENDPOINT
    assert.strictEqual(newapi.getEndpoint(), u, `${u} 免确认放行`);
  }

  // 网段边界与公网地址：仍然默认拒绝
  const publicCases = [
    'http://8.8.8.8:3000',
    'http://172.15.0.1:3000',
    'http://172.32.0.1:3000',
    'http://192.169.0.1:3000',
    'http://11.0.0.1:3000',
    'http://169.255.0.1:3000',
    'http://a.example.com:3000',
  ];
  for (const u of publicCases) {
    const ep = newapi.inspectEndpoint(u);
    assert.strictEqual(ep.privateHost, false, `${u} 应判定为公网`);
    assert.strictEqual(newapi.needsInsecureConfirmation(ep, ''), true, `${u} 公网需要确认`);
    expectThrowsCode(() => newapi.setEndpoint(u), 'INSECURE_ENDPOINT', `${u} 仍拒绝明文 http`);
  }
  // 已确认过的公网 origin 不再需要确认；确认只对同源生效
  assert.strictEqual(
    newapi.needsInsecureConfirmation(newapi.inspectEndpoint('http://a.example.com:3000'), 'http://a.example.com:3000'),
    false,
    '同源确认后不再要求确认'
  );

  // 分支 3：https 行为不变（内网地址走 https 时 insecure=false，无需任何确认）
  for (const u of ['https://192.168.6.229:3000', 'https://a.example.com']) {
    const ep = newapi.inspectEndpoint(u);
    assert.strictEqual(ep.insecure, false, `${u} 不是明文 http`);
    assert.strictEqual(newapi.needsInsecureConfirmation(ep, ''), false, `${u} 不需要确认`);
    newapi.setEndpoint(u);
    assert.strictEqual(newapi.getEndpoint(), u);
  }

  // login(url) 的同一套判定在下面的异步块里验证（内网 http 会真的发出请求）

  // login 的 url 参数走同一套校验：明文 http 在发请求之前就被拦下
  let fetchCalled = false;
  const origFetch = global.fetch;
  global.fetch = async () => { fetchCalled = true; throw new Error('should not fetch'); };
  return (async () => {
    try {
      await assert.rejects(
        () => newapi.login('root', 'secret', 'http://b.example.com'),
        (e) => e && e.code === 'INSECURE_ENDPOINT',
        'login(url) 默认拒绝明文 http'
      );
      assert.strictEqual(fetchCalled, false, '被拒的登录没有发出网络请求');

      // Item 82：内网明文 http 的 login(url) 不被端点策略拦下，失败只来自网络
      let privFetchCalled = 0;
      global.fetch = async () => { privFetchCalled++; throw new Error('network down'); };
      await assert.rejects(
        () => newapi.login('root', 'secret', 'http://192.168.6.229:3000'),
        (e) => e && e.code !== 'INSECURE_ENDPOINT',
        '内网 http 登录不被端点策略拦下'
      );
      assert.strictEqual(privFetchCalled, 1, '内网 http 登录发出了网络请求');
      global.fetch = async () => { fetchCalled = true; throw new Error('should not fetch'); };

      // ─── P14：secret-store 加密落盘 ────────────────────
      const available = fakeSafeStorage(true);
      const store = memoryStore();

      const saved = secretStore.setSecret(store, available, 'newapiPassword', 'hunter2');
      assert.deepStrictEqual(saved, { ok: true, encrypted: true, cleared: false });
      const onDisk = store.get('newapiPassword');
      assert.notStrictEqual(onDisk, 'hunter2', '磁盘上不是明文');
      assert.strictEqual(Buffer.from(onDisk, 'base64').toString('utf8'), 'enc:hunter2');
      assert.deepStrictEqual(secretStore.getSecret(store, available, 'newapiPassword'), {
        value: 'hunter2', encrypted: true, decryptFailed: false,
      });

      // safeStorage 不可用：非空值拒绝写入，store 保持原样
      const unavailable = fakeSafeStorage(false);
      const store2 = memoryStore({ newapiPassword: 'previous' });
      expectThrowsCode(
        () => secretStore.setSecret(store2, unavailable, 'newapiPassword', 'hunter2'),
        secretStore.NO_SAFE_STORAGE,
        '无 safeStorage 时拒绝明文保存'
      );
      assert.strictEqual(store2.get('newapiPassword'), 'previous', '拒绝写入时 store 不被修改');

      // 清空永远允许（用户主动清除残留）
      const cleared = secretStore.setSecret(store2, unavailable, 'newapiPassword', '');
      assert.deepStrictEqual(cleared, { ok: true, encrypted: false, cleared: true });
      assert.strictEqual(store2.get('newapiPassword'), '');

      // safeStorage 缺失（undefined）与抛异常的探测都算不可用
      assert.strictEqual(secretStore.isEncryptionAvailable(undefined), false);
      assert.strictEqual(secretStore.isEncryptionAvailable({
        isEncryptionAvailable: () => { throw new Error('no keyring'); },
      }), false);

      // 旧版本遗留明文：无 safeStorage 时可读，但不能据此写回
      const legacy = memoryStore({ newapiPassword: 'legacy-plain' });
      assert.strictEqual(secretStore.getSecret(legacy, unavailable, 'newapiPassword').value, 'legacy-plain');

      // 有 safeStorage 时只认密文：解密失败返回空串，不把密文当明文
      const broken = memoryStore({ newapiPassword: 'not-base64-ciphertext' });
      const brokenRead = secretStore.getSecret(broken, fakeSafeStorage(true, { failDecrypt: true }), 'newapiPassword');
      assert.deepStrictEqual(brokenRead, { value: '', encrypted: false, decryptFailed: true });

      // main.js 的保存与启动路径共用 newapi 的判定，不能自己只看 origin（否则内网又弹窗）
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      assert.ok(/needsInsecureConfirmation\(/.test(mainSrc), 'main.js 应使用 needsInsecureConfirmation 判定是否弹窗');
      assert.ok(/await confirmInsecureEndpoint\(win/.test(mainSrc), '公网 http 的确认对话框保留');

      // ─── P15：5 个渲染页面都带 CSP ──────────────────────
      const pages = ['about.html', 'detail.html', 'history.html', 'popup.html', 'settings.html'];
      const root = path.join(__dirname, '..', 'renderer');
      for (const page of pages) {
        const html = fs.readFileSync(path.join(root, page), 'utf8');
        const metas = [...html.matchAll(/<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=(["'])(.*?)\1/gi)];
        assert.strictEqual(metas.length, 1, `${page} 应有且只有一条 CSP meta`);
        const policy = metas[0][2];
        assert.ok(/default-src 'self'/.test(policy), `${page} CSP 缺 default-src 'self'：${policy}`);
        assert.ok(/script-src 'self'/.test(policy), `${page} CSP 缺 script-src 'self'：${policy}`);
        assert.ok(!/'unsafe-inline'/.test(policy), `${page} CSP 不应放开 unsafe-inline`);

        // 严格 CSP 下这些写法会失效：内联脚本、内联 style 属性、内联事件处理器
        assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${page} 不应含内联 <script>`);
        assert.ok(!/\sstyle=["']/i.test(html), `${page} 不应含 style 属性（CSP 会丢弃）`);
        assert.ok(!/\son[a-z]+\s*=/i.test(html), `${page} 不应含内联事件处理器`);
      }

      console.log('✅ security tests passed');
    } finally {
      global.fetch = origFetch;
    }
  })();
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
