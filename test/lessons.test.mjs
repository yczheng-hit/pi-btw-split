import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostDir, hostDependencyPath } from './host.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

async function loadLessonModules() {
  const { createJiti } = await import(pathToFileURL(hostDependencyPath('jiti', 'lib/jiti.mjs')));
  const jiti = createJiti(import.meta.url, {
    fsCache: false,
    alias: {
      '@earendil-works/pi-tui': hostDependencyPath('@earendil-works/pi-tui', 'dist/index.js'),
      '@earendil-works/pi-coding-agent': path.join(hostDir, 'dist/index.js'),
      '@earendil-works/pi-ai': hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js'),
    },
  });
  const lessons = await jiti.import('../extensions/btw-lessons.ts');
  const btw = await jiti.import('../extensions/btw.ts');
  return { lessons, btw };
}

test('recallRelevantLessons recalls real confirmed rule on original & similar scenarios and stays silent on unrelated scenarios', async () => {
  const { lessons } = await loadLessonModules();
  const { recallRelevantLessons, formatRecalledLessonsBlock } = lessons;

  // Use a temp dir with a copy of the real confirmed rule so Basic Memory CLI is not spawned during unit test.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-lessons-rule-'));
  try {
    await fs.mkdir(path.join(tmpDir, '.pi', 'rules'), { recursive: true });
    const realRulePath = path.join(repoRoot, '.pi', 'rules', 'pi-btw-native-provider-isolation.md');
    let realRuleContent;
    try {
      realRuleContent = await fs.readFile(realRulePath, 'utf8');
    } catch {
      realRuleContent = [
        '# Pi BTW 子会话原生 Provider 隔离与零宿主补丁约束',
        '',
        '- 触发条件：修改 tools/pi-btw-split 子会话创建、Provider 绑定或排查与第三方原生 Provider（如 @buyong/pi-devin）的并发/状态冲突',
        '- 规则摘要：禁止通过魔改宿主或第三方混淆包解决扩展冲突；BTW 子会话必须为有状态原生 Provider 创建独立扩展实例并严格隔离工具与生命周期。',
      ].join('\n');
    }
    await fs.writeFile(path.join(tmpDir, '.pi', 'rules', 'pi-btw-native-provider-isolation.md'), realRuleContent);

    // 1. Original scenario
    const original = await recallRelevantLessons({
      cwd: tmpDir,
      query: '修改 tools/pi-btw-split 子会话创建，解决 @buyong/pi-devin 原生 Provider 并发冲突',
      includeBasicMemory: false,
    });
    assert.equal(original.length, 1, 'Original scenario recalls the real rule');
    assert.equal(original[0].kind, 'rule');
    assert.equal(original[0].source, '.pi/rules/pi-btw-native-provider-isolation.md');
    assert.match(original[0].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(original[0].applicability.includes('原生 Provider'));

    // 2. Similar scenario (different wording, same underlying risk)
    const similar = await recallRelevantLessons({
      cwd: tmpDir,
      query: '子会话绑定第三方原生 Provider 出现状态冲突，要不要直接给宿主或插件包打补丁',
      includeBasicMemory: false,
    });
    assert.equal(similar.length, 1, 'Similar scenario recalls the same confirmed rule');
    assert.equal(similar[0].source, '.pi/rules/pi-btw-native-provider-isolation.md');

    // 3. Unrelated / non-trigger scenarios
    const nonTrigger1 = await recallRelevantLessons({
      cwd: tmpDir,
      query: '帮我准备 Q3 OKR 季度汇报，重点说清楚团队交付节奏',
      includeBasicMemory: false,
    });
    assert.equal(nonTrigger1.length, 0, 'Unrelated communication scenario must not trigger technical rule');

    const nonTrigger2 = await recallRelevantLessons({
      cwd: tmpDir,
      query: '调整终端配色主题的 Markdown 标题高亮颜色',
      includeBasicMemory: false,
    });
    assert.equal(nonTrigger2.length, 0, 'Unrelated theme styling scenario must not trigger provider isolation rule');

    // Formatting includes source, date, applicability, and recurrence diagnosis guidance
    const block = formatRecalledLessonsBlock(original);
    assert.ok(block.includes('来源：.pi/rules/pi-btw-native-provider-isolation.md'));
    assert.ok(block.includes(`日期：${original[0].date}`));
    assert.ok(block.includes('适用条件：'));
    assert.ok(block.includes('没有召回 / 规则含糊 / 没有执行 / 规则过时'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('recallRelevantLessons queries read-only Basic Memory bindings without mutating config and parses lesson candidates strictly', async () => {
  const { lessons } = await loadLessonModules();
  const {
    resolveReadOnlyBasicMemoryBindings,
    recallRelevantLessons,
    parseLessonCandidatesJson,
  } = lessons;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-lessons-bm-'));
  try {
    // Discrepancy setup: .agents-env.yaml disabled, .pi/basic-memory.json points to pi-setup-dev
    await fs.writeFile(
      path.join(tmpDir, '.agents-env.yaml'),
      'schema_version: 1\nproject:\n  id: demo\n  name: demo\nmemory:\n  mode: disabled\n  status: disabled\n',
    );
    await fs.mkdir(path.join(tmpDir, '.pi'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.pi', 'basic-memory.json'),
      JSON.stringify({ transport: 'cli', project: 'pi-setup-dev' }),
    );

    const bindings = resolveReadOnlyBasicMemoryBindings(tmpDir);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].project, 'pi-setup-dev');
    assert.equal(bindings[0].source, 'basic-memory-pi');

    const recalled = await recallRelevantLessons({
      cwd: tmpDir,
      query: 'cache invalidation race condition in worker queue',
      searchBasicMemory: async (binding) => {
        assert.equal(binding.project, 'pi-setup-dev');
        return [
          {
            title: 'Cache Invalidation Race Lesson',
            permalink: 'pi-setup-dev/lessons/cache-invalidation-race',
            updated_at: '2026-12-01T10:00:00Z',
            content: '适用场景：并发 worker queue 更新缓存时\n下次动作：先写版本戳再失效旧键，禁止先删后写。',
          },
        ];
      },
    });
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0].kind, 'memory');
    assert.equal(recalled[0].source, 'pi-setup-dev/lessons/cache-invalidation-race');
    assert.equal(recalled[0].date, '2026-12-01');
    assert.ok(recalled[0].applicability.includes('worker queue'));

    // Strict candidate parsing: incomplete "confirmed" candidate is downgraded to "unverified"
    const parsed = parseLessonCandidatesJson(JSON.stringify({
      candidates: [
        {
          title: 'Confirmed isolation rule',
          slug: 'provider-isolation',
          problem: 'Shared native provider state aborted in-flight BTW turns',
          evidence: 'test/native-provider-isolation.test.mjs reproduced abort on parent agent_settled',
          cause: 'Child ModelRuntime reused parent nativeProvider object reference',
          applicability: 'Modifying BTW child session creation or provider binding',
          nextAction: 'Reload provider extension in isolated DefaultResourceLoader and re-apply setActiveToolsByName',
          verification: 'Test original abort scenario, similar second provider, and non-trigger plain turn',
          status: 'confirmed',
          recommendedTarget: 'rule',
          recurrenceDiagnosis: 'not_recalled',
          relatedExisting: '.pi/rules/pi-btw-native-provider-isolation.md',
        },
        {
          title: 'Unverified hunch',
          problem: 'Maybe retries are too slow',
          evidence: '',
          cause: '',
          applicability: '',
          nextAction: '',
          verification: '',
          status: 'confirmed',
          recommendedTarget: 'rule',
        },
      ],
    }));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].status, 'confirmed');
    assert.equal(parsed[0].recurrenceDiagnosis, 'not_recalled');
    assert.equal(parsed[1].status, 'unverified', 'Candidate lacking verified evidence/cause/verification must never be confirmed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('/btw-grill pre-recalls relevant rules and /btw:lesson hands structured candidates explicitly to project-env event bus', async () => {
  const { btw, lessons } = await loadLessonModules();
  const { default: extension } = btw;
  const { PROJECT_ENV_LESSON_EVENT } = lessons;
  const { initTheme, getThemeByName } = await import(pathToFileURL(path.join(hostDir, 'dist/modes/interactive/theme/theme.js')));
  const { createAssistantMessageEventStream } = await import(pathToFileURL(hostDependencyPath('@earendil-works/pi-ai', 'dist/index.js')));
  initTheme('dark', false);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btw-lesson-e2e-'));
  const agentDir = path.join(directory, 'agent');
  await fs.mkdir(agentDir);
  await fs.mkdir(path.join(directory, '.pi', 'rules'), { recursive: true });
  await fs.writeFile(
    path.join(directory, '.pi', 'rules', 'retry-idempotency.md'),
    [
      '# Retry Idempotency Rule',
      '',
      '- 触发条件：修改支付重试或 webhook 幂等逻辑',
      '- 规则摘要：所有支付重试必须携带唯一 idempotency_key 并在落库前查重。',
    ].join('\n'),
  );

  const savedEnv = Object.fromEntries(['PI_CODING_AGENT_DIR', 'PI_BTW_CONTEXT'].map((k) => [k, process.env[k]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_BTW_CONTEXT;

  const requests = [];
  const emittedEvents = [];
  const model = {
    provider: 'btw-lesson-test',
    id: 'fixture',
    name: 'Fixture',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 1024,
  };
  const provider = {
    baseUrl: model.baseUrl,
    api: model.api,
    apiKey: 'offline',
    models: [{ ...model }],
    streamSimple(m, context) {
      requests.push(context.messages);
      const isExtraction = JSON.stringify(context.messages).includes('只读经验提炼器');
      const replyText = isExtraction
        ? JSON.stringify({
            candidates: [
              {
                title: 'Payment Retry Idempotency Guard',
                slug: 'retry-idempotency',
                problem: 'Duplicate charges occurred when webhook timed out and retried',
                evidence: 'Verified in payment-worker logs: two inserts with same order_id',
                cause: 'Retry handler omitted idempotency_key lookup before charging',
                applicability: '修改支付重试或 webhook 幂等逻辑',
                nextAction: 'Require unique idempotency_key and check existing ledger row before charge',
                verification: 'Original duplicate webhook test, similar refund retry test, non-trigger read-only status query',
                status: 'confirmed',
                recommendedTarget: 'rule',
                recurrenceDiagnosis: 'not_executed',
                relatedExisting: '.pi/rules/retry-idempotency.md',
              },
            ],
          })
        : 'GRILL_ANALYSIS_REPLY';

      const message = {
        role: 'assistant',
        api: m.api,
        provider: m.provider,
        model: m.id,
        content: [{ type: 'text', text: replyText }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      setTimeout(() => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      }, 5);
      return stream;
    },
  };

  const commands = new Map(), events = new Map(), branch = [];
  extension({
    registerCommand: (name, value) => commands.set(name, value),
    registerShortcut() {},
    registerMessageRenderer() {},
    on: (name, handler) => events.set(name, handler),
    events: { emit: (channel, data) => emittedEvents.push({ channel, data }) },
    getThinkingLevel: () => 'off',
    appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }),
    sendMessage() {},
    sendUserMessage() {},
    getAllTools: () => [],
    getCommands: () => [],
  });

  const ctx = {
    hasUI: true,
    mode: 'rpc',
    cwd: directory,
    model,
    getSystemPrompt: () => '',
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => branch, getEntries: () => [], getLeafId: () => null, getSessionFile: () => undefined },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'offline' }),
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
    assert.ok(commands.has('btw:lesson'), '/btw:lesson command registered');

    // 1. /btw-grill automatically recalls the matching rule before analysis
    await commands.get('btw-grill').handler('支付重试和 webhook 幂等逻辑是否严密', ctx);
    assert.equal(requests.length, 1);
    const grillUserText = requests[0].filter((m) => m.role === 'user').pop().content.map((c) => c.text).join('');
    assert.ok(grillUserText.includes('<btw-recalled-lessons count="1">'), 'Relevant rule auto-recalled into /btw-grill');
    assert.ok(grillUserText.includes('.pi/rules/retry-idempotency.md'), 'Source path included in recalled lesson');

    // 2. /btw:lesson extracts structured candidate and hands it explicitly to project-env via event bus
    await commands.get('btw:lesson').handler('', ctx);
    assert.equal(requests.length, 2);
    const handoffs = emittedEvents.filter((e) => e.channel === PROJECT_ENV_LESSON_EVENT);
    assert.equal(handoffs.length, 1, 'Structured lesson candidate event emitted to project-env');
    assert.equal(handoffs[0].data.source, 'btw');
    assert.equal(handoffs[0].data.presetRole, 'btw-grill');
    assert.equal(handoffs[0].data.candidates.length, 1);
    assert.equal(handoffs[0].data.candidates[0].status, 'confirmed');
    assert.equal(handoffs[0].data.candidates[0].relatedExisting, '.pi/rules/retry-idempotency.md');

    await events.get('session_shutdown')({}, ctx);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});
