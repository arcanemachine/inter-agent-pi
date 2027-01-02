import { test } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";

import ext, {
  _setSpawnForTest,
  _setReloadCarrierForTest,
  _setStopTimeoutsForTest,
} from "../../src/index.js";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import {
  MAILBOX_MAX_UNREAD,
  type ReloadHandoff,
  type ReloadHandoffCarrier,
} from "../../src/mailbox.js";

// The tests have their own home folder, with the settings in it.
delete process.env.PI_CODING_AGENT_DIR;

// ── Fake Pi runtime ─────────────────────────────────────────────────────────

type Handler = (...args: unknown[]) => unknown;

interface RecordedMessage {
  message: {
    customType: string;
    content: string;
    display?: boolean;
    details: unknown;
  };
  options: { triggerTurn?: boolean; deliverAs?: string };
}

interface BranchEntry {
  type: string;
  customType: string;
  data: unknown;
}

/** Minimal stand-in for a Pi ChildProcess driven by the test. */
class FakeChildProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  pid = 12345;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  // The extension sets this to mark an expected (disconnect) stop.
  [key: string]: unknown;
  // When true, kill() records the signal but never emits exit/close, simulating
  // a hung child that drives stopListener to time out and return false.
  hangOnKill = false;

  emitStdout(line: string): void {
    this.stdout.emit("data", Buffer.from(line));
  }

  emitStderr(line: string): void {
    this.stderr.emit("data", Buffer.from(line));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    // A hung child records the kill attempt but never exits, so stopListener's
    // SIGTERM/SIGKILL races time out and it returns false. signalCode is NOT
    // set so stopListener's exit checks stay false until the real timeouts.
    if (this.hangOnKill) return false;
    this.signalCode = signal;
    this.emit("exit", null, signal);
    this.emit("close", null, signal);
    return true;
  }

  /** Mark a clean exit (for status/exec scripts). */
  exit(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }

  unref(): void {
    // No-op for the fake.
  }
}

class FakeCtx {
  trusted = true;
  isProjectTrusted = () => this.trusted;
  readonly sessionManager: {
    getBranch(): BranchEntry[];
    getSessionId(): string;
    getSessionFile(): string | undefined;
  };
  readonly ui: {
    notify: (m: string, t?: string) => void;
    setStatus: (k: string, t: string | undefined) => void;
  };
  readonly statusLog: { key: string; text: string | undefined }[] = [];
  cwd: string;
  idle = true;
  pendingMessages = false;
  sessionId = "reload-session-1";
  sessionFile: string | undefined = "/sessions/reload-session-1.jsonl";
  waitForIdleCalls = 0;
  #idleWaiters: (() => void)[] = [];

  lastStatusText(): string | undefined {
    return this.statusLog[this.statusLog.length - 1]?.text;
  }

  constructor(
    branch: BranchEntry[],
    notifyLog: { message: string; type: string }[],
  ) {
    this.sessionManager = {
      getBranch: () => branch,
      getSessionId: () => this.sessionId,
      getSessionFile: () => this.sessionFile,
    };
    this.ui = {
      notify: (message, type = "info") => notifyLog.push({ message, type }),
      setStatus: (key, text) => this.statusLog.push({ key, text }),
    };
    this.cwd = process.cwd();
  }

  isIdle(): boolean {
    return this.idle;
  }

  hasPendingMessages(): boolean {
    return this.pendingMessages;
  }

  /** Mirrors Pi: resolves immediately when idle, otherwise waits for idle. */
  waitForIdle(): Promise<void> {
    this.waitForIdleCalls += 1;
    if (this.idle) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /** Set idleness and release waiters when transitioning to idle. */
  setIdle(idle: boolean): void {
    this.idle = idle;
    if (!idle) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

class FakePi {
  readonly commands = new Map<
    string,
    {
      handler: Handler;
      description?: string;
      getArgumentCompletions?: Handler;
    }
  >();
  readonly tools = new Map<string, { execute: Handler }>();
  readonly renderers = new Map<string, unknown>();
  readonly flags = new Map<string, unknown>();
  readonly handlers = new Map<string, Handler[]>();
  readonly messages: RecordedMessage[] = [];
  readonly branch: BranchEntry[] = [];
  readonly notifyLog: { message: string; type: string }[] = [];
  readonly ctx: FakeCtx;
  /** 1-based sendMessage call index to fail from, or null for no failure. */
  failSendMessageAt: number | null = null;
  #sendMessageCalls = 0;
  #flagValue: unknown = undefined;

  constructor() {
    this.ctx = new FakeCtx(this.branch, this.notifyLog);
  }

  on(event: string, handler: Handler): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  registerCommand(
    name: string,
    options: {
      handler: Handler;
      description?: string;
      getArgumentCompletions?: Handler;
    },
  ): void {
    this.commands.set(name, {
      handler: options.handler,
      description: options.description,
      getArgumentCompletions: options.getArgumentCompletions,
    });
  }

  registerTool(tool: { name: string; execute: Handler }): void {
    this.tools.set(tool.name, tool);
  }

  registerMessageRenderer(customType: string, renderer: unknown): void {
    this.renderers.set(customType, renderer);
  }

  registerFlag(name: string, options: unknown): void {
    this.flags.set(name, options);
  }

  getFlag(_name: string): unknown {
    return this.#flagValue;
  }

  setFlagValue(value: unknown): void {
    this.#flagValue = value;
  }

  sendMessage(
    message: {
      customType: string;
      content: string;
      display?: boolean;
      details: unknown;
    },
    options: { triggerTurn?: boolean; deliverAs?: string },
  ): void {
    this.#sendMessageCalls += 1;
    if (
      this.failSendMessageAt !== null &&
      this.#sendMessageCalls >= this.failSendMessageAt
    ) {
      throw new Error("sendMessage failed (test)");
    }
    this.messages.push({ message, options });
  }

  /** Fail sendMessage calls from `index` (1-based) onward; null clears it. */
  failSendMessagesFrom(index: number | null): void {
    this.#sendMessageCalls = 0;
    this.failSendMessageAt = index;
  }

  appendEntry(customType: string, data: unknown): void {
    this.branch.push({ type: "custom", customType, data });
  }
}

type ContextMessage = ContextEvent["messages"][number];
type CustomContextMessage = Extract<ContextMessage, { role: "custom" }>;
type ContextResult = { messages?: ContextEvent["messages"] };

type TestStopReason = "error" | "aborted" | "toolUse";

function contextMarker(customType: string): CustomContextMessage {
  return {
    role: "custom",
    customType,
    content: "internal agent body",
    display: false,
    details: { displayContent: "user-facing summary", marker: customType },
    timestamp: 1,
  } as CustomContextMessage;
}

function contextAssistant(
  stopReason: TestStopReason,
  toolCallIds: string[],
): ContextMessage {
  return {
    role: "assistant",
    content: toolCallIds.map((id) => ({
      type: "toolCall",
      id,
      name: "bash",
      arguments: { command: "pwd" },
    })),
    api: "openai-completions",
    provider: "openai",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 2,
  } as ContextMessage;
}

function contextToolResult(
  toolCallId: string,
  text = "tool output",
): ContextMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  } as ContextMessage;
}

async function runContextHandler(
  pi: FakePi,
  messages: ContextEvent["messages"],
): Promise<ContextResult | undefined> {
  const handlers = pi.handlers.get("context");
  assert.ok(handlers, "context handler not registered");
  let result: unknown;
  for (const handler of handlers) {
    result = await handler({ type: "context", messages }, pi.ctx);
  }
  return result as ContextResult | undefined;
}

// ── Environment + spawn fakes ───────────────────────────────────────────────

function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setupEnv(opts: {
  global?: Record<string, unknown>;
  project?: Record<string, unknown>;
  validProjectPaths?: string[];
}): { pi: FakePi; home: string; cwd: string } {
  const home = mkdtempSync(join(tmpdir(), "ia-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "ia-cwd-"));
  const validProjectPaths = opts.validProjectPaths ?? [cwd];
  for (const projectPath of validProjectPaths) {
    const resolvedProjectPath = isAbsolute(projectPath)
      ? projectPath
      : join(cwd, projectPath);
    mkdirSync(join(resolvedProjectPath, ".venv", "bin"), { recursive: true });
    for (const name of [
      "inter-agent-pi",
      "inter-agent-connect",
      "inter-agent-server",
    ]) {
      writeFileSync(
        join(resolvedProjectPath, ".venv", "bin", name),
        "#!/bin/sh\nexit 0\n",
      );
      chmodSync(join(resolvedProjectPath, ".venv", "bin", name), 0o755);
    }
  }
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  if (opts.global) {
    writeFileSync(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ interAgent: opts.global }),
    );
  }
  // Project settings always anchor getScripts at the temp project paths so
  // the faked connect/status flow resolves without a real inter-agent install.
  const project = { ...(opts.project ?? {}) };
  if (
    !Object.prototype.hasOwnProperty.call(project, "projectPaths") &&
    !Object.prototype.hasOwnProperty.call(project, "projectPath")
  ) {
    project.projectPaths = [cwd];
  }
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ interAgent: project }),
  );
  return { pi: new FakePi(), home, cwd };
}

function withEnv(
  opts: {
    global?: Record<string, unknown>;
    project?: Record<string, unknown>;
    validProjectPaths?: string[];
  },
  fn: (api: { pi: FakePi; listeners: FakeChildProcess[] }) => Promise<void>,
): Promise<void> {
  return (async () => {
    const env = setupEnv(opts);
    const oldHome = process.env.HOME;
    const oldHelper = process.env.INTER_AGENT_PI_HELPER;
    const oldCwd = process.cwd();
    delete process.env.INTER_AGENT_PI_HELPER;
    process.env.HOME = env.home;
    process.chdir(env.cwd);
    // spawn is fully faked; getScripts resolves the project .venv/bin stubs so
    // the connect/status flow proceeds without a real inter-agent install.
    const listeners: FakeChildProcess[] = [];
    _setSpawnForTest(((
      cmd: string,
      args: string[],
      options: unknown,
    ): FakeChildProcess => {
      // Record the invocation so propagation tests can inspect the resolved
      // child environment and arguments without spawning a real process.
      const record = (proc: FakeChildProcess): FakeChildProcess => {
        proc.spawnCmd = cmd;
        proc.spawnArgs = args;
        proc.spawnEnv = (
          options as { env?: Record<string, string | undefined> } | undefined
        )?.env;
        return proc;
      };
      if (args[0] === "status") {
        const proc = record(new FakeChildProcess());
        queueMicrotask(() => {
          proc.emitStdout(
            JSON.stringify({
              state: "available",
              message: "available",
              server_reachable: true,
            }) + "\n",
          );
          proc.exit(0);
        });
        return proc;
      }
      if (args[0] === "connect") {
        const proc = record(new FakeChildProcess());
        listeners.push(proc);
        return proc;
      }
      const proc = record(new FakeChildProcess());
      queueMicrotask(() => proc.exit(0));
      return proc;
    }) as never);

    try {
      ext(env.pi as never);
      // Establish session context (no flag, no saved state) so currentCtx is
      // bound before commands run.
      await runHandler(env.pi, "session_start", {}, env.pi.ctx);
      await fn({ pi: env.pi, listeners });
    } finally {
      await runHandler(env.pi, "session_shutdown");
      if (oldHelper === undefined) delete process.env.INTER_AGENT_PI_HELPER;
      else process.env.INTER_AGENT_PI_HELPER = oldHelper;
      process.env.HOME = oldHome;
      _setSpawnForTest(null);
      process.chdir(oldCwd);
      rmSync(env.home, { recursive: true, force: true });
      rmSync(env.cwd, { recursive: true, force: true });
    }
  })();
}

