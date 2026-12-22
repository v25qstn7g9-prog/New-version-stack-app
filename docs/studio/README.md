# 持股 · 資產總覽與交易明細

總資產和記交易放在墨綠色區塊。今日損益另列，走勢以面積和格線呈現。持股明細、交易搜尋、配息、輸入面板和問答沿用同一套字級與間距。

## 本機驗收

- 比對基準為 `main` 的 `40cbe9ba8722e60836261f7c9edfd9a0b4b6f8e7`。
- 完整測試 1,248 項通過，無失敗或略過。完成前端編譯。
- Chromium 和 Playwright WebKit 分別檢查明暗兩色，首頁寬度 320、375、390、430、1366px，各以 100% 和 150% 根字級檢查，共 40 組未出現頁面水平溢位。
- 用同一測試帳本比對總資產、今日損益與各列市值，並確認切換遮罩後隱藏金額。兩套引擎、兩種主題、前後版本共 8 組。
- 今日漲跌另驗 12 組。上漲 +2,000 為紅色，下跌 −2,000 為綠色。缺報價時以中性色顯示無法比較。走勢色與今日損益各自決定。
- 問答測試涵蓋 40 組視窗與文字比例、20 組鍵盤可用高度（280 到 490px）。檢查 Puter 揭露全文與送出鍵，中文選字期間不送出，串流中斷時保留草稿與部分回答。
- 帳本取自 `tests/fixtures/ledger-90.json` 的台股案例。主畫面另用 19 個合成的歷史測試點檢視線圖。漲跌驗證使用原有短序列。這些資料僅在瀏覽器測試中注入。

## 畫面對照

手機截圖取自 Chromium。一般視窗 390 × 844，鍵盤情境另用 320 × 510 和 320 × 280。表格內的破折號表示該情境未附該版本截圖。

| 畫面 | 改版前淺色 | 改版後淺色 | 改版前深色 | 改版後深色 |
| --- | --- | --- | --- | --- |
| 首頁 | [檢視](before-light-home.png) | [檢視](after-light-home.png) | [檢視](before-dark-home.png) | [檢視](after-dark-home.png) |
| 持股明細 | [檢視](before-light-holdings.png) | [檢視](after-light-holdings.png) | [檢視](before-dark-holdings.png) | [檢視](after-dark-holdings.png) |
| 交易紀錄 | [檢視](before-light-trades.png) | [檢視](after-light-trades.png) | [檢視](before-dark-trades.png) | [檢視](after-dark-trades.png) |
| 配息 | [檢視](before-light-dividends.png) | [檢視](after-light-dividends.png) | [檢視](before-dark-dividends.png) | [檢視](after-dark-dividends.png) |
| 記交易 | [檢視](before-light-ticket.png) | [檢視](after-light-ticket.png) | [檢視](before-dark-ticket.png) | [檢視](after-dark-ticket.png) |
| 更多 | [檢視](before-light-more.png) | [檢視](after-light-more.png) | [檢視](before-dark-more.png) | [檢視](after-dark-more.png) |
| AI 問答 | [檢視](before-light-chat.png) | [檢視](after-light-chat.png) | [檢視](before-dark-chat.png) | [檢視](after-dark-chat.png) |
| 上漲 | — | [檢視](after-light-gain.png) | — | [檢視](after-dark-gain.png) |
| 下跌 | — | [檢視](after-light-loss.png) | — | [檢視](after-dark-loss.png) |
| 報價不完整 | — | [檢視](after-light-missing.png) | — | [檢視](after-dark-missing.png) |
| 放大文字與輸入框 | — | [檢視](after-light-keyboard.png) | — | [檢視](after-dark-keyboard.png) |
| 鍵盤可用高度 280px | — | [檢視](after-light-short.png) | — | [檢視](after-dark-short.png) |

## 重現

在獨立測試工作區使用專案既有依賴，先執行下列指令。

```sh
npm test
npm run build:app && npm run build:css
```

在測試工作區以比對基準建立 /tmp/stock-before。使用 Python Playwright 執行 docs/unified/preview.py 和 docs/unified/valuation.py，再加 colors 參數執行後者。原腳本會將圖檔寫入 docs/unified。本輪使用腳本副本，將輸出改到暫存目錄，另外操作分頁截取介面。

## 複審範圍

僅使用本機合成資料。未在真機 Safari、安裝版 PWA、VoiceOver、真實軟體鍵盤或正式帳戶驗收。未改動交易引擎、教練演算法、API 路由或密鑰。待句點複審與老大核准後才合併。可獨立關閉草稿或還原此提交。
