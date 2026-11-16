import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAgentSession,
  createBashToolDefinition,
  createCodemodeExtension,
  createPowerShellToolDefinition,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import shellTimeout, { CONFIG_FILE_NAME } from "../index.ts";

async function withAgentDirEnv(agentDir, fn) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

async function makeSession(
  cwd,
  {
    enabled = true,
    agentDir = join(cwd, "agent"),
    configText,
    defaultTools = ["bash", "powershell", "codemode"],
    tools,
    operations,
    bind = true,
  } = {},
) {
  await mkdir(agentDir, { recursive: true });
  if (configText !== undefined) {
    await writeFile(join(agentDir, CONFIG_FILE_NAME), configText, "utf8");
  }

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    defaultTools,
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [createCodemodeExtension({ models: false }), ...(enabled ? [shellTimeout] : [])],
  });

  await withAgentDirEnv(agentDir, () => loader.reload());
  assert.deepEqual(loader.getExtensions().errors, []);

  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    modelsPath: null,
    credentials: {
      read: async () => ({ type: "api_key", key: "test-key" }),
      list: async () => [],
      modify: async () => {
        throw new Error("credential write forbidden");
      },
      delete: async () => {
        throw new Error("credential write forbidden");
      },
    },
  });
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  sessionManager.appendMessage({ role: "user", content: "existing history", timestamp: 1 });
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: modelRuntime.getModels()[0],
    thinkingLevel: "off",
    resourceLoader: loader,
    settingsManager,
    sessionManager,
    ...(tools ? { tools } : {}),
    ...(operations
      ? {
          customTools: [
            createBashToolDefinition(cwd, { operations }),
            createPowerShellToolDefinition(cwd, { operations }),
          ],
        }
      : {}),
  });

  if (bind) {
    await session.bindExtensions({ onError: () => {} });
  }
  return session;
}

async function runCalls(session, calls) {
  const requests = [];
  let count = 0;
  session.agent.streamFunction = async (model, context) => {
    requests.push(structuredClone(context));
    assert.ok(count < 2, "unexpected model continuation");
    const toolTurn = count++ === 0;
    const message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: toolTurn ? calls : [{ type: "text", text: "done" }],
      stopReason: toolTurn ? "toolUse" : "stop",
      timestamp: count,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    return { [Symbol.asyncIterator]: async function* () {}, result: async () => message };
  };
  await session.prompt("run fixture");
  assert.equal(count, 2);
  assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages);
  return {
    results: session.messages.filter((message) => message.role === "toolResult"),
    requests,
  };
}

