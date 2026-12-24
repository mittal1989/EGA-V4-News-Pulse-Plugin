import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { validateResponse } from "../eval/run_eval.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function createFakeClassList(el) {
  const classes = new Set();
  const sync = () => {
    el._className = Array.from(classes).join(" ");
  };
  return {
    add(...tokens) {
      tokens.forEach((t) => classes.add(t));
      sync();
    },
    remove(...tokens) {
      tokens.forEach((t) => classes.delete(t));
      sync();
    },
    toggle(token, force) {
      if (force === undefined) {
        if (classes.has(token)) classes.delete(token);
        else classes.add(token);
      } else if (force) {
        classes.add(token);
      } else {
        classes.delete(token);
      }
      sync();
      return classes.has(token);
    },
    contains(token) {
      return classes.has(token);
    },
    _resetFromString(str) {
      classes.clear();
      String(str || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((t) => classes.add(t));
    },
  };
}

function createMockElement(tagName, id = null) {
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    _textContent: "",
    _className: "",
    value: "",
    checked: true,
    disabled: false,
    open: false,
    href: "",
    target: "",
    rel: "",
    title: "",
    type: "",
    scrollTop: 0,
    scrollHeight: 0,
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    getAttribute(k) {
      return this.attributes[k] ?? null;
    },
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    getListenerCount(event) {
      return (listeners.get(event) || []).length;
    },
    async dispatch(event, eventObj = {}) {
      const handlers = listeners.get(event) || [];
      const evt = {
        preventDefault() {},
        stopPropagation() {},
        ...eventObj,
      };
      for (const h of handlers) {
        await h(evt);
      }
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((n) => this.appendChild(n));
    },
    insertBefore(newNode, refNode) {
      newNode.parentNode = this;
      const idx = this.children.indexOf(refNode);
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter(
        (c) => c !== this,
      );
      this.parentNode = null;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const matchesSelector = (node) => {
        if (selector === ".tab[data-theme]") {
          return (
            node.classList.contains("tab") &&
            node.dataset.theme !== undefined
          );
        }
        if (selector === ".card") return node.classList.contains("card");
        if (selector === ".card.speaking") {
          return (
            node.classList.contains("card") &&
            node.classList.contains("speaking")
          );
        }
        if (selector === ".tab-wrapper") {
          return node.classList.contains("tab-wrapper");
        }
        if (selector === ".new-pill") return node.classList.contains("new-pill");
        if (selector === ".meta-pill") return node.classList.contains("meta-pill");
        if (selector === ".source-badge") {
          return node.classList.contains("source-badge");
        }
        if (selector === ".card-briefing") {
          return node.classList.contains("card-briefing");
        }
        return false;
      };
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSelector(child)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    },
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join("");
    },
    set textContent(val) {
      this._textContent = String(val ?? "");
      this.children = [];
    },
    get innerHTML() {
      throw new Error("innerHTML should not be used in production rendering");
    },
    set innerHTML(_val) {
      throw new Error("innerHTML assignment is forbidden for XSS safety");
    },
  };
  el.classList = createFakeClassList(el);
  Object.defineProperty(el, "className", {
    get() {
      return el._className;
    },
    set(val) {
      el._className = String(val || "");
      el.classList._resetFromString(el._className);
    },
  });
  return el;
}

