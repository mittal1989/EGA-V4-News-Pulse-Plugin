const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_SEEN_HISTORY = 300;
const ITEMS_PER_SOURCE = 3; // Expanded pool for semantic deduplication
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const NOISE_PATTERNS = [
  /^deals?:/i,
  /^podcast:/i,
  /^watch:/i,
  /^sponsored/i,
  /\bbest\s+.*\s+deals\b/i,
  /\bpromo\s+code\b/i,
];

const FEEDS_BY_THEME = {
  ai: [
    {
      source: "MIT Tech Review",
      url: "https://www.technologyreview.com/topic/artificial-intelligence/feed",
    },
    {
      source: "VentureBeat",
      url: "https://feeds.feedburner.com/venturebeat/SZYF",
    },
    { source: "Ars Technica", url: "https://arstechnica.com/ai/feed/" },
    {
      source: "ZDNet AI",
      url: "https://www.zdnet.com/topic/artificial-intelligence/rss.xml",
    },
    {
      source: "AI News",
      url: "https://www.artificialintelligence-news.com/feed/",
    },
  ],
  tech: [
    { source: "The Verge", url: "https://www.theverge.com/rss/index.xml" },
    { source: "TechCrunch", url: "https://techcrunch.com/feed/" },
    { source: "Wired", url: "https://www.wired.com/feed/rss" },
    { source: "Engadget", url: "https://www.engadget.com/rss.xml" },
    { source: "CNET", url: "https://www.cnet.com/rss/news/" },
  ],
  business: [
    {
      source: "BBC Business",
      url: "https://feeds.bbci.co.uk/news/business/rss.xml",
    },
    {
      source: "The Guardian",
      url: "https://www.theguardian.com/uk/business/rss",
    },
    {
      source: "Harvard Business Review",
      url: "https://feeds.harvardbusiness.org/harvardbusiness?format=xml",
    },
    { source: "Forbes Business", url: "https://www.forbes.com/business/feed/" },
    { source: "Fortune", url: "https://fortune.com/feed/" },
  ],
  finance: [
    {
      source: "CNBC Finance",
      url: "https://www.cnbc.com/id/10000664/device/rss/rss.html",
    },
    {
      source: "MarketWatch",
      url: "https://feeds.marketwatch.com/marketwatch/topstories",
    },
    { source: "Financial Times", url: "https://www.ft.com/markets?format=rss" },
    { source: "Investing.com", url: "https://www.investing.com/rss/news.rss" },
    {
      source: "BBC Markets",
      url: "https://feeds.bbci.co.uk/news/business/market-data/rss.xml",
    },
  ],
};

// Strict JSON Schema enforced by Gemini Structured Outputs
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

const feedContainer = document.getElementById("feed-container");
const statusText = document.getElementById("status-text");
const refreshBtn = document.getElementById("refresh-btn");
const settingsBtn = document.getElementById("settings-btn");
const settingsPanel = document.getElementById("settings-panel");
const apiKeyInput = document.getElementById("api-key-input");
const saveKeyBtn = document.getElementById("save-key-btn");
const aiEnabledToggle = document.getElementById("ai-enabled-toggle");
const aiBadge = document.getElementById("ai-badge");
const permissionBanner = document.getElementById("permission-banner");
const grantPermBtn = document.getElementById("grant-perm-btn");
const tabs = document.querySelectorAll(".tab");

let currentTheme = "ai";

// --- 1. Settings & Permissions ---
async function getSettings() {
  const { geminiApiKey = "", aiEnabled = true } =
    await browser.storage.local.get(["geminiApiKey", "aiEnabled"]);
  return { geminiApiKey, aiEnabled };
}

function updateAiBadge(geminiApiKey, aiEnabled) {
  if (geminiApiKey && aiEnabled) {
    aiBadge.classList.remove("hidden");
  } else {
    aiBadge.classList.add("hidden");
  }
}

settingsBtn.addEventListener("click", async () => {
  settingsPanel.classList.toggle("hidden");
  if (!settingsPanel.classList.contains("hidden")) {
    const { geminiApiKey, aiEnabled } = await getSettings();
    apiKeyInput.value = geminiApiKey;
    aiEnabledToggle.checked = aiEnabled;
  }
});

