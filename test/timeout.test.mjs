import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import shellTimeout, { COMMAND_NAME, CONFIG_FILE_NAME } from "../index.ts";

function setup({
  configText,
  activeTools = ["read", "bash", "edit", "write", "codemode"],
  allTools = ["read", "bash", "powershell", "edit", "write", "codemode"],
} = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-bash-timeout-unit-"));
  const configPath = join(agentDir, CONFIG_FILE_NAME);
  if (configText !== undefined) {
    writeFileSync(configPath, configText, "utf8");
  }

  let currentActive = [...activeTools];
  const handlers = new Map();
  let registeredCommand;

  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    shellTimeout({
      on: (event, handler) => {
        handlers.set(event, handler);
      },
      registerCommand: (name, options) => {
        assert.equal(name, COMMAND_NAME);
        registeredCommand = options;
      },
      getActiveTools: () => [...currentActive],
      getAllTools: () => allTools.map((name) => ({ name })),
      setActiveTools: (names) => {
        const allowed = new Set(allTools);
        currentActive = names.filter((name) => allowed.has(name));
      },
    });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }

  assert.equal(typeof handlers.get("tool_call"), "function");
  assert.equal(typeof handlers.get("session_start"), "function");
  assert.equal(typeof handlers.get("session_tree"), "function");
  assert.equal(typeof handlers.get("before_agent_start"), "function");
  assert.ok(registeredCommand);

  const notifications = [];
  const ctx = {
    ui: {
      notify: (message, type = "info") => notifications.push({ message, type }),
    },
  };

  return {
    agentDir,
    configPath,
    notifications,
    getActiveTools: () => [...currentActive],
    setActiveToolsDirectly: (names) => {
      currentActive = [...names];
    },
    emit: async (eventName, event = {}) => await handlers.get(eventName)(event, ctx),
    runCommand: (args = "") => registeredCommand.handler(args, ctx),
    complete: (prefix) => registeredCommand.getArgumentCompletions(prefix),
    cleanup: () => rmSync(agentDir, { recursive: true, force: true }),
  };
}

test("default config enables bash at 240s, disables powershell, and leaves unrelated tools untouched", async () => {
  const h = setup({ activeTools: ["read", "bash", "powershell", "edit", "write", "codemode"] });
  try {
    await h.emit("session_start");
    assert.deepEqual(h.getActiveTools(), ["read", "bash", "edit", "write", "codemode"]);

    for (const input of [
      { command: "echo ok" },
      { command: "echo ok", timeout: null },
      { command: "echo ok", timeout: 1 },
      { command: "echo ok", timeout: 900 },
    ]) {
      const result = await h.emit("tool_call", { toolName: "bash", input });
      assert.equal(result, undefined);
      assert.deepEqual(input, { command: "echo ok", timeout: 240 });
    }

    const psResult = await h.emit("tool_call", { toolName: "powershell", input: { command: "echo ok" } });
    assert.equal(psResult?.block, true);

    const other = { command: "echo ok", timeout: 17, extra: "keep" };
    for (const toolName of ["read", "codemode", "mcp__fastexec__exec", "my_bash"]) {
      const result = await h.emit("tool_call", { toolName, input: other });
      assert.equal(result, undefined);
      assert.deepEqual(other, { command: "echo ok", timeout: 17, extra: "keep" });
    }
  } finally {
    h.cleanup();
  }
});

