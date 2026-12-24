const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_SEEN_HISTORY = 300;
const ITEMS_PER_SOURCE = 3; // Expanded pool for semantic deduplication
const KEYWORD_FEED_MAX_ITEMS = 15; // Candidate pool size for keyword-search feeds
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ORIGIN = "https://generativelanguage.googleapis.com/*";
const HN_ORIGIN = "https://hn.algolia.com/*";
const FINNHUB_ORIGIN = "https://finnhub.io/*";
const STREAM_TIMEOUT_MS = 30000;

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
const finnhubKeyInput = document.getElementById("finnhub-key-input");
const agentBtn = document.getElementById("agent-btn");
const tickerForm = document.getElementById("ticker-form");
const tickerInput = document.getElementById("ticker-input");
const tracePanel = document.getElementById("trace-panel");
const traceSummary = document.getElementById("trace-summary");
const traceLog = document.getElementById("trace-log");
const listenBtn = document.getElementById("listen-btn");
const themeTabsContainer = document.getElementById("theme-tabs");
const addTopicBtn = document.getElementById("add-topic-btn");
const customTopicDrawer = document.getElementById("custom-topic-drawer");
const customTopicNameInput = document.getElementById("custom-topic-name");
const customTopicUrlInput = document.getElementById("custom-topic-url");
const customTopicError = document.getElementById("custom-topic-error");
const saveTopicBtn = document.getElementById("save-topic-btn");
const queueBtn = document.getElementById("queue-btn");
const queueCountEl = document.getElementById("queue-count");
const queuePanel = document.getElementById("queue-panel");
const queueListEl = document.getElementById("queue-list");
const clearQueueBtn = document.getElementById("clear-queue-btn");

let currentTheme = "ai";
let activeRequestId = 0;
let activeController = null;

function beginRequest() {
  if (activeController) {
    activeController.abort();
  }
  activeController = new AbortController();
  activeRequestId += 1;
  return { requestId: activeRequestId, signal: activeController.signal };
}

function isCurrentRequest(requestId) {
  return requestId === activeRequestId;
}

// --- Safe DOM & URL Utilities ---
function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function createEl(tag, className, textContent) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

function showFeedMessage(message) {
  feedContainer.replaceChildren(createEl("div", "error-msg", message));
}

function renderSkeleton() {
  feedContainer.replaceChildren(
    createEl("div", "skeleton"),
    createEl("div", "skeleton"),
    createEl("div", "skeleton"),
  );
}

// --- 1. Settings & Permissions ---
async function getSettings() {
  const {
    geminiApiKey = "",
    finnhubApiKey = "",
    aiEnabled = true,
  } = await browser.storage.local.get([
    "geminiApiKey",
    "finnhubApiKey",
    "aiEnabled",
  ]);
  return { geminiApiKey, finnhubApiKey, aiEnabled };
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
    queuePanel.classList.add("hidden");
    const { geminiApiKey, finnhubApiKey, aiEnabled } = await getSettings();
    apiKeyInput.value = geminiApiKey;
    finnhubKeyInput.value = finnhubKey;
    aiEnabledToggle.checked = aiEnabled;
  }
});

saveKeyBtn.addEventListener("click", async () => {
  const key = apiKeyInput.value.trim();
  const finnhubKey = finnhubKeyInput.value.trim();
  const enabled = aiEnabledToggle.checked;
  await browser.storage.local.set({
    geminiApiKey: key,
    finnhubApiKey: finnhubKey,
    aiEnabled: enabled,
  });
  updateAiBadge(key, enabled);
  settingsPanel.classList.add("hidden");
  fetchThemeNews(currentTheme, true);
});

aiEnabledToggle.addEventListener("change", async () => {
  const { geminiApiKey } = await getSettings();
  await browser.storage.local.set({ aiEnabled: aiEnabledToggle.checked });
  updateAiBadge(geminiApiKey, aiEnabledToggle.checked);
});

function toOriginPattern(urlStr) {
  try {
    return `${new URL(urlStr).origin}/*`;
  } catch {
    return null;
  }
}

async function getRequiredOriginsForTheme(theme, { includeAi = false } = {}) {
  const origins = new Set();
  const sources = await getSourcesForTheme(theme);
  for (const s of sources) {
    const pattern = toOriginPattern(s.url);
    if (pattern) origins.add(pattern);
  }
  if (includeAi) {
    origins.add(GEMINI_ORIGIN);
  }
  return Array.from(origins);
}