saveKeyBtn.addEventListener("click", async () => {
  const key = apiKeyInput.value.trim();
  const enabled = aiEnabledToggle.checked;
  await browser.storage.local.set({ geminiApiKey: key, aiEnabled: enabled });
  updateAiBadge(key, enabled);
  settingsPanel.classList.add("hidden");
  fetchThemeNews(currentTheme, true);
});

aiEnabledToggle.addEventListener("change", async () => {
  const { geminiApiKey } = await getSettings();
  await browser.storage.local.set({ aiEnabled: aiEnabledToggle.checked });
  updateAiBadge(geminiApiKey, aiEnabledToggle.checked);
});

async function ensureHostPermissions() {
  const manifest = browser.runtime.getManifest();
  const origins = manifest.host_permissions || [];
  const hasAll = await browser.permissions.contains({ origins });

  if (!hasAll) {
    permissionBanner.classList.remove("hidden");
    feedContainer.innerHTML = "";
    statusText.textContent = "Permissions needed";
    return false;
  }

  permissionBanner.classList.add("hidden");
  return true;
}

grantPermBtn.addEventListener("click", async () => {
  const manifest = browser.runtime.getManifest();
  const origins = manifest.host_permissions || [];
  const granted = await browser.permissions.request({ origins });
  if (granted) {
    permissionBanner.classList.add("hidden");
    fetchThemeNews(currentTheme, true);
  }
});

// --- 2. Seen/Read Articles ---
async function getSeenUrls() {
  const { seenUrls = [] } = await browser.storage.local.get("seenUrls");
  return new Set(seenUrls);
}

async function markUrlsAsSeen(urls) {
  const { seenUrls = [] } = await browser.storage.local.get("seenUrls");
  const updated = Array.from(new Set([...urls, ...seenUrls])).slice(
    0,
    MAX_SEEN_HISTORY,
  );
  await browser.storage.local.set({ seenUrls: updated });
}

// --- 3. RSS Parsing (Multiple Unread Candidates per Source) ---
function stripHtml(raw) {
  if (!raw) return "";
  const doc = new DOMParser().parseFromString(raw, "text/html");
  return (doc.body.textContent || "").replace(/\s+/g, " ").trim().slice(0, 320);
}

function isNoisyHeadline(title) {
  return NOISE_PATTERNS.some((pattern) => pattern.test(title));
}

function parseUnreadCandidates(xmlText, sourceName, seenSet, sourceIdx) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "text/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error(`Invalid XML from ${sourceName}`);
  }

  const items = Array.from(doc.querySelectorAll("item, entry"));
  const candidates = [];

  for (const item of items) {
    if (candidates.length >= ITEMS_PER_SOURCE) break;

    const title = item.querySelector("title")?.textContent?.trim() || "";
    if (!title || isNoisyHeadline(title)) continue;

    let link = "";
    const linkEl = item.querySelector("link");
    if (linkEl) {
      link = linkEl.getAttribute("href") || linkEl.textContent.trim();
    }
    if (!link || seenSet.has(link)) continue;

    const rawDesc =
      item.querySelector("description")?.textContent ||
      item.querySelector("summary")?.textContent ||
      item.querySelector("content")?.textContent ||
      "";
    const snippet = stripHtml(rawDesc);

    const dateRaw =
      item.querySelector("pubDate")?.textContent ||
      item.querySelector("published")?.textContent ||
      item.querySelector("updated")?.textContent ||
      "";
    const timestamp = dateRaw ? new Date(dateRaw).getTime() : Date.now();

    candidates.push({
      id: `s${sourceIdx}_i${candidates.length}`,
      source: sourceName,
      title,
      snippet,
      link,
      timestamp: isNaN(timestamp) ? Date.now() : timestamp,
    });
  }

  return candidates;
}

