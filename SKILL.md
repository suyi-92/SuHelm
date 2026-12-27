---
name: SuHelm
description: >-
  Cross-platform, zero-dependency multi-agent local CLI orchestrator (SuHelm) for delegating
  implementation, refactoring, testing, and adversarial code/plan auditing from a lead AI
  (Antigravity/Gemini) to local OpenAI Codex (app-server / exec) and future CLI workers with
  zero-polling native background callbacks, provider-scoped session reuse, native Git dual-baseline
  scope auditing, and external host verification across Windows, Linux, and macOS.
  Use when the user asks Antigravity/Gemini to collaborate with or delegate tasks to local Codex
  CLI / Codex Desktop or invokes SuHelm.
---

# SuHelm — 主控 ⇄ 本机执行 Agent 编排协作规范

本技能用于将 **主控 AI（规划、架构决策、审计分诊与最终验收）** 与本机 **执行 Worker（当前内置官方 OpenAI Codex `app-server` / `exec` 驱动，架构已预留 Claude / `agy` / Gemini 驱动扩展位）** 1:1 结对协作。

> 与 Antigravity 原生子代理的分工边界：日常普通子任务或原生子代理协作直接使用 Antigravity 子代理；当用户要求调用/协同本机 **Codex CLI / Codex Desktop** 或使用 **SuHelm** 时启用本技能。

---

## 一、核心分工与防污染铁律

1. **主控（你）占绝对主导权**：负责需求澄清、轻度只读侦察、拆解可闭环任务、编写精确修改契约、对审计发现做强制分诊，以及按真实运行环境做最终验收。
2. **执行 Worker 是 1:1 结对主力执行与对抗审阅者**：
   - 负责多文件实现、复杂重构、批量测试补齐、对抗式代码/方案审计；
   - Codex 驱动完整保留用户 `~/.codex/config.toml` 配置，**允许模型在执行期间自主调用其原生内部子代理**（`multi_agent` / `[agents]`）加速并行只读调研或子检查。
3. **≤50 行自做阈值**：涉及 **≤50 行、1–2 个文件**的常规精准小修（漏 import、几行样式、单行配置微调），直接由主控本地修完验证；但若涉及**并发、持久化、权限安全、核心数值/几何算法或跨平台启动**，即使行数很少也按风险优先派给 Worker 执行或对抗审计。下一轮 `resume` 时脚本会自动通过 `Workspace Sync Note` 把外部改动/提交同步给 Worker。
4. **轻侦察原则**：派单前只读必要的目录结构、入口文件与核心类型签名，不要把整个仓库先读进主控上下文再转述给 Worker。
5. **上下文强隔离**：Worker 的 `reasoning` 思维链与全量事件流只落盘到 `reasoning.md` / `events.jsonl` / `progress.log`，严禁回灌主对话；终态仅读取脚本吐出的紧凑 JSON（默认 ≤6000 字 Markdown 块安全截断），确需看全文再按需调用 `inspect` 分页读取。
6. **合入前去噪**：验收 `turn.patch` 时，主动清理可能带入的废话/留痕注释、多余 `try/catch` 或未要求的防御包装。

---

## 二、脚本定位与跨平台调用规范

主脚本位于本技能同级目录 `scripts/suhelm.mjs`（默认全局路径：`~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs`；同时保留兼容入口 `scripts/codex-run.mjs`）。

- **Windows PowerShell 5.1**：使用 `node "$HOME\.gemini\config\skills\SuHelm\scripts\suhelm.mjs" ...`（**不要使用 `&&` 或 `||`**）。
- **Linux / macOS**：使用 `node "$HOME/.gemini/config/skills/SuHelm/scripts/suhelm.mjs" ...`。
- **多行 Prompt 强烈推荐使用 `--prompt-file`**：先用 `write_file` 将任务契约写入临时文件（例如会话 scratch 目录 `<ArtifactDir>/scratch/suhelm-prompt.md`），再传 `--prompt-file <path>`，彻底避免跨平台 Shell 引号转义和命令行长度限制。

