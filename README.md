# SuHelm

一个零依赖的本地多 Agent 调度技能（Antigravity Skill）。用于在主对话里把多文件编码、重构、测试和代码审计交给本机的 Codex CLI / Codex Desktop 在后台执行，跑完后把摘要、改动范围和真实测试结果自动带回主对话。

纯 Node.js（≥ 20）编写，不需要 `npm install`，支持 Windows、macOS 和 Linux。当前内置 `codex-app-server` 和 `codex-exec` 两个驱动，底层已按驱动层拆分，后续计划接入 Claude Code、Antigravity CLI（`agy`）和 Gemini CLI。

## 前置条件

- Node.js ≥ 20、Git
- 本机已安装并登录官方 OpenAI Codex CLI 或 Codex Desktop

## 安装

最省事的方式是把下面这句话直接发给 Antigravity（或其他支持 Skill 的 Agent），让它帮你装好并验证：

```text
帮我把 https://github.com/suyi-92/SuHelm.git 安装到全局技能目录 ~/.gemini/config/skills/SuHelm，然后跑一下 scripts/suhelm.mjs doctor 确认本机 Codex 环境是否正常。
```

也可以手动安装：

```powershell
# Windows (PowerShell)
git clone https://github.com/suyi-92/SuHelm.git "$HOME\.gemini\config\skills\SuHelm"
node "$HOME\.gemini\config\skills\SuHelm\scripts\suhelm.mjs" doctor
```

```bash
# macOS / Linux
git clone https://github.com/suyi-92/SuHelm.git ~/.gemini/config/skills/SuHelm
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs doctor
```

输出 `"ok": true` 且识别到本机 Codex 二进制即可使用。后续更新在技能目录执行 `git pull --ff-only`。

## 日常使用

装好后正常在 Antigravity 对话里提需求就行，不用手敲参数：

- 派开发任务：直接说「把这个模块重构一下并补齐单测，交给 Codex 做」。主控会生成任务契约在后台拉起 Codex，结束后自动用本机环境重跑验收命令并检查改动范围。
- 派只读审计或方案评审：说「让 Codex 只读审计这批改动」或「动工前让 Codex 做一次 plan-review」。会强制锁定只读并输出 P0/P1/P2 结构化结果，再由主控逐条决定采纳或驳回。
- 续跑与隔离：同一任务返修直接说「按刚才接受的意见继续修」，会自动复用上次的会话；需要切新主题、匿名盲审（不进桌面侧边栏）或在独立 worktree 里试改，顺口提一句即可。
- 临时指定参数：可以随时指定二进制来源、模型、推理强度或侧边栏标题，比如「用 Desktop 版 Codex、`high` 强度，标题叫『修复导出内存泄漏』」。

如果任务跑得比较久，想在旁边实时看执行了哪些命令、改了哪些文件或子代理状态：每次派单时主控会直接给出该窗口对应的精确单任务查看指令（带唯一 `job_id`），也可以在终端用下面几种方式按需定位或总览多窗口任务：

```bash
# 精确盯住某一个任务（支持完整 job_id 或唯一后缀简写）
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs <job_id> --bell

# 多窗口并行时：列出全部在跑任务（含对应精确指令），或开同屏总览看板
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --list
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --all --bell

# 按项目目录 / 槽位筛选（或直接跑 --bell 在多任务时按编号秒选）
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --cwd TSMesh --bell
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --here --bell
```

## 几个关键机制

- 后台执行结束时通过 Antigravity 原生任务回调返回硬上限 ≤32 KB 的精简 JSON；事件流（默认过滤高频流式 delta，传 `--verbose-events` 可保留高频 delta，均受 50 MiB/单行 32 MiB 日志上限约束，超限计数记入 `events_log_stats`）、非空推理记录和 `turn.patch` 落在 `~/.suhelm/jobs/`，不会撑爆主对话上下文。
- 改动检查基于原生 Git（同时比对工作区和暂存区，包括 `MM → MM` 这类同状态暂存修改，并支持分批 pathspec 规避 Windows 命令行长度限制），不依赖模型口头汇报；`dev` 模式下的 `--verify-cmd` 会在宿主机重新执行一遍（支持 `--verify-shell auto|pwsh|powershell|cmd|sh` 自动适配 Windows `call` / `&&` 与编码清洗），并拆分 `execution_ok` / `verify_ok` / `scope_ok` / `deliverable_ok` 四态门禁。
- 只读模式（`audit` / `plan-review` / `review` / `research`，以及 `dev --sandbox read-only`）在线程启动时校验服务端实际返回的 `effective_sandbox` 防止静默提权，并在结束后区分 Worker 自身写入与并发外部工作区漂移；同一会话从只读切回写模式时会自动恢复之前的写权限。
- 默认走官方 `codex app-server` 协议，非匿名会话会写入桌面端可见来源并自动生成短标题；如果更习惯轻量 CLI，可以用 `--backend exec` 或在配置里切默认驱动。
- 保留 `~/.codex/config.toml` 配置，不屏蔽 Codex 内部子代理；脚本不会自动读取 `~/.codex/auth.json`，`turn.patch` 也会跳过常见的密钥与 `.env` 文件名。
- 会话绑定按 `(repo, provider, slot)` 隔离，同时保留按仓库维度的写锁和 `SUHELM_DEPTH` 递归深度限制，避免多模型同时写同一个工作区或互相递归调用。

