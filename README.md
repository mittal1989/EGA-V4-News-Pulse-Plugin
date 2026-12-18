# NewsPulse Local

A minimalist, zero-backend **Firefox extension** (Manifest V3) that delivers the top 3 latest unread news stories from distinct sources across **AI News**, **Technology**, **Business**, and **Finance**—with optional **Gemini AI** executive briefings, semantic deduplication, and real-time streaming.

---

## Features

- **4 Curated Themes:** Switch cleanly between `AI News`, `Technology`, `Business`, and `Finance` in a minimalist light-mode popup.
- **5-Source Fallback Pool:** Queries 5 trusted RSS/Atom feeds per theme in parallel and picks the top 3 newest distinct sources.
- **Smart Read-Tracking:**
  - Clicking an article immediately dims it and removes its `NEW` / `BRIEF` pill.
  - Read items stay grayed out in the current cached view (15-minute TTL).
  - Clicking **Refresh (`↻`)** filters out previously read URLs and swaps in the next newest unread stories.
- **Noise Filtering:** Automatically skips promotional clutter (e.g., `Deals:`, `Podcast:`, `Sponsored`, `Watch:`).
- **Optional Gemini AI Integration (`gemini-3.5-flash-lite`):**
  - **Semantic Deduplication:** Clusters overlapping stories across different outlets so your 3 cards always cover 3 distinct events.
  - **Executive Briefings:** Replaces raw headlines with concise, neutral 2-sentence _"what you need to know"_ summaries.
  - **Live SSE Streaming:** Streams briefings into the popup progressively as tokens arrive.
  - **Strict JSON Validation & Retry:** Validates schema compliance, distinct sources, and candidate IDs on every reply; retries once with the exact error message if validation fails, and falls back gracefully to standard headlines if needed.
- **100% Local & Private:** Runs directly in Firefox using `browser.storage.local`. Your Gemini API key is never hardcoded—enter it via the in-popup **Settings (`⚙`)** panel.

---

## Project Structure

```text
news-pulse-poc/
├── manifest.json             # Firefox MV3 config & host permissions
├── popup.html                # Popup UI, theme tabs, settings panel & permission banner
├── popup.css                 # Minimalist light-mode styling & streaming cursor
├── popup.js                  # RSS parser, caching, read-tracking, Gemini SSE client & validator
├── eval/
│   ├── baseline_tasks.json   # Frozen 8-task benchmark dataset (incl. duplicate & sparse edge cases)
│   └── run_eval.mjs          # Node.js side-by-side model evaluator (no npm dependencies)
├── .gitignore
└── README.md
```
