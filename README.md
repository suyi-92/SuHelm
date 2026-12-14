# SuHelm

**让主控 AI 握稳方向盘，把脏活重活与对抗审查交给本机 Codex（及未来的 Claude / Antigravity CLI）在后台跑完并自动汇报。**

`Node.js 零依赖` · `Windows / macOS / Linux` · `零轮询自动回调` · `原生进入 Codex Desktop 侧边栏` · `多模型驱动架构`

```text
你 ──► 主 AI（规划 / 派活 / 分诊 / 终验）
           │
           ▼  SuHelm（Git 越界审计 · 宿主复验 · 熔断 · 会话复用）
     本机执行 Worker（当前支持 Codex app-server / exec，架构已预留 Claude / agy / Gemini 驱动）
           │
           ▼  后台跑完自动回调（无需盯屏、不用来回复制粘贴）
       返回精简结果 + 真实测试输出 + turn.patch
```

---

## 一分钟安装

> **前置条件**：本机已安装 **Node.js ≥ 20**、**Git**，以及已登录可用的官方 **OpenAI Codex CLI** 或 **Codex Desktop**（无需 `npm install`）。

### 推荐方式：直接复制下面这段话发给你的 AI Agent 自动安装

把下面整段话发给 Antigravity（或支持 Skill 的 AI 助手），它会自动帮你装好并完成体检：

```text
帮我安装 SuHelm 技能：
1. 将仓库 https://github.com/suyi-92/SuHelm.git（若用 SSH 则 git@github.com:suyi-92/SuHelm.git）克隆到全局技能目录 ~/.gemini/config/skills/SuHelm；
2. 运行 node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs doctor 检查本机 Codex CLI / Desktop 环境；
3. 把检测结果（识别到的二进制版本、默认后端、是否就绪）直接告诉我。
```

### 手动安装（2 行命令）

**Windows (PowerShell)**：
```powershell
git clone https://github.com/suyi-92/SuHelm.git "$HOME\.gemini\config\skills\SuHelm"
node "$HOME\.gemini\config\skills\SuHelm\scripts\suhelm.mjs" doctor
```

**macOS / Linux**：
```bash
git clone https://github.com/suyi-92/SuHelm.git ~/.gemini/config/skills/SuHelm
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs doctor
```

看到 `"ok": true` 且 `worker.selected` 识别到了本机 Codex，就装好了。日常更新只需在技能目录执行 `git pull --ff-only`。

---

## 平时怎么用

装好之后你**几乎不需要手敲命令**，直接像平时一样跟主 AI 说话就行：

- **写代码 / 重构 / 修 Bug**
  > 「把这个模块重构一下并补齐单元测试，交给 Codex 实现。」
  主 AI 会写好任务契约派给 Codex 后台执行，跑完后自动用你本机的真实环境重跑测试，并核对有没有越界改文件。
- **让 Codex 挑刺 / 做架构评审**
  > 「让 Codex 只读审计这批改动，看看有没有隐藏 Bug。」
  > 「动工前先把方案发给 Codex 做一次 plan-review。」
  自动锁定严格只读模式并输出 P0 / P1 / P2 结构化清单，由主 AI 逐条甄别哪些真要改、哪些属于过度挑刺。
- **接着修 / 开新话题 / 匿名盲审**
  > 「按刚才接受的 3 条意见继续让 Codex 修。」（自动复用上次会话，高缓存命中、省 Token）
  > 「新开一个会话来做另一个需求。」 / 「匿名盲审这段代码，不进侧边栏。」
- **随时微调工具与强度 / 旁路盯盘**
  > 「用 Desktop 版 Codex、`max` 强度，标题叫『修复导出内存泄漏』。」
  > 「开个隔离 worktree 改，别动我当前工作区。」
  任务在后台跑时，如果你想看实时进度（执行命令、改了哪些文件、内部子代理在干嘛），在终端跑一句：
  ```bash
  node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --bell
  ```

---

## 为什么好用

1. **零轮询自动回调**：借助 Antigravity 原生后台任务机制，派单后主对话无需循环等待；执行结束自动把精简结果带回主控，思维链与冗长日志留在磁盘不撑爆上下文。
2. **双保险验收，不信口头报绿**：用原生 Git 同时盯紧工作区和暂存区（连同状态暂存改动 `MM → MM` 也能抓出来）；写任务完成后由宿主机独立重跑验收命令，只读模式一旦发生任何文件改动直接失败拦截。
3. **默认出现在 Codex Desktop 侧边栏**：默认走官方 `codex app-server` 协议并自动提取干净标题，跑完后可在 Codex Desktop 对应项目里直接看到并点击接管；也可一键切回更轻量的 `--backend exec`。
4. **完整保留内部子代理与多机便携**：不屏蔽用户的 `~/.codex/config.toml`，Codex 依然可以原生调度内部子代理；所有本机日志、会话与偏好独立存放在 `~/.suhelm/`，换电脑同步技能目录互不干扰。
5. **清晰的安全边界与多模型底座**：绝不自动读取 `~/.codex/auth.json` 等认证文件，`turn.patch` 自动跳过常见敏感凭证文件名；底层已抽象出统一 `Worker Driver` 驱动层与防递归深度守卫，为后续接入 **Claude Code**、**Antigravity CLI (`agy`)** 与 **Gemini CLI** 做好了平滑扩展准备。

