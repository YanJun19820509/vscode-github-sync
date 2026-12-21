const { AppError } = require('./errors');

const REPO_NAME_MAX_LENGTH = 100;
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const RESERVED_REPO_NAMES = new Set(['.', '..']);
const VALID_VISIBILITIES = new Set(['private', 'public']);
const DEFAULT_VISIBILITY = 'private';
const DEFAULT_BRANCH = 'main';

const LINK_ACTIONS = {
  initialized: 'initialized',
  remoteAdded: 'remote-added',
  originKept: 'origin-kept',
};

const VISIBILITY_LABELS = {
  private: '私有',
  public: '公开',
};

/** GitHub license_template 的常用取值；空字符串表示不选 License、不生成初始提交 */
const LICENSE_TEMPLATES = [
  { value: '', label: '无（空仓库，不生成初始提交）' },
  { value: 'mit', label: 'MIT' },
  { value: 'apache-2.0', label: 'Apache-2.0' },
  { value: 'gpl-3.0', label: 'GPL-3.0' },
  { value: 'mpl-2.0', label: 'MPL-2.0' },
  { value: 'bsd-3-clause', label: 'BSD-3-Clause' },
  { value: 'bsd-2-clause', label: 'BSD-2-Clause' },
  { value: 'lgpl-3.0', label: 'LGPL-3.0' },
  { value: 'agpl-3.0', label: 'AGPL-3.0' },
  { value: 'unlicense', label: 'Unlicense' },
  { value: 'cc0-1.0', label: 'CC0-1.0' },
];

/** 校验并规范化仓库名：GitHub 只接受字母、数字与 - _ .，且拒绝 . 与 .. */
function validateRepoName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) throw new AppError('invalid_repo_name', '仓库名不能为空');
  if (value.length > REPO_NAME_MAX_LENGTH) {
    throw new AppError('invalid_repo_name', '仓库名不能超过 ' + REPO_NAME_MAX_LENGTH + ' 个字符');
  }
  if (!REPO_NAME_PATTERN.test(value) || RESERVED_REPO_NAMES.has(value)) {
    throw new AppError('invalid_repo_name', '仓库名不合法：只能包含字母、数字、-、_、.，且不能是 . 或 ..');
  }
  return value;
}

function normalizeVisibility(visibility) {
  if (visibility === undefined || visibility === null || visibility === '') return DEFAULT_VISIBILITY;
  if (!VALID_VISIBILITIES.has(visibility)) {
    throw new AppError('invalid_repo_visibility', '可见性只能是 private 或 public');
  }
  return visibility;
}

async function isInsideGitWorkTree(runGit, cwd) {
  try {
    const out = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    return String(out).trim() === 'true';
  } catch (err) {
    return false;
  }
}

async function getOriginUrl(runGit, cwd) {
  try {
    const out = await runGit(cwd, ['remote', 'get-url', 'origin']);
    const url = String(out).trim();
    return url || null;
  } catch (err) {
    return null;
  }
}

async function getCurrentBranch(runGit, cwd) {
  try {
    const out = await runGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
    const name = String(out).trim();
    return name || null;
  } catch (err) {
    return null;
  }
}

/**
 * 直接写 branch.<name>.remote / branch.<name>.merge 配置，等价于 git branch --set-upstream-to。
 * 不用 set-upstream-to 是因为刚 init 的空仓库或尚未 fetch 时，远端跟踪引用还不存在，命令会失败。
 */
async function setUpstream(runGit, cwd, branch) {
  await runGit(cwd, ['config', 'branch.' + branch + '.remote', 'origin']);
  await runGit(cwd, ['config', 'branch.' + branch + '.merge', 'refs/heads/' + branch]);
}

/**
 * 关联本地仓库：不是 git 仓库就初始化并添加 origin；已是 git 仓库时只在缺少 origin 时添加。
 * 已有 origin 保持不动，避免静默切断本地仓库与原有远端的联系。
 * 只要本次添加了 origin，就把当前本地分支的上游指向 origin 上的同名分支。
 */