async function runHandler(
  pi: FakePi,
  event: string,
  ...args: unknown[]
): Promise<void> {
  const list = pi.handlers.get(event);
  if (!list) return;
  for (const handler of list) {
    await handler(...args);
  }
}

function interAgentCommand(pi: FakePi): {
  handler: Handler;
  getArgumentCompletions?: Handler;
} {
  const cmd = pi.commands.get("inter-agent");
  if (!cmd) throw new Error("inter-agent command not registered");
  return cmd;
}

function readTool(pi: FakePi): { execute: Handler } {
  const tool = pi.tools.get("inter_agent_read_messages");
  if (!tool) throw new Error("inter_agent_read_messages tool not registered");
  return tool;
}

const MARKER = "SECRET-MARKER-extension-body";

class FakeCarrier implements ReloadHandoffCarrier {
  gen = 0;
  slot: ReloadHandoff | null = null;
  getGeneration(): number {
    return this.gen;
  }
  store(handoff: ReloadHandoff): void {
    this.gen = handoff.gen;
    this.slot = handoff;
  }
  take(): { handoff: ReloadHandoff | null; genBefore: number } {
    const handoff = this.slot;
    const genBefore = this.gen;
    this.slot = null;
    this.gen = this.gen + 1;
    return { handoff, genBefore };
  }
  reset(): void {
    this.slot = null;
    this.gen = this.gen + 1;
  }
}

/** Emit a welcome then a queued direct msg frame on the current listener. */
function emitDirectMsg(
  listener: FakeChildProcess,
  name: string,
  body = MARKER,
): void {
  listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
  listener.emitStdout(
    JSON.stringify({
      op: "msg",
      msg_id: "m1",
      from_name: "alice",
      text: body,
      to: name,
    }) + "\n",
  );
}

/** Emit one queued `msg` frame with the given routing metadata. */
function emitMailboxMsg(
  listener: FakeChildProcess,
  msg: {
    msgId: string;
    from: string;
    text: string;
    to?: string;
    channel?: string;
  },
): void {
  listener.emitStdout(
    JSON.stringify({
      op: "msg",
      msg_id: msg.msgId,
      from_name: msg.from,
      text: msg.text,
      ...(msg.to ? { to: msg.to } : {}),
      ...(msg.channel ? { channel: msg.channel } : {}),
    }) + "\n",
  );
}

/** Connect `name` and mark the listener ready with a welcome frame. */
async function connectQueued(
  pi: FakePi,
  listeners: FakeChildProcess[],
  name = "rx",
): Promise<FakeChildProcess> {
  await interAgentCommand(pi).handler(`connect ${name}`, pi.ctx);
  const listener = listeners[listeners.length - 1];
  listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
  await tick();
  return listener;
}

/** Custom `inter-agent-message` entries the extension added to context. */
function inboundMessages(pi: FakePi): RecordedMessage[] {
  return pi.messages.filter(
    (entry) => entry.message.customType === "inter-agent-message",
  );
}

function triggeredMessages(pi: FakePi): RecordedMessage[] {
  return pi.messages.filter((entry) => entry.options.triggerTurn === true);
}

/** Notifications emitted by the flush command (success or failure). */
function flushNotices(pi: FakePi): { message: string; type: string }[] {
  return pi.notifyLog.filter((entry) =>
    entry.message.startsWith("[inter-agent] flush"),
  );
}

function lastFlushNotice(pi: FakePi): { message: string; type: string } {
  const notices = flushNotices(pi);
  assert.ok(notices.length > 0, "expected a flush notification");
  return notices[notices.length - 1];
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("context filter removes results paired with error and aborted assistants", async () => {
  await withEnv({}, async ({ pi }) => {
    for (const stopReason of ["error", "aborted"] as const) {
      const marker = contextMarker("inter-agent-message");
      const result = await runContextHandler(pi, [
        marker,
        contextAssistant(stopReason, ["call-suppressed"]),
        contextToolResult("call-suppressed"),
      ]);
      assert.deepEqual(result?.messages, [
        marker,
        contextAssistant(stopReason, ["call-suppressed"]),
      ]);
    }
  });
});

test("context filter preserves a valid assistant and tool result pairing", async () => {
  await withEnv({}, async ({ pi }) => {
    const marker = contextMarker("inter-agent-message");
    const suppressed = await runContextHandler(pi, [
      marker,
      contextAssistant("error", ["call-valid"]),
      contextToolResult("call-valid"),
    ]);
    assert.ok(suppressed);

    const assistant = contextAssistant("toolUse", ["call-valid"]);
    const toolResult = contextToolResult("call-valid");
    const result = await runContextHandler(pi, [marker, assistant, toolResult]);

    assert.equal(result, undefined);
  });
});

test("context filter preserves a valid pairing after a reused tool-call ID", async () => {
  await withEnv({}, async ({ pi }) => {
    const marker = contextMarker("inter-agent-message");
    const validAssistant = contextAssistant("toolUse", ["call-reused"]);
    const freshResult = contextToolResult("call-reused", "fresh output");
    const result = await runContextHandler(pi, [
      marker,
      contextAssistant("error", ["call-reused"]),
      contextToolResult("call-reused", "stale output"),
      validAssistant,
      freshResult,
    ]);

    assert.equal(result?.messages?.length, 4);
    assert.equal(result?.messages?.[0], marker);
    assert.equal(result?.messages?.[1].role, "assistant");
    assert.equal(result?.messages?.[2], validAssistant);
    assert.equal(result?.messages?.[3], freshResult);
  });
});

test("context filter removes results for every suppressed tool-call ID", async () => {
  await withEnv({}, async ({ pi }) => {
    const marker = contextMarker("inter-agent-message");
    const result = await runContextHandler(pi, [
      marker,
      contextAssistant("aborted", ["call-one", "call-two"]),
      contextToolResult("call-one"),
      contextToolResult("call-two"),
    ]);

    assert.equal(result?.messages?.length, 2);
    assert.equal(result?.messages?.[0], marker);
    assert.equal(result?.messages?.[1].role, "assistant");
  });
});

test("context filter preserves unmatched tool results", async () => {
  await withEnv({}, async ({ pi }) => {
    const messages = [
      contextMarker("inter-agent-message"),
      contextToolResult("call-unmatched"),
    ];
    const result = await runContextHandler(pi, messages);

    assert.equal(result, undefined);
  });
});

test("context filter stays inactive without an exact inter-agent marker", async () => {
  await withEnv({}, async ({ pi }) => {
    const contexts = [
      [
        contextAssistant("error", ["call-no-marker"]),
        contextToolResult("call-no-marker"),
      ],
      [
        contextMarker("other-custom-type"),
        contextAssistant("error", ["call-unrelated-marker"]),
        contextToolResult("call-unrelated-marker"),
      ],
    ];

    for (const messages of contexts) {
      const result = await runContextHandler(pi, messages);
      assert.equal(result, undefined);
    }
  });
});

test("context filter activates for both inter-agent custom message types", async () => {
  await withEnv({}, async ({ pi }) => {
    for (const customType of ["inter-agent-message", "inter-agent-mailbox"]) {
      const marker = contextMarker(customType);
      const result = await runContextHandler(pi, [
        marker,
        contextAssistant("error", ["call-marker"]),
        contextToolResult("call-marker"),
      ]);
      assert.equal(result?.messages?.length, 2);
      assert.equal(result?.messages?.[0], marker);
      assert.equal(result?.messages?.[1].role, "assistant");
    }
  });
});

test("context filter does not mutate messages or affect UI fields", async () => {
  await withEnv({}, async ({ pi }) => {
    const marker = contextMarker("inter-agent-mailbox");
    const messages = [
      marker,
      contextAssistant("error", ["call-unchanged"]),
      contextToolResult("call-unchanged"),
    ];
    const before = structuredClone(messages);
    const result = await runContextHandler(pi, messages);

    assert.deepEqual(messages, before);
    assert.equal(pi.notifyLog.length, 0);
    assert.equal(pi.messages.length, 0);
    const kept = result?.messages?.[0];
    assert.ok(kept);
    assert.equal(kept.role, "custom");
    if (kept.role === "custom") {
      assert.equal(kept.customType, marker.customType);
      assert.equal(kept.content, marker.content);
      assert.equal(kept.display, marker.display);
      assert.deepEqual(kept.details, marker.details);
    }
  });
});

test("invalid config keys warn exactly once after UI context is available", async () => {
  await withEnv(
    {
      global: { deliveryMode: "bogus", mailboxNoticeDebounceMs: 99999 },
    },
    async ({ pi }) => {
      // First session_start fires both warnings once.
      await runHandler(pi, "session_start", {}, pi.ctx);
      const modeWarnings = pi.notifyLog.filter((n) =>
        n.message.includes("interAgent.deliveryMode"),
      );
      const debounceWarnings = pi.notifyLog.filter((n) =>
        n.message.includes("interAgent.mailboxNoticeDebounceMs"),
      );
      assert.equal(modeWarnings.length, 1);
      assert.equal(debounceWarnings.length, 1);

      // A second session_start must not repeat them.
      const before = pi.notifyLog.length;
      await runHandler(pi, "session_start", {}, pi.ctx);
      const newMode = pi.notifyLog
        .slice(before)
        .filter((n) => n.message.includes("interAgent.deliveryMode"));
      const newDebounce = pi.notifyLog
        .slice(before)
        .filter((n) =>
          n.message.includes("interAgent.mailboxNoticeDebounceMs"),
        );
      assert.equal(newMode.length, 0);
      assert.equal(newDebounce.length, 0);
    },
  );
});

test("projectPaths selects the first valid configured helper", async () => {
  await withEnv(
    {
      project: { projectPaths: ["../first", "../second"] },
      validProjectPaths: ["first", "second"],
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      assert.equal(listeners.length, 1);
      assert.equal(
        listeners[0].spawnCmd,
        join(process.cwd(), "first", ".venv", "bin", "inter-agent-pi"),
      );
    },
  );
});

test("settings of an untrusted project are ignored", async () => {
  await withEnv(
    { global: { host: "global-host" }, project: { host: "project-host" } },
    async ({ pi, listeners }) => {
      const helper = join(process.cwd(), ".venv", "bin");
      process.env.INTER_AGENT_PI_HELPER = join(helper, "inter-agent-pi");
      for (const [trusted, host] of [
        [true, "project-host"],
        [false, "global-host"],
      ] as const) {
        pi.ctx.trusted = trusted;
        await runHandler(pi, "session_start", {}, pi.ctx);
        await interAgentCommand(pi).handler("connect rx", pi.ctx);
        const env = listeners[listeners.length - 1].spawnEnv as Record<
          string,
          string | undefined
        >;
        assert.equal(env.INTER_AGENT_HOST, host);
      }
    },
  );
});

test("PI_CODING_AGENT_DIR moves the global settings", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "ia-agent-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ interAgent: { host: "moved-host" } }),
  );
  try {
    await withEnv(
      { global: { host: "old-host" } },
      async ({ pi, listeners }) => {
        process.env.PI_CODING_AGENT_DIR = agentDir;
        await runHandler(pi, "session_start", {}, pi.ctx);
        await interAgentCommand(pi).handler("connect rx", pi.ctx);
        const env = listeners[0].spawnEnv as Record<string, string | undefined>;
        assert.equal(env.INTER_AGENT_HOST, "moved-host");
      },
    );
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a failed rename names only the real reason", async () => {
  await withEnv({}, async ({ pi, listeners }) => {
    const cmd = interAgentCommand(pi);
    await cmd.handler("connect rx", pi.ctx);
    listeners[0].emitStdout(
      JSON.stringify({ op: "welcome", assigned_name: "rx" }) + "\n",
    );
    listeners[0].hangOnKill = true;
    _setStopTimeoutsForTest(10, 10);
    try {
      await cmd.handler("rename ry", pi.ctx);
    } finally {
      _setStopTimeoutsForTest(null, null);
      listeners[0].hangOnKill = false;
    }
    const errors = pi.notifyLog.filter((entry) => entry.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /cannot start a new listener/);
  });
});

