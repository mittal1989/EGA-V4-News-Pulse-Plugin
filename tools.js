// tools.js — Custom tool declarations & executors for NewsPulse Agent

const TOOL_FETCH_TIMEOUT_MS = 5000;

const TOOL_DECLARATIONS = [
  {
    name: "compare_with_past_briefings",
    description:
      "Searches the last 7 days of locally saved NewsPulse briefings for matching keywords to check if a candidate story is a continuation of a developing story.",
    parameters: {
      type: "OBJECT",
      properties: {
        keywords: {
          type: "ARRAY",
          items: { type: "STRING" },
          description:
            "2 to 4 lowercase entity or topic keywords (e.g., ['openai', 'pricing', 'api']).",
        },
      },
      required: ["keywords"],
    },
  },
  {
    name: "fetch_article_excerpt",
    description:
      "Fetches the first ~1,500 characters of readable article text from a candidate URL. Use when an RSS snippet is sparse, ambiguous, or looks like a possible duplicate.",
    parameters: {
      type: "OBJECT",
      properties: {
        url: {
          type: "STRING",
          description: "Exact article URL from the candidate list.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "check_hn_pulse",
    description:
      "Searches Hacker News via the Algolia API for community discussion, points, and comment counts related to a story or company.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description:
            "Short keyword query (e.g., article title keywords or company name).",
        },
        min_points: {
          type: "NUMBER",
          description: "Minimum HN score to consider relevant (default 20).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_market_snapshot",
    description:
      "Fetches live US stock quotes (current price, dollar change, percent change) from Finnhub for up to 3 ticker symbols.",
    parameters: {
      type: "OBJECT",
      properties: {
        symbols: {
          type: "ARRAY",
          items: { type: "STRING" },
          description:
            "Array of 1 to 3 uppercase stock ticker symbols (e.g., ['NVDA', 'MSFT']).",
        },
      },
      required: ["symbols"],
    },
  },
  {
    name: "save_to_reading_queue",
    description:
      "Saves a high-impact or breaking story to the user's persistent local reading queue so they can revisit it across sessions.",
    parameters: {
      type: "OBJECT",
      properties: {
        article_id: {
          type: "STRING",
          description: "Exact ID of the article from the candidate list.",
        },
        reason: {
          type: "STRING",
          description:
            "Brief 1-sentence reason why this story is worth saving.",
        },
      },
      required: ["article_id", "reason"],
    },
  },
];

async function fetchWithTimeout(url, options = {}, timeoutMs = TOOL_FETCH_TIMEOUT_MS, parentSignal = null) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeywordWholeWord(haystack, keyword) {
  const escaped = escapeRegExp(keyword);
  const startsWithWord = /^\w/.test(keyword);
  const endsWithWord = /\w$/.test(keyword);
  const pattern = `${startsWithWord ? "\\b" : ""}${escaped}${endsWithWord ? "\\b" : ""}`;
  return new RegExp(pattern, "i").test(haystack);
}

async function toolFetchArticleExcerpt(args, context) {
  const url = (args?.url || "").trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return {
      ok: false,
      error: `Invalid URL '${url}'. Provide an exact http/https URL from the candidate list.`,
    };
  }

  try {
    const res = await fetchWithTimeout(
      url,
      {},
      TOOL_FETCH_TIMEOUT_MS,
      context?.signal,
    );

    if (!res.ok) {
      return {
        ok: false,
        error: `Failed to fetch '${url}' (HTTP ${res.status} — likely paywall or bot protection). Do not retry this URL; rely on the RSS snippet or pick another story.`,
      };
    }

    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc
      .querySelectorAll("script, style, nav, header, footer, aside")
      .forEach((el) => el.remove());

    const paragraphs = Array.from(doc.querySelectorAll("article p, main p, p"))
      .map((p) => (p.textContent || "").replace(/\s+/g, " ").trim())
      .filter((t) => t.length > 40);

    const excerpt = paragraphs.join(" ").slice(0, 1500);
    if (excerpt.length < 80) {
      return {
        ok: false,
        error: `Could not extract readable body text from '${url}' (page may require JavaScript or a login). Rely on the RSS snippet instead.`,
      };
    }

    return { ok: true, url, char_count: excerpt.length, excerpt };
  } catch (err) {
    if (err.name === "AbortError" && context?.signal?.aborted) {
      throw err;
    }
    return {
      ok: false,
      error: `Network/permission error fetching '${url}': ${err.message}. Do not retry this URL; use the RSS snippet.`,
    };
  }
}

async function toolCheckHnPulse(args, context) {
  const query = (args?.query || "").trim();
  const minPoints = Number.isFinite(args?.min_points) ? args.min_points : 20;

  if (!query) {
    return {
      ok: false,
      error: "Parameter 'query' is required and cannot be empty.",
    };
  }

  try {
    const apiUrl = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
      query,
    )}&tags=story&hitsPerPage=5`;
    const res = await fetchWithTimeout(
      apiUrl,
      {},
      TOOL_FETCH_TIMEOUT_MS,
      context?.signal,
    );
    if (!res.ok) {
      return {
        ok: false,
        error: `Hacker News API returned HTTP ${res.status}. Proceed without HN sentiment.`,
      };
    }

    const data = await res.json();
    const hits = (data.hits || [])
      .filter((h) => (h.points || 0) >= minPoints)
      .slice(0, 3)
      .map((h) => ({
        title: h.title,
        points: h.points,
        comments: h.num_comments || 0,
        hn_url: `https://news.ycombinator.com/item?id=${h.objectID}`,
      }));

    if (hits.length === 0) {
      return {
        ok: false,
        error: `No Hacker News discussion found for '${query}' with >= ${minPoints} points. Do not fabricate community sentiment.`,
      };
    }

    return { ok: true, query, matches: hits };
  } catch (err) {
    if (err.name === "AbortError" && context?.signal?.aborted) {
      throw err;
    }
    return {
      ok: false,
      error: `Failed to reach Hacker News API: ${err.message}. Proceed without community pulse.`,
    };
  }
}