---

## 进阶参考（按需展开）

<details>
<summary>常用 CLI 命令速查（体检 / 监控 / 配置 / 会话 / 工作树 / 清理）</summary>

```bash
# 环境体检
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs doctor

# 实时监控当前任务（跑完响铃）
node ~/.gemini/config/skills/SuHelm/scripts/watch.mjs --bell

# 预演检查（仅解析驱动、参数与 Prompt，不创建目录/锁/工作树，不启动模型）
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs run --dry-run --mode audit --prompt "检查核心模块"

# 固化本机默认配置（保存在 ~/.suhelm/config.json，不污染技能仓库）
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config init
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set defaultWorker codex-app-server
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set binarySource desktop
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs config set modeDefaults.research.effort high

# 分页查看历史任务完整输出 / 管理会话绑定 / 清理隔离 worktree 与旧日志
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs inspect <job_id> --section last_message --offset 0
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs sessions
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs worktree list
node ~/.gemini/config/skills/SuHelm/scripts/suhelm.mjs gc --keep 30 --days 14
```

> 兼容提示：历史入口 `scripts/codex-run.mjs` 与 `--backend app-server|exec` 参数仍完整保留。

</details>

<details>
<summary>配置优先级、环境变量与本地目录说明</summary>

优先级：`命令行参数` > `环境变量` > `~/.suhelm/config.json`（`modeDefaults.<mode>` → 全局默认）> `~/.codex/config.toml`。

常用环境变量（均兼容旧的 `CODEX_ORCH_*` 前缀）：
- `SUHELM_HOME`：自定义状态、日志与配置文件目录（默认 `~/.suhelm`）
- `SUHELM_WORKER`：默认驱动（`codex-app-server` 或 `codex-exec`）
- `SUHELM_BACKEND`：Codex 后端别名（`app-server` 或 `exec`）
- `SUHELM_BINARY_SOURCE`：二进制来源（`auto` / `desktop` / `cli`）
- `SUHELM_CODEX_BIN`：显式指定可执行文件路径
- `SUHELM_MODEL` / `SUHELM_EFFORT` / `SUHELM_WRITE_SANDBOX`
- `SUHELM_VERIFY_TIMEOUT_SECONDS`：宿主机验收命令超时秒数（`0` 表示不限时）
- `SUHELM_MAX_DEPTH`：多模型互相调用时的最大递归深度（默认 `2`，防死循环）

**关于 Codex Desktop 侧边栏刷新**：非匿名 `codex-app-server` 任务会自动写入桌面端可见来源与标题；由于当前版本 Codex Desktop 客户端通过私有子进程维护内存侧边栏缓存，外部新建的会话通常需要重启一次 Desktop 客户端才会在列表里刷新出来，任务执行期间建议直接用 `watch.mjs` 查看实时进度。

**分享产物提醒**：`turn.patch` 会跳过常见敏感凭证文件名，但运行日志与命令输出可能包含项目路径或终端回显，对外分享前请先核对内容。

</details>

<details>
<summary>项目结构、驱动架构与本地回归测试</summary>

```text
SuHelm/
├── SKILL.md                      # Antigravity 技能规范与主控协作 SOP
├── README.md                     # 项目说明
├── config.example.json           # 单机配置模板
├── schemas/                      # audit / plan-review 结构化输出 JSON Schema
├── scripts/
│   ├── suhelm.mjs                # 主控入口与通用编排生命周期
│   ├── codex-run.mjs             # 兼容旧入口（转发至 suhelm.mjs）
│   ├── platform.mjs              # 跨平台进程启动、Windows shim 展开、进程树回收与宿主复验
│   ├── format-utils.mjs          # 原子持久化、文件锁与崩溃恢复、Markdown 安全截断分页
│   ├── git-audit.mjs             # Git 双基线越界审计、turn.patch 与隔离 worktree 管理
│   ├── watch.mjs                 # 旁路终端实时监控
│   └── drivers/
│       ├── index.mjs             # Worker Driver 注册表与路由
│       ├── codex-common.mjs      # Codex 二进制探测、TOML 读取与错误分类
│       ├── codex-app-server.mjs  # 官方 codex app-server JSON-RPC 驱动
│       └── codex-exec.mjs        # 官方 codex exec / resume 驱动
└── tests/                        # 基于 node:test 的零依赖回归测试套件
```

**多模型演进路线**：
- **Phase 1（已完成）**：将编排内核与 Worker 协议解耦为统一 `drivers/` 接口，会话键按 `(repo, provider, slot)` 隔离，补齐只读零改动后置断言与 `SUHELM_DEPTH` 防递归守卫。
- **Phase 2（规划中）**：新增 `claude-cli`、`agy-cli`（支持 Codex 反向调度 Antigravity）、`gemini-cli` 驱动，并提供 Codex / Claude Code 主控侧的精简 Host Skill 入口。

**运行本地测试**（离线隔离执行，不消耗模型额度）：
```bash
node --test tests/*.test.mjs
```

</details>
