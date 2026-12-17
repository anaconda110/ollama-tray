// history.js —— 额度历史趋势图（读取 quota-history*.jsonl）
// 上下双分区：上为 5h 会话额度（窗口内只增不减，窗口末水平延伸后垂直归零），下为每周额度
const $ = (id) => document.getElementById(id);

const FIVE_H = 5 * 3600000;
const WEEK = 7 * 86400000;

const I18N = {
  zh: {
    historyTitle: '额度历史',
    historySubtitle: '5h 会话 / 每周额度变化（本地快照）',
    loading: '加载中…',
    updated: '已更新',
    noData: '无数据',
    failed: '加载失败',
    refresh: '刷新',
    refreshing: '刷新中…',
    range7d: '7天',
    range30d: '30天',
    rangeAll: '全部',
    sumSession: '当前 5h 已用',
    sumWeekly: '当前每周已用',
    rangeSessionPeak: '所选区间 5h 峰值',
    rangeWeeklyPeak: '所选区间 周峰值',
    subSessionStart: '窗口起点 ',
    subWeeklyStart: '本周起点 ',
    subSessionPeak: '共 {n} 个窗口',
    subWeeklyPeak: '共 {n} 个周窗口',
    chartTitle: '额度变化曲线',
    legendSession: '5h 会话',
    legendWeekly: '每周',
    legendReset: '窗口边界 / 重置点',
    panelSession: '5h 会话额度',
    panelWeekly: '每周额度',
    noRangeData: '该时间范围暂无数据',
    records: '记录',
    span: '跨度',
    updatedAt: '更新于',
    tooltipTime: '时间',
    tooltipSession: '5h 会话',
    tooltipWeekly: '每周',
    tooltipReq: '24h 请求',
    footNote: '数据来源：quota-history*.jsonl；同一窗口内只增不减，窗口末水平延伸到下一窗口起点后垂直归零；悬停可查看采样值。',
  },
  en: {
    historyTitle: 'Quota History',
    historySubtitle: '5h session / weekly quota over time (local snapshots)',
    loading: 'Loading…',
    updated: 'Updated',
    noData: 'No data',
    failed: 'Load failed',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    range7d: '7d',
    range30d: '30d',
    rangeAll: 'All',
    sumSession: 'Current 5h used',
    sumWeekly: 'Current weekly used',
    rangeSessionPeak: 'Range 5h peak',
    rangeWeeklyPeak: 'Range weekly peak',
    subSessionStart: 'Window start ',
    subWeeklyStart: 'Week start ',
    subSessionPeak: '{n} windows',
    subWeeklyPeak: '{n} week windows',
    chartTitle: 'Quota usage over time',
    legendSession: '5h session',
    legendWeekly: 'Weekly',
    legendReset: 'Window boundary / reset',
    panelSession: '5h session quota',
    panelWeekly: 'Weekly quota',
    noRangeData: 'No data in this time range',
    records: 'records',
    span: 'span',
    updatedAt: 'Updated at',
    tooltipTime: 'Time',
    tooltipSession: '5h session',
    tooltipWeekly: 'Weekly',
    tooltipReq: '24h requests',
    footNote: 'Source: quota-history*.jsonl; usage only rises within a window, extends horizontally to the next window start, then drops vertically to 0; hover to inspect samples.',
  },
};

let currentLang = 'zh';
let currentRange = '7d';
let data = null;
let hoverX = null;
let loadSeq = 0;
let pathCache = { key: '', sessionLine: null, weeklyLine: null, sessionFill: null, weeklyFill: null, sessionSegments: null, weeklySegments: null };

function t(key) {
  return (I18N[currentLang] || I18N.en)[key] || key;
}

function setLang(lang) {
  currentLang = lang === 'zh' ? 'zh' : 'en';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (I18N[currentLang][key]) el.textContent = I18N[currentLang][key];
  });
  if (data) applyData(data);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtTime(ts, { year = false, seconds = false } = {}) {
  const d = new Date(ts);
  const base = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return (year ? `${d.getFullYear()}-` : '') + base + (seconds ? `:${pad2(d.getSeconds())}` : '');
}

