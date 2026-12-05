import { chromium } from "playwright";

const INGEST_URL = process.env.SHOVID_INGEST_URL ?? "";
const RUNNER_ID = process.env.SHOVID_RUNNER_ID ?? "";
const TOKEN = process.env.SHOVID_INGEST_TOKEN ?? "";
const RUN_ID = process.env.GITHUB_RUN_ID ?? "0";
const EVENT = process.env.GITHUB_EVENT_NAME ?? "schedule";
const DISPATCH_ID = process.env.SHOVID_DISPATCH_ID ?? "";
const DISPATCH_ATTEMPT = Number(process.env.SHOVID_DISPATCH_ATTEMPT ?? "0");
const startedAt = new Date().toISOString();
const LIMIT = 30;

function compactError(error) {
  const value = error instanceof Error ? error.message : String(error);
  const code = value.split(":", 1)[0];
  if (/^[A-Z][A-Z0-9_]{0,99}$/.test(code)) return code;
  return /timeout/i.test(value) ? "COLLECTOR_TIMEOUT" : "COLLECTOR_FAILED";
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    const paths = ["/", "/hot", "/signin", "/login", "/discover", "/rank/readindex/", "/statuses/hot/listV2.json", "/v4/statuses/public_timeline_by_category.json", "/aweme/v1/web/hot/search/list/"];
    return url.origin + (paths.includes(url.pathname) ? url.pathname : "/[redacted]");
  } catch { return "INVALID_URL"; }
}

async function pageState(page) {
  // A committed document can navigate again before evaluate finishes. Retry
  // this read only; do not reload the site or retry a login/challenge verdict.
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (/\/(signin|login)(?:\/|$)/i.test(new URL(page.url()).pathname)) return "LOGIN_REQUIRED";
    try {
      return await page.evaluate(() => {
        const title = document.title.toLowerCase();
        if (document.querySelector("#challenge-running, #challenge-form, .cf-challenge") || title.includes("just a moment") || title.includes("attention required")) return "CHALLENGE_REQUIRED";
        return "PUBLIC_PAGE";
      });
    } catch (error) {
      const changed = /execution context was destroyed|cannot find context with specified id/i.test(error instanceof Error ? error.message : "");
      console.log(JSON.stringify({ step: "page-state-error", url: safeUrl(page.url()), attempt,
        errorCode: changed ? "PAGE_CONTEXT_CHANGED" : "PAGE_EVALUATE_FAILED" }));
      if (!changed || attempt === 3) return "PAGE_UNAVAILABLE";
      await page.waitForTimeout(500);
    }
  }
  return "PAGE_UNAVAILABLE";
}

async function visit(page, url, selector, waitUntil = "domcontentloaded") {
  let response;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      response = await page.goto(url, { waitUntil, timeout: 30000 });
      break;
    } catch (error) {
      // Retry only a transient navigation timeout, never an HTTP denial or challenge.
      if (attempt === 2 || compactError(error) !== "COLLECTOR_TIMEOUT") throw error;
      console.log(JSON.stringify({ step: "navigation-retry", url: safeUrl(page.url()), errorCode: "COLLECTOR_TIMEOUT", attempt }));
      await page.waitForTimeout(1500);
    }
  }
  console.log(JSON.stringify({ step: "navigation", url: safeUrl(page.url()), status: response?.status() ?? null }));
  if (selector) await page.locator(selector).first().waitFor({ state: "attached", timeout: 10000 }).catch(() => {});
  const state = await pageState(page);
  if (state !== "PUBLIC_PAGE") throw new Error(state);
  if (response && !response.ok()) throw new Error("COLLECTOR_HTTP_" + response.status());
}

async function send(payload) {
  if (!INGEST_URL || !RUNNER_ID || !TOKEN || !/^\d+$/.test(RUN_ID)) {
    throw new Error("RUNNER_ENV_MISSING");
  }
  const response = await fetch(INGEST_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + TOKEN,
      "x-shovid-runner-id": RUNNER_ID,
    },
    body: JSON.stringify({ ...payload, githubRunId: RUN_ID, event: EVENT, startedAt,
      ...(DISPATCH_ID ? { dispatchId: DISPATCH_ID, dispatchAttempt: DISPATCH_ATTEMPT } : {}) }),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error("INGEST_" + response.status);
  return response.json();
}

