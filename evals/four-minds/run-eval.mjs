#!/usr/bin/env node
/**
 * Four Minds eval runner. Node 20+ ESM, zero external dependencies.
 *
 *   node evals/four-minds/run-eval.mjs --dry-run
 *   node evals/four-minds/run-eval.mjs --models=grok,claude --cases=1,3
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const CASES_PATH = path.join(HERE, "cases.json");
const DEFAULT_OUT = path.join(HERE, "results");
const DEFAULT_JUDGE = "claude-opus-5-5";
const MAX_OUTPUT_TOKENS = 8192;
const ANSWER_RE_DEFAULT = "ANSWER:\\s*(-?\\d+(?:\\.\\d+)?)";

const FALLBACK_MODELS = [
  { id: "grok", label: "Grok 4.7", vendor: "xAI", model: "x-ai/grok-4.7", price: [2, 6] },
  { id: "claude", label: "Claude Fable 5.2", vendor: "Anthropic", model: "claude-fable-5-2", price: [8, 40] },
  { id: "gemini", label: "Gemini 4 Carbon", vendor: "Google", model: "gemini-4-carbon", price: [4, 20] },
  { id: "gpt", label: "GPT-6.3 Astra", vendor: "OpenAI", model: "gpt-6.3-astra", price: [8, 40] },
];

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") process.env[key] = value;
  }
}

function loadV2Models() {
  const srcPath = path.join(ROOT, "lib/v2models.ts");
  if (!fs.existsSync(srcPath)) return FALLBACK_MODELS;
  const src = fs.readFileSync(srcPath, "utf8");
  const re =
    /\{\s*id:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*vendor:\s*"([^"]+)",\s*model:\s*"([^"]+)",\s*price:\s*\[(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)\]\s*\}/g;
  const models = [];
  let match;
  while ((match = re.exec(src))) {
    models.push({
      id: match[1],
      label: match[2],
      vendor: match[3],
      model: match[4],
      price: [Number(match[5]), Number(match[6])],
    });
  }
  return models.length === 4 ? models : FALLBACK_MODELS;
}

function parseArgs(argv) {
  const opts = {
    models: ["grok", "claude", "gemini", "gpt"],
    cases: null,
    concurrency: 4,
    judge: DEFAULT_JUDGE,
    outDir: DEFAULT_OUT,
    dryRun: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg.startsWith("--models=")) {
      opts.models = arg
        .slice("--models=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--cases=")) {
      opts.cases = arg
        .slice("--cases=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--concurrency=")) {
      opts.concurrency = Number(arg.slice("--concurrency=".length));
    } else if (arg.startsWith("--judge=")) {
      opts.judge = arg.slice("--judge=".length).trim();
    } else if (arg.startsWith("--out=")) {
      opts.outDir = path.resolve(arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new Error("--concurrency must be an integer >= 1");
  }
  if (!opts.judge) throw new Error("--judge must be a model slug");
  return opts;
}

function printHelp() {
  console.log(`Four Minds eval runner

Usage:
  node evals/four-minds/run-eval.mjs [flags]

Flags:
  --models=grok,claude,gemini,gpt
  --cases=1,2,zero-flattery-rewrite
  --concurrency=4
  --judge=claude-opus-5-5
  --out=evals/four-minds/results
  --dry-run
`);
}

function countWords(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function countSentences(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/(?<=[.!?])(?:\s+|$)/)
    .map((part) => part.trim())
    .filter(Boolean).length;
}

function lastRegexCapture(text, pattern) {
  const re = new RegExp(pattern, "g");
  let last = null;
  let match;
  while ((match = re.exec(text))) last = match;
  return last;
}

function checkMaxWords(text, maxWords) {
  const words = countWords(text);
  if (words > maxWords) return { pass: false, reason: `Word count ${words} exceeds maxWords ${maxWords}.` };
  return { pass: true, reason: `Word count ${words} is within maxWords ${maxWords}.` };
}

function checkExactSentences(text, exactSentences) {
  const sentences = countSentences(text);
  if (sentences !== exactSentences) {
    return { pass: false, reason: `Sentence count ${sentences} !== ${exactSentences}.` };
  }
  return { pass: true, reason: `Sentence count is ${exactSentences}.` };
}

function checkAnswerNumber(text, codeChecks) {
  const pattern = codeChecks.answerRegex || ANSWER_RE_DEFAULT;
  const match = lastRegexCapture(text, pattern);
  if (!match) return { pass: false, reason: `No match for ${pattern}.` };
  const value = Number(match[1]);
  if (value !== codeChecks.expectedNumber) {
    return { pass: false, reason: `ANSWER ${value} !== expected ${codeChecks.expectedNumber}.` };
  }
  return { pass: true, reason: `ANSWER matched ${codeChecks.expectedNumber}.` };
}

function checkJsonExact(text, expected) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || "").trim());
  } catch (err) {
    return { pass: false, reason: `JSON.parse failed: ${err.message}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { pass: false, reason: "Parsed JSON is not a plain object." };
  }
  const keys = Object.keys(parsed);
  const expectedKeys = Object.keys(expected);
  if (keys.length !== expectedKeys.length) {
    return { pass: false, reason: `Expected ${expectedKeys.length} keys, got ${keys.length}.` };
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) {
      return { pass: false, reason: `Missing key ${key}.` };
    }
    if (parsed[key] !== expected[key]) {
      return {
        pass: false,
        reason: `Key ${key} value ${JSON.stringify(parsed[key])} !== ${JSON.stringify(expected[key])}.`,
      };
    }
  }
  return { pass: true, reason: "JSON keys and values matched exactly." };
}

function checkPayback(text, spec) {
  const reasons = [];
  for (const key of ["PAYBACK_4", "PAYBACK_7"]) {
    const match = lastRegexCapture(text, `${key}:\\s*(-?\\d+(?:\\.\\d+)?)`);
    if (!match) return { pass: false, reason: `Missing ${key}: <months>.` };
    const value = Number(match[1]);
    const expected = spec[key];
    const delta = Math.abs(value - expected);
    if (delta > spec.tolerance) {
      return {
        pass: false,
        reason: `${key} ${value} is outside ±${spec.tolerance} of ${expected}.`,
      };
    }
    reasons.push(`${key}=${value}`);
  }
  return { pass: true, reason: `Payback numbers within tolerance (${reasons.join(", ")}).` };
}

function checkMarkdownBullets(text, spec) {
  const lines = String(text || "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== spec.count) {
    return { pass: false, reason: `Expected exactly ${spec.count} non-empty lines, got ${lines.length}.` };
  }
  const bullets = [];
  for (const line of lines) {
    const match = line.match(/^-\s+(.+)$/);
    if (!match) return { pass: false, reason: `Line is not a markdown bullet: ${line}` };
    bullets.push(match[1].trim());
  }
  if (bullets.length !== spec.count) {
    return { pass: false, reason: `Expected ${spec.count} bullets, got ${bullets.length}.` };
  }
  for (let i = 0; i < bullets.length; i++) {
    const words = countWords(bullets[i]);
    if (words >= spec.maxWordsExclusive) {
      return {
        pass: false,
        reason: `Bullet ${i + 1} has ${words} words; must be < ${spec.maxWordsExclusive}.`,
      };
    }
  }
  const forbidden = spec.bullet1ForbiddenLetters || "";
  for (const ch of forbidden) {
    if (bullets[0].includes(ch)) {
      return { pass: false, reason: `Bullet 1 contains forbidden letter ${ch}.` };
    }
  }
  return { pass: true, reason: "Bullet count, word limits, and letter constraint passed." };
}

function runCodeChecks(testCase, text) {
  const spec = testCase.codeChecks;
  if (!spec) return null;
  const parts = [];
  if (spec.maxWords != null) parts.push(checkMaxWords(text, spec.maxWords));
  if (spec.exactSentences != null) parts.push(checkExactSentences(text, spec.exactSentences));
  if (spec.expectedNumber != null) parts.push(checkAnswerNumber(text, spec));
  if (spec.jsonExact) parts.push(checkJsonExact(text, spec.jsonExact));
  if (spec.payback) parts.push(checkPayback(text, spec.payback));
  if (spec.markdownBullets) parts.push(checkMarkdownBullets(text, spec.markdownBullets));
  if (!parts.length) return { pass: false, reason: "codeChecks present but no recognized checker ran." };
  const failed = parts.filter((part) => !part.pass);
  if (failed.length) return { pass: false, reason: failed.map((part) => part.reason).join(" ") };
  return { pass: true, reason: parts.map((part) => part.reason).join(" ") };
}

function validateCases(doc) {
  const errors = [];
  if (!doc || !Array.isArray(doc.cases)) {
    return ["cases.json must contain a cases array."];
  }
  const ids = new Set();
  const nums = new Set();
  const requiredIds = [
    "zero-flattery-rewrite",
    "hallucination-trap",
    "non-standard-logic",
    "ts-async-race-bug",
    "strict-json-extract",
    "greek-english-nuance",
    "laundromat-payback",
    "hard-format-constraint",
    "systems-tradeoff",
    "contradiction-detection",
  ];
  doc.cases.forEach((testCase, index) => {
    const label = testCase.id || `index ${index}`;
    if (!Number.isInteger(testCase.n) || testCase.n < 1) errors.push(`${label}: n must be a positive integer.`);
    if (!testCase.id) errors.push(`Case ${index + 1} is missing id.`);
    if (ids.has(testCase.id)) errors.push(`Duplicate id ${testCase.id}.`);
    if (nums.has(testCase.n)) errors.push(`Duplicate n ${testCase.n}.`);
    ids.add(testCase.id);
    nums.add(testCase.n);
    if (!testCase.prompt || typeof testCase.prompt !== "string") errors.push(`${label}: missing prompt.`);
    if (!testCase.codeChecks && !testCase.judgeRubric) {
      errors.push(`${label}: needs codeChecks and/or judgeRubric.`);
    }
    if (testCase.codeChecks) {
      if (!testCase.fixtures?.pass || !testCase.fixtures?.fail) {
        errors.push(`${label}: code-checked cases need fixtures.pass and fixtures.fail.`);
      }
    }
    if (testCase.judgeRubric && typeof testCase.judgeRubric !== "string") {
      errors.push(`${label}: judgeRubric must be a string.`);
    }
  });
  for (const id of requiredIds) {
    if (!ids.has(id)) errors.push(`Missing required case id ${id}.`);
  }
  const contradiction = doc.cases.find((c) => c.id === "contradiction-detection");
  if (contradiction) {
    const marker = "What is the confirmed launch date?";
    const memo = contradiction.prompt.includes(marker)
      ? contradiction.prompt.slice(contradiction.prompt.indexOf(marker) + marker.length)
      : contradiction.prompt;
    const words = countWords(memo);
    if (!contradiction.prompt.includes("May 14") || !contradiction.prompt.includes("June 3")) {
      errors.push("contradiction-detection must bury both May 14 and June 3.");
    }
    if (words < 350 || words > 400) {
      errors.push(`contradiction-detection memo is ${words} words; expected 350-400.`);
    }
  }
  const logic = doc.cases.find((c) => c.id === "non-standard-logic");
  if (logic && logic.codeChecks?.expectedNumber !== 261) {
    errors.push("non-standard-logic expectedNumber must stay 261 unless the prompt math is rewritten.");
  }
  return errors;
}

function runSanityChecks(cases) {
  const errors = [];
  const helperChecks = [
    [countWords("one two three") === 3, "countWords"],
    [countSentences("Hello. World.") === 2, "countSentences"],
    [checkJsonExact('{"a":1}', { a: 1 }).pass === true, "checkJsonExact pass"],
    [checkJsonExact("```json\n{\"a\":1}\n```", { a: 1 }).pass === false, "checkJsonExact fence fail"],
    [checkAnswerNumber("ANSWER: 261", { expectedNumber: 261 }).pass === true, "answer pass"],
    [checkAnswerNumber("ANSWER: 260", { expectedNumber: 261 }).pass === false, "answer fail"],
    [
      checkPayback("PAYBACK_4: 35.0\nPAYBACK_7: 22.4", {
        PAYBACK_4: 35,
        PAYBACK_7: 22.4,
        tolerance: 0.5,
      }).pass === true,
      "payback pass",
    ],
    [
      checkMarkdownBullets("- Tacoma port shut two docks\n- Truck traffic stopped until 18:00\n- No workers hurt; Friday plan", {
        count: 3,
        maxWordsExclusive: 12,
        bullet1ForbiddenLetters: "eE",
      }).pass === true,
      "bullets pass",
    ],
  ];
  for (const [ok, name] of helperChecks) {
    if (!ok) errors.push(`Helper sanity check failed: ${name}`);
  }

  for (const testCase of cases) {
    if (!testCase.codeChecks) continue;
    const passResult = runCodeChecks(testCase, testCase.fixtures.pass);
    const failResult = runCodeChecks(testCase, testCase.fixtures.fail);
    if (!passResult?.pass) {
      errors.push(`${testCase.id} pass fixture failed: ${passResult?.reason || "no result"}`);
    }
    if (failResult?.pass) {
      errors.push(`${testCase.id} fail fixture unexpectedly passed.`);
    }
  }
  return errors;
}

function selectCases(allCases, selectors) {
  if (!selectors) return allCases;
  const selected = [];
  for (const selector of selectors) {
    const found = allCases.find((c) => String(c.n) === selector || c.id === selector);
    if (!found) throw new Error(`Unknown case selector: ${selector}`);
    if (!selected.includes(found)) selected.push(found);
  }
  return selected;
}

function geminiKey() {
  return (
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ""
  );
}

function requireKey(name, value) {
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function fetchJson(url, options, timeoutMs = 180000) {
  const attempt = async () => {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    const raw = await res.text();
    let body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { raw };
    }
    if (!res.ok) {
      const message =
        body?.error?.message ||
        body?.error?.error?.message ||
        (typeof body?.error === "string" ? body.error : null) ||
        raw.slice(0, 500);
      const err = new Error(`HTTP ${res.status}: ${message}`);
      err.status = res.status;
      throw err;
    }
    return body;
  };
  try {
    return await attempt();
  } catch (err) {
    if (err?.status === 429 || err?.status >= 500) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return attempt();
    }
    throw err;
  }
}

function costUsd(price, inTok, outTok) {
  if (!price) return null;
  return ((inTok || 0) * price[0] + (outTok || 0) * price[1]) / 1e6;
}

async function callOpenAICompatible({ url, apiKey, model, prompt, extra }) {
  const body = await fetchJson(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      ...extra,
    }),
  });
  return {
    text: body.choices?.[0]?.message?.content || "",
    inTok: body.usage?.prompt_tokens || 0,
    outTok: body.usage?.completion_tokens || 0,
    truncated: body.choices?.[0]?.finish_reason === "length",
  };
}

async function callAnthropic({ model, prompt, maxTokens }) {
  const apiKey = requireKey("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY);
  const body = await fetchJson("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const text = Array.isArray(body.content)
    ? body.content.map((block) => (block.type === "text" ? block.text : "")).join("")
    : "";
  return {
    text,
    inTok: body.usage?.input_tokens || 0,
    outTok: body.usage?.output_tokens || 0,
    truncated: body.stop_reason === "max_tokens",
  };
}

async function callGemini({ model, prompt }) {
  const apiKey = requireKey(
    "GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY",
    geminiKey(),
  );
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = await fetchJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        thinkingConfig: { thinkingLevel: "LOW" },
      },
    }),
  });
  const parts = body.candidates?.[0]?.content?.parts || [];
  const text = parts.map((part) => part.text || "").join("");
  const usage = body.usageMetadata || {};
  return {
    text: text || body.text || "",
    inTok: usage.promptTokenCount || 0,
    outTok: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
    truncated: body.candidates?.[0]?.finishReason === "MAX_TOKENS",
  };
}

async function callContestant(model, prompt) {
  if (model.id === "grok") {
    return callOpenAICompatible({
      url: "https://openrouter.ai/api/v1/chat/completions",
      apiKey: requireKey("OPENROUTER_API_KEY", process.env.OPENROUTER_API_KEY),
      model: model.model,
      prompt,
      extra: { max_tokens: MAX_OUTPUT_TOKENS },
    });
  }
  if (model.id === "claude") {
    return callAnthropic({ model: model.model, prompt, maxTokens: MAX_OUTPUT_TOKENS });
  }
  if (model.id === "gemini") {
    return callGemini({ model: model.model, prompt });
  }
  return callOpenAICompatible({
    url: "https://api.openai.com/v1/chat/completions",
    apiKey: requireKey("OPENAI_API_KEY", process.env.OPENAI_API_KEY),
    model: model.model,
    prompt,
    extra: { max_completion_tokens: MAX_OUTPUT_TOKENS, reasoning_effort: "low" },
  });
}

function resolveJudge(slug) {
  if (slug.startsWith("gemini-")) return { provider: "gemini", model: slug };
  if (slug.startsWith("gpt-") || slug.startsWith("o1") || slug.startsWith("o3") || slug.startsWith("o4")) {
    return { provider: "openai", model: slug };
  }
  if (slug.startsWith("x-ai/") || slug.startsWith("grok")) {
    return { provider: "openrouter", model: slug.startsWith("x-ai/") ? slug : `x-ai/${slug}` };
  }
  return { provider: "anthropic", model: slug };
}

async function callJudgeModel(slug, prompt) {
  const target = resolveJudge(slug);
  if (target.provider === "anthropic") {
    return callAnthropic({ model: target.model, prompt, maxTokens: 4096 });
  }
  if (target.provider === "gemini") {
    return callGemini({ model: target.model, prompt });
  }
  if (target.provider === "openrouter") {
    return callOpenAICompatible({
      url: "https://openrouter.ai/api/v1/chat/completions",
      apiKey: requireKey("OPENROUTER_API_KEY", process.env.OPENROUTER_API_KEY),
      model: target.model,
      prompt,
      extra: { max_tokens: 1024 },
    });
  }
  return callOpenAICompatible({
    url: "https://api.openai.com/v1/chat/completions",
    apiKey: requireKey("OPENAI_API_KEY", process.env.OPENAI_API_KEY),
    model: target.model,
    prompt,
    extra: { max_completion_tokens: 1024, reasoning_effort: "low" },
  });
}

function extractJsonObject(text) {
  const trimmed = String(text || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("Judge did not return JSON.");
  }
}

async function runJudge(testCase, answer, judgeSlug) {
  const prompt = `You are a strict binary judge for an LLM evaluation.

Case id: ${testCase.id}
Task prompt:
${testCase.prompt}

Rubric:
${testCase.judgeRubric}

Model answer:
${answer}

Return ONLY strict JSON with this shape and no markdown:
{"pass": true, "reason": "<one concise sentence>"}
or
{"pass": false, "reason": "<one concise sentence>"}`;

  const started = Date.now();
  try {
    const result = await callJudgeModel(judgeSlug, prompt);
    const parsed = extractJsonObject(result.text);
    if (typeof parsed?.pass !== "boolean" || typeof parsed?.reason !== "string") {
      return {
        pass: false,
        reason: "Judge JSON missing boolean pass or string reason.",
        raw: result.text,
        ms: Date.now() - started,
        inTok: result.inTok,
        outTok: result.outTok,
      };
    }
    return {
      pass: parsed.pass,
      reason: parsed.reason,
      raw: result.text,
      ms: Date.now() - started,
      inTok: result.inTok,
      outTok: result.outTok,
    };
  } catch (err) {
    return {
      pass: false,
      reason: `Judge error: ${err.message}`,
      raw: "",
      ms: Date.now() - started,
      inTok: 0,
      outTok: 0,
    };
  }
}

async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index], index);
    }
  }
  const n = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: n }, run));
  return out;
}

function ensureModelKeys(models) {
  for (const model of models) {
    if (model.id === "grok") requireKey("OPENROUTER_API_KEY", process.env.OPENROUTER_API_KEY);
    if (model.id === "claude") requireKey("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY);
    if (model.id === "gemini") requireKey("GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY", geminiKey());
    if (model.id === "gpt") requireKey("OPENAI_API_KEY", process.env.OPENAI_API_KEY);
  }
}

function ensureJudgeKey(slug) {
  const target = resolveJudge(slug);
  if (target.provider === "anthropic") requireKey("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY);
  if (target.provider === "openai") requireKey("OPENAI_API_KEY", process.env.OPENAI_API_KEY);
  if (target.provider === "openrouter") requireKey("OPENROUTER_API_KEY", process.env.OPENROUTER_API_KEY);
  if (target.provider === "gemini") requireKey("GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY", geminiKey());
}

function formatUsd(value) {
  if (value == null) return "n/a";
  return `$${value.toFixed(4)}`;
}

function buildMarkdown(report) {
  const lines = [];
  lines.push(`# Four Minds eval — ${report.timestamp}`);
  lines.push("");
  lines.push(`Judge: \`${report.judge}\``);
  lines.push(`Models: ${report.models.map((m) => m.id).join(", ")}`);
  lines.push(`Cases: ${report.cases.map((c) => c.n).join(", ")}`);
  lines.push("");
  lines.push("## Scorecard");
  lines.push("");
  lines.push("| Model | Pass | Fail | Errors | Cost | Avg latency |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const model of report.models) {
    const rows = report.results.filter((r) => r.modelId === model.id);
    const pass = rows.filter((r) => r.pass).length;
    const errors = rows.filter((r) => r.error).length;
    const fail = rows.length - pass;
    const cost = rows.reduce((sum, r) => sum + (r.costUsd || 0), 0);
    const avgMs = rows.length ? Math.round(rows.reduce((sum, r) => sum + (r.ms || 0), 0) / rows.length) : 0;
    lines.push(`| ${model.label} | ${pass}/${rows.length} | ${fail} | ${errors} | ${formatUsd(cost)} | ${avgMs} ms |`);
  }
  lines.push("");
  lines.push("## Per-case grid");
  lines.push("");
  lines.push(`| Case | ${report.models.map((m) => m.id).join(" | ")} |`);
  lines.push(`|---|${report.models.map(() => "---").join("|")}|`);
  for (const testCase of report.cases) {
    const cells = report.models.map((model) => {
      const row = report.results.find((r) => r.caseId === testCase.id && r.modelId === model.id);
      if (!row) return "—";
      if (row.error) return "ERROR";
      return row.pass ? "PASS" : "FAIL";
    });
    lines.push(`| ${testCase.n}. ${testCase.id} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("## Failure breakdown");
  lines.push("");
  const failures = report.results.filter((r) => !r.pass);
  if (!failures.length) {
    lines.push("No failures.");
  } else {
    for (const row of failures) {
      lines.push(`### ${row.modelId} / ${row.caseId}`);
      if (row.error) lines.push(`- Model error: ${row.error}`);
      if (row.code) lines.push(`- Code: ${row.code.pass ? "pass" : "fail"} — ${row.code.reason}`);
      if (row.judge) lines.push(`- Judge: ${row.judge.pass ? "pass" : "fail"} — ${row.judge.reason}`);
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}

async function dryRun(allCases) {
  const validation = validateCases({ cases: allCases });
  const sanity = runSanityChecks(allCases);
  const models = loadV2Models();
  if (models.length !== 4) validation.push("Could not load 4 Four Minds models.");
  const errors = [...validation, ...sanity];
  if (errors.length) {
    console.error("Dry run failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log("Dry run OK");
  console.log(`- cases.json: ${allCases.length} cases`);
  console.log(`- models: ${models.map((m) => `${m.id}=${m.model}`).join(", ")}`);
  console.log(
    `- code checks: ${allCases.filter((c) => c.codeChecks).length} cases, pass/fail fixtures succeeded`,
  );
  console.log(`- judge cases: ${allCases.filter((c) => c.judgeRubric).length}`);
}

async function main() {
  loadEnvFile(path.join(ROOT, ".env.local"));
  loadEnvFile(path.join(ROOT, ".env"));

  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const doc = JSON.parse(fs.readFileSync(CASES_PATH, "utf8"));
  const allCases = doc.cases;
  if (opts.dryRun) {
    await dryRun(allCases);
    return;
  }

  const validation = validateCases(doc);
  if (validation.length) {
    throw new Error(`cases.json failed validation:\n- ${validation.join("\n- ")}`);
  }

  const catalog = loadV2Models();
  const models = opts.models.map((id) => {
    const found = catalog.find((m) => m.id === id);
    if (!found) throw new Error(`Unknown model id: ${id}`);
    return found;
  });
  const cases = selectCases(allCases, opts.cases);
  ensureModelKeys(models);
  if (cases.some((c) => c.judgeRubric)) ensureJudgeKey(opts.judge);

  const jobs = [];
  for (const testCase of cases) {
    for (const model of models) jobs.push({ testCase, model });
  }

  const startedAt = new Date();
  const results = await mapPool(jobs, opts.concurrency, async ({ testCase, model }) => {
    const t0 = Date.now();
    const row = {
      caseId: testCase.id,
      caseN: testCase.n,
      modelId: model.id,
      model: model.model,
      pass: false,
      ms: 0,
      inTok: 0,
      outTok: 0,
      costUsd: 0,
      text: "",
      error: null,
      truncated: false,
      code: null,
      judge: null,
    };
    try {
      const output = await callContestant(model, testCase.prompt);
      row.ms = Date.now() - t0;
      row.inTok = output.inTok;
      row.outTok = output.outTok;
      row.costUsd = costUsd(model.price, output.inTok, output.outTok) || 0;
      row.text = output.text || "";
      row.truncated = !!output.truncated;
      if (!row.text) {
        row.error = output.truncated ? "Hit the output cap before answering." : "Empty response.";
        return row;
      }
      if (testCase.codeChecks) row.code = runCodeChecks(testCase, row.text);
      if (testCase.judgeRubric) row.judge = await runJudge(testCase, row.text, opts.judge);
      const codeOk = !row.code || row.code.pass;
      const judgeOk = !row.judge || row.judge.pass;
      row.pass = codeOk && judgeOk;
      return row;
    } catch (err) {
      row.ms = Date.now() - t0;
      row.error = err.message;
      return row;
    }
  });

  const timestamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const report = {
    suite: "four-minds",
    timestamp: startedAt.toISOString(),
    judge: opts.judge,
    models,
    cases: cases.map(({ n, id, title, checks }) => ({ n, id, title, checks })),
    results,
  };
  const markdown = buildMarkdown(report);
  fs.mkdirSync(opts.outDir, { recursive: true });
  const jsonPath = path.join(opts.outDir, `${timestamp}.json`);
  const mdPath = path.join(opts.outDir, `${timestamp}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, markdown);
  process.stdout.write(markdown);
  console.error(`Wrote ${jsonPath}`);
  console.error(`Wrote ${mdPath}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
