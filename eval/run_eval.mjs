import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_KEY = process.env.GEMINI_API_KEY;

// December 2026 standard paid-tier rates (USD per 1M tokens)
const MODELS = [
  { name: "gemini-3.5-flash-lite", priceIn: 0.3, priceOut: 2.5 },
  { name: "gemini-4-hydrogen", priceIn: 1.5, priceOut: 7.5 },
];

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    articles: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          source: { type: "STRING" },
          briefing: { type: "STRING" },
        },
        required: ["id", "source", "briefing"],
      },
    },
  },
  required: ["articles"],
};

export function buildPrompt(candidates, targetCount) {
  const compactList = candidates.map((c) => ({
    id: c.id,
    source: c.source,
    title: c.title,
    snippet: c.snippet || c.title,
  }));

  return `You are a concise executive news editor.
Given the candidate articles below, perform TWO tasks:
1. SEMANTIC DEDUPLICATION: Identify articles covering the same underlying real-world event (even across different sources) and keep at most ONE per event.
2. EXECUTIVE BRIEFING: Pick exactly ${targetCount} distinct events from ${targetCount} DIFFERENT sources (preferring newer/more impactful stories). For each selected article, write a neutral, factual 2-sentence "what you need to know" briefing summarizing the news. Do NOT repeat clickbait headlines.

Rules:
- Every "id" MUST exactly match one of the provided candidate IDs.
- All "source" values MUST be distinct (no duplicate sources).
- All "id" values MUST be distinct.
- Return valid JSON matching the schema.

Candidates:
${JSON.stringify(compactList, null, 2)}`;
}

export function validateResponse(
  rawJson,
  candidateMap,
  targetCount,
  forbiddenDuplicateGroups = [],
) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      validJson: false,
      dedupPassed: false,
      success: false,
      error: `Invalid JSON: ${err.message}`,
    };
  }

  if (!parsed || !Array.isArray(parsed.articles)) {
    return {
      validJson: true,
      dedupPassed: false,
      success: false,
      error: "Missing articles array",
    };
  }

  if (parsed.articles.length !== targetCount) {
    return {
      validJson: true,
      dedupPassed: false,
      success: false,
      error: `Expected ${targetCount} articles, got ${parsed.articles.length}`,
    };
  }

  const seenIds = new Set();
  const seenSources = new Set();

  for (let i = 0; i < parsed.articles.length; i++) {
    const item = parsed.articles[i];
    if (!item || typeof item.id !== "string" || !candidateMap.has(item.id)) {
      return {
        validJson: true,
        dedupPassed: false,
        success: false,
        error: `Invalid/unknown id at index ${i}`,
      };
    }
    if (seenIds.has(item.id)) {
      return {
        validJson: true,
        dedupPassed: false,
        success: false,
        error: `Duplicate id ${item.id}`,
      };
    }
    const candidate = candidateMap.get(item.id);
    if (seenSources.has(candidate.source)) {
      return {
        validJson: true,
        dedupPassed: false,
        success: false,
        error: `Duplicate source ${candidate.source}`,
      };
    }
    if (typeof item.briefing !== "string" || item.briefing.trim().length < 15) {
      return {
        validJson: true,
        dedupPassed: false,
        success: false,
        error: `Briefing too short at index ${i}`,
      };
    }
    seenIds.add(item.id);
    seenSources.add(candidate.source);
  }

  for (const group of forbiddenDuplicateGroups) {
    const pickedFromGroup = group.filter((id) => seenIds.has(id));
    if (pickedFromGroup.length > 1) {
      return {
        validJson: true,
        dedupPassed: false,
        success: false,
        error: `Semantic deduplication failed: picked multiple items from same event cluster [${pickedFromGroup.join(", ")}]`,
      };
    }
  }

  return { validJson: true, dedupPassed: true, success: true, error: null };
}

async function runSingleCall(modelName, prompt) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:streamGenerateContent?alt=sse`;

  const start = performance.now();
  let ttftMs = null;
  let accumulatedText = "";
  let promptTokens = 0;
  let outputTokens = 0;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": API_KEY,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`HTTP ${response.status}: ${errText.slice(0, 120)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    sseBuffer += decoder.decode(value, { stream: true });
    const lines = sseBuffer.split("\n");
    sseBuffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;

      try {
        const chunk = JSON.parse(jsonStr);
        const textPart =
          chunk?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (textPart) {
          if (ttftMs === null) ttftMs = performance.now() - start;
          accumulatedText += textPart;
        }
        if (chunk?.usageMetadata) {
          promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
          outputTokens =
            chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
        }
      } catch {
        // Ignore partial SSE frames
      }
    }
  }

  const totalMs = performance.now() - start;
  return {
    raw: accumulatedText.trim(),
    ttftMs: ttftMs ?? totalMs,
    totalMs,
    promptTokens,
    outputTokens,
  };
}