// --- 4. Gemini Streaming, Partial Rendering & Strict Validation ---
function buildPrompt(
  candidates,
  targetCount,
  validationError = null,
  previousOutput = null,
) {
  const compactList = candidates.map((c) => ({
    id: c.id,
    source: c.source,
    title: c.title,
    snippet: c.snippet || c.title,
  }));

  let prompt = `You are a concise executive news editor.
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

  if (validationError) {
    prompt += `\n\nYOUR PREVIOUS REPLY FAILED VALIDATION:
Previous output: ${previousOutput}
Validation error: ${validationError}

Fix every error above and return strictly valid JSON matching the schema.`;
  }

  return prompt;
}

// Extracts partial "briefing" strings from the streaming JSON buffer for live UX
function renderStreamingPreview(rawBuffer) {
  const matches = [];
  const regex =
    /"source"\s*:\s*"([^"]+)"[\s\S]*?"briefing"\s*:\s*"((?:\\.|[^"\\])*)/g;
  let m;
  while ((m = regex.exec(rawBuffer)) !== null) {
    matches.push({
      source: m[1],
      briefing: m[2].replace(/\\"/g, '"').replace(/\\n/g, " "),
    });
  }

  if (matches.length === 0) return;

  feedContainer.innerHTML = matches
    .map(
      (item, idx) => `
      <div class="card streaming">
        <div class="card-meta">
          <div class="meta-left">
            <span class="source-badge">${item.source}</span>
            <span class="new-pill">AI</span>
          </div>
          <span class="time-ago">Streaming…</span>
        </div>
        <div class="card-briefing">${item.briefing}${
          idx === matches.length - 1 ? '<span class="cursor"></span>' : ""
        }</div>
      </div>
    `,
    )
    .join("");
}

async function callGeminiStream(apiKey, prompt) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse&key=${encodeURIComponent(
    apiKey,
  )}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
    throw new Error(`Gemini HTTP ${response.status}: ${errText.slice(0, 120)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";
  let accumulatedJson = "";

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
          accumulatedJson += textPart;
          renderStreamingPreview(accumulatedJson);
        }
      } catch {
        // Ignore incomplete SSE frames
      }
    }
  }

  return accumulatedJson.trim();
}

function validateAiResponse(rawJson, candidateMap, targetCount) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { valid: false, error: `Invalid JSON syntax: ${err.message}` };
  }

  if (!parsed || !Array.isArray(parsed.articles)) {
    return { valid: false, error: `Missing top-level "articles" array.` };
  }

  if (parsed.articles.length !== targetCount) {
    return {
      valid: false,
      error: `Expected exactly ${targetCount} articles, got ${parsed.articles.length}.`,
    };
  }

  const seenIds = new Set();
  const seenSources = new Set();

  for (let i = 0; i < parsed.articles.length; i++) {
    const item = parsed.articles[i];
    if (!item || typeof item.id !== "string" || !item.id.trim()) {
      return {
        valid: false,
        error: `articles[${i}].id must be a non-empty string.`,
      };
    }
    if (!candidateMap.has(item.id)) {
      return {
        valid: false,
        error: `articles[${i}].id "${item.id}" does not exist in the provided candidate list.`,
      };
    }
    if (seenIds.has(item.id)) {
      return { valid: false, error: `Duplicate article id "${item.id}".` };
    }
    const candidate = candidateMap.get(item.id);
    if (seenSources.has(candidate.source)) {
      return {
        valid: false,
        error: `Duplicate source "${candidate.source}". All ${targetCount} must be from different sources.`,
      };
    }
    if (typeof item.briefing !== "string" || item.briefing.trim().length < 15) {
      return {
        valid: false,
        error: `articles[${i}].briefing must be a non-empty summary sentence.`,
      };
    }

    seenIds.add(item.id);
    seenSources.add(candidate.source);
  }

  const enriched = parsed.articles.map((item) => {
    const c = candidateMap.get(item.id);
    return {
      source: c.source,
      title: item.briefing.trim(),
      link: c.link,
      timestamp: c.timestamp,
      isAi: true,
    };
  });

  return { valid: true, articles: enriched };
}

async function generateBriefingsWithRetry(apiKey, candidates) {
  const uniqueSourcesCount = new Set(candidates.map((c) => c.source)).size;
  const targetCount = Math.min(3, uniqueSourcesCount);
  const candidateMap = new Map(candidates.map((c) => [c.id, c]));

  // Attempt 1
  statusText.textContent = "Streaming AI briefings…";
  const prompt1 = buildPrompt(candidates, targetCount);
  const raw1 = await callGeminiStream(apiKey, prompt1);
  const check1 = validateAiResponse(raw1, candidateMap, targetCount);
  if (check1.valid) return check1.articles;

  // Retry once with explicit validation error feedback
  statusText.textContent = "Validation failed — retrying once…";
  const prompt2 = buildPrompt(candidates, targetCount, check1.error, raw1);
  const raw2 = await callGeminiStream(apiKey, prompt2);
  const check2 = validateAiResponse(raw2, candidateMap, targetCount);
  if (check2.valid) return check2.articles;

  throw new Error(`Retry failed: ${check2.error}`);
}

