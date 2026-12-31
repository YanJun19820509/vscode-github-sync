# GitHub 同步

在 VS Code 里把**暂存区**的变更**逐文件以独立提交**写入 GitHub 远端分支，不经过 `git push` 上传通道。

![icon](assets/icon.png)

## 解决什么问题

部分企业端点安全系统会拦截 `git push`（`git fetch` 正常），但放行对 `api.github.com` 的 HTTPS 访问。本扩展因此把「本地 → 远端」的同步改为：读本地索引内容 → 走 GitHub REST + Git Data API 为每个文件独立创建提交 → 更新分支引用。本地 git 仓库完全不动。

这套做法继承自同工作区的浏览器版本：

| 浏览器版 | 本扩展 |
| --- | --- |
| 浏览器扩展持 token 调 API | 扩展宿主（Node）直接调 API |
| 本地 MCP 进程读索引、算 blob sha | 同进程内函数调用 |
| 127.0.0.1 WebSocket + 配对常量 + 心跳保活 + 15s 超时 | 全部删除 |
| `chrome.storage.local` 存 token | `SecretStorage`（系统凭据加密） |
| 授权页 HTML | 命令 + 弹窗 / 输入框 |

## 安装

开发调试：

```bash
# 用 VS Code 打开本目录，按 F5 启动「扩展开发宿主」
```

打包安装：

```bash
npm run package
code --install-extension github-sync-vscode-1.0.0.vsix
```

输出文件名取自 `package.json` 的 `version`，安装时换成实际生成的版本号即可。

要求 VS Code ≥ 1.85（扩展宿主自带 Node 18，提供全局 `fetch`）。工程零依赖，不需要 `npm install`，也没有构建步骤。

## 首次配置

1. 点活动栏的 **GitHub 同步** 图标打开控制面板（或命令面板执行 **GitHub 同步：打开控制面板**）
2. 在面板点 **登录 GitHub**
   - 优先走 VS Code 内置 GitHub 认证（免注册 OAuth App）
   - 内置认证不可用时自动退回设备授权，扩展已内置默认 OAuth App Client ID，无需任何配置。设备码会自动复制到系统剪贴板、授权页会自动打开，只需在网页上粘贴设备码并点 Authorize
   - 不想走设备授权时，点 **用 Token 登录**：自动打开 `github.com/settings/tokens`，生成 token（勾选 `repo`）后粘贴回面板保存
3. 一般情况下无需配置仓库信息：`owner` / `repo` 会从 `origin` 远端地址解析，`branch` 取当前本地分支；面板顶部会显示解析结果
4. 在多仓库工作区、或 origin 不是目标仓库时，在面板「配置」里显式填写 `owner` / `repo` / `branch`

## 控制面板

活动栏 **GitHub 同步** 里的「控制面板」把全部配置和命令收进一个侧边栏视图：

| 区域 | 内容 |
| --- | --- |
| 状态 | 授权来源（内置认证 / 已保存的 token）、目标 `owner/repo@branch`、解析失败原因 |
| 提交与动作 | 提交信息输入框、**同步暂存区到远端**、**比对本地与远端**、**查看差异**、**输出日志**、**登录 GitHub / 用 Token 登录 / 退出登录** |
| 暂存区 | 待同步文件清单，每行可点「差异」直接和远端比对 |
| 同步结果 | 最近一次同步的逐文件状态（写入 / 删除 / 冲突 / 拒绝 / 失败 / 跳过）与各自提交 sha |
| 比对结果 | 逐文件的本地 sha、远端 sha 与一致状态 |
| 创建仓库 | 仓库名（默认当前工作区文件夹名）、可见性（默认私有）、License；只创建远端仓库并关联本地，不上传代码 |
| 克隆仓库 | 加载当前 GitHub 账号可见的全部仓库供下拉选择，用「选择存储路径」按钮挑选存放目录，再点「克隆仓库」执行 `git clone` |
| 配置 | 7 个配置项的输入控件，**保存配置**后立即生效 |
| 日志 | 最近 400 行日志，与输出面板同源 |

