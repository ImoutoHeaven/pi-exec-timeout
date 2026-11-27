# Pi Shell Timeout

Controls whether Pi's `bash` and `powershell` tools are active and enforces per-tool execution timeouts (default `240` seconds), including calls from `codemode` scripts.

## Requirements and Quickstart

Requires `@earendil-works/pi-coding-agent` `>=1.5.2 <2.0.0` (tested on Pi `1.6.1`). Pi's `powershell` tool runs on Windows.

Install into user settings (or pass `-l` for project settings):

```sh
pi install .
```

## Command and Configuration

Configure temporary session state with `/shell-timeout` and persist it to `PI_CODING_AGENT_DIR/pi-bash-timeout.json` (default `~/.pi/agent/pi-bash-timeout.json`, resolved via Pi's `getAgentDir()`) with `/shell-timeout remember`:

```text
/shell-timeout
/shell-timeout status
/shell-timeout bash <on|off>
/shell-timeout powershell <on|off>
/shell-timeout <bash|powershell> timeout <seconds>
/shell-timeout timeout <seconds>
/shell-timeout remember
/shell-timeout reset
```

- **Temporary vs persistent**: Subcommands (`on`, `off`, `timeout`) update the current runtime immediately without writing disk config. `/shell-timeout remember` atomically saves the current settings to disk; `/shell-timeout reset` discards unsaved changes and reloads from disk.
- **Defaults**: When no config file exists, `bash` is enabled (`240` seconds) and `powershell` is disabled (`240` seconds).
- **Config schema**:

```json
{
  "bash": { "enabled": true, "timeout": 240 },
  "powershell": { "enabled": false, "timeout": 240 }
}
```

## Constraints

- **Validation**: `timeout` must be a finite number `> 0` and `<= 2147483.647` (decimals allowed); `enabled` must be a boolean. Unknown keys are rejected.
- **Fail-closed**: Invalid disk config blocks `bash`, `powershell`, `/shell-timeout` setters, and `remember` with a configuration error until the file is fixed and reloaded (`/shell-timeout reset` or `/reload`), while leaving other tools unaffected. Disabled tools are deactivated from Pi's active tool list and `codemode`, and blocked on direct `tool_call` dispatch.
- **Execution scope**: Enforces configured timeouts across direct calls, `codemode` (`tools.bash()` / `tools.powershell()`), and `ctx.executeTool()`, overwriting missing, `null`, shorter, or longer `timeout` values.
- **CLI tool filters**: Enabling a tool respects registry exclusions from `--no-tools`, `--exclude-tools`, and plain `--tools` allowlists; tools that remain in the session registry (such as under `--no-builtin-tools` or `--tools -name` modifiers) follow the configured state.
- **History invariance**: Mutates only Pi's cloned execution input; assistant arguments and saved session history stay unchanged.
- **Boundaries**: Interactive `!` commands, `pi.exec()`, other tools, and `codemode` `timeout_ms` deadlines use their own timeouts. A later `tool_call` handler can override the timeout.

## Testing

```sh
npm run test:docker
```

Requires Docker and network access. The script runs tests and `tsc --noEmit` on Pi `1.6.1` in a temporary container with source mounted read-only; host dependencies stay unchanged.