首次在某台新机器使用时，可先跑一次体检确认探测到的二进制与驱动能力：
```powershell
node "$HOME\.gemini\config\skills\SuHelm\scripts\suhelm.mjs" doctor
```

---

## 三、五种任务模式与灵活选配参数

| `--mode` | 默认沙箱 | 内置 Schema | 适用场景 |
| :--- | :--- | :--- | :--- |
| `dev` | `inherit`（尊重 provider 配置） | 无 | 代码实现、多文件重构、缺陷修复、补测试 |
| `audit` | `read-only`（强制只读） | `audit.schema.json`（P0/P1/P2） | 对抗式代码/Diff 审计 |
| `plan-review` | `read-only`（强制只读） | `plan-review.schema.json` | 实施前的架构方案/计划评审 |
| `review` | `read-only`（强制只读） | 无（可配合 `--base-ref`） | 分支/工作区代码审查 |
| `research` | `read-only`（强制只读） | 无 | 复杂代码库只读调研与根因分析 |

**按用户偏好或任务需求自由选配的参数**（不传则沿用 `~/.suhelm/config.json` 与 `~/.codex/config.toml`）：
- **驱动 / 后端选择**：`--worker codex-app-server|codex-exec`（或兼容别名 `--backend app-server|exec`；默认 `codex-app-server`，创建的非匿名会话原生带 `source="vscode"` 与侧边栏标题，直接归属 Codex Desktop 对应项目；轻量批处理或旧版无 `app-server` CLI 可切 `codex-exec`）；
- **侧边栏标题**：`--title <text>`（`codex-app-server` 下指定 Codex Desktop 侧边栏标题；新建非匿名会话不传时自动从原始任务首行提取 `[mode] ...`，同槽续跑不传时保留原标题）；
- **二进制选择**：`--codex-source auto|desktop|cli`（默认 `auto` 自动选最新版本号）或 `--codex-bin <path>`；
- **模型选择**：`--model <model|inherit>`；
- **推理强度**：`--effort <minimal|low|medium|high|xhigh|ultra|persistent|max|inherit>`；
- **权限与只读后置守卫**：`dev` 支持 `--sandbox inherit|read-only|workspace-write|danger-full-access`，摘要同时透出 `requested_sandbox`、`effective_sandbox` 与来源 `effective_sandbox_source`（`protocol`/`config_inferred`/`cli_flag`/`requested_fallback`/`unknown`；若 `inherit` 实际落入完全访问会发出 `effective_sandbox_danger_full_access` 告警）。其余只读模式强锁定 `read-only`（服务端返回非只读权限会在 `turn/start` 前拦截，省略确认则告警 `read_only_sandbox_unconfirmed`）；只读后置守卫仅在只读权限确认或存在真实存活并发写锁时，才将无编辑事件的外部变动标为漂移（`external_sibling_workspace_drift` / `concurrent_workspace_drift_during_readonly`），并置 `baseline_stale: true` 阻断 `deliverable_ok`；
- **仓外产物白名单与严格范围门禁**：`--allow-outside-dir <dir>`（可重复，如会话 `scratch/` 目录）可将合法仓外写路径记入 `allowed_outside_edits` 而非越界报错；`--strict-scope` 在 `scope_ok === false` 时直接令任务返回 `ok: false`（exit 1）；
- **宿主复验多 Shell 与预算**：`--verify-shell auto|pwsh|powershell|cmd|sh`（Windows 下 `auto` 引号感知识别未加引号的 `call` 转 `cmd`、识别 `&&`/`||` 优先走 `pwsh` 或 `cmd`，`cmd` 启用 `windowsVerbatimArguments` 保护含空格路径，内置 UTF-16LE/GB18030 解码与 NUL 清洗，并区分 `shell_syntax_error` 与 `test_failed`）；`--verify-timeout <sec>`（默认继承 `--timeout`，设为 `0` 不限时）；
- **日志体积与清理**：默认过滤 `events.jsonl` 中的高频流式 delta（如需全量可传 `--verbose-events`，超限丢弃计数写入 `events_log_stats`），`reasoning.md` 仅在非空时懒创建；`gc` 严格校验 `sessions.json`（损坏 fail-closed），支持 `--max-mb <N>`（含对受保护旧任务保摘要裁除大 `events.jsonl`/`.codex-cache`）、`--prune-sessions`（同步压缩历史脏文件列表）、`--dry-run`（与真实执行共享计划）并收口死 PID 孤儿任务；`sessions --prune [--cwd] [--provider] [--slot] [--days 14]` 支持作用域过滤并跳过存活槽位；
- **`max` 推理强度长综合防断连提示**：单轮上下文接近上限且使用 `max` 强度一次要求输出超长多段报告时，单步静默思考超过 300 秒可能触发底层 Responses WebSocket 空闲断连；建议将大型复盘/调研拆分为“先核验数据、再精炼输出”的短回合，并按需设置 `--idle-timeout`。
- **多对话隔离槽位**：同一仓库同时在多个主控对话中工作时，建议按任务或对话 ID 显式传 `--slot <name>`；会话键按 `(repo_root, provider, slot)` 隔离，禁止同时混用 `--ephemeral` 与 `--session`；
- **预演检查**：`--dry-run`（仅只读探测版本与解析驱动/参数/Prompt 并输出 JSON，不创建目录/锁/工作树也不发起任务执行）。