class MockDOMParser {
  parseFromString(str, mimeType) {
    if (mimeType === "text/html") {
      const stripped = String(str || "")
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ");
      const paragraphs = [];
      const pRegex = /<p[^>]*>([\s\S]*?)<\/p>/gi;
      let m;
      while ((m = pRegex.exec(str)) !== null) {
        const text = m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        paragraphs.push({ textContent: text });
      }
      return {
        body: { textContent: stripped },
        querySelectorAll(sel) {
          if (sel.includes("p")) return paragraphs;
          return [];
        },
      };
    }

    // Minimal XML parser supporting RSS <item> and Atom <entry>
    if (/<parsererror/i.test(str) || !/<(rss|feed|channel)/i.test(str)) {
      return {
        querySelector: (s) => (s === "parsererror" ? {} : null),
        querySelectorAll: () => [],
      };
    }

    const itemMatches = [
      ...str.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi),
    ];
    const items = itemMatches.map((match) => {
      const body = match[2];
      const getTag = (tag) => {
        const tagMatch = body.match(
          new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, "i"),
        );
        if (!tagMatch) {
          const selfClosing = body.match(
            new RegExp(`<${tag}\\b([^>]*)\\/?>`, "i"),
          );
          if (!selfClosing) return null;
          const hrefMatch = selfClosing[1].match(/href=["']([^"']+)["']/i);
          return {
            textContent: "",
            getAttribute: (attr) =>
              attr === "href" && hrefMatch ? hrefMatch[1] : null,
          };
        }
        const rawText = tagMatch[2]
          .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
          .trim();
        const hrefMatch = tagMatch[1].match(/href=["']([^"']+)["']/i);
        return {
          textContent: rawText,
          getAttribute: (attr) =>
            attr === "href" && hrefMatch ? hrefMatch[1] : null,
        };
      };
      return {
        querySelector: (sel) => getTag(sel),
      };
    });

    return {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === "item, entry" ? items : []),
    };
  }
}

function createSandbox({
  storageInitial = {},
  fetchImpl = async () => {
    throw new Error("Unexpected fetch");
  },
  grantedOrigins = null,
} = {}) {
  const storageData = structuredClone(storageInitial);
  const elements = new Map();

  const ids = [
    "feed-container",
    "status-text",
    "refresh-btn",
    "settings-btn",
    "settings-panel",
    "api-key-input",
    "save-key-btn",
    "ai-enabled-toggle",
    "ai-badge",
    "permission-banner",
    "grant-perm-btn",
    "finnhub-key-input",
    "agent-btn",
    "ticker-form",
    "ticker-input",
    "trace-panel",
    "trace-summary",
    "trace-log",
    "listen-btn",
    "theme-tabs",
    "add-topic-btn",
    "custom-topic-drawer",
    "custom-topic-name",
    "custom-topic-url",
    "custom-topic-advanced",
    "custom-topic-error",
    "save-topic-btn",
    "queue-btn",
    "queue-count",
    "queue-panel",
    "queue-list",
    "clear-queue-btn",
  ];
  for (const id of ids) {
    const el = createMockElement("div", id);
    if (
      [
        "settings-panel",
        "queue-panel",
        "queue-count",
        "clear-queue-btn",
        "ai-badge",
        "custom-topic-drawer",
        "ticker-form",
        "trace-panel",
        "permission-banner",
      ].includes(id)
    ) {
      el.classList.add("hidden");
    }
    elements.set(id, el);
  }

  const themeTabs = elements.get("theme-tabs");
  for (const theme of ["ai", "tech", "business", "finance"]) {
    const tab = createMockElement("button");
    tab.className = theme === "ai" ? "tab active" : "tab";
    tab.dataset.theme = theme;
    tab.textContent = theme;
    themeTabs.appendChild(tab);
  }
  const addTopicBtn = elements.get("add-topic-btn");
  addTopicBtn.className = "tab tab-add";
  themeTabs.appendChild(addTopicBtn);

  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, "manifest.json"), "utf8"),
  );

  const utterances = [];
  const speechSynthesis = {
    cancelCalls: 0,
    cancel() {
      this.cancelCalls += 1;
      for (const u of utterances) {
        if (typeof u.onerror === "function") {
          u.onerror({ error: "interrupted" });
        }
      }
    },
    getVoices() {
      return [{ lang: "en-US", localService: true }];
    },
    speak(u) {
      utterances.push(u);
    },
  };

  const documentMock = {
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: (sel) => themeTabs.querySelectorAll(sel),
    createElement: (tag) => createMockElement(tag),
  };

  const browserMock = {
    runtime: {
      getManifest: () => manifest,
    },
    permissions: {
      async contains({ origins }) {
        if (!grantedOrigins) return true;
        return origins.every((o) => grantedOrigins.includes(o));
      },
      async request() {
        return true;
      },
    },
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === "string") {
            return { [keys]: storageData[keys] };
          }
          const out = {};
          for (const k of keys) out[k] = storageData[k];
          return out;
        },
        async set(obj) {
          Object.assign(storageData, structuredClone(obj));
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete storageData[k];
        },
      },
    },
  };

  const windowObj = { speechSynthesis };
  const context = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    TextDecoder,
    DOMParser: MockDOMParser,
    SpeechSynthesisUtterance: class {
      constructor(text) {
        this.text = text;
        this.rate = 1;
        this.voice = null;
      }
    },
    document: documentMock,
    window: windowObj,
    browser: browserMock,
    fetch: fetchImpl,
  };
  context.globalThis = context;
  vm.createContext(context);

  vm.runInContext(
    fs.readFileSync(path.join(rootDir, "tools.js"), "utf8"),
    context,
  );
  vm.runInContext(
    fs.readFileSync(path.join(rootDir, "agent.js"), "utf8"),
    context,
  );
  vm.runInContext(
    fs.readFileSync(path.join(rootDir, "popup.js"), "utf8"),
    context,
  );

  return { context, elements, storageData, utterances, speechSynthesis };
}