function fmtAxisTime(ts) {
  const d = new Date(ts);
  const span = data && data.from != null && data.to != null ? data.to - data.from : 0;
  if (currentRange === '24h') return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (span > 180 * 86400000) return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function setStatus(text, kind) {
  const badge = $('statusBadge');
  $('statusText').textContent = text;
  badge.classList.remove('warn', 'error');
  if (kind === 'warn') badge.classList.add('warn');
  if (kind === 'error') badge.classList.add('error');
}

function pct(v) {
  return typeof v === 'number' ? `${Math.round(v * 100) / 100}%` : '–';
}

function applyData(d) {
  data = d;
  const st = d.stats || {};
  const rs = st.range || {};
  const curS = st.currentSession;
  const curW = st.currentWeekly;

  $('sumSession').textContent = pct(curS ? curS.used : st.latest && st.latest.s);
  $('subSession').textContent = curS ? `${t('subSessionStart')}${fmtTime(curS.start)}` : '';
  $('sumWeekly').textContent = pct(curW ? curW.used : st.latest && st.latest.w);
  $('subWeekly').textContent = curW ? `${t('subWeeklyStart')}${fmtTime(curW.start)}` : '';
  $('rangeSessionPeak').textContent = pct(rs.sessionPeak);
  $('subSessionPeak').textContent = t('subSessionPeak').replace('{n}', String(rs.sessionWindows || 0));
  $('rangeWeeklyPeak').textContent = pct(rs.weeklyPeak);
  $('subWeeklyPeak').textContent = t('subWeeklyPeak').replace('{n}', String(rs.weeklyWindows || 0));

  const spanText = st.totalFrom && st.totalTo ? `${fmtTime(st.totalFrom)} ~ ${fmtTime(st.totalTo)}` : '–';
  $('footNote').textContent = `${t('footNote')} · ${t('records')} ${st.totalRecords || 0} · ${t('span')} ${spanText}`;
  $('updatedText').textContent = d.to ? `${t('updatedAt')} ${fmtTime(d.to)}` : '';
  const hasData = d.points && d.points.length > 0;
  setStatus(hasData ? t('updated') : t('noData'), hasData ? '' : 'warn');
  draw();
}

async function load() {
  const seq = ++loadSeq;
  setStatus(t('refreshing'), 'warn');
  try {
    const d = await window.api.loadHistory(currentRange);
    if (seq !== loadSeq) return;
    hoverX = null;
    $('tooltip').hidden = true;
    applyData(d);
  } catch (e) {
    if (seq !== loadSeq) return;
    setStatus(t('failed'), 'error');
  }
}

function setupCanvas(canvas) {
  const wrap = $('chartWrap');
  const w = Math.max(320, wrap.clientWidth);
  const h = Math.max(260, wrap.clientHeight);
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// 按窗口切分：同一窗口内用量只增不减
function splitSegments(series, windowMs) {
  const segments = [];
  let cur = [];
  for (const p of series) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      if (p.v < prev.v || p.t - prev.t > windowMs || (p.synthetic && p.t > prev.t)) {
        segments.push(cur);
        cur = [];
      }
    }
    cur.push(p);
  }
  if (cur.length) segments.push(cur);
  return segments;
}

