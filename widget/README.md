# iPhone 今天視圖｜持股與訓練

下載 [preview.html](preview.html) 後用瀏覽器開啟，可離線查看淺色、深色及離線範例。示意圖使用虛構數字。實際小工具由 Scriptable 原生 Stack 和 Text 繪製。

## 安裝

1. 在 iPhone 的 App Store 安裝 Scriptable。按「＋」建立腳本，命名為「持股與訓練」，貼上 [today-widget.js](today-widget.js) 的完整內容並儲存。
2. 確認兩個服務都已提供 `/api/widget-summary`。**每個服務的 `WIDGET_READ_TOKEN` 都必須是全新的隨機值，兩者互異，也不能與任何其他金鑰相同。** 持股服務對應 `widget_holdings_token`，Atlas 訓練服務對應 `widget_atlas_token`。請勿將實際值寫進腳本、提交到 Git 或印到日誌。
3. 在 Scriptable 另建一個臨時腳本，貼上以下程式並在 App 內執行一次。在兩個安全輸入欄依序輸入對應服務的讀取金鑰，按「儲存」寫入 Keychain。重新執行會覆寫這兩個項目。完成後可刪除臨時腳本。

   ```javascript
   const form = new Alert();
   form.title = "設定今天視圖";
   form.addSecureTextField("持股");
   form.addSecureTextField("Atlas 訓練");
   form.addAction("儲存");
   form.addCancelAction("取消");
   if (await form.presentAlert() === 0) {
     const h = form.textFieldValue(0).trim();
     const a = form.textFieldValue(1).trim();
     if (!h || !a || h === a) throw new Error("請輸入兩組不同的金鑰");
     Keychain.set("widget_holdings_token", h);
     Keychain.set("widget_atlas_token", a);
   }
   Script.complete();
   ```

4. 在 App 內執行「持股與訓練」檢查中尺寸預覽。在主畫面第一頁向右滑到「今天視圖」，長按空白處，按「編輯」→「加入小工具」（部分版本為「＋」），搜尋 Scriptable，選中尺寸並加入。
5. 長按小工具，選「編輯小工具」，將 Script 設為「持股與訓練」。點一下小工具可開啟持股網站。市值會完整顯示，若允許鎖定畫面使用今天視圖，旁人也可能看到金額。

## 版面與資料

- 外距上 12、左右 14、下 10 pt。左欄寬 148 pt，小螢幕為 132 pt。中間以 1 pt 直線分隔，兩側留 10、12 pt。標籤 12 pt，隔 3 pt 放主數字，再隔 8 pt 放今日資訊。市值 20 pt、恢復分數 26 pt、漲跌金額 14 pt、百分比與單行訓練標題 16 pt、頁尾 11 pt。長字串會縮小，過長的標題可能截斷。
- 淺色／深色背景為 `#FAFBFF`／`#151924`，主文字為 `#162139`／`#F4F6FF`。上漲紅 `#C52C3D`／`#FF808A`，下跌綠 `#08764C`／`#57DAA4`，平盤沿用主文字色。恢復分數用紫色，警示用琥珀色。
- 持股端點的 `totalAssets` 須只加總有報價的持股，不含現金。小工具直接使用此數字。`quoteStatus` 為 `partial` 時，市值改用 16 pt，旁列 10 pt「部分報價」。恢復分數非當日時附月日，訓練卡未就緒時顯示「今日安排待確認」。
- 兩側各自讀取，逾時 15 秒。全部報價失敗（503）、驗證失敗或斷線時，受影響的一側沿用 Scriptable 本機文件 `widget-last-good.json` 的上次成功內容，頁尾標「持股舊資料」或「訓練舊資料」。沒有快取時顯示「—」和原因。快取含財務與訓練資料，切換帳號時請一併清除。
- 「更新」優先顯示本次持股報價時間，否則顯示任一側最近成功更新的時間。兩側都沒有紀錄時顯示「更新 —」。腳本請求約 15 分鐘後刷新，實際排程由 iOS 決定。