test("popup.js binds exactly one click listener per built-in tab and avoids duplicate startup fetch", async () => {
  let fetchCount = 0;
  const { elements } = createSandbox({
    storageInitial: {
      aiEnabled: false,
      theme_ai: {
        cachedAt: Date.now(),
        articles: [
          {
            source: "MIT Tech Review",
            title: "Cached story",
            link: "https://www.technologyreview.com/story-1",
            timestamp: Date.now(),
            isAi: false,
          },
        ],
      },
    },
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("<rss><channel></channel></rss>", { status: 200 });
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 0, "Should use cache once on startup without duplicate fetch");

  const tabs = elements.get("theme-tabs").querySelectorAll(".tab[data-theme]");
  assert.equal(tabs.length, 4);
  for (const tab of tabs) {
    assert.equal(
      tab.getListenerCount("click"),
      1,
      `Tab ${tab.dataset.theme} must have exactly 1 click listener`,
    );
  }
});

test("parseUnreadCandidates filters noisy titles, seen links, and unsafe javascript: URLs", () => {
  const { context } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
  });

  const xml = `
    <rss><channel>
      <item>
        <title>Deals: 50% off gadgets</title>
        <link>https://example.com/deals</link>
      </item>
      <item>
        <title>XSS Attempt</title>
        <link>javascript:alert(1)</link>
      </item>
      <item>
        <title>Already Read Story</title>
        <link>https://example.com/seen</link>
      </item>
      <item>
        <title>Valid Breakthrough in Reasoning</title>
        <link>https://example.com/valid-story</link>
        <description><![CDATA[<p>Clean summary text.</p>]]></description>
        <pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate>
      </item>
    </channel></rss>
  `;

  const seen = new Set(["https://example.com/seen"]);
  const candidates = context.parseUnreadCandidates(xml, "TestSource", seen, 0);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].id, "s0_i0");
  assert.equal(candidates[0].link, "https://example.com/valid-story");
  assert.equal(candidates[0].snippet, "Clean summary text.");
});

test("renderStreamingPreview handles arbitrary JSON key order and prevents XSS via textContent", () => {
  const { context, elements } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
  });

  const buffer = `{"articles":[{"id":"s0_i0","briefing":"Line 1.\\nLine 2 with <img src=x onerror=alert(1)>","source":"Ars Technica"`;
  context.renderStreamingPreview(buffer);

  const feed = elements.get("feed-container");
  assert.equal(feed.children.length, 1);
  assert.equal(
    feed.children[0].querySelector(".source-badge").textContent,
    "Ars Technica",
  );
  assert.equal(
    feed.children[0].querySelector(".card-briefing").textContent,
    "Line 1. Line 2 with <img src=x onerror=alert(1)>",
  );
});

