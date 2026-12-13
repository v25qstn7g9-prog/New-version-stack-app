// 手機總覽：檢查投資助手、更新與交易入口的觸控範圍及持股列表。
// 需要本機的 Chrome 與 playwright-core（CI 沒有瀏覽器，所以 npm test 只做 tests/ai-dialog.test.mjs 的靜態檢查）。
// 用法：
//   python3 -m http.server 8765   # 在 repo 根目錄起靜態伺服器（不需要後端）
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core CHROME=/usr/bin/google-chrome \
//     node scripts/check-ai-launcher-hit.mjs http://localhost:8765/ [輸出截圖資料夾]
import { createRequire } from "node:module";

const base = process.argv[2] || "http://localhost:8765/";
if (!["localhost", "127.0.0.1"].includes(new URL(base).hostname)) throw new Error("範例資料僅供本機測試");
const shotDir = process.argv[3] || "";
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core")); }
catch { console.error("需要 playwright-core（設定 PLAYWRIGHT_CORE 指到它的資料夾）"); process.exit(2); }

const seed = () => {
  const recs = Array.from({ length: 40 }, (_, i) => ({ id: "r" + i, date: new Date(Date.UTC(2026, 8, 1) + i * 86400000).toISOString().slice(0, 10), twValue: 1000000 + i * 3000, usValue: 0, twCost: 900000, usCost: 0 }));
  localStorage.setItem("dailyRecords", JSON.stringify(recs));
  localStorage.setItem("holdings", JSON.stringify([{ id: "h", symbol: "0050", name: "範例台灣50", initialShares: 1000 }, { id: "h2", symbol: "0056", name: "範例高股息", initialShares: 2000 }]));
  const at = new Date().toISOString();
  localStorage.setItem("lastBackupAt", JSON.stringify(at));
  localStorage.setItem("livePrices", JSON.stringify({ at, map: {
    "0050": { price: 110, prevClose: 109, asOfDate: at, fetchedAt: at },
    "0056": { price: 40, prevClose: 41, asOfDate: at, fetchedAt: at },
  } }));
};

const browser = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome" });
try {
  for (const scheme of ["light", "dark"]) for (const w of [320, 375, 390, 430]) {
    const page = await browser.newPage({ viewport: { width: w, height: 844 }, deviceScaleFactor: 3, colorScheme: scheme });
    await page.route("**/*", (r) => {
      const url = new URL(r.request().url());
      return url.origin === new URL(base).origin && !url.pathname.startsWith("/api/") ? r.continue() : r.abort();
    });
    await page.clock.setFixedTime(new Date("2026-12-13T04:00:00Z")); // 範例：台北週日中午
    await page.addInitScript(seed);
    await page.goto(base);
    await page.waitForSelector(".live-quote-row .live-q-sum");
    // za-cat.js 延遲 1.2 秒載入；等到真正掛載後再量，不只檢查四顆按鈕。
    await page.waitForSelector(".za-cat-slot .za-cat-menu", { timeout: 10000 });
    const errors = await page.evaluate(() => {
      const issues = [];
      const tabs = [...document.querySelectorAll(".premium-tabbar [data-tab]")].map(b => b.dataset.tab);
      if (tabs.join() !== "dashboard,holdings,trades,dividends,more") issues.push("tabs");
      if (document.documentElement.scrollWidth > innerWidth) issues.push("viewport");
      if (!document.querySelector(".portfolio-assistant .premium-ai-launcher")) issues.push("assistant");
      const headerButtons = [...document.querySelectorAll(".premium-header button")].filter(b => b.getBoundingClientRect().width);
      if (headerButtons.length !== 5) issues.push("header: " + headerButtons.length);
      const ai = document.querySelector(".portfolio-assistant .premium-ai-launcher");
      const aiRect = ai.getBoundingClientRect(), style = getComputedStyle(ai);
      if (aiRect.width !== 44 || aiRect.height !== 44 || style.opacity !== "1" || style.backgroundColor !== "rgba(0, 0, 0, 0)") issues.push("assistant style");
      const title = document.querySelector(".premium-header h1 span");
      if (title.textContent !== "Z∞ Assets" || aiRect.left - title.getBoundingClientRect().right < 8) issues.push("title gap");
      for (const el of document.querySelectorAll(".premium-header button,.premium-dashboard :is(button,summary),.premium-tabbar button")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.width < 44 || r.height < 44 || r.left < 0 || r.right > innerWidth) issues.push(el.className);
      }
      for (const selector of [".premium-ai-launcher", ".live-refresh-icon", "[data-tab=trades]", ".live-quote-row .live-q-sum"]) {
        const el = document.querySelector(selector);
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (!el.contains(document.elementFromPoint(cx, cy))) issues.push(selector);
      }
      return issues;
    });
    if (errors.length) throw new Error(`${scheme} ${w}px: ${errors.join(", ")}`);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const values = page.locator(".live-quote-row .live-q-sum");
    if (!(await values.first().innerText()).includes("110,000")) throw new Error("範例市值未預設顯示");
    await page.click("#hideAmountsToggle");
    if (!(await values.first().innerText()).includes("••••")) throw new Error("範例市值未遮蔽");
    await page.click("#hideAmountsToggle");
    if (shotDir && w === 390) {
      await page.evaluate(() => document.querySelector("h1").textContent = "範例");
      await page.screenshot({ path: `${shotDir}/overview-${scheme}.png` });
    }
    await values.first().click();
    const dayCell = values.first().locator(":scope > span:last-child");
    const detailChange = page.locator(".live-q-detail > div:nth-child(3) > div:last-child").first();
    if ((await dayCell.innerText()).trim() !== "—" || (await detailChange.innerText()).trim() !== "—") throw new Error("休市漲跌不一致");
    await page.click(".za-lang-toggle");
    await page.waitForSelector(".portfolio-returns:has-text('Return details')");
    const englishOK = await page.evaluate(() => {
      const heading = document.querySelector(".portfolio-heading");
      const closed = document.querySelector(".live-status-line.is-closed .live-status-text");
      const actions = document.querySelector(".portfolio-actions");
      return document.documentElement.scrollWidth <= innerWidth && parseFloat(getComputedStyle(heading).columnGap) > 0 &&
        actions.scrollWidth <= actions.clientWidth && getComputedStyle(actions).display === "flex" &&
        closed && closed.scrollWidth > closed.clientWidth && getComputedStyle(closed).textOverflow === "ellipsis";
    });
    if (!englishOK) throw new Error(scheme + " " + w + "px: 英文版面或休市省略號");
    await page.click(".portfolio-returns");
    await page.waitForSelector("#portfolio-return-details");
    await page.click(".portfolio-returns");
    await page.waitForSelector("#portfolio-return-details", { state: "hidden" });
    await page.click("[data-tab=trades]");
    await page.waitForSelector(".premium-tab-trades");
    await page.waitForSelector(".portfolio-assistant .premium-ai-launcher", { timeout: 2000 });
    await page.close();
    console.log(`OK ${scheme} ${w}px`);
  }
} finally {
  await browser.close();
}
