// Z∞ Assets 外觀小幫手（從 Z∞ Training 的 clean-ui.js 移植；只管畫面，不碰資料、不呼叫 API）：
// 移除開頭的 emoji；燈號圓點（🟢🟡🔴）換成小色點。
// 畫面是 React 產生的，所以用 MutationObserver 跟著處理；AI 助手的對話內容不動。
(function () {
  var DOTS = { "🟢": "g", "🟡": "y", "🟠": "y", "🔴": "r", "⚪": "n", "⚫": "n" };
  var LEAD = /^(\s*)((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\uFE0F|\uFE0E|\u200D(?:\p{Extended_Pictographic}))*)\s*/u;
  var SKIP = ".ai-panel-h .whitespace-pre-wrap, .chat-log, textarea, script, style, svg, option, input, .cl-dot, [contenteditable]";
  function dot(c) { var i = document.createElement("i"); i.className = "cl-dot " + c; i.setAttribute("aria-hidden", "true"); return i; }
  function fixText(node) {
    var parent = node.parentElement; if (!parent || !LEAD.test(node.nodeValue) || parent.closest(SKIP)) return;
    var guard = 0;
    while (guard++ < 4) {
      var t = node.nodeValue, m = t && t.match(LEAD); if (!m) return;
      var em = m[2], base = em.replace(/[\uFE0F\uFE0E]/g, "").split("\u200D")[0];
      node.nodeValue = m[1] + t.slice(m[0].length);
      if (DOTS[base]) { var pd = node.previousSibling; if (!(pd && pd.nodeType === 1 && pd.classList && pd.classList.contains("cl-dot"))) parent.insertBefore(dot(DOTS[base]), node); }
      if (!node.nodeValue.trim() && !(node.nextSibling)) return;
    }
  }
  function walk(root) {
    if (root.nodeType === 3) { fixText(root); return; }
    if (root.nodeType !== 1 || (root.closest && root.closest(SKIP))) return;
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), list = [], n;
    while ((n = w.nextNode())) list.push(n);
    list.forEach(fixText);
  }
  var queue = [], scheduled = false;
  function flush() { scheduled = false; var q = queue; queue = []; q.forEach(walk); }
  function enqueue(n) { queue.push(n); if (!scheduled) { scheduled = true; (window.requestAnimationFrame || setTimeout)(flush); } }
  walk(document.body);
  if (typeof MutationObserver !== "undefined") new MutationObserver(function (muts) {
    muts.forEach(function (m) {
      if (m.type === "characterData") enqueue(m.target);
      else m.addedNodes.forEach(enqueue);
    });
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
})();