test("projectPaths skips invalid candidates and selects the first valid later candidate", async () => {
  await withEnv(
    {
      project: { projectPaths: ["../missing", "../second", "../third"] },
      validProjectPaths: ["second", "third"],
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      assert.equal(listeners.length, 1);
      assert.equal(
        listeners[0].spawnCmd,
        join(process.cwd(), "second", ".venv", "bin", "inter-agent-pi"),
      );
    },
  );
});

test("project settings replace global projectPaths", async () => {
  const globalPath = mkdtempSync(join(tmpdir(), "ia-global-project-"));
  const projectPath = mkdtempSync(join(tmpdir(), "ia-project-project-"));
  try {
    await withEnv(
      {
        global: { projectPaths: [globalPath] },
        project: { projectPaths: [projectPath] },
        validProjectPaths: [globalPath, projectPath],
      },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        assert.equal(listeners.length, 1);
        assert.equal(
          listeners[0].spawnCmd,
          join(projectPath, ".venv", "bin", "inter-agent-pi"),
        );
      },
    );
  } finally {
    rmSync(globalPath, { recursive: true, force: true });
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("projectPaths do not erase omitted global path settings", async () => {
  const globalPath = mkdtempSync(join(tmpdir(), "ia-global-project-"));
  const projectPath = mkdtempSync(join(tmpdir(), "ia-project-project-"));
  try {
    await withEnv(
      {
        global: {
          dataDir: "/global-data",
          projectPaths: [globalPath],
          tlsCert: "/global-cert.pem",
          tlsKey: "/global-key.pem",
        },
        project: { projectPaths: [projectPath] },
        validProjectPaths: [globalPath, projectPath],
      },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const env = listeners[0].spawnEnv as Record<string, string | undefined>;
        assert.equal(env.INTER_AGENT_DATA_DIR, "/global-data");
        assert.equal(env.INTER_AGENT_TLS_CERT, "/global-cert.pem");
        assert.equal(env.INTER_AGENT_TLS_KEY, "/global-key.pem");
      },
    );
  } finally {
    rmSync(globalPath, { recursive: true, force: true });
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("projectPaths resolve relative candidates from project settings", async () => {
  await withEnv(
    {
      project: { projectPaths: ["../relative-helper"] },
      validProjectPaths: ["relative-helper"],
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      assert.equal(
        listeners[0].spawnCmd,
        join(
          process.cwd(),
          "relative-helper",
          ".venv",
          "bin",
          "inter-agent-pi",
        ),
      );
    },
  );
});

test("malformed projectPaths fail closed without helper fallback", async () => {
  for (const projectPaths of [null, [], ["  "], [42]]) {
    await withEnv(
      { project: { projectPaths }, validProjectPaths: [] },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        assert.equal(listeners.length, 0);
        assert.ok(
          pi.notifyLog.some((entry) =>
            entry.message.includes(
              "interAgent.projectPaths must be a non-empty list of non-empty strings",
            ),
          ),
        );
      },
    );
  }
});

test("legacy projectPath fails closed with migration guidance", async () => {
  await withEnv(
    {
      project: { projectPath: "../legacy-helper" },
      validProjectPaths: [],
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      assert.equal(listeners.length, 0);
      assert.ok(
        pi.notifyLog.some((entry) =>
          entry.message.includes(
            "interAgent.projectPath is no longer supported; use interAgent.projectPaths",
          ),
        ),
      );
    },
  );
});

test("well-formed projectPaths with no valid candidate fail closed", async () => {
  await withEnv(
    {
      project: { projectPaths: ["../missing-a", "../missing-b"] },
      validProjectPaths: [],
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      assert.equal(listeners.length, 0);
      const failure = pi.notifyLog.find((entry) =>
        entry.message.includes("not found in the configured projectPaths"),
      );
      assert.ok(failure);
      assert.ok(failure.message.includes("missing-a/.venv/bin"));
      assert.ok(failure.message.includes("missing-b/.venv/bin"));
    },
  );
});

test("delivery command overrides the session mode for future arrivals only", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler(`connect rx`, pi.ctx);
      const listener = listeners[listeners.length - 1];
      // Default queued: body is hidden behind a metadata-only mailbox notice.
      emitDirectMsg(listener, "rx");
      await tick();
      assert.ok(
        pi.messages.some((m) => m.message.customType === "inter-agent-mailbox"),
      );
      assert.ok(
        !pi.messages.some(
          (m) => m.message.customType === "inter-agent-message",
        ),
      );
      const queuedNotice = pi.messages.find(
        (m) => m.message.customType === "inter-agent-mailbox",
      );
      assert.ok(queuedNotice);
      assert.ok(
        !JSON.stringify(queuedNotice!.message.details).includes(MARKER),
      );
      assert.equal(pi.ctx.lastStatusText(), "IA: rx ✉️x1 🌐 ");

      // Switch to immediate for future arrivals only; the queued body stays unread.
      await cmd.handler("delivery immediate", pi.ctx);
      const overrideNotify = pi.notifyLog
        .slice()
        .reverse()
        .find((n) =>
          n.message.includes("future arrivals will be delivered immediately"),
        );
      assert.ok(overrideNotify, "immediate override notify not shown");
      assert.ok(
        overrideNotify!.message.includes("unread message(s) already queued"),
      );

      // Read the previously queued body via the read tool to prove it was retained.
      const result = (await readTool(pi).execute(
        "c",
        {},
        undefined,
        undefined,
        pi.ctx,
      )) as {
        details: { read: { body: string }[] };
      };
      assert.equal(result.details.read.length, 1);
      assert.equal(result.details.read[0].body, MARKER);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");
    },
  );
});

test("connected status tracks queued arrivals, partial reads, flushes, and disconnects", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const listener = await connectQueued(pi, listeners);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");

      emitMailboxMsg(listener, {
        msgId: "m1",
        from: "alice",
        text: "one",
        to: "rx",
      });
      emitMailboxMsg(listener, {
        msgId: "m2",
        from: "bob",
        text: "two",
        to: "rx",
      });
      emitMailboxMsg(listener, {
        msgId: "m3",
        from: "cara",
        text: "three",
        to: "rx",
      });
      await tick();
      assert.equal(pi.ctx.lastStatusText(), "IA: rx ✉️x3 🌐 ");

      await readTool(pi).execute(
        "read-one",
        { ids: ["m1"] },
        undefined,
        undefined,
        pi.ctx,
      );
      assert.equal(pi.ctx.lastStatusText(), "IA: rx ✉️x2 🌐 ");

      await interAgentCommand(pi).handler("flush 1", pi.ctx);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx ✉️x1 🌐 ");

      await readTool(pi).execute(
        "read-last",
        { ids: ["m3"] },
        undefined,
        undefined,
        pi.ctx,
      );
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");

      await interAgentCommand(pi).handler("disconnect", pi.ctx);
      assert.equal(pi.ctx.lastStatusText(), undefined);
    },
  );
});

test("delivery command with no arguments reports the current mode", async () => {
  await withEnv({ project: { deliveryMode: "immediate" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);
    await cmd.handler("delivery", pi.ctx);
    assert.deepEqual(pi.notifyLog[pi.notifyLog.length - 1], {
      message: "[inter-agent] delivery: current delivery mode: immediate",
      type: "info",
    });
  });

  await withEnv({ project: { deliveryMode: "queued" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);
    await cmd.handler("delivery", pi.ctx);
    assert.deepEqual(pi.notifyLog[pi.notifyLog.length - 1], {
      message: "[inter-agent] delivery: current delivery mode: queued",
      type: "info",
    });
  });
});

test("delivery command notifies the agent without triggering a turn", async () => {
  await withEnv({ project: { deliveryMode: "queued" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);

    await cmd.handler("delivery immediate", pi.ctx);
    assert.deepEqual(pi.messages[pi.messages.length - 1], {
      message: {
        customType: "inter-agent-delivery-change",
        content:
          "Inter-agent message delivery is now immediate for future arrivals. Existing unread mailbox messages remain queued and unchanged.",
        display: false,
      },
      options: { triggerTurn: false },
    });

    await cmd.handler("delivery queued", pi.ctx);
    assert.deepEqual(pi.messages[pi.messages.length - 1], {
      message: {
        customType: "inter-agent-delivery-change",
        content:
          "Inter-agent message delivery is now queued for future arrivals. When messages are waiting you get a notice without their text: right away if you are idle, otherwise after your current run. Read them with inter_agent_read_messages. Existing unread mailbox messages remain queued and unchanged.",
        display: false,
      },
      options: { triggerTurn: false },
    });
  });
});

test("delivery command accepts any leading i/q string for the mode", async () => {
  await withEnv({ project: { deliveryMode: "queued" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);

    // Only the first character matters: imm, immediate, and immaculate all
    // resolve to immediate.
    for (const arg of ["imm", "immediate", "immaculate"]) {
      pi.notifyLog.length = 0;
      await cmd.handler(`delivery ${arg}`, pi.ctx);
      const immediateNotify = pi.notifyLog
        .slice()
        .reverse()
        .find((n) =>
          n.message.includes("future arrivals will be delivered immediately"),
        );
      assert.ok(immediateNotify, `alias ${arg} did not switch to immediate`);
    }

    // qu, queued, and quesadilla all resolve to queued.
    for (const arg of ["qu", "queued", "quesadilla"]) {
      pi.notifyLog.length = 0;
      await cmd.handler(`delivery ${arg}`, pi.ctx);
      const queuedNotify = pi.notifyLog
        .slice()
        .reverse()
        .find((n) =>
          n.message.includes(
            "future arrivals will be delivered into the mailbox queue",
          ),
        );
      assert.ok(queuedNotify, `alias ${arg} did not switch to queued`);
    }
  });
});