async function collectDouyin(page) {
  // The public hot-list API can answer while third-party page resources still
  // delay DOMContentLoaded. Require a committed HTTP response, then recheck
  // the settled page before fetching; do not turn that event delay into failure.
  await visit(page, "https://www.douyin.com/", undefined, "commit");
  await page.waitForTimeout(2500);
  const state = await pageState(page);
  if (state !== "PUBLIC_PAGE") throw new Error(state);
  let response;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const currentState = await pageState(page);
    if (currentState !== "PUBLIC_PAGE") throw new Error(currentState);
    const requestStartedAt = Date.now();
    let result;
    try {
      result = await page.evaluate(async () => {
        let http;
        try {
          http = await fetch(
            "https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=6383&channel=channel_pc_web&detail_list=1&source=6&is_lite=0&web_search_code=",
            { credentials: "include", signal: AbortSignal.timeout(15000) },
          );
        } catch (error) {
          return { status: null, contentType: null, payload: null,
            errorCode: ["AbortError", "TimeoutError"].includes(error?.name) ? "COLLECTOR_API_TIMEOUT" : "COLLECTOR_API_NETWORK" };
        }
        const contentType = (http.headers.get("content-type") ?? "").split(";", 1)[0];
        if (!http.ok) return { status: http.status, contentType, payload: null, errorCode: "COLLECTOR_HTTP_" + http.status };
        try {
          // Await body parsing here so invalid JSON and a body-read timeout
          // retain their cause instead of being reported as an empty ranking.
          const payload = await http.json();
          const rejected = Number.isInteger(payload?.status_code) && payload.status_code !== 0;
          const errorCode = rejected ? "COLLECTOR_API_REJECTED"
            : Array.isArray(payload?.data?.word_list) ? null : "COLLECTOR_API_INVALID_PAYLOAD";
          return { status: http.status, contentType, payload, errorCode };
        } catch (error) {
          return { status: http.status, contentType, payload: null,
            errorCode: ["AbortError", "TimeoutError"].includes(error?.name) ? "COLLECTOR_API_TIMEOUT" : "COLLECTOR_API_INVALID_JSON" };
        }
      });
    } catch (error) {
      const changed = /execution context was destroyed|cannot find context with specified id/i.test(error instanceof Error ? error.message : "");
      result = { status: null, contentType: null, payload: null,
        errorCode: changed ? "PAGE_CONTEXT_CHANGED" : "COLLECTOR_API_EVALUATE_FAILED" };
    }
    console.log(JSON.stringify({ step: "douyin-api", attempt, status: result.status, contentType: result.contentType,
      elapsedMs: Date.now() - requestStartedAt, errorCode: result.errorCode,
      items: Array.isArray(result.payload?.data?.word_list) ? result.payload.data.word_list.length : 0,
      applicationStatus: Number.isInteger(result.payload?.status_code) ? result.payload.status_code : null }));
    if (!result.errorCode) { response = result.payload; break; }
    const transient = ["COLLECTOR_API_TIMEOUT", "COLLECTOR_API_NETWORK", "PAGE_CONTEXT_CHANGED"].includes(result.errorCode);
    if (!transient || attempt === 2) throw new Error(result.errorCode);
    await page.waitForTimeout(1000);
  }
  const words = Array.isArray(response?.data?.word_list) ? response.data.word_list : [];
  const trends = words.slice(0, LIMIT).flatMap((item, index) => {
    const title = clean(item?.word);
    if (!title) return [];
    const hot = Number(item.hot_value ?? item.hotValue);
    return [{
      externalId: String(item.sentence_id ?? item.word_id ?? title),
      title,
      url: "https://www.douyin.com/search/" + encodeURIComponent(title) + "?type=general",
      rank: index + 1,
      hotScore: Number.isFinite(hot) ? hot : null,
      language: "zh",
    }];
  });
  if (trends.length) return trends;

  await visit(page, "https://www.douyin.com/discover");
  await page.waitForTimeout(2000);
  const fallback = await page.evaluate(() => {
    const selectors = [
      ".hot-list-item",
      ".HotBoardItem",
      "[class*='HotList'] [class*='item']",
      "[class*='hot-search'] [class*='item']",
      "[class*='hotboard'] a",
    ];
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 30);
      const items = nodes.map((node, index) => {
        const titleNode = node.querySelector("[class*='title'], [class*='text'], [class*='word'], span") ?? node;
        const title = (titleNode.textContent ?? "").replace(/\s+/g, " ").trim();
        const href = node instanceof HTMLAnchorElement ? node.getAttribute("href") : node.querySelector("a")?.getAttribute("href");
        return { title, href, rank: index + 1 };
      }).filter((item) => item.title.length >= 2);
      if (items.length) return items;
    }
    return [];
  });
  return fallback.map((item) => ({
    externalId: item.title,
    title: item.title,
    url: item.href
      ? new URL(item.href, "https://www.douyin.com/").toString()
      : "https://www.douyin.com/search/" + encodeURIComponent(item.title) + "?type=general",
    rank: item.rank,
    hotScore: null,
    language: "zh",
  }));
}

