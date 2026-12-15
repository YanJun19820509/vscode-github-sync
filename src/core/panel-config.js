const { DEFAULT_MAX_FILE_BYTES } = require('./git-index');

const TEXT_KEYS = ['owner', 'repo', 'branch', 'clientId', 'proxy'];

/** 设置 → 面板：数组转成一行文本，非法数值退回默认上限 */
function toPanelConfig(raw = {}) {
  const text = (key) => (raw[key] === undefined || raw[key] === null ? '' : String(raw[key]).trim());
  const maxFileBytes = Number(raw.maxFileBytes);
  const branches = Array.isArray(raw.confirmBranches) ? raw.confirmBranches : [];

  return {
    owner: text('owner'),
    repo: text('repo'),
    branch: text('branch'),
    maxFileBytes: Number.isFinite(maxFileBytes) && maxFileBytes > 0 ? maxFileBytes : DEFAULT_MAX_FILE_BYTES,
    confirmBranches: branches.map((item) => String(item).trim()).filter(Boolean).join(', '),
    clientId: text('clientId'),
    proxy: text('proxy'),
  };
}

/** 面板 → 设置：非法项收集到 errors 返回给界面，合法项照常写入 */
function normalizeConfig(input = {}) {
  const errors = [];
  const settings = {};

  for (const key of TEXT_KEYS) {
    if (input[key] === undefined) continue;
    settings[key] = input[key] === null ? '' : String(input[key]).trim();
  }

  if (input.maxFileBytes !== undefined) {
    const value = Number(String(input.maxFileBytes).trim());
    if (!Number.isFinite(value) || value <= 0) errors.push('单文件上限必须是大于 0 的数字');
    else settings.maxFileBytes = Math.floor(value);
  }

  if (input.confirmBranches !== undefined) {
    const list = Array.isArray(input.confirmBranches)
      ? input.confirmBranches
      : String(input.confirmBranches).split(/[,，\s]+/);
    settings.confirmBranches = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))];
  }

  return { settings, errors };
}

module.exports = { toPanelConfig, normalizeConfig };