test("project settings override global settings for delivery mode precedence", async () => {
  // Global says immediate; project overrides to queued. Project wins.
  await withEnv(
    {
      global: { deliveryMode: "immediate" },
      project: { deliveryMode: "queued" },
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      emitDirectMsg(listeners[listeners.length - 1], "rx");
      await tick();
      assert.ok(
        pi.messages.some((m) => m.message.customType === "inter-agent-mailbox"),
      );
      assert.ok(
        !pi.messages.some(
          (m) => m.message.customType === "inter-agent-message",
        ),
      );
    },
  );

  // With no project override, global immediate wins.
  await withEnv(
    {
      global: { deliveryMode: "immediate" },
      project: {},
    },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      emitDirectMsg(listeners[listeners.length - 1], "rx");
      await tick();
      assert.ok(
        pi.messages.some((m) => m.message.customType === "inter-agent-message"),
      );
      // Immediate delivery never enters the mailbox.
      const read = (await readTool(pi).execute(
        "c",
        {},
        undefined,
        undefined,
        pi.ctx,
      )) as {
        details: { read: unknown[] };
      };
      assert.equal(read.details.read.length, 0);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");
    },
  );
});

test("an arrival gets a status line only while its box has to wait", async () => {
  const cases = [
    { deliveryMode: "immediate", waiting: "arrives after the current step" },
    { deliveryMode: "queued", waiting: "queued in mailbox" },
  ];
  for (const { deliveryMode, waiting } of cases) {
    for (const idle of [true, false]) {
      await withEnv(
        { project: { deliveryMode } },
        async ({ pi, listeners }) => {
          await interAgentCommand(pi).handler("connect rx", pi.ctx);
          pi.ctx.idle = idle;
          emitDirectMsg(listeners[listeners.length - 1], "rx");
          await tick();

          const lines = pi.notifyLog
            .map((entry) => entry.message)
            .filter((message) => message.includes("alice"));
          assert.deepEqual(
            lines,
            idle ? [] : [`[inter-agent] alice to rx: ${waiting}`],
          );
          const boxes = pi.messages.filter((m) =>
            ["inter-agent-message", "inter-agent-mailbox"].includes(
              m.message.customType,
            ),
          );
          assert.equal(boxes.length, idle ? 1 : 0);
        },
      );
    }
  }
});

test("a debounced arrival keeps its status line until the notice appears", async () => {
  await withEnv(
    { project: { deliveryMode: "queued", mailboxNoticeDebounceMs: 5000 } },
    async ({ pi, listeners }) => {
      await interAgentCommand(pi).handler("connect rx", pi.ctx);
      emitDirectMsg(listeners[listeners.length - 1], "rx");
      await tick();
      assert.equal(mailboxNotices(pi).length, 0);
      assert.ok(
        pi.notifyLog.some((entry) =>
          entry.message.includes("queued in mailbox"),
        ),
      );
    },
  );
});

test("a duplicate arrival only reports the duplicate", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      await interAgentCommand(pi).handler("connect rx", pi.ctx);
      pi.ctx.idle = false;
      const listener = listeners[listeners.length - 1];
      emitMsg(listener, "m1", "alice", "one");
      pi.notifyLog.length = 0;
      emitMsg(listener, "m1", "alice", "one");
      await tick();
      assert.equal(pi.notifyLog.length, 1);
      assert.ok(pi.notifyLog[0].message.includes("ignored duplicate message"));
    },
  );
});

test("a collapsed message previews its first lines at the current width", async () => {
  await withEnv({ project: {} }, async ({ pi }) => {
    const theme = {
      bg: (_color: string, text: string) => text,
      fg: (_color: string, text: string) => text,
    };
    const render = (text: string, options: object, width = 42): string[] => {
      const renderer = pi.renderers.get("inter-agent-message") as Handler;
      const details = {
        from: "alice",
        text,
        toInfo: "to rx",
        displayContent: `FULL ${text}`,
      };
      const box = renderer({ content: "", details }, options, theme) as {
        render(width: number): string[];
      };
      return box
        .render(width)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(1);
    };
    const keyHint = (key: string, description: string) =>
      `<${key}> ${description}`;

    assert.deepEqual(render("short", { expanded: false }), [
      "from alice to rx • 5 chars",
      "short",
    ]);
    // One long line without breaks is cut after wrapping, from its start.
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const lines = render(long, { expanded: false, keyHint }, 60);
    assert.equal(lines.length, 5);
    assert.ok(lines[1].startsWith("word0 word1"));
    assert.match(
      lines[4],
      /^… \d+ more lines \(<app\.tools\.expand> to expand\)$/,
    );
    // Older Pi versions pass no key hint.
    assert.match(
      render("1\n2\n3\n4", { expanded: false })[4],
      /^… 1 more line$/,
    );
    assert.equal(render(long, { expanded: true }, 1000)[0], `FULL ${long}`);
  });
});

test("a sent message is confirmed in a status line only while busy", async () => {
  for (const idle of [true, false]) {
    await withEnv({ project: {} }, async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      listeners[0].emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      pi.ctx.idle = idle;
      pi.notifyLog.length = 0;
      await cmd.handler("send bob hello", pi.ctx);
      assert.deepEqual(
        pi.notifyLog.map((entry) => entry.message),
        idle ? [] : ["[inter-agent] sent: to bob"],
      );
      const sent = pi.messages.filter(
        (m) => m.message.customType === "inter-agent-message",
      );
      assert.equal(sent.length, 1);
    });
  }
});

test("explicit connect notifies before server readiness resolves", async () => {
  await withEnv({ project: { deliveryMode: "queued" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);
    const pending = cmd.handler("connect rx --label worker", pi.ctx);

    assert.deepEqual(pi.notifyLog, [
      {
        message:
          '[inter-agent] connecting: to inter-agent message bus as "rx" (worker)',
        type: "info",
      },
    ]);

    await pending;
    assert.equal(pi.notifyLog.length, 1);
  });
});

test("invalid connect usage does not show progress", async () => {
  await withEnv({ project: { deliveryMode: "queued" } }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);
    await cmd.handler("connect rx one two", pi.ctx);

    assert.equal(pi.notifyLog.length, 1);
    assert.equal(pi.notifyLog[0]?.type, "error");
    assert.ok(!pi.notifyLog[0]?.message.includes("connecting"));
  });
});

test("connection transitions notify the model without triggering a turn", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();

      const connected = connectionStatuses(pi);
      assert.equal(connected.length, 1);
      assert.equal(
        connected[0].message.content,
        'Connected to inter-agent message bus as "rx".',
      );
      assert.equal(connected[0].message.display, true);
      assert.deepEqual(connected[0].message.details, {
        status: "connected",
      });
      assert.ok(pi.renderers.has("inter-agent-status"));
      assert.deepEqual(connected[0].options, {
        triggerTurn: false,
        deliverAs: "followUp",
      });
      assert.deepEqual(pi.notifyLog, [
        {
          message:
            '[inter-agent] connecting: to inter-agent message bus as "rx"',
          type: "info",
        },
      ]);

      await cmd.handler("disconnect", pi.ctx);
      const statuses = connectionStatuses(pi);
      assert.equal(statuses.length, 2);
      assert.equal(
        statuses[1].message.content,
        "Disconnected from inter-agent message bus.",
      );
      assert.equal(statuses[1].message.display, true);
      assert.deepEqual(statuses[1].message.details, {
        status: "disconnected",
      });
      assert.deepEqual(statuses[1].options, {
        triggerTurn: false,
        deliverAs: "followUp",
      });
      assert.equal(pi.ctx.lastStatusText(), undefined);
      assert.deepEqual(pi.notifyLog, [
        {
          message:
            '[inter-agent] connecting: to inter-agent message bus as "rx"',
          type: "info",
        },
      ]);

      // Repeating disconnect while already disconnected keeps the model quiet.
      await cmd.handler("disconnect", pi.ctx);
      assert.equal(connectionStatuses(pi).length, 2);
      assert.deepEqual(pi.notifyLog, [
        {
          message:
            '[inter-agent] connecting: to inter-agent message bus as "rx"',
          type: "info",
        },
      ]);
    },
  );
});

test("system prompt stays identical across connection changes", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      const prompt = async (): Promise<string> => {
        const [handler] = pi.handlers.get("before_agent_start") ?? [];
        assert.ok(handler, "before_agent_start handler not registered");
        const result = (await handler({ systemPrompt: "BASE" }, pi.ctx)) as {
          systemPrompt: string;
        };
        return result.systemPrompt;
      };
      const welcome = async (): Promise<void> => {
        const listener = listeners[listeners.length - 1];
        listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
      };

      const initial = await prompt();
      assert.ok(initial.startsWith("BASE\n\n"));
      assert.match(initial, /inter_agent_send/);

      await cmd.handler("connect first-name", pi.ctx);
      await welcome();
      assert.equal(await prompt(), initial);

      await cmd.handler("rename second-name", pi.ctx);
      await welcome();
      const statuses = connectionStatuses(pi);
      assert.match(
        statuses[statuses.length - 1].message.content,
        /second-name/,
      );
      assert.equal(await prompt(), initial);

      await cmd.handler("disconnect", pi.ctx);
      assert.equal(await prompt(), initial);
    },
  );
});

test("uses structured systemPromptOptions section when available without forcing raw prompt", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      const [handler] = pi.handlers.get("before_agent_start") ?? [];
      assert.ok(handler, "before_agent_start handler not registered");

      const runStructured = async (): Promise<string> => {
        const sections: Record<string, string> = {};
        const result = await handler(
          {
            systemPrompt: "BASE",
            systemPromptOptions: { sections },
          },
          pi.ctx,
        );
        assert.equal(result, undefined);
        assert.ok(sections.inter_agent);
        return sections.inter_agent;
      };

      const initial = await runStructured();
      assert.match(initial, /inter_agent_send/);
      assert.ok(!initial.startsWith("\n"));

      await cmd.handler("connect first-name", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      assert.equal(await runStructured(), initial);

      // Falls back to returning systemPrompt when an earlier handler already forced one.
      const forcedSections: Record<string, string> = {};
      const forcedResult = (await handler(
        {
          systemPrompt: "FORCED",
          systemPromptOptions: {
            sections: forcedSections,
            forceSystemPrompt: "FORCED",
          },
        },
        pi.ctx,
      )) as { systemPrompt: string };
      assert.ok(forcedResult.systemPrompt.startsWith("FORCED\n\n"));
      assert.equal(forcedSections.inter_agent, undefined);
    },
  );
});

test("automatic listener reconnect emits one connected status", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      assert.equal(connectionStatuses(pi).length, 1);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");

      // The Python listener re-emits welcome after each automatic reconnect
      // under the same identity; only the initial welcome is reported.
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      assert.equal(connectionStatuses(pi).length, 1);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");
    },
  );
});

test("replacing a listener emits one completed connection status", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect a", pi.ctx);
      const listener1 = listeners[listeners.length - 1];
      listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();

      await cmd.handler("connect b", pi.ctx);
      const listener2 = listeners[listeners.length - 1];
      listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();

      const statuses = connectionStatuses(pi);
      assert.equal(statuses.length, 2);
      assert.equal(
        statuses[0].message.content,
        'Connected to inter-agent message bus as "a".',
      );
      assert.equal(
        statuses[1].message.content,
        'Connected to inter-agent message bus as "b".',
      );
      assert.deepEqual(pi.notifyLog, [
        {
          message:
            '[inter-agent] connecting: to inter-agent message bus as "a"',
          type: "info",
        },
        {
          message:
            '[inter-agent] connecting: to inter-agent message bus as "b"',
          type: "info",
        },
      ]);
    },
  );
});

