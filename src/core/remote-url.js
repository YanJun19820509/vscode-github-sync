/**
 * 从远端地址解析 owner/repo，支持 https、ssh（scp 形式）与 ssh:// 形式。
 * 只取路径末两段，因此在 GitHub Enterprise 域名下同样可用；解析失败返回 null。
 */
function parseOwnerRepo(url) {
  if (!url || typeof url !== 'string') return null;

  let rest;
  const scpStyle = url.match(/^[^@/\s]+@([^:/\s]+):(.+)$/);
  if (scpStyle) {
    rest = scpStyle[2];
  } else {
    try {
      rest = new URL(url).pathname;
    } catch (err) {
      return null;
    }
  }

  const segments = rest
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  if (segments.length < 2) return null;

  const repo = segments[segments.length - 1].replace(/\.git$/i, '');
  const owner = segments[segments.length - 2];
  if (!owner || !repo) return null;
  return { owner, repo };
}

module.exports = { parseOwnerRepo };
