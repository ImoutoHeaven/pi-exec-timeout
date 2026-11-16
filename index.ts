import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const COMMAND_NAME = "shell-timeout";
export const CONFIG_FILE_NAME = "pi-bash-timeout.json";
export const DEFAULT_TIMEOUT_SECONDS = 240;
export const MAX_TIMEOUT_SECONDS = 2_147_483.647;

export type ShellToolName = "bash" | "powershell";

export interface ShellToolConfig {
  enabled: boolean;
  timeout: number;
}

export type ShellTimeoutConfig = Record<ShellToolName, ShellToolConfig>;

interface DiskConfigState {
  config: ShellTimeoutConfig | null;
  exists: boolean;
  error: string | null;
}

const SHELL_TOOLS: readonly ShellToolName[] = ["bash", "powershell"];
const USAGE = `Usage: /${COMMAND_NAME} [status | <bash|powershell> <on|off|timeout <sec>> | timeout <sec> | remember | reset]`;

function createDefaultConfig(): ShellTimeoutConfig {
  return {
    bash: { enabled: true, timeout: DEFAULT_TIMEOUT_SECONDS },
    powershell: { enabled: false, timeout: DEFAULT_TIMEOUT_SECONDS },
  };
}

function cloneConfig(config: ShellTimeoutConfig): ShellTimeoutConfig {
  return {
    bash: { ...config.bash },
    powershell: { ...config.powershell },
  };
}

function configsEqual(a: ShellTimeoutConfig, b: ShellTimeoutConfig): boolean {
  return (
    a.bash.enabled === b.bash.enabled &&
    a.bash.timeout === b.bash.timeout &&
    a.powershell.enabled === b.powershell.enabled &&
    a.powershell.timeout === b.powershell.timeout
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_TIMEOUT_SECONDS;
}

function parseTimeoutArg(raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return isValidTimeout(parsed) ? parsed : undefined;
}

function parseToolConfig(raw: unknown, tool: ShellToolName, defaults: ShellToolConfig, configPath: string): ShellToolConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${configPath}: "${tool}" must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "timeout") {
      throw new Error(`Invalid ${configPath}: unknown key "${tool}.${key}"`);
    }
  }
  const enabled = raw.enabled === undefined ? defaults.enabled : raw.enabled;
  if (typeof enabled !== "boolean") {
    throw new Error(`Invalid ${configPath}: "${tool}.enabled" must be a boolean`);
  }
  const timeout = raw.timeout === undefined ? defaults.timeout : raw.timeout;
  if (!isValidTimeout(timeout)) {
    throw new Error(`Invalid ${configPath}: "${tool}.timeout" must be a finite number > 0 and <= ${MAX_TIMEOUT_SECONDS}`);
  }
  return { enabled, timeout };
}