配置项在面板里改完点「保存配置」即写回 VS Code 用户设置，设置页与面板看到的是同一份数据；命令面板、SCM 标题栏按钮、状态栏这些原有入口保持不变。

## 命令

日常操作走侧边栏控制面板；下面这些命令仍然保留，作为命令面板与标题栏入口。

| 命令 | 说明 |
| --- | --- |
| `GitHub 同步：打开控制面板` | 聚焦侧边栏控制面板 |
| `GitHub 同步：同步暂存区到远端` | 把索引区变更逐文件以独立提交写入远端；有文件写入后执行 `git fetch` |
| `GitHub 同步：比对本地与远端` | 逐文件比较索引内容与远端 blob sha，结果打印到输出面板 |
| `GitHub 同步：查看与远端的差异` | 选择文件后用 `vscode.diff` 对比「远端 ↔ 本地暂存」 |
| `GitHub 同步：创建 GitHub 仓库` | 在当前登录账号下新建仓库并关联本地 git，不上传本地代码 |
| `GitHub 同步：克隆 GitHub 仓库` | 选择当前账号可见的仓库与存放目录，克隆到 `存放目录/仓库名` |
| `GitHub 同步：登录 GitHub` | 内置 GitHub 认证，失败退回设备授权 |
| `GitHub 同步：退出登录（清除本机保存的 token）` | 清除本扩展保存的设备授权 token |
| `GitHub 同步：显示输出日志` | 打开输出面板 |

另外：源代码管理（SCM）标题栏有「同步」和「比对」两个按钮；状态栏会显示 `待同步 N`，点击即触发同步。

## 配置项

下表 7 项都可以在控制面板的「配置」区直接编辑并保存；保存在 VS Code 用户设置里，设置页同样能看到。
| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `githubSync.owner` | `""` | 账号或组织；留空从 origin 解析 |
| `githubSync.repo` | `""` | 仓库名；留空从 origin 解析 |
| `githubSync.branch` | `""` | 目标远端分支；留空用当前本地分支 |
| `githubSync.maxFileBytes` | `1048576` | 单文件大小上限，超过则该文件拒绝同步 |
| `githubSync.confirmBranches` | `["main","master"]` | 写入这些分支前弹窗二次确认 |
| `githubSync.clientId` | `""` | 自建 OAuth App 的 Client ID（需开启 Device Flow）；留空用内置默认值，一般无需修改 |
| `githubSync.proxy` | `""` | HTTP 代理地址，如 `http://192.168.10.230:80`；留空则依次取 VS Code 的 `http.proxy`、环境变量 `HTTPS_PROXY`/`HTTP_PROXY`、git 的 `http.proxy` |

## 代理

Node 自带的 `fetch` 不读 Windows 的系统代理设置，也不读 `HTTP(S)_PROXY` 环境变量（除非启动时带 `NODE_USE_ENV_PROXY`），企业网里常常表现为「直连被重置」。本扩展因此在 `src/core/proxy-fetch.js` 里自带一条 CONNECT 隧道：用 `new net.Socket()` 直连代理、手写 CONNECT 报文，https 再在隧道上套 TLS，最后在隧道上直接写 HTTP/1.1 报文并自行解析响应。整条链路都不经过 `http`/`https`、`net.connect` 这些会被扩展宿主打补丁的入口——补丁会把连接接管成自己的包装层，小请求看不出问题，带大 body 的请求会被写坏，代理侧收到畸形请求后返回 HTML 400。对外暴露与 `fetch` 同形状的接口。

代理地址按以下顺序取第一个非空值，改完设置即刻生效（每次命令执行时现取）：

1. `githubSync.proxy`
2. VS Code 的 `http.proxy`
3. 环境变量 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`
4. 当前仓库的 `git config --get http.proxy`（跟 git 用同一个出口，通常无需额外配置）

都为空就直连。支持 `http://` 与 `https://` 代理，需要认证时写成 `http://user:pass@host:port`。命中代理时输出面板会打印一行 `网络通道：经代理 ...`。

隧道是一请求一连接（`Connection: close`），不复用连接；每次同步多一次 CONNECT 开销，换来的是不必处理连接池失效与代理空闲超时。