test("connection messages color the leading state word", async () => {
  await withEnv({ project: {} }, async ({ pi }) => {
    const theme = {
      bg: (_color: string, text: string) => text,
      fg: (color: string, text: string) => `<${color}>${text}</>`,
      bold: (text: string) => text,
    };
    const render = (content: string, status: string): string => {
      const renderer = pi.renderers.get("inter-agent-status") as Handler;
      const message = { content, details: { status } };
      const box = renderer(message, { expanded: false }, theme) as {
        render(width: number): string[];
      };
      return box.render(200).join("\n");
    };
    const body = "<customMessageText> now</>";
    assert.ok(
      render("Connected now", "connected").includes(
        `<success>Connected</>${body}`,
      ),
    );
    assert.ok(
      render("Disconnected now", "disconnected").includes(
        `<customMessageText>Disconnected</>${body}`,
      ),
    );
    assert.ok(
      render("Disconnected now", "lost").includes(
        `<warning>Disconnected</>${body}`,
      ),
    );
  });
});

test("unexpected listener exit notifies the model of disconnection", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      listener.exit(0);
      await tick();

      const statuses = connectionStatuses(pi);
      assert.equal(statuses.length, 2);
      assert.equal(statuses[1].message.customType, "inter-agent-status");
      assert.equal(
        statuses[1].message.content,
        "Disconnected from inter-agent message bus.",
      );
      assert.equal(statuses[1].message.display, true);
      assert.deepEqual(statuses[1].message.details, { status: "lost" });
      assert.deepEqual(statuses[1].options, {
        triggerTurn: false,
        deliverAs: "followUp",
      });
    },
  );
});

test("unexpected listener failure uses one status notification", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      listener.exit(7);
      await tick();

      const statuses = connectionStatuses(pi);
      assert.equal(statuses.length, 2);
      assert.match(
        statuses[1].message.content,
        /^Disconnected from inter-agent message bus\. Listener exited: code 7\./,
      );
      assert.equal(
        pi.notifyLog.some((entry) => entry.message.includes("listener exited")),
        false,
      );
    },
  );
});

test("listener disconnect and reconnect preserve unread mailbox state", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener1 = listeners[listeners.length - 1];
      emitDirectMsg(listener1, "rx");
      await tick();

      // Disconnect, then reconnect within the same extension runtime.
      await cmd.handler("disconnect", pi.ctx);
      await cmd.handler("connect rx", pi.ctx);
      const listener2 = listeners[listeners.length - 1];
      listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();

      // The mailbox was not cleared by stop/start: m1 remains unread until the
      // explicit read tool consumes it after reconnect.
      const read = (await readTool(pi).execute(
        "c",
        {},
        undefined,
        undefined,
        pi.ctx,
      )) as {
        details: { read: { id: string; body: string }[] };
      };
      assert.equal(read.details.read.length, 1);
      assert.equal(read.details.read[0].id, "m1");
      assert.equal(read.details.read[0].body, MARKER);
    },
  );
});

test("malformed frame followed by a valid frame both handle correctly", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      // A malformed frame (no msg_id) then a valid frame in the same chunk.
      listener.emitStdout(
        Buffer.concat([
          Buffer.from(
            JSON.stringify({ op: "msg", from_name: "x", text: "bad" }) + "\n",
          ),
          Buffer.from(
            JSON.stringify({
              op: "msg",
              msg_id: "good",
              from_name: "alice",
              text: MARKER,
            }) + "\n",
          ),
        ]).toString(),
      );
      await tick();

      const droppedNotify = pi.notifyLog.find((n) =>
        n.message.includes("without a valid msg_id"),
      );
      assert.ok(droppedNotify, "malformed frame did not warn");
      const read = (await readTool(pi).execute(
        "c",
        {},
        undefined,
        undefined,
        pi.ctx,
      )) as {
        details: { read: { id: string }[] };
      };
      assert.equal(read.details.read.length, 1);
      assert.equal(read.details.read[0].id, "good");
    },
  );
});

test("pending settlement before shutdown never flushes", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      // Hold a notice pending while active, then shut down before terminal
      // settlement can flush it.
      pi.ctx.idle = false;
      pi.ctx.pendingMessages = true;
      listener.emitStdout(
        JSON.stringify({
          op: "msg",
          msg_id: "m1",
          from_name: "alice",
          text: MARKER,
        }) + "\n",
      );
      await tick();
      await runHandler(pi, "agent_settled");
      // session_shutdown (in finally) runs after this; flush must not happen.
      await runHandler(pi, "session_shutdown");
      await tick(50);
      assert.ok(
        !pi.messages.some(
          (m) => m.message.customType === "inter-agent-mailbox",
        ),
      );
    },
  );
});