> 说明：Codex Desktop 目前用私有子进程维护侧边栏缓存，外部通过 `app-server` 新建的会话通常需要重启一次 Desktop 客户端才会刷出来。另外日志和命令输出可能包含项目路径或终端回显，对外分享前请先检查。

## 常用命令

```bash
# 环境体检
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs doctor

# 只解析参数和 Prompt，不真正启动模型
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs run --dry-run --mode audit --prompt "检查核心模块"

# 查看或修改单机默认配置（保存在 ~/.suhelm/config.json，不修改仓库文件）
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config init
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set defaultWorker codex-app-server
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set binarySource desktop
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set modeDefaults.research.effort high

# 分页查看历史产物、会话列表、隔离工作树和清理旧记录
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs inspect <job_id> --section last_message --offset 0
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs sessions --prune --days 14
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs worktree list
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs gc --keep 30 --days 14 --max-mb 1024 --prune-sessions
```

<details>
<summary>环境变量、目录结构与本地测试</summary>

### 环境变量

配置优先级：`命令行参数` > `环境变量` > `~/.suhelm/config.json` > `~/.codex/config.toml`。

- `SUHELM_HOME`：状态、日志与配置文件目录（默认 `~/.suhelm`）
- `SUHELM_WORKER`：`codex-app-server` 或 `codex-exec`
- `SUHELM_BACKEND`：`app-server` 或 `exec`（与旧版 `scripts/codex-run.mjs`、`CODEX_ORCH_*` 环境变量保持兼容）
- `SUHELM_BINARY_SOURCE`：`auto` / `desktop` / `cli`
- `SUHELM_CODEX_BIN`：显式指定可执行文件路径
- `SUHELM_MODEL` / `SUHELM_EFFORT` / `SUHELM_WRITE_SANDBOX`
- `SUHELM_VERIFY_TIMEOUT_SECONDS`：宿主机验收命令超时秒数，`0` 为不限时
- `SUHELM_MAX_DEPTH`：嵌套调用最大深度，默认 `2`

### 目录结构

```text
SuHelm/
├── SKILL.md                      # 技能说明与主控协作流程
├── config.example.json           # 配置模板
├── schemas/                      # audit / plan-review 输出 Schema
├── scripts/
│   ├── suhelm.mjs                # 主入口与编排流程
│   ├── codex-run.mjs             # 旧入口兼容转发
│   ├── platform.mjs              # 进程启动、Windows shim 展开、进程树回收与宿主验证
│   ├── format-utils.mjs          # 配置加载、原子写入、文件锁与截断分页
│   ├── git-audit.mjs             # Git 双基线审计、patch 采集与 worktree 管理
│   ├── watch.mjs                 # 终端实时监控
│   └── drivers/
│       ├── index.mjs             # 驱动注册与选择
│       ├── codex-common.mjs      # Codex 二进制探测与公共辅助
│       ├── codex-app-server.mjs  # codex app-server 驱动
│       └── codex-exec.mjs        # codex exec 驱动
└── tests/                        # node:test 离线回归测试
```

### 运行测试

```bash
node --test tests/*.test.mjs
```

</details>

## 升级与修复旧版 SuHelm

如果本机之前已经装过旧版 SuHelm（可能存在历史日志暴涨、`sessions.json` 臃肿、残留死锁或孤儿 `running` 任务），直接把下面这段话发给 Antigravity 即可自动完成更新、体检与安全清理：

```text
请帮我把本机的 SuHelm（默认位于 ~/.gemini/config/skills/SuHelm）升级到 https://github.com/suyi-92/SuHelm.git 的最新 main，并修复清理旧版遗留状态：
1. 先检查技能目录的 Git 状态与当前提交：若工作树干净则执行 git pull --ff-only origin main；若有未提交修改或原本不是 Git 仓库，先告诉我差异/备份后再更新到最新 main，不要直接覆盖我的自定义改动。
2. 更新完成后运行 node scripts/suhelm.mjs doctor 与 node --test tests/*.test.mjs，确认本机 Codex 环境与全量回归测试通过。
3. 检查 ~/.suhelm/locks/ 中每个锁文件的 PID，只清理已确认退出的死进程残留锁，严禁删除当前仍在运行的任务锁。
4. 先用 node scripts/suhelm.mjs gc --keep 30 --days 14 --max-mb 1024 --prune-sessions --dry-run 预演，再执行正式清理（收口死 PID 孤儿任务、压缩历史膨胀的 sessions.json 脏文件列表，并将 ~/.suhelm/jobs 体积收敛到 1024 MB 预算内，同时保留受保护会话的摘要与补丁）。
5. 最后汇报：更新前后提交 SHA、doctor 与测试结果、清理的死锁/孤儿数，以及 ~/.suhelm/jobs 与 sessions.json 清理前后的体积对比。
```
