import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostDir, hostDependencyPath } from './host.mjs';

async function loadBtwModule() {
  const { createJiti } = await import(pathToFileURL(hostDependencyPath('jiti', 'lib/jiti.mjs')));
  const jiti = createJiti(import.meta.url, { fsCache: false, alias: {
    '@earendil-works/pi-tui': hostDependencyPath('@earendil-works/pi-tui', 'dist/index.js'),
    '@earendil-works/pi-coding-agent': path.join(hostDir, 'dist/index.js'),
    '@earendil-works/pi-ai': hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js'),
  } });
  return jiti.import('../extensions/btw.ts');
}

test('/btw-next argument parsing, prompt builder, display collapse, and composer matching', async () => {
  const {
    parseBtwNextArgs,
    buildBtwNextPrompt,
    displayBtwPrompt,
    parseComposerCommand,
    isUnknownBtwComposerCommand,
    getComposerCommandHint,
    resolveComposerPrefix,
  } = await loadBtwModule();

  assert.deepEqual(parseBtwNextArgs(''), { focus: '', save: false, fresh: false });
  assert.deepEqual(parseBtwNextArgs('--new --save focus on "edge" <cases>'), {
    focus: 'focus on "edge" <cases>',
    save: true,
    fresh: true,
  });
  // Flags inside focus text must never be swallowed or trigger reset/save.
  assert.deepEqual(parseBtwNextArgs('check why git commit -s or --new fails'), {
    focus: 'check why git commit -s or --new fails',
    save: false,
    fresh: false,
  });
  assert.deepEqual(parseBtwNextArgs('-- --new -s literal focus'), {
    focus: '--new -s literal focus',
    save: false,
    fresh: false,
  });
  assert.deepEqual(parseBtwNextArgs('--new -- -s literal'), {
    focus: '-s literal',
    save: false,
    fresh: true,
  });

  const emptyAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-next-no-override-'));
  try {
    const plainPrompt = buildBtwNextPrompt('', { agentDir: emptyAgentDir });
    assert.ok(plainPrompt.includes('共通底线：'), '/btw-next default includes shared cue core');
    assert.ok(plainPrompt.includes('已知事实') && plainPrompt.includes('探索假设') && plainPrompt.includes('已确认结论'));
    assert.ok(plainPrompt.includes('不把赞同当验证'));
    assert.ok(plainPrompt.includes('2–4 个真正有区别的探索方向'));
    assert.ok(plainPrompt.includes('**为什么值得探索**') && plainPrompt.includes('**怎样开始**'));
    assert.ok(!plainPrompt.includes('焦点：'));
    assert.equal(displayBtwPrompt(plainPrompt), '/btw-next');

    const focusedPrompt = buildBtwNextPrompt('check "concurrency" & <retry>', { agentDir: emptyAgentDir });
    assert.ok(focusedPrompt.includes('共通底线：'), '/btw-next focused default includes shared cue core');
    assert.ok(focusedPrompt.includes('焦点：check "concurrency" & <retry>'));
    assert.ok(focusedPrompt.includes('**为什么值得探索**') && focusedPrompt.includes('**怎样开始**'));
    assert.equal(displayBtwPrompt(focusedPrompt), '/btw-next check "concurrency" & <retry>');

    // Local override at <agentDir>/btw-next.md supports {{focus}}, prepends core, and still collapses in displayBtwPrompt.
    await fs.writeFile(path.join(emptyAgentDir, 'btw-next.md'), 'CUSTOM TEMPLATE\nTARGET={{focus}}');
    const overrideWithPlaceholder = buildBtwNextPrompt('race condition', { agentDir: emptyAgentDir });
    assert.ok(overrideWithPlaceholder.includes('共通底线：'), 'legacy btw-next.md override also includes cue core');
    assert.ok(overrideWithPlaceholder.includes('CUSTOM TEMPLATE\nTARGET=race condition'));
    assert.equal(displayBtwPrompt(overrideWithPlaceholder), '/btw-next race condition');

    // Override without {{focus}} appends focus line only when focus is given.
    await fs.writeFile(path.join(emptyAgentDir, 'btw-next.md'), 'PLAIN CUSTOM');
    const overridePlain = buildBtwNextPrompt('', { agentDir: emptyAgentDir });
    assert.ok(overridePlain.includes('PLAIN CUSTOM') && !overridePlain.includes('焦点：'));
    const overrideAppended = buildBtwNextPrompt('auth flow', { agentDir: emptyAgentDir });
    assert.ok(overrideAppended.includes('PLAIN CUSTOM\n\n焦点：auth flow'));
    assert.equal(displayBtwPrompt(overrideAppended), '/btw-next auth flow');

    // Shared cue/core.md + cue/prompts/next.md takes precedence over legacy btw-next.md.
    await fs.mkdir(path.join(emptyAgentDir, 'cue', 'prompts'), { recursive: true });
    await fs.writeFile(path.join(emptyAgentDir, 'cue', 'core.md'), 'CUSTOM CORE LINE');
    await fs.writeFile(path.join(emptyAgentDir, 'cue', 'prompts', 'next.md'), 'SHARED NEXT TEMPLATE');
    const sharedNextPrompt = buildBtwNextPrompt('latency spike', { agentDir: emptyAgentDir });
    assert.ok(sharedNextPrompt.includes('CUSTOM CORE LINE\n\nSHARED NEXT TEMPLATE\n\n焦点：latency spike'));
    assert.equal(displayBtwPrompt(sharedNextPrompt), '/btw-next latency spike');
  } finally {
    await fs.rm(emptyAgentDir, { recursive: true, force: true });
  }

  const focusedPrompt = buildBtwNextPrompt('check "concurrency" & <retry>', { agentDir: '/nonexistent-btw-next-dir' });

  const syncedPrompt = `<main-session-update rounds="2" main-status="idle">\nUSER: hi\n</main-session-update>\n\n${focusedPrompt}`;
  assert.equal(displayBtwPrompt(syncedPrompt), '↻ main session synced\n/btw-next check "concurrency" & <retry>');

  // Composer support: /btw-next and short form /next both work; unknown /btw-foo is blocked.
  assert.deepEqual(parseComposerCommand('/btw-next'), { name: 'btw-next', args: '' });
  assert.deepEqual(parseComposerCommand('/btw-next --new check risks'), { name: 'btw-next', args: '--new check risks' });
  assert.deepEqual(parseComposerCommand('/btw:next check risks'), { name: 'btw-next', args: 'check risks' });
  assert.deepEqual(parseComposerCommand('/next check risks'), { name: 'btw-next', args: 'check risks' });
  assert.equal(isUnknownBtwComposerCommand('/btw-next'), false);
  assert.equal(isUnknownBtwComposerCommand('/btw:next'), false);
  assert.equal(isUnknownBtwComposerCommand('/btw-foo'), true);
  assert.deepEqual(getComposerCommandHint('/btw-').matches.map(c => c.name), ['btw-next', 'btw-grill', 'btw-leader']);
  assert.deepEqual(getComposerCommandHint('/btw:nex').matches.map(c => c.name), ['btw-next']);
  assert.equal(getComposerCommandHint('/btw:next focus').command.name, 'btw-next');
  assert.deepEqual(resolveComposerPrefix('/nex'), { kind: 'run', name: 'btw-next', args: '' });
  assert.deepEqual(resolveComposerPrefix('/btw-ne'), { kind: 'run', name: 'btw-next', args: '' });
  assert.equal(resolveComposerPrefix('/btw:ne').kind, 'prompt', 'ambiguous between btw:new and btw:next');
  assert.deepEqual(resolveComposerPrefix('/btw:nex'), { kind: 'run', name: 'btw-next', args: '' });
  assert.equal(resolveComposerPrefix('/btw-n').kind, 'prompt');

  // /btw-grill and /btw-leader presets + composer aliases + display collapse
  const { buildBtwPresetPrompt, buildBtwRoleFollowUpPrompt, inferBtwPresetRole } = await loadBtwModule();
  const grillPrompt = buildBtwPresetPrompt('btw-grill', 'check cache races', { agentDir: '/nonexistent-dir' });
  assert.ok(grillPrompt.includes('共通底线：') && grillPrompt.includes('只读追问搭档') && grillPrompt.includes('check cache races'));
  assert.ok(grillPrompt.includes('逻辑漏洞') && grillPrompt.includes('缺少证据') && grillPrompt.includes('表达不清'));
  assert.equal(displayBtwPrompt(grillPrompt), '/btw-grill check cache races');

  const switchedNext = buildBtwPresetPrompt('btw-next', '', { agentDir: '/nonexistent-dir', previousPreset: 'btw-grill' });
  assert.ok(switchedNext.includes('<btw-role-switch from="btw-grill" to="btw-next">'), 'role switch directive injected');
  assert.ok(switchedNext.includes('不把之前角色与当前角色的赞同当作独立验证'));
  assert.equal(displayBtwPrompt(switchedNext), '/btw-next');

  const leaderPrompt = buildBtwPresetPrompt('btw-leader', '', { agentDir: '/nonexistent-dir', previousPreset: 'btw-next' });
  assert.ok(leaderPrompt.includes('共通底线：') && leaderPrompt.includes('<btw-role-switch from="btw-next" to="btw-leader">'));
  assert.ok(leaderPrompt.includes('可直接使用版本') && leaderPrompt.includes('[待补：…]'));
  assert.equal(displayBtwPrompt(leaderPrompt), '/btw-leader');

  const followUp = buildBtwRoleFollowUpPrompt('btw-grill', '因为缓存 TTL 是 60s', { agentDir: '/nonexistent-dir' });
  assert.ok(followUp.includes('<btw-role-continue role="btw-grill">'));
  assert.equal(displayBtwPrompt(followUp), '因为缓存 TTL 是 60s');
  const syncedFollowUp = `<main-session-update rounds="1" main-status="idle">\nUSER: hi\n</main-session-update>\n\n${followUp}`;
  assert.equal(displayBtwPrompt(syncedFollowUp), '↻ main session synced\n因为缓存 TTL 是 60s');
  assert.equal(inferBtwPresetRole('/btw-leader q3'), 'btw-leader');
  assert.equal(inferBtwPresetRole('plain question'), null);

  assert.deepEqual(parseComposerCommand('/btw-grill focus'), { name: 'btw-grill', args: 'focus' });
  assert.deepEqual(parseComposerCommand('/grill focus'), { name: 'btw-grill', args: 'focus' });
  assert.deepEqual(parseComposerCommand('/btw:grill focus'), { name: 'btw-grill', args: 'focus' });
  assert.deepEqual(parseComposerCommand('/btw-leader q3'), { name: 'btw-leader', args: 'q3' });
  assert.deepEqual(parseComposerCommand('/leader q3'), { name: 'btw-leader', args: 'q3' });
  assert.deepEqual(parseComposerCommand('/btw:leader q3'), { name: 'btw-leader', args: 'q3' });
});

