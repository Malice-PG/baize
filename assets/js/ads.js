// BAIZE 基本頁面底部橫幅廣告。
// 全站唯一設定處：把 SLOT_ID_PENDING 換成 AdSense 多媒體廣告的數字 data-ad-slot。
// 尚未設定時不顯示、不發送廣告請求。請勿啟用自動廣告。
(() => {
  const BAIZE_AD_SLOT = "SLOT_ID_PENDING";

  const box = document.getElementById("baize-bottom-ad");
  if (!box) return;
  if (!/^\d+$/.test(BAIZE_AD_SLOT)) return;

  const ad = box.querySelector("ins.adsbygoogle");
  if (!ad || ad.hasAttribute("data-adsbygoogle-status")) return;

  ad.setAttribute("data-ad-slot", BAIZE_AD_SLOT);
  box.hidden = false;
  try {
    (window.adsbygoogle = window.adsbygoogle || []).push({});
  } catch (e) {
    box.hidden = true;
  }

  new MutationObserver(() => {
    box.hidden = ad.getAttribute("data-ad-status") === "unfilled";
  }).observe(ad, { attributes: true, attributeFilter: ["data-ad-status"] });
})();