// --- 5. Rendering & Main Flow ---
function formatTimeAgo(timestamp) {
  const diffSec = Math.max(1, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function renderSkeleton() {
  feedContainer.innerHTML = `
    <div class="skeleton"></div>
    <div class="skeleton"></div>
    <div class="skeleton"></div>
  `;
}

async function renderArticles(articles, cachedAt) {
  if (!articles || articles.length === 0) {
    feedContainer.innerHTML = `<div class="error-msg">All caught up! No unread articles found right now.</div>`;
    return;
  }

  const seenSet = await getSeenUrls();

  feedContainer.innerHTML = articles
    .map((article) => {
      const isSeen = seenSet.has(article.link);
      return `
        <a class="card ${isSeen ? "seen" : ""}" href="${article.link}" data-url="${article.link}" target="_blank" rel="noopener noreferrer">
          <div class="card-meta">
            <div class="meta-left">
              <span class="source-badge">${article.source}</span>
              ${!isSeen ? `<span class="new-pill">${article.isAi ? "BRIEF" : "NEW"}</span>` : ""}
            </div>
            <span class="time-ago">${formatTimeAgo(article.timestamp)}</span>
          </div>
          <div class="card-briefing">${article.title}</div>
        </a>
      `;
    })
    .join("");

  // Gray out immediately on click; stay visible until Refresh
  feedContainer.querySelectorAll(".card").forEach((card) => {
    card.addEventListener("click", () => {
      card.classList.add("seen");
      card.querySelector(".new-pill")?.remove();
      markUrlsAsSeen([card.dataset.url]);
    });
  });

  statusText.textContent = `Updated ${formatTimeAgo(cachedAt)}`;
}

function fallbackTopThree(candidates) {
  const bySource = new Map();
  const sorted = [...candidates].sort((a, b) => b.timestamp - a.timestamp);
  for (const c of sorted) {
    if (!bySource.has(c.source)) {
      bySource.set(c.source, {
        source: c.source,
        title: c.title,
        link: c.link,
        timestamp: c.timestamp,
        isAi: false,
      });
    }
    if (bySource.size === 3) break;
  }
  return Array.from(bySource.values());
}

async function fetchThemeNews(theme, forceRefresh = false) {
  const permitted = await ensureHostPermissions();
  if (!permitted) return;

  const { geminiApiKey, aiEnabled } = await getSettings();
  updateAiBadge(geminiApiKey, aiEnabled);

  const cacheKey = `theme_${theme}`;
  if (!forceRefresh) {
    const stored = await browser.storage.local.get(cacheKey);
    const cached = stored[cacheKey];
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      await renderArticles(cached.articles, cached.cachedAt);
      return;
    }
  }

  renderSkeleton();
  refreshBtn.classList.add("spinning");
  statusText.textContent = "Fetching RSS feeds…";

  const seenSet = await getSeenUrls();
  const sources = FEEDS_BY_THEME[theme];

  const results = await Promise.allSettled(
    sources.map(async ({ source, url }, idx) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const xml = await response.text();
      return parseUnreadCandidates(xml, source, seenSet, idx);
    }),
  );

  const allCandidates = results
    .filter((res) => res.status === "fulfilled")
    .flatMap((res) => res.value);

  let finalArticles = [];
  if (allCandidates.length > 0) {
    if (geminiApiKey && aiEnabled) {
      try {
        finalArticles = await generateBriefingsWithRetry(
          geminiApiKey,
          allCandidates,
        );
      } catch (err) {
        console.warn("AI briefing failed, falling back to headlines:", err);
        finalArticles = fallbackTopThree(allCandidates);
      }
    } else {
      finalArticles = fallbackTopThree(allCandidates);
    }
  }

  refreshBtn.classList.remove("spinning");

  const cachedAt = Date.now();
  if (finalArticles.length > 0) {
    await browser.storage.local.set({
      [cacheKey]: { articles: finalArticles, cachedAt },
    });
  }

  await renderArticles(finalArticles, cachedAt);
}

// Event Listeners
tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    tabs.forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    currentTheme = tab.dataset.theme;
    fetchThemeNews(currentTheme);
  });
});

refreshBtn.addEventListener("click", () => {
  fetchThemeNews(currentTheme, true);
});

// Initial Load
fetchThemeNews(currentTheme);
