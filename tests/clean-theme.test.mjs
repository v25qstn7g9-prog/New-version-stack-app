// 清爽版外觀：確認樣式層有載入、外觀小幫手只動畫面（不呼叫 API、不碰儲存）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readAppSource } from './_app-source.mjs';
const html = readAppSource();
const css = fs.readFileSync(new URL("../clean.css", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../clean-ui.js", import.meta.url), "utf8");
const sheets = [...html.matchAll(/<link rel="stylesheet" href="\/([^"?]+)(?:\?[^"]*)?"/g)].map((m) => m[1]);
const loadedCss = sheets.map((name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
const finalDeclarations = (selector) => Object.assign({}, ...[...loadedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((m) => m[1].trim().replace(/\s+/g, " ").split(/,\s*(?=html\b)/).includes(selector))
  .map((m) => Object.fromEntries(m[2].split(";").map((d) => d.split(/:(.*)/s)).filter((p) => p.length > 1).map(([k, v]) => [k.trim(), v.trim()]))));
test("clean.css loads after the inline style block and clean-ui.js before </body>", () => {
  assert.ok(html.indexOf('href="/clean.css') > html.indexOf("</style>"));
  assert.match(html, /<script src="\/clean-ui\.js[^"]*" defer><\/script>\s*<\/body>/);
  assert.match(html, /<html class="za-clean"/);
  assert.equal(sheets.at(-1), "forma-plain.css");
});
test("portfolio inputs are 16px so iPhone does not zoom", () => {
  const inputs = finalDeclarations('html.za-clean [data-forma-theme="portfolio"] .premium-main :is(input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]),select,textarea)');
  assert.equal(inputs["font-size"], "16px!important");
  assert.equal(inputs["min-height"], "44px");
});
test("clean-ui.js is DOM-only", () => {
  for (const bad of ["fetch(", "XMLHttpRequest", "localStorage", "indexedDB", "sendBeacon", "/mcp", "/api/"]) assert.ok(!js.includes(bad), bad);
});
test("Forma cards stay flat without the retired navy hero gradient", () => {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(withoutComments, /--forma-hero-gradient|linear-gradient\(180deg/);
  assert.match(withoutComments, /html\.za-clean :is\(div,section,header,span,p,button\):not\(/);
});
test("navy theme is the default and redefines the shared colour variables", () => {
  assert.match(css, /html\.za-clean\[data-theme="navy"\]\{[^}]*--c-bg:#171717/);
  assert.match(css, /@media all\{\s*html\.za-clean:not\(\[data-theme\]\)\{[^}]*--c-bg:#171717/);
  assert.match(html, /bg: "var\(--z-bg, #171717\)"/);
  assert.match(html, /<meta name="theme-color" content="#171717" id="zaThemeColor"/);
});
test("light theme (key grey): Forma portfolio-light mist-blue page, white cards, accessible accent and red-up / green-down", () => {
  const grey = css.match(/html\.za-clean\{([\s\S]*?)\n\}/)[1];
  assert.match(grey, /--c-bg:#f1f0ec/); assert.match(grey, /--c-card:#ffffff/); assert.match(grey, /--c-ink:#19233d/);
  assert.match(grey, /--c-accent:#3f6b91/); assert.match(grey, /--c-bad:#cf1d19/); assert.match(grey, /--c-good:#007a38/);
});
test("theme toggle: applied in <head> before paint, own key, follows the iPhone appearance until chosen, old values mapped", () => {
  const head = html.slice(0, html.indexOf("<body"));
  assert.match(head, /var K = "zaTheme"/);
  assert.match(head, /apply\(saved\(\) \|\| sysTheme\(\)\)/);
  assert.match(head, /v === "grey" \|\| v === "light"\) \? "grey"/);
  assert.match(head, /prefers-color-scheme: dark/);
  assert.ok(head.indexOf("zaTheme") < head.indexOf("clean.css"));
  assert.match(html, /<ThemeToggle showEnglish=\{showEnglish\} \/>/);
  assert.match(html, /id="themeToggle"/);
  assert.match(html, /window\.zaSetTheme\(dark \? "grey" : "navy"\)/);
});

test("plain typography applies: body 14px, secondary text 12px, financial detail 11px", () => {
  const body = finalDeclarations("html.za-clean body");
  assert.equal(body["font-size"], "14px");
  assert.equal(body["line-height"], "1.45");
  const secondary = finalDeclarations('html.za-clean .premium-main :is([class~="text-[8px]"],[class~="text-[9px]"],[class~="text-[10px]"],[class~="text-[11px]"],.text-xs)');
  assert.equal(secondary["font-size"], "12px!important");
  assert.equal(secondary["line-height"], "1.45!important");
  for (const name of ["live-quote-grid", "live-quote-heading"]) {
    const detail = finalDeclarations(`html.za-clean [data-forma-theme="portfolio"] .${name}`);
    assert.equal(detail["font-size"], "11px!important");
    assert.equal(detail["line-height"], "17px!important");
  }
});
