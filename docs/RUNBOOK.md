# 运维指南

给日常维护人员阅读。[文档导航](README.md) · [部署](DEPLOYMENT.md)

## 先看这三个位置

用 `idoly` 在目标机器执行：

```bash
cd /home/idoly/issue-pilot
./restart.sh status
curl -fsS http://127.0.0.1:3000/health
tail -n 100 /home/idoly/.local/state/issue-pilot-host/application.log
```

请求只在失败、状态码不低于 400、非 GET/HEAD 或读取超过 1 秒（SSE 流除外）时记一行（方法、路由、状态码、耗时），成功的读取不记。日志可能涉及业务信息，只在受信终端查看；向外报告时只保留必要工单编号、错误码和耗时，不原样传播正文、SQL 或密钥。

## 重启慢或失败

| 卡在哪 | 应检查什么 |
| --- | --- |
| 旧进程停止 | 是否仍在处理工单、等待工具或执行失败收尾；最多等待 1800 秒，不强杀。超时后重复执行 stop 只继续等待，不重发信号 |
| 新进程启动 | 查看数据库初始化（Opened application database）耗时；普通重启不扫描历史工单或共享 Git 快照。之前各次启动的日志在同目录的 `application.<UTC 时间>.log`（保留最近 30 份） |
| 等待健康 | 每轮检查，通过即返回；600 秒是上限，不是固定延迟 |
| 超时或发现未知进程 | 保留现场，先查身份和日志，不重复启动、不按端口杀进程 |
| 日志出现 `database_foreign_key_violation` | 迁移后外键检查发现孤立行（信息列出“表#rowid->父表”），服务在监听前停止。只有本次发布刚执行迁移且发布脚本生成了检查点时，才停止写入者并按[恢复检查点](ai/STORAGE.md#restoring-a-checkpoint)的授权与旧版本要求恢复；其它情况保留数据库、日志和现场，不要手工删除孤立行、关闭检查或从无关检查点覆盖数据 |