test("tools.js uses whole-word matching on briefing titles and X-Finnhub-Token header", async () => {
  const seenHeaders = [];
  const { context } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
      briefingHistory: [
        {
          date: "2026-12-20",
          timestamp: Date.now() - 2 * 24 * 60 * 60 * 1000,
          source: "AI News",
          title: "He said the rain in Spain falls mainly on the plain.",
          link: "https://example.com/1",
        },
        {
          date: "2026-12-21",
          timestamp: Date.now() - 24 * 60 * 60 * 1000,
          source: "TechCrunch",
          title: "OpenAI expands enterprise AI pricing tiers.",
          link: "https://example.com/2",
        },
      ],
    },
    fetchImpl: async (url, init = {}) => {
      seenHeaders.push({ url, headers: init.headers });
      return new Response(
        JSON.stringify({ c: 150.25, d: 2.5, dp: 1.69, h: 152, l: 148 }),
        { status: 200 },
      );
    },
  });

  // "ai" must NOT match "said"/"rain" or source "AI News"
  const compareRes = await context.executeTool("compare_with_past_briefings", {
    keywords: ["ai"],
  });
  assert.equal(compareRes.ok, true);
  assert.equal(compareRes.matches.length, 1);
  assert.match(compareRes.matches[0].summary, /OpenAI expands/);

  const marketRes = await context.executeTool(
    "get_market_snapshot",
    { symbols: ["NVDA"] },
    { finnhubApiKey: "fh-secret-token" },
  );
  assert.equal(marketRes.ok, true);
  assert.equal(marketRes.quotes[0].symbol, "NVDA");
  assert.equal(seenHeaders[0].url, "https://finnhub.io/api/v1/quote?symbol=NVDA");
  assert.equal(seenHeaders[0].headers["X-Finnhub-Token"], "fh-secret-token");
});

test("agent.js uses x-goog-api-key header and gracefully synthesizes at AGENT_MAX_STEPS", async () => {
  let stepCalls = 0;
  let capturedHeaders = null;
  const { context } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
    fetchImpl: async (url, init = {}) => {
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        stepCalls += 1;
        capturedHeaders = init.headers;
        assert.ok(!url.includes("key="), "API key must not be in query string");
        const parsedBody = JSON.parse(init.body);
        if (stepCalls <= 5) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: "check_hn_pulse",
                          args: { query: "test" },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        assert.equal(
          parsedBody.tools,
          undefined,
          "Final synthesis turn must disable tools",
        );
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: '{"articles":[]}' }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ hits: [] }), { status: 200 });
    },
  });

  const out = await context.runAgentLoop({
    apiKey: "gem-key-123",
    finnhubApiKey: "",
    systemInstruction: "Test",
    userPrompt: "Test",
  });

  assert.equal(capturedHeaders["x-goog-api-key"], "gem-key-123");
  assert.equal(out.steps, 6);
  assert.equal(out.trace.length, 5);
  assert.equal(out.finalText, '{"articles":[]}');
});

