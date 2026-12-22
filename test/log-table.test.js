const assert = require('assert');

const { formatDateTime, sortLogs, SORT_KEYS } = require('../renderer/log-table');
const newapi = require('../lib/newapi');

function run() {
  // ─── 时间格式化：始终带日期，跨天不丢 ───────────────────
  assert.strictEqual(formatDateTime(new Date(2026, 11, 22, 13, 45, 7).getTime()), '2026-12-22 13:45:07');
  assert.strictEqual(formatDateTime(new Date(2026, 0, 5, 9, 3, 4).getTime()), '2026-01-05 09:03:04');
  assert.strictEqual(formatDateTime(NaN), '–');
  assert.strictEqual(formatDateTime(undefined), '–');
  assert.strictEqual(formatDateTime('not-a-date'), '–');

  // ─── 排序：时间 / 模型 / 用量，升/降序 ───────────────────
  const items = [
    { id: 1, ts: 1000, model: 'b-model', prompt: 10, completion: 5 },
    { id: 2, ts: 3000, model: 'a-model', prompt: 100, completion: 50 },
    { id: 3, ts: 2000, model: 'c-model', prompt: 1, completion: 1 },
  ];
  assert.deepStrictEqual(SORT_KEYS, ['ts', 'model', 'tokens']);

  assert.deepStrictEqual(sortLogs(items, 'ts', 'asc').map((i) => i.id), [1, 3, 2]);
  assert.deepStrictEqual(sortLogs(items, 'ts', 'desc').map((i) => i.id), [2, 3, 1]);
  assert.deepStrictEqual(sortLogs(items, 'model', 'asc').map((i) => i.id), [2, 1, 3]);
  assert.deepStrictEqual(sortLogs(items, 'model', 'desc').map((i) => i.id), [3, 1, 2]);
  // 用量 = prompt + completion：2 / 15 / 150
  assert.deepStrictEqual(sortLogs(items, 'tokens', 'asc').map((i) => i.id), [3, 1, 2]);
  assert.deepStrictEqual(sortLogs(items, 'tokens', 'desc').map((i) => i.id), [2, 1, 3]);

  // 不修改入参；同值按 id 倒序保持稳定
  assert.deepStrictEqual(items.map((i) => i.id), [1, 2, 3]);
  assert.deepStrictEqual(sortLogs([{ id: 1, ts: 5 }, { id: 2, ts: 5 }], 'ts', 'asc').map((i) => i.id), [2, 1]);
  // 非法键回退到 ts
  assert.deepStrictEqual(sortLogs(items, 'bogus', 'asc').map((i) => i.id), [1, 3, 2]);

  // ─── 服务端模型过滤：total 变化 + 跨页一致 ───────────────
  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(url);
    if (url.includes('/api/user/login')) {
      return {
        ok: true, status: 200, headers: { getSetCookie: () => [] },
        json: async () => ({ success: true, data: { access_token: 't' } }),
      };
    }
    if (url.includes('/api/log/')) {
      const u = new URL(url);
      const page = Number(u.searchParams.get('p'));
      const model = u.searchParams.get('model_name') || '';
      const items2 = model
        ? [{ id: page * 100, model_name: model, created_at: page * 10, prompt_tokens: 1 }]
        : [{ id: page * 100 + 1, model_name: 'other-model', created_at: page * 10 }];
      return {
        ok: true, status: 200,
        json: async () => ({
          success: true,
          data: { page, page_size: 50, total: model ? 120 : 900, items: items2 },
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  return (async () => {
    try {
      newapi.setEndpoint('https://fake:3000');
      await newapi.login('u', 'p');

      const p1 = await newapi.fetchLogs({ startMs: 0, endMs: 7200000, page: 1, pageSize: 50, model: 'sensenova-6.9-flash' });
      assert.strictEqual(p1.total, 120, '过滤后 total 应来自服务端');
      assert.ok(p1.items.every((it) => it.model === 'sensenova-6.9-flash'));
      const url1 = calls.filter((u) => u.includes('/api/log/'))[0];
      assert.ok(url1.includes('model_name=sensenova-6.9-flash'), url1);

      const p2 = await newapi.fetchLogs({ startMs: 0, endMs: 7200000, page: 2, pageSize: 50, model: 'sensenova-6.9-flash' });
      assert.strictEqual(p2.page, 2);
      assert.ok(p2.items.every((it) => it.model === 'sensenova-6.9-flash'), '第 2 页仍只有过滤模型');
      assert.notStrictEqual(p2.items[0].id, p1.items[0].id, '翻页取到不同数据');

      const unfiltered = await newapi.fetchLogs({ startMs: 0, endMs: 7200000, page: 1, pageSize: 50 });
      assert.strictEqual(unfiltered.total, 900, '不带过滤时 total 回到全量');
      const lastUrl = calls.filter((u) => u.includes('/api/log/')).pop();
      assert.ok(!lastUrl.includes('model_name='), '空 model 不拼 model_name');

      console.log('✅ log table tests passed');
    } finally {
      global.fetch = origFetch;
      newapi.clearSession();
    }
  })();
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