async function linkLocalRepo({ runGit, cwd, cloneUrl, branch }) {
  if (!(await isInsideGitWorkTree(runGit, cwd))) {
    await runGit(cwd, ['init', '-b', branch]);
    await runGit(cwd, ['remote', 'add', 'origin', cloneUrl]);
    await setUpstream(runGit, cwd, branch);
    return { action: LINK_ACTIONS.initialized, branch, remoteAdded: true, upstreamSet: true };
  }

  const existingOrigin = await getOriginUrl(runGit, cwd);
  if (existingOrigin) {
    return {
      action: LINK_ACTIONS.originKept,
      origin: existingOrigin,
      branch: null,
      remoteAdded: false,
      upstreamSet: false,
    };
  }

  await runGit(cwd, ['remote', 'add', 'origin', cloneUrl]);
  const currentBranch = await getCurrentBranch(runGit, cwd);
  if (currentBranch) await setUpstream(runGit, cwd, currentBranch);
  return {
    action: LINK_ACTIONS.remoteAdded,
    origin: null,
    branch: currentBranch,
    remoteAdded: true,
    upstreamSet: !!currentBranch,
  };
}

function describeLink({ link, cloneUrl, url }) {
  if (link.action === LINK_ACTIONS.initialized) {
    return (
      '；已在本地初始化 git（分支 ' + link.branch + '）、添加 origin，并把 ' +
      link.branch + ' 的上游设为 origin/' + link.branch
    );
  }
  if (link.action === LINK_ACTIONS.remoteAdded) {
    const upstream = link.upstreamSet
      ? '，并把 ' + link.branch + ' 的上游设为 origin/' + link.branch
      : '（未能确定当前分支，未设置上游）';
    return '；已添加本地 origin → ' + cloneUrl + upstream;
  }
  const newRepoHint = link.origin === cloneUrl ? '' : '；新仓库地址：' + url;
  return '；本地仓库已有 origin（' + link.origin + '），未改动' + newRepoHint;
}

function describeCreated({ repo, license, branch }) {
  const visibility = repo.private ? VISIBILITY_LABELS.private : VISIBILITY_LABELS.public;
  let message = '已创建仓库 ' + repo.owner + '/' + repo.name + '（' + visibility + '）：' + repo.url;
  if (license) {
    // 选 License 时 GitHub 用 auto_init 生成初始提交，本地首次 push 前必须先拉取，否则会被拒绝
    message +=
      '；已选择 License：' + license + '，远端包含初始提交（默认分支 ' + branch + '），首次 push 前需先拉取';
  }
  return message;
}

/**
 * 创建仓库编排：调用 GitHub 建仓 → 关联本地仓库。
 * 建仓成功后的本地失败不能回滚远端仓库，因此把已建仓库信息挂到错误上，由 UI 明确告知用户。
 */
function createRepoService({ runGit, getClient }) {
  async function create({ cwd, name, visibility, license } = {}) {
    const repoName = validateRepoName(name);
    const selectedVisibility = normalizeVisibility(visibility);
    if (!cwd) throw new AppError('no_workspace', '没有可用的工作区文件夹');
    const selectedLicense = typeof license === 'string' ? license.trim() : '';

    const client = await getClient();
    const repo = await client.createRepo({ name: repoName, visibility: selectedVisibility, license: selectedLicense });
    const branch = repo.defaultBranch || DEFAULT_BRANCH;

    let link;
    try {
      link = await linkLocalRepo({ runGit, cwd, cloneUrl: repo.cloneUrl, branch });
    } catch (err) {
      throw new AppError(
        'repo_created_local_failed',
        '远端仓库已创建（' + repo.url + '），但本地关联失败：' + ((err && err.message) || String(err)),
        { repo, cause: err }
      );
    }

    const message = describeCreated({ repo, license: selectedLicense, branch }) + describeLink({
      link,
      cloneUrl: repo.cloneUrl,
      url: repo.url,
    });
    return { repo, link, message };
  }

  return { create };
}

module.exports = { createRepoService, validateRepoName, LICENSE_TEMPLATES };