test("Agent button renders single UPDATE pill, marks read on click, and updates Reading Queue UI", async () => {
  const { elements, storageData } = createSandbox({
    storageInitial: {
      geminiApiKey: "gem-123",
      aiEnabled: false,
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
    fetchImpl: async (url) => {
      if (url.includes("technologyreview")) {
        return new Response(
          `<rss><channel><item><title>AI Policy Update</title><link>https://www.technologyreview.com/a1</link><description>Details here.</description></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        articles: [
                          {
                            id: "s0_i0",
                            source: "MIT Tech Review",
                            briefing:
                              "Updated AI policy briefing with new details.",
                            badge: "NVDA +3.2%",
                            saved: true,
                            isUpdate: true,
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("<rss><channel></channel></rss>", { status: 200 });
    },
  });

  await elements.get("agent-btn").dispatch("click");

  const feed = elements.get("feed-container");
  const card = feed.children[0];
  const pills = card.querySelectorAll(".new-pill");
  assert.equal(pills.length, 1, "Must render only one status pill");
  assert.equal(pills[0].textContent, "UPDATE");
  assert.ok(pills[0].classList.contains("update"));

  const badgePill = card.querySelector(".meta-pill");
  assert.ok(badgePill);
  assert.ok(badgePill.classList.contains("up"));

  await card.dispatch("click");
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(card.classList.contains("seen"));
  assert.ok(storageData.seenUrls.includes("https://www.technologyreview.com/a1"));
});

test("Reading Queue UI displays savedQueue items, removes individual items, and clears all", async () => {
  const { elements, storageData } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
      savedQueue: [
        {
          id: "s0_i0",
          source: "MIT Tech Review",
          title: "Saved Breaking Story",
          link: "https://example.com/saved-1",
          reason: "Major policy shift.",
          savedAt: Date.now(),
        },
        {
          id: "s1_i0",
          source: "TechCrunch",
          title: "Second Saved Story",
          link: "https://example.com/saved-2",
          reason: "Key acquisition.",
          savedAt: Date.now(),
        },
      ],
    },
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(elements.get("queue-count").textContent, "2");
  assert.equal(elements.get("queue-count").classList.contains("hidden"), false);

  await elements.get("queue-btn").dispatch("click");
  assert.equal(elements.get("queue-panel").classList.contains("hidden"), false);

  const queueList = elements.get("queue-list");
  assert.equal(queueList.children.length, 2);

  // Remove first item
  const removeBtn = queueList.children[0].children[1];
  await removeBtn.dispatch("click");
  assert.equal(storageData.savedQueue.length, 1);
  assert.equal(elements.get("queue-count").textContent, "1");

  // Clear remaining
  await elements.get("clear-queue-btn").dispatch("click");
  assert.equal(storageData.savedQueue.length, 0);
  assert.equal(elements.get("queue-count").classList.contains("hidden"), true);
});

test("rapid tab switching aborts stale requests so older fetches cannot overwrite newer tab", async () => {
  let resolveTechFetch;
  const { elements } = createSandbox({
    storageInitial: {
      aiEnabled: false,
      theme_ai: { cachedAt: Date.now(), articles: [] },
      theme_business: {
        cachedAt: Date.now(),
        articles: [
          {
            source: "BBC Business",
            title: "Business Headline",
            link: "https://www.bbc.com/business-1",
            timestamp: Date.now(),
            isAi: false,
          },
        ],
      },
    },
    fetchImpl: (url) => {
      if (url.includes("theverge")) {
        return new Promise((resolve) => {
          resolveTechFetch = () =>
            resolve(
              new Response(
                `<rss><channel><item><title>Stale Tech Story</title><link>https://www.theverge.com/stale</link></item></channel></rss>`,
                { status: 200 },
              ),
            );
        });
      }
      return Promise.resolve(
        new Response("<rss><channel></channel></rss>", { status: 200 }),
      );
    },
  });

  const tabs = elements.get("theme-tabs").querySelectorAll(".tab[data-theme]");
  const techTab = tabs.find((t) => t.dataset.theme === "tech");
  const businessTab = tabs.find((t) => t.dataset.theme === "business");

  const p1 = techTab.dispatch("click");
  await new Promise((r) => setTimeout(r, 10));
  await businessTab.dispatch("click");

  if (resolveTechFetch) resolveTechFetch();
  await p1;
  await new Promise((r) => setTimeout(r, 15));

  const feed = elements.get("feed-container");
  assert.equal(feed.children.length, 1);
  assert.equal(
    feed.children[0].querySelector(".card-briefing").textContent,
    "Business Headline",
  );
});