应用由本机脚本管理，没有 systemd service；主机开机后由 crontab 的 `@reboot` 行启动一次（[开机启动](DEPLOYMENT.md#开机启动)），结果在 `~/.local/state/issue-pilot-host/boot-start.log`。启动失败不删除租约 socket 或目录来“解锁”。详细身份检查和收尾边界见[启动与关闭](ai/ARCHITECTURE.md#startup-and-shutdown)。

## 从启动到首张工单的定位顺序

| 现象 | 最小排查 |
| --- | --- |
| 网页打不开 | 先查 status、health 和 Web 构建，不先重建数据 |
| 模型不可用 | 核对模型选择和 Key。XHGJ 还需确认团队网关连通、目录已授权该模型，其他提供方检查运行用户的模型目录 |
| 没有回复 | 查看排队状态、工单错误与最后一段对话，区分准备失败和模型失败 |
| Git 失败 | 核对工单 owner 的个人 SSH、仓库 URL 和 known_hosts，不换身份试探 |
| 查询失败 | 分别核对目标、所选凭证、权限、超时和结果完整性，不把失败当作空结果 |
| 对话加载慢 | 区分接口等待、传输体积和浏览器渲染；大图片和历史会话会增加负担 |
| 保存冲突 | 保留草稿，重新读取并合并，不取消版本或哈希检查 |
| 目录缺失、路径漂移 | 停止重试和清理，保留文件、数据库及 Git 供维护者检查 |

重启不会逐工单拉取或恢复代码。历史工单打开已保存的版本；新 Agent 轮次按工单配置准备当前代码。若 Agent 准备失败，先检查工单错误再重试。已释放工单按需读取已登记的提交，定时维护不会重建视图。若共享快照校验失败，先保留现场，核对快照内 `.git` 的 HEAD、commondir 与登记提交。共享快照的文件只读且在快照间以硬链接共享，不要修改其中任何文件。

工单操作超时或响应不明时，先查是否已经生效。不要自动重建工单、重复发送消息或重新执行查询。

## 对话流返回 200 但没有内容

HTTP 200 只说明 SSE 连接已建立。先看当前连接有没有收到 `snapshot_ready`，再按阶段排查：

- **未收到**：检查历史 `message` 回放停在哪一帧。若 socket 已排空而 HTTP 响应仍在等 `drain`，检查写入完成回调；回放结束前可能还没有心跳。
- **已收到但页面空白**：检查浏览器异常和当前连接的快照是否应用。
- **反复重连**：核对[根配置](../issue-pilot.config.ts)中的空闲阈值和重连间隔；不能仅凭超时次数认定网络故障。

协议与回归用例：[SSE 契约](ai/HTTP.md#async-execution-sse-and-paging) · [sse.test.ts](../tests/http/sse.test.ts)。

## 当前备份策略

- **只做数据库级检查点**，不新建工单文件全量备份。
- 常规检查和正常重启不创建检查点；数据库迁移或高风险数据库修改前创建一致检查点并验证。
- 成功后只保留最新及上一份有效检查点；未知失败材料先检查，不批量清理。
- 在线 WAL 数据库不能只复制 `issues.db` 主文件。
- 数据库检查点**不包含**附件、对话、工作文件或 Git，不能用它恢复整张工单。

需要执行检查点或恢复时，由维护者按[存储参考](ai/STORAGE.md#database-checkpoints)操作；不会因为有备份就自动获得修改或删除权限。

## 退役密钥留证

迁移 0082 已删除 `user_credentials.model_api_keys`、`application_settings.mysql_stdio`、`application_settings.max_concurrent_issues`，以及部署配置中的 `nacos`、`db`、`redis`、`mq`、`es`、`mcpServices`。发布前从已验证检查点导出的 `/home/idoly/.local/state/issue-pilot-host/retired-secrets/retired-secrets-2026-11-17.json`（0600）是这些值唯一的恢复来源，按凭据保管：不放进工单目录、日志、普通备份或聊天记录。

## 恢复与回退

- **旧进程未停稳**：保留运行文件，不切版本，发布脚本也不会重启它。
- **快进前失败**：发布脚本自动启动上一版本（依赖发布先把两套依赖移回原处），核对 status 和 `/health` 即可；失败材料见脚本输出。依赖移不回时脚本不启动，按输出的两条 `mv` 命令移回后再启动。
- **快进后失败**：新版本启动失败时，发布脚本会尝试停止新进程；源码、依赖与 Web 保持同版，不单独回退页面或依赖。依赖发布的旧依赖留在脚本输出的暂存路径，回退时可移入回退目录代替 `npm ci`。按脚本输出的现场和命令修复后重跑同一发布，或按下面的步骤回退。
- **失败材料**：`/tmp/issue-pilot-release.*`（0700）可能含 0600 数据库副本，确认不再需要后删除；`/tmp` 是内存盘。
- **状态缺失或不匹配**：保留数据库、未知目录、脏工作树、隔离暂存和失败材料。不补建空工单根，不改绑会话，不猜测 Git 分支或从远端覆盖。迁移、存储／Git 修复或异常恢复后，按影响范围核对数据库完整性与外键、文件权限、refs 与工作树。

### 回退

回退同样要停机，先核对[停机上限](DEPLOYMENT.md#停机上限30-秒)。版本和检查点取自 `~/.local/state/issue-pilot-host/last-release.json`（`previous`、`revision`、`migrations`、`checkpoint`、`dependencies`），发布失败时取脚本输出。旧机器或检查点都不含之后的写入。

两种回退都发布一个回退提交：树与上一版本完全相同，沿用其已通过的验证；之后的候选必须基于这个回退提交，否则无法快进。若要回退的是[依赖发布](DEPLOYMENT.md#依赖发布)（安装输入在两个版本间不同，`dependencies.changed` 为 true），回退会改回安装输入：回退目录执行自己的 `npm ci` 安装上一版本的依赖（依赖发布后候选目录已没有依赖），发布加 `--dependencies`，脚本在停机后换回这套依赖。

**没有执行迁移**：在发布用的候选 worktree 提交回退，按常规发布。

```bash
root=/home/idoly/issue-pilot
candidate=/absolute/path/to/release-checkout   # HEAD 为已发布的版本
previous='<上一版本>'; revision='<已发布版本>'
git -C "$candidate" revert --no-edit "$previous..$revision"
git -C "$candidate" diff --quiet "$previous" HEAD
deps=()
if ! git -C "$candidate" diff --quiet "$previous" "$revision" -- package.json package-lock.json patches/ scripts/apply-pi-sdk-patch.mjs; then
  (cd "$candidate" && npm ci); deps=(--dependencies)
fi
(cd "$candidate" && npm run build)
"$candidate/scripts/host/release.sh" --root "$root" --candidate "$candidate" --revision "$(git -C "$candidate" rev-parse HEAD)" "${deps[@]}"
```

**已执行迁移**：新版本不会降级数据库，只能换回迁移前的检查点并启动上一版本，检查点之后的写入全部丢失，须先取得授权（[恢复检查点](ai/STORAGE.md#restoring-a-checkpoint)）。依次执行，任一步失败就停止并保留现场：

```bash
root=/home/idoly/issue-pilot
previous='<上一版本>'; revision='<已发布版本>'; checkpoint='<检查点目录>'   # 目录内有 database.sqlite
db=$(python3 "$root/scripts/host/runner.py" --root "$root" config | python3 -c 'import json, sys; print(json.load(sys.stdin)["databaseFile"])')
# 1. 停机前在独立 worktree 提交回退并构建 Web。安装输入未变时硬链接复用运行目录的依赖，变了就安装上一版本的依赖
rollback=$(mktemp -d /home/idoly/issue-pilot-rollback.XXXXXXXX)
git -C "$root" worktree add --detach "$rollback" "$revision"
git -C "$rollback" revert --no-edit "$previous..$revision"
git -C "$rollback" diff --quiet "$previous" HEAD
deps=()
if git -C "$root" diff --quiet "$previous" "$revision" -- package.json package-lock.json patches/ scripts/apply-pi-sdk-patch.mjs; then
  cp -al "$root/node_modules" "$rollback/node_modules"
else
  (cd "$rollback" && npm ci); deps=(--dependencies)
fi
(cd "$rollback" && npm run build)
# 2. 确认 running、queued 都是 0，再持宿主操作锁停止服务；持锁期间 restart.sh 和开机启动都会被拒绝
curl -fsS http://127.0.0.1:3000/health/activity
exec {lock}>>/home/idoly/.local/state/issue-pilot-host/operation.lock
flock -n "$lock"
python3 "$root/scripts/host/runner.py" --root "$root" --lock-fd "$lock" stop
# 3. 迁移后的数据库及 -wal/-shm 移到私有目录留作现场，换回检查点
evidence=$(mktemp -d /home/idoly/.local/state/issue-pilot-host/failed-database.XXXXXXXX)
for file in "$db" "$db-wal" "$db-shm"; do if [[ -e $file ]]; then mv "$file" "$evidence/"; fi; done
install -m 600 "$checkpoint/database.sqlite" "$db"
# 4. 释放锁，由发布脚本重新持锁、快进到回退提交、切换 Web（和依赖）并启动；待执行迁移应为 0
exec {lock}>&-
"$rollback/scripts/host/release.sh" --root "$root" --candidate "$rollback" --revision "$(git -C "$rollback" rev-parse HEAD)" "${deps[@]}"
# 5. 健康检查通过后删除回退 worktree（其中的依赖已移入运行目录或只是硬链接）
git -C "$root" worktree remove "$rollback"
```

第 2–3 步若中途失败，锁仍由当前 shell 持有：保留现场，排查后用 `exec {lock}>&-` 释放再处理。带 `--dependencies` 时，第 4 步的依赖预检（含联网 audit）在停机期间执行，停机更长。完成后运行目录停在回退提交。附件、对话、工作文件和 Git 不随检查点回退，按影响范围核对数据库完整性与外键、refs 和工作树。

## 工单状态审计

怀疑数据库记录和目录不一致时，停止写入后，在已验证的源码目录执行只读检查，将参数改为目标数据根的绝对路径：

```bash
node scripts/check-issue-state.ts --state-root /absolute/path/to/state
```

检查工单关联的工作区记录、解决状态以及目录归属。排查共享 Git 时可追加 `--shared-git`，校验全部共享快照的 Git 指针、提交与逐文件内容。单独排查开发仓库绑定时，追加 `--development-git`，核对私有仓、工作树双向指针和镜像分支。只有共享分支、没有私有仓或工作树的记录需要另找历史证据。遇到异常先保留现场；审计不修复、不清理，常规重启也不需要执行它。

宿主没有 `sqlite3` 命令行。只读查询用 Python 标准库并以 `?mode=ro` 打开，例如：

```bash
python3 - <<'PY'
import sqlite3
database = "file:/absolute/path/to/state/issues.db?mode=ro"
with sqlite3.connect(database, uri=True) as connection:
    for row in connection.execute("SELECT issue_id, status FROM issue_workspaces"):
        print(row)
PY
```

需要写入时，必须获得文档要求的授权并保留恢复材料，用一个显式事务完成；不要让默认自动提交逐条生效。

## 工单删除失败边界

管理员 API 删除是永久删除，不是代码回收；页面没有删除入口。即使返回 500 或断线，也可能已经部分生效。不要反复删除、手动清空目录或重建记录；按[存储参考](ai/STORAGE.md#deletion-and-cross-medium-failure)检查准确的暂存位置和事务阶段。

删除会在会话关闭后校验工作树，再把工单根目录连同私有 Git 整体暂存。数据库失败时原样移回，不重建工作树；不要在暂存目录运行 Git，原有路径关系只在记录的位置有效。

## 开发仓库挂载与恢复

新开发检出按仓库和提交复用 `git/bases/<仓库哈希>/<提交>`。私有 Git 旁边的 `<仓库哈希>.overlay/` 保存 `base`、`upper/` 和 `work/`。停服时卸载已打开的视图，重启后首次访问才恢复，离线检查不挂载。未挂载时仓库入口是空目录，请勿在其中写文件。

- 卸载返回 `workspace_mount_busy` 时先退出该目录、关闭占用程序再重试。不要强制卸载。遇到异常退出，先用 `findmnt --mountpoint <仓库绝对路径>` 确认挂载类型和位置。
- 基础目录、差异层或指针缺失时停止操作，保留现场。不要找最新分支替代旧提交，不能只保留 Git 分支就删除差异层。上层含未提交文件、删除标记和扩展属性。
- 盘点时用 `du -x` 跳过合并视图。`--shared-git` 校验分析快照和开发基础文件，`--development-git` 检查私有分支、指针和差异层绑定。旧工作树按原登记核对。已创建差异层的实例不能直接回退到不识别这种布局的程序。

## 首次开发准备中断

先辨别[存储格式](ai/STORAGE.md#git-and-workspaces)。新检出的 `.git` 直接指向工单私有仓，私有仓的 `gitdir` 指回该文件，索引是私有仓下的 `index`。**不要对这种布局执行 git worktree remove/prune**。发现未登记目录、指针或索引不全、遗留 `prepare-*` 或 `release-*` 时，停止写入，保留整个工单根及暂存现场，核对数据库、HEAD、私有分支、未提交捕获和发布引用后再制定恢复方案，不能只删除目录重试。

以下步骤仅适用于旧私有裸仓及其已登记的 linked worktree。进程在 `git worktree add` 之后、数据库保存仓库记录之前退出，重试可能返回 `workspace_path_already_exists`。系统不会自动接管这个目录，需要停止写入后人工确认。在 Issue 工作树执行核对命令时，加与代码一致的只读安全参数：`git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c submodule.recurse=false ...`；这些命令只读核对，不执行工作树 hooks 或子模块递归。

1. 只读查询数据库，确认该工单该仓库没有 `issue_repositories.local_path` 记录。
2. `workspaces/<key>/<仓库名>` 是 `workspaces/<key>/.issue-git/<仓库哈希>` 私有仓登记的工作树，当前分支是该工单的 `hotfix-`/`feature-` 分支，没有超出基线的提交，`git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c submodule.recurse=false -C <工作区> status --porcelain --ignored` 输出为空。

全部符合时，只移除这个工作树登记（这是手工处理中断的准备；正常释放会把未提交内容保存到私有仓 `refs/issue-pilot/uncommitted/<分支>`，重开时原样恢复，不需要手工清理）：`git -C <私有仓> worktree remove <工作区>`。保留私有仓和分支，再重新准备，系统会沿用已有的私有分支。任一项不符（有改动、多出提交、分支或指针不一致）时保留现场，不要删除目录、重置分支或改数据库。

## 空间清理

先看磁盘余量和带采样时间的资源统计。自动回收只释放已解决、空闲、干净且绑定正确的开发代码，不删工单根、附件、会话、工作文件或私有分支。

开发工单释放后登记原提交，浏览历史代码不要求展开新快照；需要文件目录时才按原提交展开。共享代码快照（只读）不自动回收；缺失时按登记的提交重建。磁盘告警先处理可重建的下载缓存；数据库检查点不能替代 Git、附件和会话的备份。

回退到不支持按需快照的版本前，先停写并用支持按需快照的 Git 管理逻辑展开仍被工单引用的原提交。无法确认提交或目录归属时保留现场。

不要对 `data/`、共享 Git、未知临时文件或容器存储执行宽泛删除／prune。清理必须先确认具体 owner、用途及当前是否使用；历史材料的判断见[存储参考](ai/STORAGE.md#retention-and-cleanup)。

## 对话文件不完整或末行未写完

发送消息、打开历史会话或 SSE 返回 `agent_session_file_incomplete`，或历史列表把某会话标为“文件不完整”，通常是 ENOSPC/OOM/SIGKILL 中断了 Pi 对工单根下 `.session-*.jsonl` 的追加，最后一行没有写完。不要自动重建空会话、改写 JSONL 或改会话绑定。

1. 停止应用和所有写入者，保留当前绑定与文件。
2. 只读确认范围：文件非空、首行是合法 session 头；记录大小和 SHA-256，并把原文件复制到状态根之外受控位置留证（不在 `data/` 内新增备份）。
3. 默认通过重置恢复；截断是不必要的替代方案，且不得改写 JSONL。重置只校验旧文件头部身份，可对末尾残行直接重置；空文件、头部损坏、多行损坏或中间非法 JSON 一律保留现场。
4. 通过产品恢复：开发者在空闲、未解决工单的编辑对话框中[重置会话](USAGE.md#重置会话)。若打开编辑器后会话已换代，先重新读取，不绕过版本检查。旧文件字节保持不变。
5. 重置后旧会话继续保留并标记不完整。仍可通过完整记录核对已受理消息；查不到回执时会报告历史不完整，先核对实际处理结果。新消息可以正常进入新会话。

## 发布或重开后工单卡住

### 发布：移除工作树之后、写入释放标记之前中断

1. 停止写入者，确认工单已解决且无活动轮次。
2. 只读核对数据库：`issue_workspaces.released_at` 为空、`issue_repositories.local_path` 仍指向原工作区，而这些目录已不存在。
3. 对每个记录的仓库核对证据：私有仓 `workspaces/<key>/.issue-git/<20位哈希>` 的 `refs/heads/<working_branch>`，与共享仓 `git/repositories/<同一哈希>` 的 `refs/heads/<working_branch>` 及 `refs/issue-pilot/snapshots/<提交>` 完全相同；`git -C <私有仓> worktree list` 不再包含该工作区。任一项不符时保留现场，不补引用、不删除私有仓。
4. 全部符合且确认数据库事务未提交后，停止写入、按存储合同做数据库检查点，再在一个 SQLite 事务内补完与 `markReleased` 相同的状态（时间为 epoch 秒）。该写操作需获得授权；宿主没有 `sqlite3` 命令行，可用 Python 标准库 `sqlite3` 执行，并显式 `BEGIN`/`COMMIT`，不要逐条自动提交：

   ```sql
   UPDATE issue_repositories SET local_path = NULL, updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE issue_id = '<工单UUID>';
   UPDATE issue_workspaces SET status='stopped', runtime_ready=0, released_at=CAST(strftime('%s','now') AS INTEGER), last_error=NULL, updated_at=CAST(strftime('%s','now') AS INTEGER) WHERE issue_id = '<工单UUID>';
   ```

5. 重启后再次执行发布，应返回 `alreadyReleased: true`；运行 `--development-git` 审计核对 refs 与工作树。只有部分工作区已移除或提交不一致时不要补状态，保留现场人工确认。

### 重开/转开发：创建工作树之后、数据库提交之前中断

先按[首次开发准备中断](#首次开发准备中断)区分检出格式。下面第 3–4 步仅适用于旧私有裸仓的 linked worktree；独立检出保留现场，不使用登记清理命令。

1. 停止写入者，先判断事务是否已提交：若 `issue_workspaces.released_at` 已清空、`issue_repositories.local_path` 已写入、`issues.status` 为 open（转开发则已有开发仓库记录），说明已提交，刷新页面即可，不重复操作。
2. 未提交时数据库仍是旧状态（重开：resolved、released_at 非空、local_path 为空；转开发：read_only 记录），但工作区目录已存在。重试会报 `workspace_path_already_exists`，系统不会自动接管。
3. 只读核对：`git -C <私有仓> worktree list` 包含该路径；工作树 HEAD 等于记录的 `working_branch`（重开时该分支必须等于发布保留的提交，可用 `refs/issue-pilot/snapshots/` 与共享仓分支核对）；`git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c submodule.recurse=false -C <工作区> status --porcelain --ignored` 为空且没有多出提交。
4. 全部符合时只移除工作树登记：`git -C <私有仓> worktree remove <工作区>`；保留私有仓、分支和保留引用，再重试重开/转换。不要手工插入 `local_path`。
5. 任一项不符（有改动、多出提交、分支或指针不一致）时保留现场，不删除目录、不重置分支、不改数据库；转换中旧只读运行链接已移除时，先按存储合同的转换回滚要求核对恢复，无法确认则保留现场。

## 模型响应空闲超时

`model_response_idle_timeout` 表示等待助手输出超过配置的 `modelResponseIdleMs`（默认 5 分钟）；执行工具和压缩上下文不占用这段时间。

`model_compaction_timeout` 表示 Pi 未在「配置 → 参数 → 上下文压缩超时」（默认 180 秒）内完成一次压缩。分段摘要和摘要重试共用这个时限；保存新值从下一次压缩生效，不改变已开始的压缩。两种超时都会停止本轮，不会自动重试。

- 先看同一工单前后的模型请求、工具执行和错误码，区分模型端长时间无输出、网络中断或调用方等待；工具执行期间不计时。
- 这不是进程崩溃或重启：服务保持健康，已完成的工具副作用不回退。不要自动重发消息、重建工单或重启服务；用户确认后再发送。
- 连续复现时按工单和提供方归类，保留时间、错误码和耗时，不复制对话正文、SQL 或密钥。
- 管理员可在“配置 → 参数”调整 `modelResponseIdleMs`；已建立的会话在下次计时时读取新值，无需重启。

## 发布与监控

正常发布按[部署更新](DEPLOYMENT.md#已有应用的部署更新)选择流程，需要停机时先核对[停机上限](DEPLOYMENT.md#停机上限30-秒)。最近一次成功发布的版本、各步时间和停机秒数见 `~/.local/state/issue-pilot-host/last-release.json`。发布失败见[恢复与回退](#恢复与回退)。

健康探针用于 cron 巡检，不替代发布后的手工检查。它读取 `/health`、数据盘余量、可用内存、最近 24 小时由 runner 记录的启动次数和当前日志大小；每次只输出一行，以 `ts=<UTC 时间>` 开头，正常以 0 退出，任一越界以 1 退出。它只读状态，不启动、停止或清理任何进程与文件。

```bash
cd /home/idoly/issue-pilot
scripts/host/health-probe.sh
# 可调阈值：--min-free-mb 2048 --min-available-mb 128 --max-restarts-24h 3 --max-log-mb 256
```

用 `crontab -e` 为运行用户安装（每 5 分钟一次；下面的示例把输出写入本地日志）：

```cron
*/5 * * * * cd /home/idoly/issue-pilot && scripts/host/health-probe.sh >> /home/idoly/.local/state/issue-pilot-host/health-probe.log 2>&1
```

已知限制：探针只把结果写入本地日志，没有告警通道；需要有人定期查看该日志，或另行接入外部告警。

`launches_24h` 是全部启动次数，只作参考；告警只看 `restarts_24h`：上一次运行的日志没有正常关闭记录（`Shutdown complete`）的启动，即崩溃、被杀、主机重启或启动失败之后的那次启动。发布和手工重启都先正常关闭，不计入；一天发布多次也不会告警。runner 启动时从上一份日志判断并记入 `unclean-launches.json`，从部署该版本 runner 后开始统计。告警时先查轮换日志和进程身份。探针日志按需人工截断，不要删除仍用于判断重启次数或故障现场的文件。