test("default config keeps bash at 240s, unregisters powershell from model and codemode, and preserves history", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bash-timeout-default-"));
  const received = [];
  const operations = {
    exec: async (command, _cwd, options) => {
      received.push({ command, timeout: options.timeout });
      options.onData(Buffer.from("ok\n"));
      return { exitCode: 0 };
    },
  };
  let baseline, session;
  try {
    baseline = await makeSession(cwd, { enabled: false, agentDir: join(cwd, "baseline-agent"), tools: ["bash", "codemode"], operations });
    session = await makeSession(cwd, { agentDir: join(cwd, "agent"), operations });

    const declarations = JSON.stringify(baseline.agent.state.tools);
    const prompt = baseline.systemPrompt;
    assert.equal(JSON.stringify(session.agent.state.tools), declarations);
    assert.equal(session.systemPrompt, prompt);

    const oldEntries = JSON.stringify(session.sessionManager.getEntries());
    const file = session.sessionManager.getSessionFile();
    const oldBytes = await readFile(file);

    const bashInputs = [
      { command: "bash-missing" },
      { command: "bash-null", timeout: null },
      { command: "bash-short", timeout: 1 },
      { command: "bash-long", timeout: 900 },
    ];
    const calls = [
      ...bashInputs.map((input, index) => ({
        type: "toolCall",
        id: `bash-direct-${index}`,
        name: "bash",
        arguments: structuredClone(input),
      })),
      {
        type: "toolCall",
        id: "bash-nested",
        name: "codemode",
        arguments: {
          code: `const inputs = ${JSON.stringify(bashInputs)};
const before = JSON.stringify(inputs);
const results = await Promise.all(inputs.map(input => tools.bash(input)));
if (JSON.stringify(inputs) !== before) throw new Error("script arguments changed");
if (ALL_TOOLS.some(t => t.name === "powershell")) throw new Error("disabled powershell should not exist in ALL_TOOLS");
let rejected = false;
try { await tools.powershell({ command: "ok" }); } catch { rejected = true; }
if (!rejected) throw new Error("disabled powershell call succeeded");
text(results);`,
        },
      },
    ];
    const original = structuredClone(calls);
    const { results } = await runCalls(session, calls);
    assert.equal(results.length, 5);
    assert.ok(results.every((result) => !result.isError), JSON.stringify(results));
    assert.deepEqual(
      received.sort((a, b) => a.command.localeCompare(b.command)),
      [...bashInputs, ...bashInputs].map(({ command }) => ({ command, timeout: 240 })).sort((a, b) => a.command.localeCompare(b.command)),
    );
    assert.deepEqual(calls, original);
    assert.deepEqual(session.messages.find((message) => message.role === "assistant").content, original);
    assert.equal(JSON.stringify(session.agent.state.tools), declarations);
    assert.equal(session.systemPrompt, prompt);
    assert.deepEqual(JSON.parse(JSON.stringify(session.sessionManager.getEntries())).slice(0, JSON.parse(oldEntries).length), JSON.parse(oldEntries));
    assert.ok((await readFile(file)).subarray(0, oldBytes.length).equals(oldBytes), "saved prefix changed");
  } finally {
    baseline?.dispose();
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("SDK session.prompt without session_start syncs active tools and codemode via before_agent_start", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bash-timeout-sdk-"));
  const received = [];
  const operations = {
    exec: async (command, _cwd, options) => {
      received.push({ command, timeout: options.timeout });
      options.onData(Buffer.from("ok\n"));
      return { exitCode: 0 };
    },
  };
  let plainSession, opsSession;
  try {
    // Plain SDK session without session_start: powershell starts inactive and activates during session.prompt() via before_agent_start.
    plainSession = await makeSession(cwd, {
      agentDir: join(cwd, "plain-agent"),
      configText: JSON.stringify({
        bash: { enabled: false, timeout: 0.25 },
        powershell: { enabled: true, timeout: 0.5 },
      }),
      defaultTools: ["bash", "codemode"],
      bind: false,
    });
    assert.deepEqual(
      plainSession.agent.state.tools.map((tool) => tool.name),
      ["bash", "codemode"],
    );
    const { results: plainResults, requests: plainRequests } = await runCalls(plainSession, [
      {
        type: "toolCall",
        id: "c0",
        name: "codemode",
        arguments: {
          code: `const names = ALL_TOOLS.map(t => t.name);
if (names.join(",") !== "powershell") throw new Error("unexpected codemode tools: " + JSON.stringify(names));
return names;`,
        },
      },
    ]);
    assert.equal(plainResults[0].isError, false, JSON.stringify(plainResults[0]));
    const firstSystem = plainRequests[0].messages.find((message) => message.role === "system");
    assert.deepEqual(
      firstSystem.toolsAdded.map((tool) => tool.name),
      ["codemode", "powershell"],
    );
    assert.match(plainSession.systemPrompt, /^- powershell:/m);
    assert.doesNotMatch(plainSession.systemPrompt, /^- bash:/m);
    assert.deepEqual(
      plainSession.agent.state.tools.map((tool) => tool.name),
      ["codemode", "powershell"],
    );

    // Also verify per-tool timeouts with mocked operations without session_start.
    opsSession = await makeSession(cwd, {
      agentDir: join(cwd, "ops-agent"),
      configText: JSON.stringify({
        bash: { enabled: true, timeout: 0.25 },
        powershell: { enabled: true, timeout: 0.5 },
      }),
      operations,
      bind: false,
    });
    const { results } = await runCalls(opsSession, [
      { type: "toolCall", id: "b1", name: "bash", arguments: { command: "b-direct", timeout: 90 } },
      { type: "toolCall", id: "p1", name: "powershell", arguments: { command: "p-direct", timeout: 90 } },
      {
        type: "toolCall",
        id: "nested",
        name: "codemode",
        arguments: {
          code: `await Promise.all([tools.bash({ command: "b-nested" }), tools.powershell({ command: "p-nested" })]);`,
        },
      },
    ]);
    assert.equal(results.length, 3);
    assert.ok(results.every((result) => !result.isError), JSON.stringify(results));
    assert.deepEqual(
      received.sort((a, b) => a.command.localeCompare(b.command)),
      [
        { command: "b-direct", timeout: 0.25 },
        { command: "b-nested", timeout: 0.25 },
        { command: "p-direct", timeout: 0.5 },
        { command: "p-nested", timeout: 0.5 },
      ],
    );
  } finally {
    plainSession?.dispose();
    opsSession?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("command temporary state, real session.reload(), remember persistence, and real navigateTree() sync", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bash-timeout-lifecycle-"));
  const agentDir = join(cwd, "agent");
  const received = [];
  const operations = {
    exec: async (command, _cwd, options) => {
      received.push({ command, timeout: options.timeout });
      options.onData(Buffer.from("ok\n"));
      return { exitCode: 0 };
    },
  };
  let session;
  try {
    session = await makeSession(cwd, { agentDir, operations });

    // Record a turn with bash active and powershell disabled in session transcript.
    const { results: firstTurn } = await runCalls(session, [
      { type: "toolCall", id: "b0", name: "bash", arguments: { command: "first-bash" } },
    ]);
    assert.equal(firstTurn[0].isError, false);
    const branchTargetId = session.sessionManager.getLeafId();

    // Apply temporary overrides and execute immediately.
    await session.prompt("/shell-timeout bash off");
    await session.prompt("/shell-timeout powershell on");
    await session.prompt("/shell-timeout powershell timeout 0.75");
    assert.deepEqual(
      session.agent.state.tools.map((tool) => tool.name),
      ["codemode", "powershell"],
    );

    const { results: tempTurn } = await runCalls(session, [
      { type: "toolCall", id: "p1", name: "powershell", arguments: { command: "ps-temp" } },
      {
        type: "toolCall",
        id: "c1",
        name: "codemode",
        arguments: {
          code: `if (ALL_TOOLS.some(t => t.name === "bash")) throw new Error("bash still callable");
return await tools.powershell({ command: "ps-temp-nested" });`,
        },
      },
    ]);
    assert.ok(tempTurn.every((result) => !result.isError), JSON.stringify(tempTurn));
    assert.deepEqual(received.slice(1), [
      { command: "ps-temp", timeout: 0.75 },
      { command: "ps-temp-nested", timeout: 0.75 },
    ]);

    // Real session.reload() discards unsaved temporary state back to defaults.
    await withAgentDirEnv(agentDir, () => session.reload());
    assert.deepEqual(
      session.agent.state.tools.map((tool) => tool.name),
      ["codemode", "bash"],
    );

    // Apply and remember, then verify real session.reload() preserves persisted state.
    await session.prompt("/shell-timeout bash off");
    await session.prompt("/shell-timeout powershell on");
    await session.prompt("/shell-timeout powershell timeout 1.5");
    await session.prompt("/shell-timeout remember");
    await withAgentDirEnv(agentDir, () => session.reload());
    assert.deepEqual(
      session.agent.state.tools.map((tool) => tool.name),
      ["codemode", "powershell"],
    );

    // Real /tree navigation replays transcript's old [bash, codemode] loadout, and session_tree re-enforces config.
    const nav = await session.navigateTree(branchTargetId);
    assert.equal(nav.cancelled, false);
    assert.deepEqual(
      session.agent.state.tools.map((tool) => tool.name),
      ["codemode", "powershell"],
    );

    received.length = 0;
    const { results: persistedTurn } = await runCalls(session, [
      { type: "toolCall", id: "p2", name: "powershell", arguments: { command: "ps-persisted" } },
    ]);
    assert.equal(persistedTurn[0].isError, false);
    assert.deepEqual(received, [{ command: "ps-persisted", timeout: 1.5 }]);
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("invalid configuration fails closed through direct, codemode, and command setters", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-bash-timeout-invalid-"));
  let session;
  try {
    session = await makeSession(cwd, {
      configText: JSON.stringify({ bash: { enabled: false, timeout: 30 }, powershell: { timeout: "bad" } }),
      operations: {
        exec: async () => assert.fail("invalid configuration allowed shell execution"),
      },
    });
    await session.prompt("/shell-timeout powershell off");
    await session.prompt("/shell-timeout remember");

    const { results } = await runCalls(session, [
      ...["bash", "powershell"].map((name) => ({
        type: "toolCall",
        id: name,
        name,
        arguments: { command: "echo ok" },
      })),
      {
        type: "toolCall",
        id: "nested",
        name: "codemode",
        arguments: { code: "await Promise.all([tools.bash({command:'echo ok'}), tools.powershell({command:'echo ok'})]);" },
      },
    ]);
    assert.equal(results.length, 3);
    for (const result of results) {
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result.content), new RegExp(CONFIG_FILE_NAME));
    }
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const toolName of ["bash", "powershell"]) {
  test(
    `real direct and codemode ${toolName} loops return timeout errors`,
    {
      timeout: 20_000,
      skip: toolName === "powershell" && process.platform !== "win32" ? "Pi powershell is Windows-only" : false,
    },
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "pi-bash-timeout-loop-"));
      let session;
      try {
        const seconds = toolName === "bash" ? 0.2 : 2;
        session = await makeSession(cwd, {
          configText: JSON.stringify({
            bash: { enabled: toolName === "bash", timeout: seconds },
            powershell: { enabled: toolName === "powershell", timeout: seconds },
          }),
        });
        const command =
          toolName === "bash"
            ? "echo loop-started; while :; do sleep 1; done"
            : "Write-Output 'loop-started'; while ($true) { Start-Sleep -Milliseconds 100 }";
        const started = performance.now();
        const { results } = await runCalls(session, [
          { type: "toolCall", id: "loop-direct", name: toolName, arguments: { command, timeout: 900 } },
          {
            type: "toolCall",
            id: "loop-nested",
            name: "codemode",
            arguments: { code: `await tools.${toolName}({command: ${JSON.stringify(command)}});` },
          },
        ]);
        assert.equal(results.length, 2);
        for (const result of results) {
          assert.equal(result.isError, true, JSON.stringify(result));
          const output = JSON.stringify(result.content);
          assert.ok(output.includes(`Command timed out after ${seconds} seconds`), output);
          assert.match(output, /loop-started/);
        }
        assert.ok(performance.now() - started < 10_000, "loop did not stop promptly");
      } finally {
        session?.dispose();
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
}
