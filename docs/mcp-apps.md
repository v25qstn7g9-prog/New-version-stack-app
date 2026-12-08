# MCP Apps：持股總覽互動卡

規格：MCP Apps 擴充 `io.modelcontextprotocol/ui`（2026-01-26，SEP-1865）。

- UI 資源：`ui://stock/portfolio.html`，`mimeType` 為 `text/html;profile=mcp-app`，由 `/mcp` 的 `resources/list`、`resources/read` 提供（`functions/mcp-app-portfolio.js`）。
- 掛在工具：`portfolio_live_snapshot`（`_meta.ui.resourceUri`，另附舊格式 `_meta["ui/resourceUri"]`）。
- 資料：卡片只讀主機用 `ui/notifications/tool-result` 傳進來的 `structuredContent`（沒有就讀文字 JSON），不自己連網；CSP 不開任何外部網域。
- 未實現損益＝市值 − 股數 × 均價（均價、市值皆為新台幣；美股市值由伺服器乘 USD/TWD）。只在卡片上顯示，不寫回、不改任何計算。缺報價或缺均價的持股不計入合計，並在卡片底下提示。
- 工具的文字輸出與 `structuredContent` 完全不變；不支援 MCP Apps 的主機照舊只看文字。
- 配色照 App 的 clean 主題：深色（預設）/淺色依主機 `hostContext.theme`，沒有就看 `prefers-color-scheme`。紅＝漲／賺、綠＝跌／賠，只用在損益數字。
- 主機能代呼工具（`hostCapabilities.serverTools`）時才顯示「重新整理」，按下會再呼叫一次 `portfolio_live_snapshot`（不帶 `force`）。

截圖（模擬主機）：`docs/screenshots/mcp-apps/`。
