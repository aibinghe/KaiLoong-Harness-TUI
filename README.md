# KaiLoong Harness (`kl`)

**KaiLoong Harness（启龙）** 是基于 [KaiLoongOs](https://github.com/aibinghe/KaiLoongOs) 构建的 TypeScript 终端编码工具（交互式 TUI 与命令行 CLI）。终端界面使用不依赖 Ink / React 的 TypeScript 行级差分渲染器，支持多语言 LSP 代码导航、OS 沙盒隔离（macOS Seatbelt / Linux `bwrap`）、Git Worktree 子代理隔离以及无头 JSON / NDJSON 输出模式。

---

## 安装

需本机已安装 **Node.js >= 22.12** 与 `npm`：

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/aibinghe/KaiLoong-Harness-TUI/main/install.sh | bash
```

**Windows (PowerShell)**：

```powershell
irm https://raw.githubusercontent.com/aibinghe/KaiLoong-Harness-TUI/main/install.ps1 | iex
```

安装完成后，在项目目录下运行 `kl` 启动交互式界面（首次运行会打开 API 配置向导）。可通过环境变量 `FLUXAGENT_BIN_DIR`、`FLUXAGENT_INSTALL_DIR`、`FLUXAGENT_VERSION` 指定安装路径或版本。macOS 和 Linux 的安装脚本支持 `--from-source`，将从源码构建并运行测试。

---

## 从源码构建

需安装 **Node.js >= 22.12**、`npm` 与 `ripgrep`（`rg`）。将 `KaiLoongOs` 与 `KaiLoong-Harness-TUI` 克隆在同一父目录下：

```bash
git clone https://github.com/aibinghe/KaiLoongOs.git
git clone https://github.com/aibinghe/KaiLoong-Harness-TUI.git

# 1. 构建 KaiLoongOs 包
cd KaiLoongOs
git checkout "$(node -p 'require("../KaiLoong-Harness-TUI/package.json").kaiLoongOsRevision')"
npm ci && npm run build

# 2. 构建并链接 KaiLoong Harness TUI / CLI
cd ../KaiLoong-Harness-TUI
npm ci
npm run build            # 打包产出 dist/cli.mjs
npm link                 # 或 ln -sf "$PWD/dist/cli.mjs" ~/.local/bin/kl

# 3. 启动 TUI
kl
```

开发与测试脚本：

```bash
npm run dev              # tsx 直接运行开发态 TUI
npm run build            # esbuild 构建 dist/cli.mjs
npm run type-check       # TypeScript 类型检查
npm test                 # 单元测试与视口 UI 测试
npm run smoke:pty        # PTY + xterm 冒烟测试
```

---

## 终端渲染与交互

### 1. 终端渲染
- **行级差分渲染（Row-level diff rendering）**：逐帧比较前后屏幕缓冲区，仅重绘发生变化的行，合并刷新频率上限约 30fps；支持 `OSC 11` 终端背景深浅色检测与 `OSC 8` 文件链接。
- **消息与工具块展示**：
  - 用户输入（`❯ `）与流式 Markdown 回复（`⏺ `）；
  - 文件增删改统计、语法着色 Diff 预览与 Shell 命令输出；
  - 思考过程（`∴`）与连续只读工具调用默认折叠摘要，可通过 `Ctrl+O` / `Ctrl+T` 或鼠标点击展开。

### 2. 快捷键与命令速查

| 操作 | 按键 / 命令 |
| :--- | :--- |
| 发送 / 换行 | `Enter` / `Ctrl+J`、`Shift+Enter` 或行尾 `\` |
| 光标、选区、撤销与历史 | 方向键、`Alt/Ctrl+←→` 跳词、`Shift+方向键` 选字、`Ctrl+Z` 撤销 / `Alt+Z` 重做；`↑↓` 浏览历史 |
| 视口滚动 / 回到最新 | `PageUp/PageDown`、鼠标滚轮 / `Ctrl+End`、`Esc` |
| 展开/收起工具或思考块 | `Ctrl+O` / `Ctrl+T` 或鼠标点击该块；`Alt+↑↓` 聚焦较早块 |
| 斜杠命令与 `@` 文件引用 | 输入 `/` 打开命令菜单；输入 `@` 检索并附加工作区文件 |
| 切换审批 | `Shift+Tab` 仅切换 `ask` 和 `agent`。完全访问需显式选择 `/permissions full` 或 `--approval full` |
| 工作区快捷 Shell | 以 `!` 开头直接执行命令并将输出附入下一轮上下文 |
| 代码与对话回退 | 空闲连按两次 `Esc` 或 `/rewind`（可同时回退代码与对话、仅回退代码或仅回退对话） |
| Vim 编辑模式 | `/vim` 开关（支持 Normal / Insert 常用动作） |
| 剪贴板粘贴 | `Ctrl+V` / `Alt+V` 粘贴截图、文件路径或折叠长文本片段（`Ctrl+G` 展开） |
| 文本选择与复制 | 鼠标拖拽选词（剥离代码块边框与 Diff 行号，写入系统剪贴板与 `OSC 52`）；`Ctrl+Y` 或 `/copy` 提取代码块 |
| 常用斜杠命令 | `/model`、`/effort`、`/subagents`、`/sandbox`、`/hooks`、`/mcp`、`/bashes`、`/diff`、`/context`、`/compact`、`/doctor`、`/statusline` |

---

## 工具与回退

默认编码会话有 6 个常驻工具。用 `read_file` 读取文本和图片，`edit_file` 的 `edits` 数组一次提交单文件多处修改，`write_file` 写完整文件，`run_command` 负责搜索、Git 和构建。`tool_search` 与 `call_tool` 负责查询和调用延迟工具。

10 个延迟工具包括 `apply_patch`、`code_navigation`、`read_tool_result`、`terminal`、`agent`、`tasks`、`web`、`memory`、`use_skill` 和 `ask_user`。实际可用项受权限、模式和连接配置限制。支持原生自定义补丁的 Responses 模型可直接获得补丁入口。

`/rewind` 选中一轮后，按 **Tab** 核对还原和删除清单。仅恢复对话会保留磁盘文件。恢复代码时逐一验证已记录的文件，缺少快照或版本链不连续时仅允许恢复对话，确认后遇到内容冲突则取消整次文件回退。

回退默认只改对话。仅简单的前台命令（printf、echo、cat 的字面量重定向）可记录输出路径，请核对清单。后台任务、未确认的命令改动、工作区外写入、外部服务操作与未记录的目录不参与恢复。每次捕获上限 128 个路径，单文件默认上限 16 MiB。文件回退核对内容和普通权限位，不恢复扩展属性。

打包时会重新构建内核并对解压后的独立包执行启动与 PTY 测试。发行清单记录实际源码摘要，正式发行要求内核与锁定版本一致。

## 无头 CLI 模式（`-p` / `--print`）

```bash
# 纯文本单次执行
kl -p "排查当前仓库构建报错原因"

# 管道输入 + 自动审批执行
cat build.log | kl -p "定位报错根因并修复" --approval full

# 单行 JSON 输出（包含 token 用量与轮次统计）
kl -p "运行测试并汇总结果" --approval full --output-format json

# NDJSON 事件流输出（system/init、thinking_delta、assistant_delta、tool_call、tool_result、turn_complete、result）
kl -p "重构模块并验证" --approval full --output-format stream-json --max-turns 50

# 按 JSON Schema 校验输出格式
kl -p "列出仓库入口模块" --output-format json --json-schema '{"type":"object","required":["entrypoints"],"properties":{"entrypoints":{"type":"array","items":{"type":"string"}}}}'
```

其他 CLI 参数：`--model <id>`、`--system-prompt <text>`、`--allowed-tools <list>`、`--disallowed-tools <list>`、`-c`（继续本目录最近会话）、`-r <sessionId>`（恢复指定会话）。

---

## 数据存储与凭据

- 默认数据目录为 `~/.fluxagent/terminal`（可通过 `FLUXAGENT_TUI_DATA_DIR` 覆盖）。会话使用实例租约锁避免多终端并发写入同一会话，事件流写入本地日志后可通过 `kl -c` 或 `/resume` 恢复。
- API 密钥保存在本机配置文件中，仅发送至用户配置的模型服务端点。

## 开源许可

[Apache-2.0](LICENSE)。底层运行时包由 MIT 许可的 [aibinghe/KaiLoongOs](https://github.com/aibinghe/KaiLoongOs) 提供。