async function collectXueqiu(page) {
  // The JSON endpoints only answer once the site has handed out its session
  // cookies, so land on the homepage first and query from inside the page.
  await visit(page, "https://xueqiu.com/");
  await page.waitForTimeout(1500);
  const payload = await page.evaluate(async () => {
    const endpoints = [
      "/statuses/hot/listV2.json?size=30&page=1",
      "/v4/statuses/public_timeline_by_category.json?since_id=-1&max_id=-1&count=50&category=-1",
    ];
    const attempts = [];
    for (const endpoint of endpoints) {
      try {
        const result = await fetch(endpoint, { credentials: "include", signal: AbortSignal.timeout(15000) });
        attempts.push({ path: endpoint.split("?")[0], status: result.status, contentType: (result.headers.get("content-type") ?? "").split(";")[0] });
        if (!result.ok) continue;
        const json = await result.json();
        const list = json?.items ?? json?.list ?? json?.statuses;
        if (Array.isArray(list) && list.length) {
          // listV2 wraps posts in original_status. Empty titles are common:
          // use plain description text without leaking HTML into the catalog.
          const plain = (value) => {
            const fragment = document.createElement("template");
            fragment.innerHTML = String(value ?? "");
            fragment.content.querySelectorAll("script, style").forEach((node) => node.remove());
            return (fragment.content.textContent ?? "").replace(/\s+/g, " ").trim();
          };
          const items = list.map((entry) => {
            const item = entry?.original_status ?? entry;
            return {
              id: item?.id ?? item?.topic?.id,
              userId: item?.user_id ?? item?.user?.id,
              title: (plain(item?.topic?.title) || plain(item?.title) || plain(item?.description) || plain(item?.text)).slice(0, 500),
              href: item?.target || item?.topic?.url || "",
              score: item?.topic?.discussionNum ?? item?.reply_count ?? item?.like_count,
            };
          });
          return { items, attempts };
        }
      } catch {
        attempts.push({ path: endpoint.split("?")[0], error: "FETCH_OR_JSON_FAILED" });
      }
    }
    return { items: [], attempts };
  });
  console.log(JSON.stringify({ step: "xueqiu-api", attempts: payload.attempts, items: payload.items.length }));
  return payload.items.slice(0, LIMIT).flatMap((item, index) => {
    const title = clean(item.title);
    const id = clean(item.id);
    const href = clean(item.href) || (item.userId && id ? "/" + item.userId + "/" + id : "");
    if (!title || !id || !href) return [];
    let url;
    try {
      url = new URL(href, "https://xueqiu.com/");
      if (url.protocol !== "https:" || !["xueqiu.com", "www.xueqiu.com"].includes(url.hostname) || url.pathname === "/") return [];
      url.username = "";
      url.password = "";
    } catch { return []; }
    const score = Number(item.score);
    return [{
      externalId: id,
      title,
      url: url.toString(),
      rank: index + 1,
      hotScore: Number.isFinite(score) ? score : null,
      language: "zh",
    }];
  });
}