function loadDiskConfig(configPath: string): DiskConfigState {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: createDefaultConfig(), exists: false, error: null };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { config: null, exists: true, error: `Failed to read ${configPath}: ${message}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { config: null, exists: true, error: `Invalid JSON in ${configPath}: ${message}` };
  }

  if (!isPlainObject(parsed)) {
    return { config: null, exists: true, error: `Invalid ${configPath}: root must be a JSON object` };
  }

  for (const key of Object.keys(parsed)) {
    if (key !== "bash" && key !== "powershell") {
      return { config: null, exists: true, error: `Invalid ${configPath}: unknown key "${key}"` };
    }
  }

  try {
    const defaults = createDefaultConfig();
    return {
      config: {
        bash: parsed.bash === undefined ? defaults.bash : parseToolConfig(parsed.bash, "bash", defaults.bash, configPath),
        powershell:
          parsed.powershell === undefined
            ? defaults.powershell
            : parseToolConfig(parsed.powershell, "powershell", defaults.powershell, configPath),
      },
      exists: true,
      error: null,
    };
  } catch (err) {
    return { config: null, exists: true, error: err instanceof Error ? err.message : String(err) };
  }
}

function writeDiskConfig(configPath: string, config: ShellTimeoutConfig): void {
  const dir = dirname(configPath);
  const tempPath = join(dir, `.${CONFIG_FILE_NAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    renameSync(tempPath, configPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function formatStatus(config: ShellTimeoutConfig, configPath: string, hasTemporaryChanges: boolean, exists: boolean): string {
  const tag = hasTemporaryChanges ? "unsaved" : exists ? "saved" : "default";
  return (
    `bash: ${config.bash.enabled ? "on" : "off"} (${config.bash.timeout}s) | ` +
    `powershell: ${config.powershell.enabled ? "on" : "off"} (${config.powershell.timeout}s) [${tag}] (${configPath})`
  );
}

export default function shellTimeout(pi: ExtensionAPI) {
  const configPath = join(getAgentDir(), CONFIG_FILE_NAME);
  let persisted = loadDiskConfig(configPath);
  let current: ShellTimeoutConfig | null = persisted.config ? cloneConfig(persisted.config) : null;
  let hasTemporaryChanges = false;

  const syncActiveTools = () => {
    if (!current) return;
    const active = pi.getActiveTools();
    const available = new Set(pi.getAllTools().map((tool) => tool.name));
    const next = active.filter((name) => {
      if (name === "bash") return current!.bash.enabled;
      if (name === "powershell") return current!.powershell.enabled;
      return true;
    });
    for (const name of SHELL_TOOLS) {
      if (current[name].enabled && available.has(name) && !next.includes(name)) {
        next.push(name);
      }
    }
    if (next.length !== active.length || next.some((name, index) => name !== active[index])) {
      pi.setActiveTools(next);
    }
  };

  const requireValidConfig = (ctx: ExtensionContext): ShellTimeoutConfig | null => {
    if (!current) {
      ctx.ui.notify(
        `${persisted.error ?? `Invalid configuration in ${configPath}`}. Fix ${configPath} and run /${COMMAND_NAME} reset.`,
        "error",
      );
      return null;
    }
    return current;
  };

  const updateTemporaryFlag = () => {
    hasTemporaryChanges = current !== null && (persisted.config === null || !configsEqual(current, persisted.config));
  };

  const notifyStatus = (ctx: ExtensionContext, prefix?: string) => {
    if (!current) {
      ctx.ui.notify(persisted.error ?? `Invalid configuration in ${configPath}`, "error");
      return;
    }
    const status = formatStatus(current, configPath, hasTemporaryChanges, persisted.exists);
    ctx.ui.notify(prefix ? `${prefix}. ${status}` : status, "info");
  };

  pi.on("session_start", () => {
    if (!hasTemporaryChanges) {
      persisted = loadDiskConfig(configPath);
      current = persisted.config ? cloneConfig(persisted.config) : null;
    }
    syncActiveTools();
  });

  pi.on("session_tree", () => {
    syncActiveTools();
  });

  pi.on("before_agent_start", () => {
    syncActiveTools();
  });

  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    if (!current) {
      throw new Error(persisted.error ?? `Invalid configuration in ${configPath}`);
    }
    const toolConfig = current[event.toolName];
    if (!toolConfig.enabled) {
      return { block: true, reason: `${event.toolName} is disabled by /${COMMAND_NAME}` };
    }
    // Pi passes a validated copy, so the model's original arguments stay unchanged.
    event.input.timeout = toolConfig.timeout;
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Configure bash/powershell registration and forced execution timeouts",
    getArgumentCompletions: (prefix: string) => {
      const parts = prefix.split(/\s+/);
      if (parts.length <= 1) {
        const word = parts[0] ?? "";
        const items = [
          { value: "status", label: "status", description: "Show current settings" },
          { value: "bash", label: "bash", description: "Configure bash tool" },
          { value: "powershell", label: "powershell", description: "Configure powershell tool" },
          { value: "timeout", label: "timeout", description: "Set timeout for both shells (seconds)" },
          { value: "remember", label: "remember", description: "Persist current settings to config" },
          { value: "reset", label: "reset", description: "Reload settings from config" },
        ].filter((item) => item.value.startsWith(word));
        return items.length > 0 ? items : null;
      }
      if (parts.length === 2 && (parts[0] === "bash" || parts[0] === "powershell")) {
        const tool = parts[0];
        const word = parts[1] ?? "";
        const items = [
          { value: `${tool} on`, label: "on", description: `Enable ${tool}` },
          { value: `${tool} off`, label: "off", description: `Disable ${tool}` },
          { value: `${tool} timeout`, label: "timeout", description: `Set ${tool} timeout (seconds)` },
        ].filter((item) => item.label.startsWith(word));
        return items.length > 0 ? items : null;
      }
      return null;
    },
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === "status")) {
        notifyStatus(ctx);
        return;
      }

      if (tokens.length === 1 && tokens[0] === "reset") {
        persisted = loadDiskConfig(configPath);
        current = persisted.config ? cloneConfig(persisted.config) : null;
        hasTemporaryChanges = false;
        syncActiveTools();
        notifyStatus(ctx, current ? "Reloaded config" : undefined);
        return;
      }

      if (tokens.length === 1 && tokens[0] === "remember") {
        const activeConfig = requireValidConfig(ctx);
        if (!activeConfig) return;
        try {
          writeDiskConfig(configPath, activeConfig);
          persisted = { config: cloneConfig(activeConfig), exists: true, error: null };
          hasTemporaryChanges = false;
          notifyStatus(ctx, "Saved to config");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.ui.notify(`Failed to write ${configPath}: ${message}`, "error");
        }
        return;
      }

      if (tokens.length === 2 && tokens[0] === "timeout") {
        const activeConfig = requireValidConfig(ctx);
        if (!activeConfig) return;
        const timeout = parseTimeoutArg(tokens[1]);
        if (timeout === undefined) {
          ctx.ui.notify(`Timeout must be a finite number > 0 and <= ${MAX_TIMEOUT_SECONDS} (seconds)`, "error");
          return;
        }
        activeConfig.bash.timeout = timeout;
        activeConfig.powershell.timeout = timeout;
        updateTemporaryFlag();
        notifyStatus(ctx, `Temporary timeout set to ${timeout}s for both shells`);
        return;
      }

      const target = tokens[0];
      if (target === "bash" || target === "powershell") {
        if (tokens.length === 2 && (tokens[1] === "on" || tokens[1] === "off")) {
          const activeConfig = requireValidConfig(ctx);
          if (!activeConfig) return;
          const enabled = tokens[1] === "on";
          activeConfig[target].enabled = enabled;
          updateTemporaryFlag();
          syncActiveTools();

          if (enabled && !pi.getAllTools().some((tool) => tool.name === target)) {
            ctx.ui.notify(`${target} enabled temporarily, but CLI tool filters exclude it in this session`, "warning");
            return;
          }
          if (enabled && target === "powershell" && process.platform !== "win32") {
            ctx.ui.notify(`${target} enabled temporarily (note: Pi's powershell tool requires Windows at runtime)`, "warning");
            return;
          }
          notifyStatus(ctx, `${target} ${enabled ? "enabled" : "disabled"} temporarily`);
          return;
        }

        if (tokens.length === 3 && tokens[1] === "timeout") {
          const activeConfig = requireValidConfig(ctx);
          if (!activeConfig) return;
          const timeout = parseTimeoutArg(tokens[2]);
          if (timeout === undefined) {
            ctx.ui.notify(`Timeout must be a finite number > 0 and <= ${MAX_TIMEOUT_SECONDS} (seconds)`, "error");
            return;
          }
          activeConfig[target].timeout = timeout;
          updateTemporaryFlag();
          notifyStatus(ctx, `${target} temporary timeout set to ${timeout}s`);
          return;
        }
      }

      ctx.ui.notify(USAGE, "warning");
    },
  });
}
