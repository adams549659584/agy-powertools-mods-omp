# agy-powertools-mods-omp

[中文说明](#安装与启用) | [English Guide](README_EN.md)

Agy Powertools 社区伴生子智能体适配器（Subagent Adapter v1），通过本机 OMP Coding Agent CLI（`omp --mode rpc`）将 OMP 接入 Powertools 子智能体面板与官方 MCP。

本项目参考 `agy-powertools-mods-pi` 的适配器结构编写，但按 OMP 的 RPC 协议与工具集实现：

- OMP 使用 `prompt_result` 与 `session_settled` 表示提示完成与会话静默，没有 Pi 的 `agent_settled` 帧。
- OMP 内置工具没有 `ls`，路径查找使用 `glob`，因此只读档位使用 `read,grep,glob`。
- 探测阶段通过 `get_available_models` 返回 provider 限定的模型标识（如 `magpie/group/deepseek-flash`），避免同名模型跨 provider 歧义。

## 前置条件

1. 已安装 Antigravity 2.33+ 与 Agy Powertools v2.20.0+（Node.js >= 22.13）。
2. 本机已在 `PATH` 中安装并配置好 OMP CLI（`omp --version` 可运行），也可通过环境变量 `OMP_CLI_BIN` 指定可执行文件路径或 `.mjs`/`.cjs`/`.js` 包装脚本路径。

> Windows 下 `OMP_CLI_BIN` 不能指向 `.cmd` / `.bat`，因为适配器使用 `shell: false` 启动子进程；请直接指向 `omp.exe` 或 `.mjs` 包装脚本。

## 安装与启用

1. 将本目录复制到与 `agy-powertools` 平级的插件目录：
   - macOS / Linux: `~/.gemini/config/plugins/agy-powertools-mods-omp/`
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-powertools-mods-omp\`
2. 重启 Antigravity。
3. 在 Antigravity 中打开 **Powertools -> 设置 -> 高级功能 -> 插件的插件**，点击 `agy-powertools-mods-omp` 卡片并手动开启 **「启用为子智能体后端」**。
4. 开启信任后，即可在子智能体模型选择器与官方 MCP 工具中使用 `mod:omp::default` 或探测到的 `mod:omp::<model>`。

## 四档权限隔离

适配器严格执行 Powertools 钳制后的 `permission` 参数：

- `read-only`：`--no-tools --tools read,grep,glob --no-extensions`（只读浏览与检索，禁用 MCP、LSP、扩展、自定义工具与记忆后端）
- `workspace-write`：`--no-tools --tools read,grep,glob,edit,write --no-extensions`（允许读写工作区文件，禁止执行命令）
- `workspace-exec`：`--no-tools --tools read,grep,glob,edit,write,bash --no-extensions`（开放内置 `bash`，仍禁用未审计扩展）
- `full-access`：`--tools read,grep,glob,edit,write,bash`（允许本机已安装的 OMP 扩展与 MCP 协同运行）

注意：以上权限档位基于 OMP 的工具白名单与任务 `cwd`，不是路径级文件系统沙箱；`workspace-exec` 与 `full-access` 可执行本机命令，`full-access` 还可能加载本机扩展，请按需授予。

## 运行时范围与安全边界披露

- **进程执行**：适配器自身不注册独立 MCP Server、Sidecar 或 Hook，也不向宿主注入任何 DOM / HTML；仅在用户显式启用并触发探测或子智能体任务时，由 Powertools 以 `shell: false` 按需拉起 `omp --mode rpc`。
- **本地路径读写范围**：
  - 仅读写本插件隔离数据目录 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp/sessions/`（`0700` 目录与 `0600` 会话映射文件，可通过 `AGY_OMP_SESSIONS_DIR` 覆盖）；开启 `ephemeral: true` 时传入 `--no-session`，零落盘。
  - 子进程在用户指定的任务 `cwd` 下运行，并由 `omp` CLI 按用户自身 `~/.omp/` 配置工作。
  - **绝不修改** `app.asar`、`~/.gemini/config/plugins/agy-powertools/` 本体文件，**绝不读取或导出** Powertools 系统钥匙串凭据或 OAuth Refresh Token。
- **网络访问范围**：适配器脚本自身零网络请求、无隐式远程下载或自动更新；运行任务时的外部网络请求完全由用户本机 `omp` CLI 发往用户自行配置的模型服务商。
- **无头防挂起策略**：遇到阻塞式 `extension_ui_request`（`select` / `confirm` / `input` / `editor` / `ask` / `form`）时立即回复 `cancelled: true`，发送 `abort` 并快速返回错误，绝不后台死锁挂起。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `OMP_CLI_BIN` | 覆盖 `omp` 可执行文件路径；支持可执行文件或 `.mjs`/`.cjs`/`.js` 包装脚本（由当前 Node 运行） |
| `AGY_OMP_SESSIONS_DIR` | 覆盖隔离会话数据目录，默认 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp/sessions/` |

## 完整卸载

1. 在 **Powertools -> 设置 -> 高级功能 -> 插件的插件** 中关闭 `agy-powertools-mods-omp` 的子智能体信任开关。
2. 删除插件目录与隔离会话数据目录即可完全清理，无需重装 Antigravity 或 Powertools：
   - macOS / Linux:
     ```bash
     rm -rf ~/.gemini/config/plugins/agy-powertools-mods-omp ~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp
     ```
   - Windows (PowerShell):
     ```powershell
     Remove-Item -Recurse -Force "$HOME\.gemini\config\plugins\agy-powertools-mods-omp", "$HOME\.gemini\antigravity\plugin_data\agy-powertools-mods-omp"
     ```

## 本地测试

```bash
npm test
```

测试使用假的 `omp` RPC 子进程验证探测、四档权限参数、流式事件、会话恢复、错误处理与阻塞 UI 取消，不会调用真实模型。

## 开源许可

[MIT License](LICENSE)
