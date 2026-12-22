// 额度展示换算（渲染层与 node 单测共用，无 DOM 依赖）
// NewAPI 口径（与钱包页一致）：user.quota 是「剩余额度」，user.used_quota 是历史已用，
// 总额度 = 已用 + 剩余。500000 quota = 1 美元。
// 注意：不能再用 quota - usedQuota，那会把剩余余额减成 0（实测 quota=798249995、
// usedQuota=1448229082，相减恒为负）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QuotaFormat = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const QUOTA_PER_DOLLAR = 500000;

  function fmtDollars(dollars) {
    return '$' + dollars.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  // quota <= 0（0 或 -1 不限）一律显示「不限」
  function formatRemaining(quota, usedQuota) {
    const q = Number(quota);
    const used = Number(usedQuota) || 0;
    if (!Number.isFinite(q) || q <= 0) {
      return {
        unlimited: true,
        dollars: 0,
        text: '不限',
        title: `quota=${Number.isFinite(q) ? q : '未知'}（0 或 -1 视为不限）`,
      };
    }
    const dollars = q / QUOTA_PER_DOLLAR;
    return {
      unlimited: false,
      dollars,
      text: fmtDollars(dollars),
      title: `剩余 quota=${q} / 已用=${used}（总额度=已用+剩余；500000 quota = $1）`,
    };
  }

  return { QUOTA_PER_DOLLAR, formatRemaining };
}));
