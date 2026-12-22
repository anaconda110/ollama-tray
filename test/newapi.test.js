const assert = require('assert');

const newapi = require('../lib/newapi');
const {
  RANGES,
  rangeWindow,
  fillBuckets,
  buildView,
} = require('../lib/newapi-view');

// 手工断言风格，参考 test/history.test.js

function run() {
  // ─── rangeWindow ────────────────────────────────────────
  const now = new Date(2026, 0, 10, 15, 30, 0).getTime();
  const w7 = rangeWindow('7d', now);
  assert.strictEqual(w7.range, '7d');
  assert.strictEqual(w7.interval, 'day');
  assert.strictEqual(w7.endMs, now);
  assert.strictEqual(w7.startMs, now - RANGES['7d'].ms);

  const wUnknown = rangeWindow('bogus', now);
  assert.strictEqual(wUnknown.range, '7d', '未知 range 回退 7d');
  assert.strictEqual(wUnknown.interval, 'day');
  assert.strictEqual(wUnknown.startMs, now - RANGES['7d'].ms);

  const w24 = rangeWindow('24h', now);
  assert.strictEqual(w24.range, '24h');
  assert.strictEqual(w24.interval, 'hour');

  // ─── aggregateByModel ───────────────────────────────────
  const rows = [
    { model: 'A', bucketTs: 1000, tokens: 10, requests: 1, cacheRead: 1, cacheCreate: 2, quota: 5 },
    { model: 'B', bucketTs: 1000, tokens: 70, requests: 2, cacheRead: 3, cacheCreate: 4, quota: 6 },
    { model: 'A', bucketTs: 2000, tokens: 20, requests: 1, cacheRead: 1, cacheCreate: 0, quota: 5 },
    { model: '', bucketTs: 2000, tokens: 999, requests: 9, cacheRead: 0, cacheCreate: 0, quota: 0 },
  ];
  const byModel = newapi.aggregateByModel(rows);
  assert.strictEqual(byModel.length, 2, '空模型名被忽略');
  assert.deepStrictEqual(byModel.map((m) => m.model), ['B', 'A'], '按 tokens 降序');
  assert.strictEqual(byModel[0].tokens, 70);
  assert.strictEqual(byModel[0].share, 70, 'share 按 tokens 占比');
  assert.strictEqual(byModel[1].tokens, 30);
  assert.strictEqual(byModel[1].share, 30);
  assert.strictEqual(byModel[1].requests, 2);
  assert.strictEqual(byModel[1].cacheRead, 2);
  assert.strictEqual(byModel[1].cacheCreate, 2);
  assert.strictEqual(byModel[1].quota, 10);

  // share 保留 1 位小数
  const thirds = newapi.aggregateByModel([
    { model: 'X', tokens: 1 },
    { model: 'Y', tokens: 1 },
    { model: 'Z', tokens: 1 },
  ]);
  assert.ok(thirds.every((m) => m.share === 33.3), `share 应保留 1 位小数，实际 ${thirds.map((m) => m.share)}`);

  // 空输入
  assert.deepStrictEqual(newapi.aggregateByModel([]), []);

  // ─── aggregateByBucket ──────────────────────────────────
  const byBucket = newapi.aggregateByBucket([
    { bucketTs: 3000, tokens: 3, requests: 1 },
    { bucketTs: 1000, tokens: 1, requests: 1 },
    { bucketTs: 2000, tokens: 2, requests: 1 },
    { bucketTs: 1000, tokens: 4, requests: 1 },
  ]);
  assert.deepStrictEqual(byBucket.map((b) => b.t), [1000, 2000, 3000], '时间升序');
  assert.deepStrictEqual(byBucket[0], { t: 1000, tokens: 5, requests: 2 }, '同桶合并');
  assert.deepStrictEqual(newapi.aggregateByBucket([]), []);

  // ─── fillBuckets ────────────────────────────────────────
  // hour：10:00 / 12:00 有数据，11:00 应补 0
  const h10 = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const h11 = new Date(2026, 0, 1, 11, 0, 0).getTime();
  const h12 = new Date(2026, 0, 1, 12, 0, 0).getTime();
  const h13 = new Date(2026, 0, 1, 13, 0, 0).getTime();
  const hourFilled = fillBuckets(
    [
      { t: h10, tokens: 10, requests: 1 },
      { t: h12, tokens: 30, requests: 3 },
    ],
    h10,
    h13,
    'hour'
  );
  assert.deepStrictEqual(hourFilled.map((b) => b.t), [h10, h11, h12], 'hour 桶数量与对齐');
  assert.deepStrictEqual(hourFilled.map((b) => b.tokens), [10, 0, 30], '缺失 hour 桶补 0');

  // day 跨天：1/1 与 1/3 有数据，1/2 补 0（1/4 00:00 为右开边界）
  const d1 = new Date(2026, 0, 1, 0, 0, 0).getTime();
  const d2 = new Date(2026, 0, 2, 0, 0, 0).getTime();
  const d3 = new Date(2026, 0, 3, 0, 0, 0).getTime();
  const d4 = new Date(2026, 0, 4, 0, 0, 0).getTime();
  const dayFilled = fillBuckets(
    [
      { t: d1, tokens: 5, requests: 1 },
      { t: d3, tokens: 9, requests: 1 },
    ],
    d1,
    d4,
    'day'
  );
  assert.deepStrictEqual(dayFilled.map((b) => b.t), [d1, d2, d3], 'day 桶按本地日 0 点对齐');
  assert.deepStrictEqual(dayFilled.map((b) => b.tokens), [5, 0, 9], '跨天缺失桶补 0');

  // 数据桶未对齐（例如 1/2 12:00）应归入 1/2 0 点
  const misaligned = fillBuckets(
    [{ t: new Date(2026, 0, 2, 12, 0, 0).getTime(), tokens: 7, requests: 1 }],
    d1,
    d3,
    'day'
  );
  assert.deepStrictEqual(misaligned.map((b) => b.tokens), [0, 7], '非对齐桶归入所在日');

  // 空输入仍然补齐
  assert.strictEqual(fillBuckets([], d1, d4, 'day').length, 3);

  // 上限 800 桶
  const hugeStart = new Date(2020, 0, 1).getTime();
  const hugeEnd = new Date(2030, 0, 1).getTime();
  const huge = fillBuckets([], hugeStart, hugeEnd, 'hour');
  assert.strictEqual(huge.length, 800, '桶数上限 800');

  // 非法范围返回空
  assert.deepStrictEqual(fillBuckets([], 100, 100, 'hour'), []);
  assert.deepStrictEqual(fillBuckets([], 200, 100, 'hour'), []);

  // ─── buildView 无数据 ───────────────────────────────────
  const emptyView = buildView({
    rows: [],
    range: '24h',
    startMs: now - RANGES['24h'].ms,
    endMs: now,
    interval: 'hour',
    stat: null,
    nowMs: now,
  });
  assert.strictEqual(emptyView.range, '24h');
  assert.strictEqual(emptyView.interval, 'hour');
  assert.strictEqual(emptyView.from, now - RANGES['24h'].ms);
  assert.strictEqual(emptyView.to, now);
  assert.strictEqual(emptyView.generatedAt, now);
  assert.deepStrictEqual(emptyView.summary, {
    tokens: 0,
    requests: 0,
    cacheRead: 0,
    cacheCreate: 0,
    quota: 0,
    rpm: 0,
    tpm: 0,
  });
  assert.deepStrictEqual(emptyView.models, []);
  assert.strictEqual(emptyView.buckets.length, 25, '24h/hour 无数据仍补齐 25 个整点桶（含首尾不足一小时的桶）');
  assert.ok(emptyView.buckets.every((b) => b.tokens === 0 && b.requests === 0));
  assert.strictEqual(emptyView.series.tokens.length, 25);
  assert.strictEqual(emptyView.series.requests.length, 25);

  // 7d/day 无数据：桶数为跨越的本地日数
  const empty7 = buildView({
    rows: [],
    range: '7d',
    startMs: now - RANGES['7d'].ms,
    endMs: now,
    interval: 'day',
    stat: null,
    nowMs: now,
  });
  assert.ok(empty7.buckets.length >= 7 && empty7.buckets.length <= 8, `7d 桶数=${empty7.buckets.length}`);

  // ─── buildView 有数据 ───────────────────────────────────
  const view = buildView({
    rows: rows.slice(0, 3),
    range: '7d',
    startMs: d1,
    endMs: d4,
    interval: 'day',
    stat: { rpm: 12, tpm: 345, quota: 99 },
    nowMs: d4,
  });
  assert.strictEqual(view.summary.tokens, 100);
  assert.strictEqual(view.summary.requests, 4);
  assert.strictEqual(view.summary.cacheRead, 5);
  assert.strictEqual(view.summary.cacheCreate, 6);
  assert.strictEqual(view.summary.quota, 16);
  assert.strictEqual(view.summary.rpm, 12);
  assert.strictEqual(view.summary.tpm, 345);
  assert.deepStrictEqual(view.models.map((m) => m.model), ['B', 'A']);
  assert.strictEqual(view.buckets.length, 3);
  assert.strictEqual(view.series.tokens.length, 3);

  // ─── fetchDashboard 归一化（注入假 fetch，不发真实请求）──
  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(url);
    if (url.includes('/api/user/login')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { access_token: 'test-token' } }),
      };
    }
    if (url.includes('/api/data/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          message: '',
          data: [
            {
              model_name: 'm1',
              created_at: 1000,
              token_used: 100,
              count: 2,
              cache_read_tokens: 10,
              cache_creation_tokens: 5,
              quota: 7,
            },
            { model_name: 'm2', created_at: 4600, token_used: 200, count: 3 },
          ],
        }),
      };
    }
    if (url.includes('/api/log/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            page: 1,
            page_size: 2,
            total: 1,
            items: [
              {
                id: 9,
                created_at: 1700000000,
                username: 'root',
                token_name: 'tk',
                model_name: 'm1',
                prompt_tokens: 11,
                completion_tokens: 22,
                use_time: 3,
                is_stream: true,
                channel_name: 'ch',
                group: 'default',
                request_id: 'req-1',
                other: JSON.stringify({ cache_tokens: 4, request_path: '/v1/chat' }),
              },
            ],
          },
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  return (async () => {
    try {
      newapi.setEndpoint('https://fake:3000/');
      const loginRes = await newapi.login('u', 'p');
      assert.strictEqual(loginRes.token, 'test-token');

      const dash = await newapi.fetchDashboard({ startMs: 0, endMs: 7200000, interval: 'hour' });
      assert.strictEqual(dash.length, 2);
      assert.deepStrictEqual(dash[0], {
        model: 'm1',
        bucketTs: 1000000,
        tokens: 100,
        requests: 2,
        cacheRead: 10,
        cacheCreate: 5,
        quota: 7,
      });
      assert.deepStrictEqual(dash[1], {
        model: 'm2',
        bucketTs: 4600000,
        tokens: 200,
        requests: 3,
        cacheRead: 0,
        cacheCreate: 0,
        quota: 0,
      });

      const dataUrl = calls.find((u) => u.includes('/api/data/'));
      assert.ok(dataUrl, '请求 /api/data/');
      assert.ok(dataUrl.includes('default_time=hour'));
      assert.ok(dataUrl.includes('start_timestamp=0'), `秒级时间戳: ${dataUrl}`);
      assert.ok(dataUrl.includes('end_timestamp=7200'), `秒级时间戳: ${dataUrl}`);

      // /api/log/ 归一化 + 尾斜杠
      const logs = await newapi.fetchLogs({ startMs: 0, endMs: 7200000, page: 1, pageSize: 2 });
      assert.strictEqual(logs.total, 1);
      assert.strictEqual(logs.items.length, 1);
      assert.deepStrictEqual(logs.items[0], {
        id: 9,
        ts: 1700000000000,
        user: 'root',
        tokenName: 'tk',
        model: 'm1',
        prompt: 11,
        completion: 22,
        useTime: 3,
        stream: true,
        channel: 'ch',
        group: 'default',
        requestId: 'req-1',
        cacheTokens: 4,
        path: '/v1/chat',
      });
      const logUrl = calls.find((u) => u.includes('/api/log/'));
      assert.ok(logUrl && logUrl.includes('/api/log/?'), `/api/log/ 带尾斜杠: ${logUrl}`);

      // ─── 会话续期：登录抓 refresh cookie / refresh 轮换 / 409 错误码 ───
      newapi.clearSession();
      let lastOptions = null;
      global.fetch = async (url, options) => {
        lastOptions = options;
        if (url.includes('/api/user/login')) {
          return {
            ok: true,
            status: 200,
            headers: { getSetCookie: () => ['new_api_refresh=sid-1.secret-1; Path=/; HttpOnly; SameSite=Strict'] },
            json: async () => ({
              success: true,
              data: {
                access_token: 'access-1',
                access_expires_at: 1800000000,
                session: { sid: 'sid-1' },
                user: { username: 'root' },
              },
            }),
          };
        }
        if (url.includes('/api/user/auth/refresh')) {
          return {
            ok: true,
            status: 200,
            headers: { getSetCookie: () => ['new_api_refresh=sid-1.secret-2; Path=/; HttpOnly'] },
            json: async () => ({
              success: true,
              data: {
                access_token: 'access-2',
                access_expires_at: 1800000900,
                session: { sid: 'sid-1' },
                user: { username: 'root' },
              },
            }),
          };
        }
        throw new Error(`unexpected url ${url}`);
      };

      const loginSession = await newapi.login('u', 'p');
      assert.strictEqual(loginSession.refreshToken, 'sid-1.secret-1', '登录抓取 new_api_refresh cookie');
      assert.strictEqual(loginSession.sid, 'sid-1');
      assert.deepStrictEqual(newapi.getSession(), { refreshToken: 'sid-1.secret-1', sessionId: 'sid-1' });

      const refreshed = await newapi.refresh();
      assert.strictEqual(refreshed.token, 'access-2');
      assert.strictEqual(newapi.getSession().refreshToken, 'sid-1.secret-2', 'refresh 轮换后的 cookie 被保存');
      assert.strictEqual(lastOptions.headers.Cookie, 'new_api_refresh=sid-1.secret-1');
      assert.strictEqual(lastOptions.headers['X-Auth-Session'], 'sid-1');

      // refresh 失效 -> 401 且带 code（调用方据此决定是否重新 login）
      global.fetch = async () => ({
        ok: false,
        status: 401,
        json: async () => ({ success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' }),
      });
      await assert.rejects(() => newapi.refresh(), (e) => e.status === 401 && e.code === 'AUTH_UNAUTHORIZED');

      // 登录被会话上限挡住 -> 409 + AUTH_SESSION_LIMIT（服务端 code 不能被吞掉）
      global.fetch = async () => ({
        ok: false,
        status: 409,
        json: async () => ({ success: false, code: 'AUTH_SESSION_LIMIT', message: 'Conflict' }),
      });
      await assert.rejects(
        () => newapi.login('u', 'p'),
        (e) => e.status === 409 && e.code === 'AUTH_SESSION_LIMIT' && /AUTH_SESSION_LIMIT/.test(e.message)
      );

      // logout 带 refresh cookie 并清空本地会话
      newapi.setSession({ refreshToken: 'sid-9.secret-9', sid: 'sid-9' });
      global.fetch = async (url, options) => {
        lastOptions = options;
        return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
      };
      assert.strictEqual(await newapi.logout(), true);
      assert.strictEqual(lastOptions.headers.Cookie, 'new_api_refresh=sid-9.secret-9');
      assert.deepStrictEqual(newapi.getSession(), { refreshToken: '', sessionId: '' });

      // 登录 429 -> 限流错误文案
      global.fetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
      await assert.rejects(
        () => newapi.login('u', 'p'),
        (e) => e.message === 'NewAPI 登录限流，稍后再试',
        '登录 429 抛出限流错误'
      );

      // ─── 请求超时：AbortController 中断挂起的 fetch -> code=TIMEOUT ───
      // 默认 15 s（与 lib/quota.js 一致）；测试里缩短到 30 ms，避免拖慢 npm test
      assert.strictEqual(newapi.getRequestTimeoutMs(), 15_000, '默认超时 15 s');
      newapi.setRequestTimeoutMs(30);
      assert.strictEqual(newapi.getRequestTimeoutMs(), 30);

      let seenSignal = null;
      global.fetch = (url, options) => {
        seenSignal = options.signal;
        // 模拟 DNS 黑洞/服务端挂起：永不 resolve，只在被 abort 时 reject
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      };

      const t0 = Date.now();
      await assert.rejects(
        () => newapi.login('u', 'p'),
        (e) => e.code === 'TIMEOUT'
          && /TIMEOUT/.test(e.message)
          && e.path === '/api/user/login'
          && e.status === 0,
        '挂起的请求在超时后抛 code=TIMEOUT'
      );
      const waited = Date.now() - t0;
      assert.ok(waited >= 25 && waited < 2000, `超时应约 30 ms 后触发，实际 ${waited} ms`);
      assert.ok(seenSignal && typeof seenSignal.aborted === 'boolean', 'fetch 收到 AbortSignal');
      assert.strictEqual(seenSignal.aborted, true, '超时后 signal 处于 aborted 状态');

      // 非超时的网络错误保持原样：不带 TIMEOUT，进入「网络请求失败」分支
      global.fetch = async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:3000'); };
      await assert.rejects(
        () => newapi.login('u', 'p'),
        (e) => e.code === ''
          && !/TIMEOUT/.test(e.message)
          && /网络请求失败/.test(e.message)
          && /ECONNREFUSED/.test(e.message)
          && e.path === '/api/user/login',
        '普通网络错误不被误判为超时'
      );

      // 成功路径立即 clearTimeout：不等满超时就结束（否则 npm test 会被挂起的定时器拖住）
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { access_token: 'tk-timeout' } }),
      });
      const fast = await newapi.login('u', 'p');
      assert.strictEqual(fast.token, 'tk-timeout');

      // 非法超时值回退默认
      newapi.setRequestTimeoutMs(0);
      assert.strictEqual(newapi.getRequestTimeoutMs(), 15_000);
      newapi.setRequestTimeoutMs('abc');
      assert.strictEqual(newapi.getRequestTimeoutMs(), 15_000);
      newapi.setRequestTimeoutMs(15_000);
      assert.strictEqual(newapi.getRequestTimeoutMs(), 15_000);

      console.log('✅ newapi tests passed');
    } finally {
      global.fetch = origFetch;
    }
  })();
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
