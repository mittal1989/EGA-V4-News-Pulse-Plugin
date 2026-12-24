// agent.js — Multi-turn Gemini function-calling loop with full history & trace

const AGENT_MAX_STEPS = 5;
const AGENT_STEP_TIMEOUT_MS = 25000;

async function callGeminiAgentStep(
  apiKey,
  contents,
  systemInstruction,
  { declarations = TOOL_DECLARATIONS, signal = null } = {},
) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const body = {
    contents,
    generationConfig: {
      temperature: 0.2,
    },
  };

  if (declarations && declarations.length > 0) {
    body.tools = [{ functionDeclarations: declarations }];
  }

  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AGENT_STEP_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 140)}`);
    }

    return await res.json();
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Runs a multi-step agent loop carrying the full interaction history:
 * user prompt -> model tool call -> tool result -> model tool call -> ... -> final JSON/text
 * Falls back to a tool-free final synthesis turn if AGENT_MAX_STEPS is reached.
 */
async function runAgentLoop({
  apiKey,
  finnhubApiKey,
  systemInstruction,
  userPrompt,
  candidateMap = new Map(),
  allowedTools = null,
  signal = null,
  onStep,
}) {
  const declarations = Array.isArray(allowedTools)
    ? TOOL_DECLARATIONS.filter((t) => allowedTools.includes(t.name))
    : TOOL_DECLARATIONS;

  const contents = [{ role: "user", parts: [{ text: userPrompt }] }];
  const trace = [];

  for (let step = 1; step <= AGENT_MAX_STEPS; step++) {
    const data = await callGeminiAgentStep(apiKey, contents, systemInstruction, {
      declarations,
      signal,
    });
    const modelContent = data?.candidates?.[0]?.content;
    if (!modelContent) {
      throw new Error(`Empty response from Gemini at step ${step}.`);
    }

    const parts = modelContent.parts || [];
    const functionCalls = parts.filter((p) => p.functionCall);

    // Append model turn to history
    contents.push(modelContent);

    // No tool calls -> agent is done
    if (functionCalls.length === 0) {
      const finalText = parts
        .map((p) => p.text || "")
        .join("")
        .trim();
      return { finalText, trace, steps: step };
    }

    // Execute every requested tool & append results to history
    const responseParts = [];
    for (const part of functionCalls) {
      const { name, args = {} } = part.functionCall;
      onStep?.({ step, type: "call", name, args });

      const result = await executeTool(name, args, {
        finnhubApiKey,
        candidateMap,
        allowedTools,
        signal,
      });

      onStep?.({ step, type: "result", name, args, result });
      trace.push({ step, name, args, result });

      responseParts.push({
        functionResponse: {
          name,
          response: result,
        },
      });
    }

    contents.push({ role: "user", parts: responseParts });
  }

  // Reached max tool steps: force a final tool-free synthesis turn instead of failing
  contents.push({
    role: "user",
    parts: [
      {
        text: "You have reached the maximum number of tool calls. Using only the information already collected above, return the final response now in the exact requested format.",
      },
    ],
  });

  const finalData = await callGeminiAgentStep(
    apiKey,
    contents,
    systemInstruction,
    { declarations: [], signal },
  );
  const finalParts = finalData?.candidates?.[0]?.content?.parts || [];
  const finalText = finalParts
    .map((p) => p.text || "")
    .join("")
    .trim();

  if (!finalText) {
    throw new Error(
      `Agent reached max step limit (${AGENT_MAX_STEPS}) without producing a final summary.`,
    );
  }

  return { finalText, trace, steps: AGENT_MAX_STEPS + 1 };
}
