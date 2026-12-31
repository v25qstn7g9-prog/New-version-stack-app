import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readAppSource } from './_app-source.mjs';

const html = readAppSource();

// 休市日提醒曾在 10/05 美股改版時被拿掉；這個測試防止再次消失。
test('live quotes show a market-holiday notice (weekend / national holiday / make-up day) and pause wording', () => {
  assert.match(html, /live-status-line text-\[11px\] \$\{marketClosedNow \? "is-closed" : ""\}/);
  assert.match(html, /marketClosedNow && <span className="live-closed-note">/);
  assert.match(html, /\$\{todayClosure\?\.name \|\| "今日休市"\}・台股休市，已停止自動更新/);
  assert.match(html, /!marketClosedNow && <span>\{Date\.now\(\) - fastAt < 30000 \? \(UI_SHOW_ENGLISH \? "TW: 3s when open" : "台股開盤每 3 秒"\) : \(UI_SHOW_ENGLISH \? "TW: 15s when open" : "台股開盤每 15 秒"\)\}<\/span>/);
});
