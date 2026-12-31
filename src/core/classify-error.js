/**
 * 把失败信息分类成可读结果：分类码、说明、原始 HTTP 状态、GitHub 原始 message、下一步建议，以及是否可自动重试。
 * 网络层失败与 5xx 可重试；401/403/404/409/422 不重试。
 */
function classifyError(err) {
  const status = err && typeof err.status === 'number' ? err.status : undefined;
  const githubMessage = err && err.githubMessage;
  const stage = err && err.stage;
  const base = { status, githubMessage, stage };

  // 建仓场景的错误码必须排在 HTTP 状态分支之前：同样 403/422，建仓文案与同步写入完全不同
  if (err && err.code === 'repo_already_exists') {
    return {
      ...base,
      code: 'repo_already_exists',
      message: '仓库名已存在：该账号下已有同名仓库',
      suggestion: '换一个仓库名后重试',
      retryable: false,
    };
  }

  if (err && err.code === 'repo_create_forbidden') {
    return {
      ...base,
      code: 'repo_create_forbidden',
      message: '权限不足：当前账号或 token 无权创建仓库',
      suggestion: '确认 token 的 scope 包含 repo，且账号允许创建仓库',
      retryable: false,
    };
  }

  if (err && err.code === 'repo_create_validation') {
    return {
      ...base,
      code: 'repo_create_validation',
      message: (err && err.message) || '创建仓库被 GitHub 拒绝',
      suggestion: '检查仓库名与 License 选择；仓库名只能包含字母、数字、-、_、.',
      retryable: false,
    };
  }

  if (err && err.code === 'repo_created_local_failed') {
    return {
      ...base,
      code: 'repo_created_local_failed',
      message: (err && err.message) || '远端仓库已创建，但本地关联失败',
      suggestion: '远端仓库已存在，无需重新创建；可在本地手动执行 git init 与 git remote add origin <仓库地址>',
      retryable: false,
    };
  }

  if (err && err.code === 'invalid_repo_name') {
    return {
      ...base,
      code: 'invalid_repo_name',
      message: (err && err.message) || '仓库名不合法',
      suggestion: '仓库名只能包含字母、数字、-、_、.，且长度为 1 到 100 个字符',
      retryable: false,
    };
  }

  if (err && err.code === 'no_workspace') {
    return {
      ...base,
      code: 'no_workspace',
      message: (err && err.message) || '没有可用的工作区文件夹',
      suggestion: '请先用 VS Code 打开一个文件夹，再创建仓库',
      retryable: false,
    };
  }

  if (err && err.code === 'invalid_repo_visibility') {
    return {
      ...base,
      code: 'invalid_repo_visibility',
      message: (err && err.message) || '可见性只能是 private 或 public',
      suggestion: '选择 private（私有）或 public（公开）后重试',
      retryable: false,
    };
  }

  if (err && err.code === 'clone_dir_missing') {
    return {
      ...base,
      code: 'clone_dir_missing',
      message: (err && err.message) || '请先选择存储路径',
      suggestion: '点击「选择存储路径」选择一个已存在的文件夹后重试',
      retryable: false,
    };
  }

  if (err && err.code === 'clone_target_exists') {
    return {
      ...base,
      code: 'clone_target_exists',
      message: (err && err.message) || '目标目录已存在且不为空',
      suggestion: '换一个存放目录，或先清理目标位置上的同名目录后再克隆',
      retryable: false,
    };
  }

  if (err && err.code === 'clone_failed') {
    return {
      ...base,
      code: 'clone_failed',
      message: (err && err.message) || '克隆仓库失败',
      suggestion: '检查网络与代理设置，确认仓库存在且当前账号有访问权限后重试',
      retryable: false,
    };
  }

  if ((err && err.network) || (err && err.code === 'network')) {
    return {
      ...base,
      code: 'network',
      message: '网络请求失败：无法连接 GitHub',
      suggestion: '检查网络与代理设置（githubSync.proxy 或 VS Code 的 http.proxy）后重试',
      retryable: true,
    };
  }

  if (err && err.interrupted) {
    return {
      ...base,
      code: 'github_invalid_response',
      message: 'GitHub 返回了非 JSON 响应（HTTP ' + status + '）：请求很可能被代理或网络改动过',
      suggestion: '这类大请求失败通常会自行重试成功；若持续失败，检查代理（githubSync.proxy）稳定性后重试',
      retryable: true,
    };
  }

  if (status === 401 || (err && err.code === 'unauthorized')) {
    return {
      ...base,
      code: 'unauthorized',
      message: '需要重新授权：GitHub token 无效或已过期',
      suggestion: '执行「GitHub 同步：登录 GitHub」后重试',
      retryable: false,
    };
  }

  if (status === 429 || (err && err.rateLimited)) {
    return {
      ...base,
      code: 'github_rate_limited',
      message: 'GitHub 限流：请求过于频繁，暂时无法访问',
      suggestion: '等待限流窗口重置后再试（通常为 1 小时）',
      retryable: false,
    };
  }

  if (status === 403) {
    return {
      ...base,
      code: 'github_forbidden',
      message: '权限不足：当前 token 或账号无权写入该仓库',
      suggestion: '确认 token 的 scope 包含 repo，且账号对目标仓库有写权限',
      retryable: false,
    };
  }

  if (status === 404) {
    return {
      ...base,
      code: 'github_not_found',
      message: '仓库、分支或路径不存在',
      suggestion: '检查 owner、repo、branch 与文件路径；同步新文件前确认目标分支已存在',
      retryable: false,
    };
  }

  if (status === 409) {
    return {
      ...base,
      code: 'github_conflict',
      message: '冲突或校验失败：远端状态与写入前提不一致',
      suggestion: '先执行「比对本地与远端」获取最新远端 sha，再决定是否重新同步',
      retryable: false,
    };
  }

  if (status === 422) {
    return {
      ...base,
      code: 'github_validation',
      message: '冲突或校验失败：GitHub 拒绝了请求内容',
      suggestion: '检查分支名、提交信息、文件路径，以及目标分支是否受保护规则限制',
      retryable: false,
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      ...base,
      code: 'github_server_error',
      message: 'GitHub 服务端错误（HTTP ' + status + '）',
      suggestion: '稍后重试；若持续出现，查看 GitHub 状态页',
      retryable: true,
    };
  }

  return {
    ...base,
    code: (err && err.code) || 'unknown_error',
    message: (err && err.message) || '同步失败',
    suggestion: '查看输出面板的日志后重试',
    retryable: false,
  };
}

// 401/403/404/429 对后续文件必然同样失败：遇到就中止整次同步，不再逐个文件重试
const GLOBAL_ERROR_CODES = new Set(['unauthorized', 'github_forbidden', 'github_not_found', 'github_rate_limited']);

/** 判断错误是否为全局性错误（对后续文件必然同样失败） */
function isGlobalError(err) {
  return GLOBAL_ERROR_CODES.has(classifyError(err).code);
}

module.exports = { classifyError, isGlobalError };