// 单调三次 Hermite 插值（PCHIP）：平滑且不产生过冲
function appendSmoothSegment(path, seg, xOf, yOf) {
  const n = seg.length;
  if (!n) return;
  const xs = new Array(n);
  const ys = new Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = xOf(seg[i].t);
    ys[i] = yOf(seg[i].v);
  }
  path.moveTo(xs[0], ys[0]);
  if (n === 1) return;
  if (n === 2) {
    path.lineTo(xs[1], ys[1]);
    return;
  }
  const h = new Array(n - 1);
  const delta = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = xs[i + 1] - xs[i];
    delta[i] = h[i] > 0 ? (ys[i + 1] - ys[i]) / h[i] : 0;
  }
  const m = new Array(n);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let i = 1; i < n - 1; i++) {
    const d0 = delta[i - 1];
    const d1 = delta[i];
    if (d0 * d1 <= 0) {
      m[i] = 0;
      continue;
    }
    const w1 = 2 * h[i] + h[i - 1];
    const w2 = h[i] + 2 * h[i - 1];
    m[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
  }
  for (let i = 0; i < n - 1; i++) {
    const dx = h[i];
    if (dx <= 0) continue;
    path.bezierCurveTo(
      xs[i] + dx / 3,
      ys[i] + (m[i] * dx) / 3,
      xs[i + 1] - dx / 3,
      ys[i + 1] - (m[i + 1] * dx) / 3,
      xs[i + 1],
      ys[i + 1]
    );
  }
}

// 窗口内平滑；窗口末水平延伸到下一窗口起点（通常是补入的 0 值重置点），再垂直落到新窗口数值
function buildSeriesLine(segments, xOf, yOf) {
  const path = new Path2D();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    appendSmoothSegment(path, seg, xOf, yOf);
    if (i < segments.length - 1) {
      const a = seg[seg.length - 1];
      const b = segments[i + 1][0];
      const ax = xOf(a.t);
      const ay = yOf(a.v);
      const bx = xOf(b.t);
      const by = yOf(b.v);
      path.moveTo(ax, ay);
      path.lineTo(bx, ay);
      path.lineTo(bx, by);
    }
  }
  return path;
}

// 面积填充路径（含窗口末水平延伸段）
function buildSeriesFill(segments, xOf, yOf, baselineY) {
  const path = new Path2D();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const n = seg.length;
    if (!n) continue;
    const firstX = xOf(seg[0].t);
    const last = seg[n - 1];
    const lastX = xOf(last.t);
    const nextX = i < segments.length - 1 ? xOf(segments[i + 1][0].t) : lastX;
    appendSmoothSegment(path, seg, xOf, yOf);
    // 水平延伸至下一窗口起点后落到基线
    path.lineTo(nextX, yOf(last.v));
    path.lineTo(nextX, baselineY);
    path.lineTo(firstX, baselineY);
    path.closePath();
  }
  return path;
}