## 创建仓库

把本地工程放到一个新的 GitHub 仓库时，先建仓、再关联本地：

- **范围**：只在当前登录的个人账号下创建（`POST /user/repos`），仓库名默认取当前工作区文件夹名，可见性默认私有（`private`，可选 `public`），License 默认不选
- **不上传代码**：只创建远端仓库，本地文件不会进入远端
- **License**：选中时由 GitHub 用 `auto_init` 生成包含 README 与 LICENSE 的初始提交，远端因此不是空仓库；本地首次 `git push` 前需先拉取该提交
- **关联本地**：
  - 本地不是 git 仓库：执行 `git init`（分支取远端默认分支，空仓库为 `main`）、添加 `origin`，并把该分支的上游设为 `origin/<分支>`（写入 `branch.<分支>.remote` / `branch.<分支>.merge`）
  - 已是 git 仓库且没有 `origin`：添加 `origin`，并按当前分支设置同名上游；处于游离 HEAD 时跳过上游设置并在结果里说明
  - 已有 `origin`：保持不动，只在结果里提示新仓库地址
- **失败处理**：远端仓库建好但本地关联失败时不回滚远端仓库，错误提示里会给出新仓库地址，本地可手动执行 `git init` / `git remote add origin <仓库地址>`；仓库名已存在、无创建权限、名称不合法会分别给出明确提示

## 克隆仓库

控制面板的「克隆 GitHub 仓库」区域（或命令面板的「GitHub 同步：克隆 GitHub 仓库」）可以把远端仓库克隆到本地：

- **仓库范围**：分页调用 `GET /user/repos`，列出当前授权账号可见的全部仓库（个人、协作者、组织成员），按全名排列，下拉选择
- **存放路径**：点「选择存储路径」弹出系统目录选择框，选定后显示在面板上；克隆目标是 `存放路径/仓库名`
- **安全性**：存放路径必须已存在；目标目录不存在或为空目录才执行克隆，已存在且不为空时直接拒绝，不覆盖本地文件
- **克隆方式**：在存放目录执行 `git clone -- https://github.com/<owner>/<repo>.git <目标目录>`（超时 10 分钟），沿用 git 自身的网络与代理配置

## 同步语义

- **内容来源**：一律取自 git 索引区（`git cat-file :path`），未暂存的编辑不会进入远端
- **逐文件独立提交**：每个文件单独走 `复核树 → blob → tree(base_tree) → commit → PATCH ref`，各自产生一个远端提交；提交信息原样用于每个提交
- **部分成功**：单个文件的写入失败（网络错误、5xx、超时）、冲突、拒绝只影响该文件，其余文件继续；整体状态分为 `success`（全部成功）、`partial`（部分成功）、`error`（全部未写入）、`empty`（暂存区为空或全部已一致）
- **冲突**：写入每个文件前用远端当前 sha 复核 `baseSha`，不一致只标记该文件为冲突（给出本地、远端、预期基底 sha），不写入也不弹窗；其余文件照常写入
- **拒绝**：超过大小上限、索引读取失败只拒绝该文件，其余文件继续
- **全局错误**：401/403/404/429 对后续文件必然同样失败，遇到立即中止——已写入文件保留、出错文件标失败、未尝试文件标跳过
- **删除**：暂存区的删除作为独立提交在远端删除（tree 项 `sha: null`）；远端已不存在时视为「已一致」，不产生提交
- **重命名**：展开为两个独立提交，先删旧路径、再写新路径
- **已一致文件**：本地暂存内容与远端内容相同的文件照常提交
- **重试**：读阶段（读 head/树、上传 blob、组装 tree）的网络错误与 5xx 重试 2 次；写阶段（创建提交、更新分支引用）不重试，避免重复产生远端提交
- **副作用**：全部文件处理结束后只执行一次 `git fetch`（没有任何文件写入时不执行），不改动工作区、索引、当前分支；`git fetch` 失败不影响「已写入」的事实，仅作为警告
- **不强制**：更新分支引用时 `force: false`，目标分支有保护规则（必需评审、线性历史）时 GitHub 会返回 422 并在提示里点名

