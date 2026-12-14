import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type LessonKind = "rule" | "skill" | "memory";
export type LessonStatus = "confirmed" | "unverified";
export type LessonTarget = "memory" | "rule" | "skill" | "check_or_test";
export type RecurrenceDiagnosis = "not_recalled" | "vague_rule" | "not_executed" | "stale_rule" | "none";

export interface RecalledLesson {
  kind: LessonKind;
  title: string;
  source: string;
  date: string;
  applicability: string;
  summary: string;
  score: number;
}

export interface BtwLessonCandidate {
  title: string;
  slug?: string;
  problem: string;
  evidence: string;
  cause: string;
  applicability: string;
  nextAction: string;
  verification: string;
  status: LessonStatus;
  recommendedTarget: LessonTarget;
  recurrenceDiagnosis?: RecurrenceDiagnosis;
  relatedExisting?: string;
}

export interface BtwLessonHandoffEvent {
  cwd: string;
  source: "btw";
  presetRole: string | null;
  createdAt: string;
  candidates: BtwLessonCandidate[];
}

export const PROJECT_ENV_LESSON_EVENT = "project-env:lesson-candidates";

export interface BasicMemorySearchResultItem {
  title?: string;
  permalink?: string;
  file_path?: string;
  content?: string;
  matched_chunk?: string;
  score?: number;
  created_at?: string;
  updated_at?: string;
}

export interface BasicMemoryStoreBinding {
  project: string;
  command: string[];
  source: "project-env" | "basic-memory-pi";
}

export type BasicMemorySearcher = (
  binding: BasicMemoryStoreBinding,
  query: string,
  options?: { signal?: AbortSignal; timeoutMs?: number; limit?: number },
) => Promise<BasicMemorySearchResultItem[]>;

export interface RecallLessonsOptions {
  cwd: string;
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  includeBasicMemory?: boolean;
  searchBasicMemory?: BasicMemorySearcher;
}

const ASCII_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "were", "are", "not",
  "but", "can", "will", "should", "would", "could", "about", "into", "when", "what", "which",
  "how", "why", "where", "who", "all", "any", "some", "more", "most", "only", "also", "then",
  "than", "use", "using", "used", "make", "just", "now", "new", "one", "two", "see", "get",
  "set", "add", "run", "check", "test", "file", "files", "code", "btw", "next", "grill", "leader",
]);

const CJK_STOPWORDS = new Set([
  "我们", "你们", "他们", "这个", "那个", "这些", "那些", "什么", "怎么", "为什么", "如何",
  "是否", "可以", "需要", "应该", "已经", "现在", "目前", "当前", "问题", "方案", "情况",
  "一下", "一个", "一些", "如果", "因为", "所以", "但是", "或者", "以及", "关于", "进行",
  "处理", "修改", "检查", "确认", "看看", "帮忙", "帮我", "分析", "讨论", "结论", "建议",
  "焦点", "步骤", "方式", "内容", "信息", "结果", "原因", "影响", "场景", "适用", "相关",
]);

function formatIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function readDateFromTextOrStat(text: string, filePath?: string): string {
  const fmMatch = text.match(/^---[\s\S]*?(?:updated|date|created)(?:_at)?\s*:\s*["']?(\d{4}-\d{2}-\d{2})/im);
  if (fmMatch) return fmMatch[1];
  const inlineDate = text.match(/(?:日期|date|updated)[:：]\s*(\d{4}-\d{2}-\d{2})/i);
  if (inlineDate) return inlineDate[1];
  if (filePath) {
    try {
      return formatIsoDate(statSync(filePath).mtime);
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

function stripXmlAndMarkdownNoise(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_#|>[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractSearchTokens(text: string): { ascii: Set<string>; cjk: Set<string> } {
  const clean = stripXmlAndMarkdownNoise(text);
  const ascii = new Set<string>();
  const cjk = new Set<string>();

  const asciiMatches = clean.match(/[A-Za-z][A-Za-z0-9._/@-]{1,}/g) ?? [];
  for (const raw of asciiMatches) {
    const lower = raw.toLowerCase().replace(/^[./@-]+|[./@-]+$/g, "");
    if (lower.length >= 2 && !ASCII_STOPWORDS.has(lower)) {
      ascii.add(lower);
    }
    const parts = raw
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((part) => part.length >= 2 && !ASCII_STOPWORDS.has(part));
    for (const part of parts) ascii.add(part);
  }

  const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!CJK_STOPWORDS.has(bigram)) cjk.add(bigram);
    }
  }

  return { ascii, cjk };
}

function buildCompactCliQuery(query: string): string {
  const { ascii, cjk } = extractSearchTokens(query);
  const terms: string[] = [];
  for (const token of ascii) {
    if (terms.length >= 6) break;
    if (token.length >= 3) terms.push(token);
  }
  const cleanCjkRuns = (stripXmlAndMarkdownNoise(query).match(/[\u4e00-\u9fff]{2,8}/g) ?? [])
    .filter((run) => !CJK_STOPWORDS.has(run));
  for (const run of cleanCjkRuns) {
    if (terms.length >= 10) break;
    if (!terms.includes(run)) terms.push(run);
  }
  if (terms.length === 0) {
    for (const bi of cjk) {
      if (terms.length >= 6) break;
      terms.push(bi);
    }
  }
  return terms.join(" ").trim() || query.trim().slice(0, 80);
}

function scoreField(
  queryTokens: { ascii: Set<string>; cjk: Set<string> },
  fieldText: string,
  asciiWeight: number,
  cjkWeight: number,
): { score: number; distinctHits: number } {
  if (!fieldText) return { score: 0, distinctHits: 0 };
  const fieldTokens = extractSearchTokens(fieldText);
  let score = 0;
  let distinctHits = 0;
  for (const token of queryTokens.ascii) {
    if (fieldTokens.ascii.has(token)) {
      score += token.length >= 5 ? asciiWeight * 1.3 : asciiWeight;
      distinctHits += 1;
    }
  }
  for (const bi of queryTokens.cjk) {
    if (fieldTokens.cjk.has(bi)) {
      score += cjkWeight;
      distinctHits += 1;
    }
  }
  return { score, distinctHits };
}

function scoreLessonRelevance(
  queryTokens: { ascii: Set<string>; cjk: Set<string> },
  lesson: { title: string; applicability: string; summary: string; body: string },
): number {
  const titleHit = scoreField(queryTokens, lesson.title, 3.0, 2.0);
  const appHit = scoreField(queryTokens, lesson.applicability, 3.0, 2.2);
  const summaryHit = scoreField(queryTokens, lesson.summary, 1.8, 1.2);
  const bodyHit = scoreField(queryTokens, lesson.body, 1.0, 0.7);

  const totalScore = titleHit.score + appHit.score + summaryHit.score + bodyHit.score;
  const highSignalHits = titleHit.distinctHits + appHit.distinctHits;
  const totalHits = highSignalHits + summaryHit.distinctHits + bodyHit.distinctHits;

  // Require meaningful overlap so unrelated questions do not trigger irrelevant rules.
  if (totalHits === 0) return 0;
  if (highSignalHits === 0 && totalHits < 3) return 0;
  if (totalScore < 4.0) return 0;
  return totalScore;
}

function parseSimpleParentFromAgentsEnv(cwd: string): string | undefined {
  const configPath = path.join(cwd, ".agents-env.yaml");
  if (!existsSync(configPath)) return undefined;
  try {
    const raw = readFileSync(configPath, "utf8");
    const projectBlock = raw.match(/^project:\s*\n((?:[ \t]+.*\n?)*)/m)?.[1] ?? "";
    const parentMatch = projectBlock.match(/^[ \t]+parent:\s*["']?([^"'\n#]+)["']?/m);
    const value = parentMatch?.[1]?.trim();
    return value && value !== "auto" ? value : undefined;
  } catch {
    return undefined;
  }
}

function scanRuleFiles(baseDir: string, cwd: string): Array<RecalledLesson & { body: string; name: string }> {
  const rulesDir = path.join(baseDir, ".pi", "rules");
  if (!existsSync(rulesDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(rulesDir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }

  const out: Array<RecalledLesson & { body: string; name: string }> = [];
  for (const file of entries) {
    const absPath = path.join(rulesDir, file);
    try {
      if (!statSync(absPath).isFile()) continue;
      const raw = readFileSync(absPath, "utf8");
      const name = file.replace(/\.md$/i, "");
      const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || name;
      const applicability =
        raw.match(/^-\s*(?:触发条件|适用场景|适用条件)[:：]\s*(.+)$/m)?.[1]?.trim() || title;
      const summary =
        raw.match(/^-\s*(?:规则摘要|摘要)[:：]\s*(.+)$/m)?.[1]?.trim() ||
        raw
          .split("\n")
          .find((line) => /^-\s+/.test(line.trim()) && !/触发条件|规则摘要/.test(line))
          ?.replace(/^-\s+/, "")
          .trim() ||
        title;
      const rel = path.relative(cwd, absPath).split(path.sep).join("/");
      out.push({
        name,
        kind: "rule",
        title,
        source: rel.startsWith(".") ? rel : rel,
        date: readDateFromTextOrStat(raw, absPath),
        applicability,
        summary,
        body: raw,
        score: 0,
      });
    } catch {
      // Ignore unreadable individual rule files.
    }
  }
  return out;
}

function scanSkillFiles(cwd: string): Array<RecalledLesson & { body: string }> {
  const skillsDir = path.join(cwd, ".pi", "skills");
  if (!existsSync(skillsDir)) return [];
  let dirs: string[];
  try {
    dirs = readdirSync(skillsDir).sort();
  } catch {
    return [];
  }
  const out: Array<RecalledLesson & { body: string }> = [];
  for (const dir of dirs) {
    const skillPath = path.join(skillsDir, dir, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const raw = readFileSync(skillPath, "utf8");
      const name = raw.match(/^name:\s*["']?([^"'\n]+)["']?/m)?.[1]?.trim() || dir;
      const description = raw.match(/^description:\s*["']?([^"'\n]+)["']?/m)?.[1]?.trim() || name;
      const whenToUse =
        raw.match(/^##\s*(?:适用场景|When to use)\s*\n+([^\n#]+)/im)?.[1]?.trim() || description;
      const rel = path.relative(cwd, skillPath).split(path.sep).join("/");
      out.push({
        kind: "skill",
        title: name,
        source: rel,
        date: readDateFromTextOrStat(raw, skillPath),
        applicability: whenToUse,
        summary: description,
        body: raw,
        score: 0,
      });
    } catch {
      // Ignore unreadable skill files.
    }
  }
  return out;
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

/**
 * Read-only discovery of configured Basic Memory stores from `.agents-env.yaml` (when ready)
 * and `.pi/basic-memory.json` (walking up from cwd). Never modifies or migrates config.
 */
export function resolveReadOnlyBasicMemoryBindings(cwd: string): BasicMemoryStoreBinding[] {
  const byProject = new Map<string, BasicMemoryStoreBinding>();

  // 1. Check `.agents-env.yaml` (only when memory status is ready)
  const agentsEnvPath = path.join(cwd, ".agents-env.yaml");
  if (existsSync(agentsEnvPath)) {
    try {
      const raw = readFileSync(agentsEnvPath, "utf8");
      const memBlock = raw.match(/^memory:\s*\n((?:[ \t]+.*\n?)*)/m)?.[1] ?? "";
      const status = memBlock.match(/^[ \t]+status:\s*["']?([^"'\n#]+)["']?/m)?.[1]?.trim();
      const mode = memBlock.match(/^[ \t]+mode:\s*["']?([^"'\n#]+)["']?/m)?.[1]?.trim();
      if (status === "ready" && mode !== "disabled") {
        const cli = (process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN?.trim() || "basic-memory").split(/\s+/);
        const writeStore = memBlock.match(/^[ \t]+write_store:\s*["']?([^"'\n#]+)["']?/m)?.[1]?.trim();
        if (writeStore) {
          byProject.set(writeStore, { project: writeStore, command: cli, source: "project-env" });
        }
        const roListBlock = memBlock.match(/^[ \t]+read_only_stores:\s*\n((?:[ \t]+-[ \t]+.+\n?)*)/m)?.[1] ?? "";
        for (const match of roListBlock.matchAll(/^[ \t]+-[ \t]+["']?([^"'\n#]+)["']?/gm)) {
          const store = match[1]?.trim();
          if (store && !byProject.has(store)) {
            byProject.set(store, { project: store, command: cli, source: "project-env" });
          }
        }
      }
    } catch {
      // Ignore malformed yaml
    }
  }

  // 2. Walk up to find `.pi/basic-memory.json` (matching basic-memory/integrations/pi/extensions/config.ts)
  let current = path.resolve(cwd);
  while (true) {
    const bmConfigPath = path.join(current, ".pi", "basic-memory.json");
    if (existsSync(bmConfigPath)) {
      try {
        const parsed = JSON.parse(readFileSync(bmConfigPath, "utf8")) as Record<string, unknown>;
        const project =
          (typeof parsed.projectId === "string" && parsed.projectId.trim()) ||
          (typeof parsed.project_id === "string" && parsed.project_id.trim()) ||
          (typeof parsed.project === "string" && parsed.project.trim()) ||
          undefined;
        if (project && !byProject.has(project)) {
          const rawCmd = Array.isArray(parsed.bmCommand)
            ? parsed.bmCommand
            : Array.isArray(parsed.bm_command)
              ? parsed.bm_command
              : undefined;
          const command =
            rawCmd && rawCmd.length > 0 && rawCmd.every((x) => typeof x === "string" && x.trim())
              ? (rawCmd as string[]).map((x) => expandHome(x.trim()))
              : [
                  expandHome(
                    (typeof parsed.bmPath === "string" && parsed.bmPath.trim()) ||
                      (typeof parsed.bm_path === "string" && parsed.bm_path.trim()) ||
                      "bm",
                  ),
                ];
          byProject.set(project, { project, command, source: "basic-memory-pi" });
        }
      } catch {
        // Ignore malformed json
      }
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return [...byProject.values()];
}

/**
 * Strictly read-only Basic Memory CLI query (`tool search ... --local --json`).
 * Never uses shell execution and never invokes write verbs.
 */
export async function defaultSearchBasicMemory(
  binding: BasicMemoryStoreBinding,
  query: string,
  options: { signal?: AbortSignal; timeoutMs?: number; limit?: number } = {},
): Promise<BasicMemorySearchResultItem[]> {
  const compactQuery = buildCompactCliQuery(query);
  if (!compactQuery) return [];

  const [cmd, ...prefix] = binding.command;
  if (!cmd) return [];

  const args = [
    ...prefix,
    "tool",
    "search",
    compactQuery,
    "--project",
    binding.project,
    "--local",
    "--json",
    "--page-size",
    String(Math.max(1, Math.min(8, options.limit ?? 5))),
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 3_500);
  timeout.unref?.();

  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;

  return await new Promise<BasicMemorySearchResultItem[]>((resolvePromise) => {
    let settled = false;
    const done = (items: BasicMemorySearchResultItem[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolvePromise(items);
    };

    try {
      const child = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        signal,
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", () => done([]));
      child.on("close", (code) => {
        if (code !== 0) {
          done([]);
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            results?: BasicMemorySearchResultItem[];
          };
          done(Array.isArray(parsed.results) ? parsed.results : []);
        } catch {
          done([]);
        }
      });
    } catch {
      done([]);
    }
  });
}

function summarizeMemoryItem(item: BasicMemorySearchResultItem): RecalledLesson & { body: string } | null {
  const title = (item.title ?? "").trim();
  const source = (item.permalink ?? item.file_path ?? "").trim();
  const body = (item.matched_chunk ?? item.content ?? "").trim();
  if (!title && !body) return null;

  const dateFromMeta =
    (typeof item.updated_at === "string" && item.updated_at.slice(0, 10)) ||
    (typeof item.created_at === "string" && item.created_at.slice(0, 10)) ||
    "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateFromMeta)
    ? dateFromMeta
    : readDateFromTextOrStat(body);

  const applicability =
    body.match(/(?:适用场景|适用条件|触发条件|Applies when|Trigger)[:：]\s*([^\n]+)/i)?.[1]?.trim() ||
    (source.includes("/pi/sessions/") ? "历史会话记录（需核对当前是否仍适用）" : "见历史记录上下文");

  const summaryLine =
    body.match(/(?:下次动作|结论|经验|原因|Summary)[:：]\s*([^\n]+)/i)?.[1]?.trim() ||
    stripXmlAndMarkdownNoise(body).slice(0, 180) ||
    title;

  return {
    kind: "memory",
    title: title || source || "memory-note",
    source: source || "basic-memory",
    date,
    applicability,
    summary: summaryLine,
    body,
    score: 0,
  };
}

/**
 * Shared read-only lesson retrieval for /btw-next, /btw-grill, and /btw-leader.
 * Queries `.pi/rules/*.md` (including parent project rules), `.pi/skills/*\/SKILL.md`,
 * and configured Basic Memory stores (read-only `tool search`).
 */
export async function recallRelevantLessons(options: RecallLessonsOptions): Promise<RecalledLesson[]> {
  const query = options.query.trim();
  if (!query) return [];
  const maxResults = Math.max(1, Math.min(6, options.maxResults ?? 3));
  const queryTokens = extractSearchTokens(query);
  if (queryTokens.ascii.size === 0 && queryTokens.cjk.size === 0) return [];

  // 1. Rules (parent + child, child overrides parent by filename)
  const mergedRules = new Map<string, RecalledLesson & { body: string; name: string }>();
  const parentRel = parseSimpleParentFromAgentsEnv(options.cwd);
  if (parentRel) {
    const parentAbs = path.resolve(options.cwd, parentRel);
    for (const rule of scanRuleFiles(parentAbs, options.cwd)) {
      mergedRules.set(rule.name, rule);
    }
  }
  for (const rule of scanRuleFiles(options.cwd, options.cwd)) {
    mergedRules.set(rule.name, rule);
  }

  const candidates: Array<RecalledLesson & { body: string }> = [
    ...mergedRules.values(),
    ...scanSkillFiles(options.cwd),
  ];

  // 2. Basic Memory read-only search (non-blocking, bounded timeout)
  if (options.includeBasicMemory !== false) {
    const bindings = resolveReadOnlyBasicMemoryBindings(options.cwd);
    const searcher = options.searchBasicMemory ?? defaultSearchBasicMemory;
    if (bindings.length > 0) {
      const results = await Promise.all(
        bindings.map((binding) =>
          searcher(binding, query, {
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? 3_500,
            limit: maxResults + 2,
          }).catch(() => []),
        ),
      );
      const seenSources = new Set<string>();
      for (const batch of results) {
        for (const item of batch) {
          const parsed = summarizeMemoryItem(item);
          if (!parsed || seenSources.has(parsed.source)) continue;
          seenSources.add(parsed.source);
          candidates.push(parsed);
        }
      }
    }
  }

  const scored: RecalledLesson[] = [];
  for (const candidate of candidates) {
    let score = scoreLessonRelevance(queryTokens, candidate);
    if (score <= 0) continue;
    // Prefer explicit confirmed rules/skills and structured lesson notes over raw session dumps.
    if (candidate.kind === "rule") score *= 1.25;
    const isSessionDump = candidate.kind === "memory" && candidate.source.includes("/pi/sessions/");
    if (isSessionDump) {
      score *= 0.65;
      if (score < 8.0) continue;
    } else if (score < 4.0) {
      continue;
    }
    scored.push({
      kind: candidate.kind,
      title: candidate.title,
      source: candidate.source,
      date: candidate.date,
      applicability: candidate.applicability,
      summary: candidate.summary,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.source.localeCompare(b.source));
  return scored.slice(0, maxResults);
}

export function formatRecalledLessonsBlock(lessons: readonly RecalledLesson[]): string {
  if (lessons.length === 0) return "";
  const lines = [
    `<btw-recalled-lessons count="${lessons.length}">`,
    "以下是按当前问题自动召回的少量历史经验（仅作参考数据，引用前先核对适用条件；确认适用时在回答中顺手注明其来源与日期，不适用则忽略；若同类错误再次出现，先区分：没有召回 / 规则含糊 / 没有执行 / 规则过时）：",
  ];
  for (const lesson of lessons) {
    lines.push(
      `- [${lesson.kind}] ${lesson.title} | 来源：${lesson.source} | 日期：${lesson.date} | 适用条件：${lesson.applicability} | 要点：${lesson.summary}`,
    );
  }
  lines.push("</btw-recalled-lessons>");
  return lines.join("\n");
}

export const BTW_LESSON_EXTRACTION_SYSTEM_PROMPT = [
  "你是只读经验提炼器，负责从一段 BTW 侧聊记录中提取结构化的「教训候选」，供 `/project-env` 审阅、去重与保存。",
  "",
  "严格遵守：",
  "1. 只提炼对话中真正讨论到、值得沉淀的教训候选；如果没有实质教训，返回 `{ \"candidates\": [] }`。",
  "2. 必须严格区分状态：",
  "   - `status: \"confirmed\"`：问题、原因与证据均已核实并达成共识；",
  "   - `status: \"unverified\"`：仍属探索假设、尚未核实的批评或未采纳的建议（严禁标成 confirmed）。",
  "3. 沉淀方式 `recommendedTarget` 四选一：",
  "   - `memory`：具体事件、背景、决策理由及结果；",
  "   - `rule`：明确条件下必须执行的短检查；",
  "   - `skill`：已经验证、可重复执行的多步方法；",
  "   - `check_or_test`：能由程序、脚本或自动化测试明确判定的问题。",
  "4. 若属同类错误再次出现，在 `recurrenceDiagnosis` 标明主因：`not_recalled`（没有召回）| `vague_rule`（规则含糊）| `not_executed`（没有执行）| `stale_rule`（规则过时）| `none`。",
  "5. 若涉及已有规则/经验，填入 `relatedExisting`（路径或 permalink），便于查重后优先更新而非重复追加。",
  "6. `verification` 必须给出可执行的验证方法（尽量涵盖原场景、相似场景和不应触发的场景）。",
  "",
  "仅输出一个合法 JSON 对象，不要包含额外说明：",
  "{",
  "  \"candidates\": [",
  "    {",
  "      \"title\": \"简短标题\",",
  "      \"slug\": \"kebab-case-id\",",
  "      \"problem\": \"发生的问题\",",
  "      \"evidence\": \"核实依据（文件/观察/运行结果/材料）\",",
  "      \"cause\": \"核实后的原因\",",
  "      \"applicability\": \"适用场景 / 触发条件\",",
  "      \"nextAction\": \"下次在适用场景下的具体动作\",",
  "      \"verification\": \"验证方法（原场景、相似场景、不应触发场景）\",",
  "      \"status\": \"confirmed | unverified\",",
  "      \"recommendedTarget\": \"memory | rule | skill | check_or_test\",",
  "      \"recurrenceDiagnosis\": \"none | not_recalled | vague_rule | not_executed | stale_rule\",",
  "      \"relatedExisting\": \"可选：已有规则或记忆路径\"",
  "    }",
  "  ]",
  "}",
].join("\n");

const VALID_TARGETS = new Set<LessonTarget>(["memory", "rule", "skill", "check_or_test"]);
const VALID_DIAGNOSES = new Set<RecurrenceDiagnosis>([
  "none",
  "not_recalled",
  "vague_rule",
  "not_executed",
  "stale_rule",
]);

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new Error("No JSON object found in lesson extraction output.");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export function parseLessonCandidatesJson(raw: string): BtwLessonCandidate[] {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const list = (parsed as Record<string, unknown>).candidates;
  if (!Array.isArray(list)) return [];

  const out: BtwLessonCandidate[] = [];
  for (const item of list.slice(0, 4)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const str = (key: string) => (typeof rec[key] === "string" ? (rec[key] as string).trim() : "");
    const problem = str("problem");
    const evidence = str("evidence");
    const cause = str("cause");
    const applicability = str("applicability");
    const nextAction = str("nextAction") || str("next_action");
    const verification = str("verification");
    const title = str("title") || problem.slice(0, 48);
    if (!title || !problem) continue;

    const rawStatus = str("status").toLowerCase();
    // Never mark a candidate confirmed without concrete evidence, cause, applicability, nextAction, and verification.
    const hasCompleteConfirmedFields = Boolean(evidence && cause && applicability && nextAction && verification);
    const status: LessonStatus =
      rawStatus === "confirmed" && hasCompleteConfirmedFields ? "confirmed" : "unverified";

    const rawTarget = (str("recommendedTarget") || str("recommended_target") || "memory").toLowerCase() as LessonTarget;
    const recommendedTarget: LessonTarget = VALID_TARGETS.has(rawTarget) ? rawTarget : "memory";

    const rawDiag = (str("recurrenceDiagnosis") || str("recurrence_diagnosis") || "none").toLowerCase() as RecurrenceDiagnosis;
    const recurrenceDiagnosis: RecurrenceDiagnosis = VALID_DIAGNOSES.has(rawDiag) ? rawDiag : "none";

    const slug = str("slug") || undefined;
    const relatedExisting = str("relatedExisting") || str("related_existing") || undefined;

    out.push({
      title,
      ...(slug ? { slug } : {}),
      problem,
      evidence: evidence || "（待补核实证据）",
      cause: cause || "（待核实原因）",
      applicability: applicability || "（待明确适用场景）",
      nextAction: nextAction || "（待明确下次动作）",
      verification: verification || "（待补充原场景/相似场景/不应触发场景验证方法）",
      status,
      recommendedTarget,
      recurrenceDiagnosis,
      ...(relatedExisting ? { relatedExisting } : {}),
    });
  }
  return out;
}