function draw() {
  const canvas = $('historyChart');
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const points = data && data.points ? data.points : [];
  // 优先使用后端补入窗口归零点后的序列；兼容旧格式/测试桩（无 series 时从 points 映射）
  const sSeries = data && data.series && Array.isArray(data.series.session)
    ? data.series.session
    : points.map((p) => ({ t: p.t, v: p.s }));
  const wSeries = data && data.series && Array.isArray(data.series.weekly)
    ? data.series.weekly
    : points.map((p) => ({ t: p.t, v: p.w }));
  if (!sSeries.length && !wSeries.length) {
    ctx.fillStyle = '#b8b0b0';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(t('noRangeData'), w / 2, h / 2);
    return;
  }

  const padL = 46, padR = 68, padT = 8, padB = 26;
  const titleH = 17, panelGap = 16;
  const plotW = Math.max(10, w - padL - padR);
  const availH = Math.max(80, h - padT - padB - titleH * 2 - panelGap);
  const topH = Math.max(50, Math.round(availH * 0.56));
  const botH = Math.max(40, availH - topH);
  const topTitleY = padT;
  const topY = topTitleY + titleH;
  const botTitleY = topY + topH + panelGap;
  const botY = botTitleY + titleH;

  let t0 = data.from != null ? data.from : (sSeries[0] || wSeries[0]).t;
  let t1 = data.to != null ? data.to : (sSeries[sSeries.length - 1] || wSeries[wSeries.length - 1]).t;
  if (t1 <= t0) { t0 -= 3600000; t1 += 3600000; }
  const xOf = (ts) => padL + ((ts - t0) / (t1 - t0)) * plotW;
  const yTop = (v) => topY + (1 - Math.min(100, Math.max(0, v)) / 100) * topH;
  const yBot = (v) => botY + (1 - Math.min(100, Math.max(0, v)) / 100) * botH;

  // 路径缓存（悬停重绘不重复做插值）
  const sLast = sSeries[sSeries.length - 1];
  const wLast = wSeries[wSeries.length - 1];
  const cacheKey = `${sSeries.length}|${wSeries.length}|${sLast ? `${sLast.t}:${sLast.v}` : ''}|${wLast ? `${wLast.t}:${wLast.v}` : ''}|${t0}|${t1}|${plotW}|${topH}|${botH}`;
  if (pathCache.key !== cacheKey) {
    const sSeg = splitSegments(sSeries, FIVE_H);
    const wSeg = splitSegments(wSeries, WEEK);
    pathCache = {
      key: cacheKey,
      sessionSegments: sSeg,
      weeklySegments: wSeg,
      sessionLine: buildSeriesLine(sSeg, xOf, yTop),
      weeklyLine: buildSeriesLine(wSeg, xOf, yBot),
      sessionFill: buildSeriesFill(sSeg, xOf, yTop, topY + topH),
      weeklyFill: buildSeriesFill(wSeg, xOf, yBot, botY + botH),
    };
  }

  // X 轴网格与刻度
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const tickCount = 5;
  for (let i = 0; i <= tickCount; i++) {
    const ts = t0 + ((t1 - t0) * i) / tickCount;
    const x = xOf(ts);
    ctx.strokeStyle = '#f3eeec';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, topY);
    ctx.lineTo(x, topY + topH);
    ctx.moveTo(x, botY);
    ctx.lineTo(x, botY + botH);
    ctx.stroke();
    ctx.fillStyle = '#b8b0b0';
    ctx.fillText(fmtAxisTime(ts), Math.min(Math.max(x, 24), w - 24), botY + botH + 8);
  }

  function drawPanel({ title, titleY, y0, height, color, linePath, fillPath, segments, yOf, lastPoint, baselineY, fillGradFrom, fillGradTo, bandColor }) {
    // 标题
    ctx.font = '600 12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(title, padL, titleY + 10);

    // 水平网格 + Y 轴刻度
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'right';
    for (let v = 0; v <= 100; v += 25) {
      const y = yOf(v);
      ctx.strokeStyle = '#f0eae8';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillStyle = '#b8b0b0';
      ctx.fillText(`${v}%`, padL - 8, y);
    }

    // 窗口交替底色（窗口不太密时）
    if (segments.length >= 2 && segments.length <= 60 && bandColor) {
      for (let i = 1; i < segments.length; i += 2) {
        const x0 = xOf(segments[i][0].t);
        const x1 = i + 1 < segments.length ? xOf(segments[i + 1][0].t) : xOf(segments[i][segments[i].length - 1].t);
        if (x1 <= x0) continue;
        ctx.fillStyle = bandColor;
        ctx.fillRect(x0, y0, x1 - x0, height);
      }
    }

    // 重置点/窗口边界虚线
    if (segments.length >= 2 && segments.length <= 80) {
      ctx.save();
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 1;
      for (let i = 1; i < segments.length; i++) {
        const x = xOf(segments[i][0].t);
        ctx.beginPath();
        ctx.moveTo(x, y0);
        ctx.lineTo(x, y0 + height);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 面积填充
    const grad = ctx.createLinearGradient(0, y0, 0, baselineY);
    grad.addColorStop(0, fillGradFrom);
    grad.addColorStop(1, fillGradTo);
    ctx.fillStyle = grad;
    ctx.fill(fillPath);

    // 曲线
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke(linePath);
    ctx.restore();

    // 末端圆点与右侧当前值
    if (lastPoint) {
      const lx = xOf(lastPoint.t);
      const ly = yOf(lastPoint.v);
      ctx.beginPath();
      ctx.fillStyle = '#fff';
      ctx.arc(lx, ly, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = color;
      ctx.arc(lx, ly, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '600 11px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = color;
      const labelY = Math.min(Math.max(ly, y0 + 10), y0 + height - 8);
      ctx.fillText(`${Math.round(lastPoint.v)}%`, padL + plotW + 8, labelY);
    }
  }

  drawPanel({
    title: t('panelSession'),
    titleY: topTitleY,
    y0: topY,
    height: topH,
    color: '#ff5e8a',
    linePath: pathCache.sessionLine,
    fillPath: pathCache.sessionFill,
    segments: pathCache.sessionSegments,
    yOf: yTop,
    lastPoint: sLast,
    baselineY: topY + topH,
    fillGradFrom: 'rgba(255, 94, 138, 0.20)',
    fillGradTo: 'rgba(255, 94, 138, 0.02)',
    bandColor: 'rgba(255, 94, 138, 0.035)',
  });
  drawPanel({
    title: t('panelWeekly'),
    titleY: botTitleY,
    y0: botY,
    height: botH,
    color: '#ff9f1c',
    linePath: pathCache.weeklyLine,
    fillPath: pathCache.weeklyFill,
    segments: pathCache.weeklySegments,
    yOf: yBot,
    lastPoint: wLast,
    baselineY: botY + botH,
    fillGradFrom: 'rgba(255, 159, 28, 0.20)',
    fillGradTo: 'rgba(255, 159, 28, 0.02)',
    bandColor: null,
  });

  // 悬停十字线与 tooltip
  if (hoverX != null) {
    let nearest = points[0];
    let best = Infinity;
    for (const p of points) {
      const d = Math.abs(xOf(p.t) - hoverX);
      if (d < best) { best = d; nearest = p; }
    }
    const x = xOf(nearest.t);
    ctx.save();
    ctx.strokeStyle = '#c9b8b4';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(x, topY);
    ctx.lineTo(x, topY + topH);
    ctx.moveTo(x, botY);
    ctx.lineTo(x, botY + botH);
    ctx.stroke();
    ctx.restore();
    for (const [yy, color] of [[yTop(nearest.s), '#ff5e8a'], [yBot(nearest.w), '#ff9f1c']]) {
      ctx.beginPath();
      ctx.fillStyle = '#fff';
      ctx.arc(x, yy, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = color;
      ctx.arc(x, yy, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const tip = $('tooltip');
    const reqText = typeof nearest.req === 'number' ? ` · ${t('tooltipReq')} ${nearest.req}` : '';
    tip.innerHTML =
      `<div><b>${t('tooltipTime')}</b> ${fmtTime(nearest.t, { seconds: true })}</div>` +
      `<div>${t('tooltipSession')} <b>${nearest.s}%</b> · ${t('tooltipWeekly')} <b>${nearest.w}%</b>${reqText}</div>`;
    tip.hidden = false;
    const tipW = tip.offsetWidth || 200;
    const left = Math.min(Math.max(x + 12, 8), w - tipW - 8);
    tip.style.left = `${left}px`;
    tip.style.top = '8px';
  } else {
    $('tooltip').hidden = true;
  }
}

// ─── 事件 ───
$('rangeSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-btn');
  if (!btn || !btn.dataset.range) return;
  if (btn.dataset.range === currentRange) return;
  currentRange = btn.dataset.range;
  document.querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', b === btn));
  load();
});
$('refreshBtn').addEventListener('click', () => load());
$('historyChart').addEventListener('mousemove', (e) => {
  const rect = e.currentTarget.getBoundingClientRect();
  hoverX = e.clientX - rect.left;
  draw();
});
$('historyChart').addEventListener('mouseleave', () => {
  hoverX = null;
  draw();
});
if (window.ResizeObserver) {
  new ResizeObserver(() => { if (data) draw(); }).observe($('chartWrap'));
}
if (window.api.onLangChange) {
  window.api.onLangChange((lang) => setLang(lang));
}
setInterval(() => {
  if (!document.hidden) load();
}, 60_000);

(async () => {
  try {
    const lang = await window.api.getLang();
    setLang(lang);
  } catch {}
  await load();
})();
