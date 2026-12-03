import { chromium } from "playwright";

const INGEST_URL = process.env.SHOVID_INGEST_URL ?? "";
const RUNNER_ID = process.env.SHOVID_RUNNER_ID ?? "";
const TOKEN = process.env.SHOVID_INGEST_TOKEN ?? "";
const RUN_ID = process.env.GITHUB_RUN_ID ?? "0";
const EVENT = process.env.GITHUB_EVENT_NAME ?? "schedule";
const startedAt = new Date().toISOString();
const LIMIT = 30;

function compactError(error) {
  const value = error instanceof Error ? error.message : String(error);
  return value.split(":", 1)[0].slice(0, 100) || "COLLECTOR_FAILED";
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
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
    body: JSON.stringify({ ...payload, githubRunId: RUN_ID, event: EVENT, startedAt }),
  });
  if (!response.ok) throw new Error("INGEST_" + response.status);
  return response.json();
}

async function collectDouyin(page) {
  await page.goto("https://www.douyin.com/", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500);
  const response = await page.evaluate(async () => {
    try {
      const result = await fetch(
        "https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=6383&channel=channel_pc_web&detail_list=1&source=6&is_lite=0&web_search_code=",
        { credentials: "include" },
      );
      return result.ok ? result.json() : null;
    } catch {
      return null;
    }
  });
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

  await page.goto("https://www.douyin.com/discover", { waitUntil: "domcontentloaded", timeout: 30000 });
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

async function collectZhihu(page) {
  await page.goto("https://www.zhihu.com/hot", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2000);
  const items = await page.evaluate(() => {
    const fromJson = () => {
      const node = document.querySelector("#js-initialData");
      if (!node || !node.textContent) return [];
      try {
        const data = JSON.parse(node.textContent);
        const list = data?.initialState?.topstory?.hotList?.data ?? data?.initialState?.hotList?.data;
        if (!Array.isArray(list)) return [];
        return list.map((item, index) => ({
          id: String(item?.target?.id ?? item?.cardId ?? ""),
          title: item?.target?.titleArea?.text ?? item?.target?.title ?? "",
          href: item?.target?.link?.url ?? "",
          score: item?.target?.metricsArea?.text ?? item?.detail_text ?? "",
          rank: index + 1,
        }));
      } catch {
        return [];
      }
    };
    const fromDom = () =>
      Array.from(document.querySelectorAll(".HotItem")).map((node, index) => {
        const anchor = node.querySelector("a.HotItem-title, .HotItem-content a, h2 a");
        return {
          id: anchor?.getAttribute("href") ?? "",
          title: node.querySelector(".HotItem-title")?.textContent ?? anchor?.textContent ?? "",
          href: anchor?.getAttribute("href") ?? "",
          score: node.querySelector(".HotItem-metrics")?.textContent ?? "",
          rank: index + 1,
        };
      });
    const json = fromJson();
    return json.length ? json : fromDom();
  });
  return items.slice(0, LIMIT).flatMap((item) => {
    const title = clean(item.title);
    if (!title) return [];
    const href = clean(item.href);
    const url = href ? new URL(href, "https://www.zhihu.com/").toString() : "https://www.zhihu.com/hot";
    const score = Number(clean(item.score).replace(/[^0-9.]/g, ""));
    return [{
      externalId: clean(item.id) || href || title,
      title,
      url,
      rank: item.rank,
      hotScore: Number.isFinite(score) && score > 0 ? score : null,
      language: "zh",
    }];
  });
}

async function collectXueqiu(page) {
  // The JSON endpoints only answer once the site has handed out its session
  // cookies, so land on the homepage first and query from inside the page.
  await page.goto("https://xueqiu.com/", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  const payload = await page.evaluate(async () => {
    const endpoints = [
      "https://xueqiu.com/statuses/hot/listV2.json?size=30&page=1",
      "https://xueqiu.com/v4/statuses/public_timeline_by_category.json?since_id=-1&max_id=-1&count=50&category=-1",
    ];
    for (const endpoint of endpoints) {
      try {
        const result = await fetch(endpoint, { credentials: "include" });
        if (!result.ok) continue;
        const json = await result.json();
        const list = json?.items ?? json?.list ?? json?.statuses;
        if (Array.isArray(list) && list.length) return list;
      } catch {
        // try the next endpoint
      }
    }
    return [];
  });
  return payload.slice(0, LIMIT).flatMap((item, index) => {
    const title = clean(item?.topic?.title ?? item?.title ?? item?.text ?? item?.description);
    if (!title) return [];
    const href = clean(item?.topic?.url ?? item?.target ?? item?.topic?.code);
    const score = Number(item?.topic?.discussionNum ?? item?.reply_count ?? item?.like_count);
    return [{
      externalId: String(item?.id ?? item?.topic?.id ?? item?.topic?.code ?? title),
      title,
      url: href ? new URL(href, "https://xueqiu.com/").toString() : "https://xueqiu.com/",
      rank: index + 1,
      hotScore: Number.isFinite(score) ? score : null,
      language: "zh",
    }];
  });
}

async function collectQidian(page) {
  await page.goto("https://www.qidian.com/rank/readindex/", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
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

async function collectLinuxdo(page) {
  await page.goto("https://linux.do/top?period=daily", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500);
  const items = await page.evaluate(() =>
    Array.from(document.querySelectorAll("tr.topic-list-item")).map((node, index) => {
      const anchor = node.querySelector("a.title, a.raw-topic-link");
      return {
        id: node.getAttribute("data-topic-id") ?? "",
        title: anchor?.textContent ?? "",
        href: anchor?.getAttribute("href") ?? "",
        score: node.querySelector(".num.views .number, .views .number")?.textContent ?? "",
        rank: index + 1,
      };
    }),
  );
  return items.slice(0, LIMIT).flatMap((item) => {
    const title = clean(item.title);
    const href = clean(item.href);
    if (!title || !href) return [];
    const score = Number(clean(item.score).replace(/[^0-9.]/g, ""));
    return [{
      externalId: clean(item.id) || href,
      title,
      url: new URL(href, "https://linux.do/").toString(),
      rank: item.rank,
      hotScore: Number.isFinite(score) && score > 0 ? score : null,
      language: "zh",
    }];
  });
}

const SOURCES = [
  { key: "douyin", collect: collectDouyin },
  { key: "zhihu", collect: collectZhihu },
  { key: "xueqiu", collect: collectXueqiu },
  { key: "qidian", collect: collectQidian },
  { key: "linuxdo", collect: collectLinuxdo },
];

async function collectAll() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"],
  });
  const results = [];
  try {
    // One context for all sources: the cookie jar and fingerprint are shared,
    // which is both cheaper and less suspicious than five cold sessions.
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1280, height: 720 },
    });
    for (const source of SOURCES) {
      const page = await context.newPage();
      try {
        const trends = await source.collect(page);
        if (!trends.length) throw new Error("COLLECTOR_EMPTY");
        results.push({ sourceKey: source.key, outcome: "success", errorCode: null, trends });
        console.log(source.key + ": " + trends.length + " trends");
      } catch (error) {
        const errorCode = compactError(error);
        results.push({ sourceKey: source.key, outcome: "failed", errorCode, trends: [] });
        console.log(source.key + ": " + errorCode);
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

const sources = await collectAll();
const completedAt = new Date().toISOString();
const durationSeconds = Math.max(0, Math.round((Date.parse(completedAt) - Date.parse(startedAt)) / 1000));
await send({ sources, completedAt, durationSeconds });

const failed = sources.filter((item) => item.outcome === "failed");
const collected = sources.reduce((sum, item) => sum + item.trends.length, 0);
console.log("Collected " + collected + " trends from " + (sources.length - failed.length) + "/" + sources.length + " sources");
// Only a total blackout fails the run: a single blocked site is normal and must
// not turn every scheduled run red.
if (failed.length === sources.length) throw new Error(failed[0].errorCode ?? "COLLECTOR_FAILED");
