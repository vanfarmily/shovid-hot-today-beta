import { chromium } from "playwright";

const INGEST_URL = process.env.SHOVID_INGEST_URL ?? "";
const RUNNER_ID = process.env.SHOVID_RUNNER_ID ?? "";
const TOKEN = process.env.SHOVID_INGEST_TOKEN ?? "";
const RUN_ID = process.env.GITHUB_RUN_ID ?? "0";
const EVENT = process.env.GITHUB_EVENT_NAME ?? "schedule";
const DISPATCH_ID = process.env.SHOVID_DISPATCH_ID ?? "";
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
    const paths = ["/", "/hot", "/signin", "/login", "/discover", "/aweme/v1/web/hot/search/list/"];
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
  const response = await page.goto(url, { waitUntil, timeout: 20000 });
  console.log(JSON.stringify({ step: "navigation", url: safeUrl(page.url()), status: response?.status() ?? null }));
  if (selector) await page.locator(selector).first().waitFor({ state: "attached", timeout: 10000 }).catch(() => {});
  const state = await pageState(page);
  if (state !== "PUBLIC_PAGE") throw new Error(state);
  if (response && !response.ok()) throw new Error("COLLECTOR_HTTP_" + response.status());
}

async function send(payload) {
  if (!INGEST_URL || !RUNNER_ID || !TOKEN || !DISPATCH_ID || !/^\d+$/.test(RUN_ID)) {
    throw new Error("RUNNER_ENV_MISSING");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(INGEST_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + TOKEN,
          "x-shovid-runner-id": RUNNER_ID,
        },
        body: JSON.stringify({ ...payload, version: 2, githubRunId: RUN_ID, event: EVENT, dispatchId: DISPATCH_ID }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        if (response.status < 500) throw new Error("INGEST_REJECTED");
        throw new Error("INGEST_TEMPORARY");
      }
      return await response.json();
    } catch (error) {
      if (error.message === "INGEST_REJECTED") throw error;
      // Fetch and JSON parser errors can contain secrets or response text.
      if (attempt) throw new Error("INGEST_TEMPORARY");
    }
  }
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
  {
    const attempt = 1;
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
    if (result.errorCode) throw new Error(result.errorCode);
    response = result.payload;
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

const ENABLED_SOURCE_KEYS = ["douyin"];
const SOURCES = [
  { key: "douyin", collect: collectDouyin },
].filter((source) => ENABLED_SOURCE_KEYS.includes(source.key));

function transient(code) {
  return ["COLLECTOR_TIMEOUT", "COLLECTOR_API_TIMEOUT", "COLLECTOR_API_NETWORK", "PAGE_CONTEXT_CHANGED",
    "COLLECTOR_HTTP_500", "COLLECTOR_HTTP_502", "COLLECTOR_HTTP_503", "COLLECTOR_HTTP_504"].includes(code);
}

async function collectSource(browser, source) {
  const deadline = Date.now() + 60000;
  for (let attempt = 0; attempt < 2; attempt++) {
    let context;
    let timer;
    let abandoned = false;
    try {
      const bounded = new Promise((_, reject) => {
        timer = setTimeout(() => { abandoned = true; reject(new Error("COLLECTOR_TIMEOUT")); }, Math.min(28000, deadline - Date.now()));
      });
      const work = (async () => {
        context = await browser.newContext({
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 720 },
        });
        if (abandoned) { await context.close(); throw new Error("COLLECTOR_TIMEOUT"); }
        const page = await context.newPage();
        const trends = await source.collect(page);
        if (!trends.length) {
          const state = await pageState(page);
          throw new Error(state === "PUBLIC_PAGE" ? "COLLECTOR_EMPTY" : state);
        }
        return { sourceKey: source.key, outcome: "success", errorCode: null, trends: trends.slice(0, LIMIT) };
      })();
      return await Promise.race([work, bounded]);
    } catch (error) {
      const errorCode = compactError(error);
      if (attempt || !transient(errorCode) || Date.now() + 1000 >= deadline) {
        return { sourceKey: source.key, outcome: "failed", errorCode, trends: [] };
      }
    } finally {
      clearTimeout(timer);
      // Closing the isolated context cancels timed-out page work before retry.
      if (context) {
        let closeTimer;
        await Promise.race([context.close().catch(() => {}), new Promise(resolve => { closeTimer = setTimeout(resolve, 1500); })]);
        clearTimeout(closeTimer);
      }
    }
  }
}

if (EVENT !== "workflow_dispatch" || !DISPATCH_ID) throw new Error("SCHEDULER_ASSIGNMENT_REQUIRED");
const claim = await send({ action: "claim" });
if (claim?.accepted === false && claim.reason === "DUPLICATE" && claim.ok !== false && !claim.error) {
  console.log(JSON.stringify({ step: "schedule-skip", reason: "DUPLICATE" }));
  process.exit(0);
}
if (claim?.accepted !== true || claim.ok === false || claim.error || !Array.isArray(claim.sources) || !claim.sources.length) {
  throw new Error("SOURCE_ASSIGNMENT_INVALID");
}
const assigned = SOURCES.filter((source) => claim.sources.includes(source.key));
if (assigned.length !== claim.sources.length) throw new Error("SOURCE_ASSIGNMENT_INVALID");
const browser = await chromium.launch({ headless: true, timeout: 15000,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"] });
let invalidReceipt = false;
let sourceFailed = false;
let slotOutcome;
try {
  for (const [index, source] of assigned.entries()) {
    const result = await collectSource(browser, source);
    const receipt = await send({ action: "result", source: result });
    const last = index === assigned.length - 1;
    const validOutcome = last ? ["success", "partial", "failed", "system_error"].includes(receipt?.slotOutcome)
      : receipt?.slotOutcome === "pending";
    const valid = receipt?.accepted === true && receipt.ok !== false && validOutcome &&
      Number.isSafeInteger(receipt.collected) &&
      (result.outcome === "success"
        ? receipt.error == null && receipt.collected > 0 && receipt.collected <= result.trends.length
        : receipt.collected === 0 && typeof receipt.error === "string" && receipt.error === result.errorCode);
    if (!valid) invalidReceipt = true;
    if (result.outcome === "failed") sourceFailed = true;
    if (last) slotOutcome = receipt?.slotOutcome;
    console.log(JSON.stringify({ source: source.key, step: "receipt", valid,
      collected: valid ? receipt.collected : null, slotOutcome: valid ? receipt.slotOutcome : null,
      errorCode: valid ? result.errorCode ?? null : "RUNNER_RECEIPT_INVALID" }));
  }
} finally { await browser.close(); }
// The server also sees successful receipts from a previous recovery attempt.
// Only its final verdict can distinguish a partial slot from a complete outage.
if (invalidReceipt || (slotOutcome === "success" && sourceFailed)) throw new Error("RUNNER_RECEIPT_INVALID");
if (slotOutcome === "system_error") throw new Error("RUNNER_SYSTEM_ERROR");
if (slotOutcome === "failed") throw new Error("COLLECTOR_FAILED");