async function toolGetMarketSnapshot(args, context) {
  const symbols = Array.isArray(args?.symbols)
    ? Array.from(
        new Set(
          args.symbols
            .map((s) =>
              String(s || "")
                .trim()
                .toUpperCase(),
            )
            .filter((s) => /^[A-Z0-9.-]{1,10}$/.test(s)),
        ),
      ).slice(0, 3)
    : [];

  if (symbols.length === 0) {
    return {
      ok: false,
      error:
        "Parameter 'symbols' must be a non-empty array of 1–3 ticker symbols (e.g., ['NVDA']).",
    };
  }

  const token = (context?.finnhubApiKey || "").trim();
  if (!token) {
    return {
      ok: false,
      error:
        "Finnhub API key is not configured in Settings (⚙). Skip stock price context and summarize the news directly.",
    };
  }

  const results = await Promise.all(
    symbols.map(async (symbol) => {
      try {
        const apiUrl = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(
          symbol,
        )}`;
        const res = await fetchWithTimeout(
          apiUrl,
          { headers: { "X-Finnhub-Token": token } },
          TOOL_FETCH_TIMEOUT_MS,
          context?.signal,
        );
        if (!res.ok) {
          return { error: `${symbol}: HTTP ${res.status}` };
        }
        const q = await res.json();
        if (!q || !q.c || q.c === 0) {
          return { error: `${symbol}: no quote data found (check ticker symbol)` };
        }
        return {
          quote: {
            symbol,
            price: Number(q.c.toFixed(2)),
            change: Number((q.d || 0).toFixed(2)),
            percent_change: Number((q.dp || 0).toFixed(2)),
            day_high: Number((q.h || 0).toFixed(2)),
            day_low: Number((q.l || 0).toFixed(2)),
          },
        };
      } catch (err) {
        if (err.name === "AbortError" && context?.signal?.aborted) {
          throw err;
        }
        return { error: `${symbol}: ${err.message}` };
      }
    }),
  );

  const quotes = results.filter((r) => r.quote).map((r) => r.quote);
  const errors = results.filter((r) => r.error).map((r) => r.error);

  if (quotes.length === 0) {
    return {
      ok: false,
      error: `Could not fetch quotes (${errors.join("; ")}). Skip price context for these symbols.`,
    };
  }

  return { ok: true, quotes, warnings: errors.length ? errors : undefined };
}

async function toolSaveToReadingQueue(args, context) {
  const articleId = (args?.article_id || "").trim();
  const reason = (args?.reason || "").trim();

  if (!articleId || !reason) {
    return {
      ok: false,
      error: "Both 'article_id' and 'reason' are required non-empty strings.",
    };
  }

  const candidate = context?.candidateMap?.get(articleId);
  if (!candidate) {
    return {
      ok: false,
      error: `Cannot save '${articleId}': ID not found in the current candidate pool.`,
    };
  }

  const { savedQueue = [] } = await browser.storage.local.get("savedQueue");
  if (savedQueue.some((item) => item.link === candidate.link)) {
    return {
      ok: false,
      error: `Article '${articleId}' (${candidate.title}) is already in the reading queue.`,
    };
  }

  const entry = {
    id: articleId,
    source: candidate.source,
    title: candidate.title,
    link: candidate.link,
    reason,
    savedAt: Date.now(),
  };

  const updated = [entry, ...savedQueue].slice(0, 50);
  await browser.storage.local.set({ savedQueue: updated });

  return { ok: true, saved: entry.title, queue_size: updated.length };
}

async function toolCompareWithPastBriefings(args) {
  const keywords = Array.isArray(args?.keywords)
    ? Array.from(
        new Set(
          args.keywords
            .map((k) =>
              String(k || "")
                .trim()
                .toLowerCase(),
            )
            .filter((k) => k.length >= 2),
        ),
      ).slice(0, 5)
    : [];

  if (keywords.length === 0) {
    return {
      ok: false,
      error: "Parameter 'keywords' must be a non-empty array of 2–4 keywords.",
    };
  }

  const { briefingHistory = [] } =
    await browser.storage.local.get("briefingHistory");
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const todayStr = new Date().toISOString().slice(0, 10);

  const matches = briefingHistory
    .filter((entry) => entry.timestamp >= cutoff && entry.date !== todayStr)
    .map((entry) => {
      const titleText = String(entry.title || "");
      const score = keywords.filter((kw) =>
        matchesKeywordWholeWord(titleText, kw),
      ).length;
      return { entry, score };
    })
    .filter((m) => m.score >= 1)
    .sort((a, b) => b.score - a.score || b.entry.timestamp - a.entry.timestamp)
    .slice(0, 3)
    .map(({ entry }) => ({
      date: entry.date,
      source: entry.source,
      summary: entry.title,
    }));

  if (matches.length === 0) {
    return {
      ok: false,
      error: `No matching briefings found in the last 7 days for [${keywords.join(", ")}]. Treat this as a new story.`,
    };
  }

  return { ok: true, keywords, matches };
}

async function executeTool(name, args, context = {}) {
  if (
    Array.isArray(context?.allowedTools) &&
    !context.allowedTools.includes(name)
  ) {
    return {
      ok: false,
      error: `Tool '${name}' is not enabled for this task. Allowed tools: ${context.allowedTools.join(", ")}.`,
    };
  }

  switch (name) {
    case "fetch_article_excerpt":
      return toolFetchArticleExcerpt(args, context);
    case "check_hn_pulse":
      return toolCheckHnPulse(args, context);
    case "get_market_snapshot":
      return toolGetMarketSnapshot(args, context);
    case "save_to_reading_queue":
      return toolSaveToReadingQueue(args, context);
    case "compare_with_past_briefings":
      return toolCompareWithPastBriefings(args);
    default:
      return {
        ok: false,
        error: `Unknown tool '${name}'. Available tools: ${TOOL_DECLARATIONS.map((t) => t.name).join(", ")}.`,
      };
  }
}