---

## 四、零轮询自动回调执行流程（核心 SOP）

### Step 1：按甜点粒度写清任务契约
单轮聚焦 1–2 个强耦合子目标、约 4–8 个文件。通过 `--prompt-file` 写清：
- 明确目标、精确文件路径与接口/数据结构约束；
- 不得修改的边界（同时传 `--allowed-path` 供原生 Git 越界审计）；
- 可观测验收条件（`--acceptance`）与真实环境验证命令（`--verify-cmd`，可写 `dev` 模式下默认会由外层宿主机在 Worker 完成后**独立重跑验证**，不盲信口头报绿）。

### Step 2：后台异步派发，严禁轮询，且必须返回精确查看指令
调用 `run_command` 启动 `suhelm.mjs run`：
- **作为 `run_command` 前台命令启动并传 `WaitMsBeforeAsync: 2000`**（约 2 秒即可在工具返回的 `Log output` 中拿到 `suhelm.mjs` 打印到 `stderr` 的精确 `job_id` 与单任务查看指令，同时不要设 `IsDaemon: true`，也不要套 `Start-Process` / `start` / `&` 脱离宿主；完成回调依赖当前宿主会话存活）；
- **务必省略 `NotificationTimeoutSeconds`**（不设盲定时打扰）；
- **必须向用户返回本窗口对应的精确查看指令**：收到 `run_command` 进入后台的返回后，直接把 `Log output` 中 `[suhelm] job=<job_id> watch: ...` 后的精确命令原样贴给用户（例如 `node "C:\Users\...\watch.mjs" <job_id> --bell`），避免多反重力窗口并行调用时串台；若极少数冷启动 2 秒内尚未刷出 `job_id`，则贴出按当前项目/槽位精准筛选的指令 `node "$HOME/.gemini/config/skills/SuHelm/scripts/watch.mjs" --cwd "<项目目录或名称>" --slot "<slot>" --bell`（另可用 `--list` 列举或 `--all` 多窗口同屏看板）；
- 发出该回复后**直接结束本轮工具调用**（不要循环 `manage_task` 轮询状态，也不要 `sleep`）。系统会在 `suhelm.mjs` 退出时自动唤醒你，并将终态紧凑 JSON 注入上下文！