async function collectQidian(page) {
  await visit(page, "https://www.qidian.com/rank/readindex/", "#book-img-text ul > li, .book-img-text ul > li");
  const items = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#book-img-text ul > li, .book-img-text ul > li")).map((node, index) => {
      const anchor = node.querySelector("h2 > a, h4 > a");
      return {
        title: anchor?.textContent ?? "",
        href: anchor?.getAttribute("href") ?? "",
        score: node.querySelector(".total, .author + p")?.textContent ?? "",
        rank: index + 1,
      };
    }),
  );
  return items.slice(0, LIMIT).flatMap((item) => {
    const title = clean(item.title);
    const href = clean(item.href);
    if (!title || !href) return [];
    return [{
      externalId: href,
      title,
      url: new URL(href, "https://www.qidian.com/").toString(),
      rank: item.rank,
      hotScore: null,
      language: "zh",
    }];
  });
}

const ENABLED_SOURCE_KEYS = ["douyin","qidian","xueqiu"];
const SOURCES = [
  { key: "douyin", collect: collectDouyin },
  { key: "xueqiu", collect: collectXueqiu },
  { key: "qidian", collect: collectQidian },
].filter((source) => ENABLED_SOURCE_KEYS.includes(source.key));

async function collectAll() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"],
  });
  const results = [];
  try {
    // One context for all sources: the cookie jar and fingerprint are shared,
    // which avoids repeating browser setup for each source.
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1280, height: 720 },
    });
    for (const source of SOURCES) {
      const page = await context.newPage();
      const sourceStartedAt = Date.now();
      try {
        const trends = await source.collect(page);
        if (!trends.length) {
          const state = await pageState(page);
          throw new Error(state === "PUBLIC_PAGE" ? "COLLECTOR_EMPTY" : state);
        }
        results.push({ sourceKey: source.key, outcome: "success", errorCode: null, trends });
        console.log(source.key + ": " + trends.length + " trends");
      } catch (error) {
        const errorCode = compactError(error);
        results.push({ sourceKey: source.key, outcome: "failed", errorCode, trends: [] });
        console.log(source.key + ": " + errorCode);
      } finally {
        console.log(JSON.stringify({ source: source.key, step: "complete", url: safeUrl(page.url()), elapsedMs: Date.now() - sourceStartedAt, count: results[results.length - 1]?.trends.length ?? 0, errorCode: results[results.length - 1]?.errorCode ?? null }));
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

if (DISPATCH_ID) {
  if (EVENT !== "workflow_dispatch") throw new Error("SCHEDULER_EVENT_INVALID");
  const claim = await send({ action: "claim" });
  if (!claim.accepted) {
    console.log(JSON.stringify({ step: "schedule-skip", reason: "ALREADY_CLAIMED_OR_EXPIRED" }));
    process.exit(0);
  }
}
const sources = await collectAll();
const completedAt = new Date().toISOString();
const durationSeconds = Math.max(0, Math.round((Date.parse(completedAt) - Date.parse(startedAt)) / 1000));
const ingest = await send({ sources, completedAt, durationSeconds });
console.log(JSON.stringify({ step: "ingest", collected: ingest.collected, persistError: ingest.persistError ?? null }));
if (ingest.persistError) throw new Error("INGEST_PERSIST_FAILED");
if (sources.some((source) => source.outcome === "success") && !(ingest.collected > 0)) throw new Error("INGEST_EMPTY");

const failed = sources.filter((item) => item.outcome === "failed");
const collected = sources.reduce((sum, item) => sum + item.trends.length, 0);
console.log("Collected " + collected + " trends from " + (sources.length - failed.length) + "/" + sources.length + " sources");
// Successful sources have already been persisted. A partial failure must still
// be visible in GitHub, matching source health and the scheduler ledger.
if (failed.length) throw new Error(failed.length === sources.length ? failed[0].errorCode ?? "COLLECTOR_FAILED" : "COLLECTOR_PARTIAL_FAILURE");