function calcCost(promptTokens, outputTokens, priceIn, priceOut) {
  return (
    (promptTokens / 1_000_000) * priceIn + (outputTokens / 1_000_000) * priceOut
  );
}

async function evaluateModel(model, tasks) {
  let successCount = 0;
  let validJsonCount = 0;
  let dedupTasks = 0;
  let dedupPassCount = 0;
  let totalTtft = 0;
  let totalLatency = 0;
  let totalCost = 0;
  let apiErrors = 0;
  const failures = [];

  for (const task of tasks) {
    const candidateMap = new Map(task.candidates.map((c) => [c.id, c]));
    const targetCount = Math.min(
      3,
      new Set(task.candidates.map((c) => c.source)).size,
    );
    const prompt = buildPrompt(task.candidates, targetCount);
    const dupGroups = task.forbidden_duplicate_groups || [];
    if (dupGroups.length > 0) dedupTasks++;

    try {
      const res = await runSingleCall(model.name, prompt);
      const check = validateResponse(
        res.raw,
        candidateMap,
        targetCount,
        dupGroups,
      );
      const cost = calcCost(
        res.promptTokens,
        res.outputTokens,
        model.priceIn,
        model.priceOut,
      );

      totalTtft += res.ttftMs;
      totalLatency += res.totalMs;
      totalCost += cost;

      if (check.validJson) validJsonCount++;
      if (dupGroups.length > 0 && check.dedupPassed) dedupPassCount++;
      if (check.success) {
        successCount++;
      } else {
        failures.push(`${task.id}: ${check.error}`);
      }
    } catch (err) {
      apiErrors++;
      failures.push(`${task.id}: ${err.message}`);
    }
  }

  const completed = tasks.length - apiErrors;
  const avgTtft = completed > 0 ? Math.round(totalTtft / completed) : 0;
  const avgTotal = completed > 0 ? Math.round(totalLatency / completed) : 0;
  const estPer1k = completed > 0 ? (totalCost / completed) * 1000 : 0;

  return {
    model: model.name,
    tasks: tasks.length,
    successRate: `${((successCount / tasks.length) * 100).toFixed(1)}%`,
    dedupRate:
      dedupTasks > 0
        ? `${((dedupPassCount / dedupTasks) * 100).toFixed(1)}%`
        : "N/A",
    validJsonRate: `${((validJsonCount / tasks.length) * 100).toFixed(1)}%`,
    avgLatency: `${avgTtft} ms / ${avgTotal} ms`,
    totalCost: `$${totalCost.toFixed(6)}`,
    estPer1k: `$${estPer1k.toFixed(3)}`,
    failures,
  };
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  if (!API_KEY) {
    console.error("Missing GEMINI_API_KEY environment variable.");
    console.error('Run: GEMINI_API_KEY="your-key" node eval/run_eval.mjs');
    process.exit(1);
  }

  const tasks = JSON.parse(
    fs.readFileSync(path.join(__dirname, "baseline_tasks.json"), "utf8"),
  );

  console.log(
    `Running ${tasks.length} baseline tasks across ${MODELS.length} models...\n`,
  );
  const results = [];

  for (const model of MODELS) {
    console.log(`-> Evaluating ${model.name}...`);
    results.push(await evaluateModel(model, tasks));
  }

  console.log("\n=== Benchmark Summary ===");
  console.table(
    results.map((r) => ({
      Model: r.model,
      Tasks: r.tasks,
      "Success Rate": r.successRate,
      "Dedup Rate": r.dedupRate,
      "Valid-JSON Rate": r.validJsonRate,
      "Avg Latency (TTFT / Total)": r.avgLatency,
      "Total Cost": r.totalCost,
      "Est. / 1K Calls": r.estPer1k,
    })),
  );

  for (const r of results) {
    if (r.failures.length > 0) {
      console.log(`\nFailures for ${r.model}:`);
      r.failures.forEach((f) => console.log(`  - ${f}`));
    }
  }
}