test("compaction_end flushes immediate arrivals held during manual compaction", async () => {
  await withEnv(
    { project: { deliveryMode: "immediate" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      pi.ctx.idle = false;
      listener.emitStdout(
        JSON.stringify({
          op: "msg",
          msg_id: "m1",
          from_name: "alice",
          text: MARKER,
        }) + "\n",
      );
      await tick();
      assert.equal(inboundMessages(pi).length, 0);

      pi.ctx.idle = true;
      await runHandler(pi, "session_compact", {
        reason: "manual",
        fromExtension: false,
        willRetry: false,
      });
      await tick();
      assert.equal(inboundMessages(pi).length, 1);
      assert.equal(inboundMessages(pi)[0].options.triggerTurn, true);
    },
  );
});

test("session_compact_failed flushes immediate arrivals after compaction clears", async () => {
  await withEnv(
    { project: { deliveryMode: "immediate" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      pi.ctx.idle = false;
      listener.emitStdout(
        JSON.stringify({
          op: "msg",
          msg_id: "m1",
          from_name: "alice",
          text: MARKER,
        }) + "\n",
      );
      await tick();
      assert.equal(inboundMessages(pi).length, 0);

      pi.ctx.idle = true;
      await runHandler(pi, "session_compact_failed", {
        reason: "manual",
        aborted: true,
        willRetry: false,
        fromExtension: false,
      });
      await tick();
      assert.equal(inboundMessages(pi).length, 1);
    },
  );
});

test("a busy agent receives immediate arrivals when its turn ends", async () => {
  await withEnv(
    { project: { deliveryMode: "immediate" } },
    async ({ pi, listeners }) => {
      await interAgentCommand(pi).handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      pi.ctx.idle = false;
      for (const id of ["m1", "m2"]) {
        listener.emitStdout(
          JSON.stringify({
            op: "msg",
            msg_id: id,
            from_name: "alice",
            text: id,
          }) + "\n",
        );
      }
      await tick();
      assert.equal(inboundMessages(pi).length, 0);

      // These turns lead to no further turn, so the messages keep waiting.
      for (const stopReason of ["error", "aborted"]) {
        await runHandler(
          pi,
          "turn_end",
          { message: { role: "assistant", stopReason } },
          pi.ctx,
        );
      }
      const turnEnd = { message: { role: "assistant", stopReason: "toolUse" } };
      await runHandler(pi, "turn_end", turnEnd, {
        signal: AbortSignal.abort(),
      });
      assert.equal(inboundMessages(pi).length, 0);

      await runHandler(pi, "turn_end", turnEnd, pi.ctx);
      await runHandler(pi, "turn_end", turnEnd, pi.ctx);
      pi.ctx.idle = true;
      await runHandler(pi, "agent_settled");
      assert.deepEqual(
        inboundMessages(pi).map((m) => [
          (m.message.details as { text: string }).text,
          m.options,
        ]),
        [
          ["m1", { triggerTurn: false, deliverAs: "steer" }],
          ["m2", { triggerTurn: true, deliverAs: "steer" }],
        ],
      );
    },
  );
});

test("agent_settled flushes a pending queued notice at most once", async () => {
  await withEnv(
    { project: { deliveryMode: "queued" } },
    async ({ pi, listeners }) => {
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      // Hold a notice pending while the agent is active.
      pi.ctx.idle = false;
      pi.ctx.pendingMessages = true;
      listener.emitStdout(
        JSON.stringify({
          op: "msg",
          msg_id: "m1",
          from_name: "alice",
          text: MARKER,
        }) + "\n",
      );
      await tick();
      assert.ok(
        !pi.messages.some(
          (m) => m.message.customType === "inter-agent-mailbox",
        ),
      );

      // Once fully settled, the handler flushes exactly one notice.
      pi.ctx.idle = true;
      pi.ctx.pendingMessages = false;
      await runHandler(pi, "agent_settled");
      await tick();
      const notices = pi.messages.filter(
        (m) => m.message.customType === "inter-agent-mailbox",
      );
      assert.equal(notices.length, 1);
      assert.ok(!JSON.stringify(notices[0].message.details).includes(MARKER));
      assert.equal(notices[0].options.triggerTurn, true);
    },
  );
});

// ── Same-process reload handoff wiring ──────────────────────────────────────

function emitMsg(
  listener: FakeChildProcess,
  msgId: string,
  fromName: string,
  body: string,
  extra: Record<string, unknown> = {},
): void {
  listener.emitStdout(
    JSON.stringify({
      op: "msg",
      msg_id: msgId,
      from_name: fromName,
      text: body,
      ...extra,
    }) + "\n",
  );
}

function mailboxNotices(pi: FakePi): RecordedMessage[] {
  return pi.messages.filter(
    (m) => m.message.customType === "inter-agent-mailbox",
  );
}

function connectionStatuses(pi: FakePi): RecordedMessage[] {
  return pi.messages.filter(
    (m) => m.message.customType === "inter-agent-status",
  );
}

test("ordinary command-connected identity reconnects exactly once across reload via transcript-restored state", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        // Established command-connected identity: rx, durable in the transcript.
        const stateEntry = pi.branch.find(
          (e) => e.customType === "inter-agent-state",
        );
        assert.deepEqual(stateEntry?.data, {
          name: "rx",
          label: null,
          connected: true,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });

        emitMsg(listener1, "d1", "alice", `${MARKER}-d1`, { to: "rx" });
        emitMsg(listener1, "b1", "bob", `${MARKER}-b1`);
        emitMsg(listener1, "c1", "cara", `${MARKER}-c1`, {
          channel: "updates",
        });
        await tick();
        const noticesBefore = mailboxNotices(pi).length;

        // No flag, so reconnect must come from transcript-restored connected state.
        pi.setFlagValue(undefined);
        const listenersBefore = listeners.length;
        // Reload: shutdown stops the OLD listener first (preserving durable
        // connected state), exports to the carrier, then clears the old mailbox.
        const statusesBeforeReload = connectionStatuses(pi).length;
        assert.equal(statusesBeforeReload, 1);
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        // The old listener process is gone; exactly one listener has been stopped.
        assert.equal(listeners.length, listenersBefore);
        assert.equal(listener1.signalCode, "SIGTERM");
        // Durable connected routing state was preserved for the reload start, so
        // the existing session_start connection branch reconnects.
        const reloadedState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.deepEqual(reloadedState?.data, {
          name: "rx",
          label: null,
          connected: true,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });

        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        // The matching reload start starts exactly one replacement listener (+1),
        // under the same routing name, with no overlap or second replacement.
        assert.equal(listeners.length, listenersBefore + 1);
        const listener2 = listeners[listeners.length - 1];
        listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        // The restored reconnect under the same identity stays silent.
        assert.equal(connectionStatuses(pi).length, statusesBeforeReload);
        assert.equal(pi.ctx.lastStatusText(), "IA: rx ✉️x3 🌐 ");
        const finalState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.deepEqual(finalState?.data, {
          name: "rx",
          label: null,
          connected: true,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });

        // The old unread IDs survive in the mailbox; bodies surface only on read.
        const read = (await readTool(pi).execute(
          "c",
          {},
          undefined,
          undefined,
          pi.ctx,
        )) as {
          details: {
            read: {
              id: string;
              body: string;
              kind: string;
              channel?: string;
            }[];
          };
        };
        assert.equal(read.details.read.length, 3);
        assert.deepEqual(
          read.details.read.map((m) => m.id),
          ["d1", "b1", "c1"],
        );
        assert.equal(read.details.read[0].body, `${MARKER}-d1`);
        assert.equal(read.details.read[2].kind, "channel");
        assert.equal(read.details.read[2].channel, "updates");

        // No duplicate awareness turn for the notice that already entered context.
        assert.equal(mailboxNotices(pi).length, noticesBefore);
        // No manual reconnect was issued to satisfy reload continuity.
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("startup --inter-agent flag identity reconnects exactly once across reload", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        // The flag takes precedence over transcript state; it is reapplied on every
        // session_start reason including reload.
        pi.setFlagValue("worker-a");
        await runHandler(pi, "session_start", {}, pi.ctx);
        await tick();
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        const statusesBeforeReload = connectionStatuses(pi).length;
        assert.equal(statusesBeforeReload, 1);

        emitMsg(listener1, "f1", "alice", `${MARKER}-f1`, { to: "worker-a" });
        await tick();
        const noticesBefore = mailboxNotices(pi).length;

        const listenersBefore = listeners.length;
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        assert.equal(listener1.signalCode, "SIGTERM");
        // Reload preserves the connected identity in the transcript for the
        // matching flag start to recognize as a same-identity reconnect.
        const preservedState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.deepEqual(preservedState?.data, {
          name: "worker-a",
          label: null,
          connected: true,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        // The flag branch reconnects exactly once under the same flag name.
        assert.equal(listeners.length, listenersBefore + 1);
        const listener2 = listeners[listeners.length - 1];
        listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        // Reconnecting under the same flag identity stays silent.
        assert.equal(connectionStatuses(pi).length, statusesBeforeReload);
        assert.equal(pi.ctx.lastStatusText(), "IA: worker-a ✉️x1 🌐 ");
        const finalState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.deepEqual(finalState?.data, {
          name: "worker-a",
          label: null,
          connected: true,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });

        const read = (await readTool(pi).execute(
          "c",
          {},
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: { id: string; body: string }[] } };
        assert.equal(read.details.read.length, 1);
        assert.equal(read.details.read[0].id, "f1");
        assert.equal(read.details.read[0].body, `${MARKER}-f1`);
        assert.equal(mailboxNotices(pi).length, noticesBefore);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("startup flag reports a changed routing name after a connected session", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx --label worker", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        assert.equal(connectionStatuses(pi).length, 1);

        // The same transcript reconnects under a different startup-flag name.
        pi.setFlagValue("other");
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        const listener2 = listeners[listeners.length - 1];
        listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();

        // A changed identity is still reported.
        const statuses = connectionStatuses(pi);
        assert.equal(statuses.length, 2);
        assert.equal(
          statuses[1].message.content,
          'Connected to inter-agent message bus as "other".',
        );
        assert.equal(pi.ctx.lastStatusText(), "IA: other 🌐 ");
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("startup flag reports a dropped label after a connected session", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx --label worker", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        assert.equal(connectionStatuses(pi).length, 1);

        // The flag carries no label, so the same name with a changed label is
        // not the same identity.
        pi.setFlagValue("rx");
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        const listener2 = listeners[listeners.length - 1];
        listener2.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();

        const statuses = connectionStatuses(pi);
        assert.equal(statuses.length, 2);
        assert.equal(
          statuses[1].message.content,
          'Connected to inter-agent message bus as "rx".',
        );
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("failed silent reload reconnect reports the connect failure", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        const statusesBeforeReload = connectionStatuses(pi).length;

        pi.setFlagValue(undefined);
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        const listener2 = listeners[listeners.length - 1];
        const notificationsBeforeFailure = pi.notifyLog.length;
        listener2.emitStdout(
          JSON.stringify({
            op: "error",
            code: "NAME_TAKEN",
            message: "name is already connected",
          }) + "\n",
        );
        await tick();

        // The rejected silent reconnect still notifies the user as a failure.
        const failures = pi.notifyLog
          .slice(notificationsBeforeFailure)
          .filter((entry) =>
            entry.message.includes("[inter-agent] connect failed"),
          );
        assert.equal(failures.length, 1);
        assert.ok(failures[0].message.includes("NAME_TAKEN"));
        assert.equal(failures[0].type, "error");
        assert.equal(connectionStatuses(pi).length, statusesBeforeReload);
        const finalState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.equal(
          (finalState?.data as { connected?: boolean } | undefined)?.connected,
          false,
        );
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("failed silent flag reload reconnect reports the listener exit", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        pi.setFlagValue("worker-a");
        await runHandler(pi, "session_start", {}, pi.ctx);
        await tick();
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        const statusesBeforeReload = connectionStatuses(pi).length;

        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        const listener2 = listeners[listeners.length - 1];
        const notificationsBeforeFailure = pi.notifyLog.length;
        listener2.exit(1);
        await tick();

        // A silent reconnect whose listener exits still reports the failure.
        const failures = pi.notifyLog
          .slice(notificationsBeforeFailure)
          .filter((entry) =>
            entry.message.includes("[inter-agent] listener exited"),
          );
        assert.equal(failures.length, 1);
        assert.ok(failures[0].message.includes("code 1"));
        assert.equal(failures[0].type, "warning");
        assert.equal(connectionStatuses(pi).length, statusesBeforeReload);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("mailbox restore itself does not start a listener or change routing identity", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        emitMsg(listener1, "r1", "alice", `${MARKER}-r1`, { to: "rx" });
        await tick();
        const noticesBefore = mailboxNotices(pi).length;

        // Export a handoff, but simulate a reload start WITHOUT a transcript
        // reconnect path (no flag, durable state cleared) so restore alone runs.
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        // Wipe the durable connected state and pin the flag off so the
        // session_start connection branch will not fire.
        pi.branch.length = 0;
        pi.setFlagValue(undefined);
        const listenersBefore = listeners.length;
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        // Restore consumed the carrier and reloaded unread; it started no listener.
        assert.equal(listeners.length, listenersBefore);
        assert.equal(carrier.slot, null);
        const read = (await readTool(pi).execute(
          "c",
          {},
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: { id: string; body: string }[] } };
        assert.equal(read.details.read.length, 1);
        assert.equal(read.details.read[0].body, `${MARKER}-r1`);
        // Restore alone does not duplicate the already-delivered notice.
        assert.equal(mailboxNotices(pi).length, noticesBefore);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("reload restores exactly one body-free awareness notice for a pre-reload pending notice", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener = listeners[listeners.length - 1];
        listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();

        // Hold a notice pending while the agent is active so no awareness turn
        // has entered context before reload.
        pi.ctx.idle = false;
        pi.ctx.pendingMessages = true;
        emitMsg(listener, "p1", "alice", `${MARKER}-p1`, { to: "rx" });
        await tick();
        assert.equal(mailboxNotices(pi).length, 0);

        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        // After reload, the new runtime is idle; the pending notice flushes once.
        pi.ctx.idle = true;
        pi.ctx.pendingMessages = false;
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();

        const notices = mailboxNotices(pi);
        assert.equal(notices.length, 1);
        assert.equal(notices[0].options.triggerTurn, true);
        assert.ok(!JSON.stringify(notices[0].message.details).includes(MARKER));
        // The restored unread is still readable.
        const read = (await readTool(pi).execute(
          "c",
          {},
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: { id: string; body: string }[] } };
        assert.equal(read.details.read[0].id, "p1");
        assert.equal(read.details.read[0].body, `${MARKER}-p1`);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("non-reload shutdown/start reasons clear the handoff and start empty", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener = listeners[listeners.length - 1];
        listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        emitMsg(listener, "g1", "alice", `${MARKER}-g1`, { to: "rx" });
        await tick();

        // A terminated-process analog: shutdown reason "quit" clears the handoff,
        // and a later "resume" start (new process) does not restore it.
        await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
        assert.equal(carrier.slot, null);
        await runHandler(pi, "session_start", { reason: "resume" }, pi.ctx);
        await tick();
        assert.equal(carrier.slot, null);

        const read = (await readTool(pi).execute(
          "c",
          { ids: ["g1"] },
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: unknown[]; missing: string[] } };
        assert.equal(read.details.read.length, 0);
        assert.deepEqual(read.details.missing, ["g1"]);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

// ── Reconnect by session identity ────────────────────────────────

/** Connect a session as "rx" without the startup flag. */
async function connectRx(
  pi: FakePi,
  listeners: FakeChildProcess[],
): Promise<FakeChildProcess> {
  await interAgentCommand(pi).handler("connect rx", pi.ctx);
  const listener = listeners[listeners.length - 1];
  listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
  await tick();
  return listener;
}

function savedState(pi: FakePi): unknown {
  return pi.branch
    .slice()
    .reverse()
    .find((e) => e.customType === "inter-agent-state")?.data;
}

function savedConnected(pi: FakePi): boolean | undefined {
  return (savedState(pi) as { connected?: boolean } | undefined)?.connected;
}

// Pi reports "startup" when a session is reopened in a new process and
// "resume" when the user switches back to it.
for (const [left, reopened] of [
  ["quit", "startup"],
  ["new", "resume"],
  ["resume", "resume"],
  ["fork", "resume"],
]) {
  test(`a connected session left by ${left} reconnects once when reopened`, async () => {
    await withEnv({}, async ({ pi, listeners }) => {
      const listener1 = await connectRx(pi, listeners);
      const statuses = connectionStatuses(pi).length;

      await runHandler(pi, "session_shutdown", { reason: left }, pi.ctx);
      assert.equal(listener1.signalCode, "SIGTERM");
      assert.equal(listeners.length, 1);

      await runHandler(pi, "session_start", { reason: reopened }, pi.ctx);
      await tick();
      assert.equal(listeners.length, 2);
      assert.deepEqual(listeners[1].spawnArgs, ["connect", "rx"]);
      listeners[1].emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
      await tick();
      assert.equal(savedConnected(pi), true);
      assert.equal(pi.ctx.lastStatusText(), "IA: rx 🌐 ");
      assert.equal(connectionStatuses(pi).length, statuses);
    });
  });
}

for (const [copy, sessionId, sessionFile] of [
  // /fork, /clone, --fork and forked subagents get a new session ID.
  ["a forked session", "fork-1", "/sessions/fork-1.jsonl"],
  // A byte-for-byte copy keeps the ID, but not the file.
  ["a copied file", "reload-session-1", "/tmp/copy/session.jsonl"],
]) {
  test(`${copy} starts disconnected and silent`, async () => {
    for (const reason of ["startup", "fork", "resume"]) {
      await withEnv({}, async ({ pi, listeners }) => {
        await connectRx(pi, listeners);
        await runHandler(pi, "session_shutdown", { reason: "fork" }, pi.ctx);
        const statuses = connectionStatuses(pi).length;
        const notices = pi.notifyLog.length;

        pi.ctx.sessionId = sessionId;
        pi.ctx.sessionFile = sessionFile;
        await runHandler(pi, "session_start", { reason }, pi.ctx);
        await tick();
        assert.equal(listeners.length, 1);
        assert.equal(connectionStatuses(pi).length, statuses);
        assert.equal(pi.notifyLog.length, notices);

        // The original's name is not presented as this session's own.
        const whoami = (await pi.tools
          .get("inter_agent_whoami")!
          .execute("c", {}, undefined, undefined, pi.ctx)) as {
          details: { saved_name: string | null; saved_connected: boolean };
        };
        assert.equal(whoami.details.saved_name, null);
        assert.equal(whoami.details.saved_connected, false);

        // Joining on request makes the connection its own from then on.
        await interAgentCommand(pi).handler("connect copy", pi.ctx);
        listeners[1].emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
        await tick();
        assert.deepEqual(listeners[2].spawnArgs, ["connect", "copy"]);
      });
    }
  });
}

test("the startup flag connects a forked session", async () => {
  await withEnv({}, async ({ pi, listeners }) => {
    await connectRx(pi, listeners);
    await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
    pi.ctx.sessionId = "fork-1";
    pi.ctx.sessionFile = "/sessions/fork-1.jsonl";
    pi.setFlagValue("worker-a");
    await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
    await tick();
    assert.equal(listeners.length, 2);
    assert.deepEqual(listeners[1].spawnArgs, ["connect", "worker-a"]);
  });
});

test("state saved without a session identity does not reconnect", async () => {
  await withEnv({}, async ({ pi, listeners }) => {
    pi.branch.push({
      type: "custom",
      customType: "inter-agent-state",
      data: { name: "rx", label: null, connected: true },
    });
    await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
    await tick();
    assert.equal(listeners.length, 0);
  });
});

test("an explicit disconnect stays disconnected after quitting and reopening", async () => {
  await withEnv({}, async ({ pi, listeners }) => {
    await connectRx(pi, listeners);
    await interAgentCommand(pi).handler("disconnect", pi.ctx);
    await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
    await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
    await tick();
    assert.equal(listeners.length, 1);
    assert.equal(savedConnected(pi), false);
  });
});

test("a lost, kicked or rejected connection stays disconnected after quitting and reopening", async () => {
  const failures: ((listener: FakeChildProcess) => void)[] = [
    (listener) => listener.exit(1),
    ...["KICKED", "NAME_TAKEN"].map(
      (code) => (listener: FakeChildProcess) =>
        listener.emitStdout(
          JSON.stringify({ op: "error", code, message: "no" }) + "\n",
        ),
    ),
  ];
  for (const fail of failures) {
    await withEnv({}, async ({ pi, listeners }) => {
      fail(await connectRx(pi, listeners));
      await tick();
      await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
      await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
      await tick();
      assert.equal(listeners.length, 1);
      assert.equal(savedConnected(pi), false);
    });
  }
});

test("a reopened session whose name was taken reports it once and gives up", async () => {
  await withEnv({}, async ({ pi, listeners }) => {
    await connectRx(pi, listeners);
    await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
    const notices = pi.notifyLog.length;
    await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
    await tick();
    listeners[1].emitStdout(
      JSON.stringify({ op: "error", code: "NAME_TAKEN", message: "taken" }) +
        "\n",
    );
    await tick();
    assert.equal(pi.notifyLog.length, notices + 1);
    assert.ok(pi.notifyLog[notices].message.includes("NAME_TAKEN"));
    assert.equal(listeners.length, 2);
    assert.equal(savedConnected(pi), false);
  });
});

test("reload handoff bodies never reach notices, settings entries, or diagnostics", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener = listeners[listeners.length - 1];
        listener.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        emitMsg(listener, "s1", "alice", `${MARKER}-secret`, { to: "rx" });
        await tick();

        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();

        // The carrier holds the body in process memory only; it never appears in
        // Pi messages, branch entries, or notifications.
        for (const recorded of pi.messages) {
          assert.ok(!JSON.stringify(recorded).includes(`${MARKER}-secret`));
        }
        for (const entry of pi.branch) {
          assert.ok(!JSON.stringify(entry).includes(`${MARKER}-secret`));
        }
        for (const n of pi.notifyLog) {
          assert.ok(!n.message.includes(`${MARKER}-secret`));
        }
        // The body surfaces only through an explicit read.
        const read = (await readTool(pi).execute(
          "c",
          {},
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: { body: string }[] } };
        assert.equal(read.details.read[0].body, `${MARKER}-secret`);
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
  }
});

test("reload fails closed when stopListener cannot stop the old listener (hung child)", async () => {
  const carrier = new FakeCarrier();
  _setReloadCarrierForTest(carrier);
  _setStopTimeoutsForTest(10, 10);
  try {
    await withEnv(
      { project: { deliveryMode: "queued" } },
      async ({ pi, listeners }) => {
        const cmd = interAgentCommand(pi);
        await cmd.handler("connect rx", pi.ctx);
        const listener1 = listeners[listeners.length - 1];
        listener1.emitStdout(JSON.stringify({ op: "welcome" }) + "\n");
        await tick();
        emitMsg(listener1, "h1", "alice", `${MARKER}-hung`, { to: "rx" });
        await tick();
        const noticesBefore = mailboxNotices(pi).length;

        // Make the child ignore kill so stopListener times out and returns false.
        listener1.hangOnKill = true;
        pi.setFlagValue(undefined);
        const listenersBefore = listeners.length;

        // Reload shutdown: stop times out → no handoff exported, carrier cleared,
        // durable connected state cleared so matching start cannot reconnect.
        await runHandler(pi, "session_shutdown", { reason: "reload" }, pi.ctx);
        assert.equal(carrier.slot, null); // no body handoff
        const failState = pi.branch
          .slice()
          .reverse()
          .find((e) => e.customType === "inter-agent-state");
        assert.deepEqual(failState?.data, {
          name: "rx",
          label: null,
          connected: false,
          sessionId: pi.ctx.sessionId,
          sessionFile: pi.ctx.sessionFile,
        });

        // Matching reload start: no replacement listener (durable state cleared),
        // no handoff to restore, old unread unavailable to the new runtime.
        await runHandler(pi, "session_start", { reason: "reload" }, pi.ctx);
        await tick();
        assert.equal(listeners.length, listenersBefore); // no replacement started
        assert.equal(carrier.slot, null);

        const read = (await readTool(pi).execute(
          "c",
          { ids: ["h1"] },
          undefined,
          undefined,
          pi.ctx,
        )) as { details: { read: unknown[]; missing: string[] } };
        assert.equal(read.details.read.length, 0);
        assert.deepEqual(read.details.missing, ["h1"]);

        // No body disclosed in notices, diagnostics, or messages.
        for (const recorded of pi.messages) {
          assert.ok(!JSON.stringify(recorded).includes(`${MARKER}-hung`));
        }
        for (const entry of pi.branch) {
          assert.ok(!JSON.stringify(entry).includes(`${MARKER}-hung`));
        }
        for (const n of pi.notifyLog) {
          assert.ok(!n.message.includes(`${MARKER}-hung`));
        }
        // No new awareness notice for the failed reload.
        assert.equal(mailboxNotices(pi).length, noticesBefore);

        // Let the finally's shutdown stop instantly instead of timing out again.
        listener1.hangOnKill = false;
        listener1.kill("SIGTERM");
      },
    );
  } finally {
    _setReloadCarrierForTest(null);
    _setStopTimeoutsForTest(null, null);
  }
});

test("quitting fails closed when the listener cannot be stopped", async () => {
  _setStopTimeoutsForTest(10, 10);
  try {
    await withEnv({}, async ({ pi, listeners }) => {
      const listener = await connectRx(pi, listeners);
      listener.hangOnKill = true;
      await runHandler(pi, "session_shutdown", { reason: "quit" }, pi.ctx);
      assert.equal(savedConnected(pi), false);

      await runHandler(pi, "session_start", { reason: "startup" }, pi.ctx);
      await tick();
      assert.equal(listeners.length, 1);

      // Let the finally's shutdown stop instantly instead of timing out again.
      listener.hangOnKill = false;
      listener.kill("SIGTERM");
    });
  } finally {
    _setStopTimeoutsForTest(null, null);
  }
});

test("project TLS/data config overrides conflicting globals and propagates to listener env only", async () => {
  const secretValue = "pi-tls-propagation-test-secret";
  // Global settings carry conflicting values for every TLS/data field; the
  // project settings must override all of them, and the listener env must
  // carry exactly the project-resolved values.
  await withEnv(
    {
      global: {
        dataDir: "global-state",
        tls: false,
        tlsCert: "global-certs/cert.pem",
        tlsKey: "global-certs/key.pem",
        secret: "global-secret-must-not-appear",
      },
      project: {
        dataDir: "state",
        tls: true,
        tlsCert: "certs/tls-cert.pem",
        tlsKey: "certs/tls-key.pem",
        secret: secretValue,
      },
    },
    async ({ pi, listeners }) => {
      const projectSettingsDir = join(process.cwd(), ".pi");
      const cmd = interAgentCommand(pi);
      await cmd.handler("connect rx", pi.ctx);
      const listener = listeners[listeners.length - 1];
      const env = listener.spawnEnv as Record<string, string | undefined>;

      // Project values override the conflicting globals; paths resolve
      // relative to the project settings file and are absolute.
      assert.equal(env.INTER_AGENT_TLS, "true");
      assert.equal(env.INTER_AGENT_DATA_DIR, join(projectSettingsDir, "state"));
      assert.equal(
        env.INTER_AGENT_TLS_CERT,
        join(projectSettingsDir, "certs", "tls-cert.pem"),
      );
      assert.equal(
        env.INTER_AGENT_TLS_KEY,
        join(projectSettingsDir, "certs", "tls-key.pem"),
      );
      assert.ok(isAbsolute(env.INTER_AGENT_DATA_DIR!));
      assert.ok(isAbsolute(env.INTER_AGENT_TLS_CERT!));
      assert.ok(isAbsolute(env.INTER_AGENT_TLS_KEY!));
      assert.equal(env.INTER_AGENT_SECRET, secretValue);
      // The global values did not leak through.
      assert.notEqual(env.INTER_AGENT_TLS, "false");
      assert.notEqual(
        env.INTER_AGENT_DATA_DIR,
        join(projectSettingsDir, "global-state"),
      );
      assert.ok(!env.INTER_AGENT_TLS_CERT?.includes("global-certs"));
      assert.ok(!env.INTER_AGENT_TLS_KEY?.includes("global-certs"));
      assert.notEqual(env.INTER_AGENT_SECRET, "global-secret-must-not-appear");

      // The listener command carries only the connect subcommand and name;
      // TLS paths and the secret are environment-only, never argv.
      assert.deepEqual(listener.spawnArgs, ["connect", "rx"]);
      for (const arg of listener.spawnArgs as string[]) {
        assert.ok(!arg.includes(secretValue));
        assert.ok(!arg.includes("tls-cert.pem"));
        assert.ok(!arg.includes("tls-key.pem"));
        assert.ok(!arg.includes("global-secret-must-not-appear"));
      }
      // Secret absent from notifications/diagnostics emitted so far.
      for (const n of pi.notifyLog) {
        assert.ok(!n.message.includes(secretValue));
        assert.ok(!n.message.includes("global-secret-must-not-appear"));
      }
    },
  );
});

// ── Flush command ───────────────────────────────────────────────────────────

type InboundDetails = {
  from: string;
  text: string;
  toInfo: string;
  displayContent: string;
};

function inboundDetails(entry: RecordedMessage): InboundDetails {
  return entry.message.details as InboundDetails;
}

/** Project settings that keep queued bodies in the mailbox for the test. */
const QUEUED_PROJECT = {
  deliveryMode: "queued",
  mailboxNoticeDebounceMs: 5000,
};

test("flush with no argument moves every unread message into context and clears them", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "first body",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "second body",
      channel: "ops",
    });
    await tick();

    await interAgentCommand(pi).handler("flush", pi.ctx);

    const injected = inboundMessages(pi);
    assert.equal(injected.length, 2);
    assert.deepEqual(
      injected.map((entry) => inboundDetails(entry).text),
      ["first body", "second body"],
    );
    // Each selected message uses the existing immediate-delivery representation.
    for (const entry of injected) {
      assert.equal(entry.message.customType, "inter-agent-message");
      assert.equal(entry.message.display, true);
    }
    // Earlier entries do not trigger; only the final entry starts one turn.
    assert.deepEqual(
      injected.map((entry) => entry.options.triggerTurn),
      [false, true],
    );
    // Nothing uses a follow-up delivery queue.
    assert.deepEqual(
      injected.map((entry) => entry.options.deliverAs),
      [undefined, undefined],
    );
    assert.equal(triggeredMessages(pi).length, 1);

    const notice = lastFlushNotice(pi);
    assert.equal(notice.type, "info");
    assert.ok(notice.message.includes("2 message(s) flushed to context"));
    assert.ok(notice.message.includes("0 unread remaining"));
    assert.ok(!notice.message.includes("first body"));
    assert.ok(!notice.message.includes("second body"));

    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: unknown[] } };
    assert.equal(read.details.read.length, 0);
  });
});

test("flush count selects the oldest unread messages and leaves newer ones unread", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    for (const [msgId, text] of [
      ["m1", "one"],
      ["m2", "two"],
      ["m3", "three"],
    ] as const) {
      emitMailboxMsg(listener, { msgId, from: "alice", text, to: "rx" });
    }
    await tick();

    await interAgentCommand(pi).handler("flush 1", pi.ctx);

    assert.deepEqual(
      inboundMessages(pi).map((entry) => inboundDetails(entry).text),
      ["one"],
    );
    assert.deepEqual(
      inboundMessages(pi).map((entry) => entry.options.triggerTurn),
      [true],
    );
    assert.equal(triggeredMessages(pi).length, 1);
    assert.ok(lastFlushNotice(pi).message.includes("2 unread remaining"));

    // Newer unread entries remain available to the read tool.
    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: { id: string; body: string }[] } };
    assert.deepEqual(
      read.details.read.map((entry) => entry.id),
      ["m2", "m3"],
    );
  });
});

