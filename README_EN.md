# agy-powertools-mods-omp

[Chinese Guide](README.md) | English

Agy Powertools community companion subagent adapter (Subagent Adapter v1) that bridges the local OMP Coding Agent CLI (`omp --mode rpc`) into Powertools Subagents and official MCP.

Modeled after `agy-powertools-mods-pi`, but implemented for OMP's RPC protocol and tool set:

- OMP reports prompt completion and session quiescence with `prompt_result` and `session_settled`; it has no Pi `agent_settled` frame.
- OMP has no `ls` built-in tool; path lookup uses `glob`, so the read-only tier uses `read,grep,glob`.
- Probe returns provider-qualified model slugs (for example `magpie/group/deepseek-flash`) from `get_available_models` to avoid cross-provider ID ambiguity.

## Prerequisites

1. Antigravity 2.33+ and Agy Powertools v2.20.0+ (Node.js >= 22.13).
2. OMP CLI installed in `PATH` and configured locally (`omp --version` works), or point `OMP_CLI_BIN` at the executable or a `.mjs`/`.cjs`/`.js` wrapper.

> On Windows, `OMP_CLI_BIN` cannot be a `.cmd` / `.bat` shim because the adapter spawns children with `shell: false`; point it at `omp.exe` or a `.mjs` wrapper.

## Install and Enable

1. Copy this directory next to `agy-powertools`:
   - macOS / Linux: `~/.gemini/config/plugins/agy-powertools-mods-omp/`
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-powertools-mods-omp\`
2. Restart Antigravity.
3. Open **Powertools -> Settings -> Advanced -> Plugins for Plugins**, click the `agy-powertools-mods-omp` card, and manually enable **"Enable as subagent backend"**.
4. Once trusted, use `mod:omp::default` or a probed `mod:omp::<model>` in the subagent model picker and official MCP tools.

## Permission Tiers

The adapter enforces the permission value clamped by Powertools:

- `read-only`: `--no-tools --tools read,grep,glob --no-extensions` (read-only browsing and search; no MCP, LSP, extensions, custom tools, or memory backend)
- `workspace-write`: `--no-tools --tools read,grep,glob,edit,write --no-extensions` (workspace file edits, no command execution)
- `workspace-exec`: `--no-tools --tools read,grep,glob,edit,write,bash --no-extensions` (adds built-in `bash`, extensions still disabled)
- `full-access`: `--tools read,grep,glob,edit,write,bash` (allows locally installed OMP extensions and MCP to run)

These tiers are tool allowlists plus the task `cwd`, not a path-level filesystem sandbox. `workspace-exec` and `full-access` can run local commands, and `full-access` may load local extensions.

## Runtime Scope and Security Boundaries

- **Process execution**: the adapter registers no MCP server, sidecar, or hook and injects no DOM / HTML. Only after explicit user trust, Powertools spawns `omp --mode rpc` on demand with `shell: false`.
- **Local file access**:
  - Reads and writes only its isolated data directory `~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp/sessions/` (`0700` directory, `0600` session metadata; override with `AGY_OMP_SESSIONS_DIR`). With `ephemeral: true`, passes `--no-session` and writes nothing.
  - The child runs in the user-specified task `cwd` using the user's own `~/.omp/` configuration.
  - **Never modifies** `app.asar` or `~/.gemini/config/plugins/agy-powertools/`, and **never reads or exports** Powertools OS keyring secrets or OAuth Refresh Tokens.
- **Network access**: the adapter script makes no network requests and has no hidden downloads or auto-updates; task-time network requests come solely from the local `omp` CLI to the model providers the user configured.
- **Headless anti-hang**: blocking `extension_ui_request` methods (`select` / `confirm` / `input` / `editor` / `ask` / `form`) are answered with `cancelled: true`, followed by `abort` and a fast error return.

## Environment Variables

| Variable | Description |
| --- | --- |
| `OMP_CLI_BIN` | Override the `omp` executable path; accepts an executable or a `.mjs`/`.cjs`/`.js` wrapper run by the current Node |
| `AGY_OMP_SESSIONS_DIR` | Override the isolated sessions directory (default `~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp/sessions/`) |

## Uninstall

1. Disable the `agy-powertools-mods-omp` subagent trust toggle in **Powertools -> Settings -> Advanced -> Plugins for Plugins**.
2. Remove the plugin directory and isolated session data directory:
   - macOS / Linux:
     ```bash
     rm -rf ~/.gemini/config/plugins/agy-powertools-mods-omp ~/.gemini/antigravity/plugin_data/agy-powertools-mods-omp
     ```
   - Windows (PowerShell):
     ```powershell
     Remove-Item -Recurse -Force "$HOME\.gemini\config\plugins\agy-powertools-mods-omp", "$HOME\.gemini\antigravity\plugin_data\agy-powertools-mods-omp"
     ```

## Local Tests

```bash
npm test
```

Tests use a fake `omp` RPC child process to verify probe, permission arguments, streaming events, session resume, error handling, and blocking UI cancellation without calling a real model.

## License

[MIT License](LICENSE)