test("tickerForm restricts agent to market and HN tools", async () => {
  let sentToolNames = [];
  const { elements } = createSandbox({
    storageInitial: {
      geminiApiKey: "gem-123",
      finnhubApiKey: "fh-123",
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
    fetchImpl: async (url, init = {}) => {
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        const body = JSON.parse(init.body);
        sentToolNames = body.tools[0].functionDeclarations.map((d) => d.name);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "NVDA is up 2% with active HN discussion." }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("<rss><channel></channel></rss>", { status: 200 });
    },
  });

  elements.get("ticker-input").value = "nvda";
  await elements.get("ticker-form").dispatch("submit");

  assert.deepEqual(sentToolNames, ["check_hn_pulse", "get_market_snapshot"]);
  const feed = elements.get("feed-container");
  assert.equal(
    feed.children[0].querySelector(".card-briefing").textContent,
    "NVDA is up 2% with active HN discussion.",
  );
});

test("buildCustomSlug avoids colliding with built-in themes", () => {
  const { context } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
  });

  const slug1 = context.buildCustomSlug("AI", {});
  assert.equal(slug1, "custom_ai");
  const slug2 = context.buildCustomSlug("AI", { [slug1]: {} });
  assert.equal(slug2, "custom_ai_2");
});

test("stopSpeaking suppresses Firefox cancel-triggered error status", async () => {
  const { context, elements, speechSynthesis } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
  });

  const feed = elements.get("feed-container");
  const card = context.buildArticleCard(
    {
      source: "BBC",
      title: "Headline to read aloud.",
      link: "https://example.com/bbc",
      timestamp: Date.now(),
      isAi: false,
    },
    false,
  );
  feed.replaceChildren(card);

  await elements.get("listen-btn").dispatch("click");
  assert.equal(elements.get("status-text").textContent, "Reading briefings…");

  await elements.get("listen-btn").dispatch("click");
  assert.equal(speechSynthesis.cancelCalls, 1);
  assert.equal(elements.get("status-text").textContent, "Playback stopped");
});

test("eval validateResponse catches semantic deduplication failures", () => {
  const candidateMap = new Map([
    ["s0_i0", { id: "s0_i0", source: "MIT Tech Review" }],
    ["s1_i0", { id: "s1_i0", source: "VentureBeat" }],
    ["s2_i0", { id: "s2_i0", source: "Ars Technica" }],
    ["s3_i0", { id: "s3_i0", source: "ZDNet AI" }],
    ["s4_i0", { id: "s4_i0", source: "AI News" }],
  ]);

  const dupOutput = JSON.stringify({
    articles: [
      { id: "s0_i0", source: "MIT Tech Review", briefing: "OpenAI released GPT-5.2 today with planning." },
      { id: "s1_i0", source: "VentureBeat", briefing: "OpenAI launched GPT-5.2 for enterprise users." },
      { id: "s3_i0", source: "ZDNet AI", briefing: "AMD shipped MI400 accelerators to cloud vendors." },
    ],
  });

  const failedCheck = validateResponse(dupOutput, candidateMap, 3, [
    ["s0_i0", "s1_i0", "s2_i0"],
  ]);
  assert.equal(failedCheck.success, false);
  assert.equal(failedCheck.dedupPassed, false);
  assert.match(failedCheck.error, /Semantic deduplication failed/);

  const goodOutput = JSON.stringify({
    articles: [
      { id: "s0_i0", source: "MIT Tech Review", briefing: "OpenAI released GPT-5.2 today with planning." },
      { id: "s3_i0", source: "ZDNet AI", briefing: "AMD shipped MI400 accelerators to cloud vendors." },
      { id: "s4_i0", source: "AI News", briefing: "UK hospitals piloted ambient AI scribes in NHS trusts." },
    ],
  });

  const passedCheck = validateResponse(goodOutput, candidateMap, 3, [
    ["s0_i0", "s1_i0", "s2_i0"],
  ]);
  assert.equal(passedCheck.success, true);
  assert.equal(passedCheck.dedupPassed, true);
});

