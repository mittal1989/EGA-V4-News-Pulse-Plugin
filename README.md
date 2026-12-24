# NewsPulse Local (v1.4.0)

A minimalist, zero-backend **Firefox extension** (Manifest V3) that delivers the top 3 latest unread news stories from distinct sources across **AI News**, **Technology**, **Business**, **Finance**, and **custom topics**—with **Gemini AI** executive briefings, semantic deduplication, **audio playback**, a **saved reading queue**, and a **multi-step AI research agent**.

---

## Quick Start (Local Firefox Setup)

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `manifest.json` from this folder.
3. Click the **NewsPulse** extension icon, then open **Settings (`⚙`)**:
   - Paste your **Gemini API Key** (required for AI briefings, `✦ Agent`, and ticker lookup).
   - *(Optional)* Paste a **Finnhub API Key** for live US stock prices.
   - Click **Save**. Keys are stored locally in Firefox's `browser.storage.local` (never hardcoded or committed to Git) and sent via request headers (`x-goog-api-key`, `X-Finnhub-Token`).
4. If Firefox prompts for feed/API permissions on first run, click **Grant Feed Access**.

---

## How to Use NewsPulse

### 1. Topic Tabs & Custom Topics (`+` Button)
- **4 Built-In Themes:** Switch between **AI News**, **Technology**, **Business**, and **Finance**. Each theme queries 5 curated RSS/Atom feeds in parallel and selects the top 3 newest stories from distinct sources.
- **Add Any Topic with `+` (No RSS URL Required):**
  1. Click **`+`** in the tab bar.
  2. Type any topic or keyword (e.g., `Biotech`, `EV Batteries`, `Quantum Computing`) and click **Add Topic**.
  3. NewsPulse automatically builds a live Google News RSS search feed for your keywords, extracts each article's real publisher (e.g., *Reuters*, *Bloomberg*, *STAT News*), and applies the same deduplication and 3-distinct-sources rules.
  4. *(Optional)* Expand **Advanced: custom RSS URL (optional)** inside the drawer if you prefer to subscribe to a specific RSS/Atom feed URL directly.
  5. Hover or focus any custom tab and click **`×`** to remove it.

---

### 2. Fast Feed (`↻`) vs. Research Agent (`✦ Agent` Button)

| Mode | How It Works | Best For |
| :--- | :--- | :--- |
| **Normal Refresh (`↻`)** | Makes **1 fast streaming Gemini call** using only RSS titles and snippets. Falls back cleanly to raw headlines if AI is disabled or unavailable. | Quick daily catch-up in ~1 second |
| **Agent Mode (`✦ Agent`)** | Runs a **multi-step AI research editor** (up to 5 tool rounds + final synthesis) that inspects external data and your past briefings before writing the final 3 cards. | Deeper context, stock prices, community buzz, and follow-up updates |

#### What the `✦ Agent` Button Does Step by Step
1. **Gathers unread stories** from the active tab's RSS feeds (skipping articles you have already read).
2. **Opens the live Agent Trace panel** so you can watch every tool call and result in real time.
3. **Calls specialized tools on its own (`tools.js`):** Depending on the headlines, Gemini chooses which extra facts it needs—reading full article excerpts, checking Hacker News sentiment, fetching live stock quotes, checking your past 7 days of briefings, or bookmarking a breaking story.
4. **Writes the final 3 enriched briefings:** Selects 3 distinct events from 3 different sources and attaches context pills when relevant (e.g., `NVDA +2.1%`, `HN 210 pts`, `★ Saved`, or `UPDATE` for continuing stories).
5. **Updates your local state:** Saves briefings to your 7-day history, refreshes the **`★` Reading Queue** counter, and keeps click-to-mark-read tracking active.

---

### 3. Other Built-In Features
- **Saved Reading Queue (`★`):** View, open, or remove high-impact stories bookmarked by `✦ Agent`.
- **Finance Ticker Lookup:** When on the **Finance** tab, enter any US ticker (e.g., `NVDA`, `AAPL`) in the lookup bar to combine live Finnhub quote performance with Hacker News discussion.
- **Audio Briefings (`▶`):** Uses Firefox's built-in Web Speech API (`window.speechSynthesis`) to read the 3 displayed cards aloud offline with live card highlighting.
- **Smart Read-Tracking & Noise Filtering:** Clicking any card immediately dims it and removes its pill; clicking **Refresh (`↻`)** replaces read articles with the next newest unread stories. Promotional headlines (`Deals:`, `Podcast:`, `Sponsored`, `Watch:`) are skipped automatically.

---

## Agent Tools Reference (`tools.js` & `agent.js`)

In **`✦ Agent`** mode (and Finance ticker lookup, which scopes tools to `get_market_snapshot` and `check_hn_pulse`), Gemini can invoke:

| Tool Name | Purpose | Data Source | Parameters |
| :--- | :--- | :--- | :--- |
| **`fetch_article_excerpt`** | Fetches up to ~1,500 chars of readable body text when an RSS snippet is sparse or ambiguous. | Article URL (5s timeout, HTML cleaned) | `url` *(string)* |
| **`check_hn_pulse`** | Searches Hacker News for points and comment counts on tech/AI stories. | Algolia HN API (`hn.algolia.com`, no key) | `query` *(string)*, `min_points` *(number)* |
| **`get_market_snapshot`** | Fetches live US stock price, `$` change, and `%` change for up to 3 tickers. | Finnhub API (`finnhub.io`, optional key in `⚙`) | `symbols` *(1–3 uppercase tickers)* |
| **`save_to_reading_queue`** | Bookmarks the highest-impact breaking story into the local Reading Queue (`★`). | `browser.storage.local` (`savedQueue`, max 50) | `article_id` *(string)*, `reason` *(string)* |
| **`compare_with_past_briefings`** | Searches your last 7 days of briefings (whole-word title match) to detect ongoing stories and flag `UPDATE`. | `browser.storage.local` (`briefingHistory`, 7-day TTL) | `keywords` *(2–4 strings)* |

If the agent reaches `AGENT_MAX_STEPS = 5`, `agent.js` performs one final tool-free synthesis turn using the evidence already gathered rather than discarding the run.

---

## Testing & Model Evaluation

Requires **Node.js 22+** (uses built-in `node:test` and `fetch`—no `npm install` needed).

```powershell
# Run the offline unit & integration test suite (14 tests with mocked DOM/storage/fetch)
node --test tests/extension.test.mjs

# Run the live Gemini model benchmark (9 tasks, incl. semantic deduplication checks)
$env:GEMINI_API_KEY = "your-key"
node eval/run_eval.mjs
```

---

## Project Structure

```text
news-pulse-poc/
├── manifest.json             # Firefox MV3 config, host permissions & optional permissions
├── popup.html                # Popup UI, tabs, custom topic drawer, reading queue & settings
├── popup.css                 # Minimalist light-mode styling, badges & trace/queue drawers
├── popup.js                  # RSS/keyword feed parser, caching, SSE streaming, UI & read-tracking
├── agent.js                  # Multi-turn Gemini function-calling loop with max-step synthesis
├── tools.js                  # 5 agent tool declarations & executors (excerpt, HN, Finnhub, queue, history)
├── tests/
│   └── extension.test.mjs    # Automated Node.js test suite (14 tests)
├── eval/
│   ├── baseline_tasks.json   # 9-task benchmark dataset (incl. duplicate & 15-item pool cases)
│   └── run_eval.mjs          # Side-by-side Gemini evaluator with dedup & latency/cost reporting
├── .gitignore                # Ignores .env files, build artifacts & Secret/
└── README.md
```
