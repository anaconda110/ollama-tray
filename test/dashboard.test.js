const assert = require('assert');

const { loadDashboard } = require('../lib/dashboard');
const { rangeWindow } = require('../lib/newapi-view');

// 手工断言风格，参考 test/newapi.test.js

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function run() {
  const now = new Date(2026, 0, 10, 15, 30, 0).getTime();
  const win = rangeWindow('24h', now);

  // ─── 三路并发：未 resolve 任何一个之前，三个 fetcher 都已开始 ───
  {
    const dash = deferred();
    const stat = deferred();
    const self = deferred();
    const started = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const track = (name, d) => () => {
      started.push(name);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return d.promise.finally(() => { inFlight -= 1; });
    };
    const p = loadDashboard({
      range: '24h',
      nowMs: now,
      fetchDashboard: track('dashboard', dash),
      fetchLogStat: track('stat', stat),
      fetchSelf: track('self', self),
    });
    await Promise.resolve();
    assert.deepStrictEqual(started, ['dashboard', 'stat', 'self'], '三个请求都应在首轮微任务内发出');
    assert.strictEqual(maxInFlight, 3, `三个请求应同时在途，实际 ${maxInFlight}`);
    // 乱序完成：stat 先回、dashboard 最后回，结果不应依赖完成顺序
    stat.resolve({ quota: 0, rpm: 7, tpm: 1200 });
    self.resolve({ id: 1, quota: 500000, usedQuota: 1000 });
    dash.resolve([
      { model: 'm1', bucketTs: win.startMs, tokens: 10, requests: 1, cacheRead: 0, cacheCreate: 0, quota: 1 },
    ]);
    const { view, user } = await p;
    assert.strictEqual(view.summary.tokens, 10);
    assert.strictEqual(view.summary.rpm, 7);
    assert.strictEqual(view.summary.tpm, 1200);
    assert.deepStrictEqual(view.models.map((m) => m.model), ['m1']);
    assert.strictEqual(user.quota, 500000);
    assert.strictEqual(inFlight, 0, '完成后无在途请求');
  }

  // ─── 三路拿到的窗口参数一致 ──────────────────────────────
  {
    const calls = [];
    const record = (name, result) => (args) => {
      calls.push({ name, args });
      return Promise.resolve(result);
    };
    await loadDashboard({
      range: '24h',
      nowMs: now,
      fetchDashboard: record('dashboard', []),
      fetchLogStat: record('stat', {}),
      fetchSelf: record('self', {}),
    });
    assert.deepStrictEqual(calls.map((c) => c.name), ['dashboard', 'stat', 'self']);
    assert.deepStrictEqual(calls[0].args, { startMs: win.startMs, endMs: win.endMs, interval: win.interval });
    assert.deepStrictEqual(calls[1].args, { startMs: win.startMs, endMs: win.endMs });
  }

  // ─── stat 失败不阻断：view 成形，rpm/tpm 归零，onError 收到 stat ───
  {
    const errors = [];
    const statErr = new Error('stat down');
    const { view, user } = await loadDashboard({
      range: '7d',
      nowMs: now,
      fetchDashboard: () => Promise.resolve([
        { model: 'm', bucketTs: now, tokens: 3, requests: 1, cacheRead: 0, cacheCreate: 0, quota: 0 },
      ]),
      fetchLogStat: () => Promise.reject(statErr),
      fetchSelf: () => Promise.resolve({ id: 9 }),
      onError: (kind, e) => errors.push({ kind, e }),
    });
    assert.strictEqual(view.summary.tokens, 3);
    assert.strictEqual(view.summary.rpm, 0);
    assert.strictEqual(view.summary.tpm, 0);
    assert.strictEqual(user.id, 9);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].kind, 'stat');
    assert.strictEqual(errors[0].e, statErr, '原始错误对象透传');
  }

  // ─── self 失败不阻断：user 降级为 null，view 正常 ─────────
  {
    const errors = [];
    const selfErr = new Error('self down');
    const { view, user } = await loadDashboard({
      range: '7d',
      nowMs: now,
      fetchDashboard: () => Promise.resolve([]),
      fetchLogStat: () => Promise.resolve({ quota: 0, rpm: 2, tpm: 30 }),
      fetchSelf: () => Promise.reject(selfErr),
      onError: (kind, e) => errors.push({ kind, e }),
    });
    assert.strictEqual(user, null);
    assert.strictEqual(view.summary.rpm, 2);
    assert.strictEqual(view.summary.tpm, 30);
    assert.deepStrictEqual(errors.map((x) => x.kind), ['self']);
    assert.strictEqual(errors[0].e, selfErr);
  }

  // ─── stat 与 self 同时失败：互不影响，view 仍成形 ──────────
  {
    const errors = [];
    const { view, user } = await loadDashboard({
      range: '7d',
      nowMs: now,
      fetchDashboard: () => Promise.resolve([{ model: 'a', tokens: 1, requests: 1 }]),
      fetchLogStat: () => Promise.reject(new Error('stat')),
      fetchSelf: () => Promise.reject(new Error('self')),
      onError: (kind) => errors.push(kind),
    });
    assert.strictEqual(view.summary.tokens, 1);
    assert.strictEqual(user, null);
    assert.deepStrictEqual(errors.sort(), ['self', 'stat']);
  }

  // ─── dashboard 失败：抛出原始错误；stat/self 仍已发出，不会产生未处理拒绝 ───
  {
    const dashErr = new Error('dashboard down');
    const started = [];
    await assert.rejects(
      () => loadDashboard({
        range: '7d',
        nowMs: now,
        fetchDashboard: () => Promise.reject(dashErr),
        fetchLogStat: () => { started.push('stat'); return Promise.reject(new Error('stat')); },
        fetchSelf: () => { started.push('self'); return Promise.reject(new Error('self')); },
        onError: () => {},
      }),
      (e) => e === dashErr,
      'dashboard 错误原样抛出'
    );
    assert.deepStrictEqual(started.sort(), ['self', 'stat'], 'dashboard 失败前其余两路已发出');
  }

  // ─── 同步 throw 的 fetcher 也不能吞掉另外两路 ──────────────
  {
    const started = [];
    await assert.rejects(
      () => loadDashboard({
        range: '7d',
        nowMs: now,
        fetchDashboard: () => { throw new Error('sync boom'); },
        fetchLogStat: () => { started.push('stat'); return Promise.resolve({}); },
        fetchSelf: () => { started.push('self'); return Promise.resolve({}); },
      }),
      /sync boom/
    );
    assert.deepStrictEqual(started.sort(), ['self', 'stat']);
  }

  // ─── rows 非数组：按空数组处理 ───────────────────────────
  {
    const { view } = await loadDashboard({
      range: '7d',
      nowMs: now,
      fetchDashboard: () => Promise.resolve(null),
      fetchLogStat: () => Promise.resolve(null),
      fetchSelf: () => Promise.resolve(null),
    });
    assert.deepStrictEqual(view.models, []);
    assert.strictEqual(view.summary.tokens, 0);
  }

  console.log('✅ dashboard tests passed');
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
