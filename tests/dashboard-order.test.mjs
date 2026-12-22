import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readAppSource } from './_app-source.mjs';

// 總覽依序顯示市值、損益與配息、走勢、可展開的報酬明細，再接持股與大盤。
const html = readAppSource();
const dashStart = html.indexOf('function Dashboard({ totalToday');
const body = html.slice(dashStart, html.indexOf('\n}\n', dashStart));

test('dashboard follows the paid finance app order', () => {
  const order = [
    'premium-asset-hero',
    '{!mobile && portfolioMetrics}',
    '<UiLabel zh="市值走勢" />',
    '<UiLabel zh="累積報酬" inline />',
    '目標進度併入總資產 Hero',
    '<UiLabel zh="資產高點" />',
    '{!mobile && livePricePanel}',
    '<NewsCarousel',
    'title="今日趨勢雷達"',
    '<DailyClosingAiReport',
    'title="進階績效分析"',
  ].map((marker) => {
    const at = body.indexOf(marker);
    assert.ok(at >= 0, `missing ${marker}`);
    return at;
  });
  for (let i = 1; i < order.length; i++) assert.ok(order[i] > order[i - 1], `section ${i} is out of order`);
});

test('the asset curve lives inside the total-assets card, with high point and drawdown', () => {
  const heroStart = body.indexOf('premium-asset-hero');
  const hero = body.slice(heroStart, body.indexOf('{!mobile && livePricePanel}', heroStart));
  assert.match(hero, /AreaChart/);
  assert.match(hero, /<UiLabel zh="回撤" \/>/);
  assert.match(hero, /<UiLabel zh="在高點" inline \/>/, 'at a new high we say so instead of +0.00%');
  assert.equal((body.match(/AreaChart data=/g) || []).length, 1, 'only one asset chart on the page');
});

test('goal progress lives inside the total-assets hero, not the shared header or a separate card', () => {
  const hStart = html.indexOf('function Header({');
  const header = html.slice(hStart, html.indexOf('\n}\n', hStart));
  assert.doesNotMatch(header, /已達成|距目標/);
  assert.doesNotMatch(body, /<GoalProgressCard/);
  const heroStart = body.indexOf('premium-asset-hero');
  const hero = body.slice(heroStart, body.indexOf('{!mobile && livePricePanel}', heroStart));
  assert.match(hero, /已達成/);
  assert.match(hero, /距目標/);
  assert.match(hero, /預計 \$\{goalDate\} 達成/);
});

test('live quotes: market indices above holdings, holdings sorted by value with weight', () => {
  const pStart = html.indexOf('function LivePricePanel(');
  const panel = html.slice(pStart, html.indexOf('\nfunction ', pStart + 10));
  const markets = panel.indexOf('<Panel title="市場指數">');
  const index = panel.indexOf('{hasMarketIndex ? (');
  const futures = panel.indexOf('<HoldingsTxQuotes />');
  const holdings = panel.indexOf('<Panel title="我的持股">');
  assert.ok(markets >= 0 && index > markets && futures > index && holdings > futures);
  assert.equal((panel.match(/<HoldingsTxQuotes \/>/g) || []).length, 1);
  assert.ok(panel.indexOf("data-holdings-benchmark") > holdings);
  assert.ok(panel.indexOf("data-holdings-benchmark") < panel.indexOf('className="live-quote-list"'));
  assert.match(panel, /\[\.\.\.rows\]\.sort\(\(x, y\) => y\.value - x\.value\)\.map/);
  assert.match(panel, /Math\.round\(\(r\.value \/ totalValue\) \* 100\)/);
});

test('new labels have English translations', () => {
  for (const zh of ['回撤', '在高點', '目標進度', '累積報酬', '佔比']) assert.match(html, new RegExp(`"${zh}": "`));
});

test('market indices precede holdings on both mobile and desktop without duplicate panels', () => {
  const panel = html.slice(html.indexOf('function LivePricePanel('), html.indexOf('function mergeUsQuoteSnapshot'));
  const holdings = panel.indexOf('<Panel title="我的持股">');
  const market = panel.indexOf('{marketPanel}');
  assert.ok(market >= 0 && market < holdings);
  assert.equal((panel.match(/\{marketPanel\}/g) || []).length, 1);
  assert.doesNotMatch(panel, /\{!?mobile && marketPanel\}/);
});

test('the trend stroke and today’s signed change use independent colors', () => {
  assert.match(body, /const trendColor = mobile \? "var\(--fu-primary\)"/);
  assert.match(body, /dataKey="total" stroke=\{trendColor\}/);
  assert.match(body, /data-ledger-change="comparable"\s+style=\{\{ color: changeColor/);
  assert.match(body, /data-ledger-change="not-comparable"\s+style=\{\{ color: "var\(--fu-muted\)"/);
});