async function ensureHostPermissions(originsToCheck = null) {
  const origins =
    originsToCheck && originsToCheck.length > 0
      ? originsToCheck
      : browser.runtime.getManifest().host_permissions || [];

  const hasRequired = await browser.permissions.contains({ origins });
  if (!hasRequired) {
    permissionBanner.classList.remove("hidden");
    feedContainer.replaceChildren();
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

function parseUnreadCandidates(
  xmlText,
  sourceName,
  seenSet,
  sourceIdx,
  { perItemSource = false, maxItems = null } = {},
) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "text/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error(`Invalid XML from ${sourceName}`);
  }

  const limit =
    maxItems ?? (perItemSource ? KEYWORD_FEED_MAX_ITEMS : ITEMS_PER_SOURCE);
  const items = Array.from(doc.querySelectorAll("item, entry"));
  const candidates = [];
  const perPublisherCounts = new Map();

  for (const item of items) {
    if (candidates.length >= limit) break;

    let title = item.querySelector("title")?.textContent?.trim() || "";
    if (!title || isNoisyHeadline(title)) continue;

    let itemSource = sourceName;
    if (perItemSource) {
      const tagSource = item.querySelector("source")?.textContent?.trim();
      if (tagSource) {
        itemSource = tagSource;
        const suffix = ` - ${tagSource}`;
        if (title.endsWith(suffix) && title.length > suffix.length + 5) {
          title = title.slice(0, -suffix.length).trim();
        }
      } else {
        const titleParts = title.match(/^(.*?)\s+-\s+([^-]{2,40})$/);
        if (titleParts && titleParts[1].length > 10) {
          title = titleParts[1].trim();
          itemSource = titleParts[2].trim();
        }
      }

      const pubCount = perPublisherCounts.get(itemSource) || 0;
      if (pubCount >= ITEMS_PER_SOURCE) continue;
    }

    let link = "";
    const linkEl = item.querySelector("link");
    if (linkEl) {
      link = (linkEl.getAttribute("href") || linkEl.textContent || "").trim();
    }
    if (!isSafeHttpUrl(link) || seenSet.has(link)) continue;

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

    if (perItemSource) {
      perPublisherCounts.set(
        itemSource,
        (perPublisherCounts.get(itemSource) || 0) + 1,
      );
    }

    candidates.push({
      id: `s${sourceIdx}_i${candidates.length}`,
      source: itemSource,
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

function decodeJsonStringFragment(fragment) {
  return fragment
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/\\\\/g, "\\");
}

function extractStreamingArticles(rawBuffer) {
  const articlesStart = rawBuffer.indexOf('"articles"');
  const slice =
    articlesStart !== -1 ? rawBuffer.slice(articlesStart) : rawBuffer;
  const arrayStart = slice.indexOf("[");
  if (arrayStart === -1) return [];

  const chunks = slice.slice(arrayStart + 1).split(/\{/);
  const items = [];

  for (const chunk of chunks) {
    const sourceMatch = chunk.match(/"source"\s*:\s*"((?:\\.|[^"\\])*)"/);
    const briefingMatch = chunk.match(/"briefing"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (!briefingMatch) continue;

    items.push({
      source: sourceMatch
        ? decodeJsonStringFragment(sourceMatch[1])
        : "AI Briefing",
      briefing: decodeJsonStringFragment(briefingMatch[1]),
    });
  }

  return items;
}

// Extracts partial "briefing" strings from the streaming JSON buffer for live UX
function renderStreamingPreview(rawBuffer) {
  const matches = extractStreamingArticles(rawBuffer);
  if (matches.length === 0) return;

  const nodes = matches.map((item, idx) => {
    const card = createEl("div", "card streaming");
    const meta = createEl("div", "card-meta");
    const metaLeft = createEl("div", "meta-left");
    metaLeft.append(
      createEl("span", "source-badge", item.source),
      createEl("span", "new-pill", "AI"),
    );
    meta.append(metaLeft, createEl("span", "time-ago", "Streaming…"));

    const body = createEl("div", "card-briefing", item.briefing);
    if (idx === matches.length - 1) {
      body.appendChild(createEl("span", "cursor"));
    }

    card.append(meta, body);
    return card;
  });

  feedContainer.replaceChildren(...nodes);
}

async function callGeminiStream(apiKey, prompt, signal = null, onChunk = null) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Gemini HTTP ${response.status}: ${errText.slice(0, 120)}`,
      );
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
            if (onChunk) {
              onChunk(accumulatedJson);
            } else {
              renderStreamingPreview(accumulatedJson);
            }
          }
        } catch {
          // Ignore incomplete SSE frames
        }
      }
    }

    return accumulatedJson.trim();
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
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

async function generateBriefingsWithRetry(apiKey, candidates, signal = null) {
  const uniqueSourcesCount = new Set(candidates.map((c) => c.source)).size;
  const targetCount = Math.min(3, uniqueSourcesCount);
  const candidateMap = new Map(candidates.map((c) => [c.id, c]));

  // Attempt 1
  statusText.textContent = "Streaming AI briefings…";
  const prompt1 = buildPrompt(candidates, targetCount);
  const raw1 = await callGeminiStream(apiKey, prompt1, signal);
  const check1 = validateAiResponse(raw1, candidateMap, targetCount);
  if (check1.valid) return check1.articles;

  // Retry once with explicit validation error feedback
  statusText.textContent = "Validation failed — retrying once…";
  const prompt2 = buildPrompt(candidates, targetCount, check1.error, raw1);
  const raw2 = await callGeminiStream(apiKey, prompt2, signal);
  const check2 = validateAiResponse(raw2, candidateMap, targetCount);
  if (check2.valid) return check2.articles;

  throw new Error(`Retry failed: ${check2.error}`);
}

const HISTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BRIEFING_HISTORY = 60;

async function saveToBriefingHistory(theme, articles) {
  if (!articles || articles.length === 0) return;
  const { briefingHistory = [] } =
    await browser.storage.local.get("briefingHistory");
  const now = Date.now();
  const date = new Date(now).toISOString().slice(0, 10);

  const newEntries = articles.map((a) => ({
    date,
    timestamp: now,
    theme,
    source: a.source,
    title: a.title,
    link: a.link,
  }));

  const seenLinks = new Set(newEntries.map((e) => e.link));
  const pruned = briefingHistory.filter(
    (e) => now - e.timestamp < HISTORY_TTL_MS && !seenLinks.has(e.link),
  );

  const updated = [...newEntries, ...pruned].slice(0, MAX_BRIEFING_HISTORY);
  await browser.storage.local.set({ briefingHistory: updated });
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

function getBadgeDirectionClass(badgeText) {
  const match = String(badgeText || "").match(/([+-]?\d+(?:\.\d+)?)\s*%/);
  if (!match) return "";
  const val = parseFloat(match[1]);
  if (val > 0) return "up";
  if (val < 0) return "down";
  return "";
}

function buildArticleCard(article, isSeen, { isAgent = false } = {}) {
  const safeHref = isSafeHttpUrl(article.link) ? article.link : "#";
  const card = createEl("a", `card${isSeen ? " seen" : ""}`);
  card.href = safeHref;
  card.dataset.url = safeHref;
  if (safeHref !== "#") {
    card.target = "_blank";
    card.rel = "noopener noreferrer";
  }

  const meta = createEl("div", "card-meta");
  const metaLeft = createEl("div", "meta-left");
  metaLeft.appendChild(createEl("span", "source-badge", article.source));

  if (!isSeen) {
    if (isAgent) {
      const pillLabel = article.isUpdate ? "UPDATE" : "AGENT";
      const pillClass = article.isUpdate ? "new-pill update" : "new-pill";
      metaLeft.appendChild(createEl("span", pillClass, pillLabel));
    } else {
      metaLeft.appendChild(
        createEl("span", "new-pill", article.isAi ? "BRIEF" : "NEW"),
      );
    }
  }

  meta.append(
    metaLeft,
    createEl("span", "time-ago", formatTimeAgo(article.timestamp)),
  );

  const briefingEl = createEl("div", "card-briefing", article.title);
  card.append(meta, briefingEl);

  if (isAgent && (article.badge || article.saved)) {
    const pills = createEl("div", "card-pills");
    if (article.badge) {
      const dir = getBadgeDirectionClass(article.badge);
      pills.appendChild(
        createEl("span", `meta-pill${dir ? ` ${dir}` : ""}`, article.badge),
      );
    }
    if (article.saved) {
      pills.appendChild(createEl("span", "meta-pill saved", "★ Saved"));
    }
    card.appendChild(pills);
  }

  card.addEventListener("click", (e) => {
    if (safeHref === "#") {
      e.preventDefault();
      return;
    }
    card.classList.add("seen");
    card.querySelector(".new-pill")?.remove();
    markUrlsAsSeen([safeHref]);
  });

  return card;
}

async function renderArticles(
  articles,
  cachedAt,
  { isAgent = false, statusOverride = null } = {},
) {
  if (!articles || articles.length === 0) {
    showFeedMessage("All caught up! No unread articles found right now.");
    return;
  }

  const seenSet = await getSeenUrls();
  const cards = articles.map((article) =>
    buildArticleCard(article, seenSet.has(article.link), { isAgent }),
  );
  feedContainer.replaceChildren(...cards);

  statusText.textContent =
    statusOverride || `Updated ${formatTimeAgo(cachedAt)}`;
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
  const { requestId, signal } = beginRequest();
  const { geminiApiKey, aiEnabled } = await getSettings();
  if (!isCurrentRequest(requestId)) return;

  updateAiBadge(geminiApiKey, aiEnabled);

  const requiredOrigins = await getRequiredOriginsForTheme(theme, {
    includeAi: Boolean(geminiApiKey && aiEnabled),
  });
  const permitted = await ensureHostPermissions(requiredOrigins);
  if (!permitted || !isCurrentRequest(requestId)) return;

  const cacheKey = `theme_${theme}`;
  if (!forceRefresh) {
    const stored = await browser.storage.local.get(cacheKey);
    if (!isCurrentRequest(requestId)) return;
    const cached = stored[cacheKey];
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      await renderArticles(cached.articles, cached.cachedAt);
      return;
    }
  }

  renderSkeleton();
  refreshBtn.classList.add("spinning");
  statusText.textContent = "Fetching RSS feeds…";

  try {
    const seenSet = await getSeenUrls();
    const sources = await getSourcesForTheme(theme);

    const results = await Promise.allSettled(
      sources.map(async ({ source, url, perItemSource = false }, idx) => {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const xml = await response.text();
        return parseUnreadCandidates(xml, source, seenSet, idx, {
          perItemSource,
        });
      }),
    );

    if (!isCurrentRequest(requestId)) return;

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
            signal,
          );
        } catch (err) {
          if (err.name === "AbortError" || !isCurrentRequest(requestId)) return;
          console.warn("AI briefing failed, falling back to headlines:", err);
          finalArticles = fallbackTopThree(allCandidates);
        }
      } else {
        finalArticles = fallbackTopThree(allCandidates);
      }
    }

    if (!isCurrentRequest(requestId)) return;

    const cachedAt = Date.now();
    if (finalArticles.length > 0) {
      await browser.storage.local.set({
        [cacheKey]: { articles: finalArticles, cachedAt },
      });
      await saveToBriefingHistory(theme, finalArticles);
    }

    if (!isCurrentRequest(requestId)) return;
    await renderArticles(finalArticles, cachedAt);
  } catch (err) {
    if (err.name === "AbortError" || !isCurrentRequest(requestId)) return;
    statusText.textContent = "Error loading feeds";
    showFeedMessage(err.message);
  } finally {
    if (isCurrentRequest(requestId)) {
      refreshBtn.classList.remove("spinning");
    }
  }
}

// --- Reading Queue UI ---
async function getSavedQueue() {
  const { savedQueue = [] } = await browser.storage.local.get("savedQueue");
  return savedQueue;
}

async function refreshQueueUI() {
  const savedQueue = await getSavedQueue();
  if (savedQueue.length > 0) {
    queueCountEl.textContent = String(savedQueue.length);
    queueCountEl.classList.remove("hidden");
    clearQueueBtn.classList.remove("hidden");
  } else {
    queueCountEl.textContent = "0";
    queueCountEl.classList.add("hidden");
    clearQueueBtn.classList.add("hidden");
  }

  if (savedQueue.length === 0) {
    queueListEl.replaceChildren(
      createEl(
        "div",
        "queue-empty",
        "No saved articles yet. Run ✦ Agent to save high-impact stories.",
      ),
    );
    return;
  }

  const rows = savedQueue.map((item) => {
    const row = createEl("div", "queue-item");
    const body = createEl("div", "queue-item-body");

    const meta = createEl(
      "div",
      "queue-item-meta",
      `${item.source || "Source"} · ${formatTimeAgo(item.savedAt || Date.now())}`,
    );

    const link = createEl("a", "queue-item-link", item.title || "Untitled");
    if (isSafeHttpUrl(item.link)) {
      link.href = item.link;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else {
      link.href = "#";
    }

    body.append(meta, link);
    if (item.reason) {
      body.appendChild(createEl("div", "queue-item-reason", item.reason));
    }

    const removeBtn = createEl("button", "queue-item-remove", "×");
    removeBtn.type = "button";
    removeBtn.title = "Remove from queue";
    removeBtn.setAttribute("aria-label", `Remove ${item.title || "article"}`);
    removeBtn.addEventListener("click", async () => {
      const current = await getSavedQueue();
      const filtered = current.filter((q) => q.link !== item.link);
      await browser.storage.local.set({ savedQueue: filtered });
      await refreshQueueUI();
    });

    row.append(body, removeBtn);
    return row;
  });

  queueListEl.replaceChildren(...rows);
}

queueBtn.addEventListener("click", async () => {
  queuePanel.classList.toggle("hidden");
  if (!queuePanel.classList.contains("hidden")) {
    settingsPanel.classList.add("hidden");
    await refreshQueueUI();
  }
});

clearQueueBtn.addEventListener("click", async () => {
  await browser.storage.local.set({ savedQueue: [] });
  await refreshQueueUI();
});

// --- Custom Topics & Feeds ---
async function getCustomThemes() {
  const { customThemes = {} } = await browser.storage.local.get("customThemes");
  return customThemes;
}

async function getSourcesForTheme(theme) {
  if (Object.hasOwn(FEEDS_BY_THEME, theme)) return FEEDS_BY_THEME[theme];
  const customThemes = await getCustomThemes();
  return customThemes[theme]?.feeds || [];
}

function buildCustomSlug(label, existingCustomThemes) {
  const normalized = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const base = `custom_${normalized || "topic"}`;
  if (!Object.hasOwn(existingCustomThemes, base)) return base;

  let suffix = 2;
  while (Object.hasOwn(existingCustomThemes, `${base}_${suffix}`)) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

function setActiveTabUI(theme) {
  themeTabsContainer.querySelectorAll(".tab[data-theme]").forEach((t) => {
    t.classList.toggle("active", t.dataset.theme === theme);
  });
}

function selectTheme(theme) {
  currentTheme = theme;
  setActiveTabUI(currentTheme);
  updateTickerVisibility(currentTheme);
  stopSpeaking();
  fetchThemeNews(currentTheme);
}

async function renderCustomTabs() {
  themeTabsContainer
    .querySelectorAll(".tab-wrapper")
    .forEach((el) => el.remove());
  const customThemes = await getCustomThemes();

  for (const [slug, data] of Object.entries(customThemes)) {
    const wrapper = createEl("div", "tab-wrapper");

    const btn = createEl(
      "button",
      `tab ${currentTheme === slug ? "active" : ""}`,
      data.label,
    );
    btn.type = "button";
    btn.dataset.theme = slug;
    btn.addEventListener("click", () => selectTheme(slug));

    const delBtn = createEl("button", "tab-delete", "×");
    delBtn.type = "button";
    delBtn.title = `Remove ${data.label}`;
    delBtn.setAttribute("aria-label", `Remove ${data.label}`);
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const updated = await getCustomThemes();
      delete updated[slug];
      await browser.storage.local.set({ customThemes: updated });
      await browser.storage.local.remove(`theme_${slug}`);
      if (currentTheme === slug) {
        selectTheme("ai");
      }
      await renderCustomTabs();
    });

    wrapper.append(btn, delBtn);
    themeTabsContainer.insertBefore(wrapper, addTopicBtn);
  }
}

function buildKeywordSearchFeedUrl(topic) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(
    topic,
  )}&hl=en-US&gl=US&ceid=US:en`;
}

addTopicBtn.addEventListener("click", () => {
  customTopicDrawer.classList.toggle("hidden");
  customTopicError.textContent = "";
});

saveTopicBtn.addEventListener("click", async () => {
  const label = customTopicNameInput.value.trim();
  const manualUrl = customTopicUrlInput.value.trim();
  const isKeywordFeed = !manualUrl;
  customTopicError.textContent = "";

  if (!label) {
    customTopicError.textContent = "Enter a topic or keyword.";
    return;
  }

  const feedUrl = isKeywordFeed ? buildKeywordSearchFeedUrl(label) : manualUrl;

  let parsedUrl;
  try {
    parsedUrl = new URL(feedUrl);
    if (!/^https?:$/i.test(parsedUrl.protocol)) throw new Error();
  } catch {
    customTopicError.textContent = "Please enter a valid http/https URL.";
    return;
  }

  // Request runtime permission for the feed origin
  const originPattern = `${parsedUrl.origin}/*`;
  const granted = await browser.permissions.request({
    origins: [originPattern],
  });
  if (!granted) {
    customTopicError.textContent = `Permission denied for ${parsedUrl.origin}.`;
    return;
  }

  saveTopicBtn.disabled = true;
  saveTopicBtn.textContent = "Checking…";

  try {
    const res = await fetch(feedUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    if (doc.querySelector("parsererror")) {
      throw new Error("Feed did not return valid XML.");
    }
    if (doc.querySelectorAll("item, entry").length === 0) {
      throw new Error(
        isKeywordFeed
          ? `No recent news found for "${label}".`
          : "URL did not return a valid RSS/Atom feed.",
      );
    }

    const customThemes = await getCustomThemes();
    const slug = buildCustomSlug(label, customThemes);
    customThemes[slug] = {
      label,
      feeds: [
        {
          source: isKeywordFeed
            ? label
            : parsedUrl.hostname.replace(/^www\./, ""),
          url: feedUrl,
          perItemSource: isKeywordFeed,
        },
      ],
    };

    await browser.storage.local.set({ customThemes });
    customTopicNameInput.value = "";
    customTopicUrlInput.value = "";
    const advEl = document.getElementById("custom-topic-advanced");
    if (advEl) advEl.open = false;
    customTopicDrawer.classList.add("hidden");

    currentTheme = slug;
    await renderCustomTabs();
    setActiveTabUI(currentTheme);
    updateTickerVisibility(currentTheme);
    fetchThemeNews(currentTheme, true);
  } catch (err) {
    customTopicError.textContent = err.message;
  } finally {
    saveTopicBtn.disabled = false;
    saveTopicBtn.textContent = "Add Topic";
  }
});

// Event Listeners (bound once per static tab)
themeTabsContainer.querySelectorAll(".tab[data-theme]").forEach((tab) => {
  tab.addEventListener("click", () => selectTheme(tab.dataset.theme));
});

refreshBtn.addEventListener("click", () => {
  fetchThemeNews(currentTheme, true);
});

// --- Audio Briefing (Web Speech API) ---
let isSpeaking = false;
let suppressSpeechError = false;

function clearSpeakingHighlights() {
  feedContainer
    .querySelectorAll(".card.speaking")
    .forEach((c) => c.classList.remove("speaking"));
}

function stopSpeaking() {
  if ("speechSynthesis" in window) {
    suppressSpeechError = true;
    window.speechSynthesis.cancel();
  }
  isSpeaking = false;
  listenBtn.textContent = "▶";
  listenBtn.classList.remove("playing");
  clearSpeakingHighlights();
}

function pickLocalVoice() {
  const voices = window.speechSynthesis.getVoices();
  return (
    voices.find((v) => v.lang.startsWith("en") && v.localService) ||
    voices.find((v) => v.lang.startsWith("en")) ||
    null
  );
}

listenBtn.addEventListener("click", () => {
  if (!("speechSynthesis" in window)) {
    statusText.textContent = "Speech not supported in this browser";
    return;
  }

  if (isSpeaking) {
    stopSpeaking();
    statusText.textContent = "Playback stopped";
    return;
  }

  const cards = Array.from(feedContainer.querySelectorAll(".card"));
  if (cards.length === 0) {
    statusText.textContent = "No briefings to read";
    return;
  }

  suppressSpeechError = false;
  isSpeaking = true;
  listenBtn.textContent = "■";
  listenBtn.classList.add("playing");
  statusText.textContent = "Reading briefings…";

  const voice = pickLocalVoice();

  cards.forEach((card, idx) => {
    const source = card.querySelector(".source-badge")?.textContent || "Source";
    const briefing = card.querySelector(".card-briefing")?.textContent || "";
    const prefix =
      idx === 0 ? "First, " : idx === cards.length - 1 ? "Finally, " : "Next, ";
    const utterance = new SpeechSynthesisUtterance(
      `${prefix}from ${source}: ${briefing}`,
    );

    if (voice) utterance.voice = voice;
    utterance.rate = 1.05;

    utterance.onstart = () => {
      clearSpeakingHighlights();
      card.classList.add("speaking");
    };

    utterance.onend = () => {
      if (idx === cards.length - 1 && isSpeaking) {
        stopSpeaking();
        statusText.textContent = "Finished reading";
      }
    };

    utterance.onerror = () => {
      if (suppressSpeechError) {
        suppressSpeechError = false;
        return;
      }
      stopSpeaking();
      statusText.textContent = "Playback error";
    };

    window.speechSynthesis.speak(utterance);
  });
});

// --- Agent Trace & Agent Loop ---
function resetTrace(title) {
  tracePanel.classList.remove("hidden");
  tracePanel.open = true;
  traceSummary.textContent = title;
  traceLog.replaceChildren();
}

function appendTraceStep(evt) {
  const div = createEl("div", "trace-entry");

  if (evt.type === "call") {
    div.appendChild(
      createEl(
        "span",
        "trace-call",
        `[Step ${evt.step}] → ${evt.name}(${JSON.stringify(evt.args)})`,
      ),
    );
  } else if (evt.result?.ok) {
    const preview = JSON.stringify(evt.result).slice(0, 140);
    div.appendChild(
      createEl("span", "trace-ok", `[Step ${evt.step}] ← OK: ${preview}`),
    );
  } else {
    div.appendChild(
      createEl(
        "span",
        "trace-err",
        `[Step ${evt.step}] ← ERR: ${evt.result?.error || "Unknown error"}`,
      ),
    );
  }

  traceLog.appendChild(div);
  traceLog.scrollTop = traceLog.scrollHeight;
}

function extractJsonObject(text) {
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON object found in agent output.");
  }
  return JSON.parse(raw.slice(start, end + 1));
}

agentBtn.addEventListener("click", async () => {
  const { requestId, signal } = beginRequest();
  const requiredOrigins = await getRequiredOriginsForTheme(currentTheme, {
    includeAi: true,
  });
  const permitted = await ensureHostPermissions(requiredOrigins);
  if (!permitted || !isCurrentRequest(requestId)) return;

  const { geminiApiKey, finnhubApiKey } = await getSettings();
  if (!isCurrentRequest(requestId)) return;
  if (!geminiApiKey) {
    settingsPanel.classList.remove("hidden");
    statusText.textContent = "Add Gemini API key first";
    return;
  }

  renderSkeleton();
  resetTrace("Agent thinking…");
  statusText.textContent = "Running agent loop…";

  try {
    const seenSet = await getSeenUrls();
    const sources = await getSourcesForTheme(currentTheme);
    const results = await Promise.allSettled(
      sources.map(async ({ source, url, perItemSource = false }, idx) => {
        const res = await fetch(url, { signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return parseUnreadCandidates(await res.text(), source, seenSet, idx, {
          perItemSource,
        });
      }),
    );

    if (!isCurrentRequest(requestId)) return;

    const allCandidates = results
      .filter((r) => r.status === "fulfilled")
      .flatMap((r) => r.value);

    if (allCandidates.length === 0) {
      traceSummary.textContent = "Trace: no unread candidates";
      tracePanel.open = false;
      showFeedMessage("All caught up! No unread articles found right now.");
      statusText.textContent = "No unread articles";
      return;
    }

    const candidateMap = new Map(allCandidates.map((c) => [c.id, c]));

    const systemInstruction = `You are NewsPulse Agent. Pick the top 3 distinct news events from 3 different sources.
Use your tools wisely:
- Call fetch_article_excerpt if a snippet is too short to summarize well.
- Call check_hn_pulse for notable AI or Tech stories.
- Call get_market_snapshot if a story mentions a public US company ticker (e.g., NVDA, AAPL, MSFT).
- Call save_to_reading_queue only for the single highest-impact breaking story.
- Call compare_with_past_briefings with 2–4 entity keywords when a story looks like an ongoing event. If it matches a past briefing, write the briefing highlighting what changed and set "isUpdate": true.

When done, reply with ONLY valid JSON in this exact shape:
{
  "articles": [
    { "id": "exact_id", "source": "Source Name", "briefing": "2-sentence neutral briefing.", "badge": "optional short pill e.g. NVDA +2.1% or HN 210 pts", "saved": false, "isUpdate": false }
  ]
}`;

    const userPrompt = `Candidates for theme "${currentTheme}":\n${JSON.stringify(
      allCandidates.map(({ id, source, title, snippet, link }) => ({
        id,
        source,
        title,
        snippet,
        link,
      })),
      null,
      2,
    )}`;

    const { finalText, trace, steps } = await runAgentLoop({
      apiKey: geminiApiKey,
      finnhubApiKey,
      systemInstruction,
      userPrompt,
      candidateMap,
      signal,
      onStep: appendTraceStep,
    });

    if (!isCurrentRequest(requestId)) return;

    const parsed = extractJsonObject(finalText);
    const articles = (parsed.articles || []).slice(0, 3).map((item) => {
      const c = candidateMap.get(item.id);
      return {
        source: c?.source || item.source || "Unknown",
        title: item.briefing || c?.title || "",
        link: c?.link || "#",
        timestamp: c?.timestamp || Date.now(),
        isAi: true,
        badge: item.badge || "",
        saved: Boolean(item.saved),
        isUpdate: Boolean(item.isUpdate),
      };
    });

    await saveToBriefingHistory(currentTheme, articles);
    await refreshQueueUI();
    if (!isCurrentRequest(requestId)) return;

    traceSummary.textContent = `Trace: ${steps} steps · ${trace.length} tool calls ▾`;
    tracePanel.open = false;

    await renderArticles(articles, Date.now(), {
      isAgent: true,
      statusOverride: `Agent finished (${trace.length} tools)`,
    });
  } catch (err) {
    if (err.name === "AbortError" || !isCurrentRequest(requestId)) return;
    traceSummary.textContent = `Agent failed: ${err.message}`;
    statusText.textContent = "Agent error";
    showFeedMessage(err.message);
  }
});

tickerForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const symbol = tickerInput.value.trim().toUpperCase();
  if (!symbol || !/^[A-Z0-9.-]{1,10}$/.test(symbol)) {
    statusText.textContent = "Enter a valid ticker symbol (e.g. NVDA)";
    return;
  }

  const { requestId, signal } = beginRequest();
  const permitted = await ensureHostPermissions([
    GEMINI_ORIGIN,
    HN_ORIGIN,
    FINNHUB_ORIGIN,
  ]);
  if (!permitted || !isCurrentRequest(requestId)) return;

  const { geminiApiKey, finnhubApiKey } = await getSettings();
  if (!isCurrentRequest(requestId)) return;
  if (!geminiApiKey) {
    settingsPanel.classList.remove("hidden");
    statusText.textContent = "Add Gemini API key first";
    return;
  }

  renderSkeleton();
  resetTrace(`Looking up ${symbol}…`);
  statusText.textContent = `Checking ${symbol}…`;

  try {
    const { finalText, trace, steps } = await runAgentLoop({
      apiKey: geminiApiKey,
      finnhubApiKey,
      systemInstruction:
        "You are a concise market assistant. Always call get_market_snapshot for the requested ticker and check_hn_pulse for recent community discussion. Return a brief 2-sentence plain-text summary combining price performance and sentiment.",
      userPrompt: `Summarize live stock performance and Hacker News sentiment for ticker: ${symbol}`,
      allowedTools: ["get_market_snapshot", "check_hn_pulse"],
      signal,
      onStep: appendTraceStep,
    });

    if (!isCurrentRequest(requestId)) return;

    traceSummary.textContent = `Trace (${symbol}): ${steps} steps · ${trace.length} tool calls ▾`;
    tracePanel.open = false;

    const card = createEl("div", "card");
    const meta = createEl("div", "card-meta");
    const metaLeft = createEl("div", "meta-left");
    metaLeft.append(
      createEl("span", "source-badge", symbol),
      createEl("span", "new-pill", "LIVE"),
    );
    meta.append(metaLeft, createEl("span", "time-ago", "Just now"));
    card.append(meta, createEl("div", "card-briefing", finalText));

    feedContainer.replaceChildren(card);
    statusText.textContent = `Loaded ${symbol}`;
  } catch (err) {
    if (err.name === "AbortError" || !isCurrentRequest(requestId)) return;
    traceSummary.textContent = `Lookup failed: ${err.message}`;
    statusText.textContent = "Lookup failed";
    showFeedMessage(err.message);
  }
});

function updateTickerVisibility(theme) {
  if (theme === "finance") {
    tickerForm.classList.remove("hidden");
  } else {
    tickerForm.classList.add("hidden");
  }
}

// Initial Load
renderCustomTabs();
refreshQueueUI();
updateTickerVisibility(currentTheme);
fetchThemeNews(currentTheme);
