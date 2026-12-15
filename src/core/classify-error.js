/**
 * 把失败信息分类成可读结果：分类码、说明、原始 HTTP 状态、GitHub 原始 message、下一步建议，以及是否可自动重试。
 * 网络层失败与 5xx 可重试；401/403/404/409/422 不重试。
 */
function classifyError(err) {
  const status = err && typeof err.status === 'number' ? err.status : undefined;
  const githubMessage = err && err.githubMessage;
  const stage = err && err.stage;
  const base = { status, githubMessage, stage };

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

module.exports = { classifyError };
