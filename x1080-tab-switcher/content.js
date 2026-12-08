// x1080 分頁切換：內容腳本
// 油猴腳本無法切換分頁，所以由它在網頁上發出事件，這裡收到後轉給背景程式處理。
// 油猴腳本與擴充功能跑在不同的執行環境，但共用同一份 DOM，所以用 DOM 事件與屬性溝通。

(function () {
    'use strict';

    // 標記「擴充功能已安裝」，油猴腳本看到這個屬性才會要求切換分頁，沒裝就維持原本行為
    document.documentElement.setAttribute('data-x1080-tab-switcher', chrome.runtime.getManifest().version);

    function relay(action) {
        try {
            chrome.runtime.sendMessage({ action }).catch(() => { /* 背景程式沒回應就算了 */ });
        } catch (e) {
            // 擴充功能被重新載入後，舊分頁裡的這段程式會失效；重新整理分頁即可恢復
        }
    }

    // 切換到右邊的分頁
    document.addEventListener('x1080-tab-switcher:next', () => relay('next'));
    // 回到發出事件的這個分頁（例如點了「傳送失敗」通知）
    document.addEventListener('x1080-tab-switcher:focus', () => relay('focus'));

    // 瀏覽器啟動時由背景程式開的分頁（網址帶 x1080_startup=1）。
    // 網站換頁可能把網址參數拿掉，所以先記在 <html> 屬性上給油猴腳本判斷
    const isStartupTab = /[?&]x1080_startup=1(&|$)/.test(location.search);
    if (isStartupTab) document.documentElement.setAttribute('data-x1080-startup', '1');
    // 關閉這個啟動分頁；只有啟動分頁自己發出的要求才轉送，一般分頁不會被關掉
    document.addEventListener('x1080-tab-switcher:closeStartup', () => {
        if (isStartupTab) relay('closeStartup');
    });
})();