test("disk config controls per-tool registration, timeouts, session_tree sync, and respects CLI allowlist", async () => {
  const h = setup({
    configText: JSON.stringify({
      bash: { enabled: false, timeout: 0.25 },
      powershell: { enabled: true, timeout: 2_147_483.647 },
    }),
    activeTools: ["read", "bash", "edit"],
    allTools: ["read", "bash", "powershell", "edit"],
  });
  try {
    await h.emit("session_start");
    assert.deepEqual(h.getActiveTools(), ["read", "edit", "powershell"]);

    h.setActiveToolsDirectly(["read", "bash", "edit"]);
    await h.emit("session_tree");
    assert.deepEqual(h.getActiveTools(), ["read", "edit", "powershell"]);

    const bashResult = await h.emit("tool_call", { toolName: "bash", input: { command: "echo ok" } });
    assert.equal(bashResult?.block, true);

    const psInput = { command: "Write-Output ok", timeout: 5 };
    await h.emit("tool_call", { toolName: "powershell", input: psInput });
    assert.deepEqual(psInput, { command: "Write-Output ok", timeout: 2_147_483.647 });
  } finally {
    h.cleanup();
  }

  const excluded = setup({
    configText: JSON.stringify({ bash: { enabled: true, timeout: 60 }, powershell: { enabled: true, timeout: 60 } }),
    activeTools: ["read"],
    allTools: ["read"],
  });
  try {
    await excluded.emit("session_start");
    assert.deepEqual(excluded.getActiveTools(), ["read"]);
  } finally {
    excluded.cleanup();
  }
});

test("invalid disk config fails closed across tool_call and all command setters until reset with valid file", async () => {
  const invalidPayloads = [
    "{not json",
    "[]",
    JSON.stringify({ extra: true }),
    JSON.stringify({ bash: "bad" }),
    JSON.stringify({ bash: { unknown: 1 } }),
    JSON.stringify({ bash: { enabled: "yes" } }),
    JSON.stringify({ bash: { timeout: 0 } }),
    JSON.stringify({ bash: { timeout: -5 } }),
    JSON.stringify({ bash: { timeout: "120" } }),
    JSON.stringify({ powershell: { timeout: 2_147_483.648 } }),
    JSON.stringify({ bash: { enabled: false, timeout: 30 }, powershell: { enabled: false, timeout: "bad" } }),
  ];

  for (const configText of invalidPayloads) {
    const h = setup({ configText, activeTools: ["read"] });
    try {
      for (const cmd of ["status", "powershell off", "bash on", "bash timeout 60", "timeout 30", "remember"]) {
        await h.runCommand(cmd);
        assert.equal(h.notifications.at(-1).type, "error", cmd);
      }

      // Single-tool command must not reset active tools or re-enable bash.
      assert.deepEqual(h.getActiveTools(), ["read"]);
      assert.equal(readFileSync(h.configPath, "utf8"), configText);

      for (const toolName of ["bash", "powershell"]) {
        const input = { command: "echo ok" };
        await assert.rejects(() => h.emit("tool_call", { toolName, input }), new RegExp(CONFIG_FILE_NAME));
        assert.deepEqual(input, { command: "echo ok" });
      }

      const unrelated = { path: "foo", timeout: 17 };
      await h.emit("tool_call", { toolName: "read", input: unrelated });
      assert.deepEqual(unrelated, { path: "foo", timeout: 17 });
    } finally {
      h.cleanup();
    }
  }

  // Fixing disk config and running reset recovers cleanly.
  const recoverable = setup({ configText: "{broken", activeTools: ["read", "bash"] });
  try {
    writeFileSync(recoverable.configPath, JSON.stringify({ bash: { enabled: true, timeout: 12 }, powershell: { enabled: true, timeout: 34 } }), "utf8");
    await recoverable.runCommand("reset");
    assert.equal(recoverable.notifications.at(-1).type, "info");
    assert.deepEqual(recoverable.getActiveTools(), ["read", "bash", "powershell"]);
    const bashInput = { command: "echo ok" };
    await recoverable.emit("tool_call", { toolName: "bash", input: bashInput });
    assert.equal(bashInput.timeout, 12);
  } finally {
    recoverable.cleanup();
  }
});