test("parseUnreadCandidates with perItemSource extracts distinct publishers and trims Google News title suffix", () => {
  const { context } = createSandbox({
    storageInitial: {
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
  });

  const googleNewsXml = `
    <rss><channel>
      <item>
        <title>CRISPR trial clears Phase 2 milestone - STAT News</title>
        <link>https://news.google.com/rss/articles/1</link>
        <pubDate>Tue, 22 Dec 2026 12:00:00 GMT</pubDate>
        <source url="https://www.statnews.com">STAT News</source>
      </item>
      <item>
        <title>Biotech IPO window reopens in Boston - Reuters</title>
        <link>https://news.google.com/rss/articles/2</link>
        <pubDate>Tue, 22 Dec 2026 11:00:00 GMT</pubDate>
        <source url="https://www.reuters.com">Reuters</source>
      </item>
      <item>
        <title>Gene therapy manufacturing costs fall - Bloomberg</title>
        <link>https://news.google.com/rss/articles/3</link>
        <pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate>
      </item>
      <item>
        <title>Another STAT News piece - STAT News</title>
        <link>https://news.google.com/rss/articles/4</link>
        <pubDate>Tue, 22 Dec 2026 09:00:00 GMT</pubDate>
        <source url="https://www.statnews.com">STAT News</source>
      </item>
    </channel></rss>
  `;

  const candidates = context.parseUnreadCandidates(
    googleNewsXml,
    "Biotech",
    new Set(),
    0,
    { perItemSource: true },
  );

  assert.equal(candidates.length, 4);
  assert.equal(candidates[0].source, "STAT News");
  assert.equal(candidates[0].title, "CRISPR trial clears Phase 2 milestone");
  assert.equal(candidates[1].source, "Reuters");
  assert.equal(candidates[2].source, "Bloomberg");
  assert.equal(candidates[2].title, "Gene therapy manufacturing costs fall");

  const topThree = context.fallbackTopThree(candidates);
  assert.equal(topThree.length, 3);
  assert.deepEqual(
    Array.from(topThree, (a) => a.source),
    ["STAT News", "Reuters", "Bloomberg"],
  );
});

test("Adding a keyword-only custom topic requires no RSS URL and renders 3 distinct publishers", async () => {
  const fetchedUrls = [];
  const { elements, storageData } = createSandbox({
    storageInitial: {
      aiEnabled: false,
      theme_ai: { cachedAt: Date.now(), articles: [] },
    },
    fetchImpl: async (url) => {
      fetchedUrls.push(url);
      return new Response(
        `<rss><channel>
          <item>
            <title>Solid-state battery breakthrough - Reuters</title>
            <link>https://news.google.com/rss/articles/ev1</link>
            <pubDate>Tue, 22 Dec 2026 12:00:00 GMT</pubDate>
            <source>Reuters</source>
          </item>
          <item>
            <title>New EV charger network announced - Bloomberg</title>
            <link>https://news.google.com/rss/articles/ev2</link>
            <pubDate>Tue, 22 Dec 2026 11:00:00 GMT</pubDate>
            <source>Bloomberg</source>
          </item>
          <item>
            <title>Automaker cuts lithium costs - Ars Technica</title>
            <link>https://news.google.com/rss/articles/ev3</link>
            <pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate>
            <source>Ars Technica</source>
          </item>
        </channel></rss>`,
        { status: 200 },
      );
    },
  });

  elements.get("custom-topic-name").value = "EV Batteries";
  elements.get("custom-topic-url").value = "";
  await elements.get("save-topic-btn").dispatch("click");
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    fetchedUrls.some((u) =>
      u.startsWith("https://news.google.com/rss/search?q=EV%20Batteries"),
    ),
  );
  const custom = storageData.customThemes.custom_ev_batteries;
  assert.equal(custom.label, "EV Batteries");
  assert.equal(custom.feeds[0].perItemSource, true);

  const feed = elements.get("feed-container");
  assert.equal(feed.children.length, 3);
  assert.deepEqual(
    feed.children.map((c) => c.querySelector(".source-badge").textContent),
    ["Reuters", "Bloomberg", "Ars Technica"],
  );
});