test("flush accepts the mailbox capacity and flushes all when the count exceeds the unread total", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "one",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "two",
      to: "rx",
    });
    await tick();

    await interAgentCommand(pi).handler(`flush ${MAILBOX_MAX_UNREAD}`, pi.ctx);
    assert.equal(inboundMessages(pi).length, 2);
    assert.ok(lastFlushNotice(pi).message.includes("0 unread remaining"));

    // One above the mailbox capacity is rejected without touching the mailbox.
    emitMailboxMsg(listener, {
      msgId: "m3",
      from: "carol",
      text: "three",
      to: "rx",
    });
    await tick();
    const injectedBefore = inboundMessages(pi).length;
    await interAgentCommand(pi).handler(
      `flush ${MAILBOX_MAX_UNREAD + 1}`,
      pi.ctx,
    );
    const failure = lastFlushNotice(pi);
    assert.equal(failure.type, "error");
    assert.ok(failure.message.includes("usage: /inter-agent flush [count]"));
    assert.equal(inboundMessages(pi).length, injectedBefore);
    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: { id: string }[] } };
    assert.deepEqual(
      read.details.read.map((entry) => entry.id),
      ["m3"],
    );
  });
});

test("flush rejects malformed counts without inspecting, injecting, or removing", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "first body",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "second body",
      to: "rx",
    });
    await tick();

    const invalid = ["0", "-1", "+1", "1.5", "one", "1 2", "1x", "1e1", "0x1"];
    for (const arg of invalid) {
      await interAgentCommand(pi).handler(`flush ${arg}`, pi.ctx);
      const notice = lastFlushNotice(pi);
      assert.equal(notice.type, "error", `flush ${arg}`);
      assert.ok(
        notice.message.includes("usage: /inter-agent flush [count]"),
        `flush ${arg}`,
      );
    }
    assert.equal(flushNotices(pi).length, invalid.length);
    assert.equal(inboundMessages(pi).length, 0);
    assert.equal(triggeredMessages(pi).length, 0);
    assert.ok(
      !pi.notifyLog.some((entry) => entry.message.includes("first body")),
    );

    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: unknown[] } };
    assert.equal(read.details.read.length, 2);
  });
});