test('/btw-next, /btw-grill, and /btw-leader run read-only in BTW without polluting main session, auto-sync open readonly thread, and honor --new', async () => {
  const { default: extension, displayBtwPrompt } = await loadBtwModule();
  const { initTheme, getThemeByName } = await import(pathToFileURL(path.join(hostDir, 'dist/modes/interactive/theme/theme.js')));
  const { createAssistantMessageEventStream } = await import(pathToFileURL(hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js')));
  initTheme('dark', false);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-next-test-'));
  const agentDir = path.join(directory, 'agent');
  await fs.mkdir(agentDir);
  const savedEnv = Object.fromEntries(['PI_CODING_AGENT_DIR', 'PI_BTW_CONTEXT'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_BTW_CONTEXT;

  const requests = [];
  const requestTools = [];
  const mainMessages = [];
  const model = {
    provider: 'btw-next-test', id: 'fixture', name: 'Fixture', api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 1024,
  };
  const provider = {
    baseUrl: model.baseUrl, api: model.api, apiKey: 'offline-fixture', models: [{ ...model }],
    streamSimple(m, context) {
      requests.push(context.messages);
      const activeTools = new Set();
      for (const msg of context.messages) {
        if (msg.role === 'system') {
          for (const t of msg.toolsAdded ?? []) activeTools.add(t.name);
          for (const name of msg.toolsRemoved ?? []) activeTools.delete(name);
        }
      }
      requestTools.push([...activeTools].sort());
      const message = {
        role: 'assistant', api: m.api, provider: m.provider, model: m.id,
        content: [{ type: 'text', text: `ANALYSIS_${requests.length}` }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      setTimeout(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(message); }, 5);
      return stream;
    },
  };

  const commands = new Map(), events = new Map(), branch = [], sentCustom = [];
  extension({
    registerCommand: (name, value) => commands.set(name, value),
    registerShortcut() {},
    registerMessageRenderer() {},
    on: (name, handler) => events.set(name, handler),
    events: { emit() {} },
    getThinkingLevel: () => 'off',
    appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }),
    sendMessage: (message, options) => sentCustom.push({ message, options }),
    sendUserMessage: (content) => mainMessages.push(content),
    getAllTools: () => [],
    getCommands: () => [],
  });

  const mainEntries = [];
  let leafId = null;
  const addMain = (role, text, parentId = leafId) => {
    const id = `main-${mainEntries.length}`;
    const message = role === 'user'
      ? { role, content: [{ type: 'text', text }], timestamp: Date.now() }
      : { role, content: [{ type: 'text', text }], provider: 'main', model: 'main', api: 'openai-completions', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
    mainEntries.push({ type: 'message', id, parentId, timestamp: new Date().toISOString(), message });
    leafId = id;
  };
  addMain('user', 'MAIN_INITIAL_TASK');
  addMain('assistant', 'MAIN_INITIAL_PLAN');

  const ctx = {
    hasUI: true, mode: 'rpc', cwd: directory, model, getSystemPrompt: () => '', isIdle: () => true, isProjectTrusted: () => false,
    sessionManager: { getBranch: () => branch, getEntries: () => mainEntries, getLeafId: () => leafId, getSessionFile: () => undefined },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'offline-fixture' }),
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => provider,
      getProviderAuthStatus: () => ({ source: 'models_json_key' }),
      hasConfiguredAuth: () => true,
      find: () => model,
    },
    ui: { theme: getThemeByName('dark'), notify() {}, setWidget() {} },
  };

  try {
    await events.get('session_start')({}, ctx);
    assert.ok(commands.has('btw-next'), '/btw-next command registered');

    const assertReadOnlyTools = (tools, label) => {
      assert.deepEqual(tools, ['find', 'grep', 'ls', 'main_session_update', 'read', 'recall_lessons'], `${label}: strictly read-only tools`);
    };

    // 1. Existing contextual /btw turn (has write tools)
    await commands.get('btw').handler('PRIOR_CONTEXTUAL_Q', ctx);
    assert.equal(requests.length, 1);
    assert.ok(requestTools[0].includes('bash') && requestTools[0].includes('edit') && requestTools[0].includes('write'), '/btw contextual has write tools');

    // 1b. Switching from contextual /btw into /btw-grill resets into enforced read-only mode
    await commands.get('btw-grill').handler('check cache', ctx);
    assert.equal(requests.length, 2);
    assertReadOnlyTools(requestTools[1], '/btw-grill');
    assert.ok(!JSON.stringify(requests[1]).includes('PRIOR_CONTEXTUAL_Q'), 'Switching from contextual to read-only preset resets thread');

    // 2. Main session advances while autosnap is off
    addMain('user', 'MAIN_NEW_PROGRESS');
    addMain('assistant', 'MAIN_NEW_PROGRESS_REPLY');

    // 3. /btw-next reuses the open read-only BTW thread AND auto-syncs the new main-session progress
    await commands.get('btw-next').handler('check deployment risks', ctx);
    assert.equal(requests.length, 3);
    assertReadOnlyTools(requestTools[2], '/btw-next');
    const req3Serialized = JSON.stringify(requests[2]);
    assert.ok(req3Serialized.includes('check cache') && req3Serialized.includes('ANALYSIS_2'), 'Existing read-only BTW thread preserved');
    assert.ok(req3Serialized.includes('<main-session-update ') && req3Serialized.includes('MAIN_NEW_PROGRESS'), 'Latest main-session progress auto-synced');
    const lastUser3 = requests[2].filter(m => m.role === 'user').pop().content.map(c => c.text).join('');
    assert.ok(lastUser3.includes('<btw-role-switch from="btw-grill" to="btw-next">'), 'Role switch from grill to next explicitly overrides previous role');
    assert.ok(lastUser3.includes('2–4 个真正有区别的探索方向') && lastUser3.includes('焦点：check deployment risks'), 'Focused /btw-next prompt injected');
    assert.equal(displayBtwPrompt(lastUser3), '↻ main session synced\n/btw-next check deployment risks');

    // Persisted btw-thread-entry stores the compact label and active presetRole, not the boilerplate prompt
    const threadEntries = branch.filter(e => e.customType === 'btw-thread-entry');
    assert.equal(threadEntries.at(-1).data.question, '/btw-next check deployment risks');
    assert.equal(threadEntries.at(-1).data.presetRole, 'btw-next');

    // Main session was never sent any user messages
    assert.equal(mainMessages.length, 0);

    // 3b. /btw-leader also runs in read-only mode, reuses the open read-only thread, and overrides /btw-next
    await commands.get('btw-leader').handler('q3 review', ctx);
    assert.equal(requests.length, 4);
    assertReadOnlyTools(requestTools[3], '/btw-leader');
    const lastUser4 = requests[3].filter(m => m.role === 'user').pop().content.map(c => c.text).join('');
    const req4LeaderSerialized = JSON.stringify(requests[3]);
    assert.ok(lastUser4.includes('<btw-role-switch from="btw-next" to="btw-leader">'), 'Role switch from next to leader explicitly overrides previous role');
    assert.ok(req4LeaderSerialized.includes('check cache') && req4LeaderSerialized.includes('check deployment risks'), 'Earlier thread history preserved across grill -> next -> leader');
    assert.equal(branch.filter(e => e.customType === 'btw-thread-entry').at(-1).data.question, '/btw-leader q3 review');
    assert.equal(branch.filter(e => e.customType === 'btw-thread-entry').at(-1).data.presetRole, 'btw-leader');

    // 4. /btw-next --new resets the BTW thread cleanly (drops prior exchanges, keeps fresh main snapshot, stays read-only)
    await commands.get('btw-next').handler('--new', ctx);
    assert.equal(requests.length, 5);
    assertReadOnlyTools(requestTools[4], '/btw-next --new');
    const req5Serialized = JSON.stringify(requests[4]);
    assert.ok(!req5Serialized.includes('check cache'), '--new starts a fresh BTW thread');
    assert.ok(req5Serialized.includes('MAIN_NEW_PROGRESS'), '--new snapshots latest main session');
    assert.equal(branch.filter(e => e.customType === 'btw-thread-entry').at(-1).data.question, '/btw-next');

    // 4b. Main session switches branch (/tree -> diverged): /btw-next rebuilds snapshot on the new branch
    addMain('user', 'MAIN_DIVERGED_BRANCH_TASK', 'main-1');
    addMain('assistant', 'MAIN_DIVERGED_BRANCH_REPLY');
    await commands.get('btw-next').handler('review new branch', ctx);
    assert.equal(requests.length, 6);
    assertReadOnlyTools(requestTools[5], '/btw-next after divergence');
    const req6Serialized = JSON.stringify(requests[5]);
    assert.ok(req6Serialized.includes('MAIN_DIVERGED_BRANCH_TASK'), 'Rebuilt snapshot includes diverged branch');
    assert.ok(!req6Serialized.includes('MAIN_NEW_PROGRESS'), 'Old abandoned branch dropped after divergence');

    // 5. Pending handoff blocks /btw-next --new before resetThread() can discard it
    const resetsBefore = branch.filter(e => e.customType === 'btw-thread-reset').length;
    await commands.get('btw:inject').handler('', ctx);
    assert.equal(sentCustom.filter(s => s.message.customType === 'btw-handoff').length, 1);
    await commands.get('btw-next').handler('--new should be blocked', ctx);
    assert.equal(requests.length, 6, 'Blocked while handoff is still pending delivery');
    assert.equal(branch.filter(e => e.customType === 'btw-thread-reset').length, resetsBefore, 'resetThread was not called while handoff was pending');

    await events.get('session_shutdown')({}, ctx);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});
