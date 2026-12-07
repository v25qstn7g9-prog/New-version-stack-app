import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const jsx = fs.readFileSync(new URL("../src/app.jsx", import.meta.url), "utf8");
const sheets = [...html.matchAll(/<link rel="stylesheet" href="\/([^"?]+)(?:\?[^"]*)?"/g)].map((m) => m[1]);
const css = sheets.map((name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
const declarations = (selector) => Object.assign({}, ...[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((m) => m[1].trim().replace(/\s+/g, " ").split(/,\s*(?=html\b)/).includes(selector))
  .map((m) => Object.fromEntries(m[2].split(";").map((d) => d.split(/:(.*)/s)).filter((p) => p.length > 1).map(([k, v]) => [k.trim(), v.trim()]))));

test("loaded overrides retain the original body and secondary text sizes", () => {
  assert.equal(sheets.at(-1), "forma-plain.css");
  assert.equal(declarations("html.za-clean body")["font-size"], "16px");
  const secondary = declarations('html.za-clean .premium-main :is([class~="text-[8px]"],[class~="text-[9px]"],[class~="text-[10px]"],[class~="text-[11px]"],.text-xs)');
  assert.ok(Number.parseFloat(secondary["font-size"]) >= 14);
});

test("portfolio financial details and form labels stay readable after overrides", () => {
  for (const name of ["live-quote-grid", "live-quote-heading", "forma-asset-breakdown", "premium-field-label"]) {
    assert.ok(Number.parseFloat(declarations(`html.za-clean [data-forma-theme="portfolio"] .${name}`)["font-size"]) >= 14, name);
  }
});

test("portfolio inputs retain the original 17px size after overrides", () => {
  const inputs = declarations('html.za-clean [data-forma-theme="portfolio"] .premium-main :is(input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]),select,textarea)');
  assert.equal(inputs["font-size"], "17px!important");
  assert.equal(inputs["min-height"], "44px");
});

for (const name of ["PeriodStat", "DividendReport"]) {
  test(`${name} keeps inline financial figures at least 14px and helpers at their original sizes`, () => {
    const start = jsx.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    const component = jsx.slice(start, jsx.indexOf("\n}\n", start));
    for (const line of component.split("\n")) {
      const minimum = line.includes('M(["Jan"') ? 12
        : /emptyText\}|Last 12 months of dividends|by month|Holding · last 12 months/.test(line) ? 13 : 14;
      for (const [, size] of line.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)) {
        assert.ok(Number(size) >= minimum, `${name}: ${line.trim()}`);
      }
    }
  });
}