test("command stores temporary overrides in memory and remember persists atomically without temp leftovers", async () => {
  const h = setup();
  try {
    await h.emit("session_start");

    await h.runCommand("bash off");
    await h.runCommand("powershell on");
    await h.runCommand("bash timeout 45");
    await h.runCommand("powershell timeout 90");
    assert.deepEqual(h.getActiveTools(), ["read", "edit", "write", "codemode", "powershell"]);

    const psInput = { command: "Write-Output ok" };
    await h.emit("tool_call", { toolName: "powershell", input: psInput });
    assert.equal(psInput.timeout, 90);

    const bashBlocked = await h.emit("tool_call", { toolName: "bash", input: { command: "echo ok" } });
    assert.equal(bashBlocked?.block, true);

    await h.runCommand("timeout 30");
    const psUpdated = { command: "Write-Output ok" };
    await h.emit("tool_call", { toolName: "powershell", input: psUpdated });
    assert.equal(psUpdated.timeout, 30);

    // Config file was not written by temporary commands.
    assert.throws(() => readFileSync(h.configPath, "utf8"), { code: "ENOENT" });

    // Invalid command inputs report errors/warnings without changing state.
    await h.runCommand("timeout 0");
    assert.equal(h.notifications.at(-1).type, "error");
    await h.runCommand("bash bogus");
    assert.equal(h.notifications.at(-1).type, "warning");

    // Persist atomically with remember, leaving no temp files behind.
    await h.runCommand("remember");
    assert.deepEqual(readdirSync(h.agentDir), [CONFIG_FILE_NAME]);
    assert.deepEqual(JSON.parse(readFileSync(h.configPath, "utf8")), {
      bash: { enabled: false, timeout: 30 },
      powershell: { enabled: true, timeout: 30 },
    });

    // Temporary edit followed by reset reverts to persisted config.
    await h.runCommand("bash on");
    assert.ok(h.getActiveTools().includes("bash"));
    await h.runCommand("reset");
    assert.ok(!h.getActiveTools().includes("bash"));
    assert.ok(h.getActiveTools().includes("powershell"));

    // Completions suggest top-level commands and full multi-word values.
    assert.deepEqual(
      h.complete("b").map((item) => item.value),
      ["bash"],
    );
    assert.deepEqual(
      h.complete("bash ").map((item) => item.value),
      ["bash on", "bash off", "bash timeout"],
    );
    assert.equal(h.complete("bash timeout "), null);
  } finally {
    h.cleanup();
  }
});

test("failed remember cleans up temp file, keeps prior target and unsaved state, and allows retry", async () => {
  const h = setup({
    configText: JSON.stringify({ bash: { enabled: true, timeout: 240 }, powershell: { enabled: false, timeout: 240 } }),
  });
  try {
    await h.emit("session_start");
    await h.runCommand("bash timeout 75");

    // Replace target file with a non-empty directory so renameSync fails on both POSIX (even root) and Windows.
    rmSync(h.configPath, { force: true });
    mkdirSync(h.configPath);
    writeFileSync(join(h.configPath, "keep"), "existing", "utf8");

    await h.runCommand("remember");
    assert.equal(h.notifications.at(-1).type, "error");
    assert.deepEqual(readdirSync(h.agentDir), [CONFIG_FILE_NAME]);
    assert.equal(readFileSync(join(h.configPath, "keep"), "utf8"), "existing");

    await h.runCommand("status");
    assert.equal(h.notifications.at(-1).type, "info");
    assert.match(h.notifications.at(-1).message, /\[unsaved\]/);
    const input = { command: "echo ok" };
    await h.emit("tool_call", { toolName: "bash", input });
    assert.equal(input.timeout, 75);

    // Removing the obstacle lets retry persist the retained temporary state cleanly.
    rmSync(h.configPath, { recursive: true, force: true });
    await h.runCommand("remember");
    assert.equal(h.notifications.at(-1).type, "info");
    assert.deepEqual(readdirSync(h.agentDir), [CONFIG_FILE_NAME]);
    assert.deepEqual(JSON.parse(readFileSync(h.configPath, "utf8")), {
      bash: { enabled: true, timeout: 75 },
      powershell: { enabled: false, timeout: 240 },
    });
  } finally {
    h.cleanup();
  }
});
