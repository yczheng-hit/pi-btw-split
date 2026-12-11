import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostDir, hostDependencyPath } from './host.mjs';

async function loadBtwModule() {
  const { createJiti } = await import(pathToFileURL(hostDependencyPath('jiti', 'lib/jiti.mjs')));
  const jiti = createJiti(import.meta.url, {
    fsCache: false,
    alias: {
      '@earendil-works/pi-tui': hostDependencyPath('@earendil-works/pi-tui', 'dist/index.js'),
      '@earendil-works/pi-coding-agent': path.join(hostDir, 'dist/index.js'),
      '@earendil-works/pi-ai': hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js'),
    },
  });
  return jiti.import('../extensions/btw.ts');
}

test('interactive /btw <question> returns immediately without blocking Pi main input loop while BTW streams', async () => {
  const prevForceInternal = process.env.PI_BTW_SURFACE;
  process.env.PI_BTW_SURFACE = 'internal';
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-nonblock-'));

  const [{ default: btwExtension }, { createAssistantMessageEventStream }] = await Promise.all([
    loadBtwModule(),
    import(pathToFileURL(hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js'))),
  ]);
  const plainTheme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
    italic: (t) => t,
    underline: (t) => t,
    strikethrough: (t) => t,
  };

  let streamStartedResolve;
  const streamStarted = new Promise((resolve) => {
    streamStartedResolve = resolve;
  });
  let finishStream;

  const model = {
    provider: 'btw-nonblock',
    id: 'fixture',
    name: 'Fixture',
    api: 'openai-completions',
    baseUrl: 'https://btw-nonblock.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 2048,
  };

  const provider = {
    baseUrl: model.baseUrl,
    apiKey: 'offline-fixture',
    api: model.api,
    models: [model],
    streamSimple: (m) => {
      const stream = createAssistantMessageEventStream();
      streamStartedResolve();
      finishStream = (text) => {
        const message = {
          role: 'assistant',
          api: m.api,
          provider: m.provider,
          model: m.id,
          content: [{ type: 'text', text }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      };
      return stream;
    },
  };

  try {
    const commands = new Map();
    const events = new Map();
    const entries = [];
    btwExtension({
      on: (name, fn) => {
        const list = events.get(name) ?? [];
        list.push(fn);
        events.set(name, list);
      },
      registerCommand: (name, def) => commands.set(name, def),
      registerShortcut: () => {},
      registerMessageRenderer: () => {},
      events: { emit() {} },
      getThinkingLevel: () => 'off',
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
      sendMessage: () => {},
      sendUserMessage: () => {},
      getAllTools: () => [],
      getCommands: () => [],
    });

    const customResolvers = [];
    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: 'tui',
      model,
      getSystemPrompt: () => '',
      isIdle: () => true,
      isProjectTrusted: () => false,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'offline-fixture' }),
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
        getProviderAuthStatus: () => ({ source: 'models_json_key' }),
        hasConfiguredAuth: () => true,
        find: () => model,
      },
      sessionManager: {
        getBranch: () => entries,
        getEntries: () => entries,
        getLeafId: () => null,
        getSessionFile: () => undefined,
      },
      ui: {
        theme: plainTheme,
        notify: () => {},
        setWidget: () => {},
        custom: (factory, options) =>
          new Promise((resolve) => {
            const fakeTui = {
              mode: 'inline',
              requestRender: () => {},
              terminal: { columns: 100, rows: 30 },
            };
            const fakeTheme = plainTheme;
            const fakeOverlayHandle = {
              setHidden: () => {},
              focus: () => {},
              unfocus: () => {},
              isFocused: () => true,
            };
            options?.onHandle?.(fakeOverlayHandle);
            Promise.resolve(factory(fakeTui, fakeTheme, {}, resolve)).then(() => {
              customResolvers.push(resolve);
            });
          }),
      },
    };

    for (const fn of events.get('session_start') ?? []) await fn({}, ctx);

    // 1. Invoke `/btw slow parallel task` from main window: handler MUST return immediately BEFORE stream ends!
    let handlerResolved = false;
    const handlerPromise = commands.get('btw').handler('slow parallel task', ctx).then(() => {
      handlerResolved = true;
    });

    await Promise.race([
      handlerPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('/btw handler blocked main loop!')), 1500)),
    ]);
    assert.equal(handlerResolved, true, '/btw handler must return immediately in interactive TUI');

    // 2. Confirm the BTW model request started in the background while main loop is already free
    await Promise.race([
      streamStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('BTW background request never started')), 3000)),
    ]);
    assert.equal(entries.filter((e) => e.customType === 'btw-thread-entry').length, 0, 'BTW response still in-flight');

    // 3. Finish the background stream and verify BTW persists the answer cleanly
    finishStream('FINISHED_IN_BG');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && entries.filter((e) => e.customType === 'btw-thread-entry').length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const persisted = entries.filter((e) => e.customType === 'btw-thread-entry');
    assert.equal(persisted.length, 1, 'BTW turn persisted after completing in background');
    assert.equal(persisted[0].data.answer, 'FINISHED_IN_BG');

    for (const fn of events.get('session_shutdown') ?? []) await fn({}, ctx);
    for (const done of customResolvers) done(undefined);
  } finally {
    if (prevForceInternal === undefined) delete process.env.PI_BTW_SURFACE;
    else process.env.PI_BTW_SURFACE = prevForceInternal;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