示例（Windows PowerShell 5.1）：
```powershell
node "$HOME\.gemini\config\skills\SuHelm\scripts\suhelm.mjs" run `
  --mode dev `
  --cwd "D:\path\to\repo" `
  --prompt-file "C:\Users\...\scratch\suhelm-prompt.md" `
  --allowed-path "src/core" `
  --allowed-path "tests/core" `
  --acceptance "所有 core 单元测试通过且无越界改动" `
  --verify-cmd "pytest -q tests/core"
```

### Step 3：收到自动回调后核验与分诊
检查终态 JSON 中的关键字段：
1. **`circuit_breaker` / `retry_recommended`**：若 `retry_recommended === false` 或 `circuit_breaker` 非空（如 `policy_refusal` / `thread_active_writer` / `missing_rollout` / `reconnect_loop` / `rate_limit` / `quota_exhausted` / `auth_error` / `max_consecutive_failures` / `unconfirmed_process_termination` / `max_delegation_depth`），**立即停止自动续派**，优先核查 `error_detail` 与 `failed_turn_left_workspace_changes`（若失败前 Worker 或宿主验证已改动工作区），再如实向用户汇报阻塞原因与 `takeover_command`。
2. **核查四态门禁与范围审计**：`ok`、`execution_ok`、`verify_ok`、`scope_ok`、`deliverable_ok` 已拆分；终验放行**必须确认 `deliverable_ok === true`**（同时满足执行成功、已声明的宿主验证未跳过且通过、范围合规、`baseline_stale === false` 及 `git_audit.status === 'clean'`；非 Git 目录为 `unsupported` 且 `deliverable_ok: false` 需人工复核），并核查 `worker.effective_sandbox` / `effective_sandbox_source`、`staged_changed_files`、`unexpected_changed_files`、`outside_repo_edits` 和 `host_verify_changed_files`。
3. **`host_verify`**：以宿主机独立重跑结果为准；若失败，带着确切失败输出续跑同一 `--slot`（默认自动 `resume` 复用缓存）。
4. **`last_message_truncated`**：若为 `true` 且确需查看被截断部分，调用：
   `node .../suhelm.mjs inspect <job_id> --section last_message --offset <next_offset>`
5. **审计模式强制分诊**：`audit` 逐项审查 `structured.findings`；`plan-review` 逐项审查 `structured.risks`、`structured.missing_prerequisites` 与 `structured.suggested_amendments`。若 `structured_truncated` 为真，直接读取 `artifacts.structured_file` 或调用 `inspect <job_id> --section structured`。主控必须对每项风险独立判断并标注：
   - **`Accept`**：确有实证与真实风险 → 派回 `dev` 修复或调整方案；
   - **`Downgrade`**：问题真实但严重度被夸大 → 降级记录，不阻断主线；
   - **`Reject`**：属于防御性官僚膨胀、风格挑刺或脱离前提的误报 → 明确写明反驳依据并驳回，**禁止盲从**。

### Step 4：返修续跑与会话卫生
- 同一仓库同任务返修，保持相同 `--cwd`、`--worker` 与 `--slot`（默认 `default`），脚本会自动续跑同一 `thread_id`（`codex-app-server` 走 `thread/resume`，`codex-exec` 走 `codex exec resume`）。`session_usage` 为线程累计用量，`turn_usage` 为本轮增量；
- 非匿名 `codex-app-server` 会话会自动写入 `source = "vscode"` 与侧边栏标题并归属到 Codex Desktop 对应项目（由于当前 Desktop 客户端使用私有子进程缓存侧边栏，外部新建会话可能需重启一次 Desktop 才能刷新显示；也可直接通过终态 JSON 中的 `takeover_command` 在终端接管）；
- 切换到完全无关的新主题时传 `--new-session`；
- 做独立盲审（不带实现期上下文偏见、不写入 Desktop 侧边栏）时传 `--mode audit --ephemeral`（不可同时传 `--session`）；
- 使用 `--worktree` 完成并终验通过后，合入分支并用 `node .../suhelm.mjs worktree remove <path> --cwd <repo>` 清理工作树。
