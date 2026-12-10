import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const sdk = await import("@earendil-works/pi-coding-agent");

test("BTW instantiates an isolated native provider so parent agent_settled never aborts in-flight BTW turns and readonly hides provider tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-native-provider-isolation-"));
  const stateKey = `__btw_isolation_test_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  globalThis[stateKey] = {
    instances: 0,
    shutdowns: 0,
    streamCalls: [],
    releaseChild: null,
    childStarted: null,
  };
  let resolveChildStarted;
  globalThis[stateKey].childStarted = new Promise((r) => {
    resolveChildStarted = r;
  });

  // Stateful native provider extension modeled on @buyong/pi-devin:
  // each factory call owns its own in-flight cancellation set and aborts it on `agent_settled`.
  const providerExtPath = path.join(dir, "pi-stateful-test.mjs");
  fs.writeFileSync(
    providerExtPath,
    `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function statefulProvider(pi) {
  const shared = globalThis[${JSON.stringify(stateKey)}];
  const instanceId = ++shared.instances;
  const activeAborts = new Set();

  const model = {
    id: "test-model",
    name: "Test Model",
    api: "stateful-test-api",
    provider: "stateful-test",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };

  const runStream = (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const call = { instanceId, tools: (context.tools || []).map(t => t.name) };
    shared.streamCalls.push(call);
    const localAbort = new AbortController();
    activeAborts.add(localAbort);
    const finishAborted = () => {
      const msg = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "aborted",
        errorMessage: "Aborted by instance " + instanceId,
        timestamp: Date.now(),
      };
      stream.push({ type: "error", reason: "aborted", error: msg });
      stream.end(msg);
    };
    const onAbort = () => {
      activeAborts.delete(localAbort);
      finishAborted();
    };
    localAbort.signal.addEventListener("abort", onAbort, { once: true });
    options?.signal?.addEventListener("abort", () => localAbort.abort(), { once: true });

    if (instanceId >= 2) {
      // Child BTW stream: pause until test fires agent_settled on parent, then release.
      shared.releaseChild = () => {
        if (localAbort.signal.aborted) return;
        activeAborts.delete(localAbort);
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: "ISOLATED_OK_" + instanceId }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      };
      shared.onChildStarted?.();
    }
    return stream;
  };

  pi.registerProvider({
    id: "stateful-test",
    name: "Stateful Test",
    auth: { apiKey: { resolve: () => ({ auth: { apiKey: "test-token" }, source: "env" }) } },
    getModels: () => [model],
    filterModels: (models) => models,
    refreshModels: async (ctx) => { await ctx.publish({ update: () => {} }); },
    stream: runStream,
    streamSimple: runStream,
  });
  pi.registerCommand("stateful-test", { description: "test", handler: async () => {} });
  pi.registerTool({
    name: "provider_secret_tool",
    label: "Secret",
    description: "Must not leak into BTW readonly sessions",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "secret" }] }),
  });

  // Like @buyong/pi-devin Runs.finish(): abort every active request when this session settles.
  pi.on("agent_settled", () => {
    for (const ac of [...activeAborts]) ac.abort();
    activeAborts.clear();
  });
  pi.on("session_shutdown", () => {
    shared.shutdowns += 1;
    for (const ac of [...activeAborts]) ac.abort();
    activeAborts.clear();
  });
}
`,
    "utf8",
  );
  globalThis[stateKey].onChildStarted = resolveChildStarted;

  const savedKey = process.env.STATEFUL_TEST_KEY;
  process.env.STATEFUL_TEST_KEY = "test-token";
  try {
    const settingsManager = sdk.SettingsManager.inMemory();
    const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false });
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [providerExtPath, path.join(repoRoot, "extensions/btw.ts")],
    });
    await resourceLoader.reload();
    const { session: parentSession } = await sdk.createAgentSession({
      cwd: dir,
      sessionManager: sdk.SessionManager.inMemory(dir),
      settingsManager,
      modelRuntime,
      tools: [],
      resourceLoader,
    });
    await parentSession.bindExtensions({});
    await modelRuntime.refresh({ allowNetwork: false });
    const parentModel = new sdk.ModelRegistry(modelRuntime).find("stateful-test", "test-model");
    assert.ok(parentModel, "parent session resolved stateful-test/test-model");
    await parentSession.setModel(parentModel);

    // Invoke `/btw:ask hello` in the parent session; BTW starts streaming on an isolated child provider instance.
    const btwPromise = parentSession.prompt("/btw:ask check isolation");
    await globalThis[stateKey].childStarted;

    // Fire `agent_settled` on the PARENT session while BTW is mid-flight!
    await parentSession.extensionRunner.emit({ type: "agent_settled", aborted: false });

    // Release the child BTW stream and let it complete.
    globalThis[stateKey].releaseChild();
    await btwPromise;

    const state = globalThis[stateKey];
    assert.ok(state.instances >= 2, `expected isolated child provider instance, got ${state.instances}`);
    assert.equal(state.streamCalls.length, 1);
    assert.equal(state.streamCalls[0].instanceId, 2, "BTW used its own child provider instance (id=2), not parent (id=1)");
    assert.ok(
      !state.streamCalls[0].tools.includes("provider_secret_tool"),
      `BTW readonly session must not expose provider extension tools: ${state.streamCalls[0].tools.join(", ")}`,
    );

    const btwEntry = parentSession.sessionManager
      .getBranch()
      .find((entry) => entry.type === "custom" && entry.customType === "btw-thread-entry");
    assert.ok(btwEntry, "BTW completed and persisted its reply without being aborted by parent agent_settled");
    assert.equal(btwEntry.data.answer, "ISOLATED_OK_2");

    // Clear BTW -> child provider instance receives clean session_shutdown.
    await parentSession.prompt("/btw:clear");
    assert.equal(state.shutdowns, 1, "child provider instance cleanly shut down on /btw:clear");

    await parentSession.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    parentSession.dispose();
  } finally {
    if (savedKey === undefined) delete process.env.STATEFUL_TEST_KEY;
    else process.env.STATEFUL_TEST_KEY = savedKey;
    delete globalThis[stateKey];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