## 已知限制

- **本地与远端持续分叉**：远端会出现本地 git 不认识的提交，只能靠 `git fetch` + 人工处理
- **二进制可以同步**：图片等二进制文件按原始字节上传，仍受 `githubSync.maxFileBytes` 限制；「查看与远端的差异」对二进制只按 UTF-8 解码，内容会显示成乱码，仅供确认存在性
- **远端不再原子**：部分成功时远端处于混合状态（部分文件已有新提交、部分未写入），失败文件留在暂存区等待下次同步
- **请求成本**：同步开始时 1 次 head 读取 + 1 次全树读取建立基底；每个文件约 5 次调用（复核远端同路径 sha / 上传 blob / 组装 tree / 创建 commit / 更新 ref），首个文件另加分支 head 与 commit 读取，删除文件少一次 blob 上传；20 个文件约 100 次调用，需留意 GitHub 认证请求 5000 次/小时的限流；比对阶段用一次 `git/trees?recursive=1` 拿全树（仓库过大被截断时退回逐文件 Contents 请求）
- **逐文件隔离不等于消除失败**：若失败根因是链路层（代理把大请求写坏、连接被重置），逐文件拆分只能隔离失败，不能消除失败，且请求次数更多
- **依赖网络**：扩展宿主需能直连 `api.github.com` 与 `github.com`；若直连被端点安全软件重置，配置代理即可（见下节）

## 图标

图标是脚本生成的手搓 PNG（无第三方依赖）：圆角底板 + 白色云朵 + 背景色镂空的上箭头。

```bash
npm run icon                                                # 默认背景色 #24292f
node scripts/make-icon.js --background "#1f6feb"            # 换背景色重新生成
node scripts/make-icon.js --background "#0d1117" --out assets/icon-dark.png
```

生成逻辑在 [scripts/make-icon.js](scripts/make-icon.js)：4 倍超采样后 4×4 盒式降采样得到抗锯齿边缘，PNG 由 `node:zlib` 直接编码。

## 开发

```bash
npm test    # node --test，98 个用例，不需要安装依赖
```

测试覆盖：blob sha 与 `git hash-object` 对齐、索引解析（新增/修改/删除/重命名/未解决冲突）、二进制按原字节编码、逐文件独立提交（每文件一个提交、基底逐次推进、冲突/拒绝/单文件失败不阻塞、全局错误中止与跳过、重命名先删后写、删除已不存在按已一致、已一致文件照常提交）、5xx 重试 vs 写入阶段不重试、树截断兜底、编排层的空暂存 / 部分成功 / 预检中止 / 游离 HEAD、代理隧道（明文与 TLS、CONNECT 目标、chunked 响应、407、代理不可达、取消）、面板配置的规范化与校验、创建仓库（请求体、错误映射、校验、本地关联各分支与上游设置）。

## 目录结构

```
src/
  extension.js          激活入口：命令、状态栏、输出面板、差异对比、结果通知、面板操作
  panel.js              侧边栏控制面板：WebviewView 渲染、消息与服务端动作的对应
  auth.js               凭据获取：内置 GitHub 认证 → 设备授权兜底（SecretStorage）
  device-flow.js        设备授权轮询（可 AbortSignal 取消）
  core/                 不依赖 vscode，可单独单测
    git-index.js        读索引区变更、解析 --name-status、分支名解析
    git-runner.js       git 子进程封装（超时、错误码归一）
    blob-sha.js         git blob sha
    remote-url.js       origin 地址 → owner/repo
    classify-error.js   错误分类与是否可重试
    github-client.js    REST + Git Data API，含重试与 stage 语义
    proxy-fetch.js      CONNECT 隧道实现，对外给一个 fetch 兼容接口
    panel-config.js     面板表单 ↔ 设置的规范化与校验
    sync-service.js     编排：逐文件拒绝 → 查 sha → 逐文件独立提交 → git fetch
    create-repo.js      编排：创建远端仓库 → 关联本地 git（init / remote add）
  core/errors.js        统一错误类型
scripts/make-icon.js    图标生成
test/                   node:test 用例
```

## License

MIT