test("flush on an empty mailbox notifies without context, turn, or mutation", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi }) => {
    const messagesBefore = pi.messages.length;
    const emptyBody =
      "This session's inter-agent mailbox is empty, so there are no messages to flush.";

    await interAgentCommand(pi).handler("flush", pi.ctx);
    await interAgentCommand(pi).handler("flush 1", pi.ctx);

    // Both valid forms report the empty mailbox once, as user-facing info only.
    assert.equal(flushNotices(pi).length, 2);
    for (const notice of flushNotices(pi)) {
      assert.equal(notice.type, "info");
      assert.ok(notice.message.endsWith(emptyBody), notice.message);
    }
    assert.equal(pi.messages.length, messagesBefore);
    assert.equal(triggeredMessages(pi).length, 0);
  });
});

test("flush preserves bodies, sender, destination metadata, and arrival order", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    const longBody = "line one\nline two\n\nline four";
    emitMailboxMsg(listener, {
      msgId: "d1",
      from: "alice",
      text: longBody,
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "b1",
      from: "bob",
      text: "broadcast body",
    });
    emitMailboxMsg(listener, {
      msgId: "c1",
      from: "carol",
      text: "channel body",
      channel: "ops",
    });
    await tick();

    await interAgentCommand(pi).handler("flush", pi.ctx);

    const injected = inboundMessages(pi);
    assert.deepEqual(
      injected.map((entry) => inboundDetails(entry).from),
      ["alice", "bob", "carol"],
    );
    assert.deepEqual(
      injected.map((entry) => inboundDetails(entry).toInfo),
      ["to rx", "via broadcast", "on ops"],
    );
    assert.deepEqual(
      injected.map((entry) => inboundDetails(entry).text),
      [longBody, "broadcast body", "channel body"],
    );
    // Existing peer-message trust framing and display rendering are reused.
    assert.ok(
      injected[0].message.content.includes(
        "[inter-agent message from agent alice to rx]",
      ),
    );
    assert.ok(injected[0].message.content.includes(longBody));
    assert.ok(injected[1].message.content.includes("Peer broadcast."));
    assert.ok(
      injected[2].message.content.includes("Peer channel message on ops."),
    );
    assert.ok(
      inboundDetails(injected[2]).displayContent.includes("channel body"),
    );
  });
});

test("flush works after disconnect while unread entries remain", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "after disconnect",
      to: "rx",
    });
    await tick();

    await interAgentCommand(pi).handler("disconnect", pi.ctx);
    await interAgentCommand(pi).handler("flush", pi.ctx);

    const injected = inboundMessages(pi);
    assert.equal(injected.length, 1);
    assert.equal(inboundDetails(injected[0]).text, "after disconnect");
    assert.equal(triggeredMessages(pi).length, 1);
  });
});

test("flush waits for idle before selecting the unread set", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "before busy",
      to: "rx",
    });
    await tick();

    pi.ctx.setIdle(false);
    const pending = interAgentCommand(pi).handler("flush", pi.ctx);
    await tick();
    // Selection has not happened while the agent is busy.
    assert.equal(pi.ctx.waitForIdleCalls, 1);
    assert.equal(inboundMessages(pi).length, 0);

    // An arrival while busy is unread when the command reaches the idle point.
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "during busy",
      to: "rx",
    });
    await tick();
    pi.ctx.setIdle(true);
    await pending;

    assert.deepEqual(
      inboundMessages(pi).map((entry) => inboundDetails(entry).text),
      ["before busy", "during busy"],
    );
    assert.equal(triggeredMessages(pi).length, 1);
  });
});

test("flush retains unread entries and reports failure when insertion fails", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "one",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "two",
      to: "rx",
    });
    await tick();

    pi.failSendMessagesFrom(1);
    await interAgentCommand(pi).handler("flush", pi.ctx);

    const failure = lastFlushNotice(pi);
    assert.equal(failure.type, "error");
    assert.ok(failure.message.includes("remain unread"));
    assert.ok(!failure.message.includes("flushed to context"));
    assert.equal(inboundMessages(pi).length, 0);
    assert.equal(triggeredMessages(pi).length, 0);

    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: { id: string }[] } };
    assert.deepEqual(
      read.details.read.map((entry) => entry.id),
      ["m1", "m2"],
    );
  });

  await withEnv({ project: QUEUED_PROJECT }, async ({ pi, listeners }) => {
    const listener = await connectQueued(pi, listeners);
    emitMailboxMsg(listener, {
      msgId: "m1",
      from: "alice",
      text: "one",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m2",
      from: "bob",
      text: "two",
      to: "rx",
    });
    emitMailboxMsg(listener, {
      msgId: "m3",
      from: "carol",
      text: "three",
      to: "rx",
    });
    await tick();

    // The prefix may already be in context when a later insertion fails.
    pi.failSendMessagesFrom(2);
    await interAgentCommand(pi).handler("flush", pi.ctx);

    const injected = inboundMessages(pi);
    assert.equal(injected.length, 1);
    assert.equal(injected[0].options.triggerTurn, false);
    assert.equal(triggeredMessages(pi).length, 0);
    assert.equal(lastFlushNotice(pi).type, "error");

    const read = (await readTool(pi).execute(
      "c",
      {},
      undefined,
      undefined,
      pi.ctx,
    )) as { details: { read: { id: string }[] } };
    assert.deepEqual(
      read.details.read.map((entry) => entry.id),
      ["m1", "m2", "m3"],
    );
  });
});

test("flush appears in grouped-command autocomplete and usage text", async () => {
  await withEnv({ project: QUEUED_PROJECT }, async ({ pi }) => {
    const cmd = interAgentCommand(pi);
    const completions = (cmd.getArgumentCompletions?.("fl") ?? []) as {
      value: string;
    }[];
    assert.ok(completions.some((item) => item.value === "flush"));

    await cmd.handler("bogus", pi.ctx);
    const usage = pi.notifyLog[pi.notifyLog.length - 1];
    assert.ok(usage.message.includes("flush"));
  });
});
