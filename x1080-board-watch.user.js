// ==UserScript==
// @name         [x1080] 瀏覽｜板塊新文章通知
// @namespace    https://github.com/kulaLin/x1080
// @version      1.6.0
// @description  檢查關注的 1080xin 板塊，有新文章就用 Telegram 與桌面通知提醒。每台電腦可選「即時通知」（每 10 分鐘，需保留一個 1080xin 分頁開著）或「開啟時摘要」（瀏覽器啟動時檢查一次，只送數量；需 x1080-tab-switcher v1.1）；跳出 Cloudflare 真人驗證時會立即提醒你親自打開網站
// @match        *://1080xin.com/*
// @match        *://*.1080xin.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @grant        GM_openInTab
// @grant        unsafeWindow
// @connect      api.telegram.org
// @connect      1080xin.com
// @homepageURL  https://github.com/kulaLin/x1080
// @updateURL    https://raw.githubusercontent.com/kulaLin/x1080/main/x1080-board-watch.user.js
// @downloadURL  https://raw.githubusercontent.com/kulaLin/x1080/main/x1080-board-watch.user.js
// ==/UserScript==

(function () {
    'use strict';

    // ===== 設定 ============================================================
    // ★ 關注的板塊：name 是通知上顯示的名稱，url 是板塊網址（可帶 category_id 篩選分類）
    const BOARDS = [
        { name: '高清有碼', url: '/boards/2SeUSjSuXYiPAfTkWMNc9T' },
        { name: '外挂字幕', url: '/boards/0YB5HUwgTlLJnll5PR3Sxz' },
        { name: '亞洲SM', url: '/boards/5Vq0rCx89xT1rMiJ6ZAw42' },
        { name: 'LTX無碼破解BT區', url: '/boards/1xkjWeK81SqdZnAwF0lg35' },
    ];
    // ★ 即時通知預設幾分鐘檢查一次（建議 10 以上，對網站比較友善）
    const CHECK_INTERVAL_MIN = 10;
    // 每台電腦可在 Tampermonkey 選單「設定檢查間隔」另外設定（存在本機，自動更新不會蓋掉）；最短幾分鐘
    const MIN_INTERVAL_MIN = 3;
    // ★ 通知方式
    const NOTIFY_TELEGRAM = true;
    const NOTIFY_DESKTOP = true;
    // ★ Telegram 訊息是否列出文章標題（false = 只通知「某板塊有 N 篇新文章」，手機鎖定畫面比較不會露出標題）
    const TELEGRAM_SHOW_TITLES = true;
    // ★ Telegram 每個板塊最多列出幾篇標題（0 = 全部列出）；新文章很多時只列最新的幾篇，其餘附板塊連結，避免洗版
    const TELEGRAM_MAX_TITLES = 30;
    // ★ 每個板塊之間間隔幾毫秒再讀下一個
    const GAP_BETWEEN_BOARDS_MS = 3000;
    // ★ 新文章超過一頁時，最多往後讀到第幾頁（每頁 20 篇；電腦睡眠、Chrome 關閉或被網站驗證擋住一段時間後才會用到）
    const MAX_PAGES_PER_CHECK = 30;
    // ★ 同一板塊讀下一頁之前間隔幾毫秒
    const GAP_BETWEEN_PAGES_MS = 2000;
    // 每個板塊最多記住幾篇已看過的文章（要大於 MAX_PAGES_PER_CHECK × 20）
    const MAX_SEEN_PER_BOARD = 1000;
    // ★ 「開啟時摘要」模式（Tampermonkey 選單切換，每台電腦各自設定）：瀏覽器一直開著時，最多每幾小時再送一次摘要
    const DIGEST_EVERY_HOURS = 24;
    // ★ 瀏覽器啟動時開的檢查分頁（x1080-tab-switcher v1.1 開的）：距離上次成功檢查不到幾分鐘就不再檢查，直接關閉
    const STARTUP_MIN_GAP_MIN = 30;
    // ★ 跳出 Cloudflare 真人驗證時會立即提醒；還沒通過的話，每幾小時再提醒一次
    const CHALLENGE_REMIND_HOURS = 3;
    // 讀到頁面卻沒有文章列表（網站暫時異常、維護、部署中…）時，等幾毫秒再重讀一次
    const EMPTY_RETRY_MS = 20000;
    // 同一板塊連續幾次檢查都讀不到列表才發警告（偶發一次不吵你）
    const EMPTY_ALERT_AFTER = 2;

    // ===== 內部狀態鍵值 =====================================================
    const K_LAST_CHECK = 'lastCheckAt';
    const K_LOCK = 'checkLock';
    const K_PAUSED = 'paused';
    const K_TG_TOKEN = 'telegramToken';
    const K_TG_CHAT = 'telegramChatId';
    const K_LAST_RESULT = 'lastResult';
    const K_LAST_WARN = 'lastWarnAt';
    const K_LAST_OK = 'lastOkAt';          // 上次至少一個板塊讀取成功的時間
    const K_MODE = 'mode';                 // 'realtime'（預設）或 'digest'
    const K_LAST_DIGEST = 'lastDigestAt';
    const K_INTERVAL = 'checkIntervalMin'; // 本機設定的檢查間隔（分鐘），沒設定就用 CHECK_INTERVAL_MIN
    const K_CHALLENGE = 'challenge';       // 卡在 Cloudflare 真人驗證：{ since, notifiedAt }
    const K_EMPTY_STREAK = 'emptyStreak';  // 各板塊連續讀不到列表的次數：{ 板塊名稱: 次數 }
    const seenKey = board => 'seen:' + board.url;

    const TAB_ID = Math.random().toString(36).slice(2);
    const TICK_MS = 60 * 1000;
    const LOCK_MS = 3 * 60 * 1000;
    const WARN_EVERY_MS = 6 * 60 * 60 * 1000;

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const now = () => Date.now();

    const MODE_REALTIME = 'realtime';
    const MODE_DIGEST = 'digest';
    const isDigestMode = () => GM_getValue(K_MODE, MODE_REALTIME) === MODE_DIGEST;
    // 即時通知的檢查間隔：選單設定的值優先，否則用 CHECK_INTERVAL_MIN
    function intervalMin() {
        const v = Number(GM_getValue(K_INTERVAL, 0));
        return Number.isFinite(v) && v >= MIN_INTERVAL_MIN ? v : CHECK_INTERVAL_MIN;
    }
    const modeLabel = m => (m === MODE_DIGEST ? '開啟時摘要' : `即時通知（每 ${intervalMin()} 分鐘）`);
    // x1080-tab-switcher v1.1 在瀏覽器啟動時開的分頁：網址帶 x1080_startup=1。
    // 網站換頁可能把網址參數拿掉，擴充功能會先在 <html> 記上 data-x1080-startup
    const IS_STARTUP_TAB = /[?&]x1080_startup=1(&|$)/.test(location.search) ||
        document.documentElement.getAttribute('data-x1080-startup') === '1';
    // Cloudflare 驗證頁的特徵（一般網頁不會有，v1.0.1 起已用來判斷讀取是否被擋）
    const CHALLENGE_RE = /cf-chl|_cf_chl_opt|Just a moment/i;
    // 兩台電腦送到同一個 Telegram，訊息裡註明是哪一台
    function deviceLabel() {
        const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
        if (/mac/i.test(p)) return 'Mac';
        if (/win/i.test(p)) return 'Windows';
        return p || '這台電腦';
    }
    // 目前這個分頁本身是不是 Cloudflare 驗證頁（腳本也會在驗證頁上執行）
    function isChallengePage() {
        try {
            if (typeof unsafeWindow !== 'undefined' && unsafeWindow._cf_chl_opt) return true;
        } catch (e) { /* ignore */ }
        return !document.querySelector('.nav-tab-link') &&
            CHALLENGE_RE.test(document.documentElement.innerHTML.slice(0, 100000));
    }
    const fmtTime = t => new Date(t).toLocaleString('zh-TW', {
        hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });

    // ===== 讀取板塊 ========================================================
    // v1.0 直接在腳本環境呼叫 fetch，實測全部被網站擋下（HTTP 403）：腳本環境發出的請求
    // 不會被當成網頁本身的請求，登入狀態與網站驗證的 cookie 沒有帶上。
    // 改為依序嘗試：① 借用網頁本身的 fetch（與瀏覽網頁時的請求相同）② Tampermonkey 的 GM_xmlhttpRequest
    // ③ 在隱藏的 iframe 載入板塊頁再讀取（等同正常開啟網頁，最穩但最耗資源，只在前兩種都失敗時使用）
    let lastMethod = '';

    function pageFetchText(url) {
        const w = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        return w.fetch(url, { credentials: 'include' })
            .then(async r => {
                const text = await r.text();
                return { status: r.status, text, challenge: r.headers.get('cf-mitigated') === 'challenge' || CHALLENGE_RE.test(text) };
            });
    }

    function gmFetchText(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: location.origin + url,
                anonymous: false,
                timeout: 20000,
                onload: r => resolve({
                    status: r.status,
                    text: r.responseText,
                    challenge: /cf-mitigated:\s*challenge/i.test(r.responseHeaders || '') || CHALLENGE_RE.test(r.responseText || '')
                }),
                onerror: () => reject(new Error('GM 請求失敗')),
                ontimeout: () => reject(new Error('GM 請求逾時'))
            });
        });
    }

    function iframeFetchText(url) {
        return new Promise((resolve, reject) => {
            const f = document.createElement('iframe');
            f.setAttribute('aria-hidden', 'true');
            f.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;border:0;';
            let timer = null;
            const finish = fn => {
                clearTimeout(timer);
                setTimeout(() => f.remove(), 0);
                fn();
            };
            timer = setTimeout(() => finish(() => reject(new Error('逾時'))), 30000);
            f.onload = () => {
                try {
                    const doc = f.contentDocument;
                    const html = doc && doc.documentElement ? doc.documentElement.outerHTML : '';
                    finish(() => resolve({ status: html ? 200 : 0, text: html, challenge: CHALLENGE_RE.test(html) }));
                } catch (e) {
                    finish(() => reject(new Error('無法讀取')));
                }
            };
            f.src = url;
            document.body.appendChild(f);
        });
    }

    const isBlocked = r => r.status !== 200 || r.challenge;

    async function getBoardHtml(url) {
        const tried = [];
        let challenge = false;
        for (const [name, fn] of [['網頁 fetch', pageFetchText], ['GM_xmlhttpRequest', gmFetchText], ['iframe', iframeFetchText]]) {
            try {
                const r = await fn(url);
                if (!isBlocked(r)) {
                    lastMethod = name;
                    return r.text;
                }
                if (r.challenge) challenge = true;
                tried.push(`${name} HTTP ${r.status}${r.challenge ? ' 驗證頁' : ''}`);
            } catch (e) {
                tried.push(`${name} ${e.message}`);
            }
        }
        const err = challenge
            ? new Error(`網站跳出 Cloudflare 真人驗證（${tried.join('；')}）`)
            : new Error(`讀取失敗（${tried.join('；')}），可能需要在瀏覽器重新登入或通過網站驗證`);
        err.needsAttention = true;
        err.challenge = challenge;
        throw err;
    }

    // 列表畫面上沒有發文時間，但板塊頁內嵌的頁面資料（Next.js）每篇文章都有 published_at（UTC）。
    // 資料裡每篇文章是 {"id":"…","title":"…",…,"published_at":"…",…}，引號可能被跳脫成 \"，
    // 所以每個 published_at 對應到它前面最近的一個 {"id":"…"}。格式變了就找不到，通知照舊、只是不分日期
    function extractPublishedAt(html) {
        const map = {};
        const starts = [];
        const idRe = /\{\\?"id\\?":\\?"([0-9A-Za-z]{22})\\?"/g;
        let m;
        while ((m = idRe.exec(html))) starts.push({ pos: m.index, id: m[1] });
        const pubRe = /\\?"published_at\\?":\\?"(\d{4}-\d\d-\d\dT[0-9:.]+(?:Z|[+-]\d\d:?\d\d)?)\\?"/g;
        let j = 0;
        while ((m = pubRe.exec(html))) {
            while (j + 1 < starts.length && starts[j + 1].pos < m.index) j++;
            if (starts[j] && starts[j].pos < m.index && !(starts[j].id in map)) map[starts[j].id] = m[1];
        }
        return map;
    }

    // 板塊分頁網址：第 1 頁是板塊網址本身，之後加 page=N
    function pageUrl(board, page) {
        if (page <= 1) return board.url;
        return board.url + (board.url.includes('?') ? '&' : '?') + 'page=' + page;
    }

    // 讀取板塊某一頁。第 1 頁最上面有全站置頂（.is-sticky，約 3 篇），之後每頁 20 篇，新的在上面
    async function fetchPage(board, page) {
        const html = await getBoardHtml(pageUrl(board, page));
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const publishedAt = extractPublishedAt(html);
        const items = [];
        const seenIds = new Set();
        doc.querySelectorAll('.thread-line').forEach(row => {
            const a = row.querySelector('a.resource-title[href^="/resources/"]');
            if (!a) return;
            const id = a.getAttribute('href').split('?')[0].split('/')[2];
            if (!id || seenIds.has(id)) return;
            seenIds.add(id);
            const cat = row.querySelector('.topic-category');
            items.push({
                id,
                title: a.textContent.trim(),
                category: cat ? cat.textContent.trim() : '',
                url: location.origin + '/resources/' + id,
                publishedAt: publishedAt[id] || '',
                sticky: !!row.querySelector('.is-sticky')
            });
        });
        if (!items.length) items.diag = describePage(doc, html);
        return items;
    }

    // 讀不到列表時，描述當時讀到的頁面，放進警告裡方便判斷原因
    function describePage(doc, html) {
        const title = (doc.title || '').trim().slice(0, 40) || '無標題';
        const root = doc.querySelector('main') || doc.body;
        const text = root ? root.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
        const hints = [];
        if (doc.querySelector('input[type="password"]')) hints.push('看起來是登入頁');
        if (!doc.querySelector('.nav-tab-link')) hints.push('不是一般的論壇頁面');
        return `頁面標題「${title}」` + (text ? `，開頭「${text}」` : '') +
            `，大小 ${html.length < 1024 ? '不到 1' : Math.round(html.length / 1024)} KB，讀取方式：${lastMethod}` +
            (hints.length ? `，${hints.join('、')}` : '');
    }

    // 執行時間較長（往後讀很多頁）時延長鎖定，避免其他分頁同時開始檢查
    function renewLock() {
        const held = GM_getValue(K_LOCK, null);
        if (held && held.owner === TAB_ID) GM_setValue(K_LOCK, { owner: TAB_ID, until: now() + LOCK_MS });
    }

    async function checkBoard(board) {
        let first = await fetchPage(board, 1);
        if (!first.length) {
            // 網站偶爾會暫時回一個沒有列表的頁面（異常、維護、部署中）：等一下再讀一次
            renewLock();
            await sleep(EMPTY_RETRY_MS);
            renewLock();
            first = await fetchPage(board, 1);
        }
        if (!first.length) {
            const err = new Error(`讀到頁面但找不到文章列表（${first.diag || '沒有細節'}）`);
            err.needsAttention = true;
            err.emptyList = true;
            throw err;
        }
        const stored = GM_getValue(seenKey(board), null);

        // 第一次檢查：只記錄現有文章，不通知
        if (!Array.isArray(stored)) {
            GM_setValue(seenKey(board), first.map(i => i.id).slice(0, MAX_SEEN_PER_BOARD));
            return { board, fresh: [], firstRun: true, pages: 1 };
        }

        const seen = new Set(stored);
        const fetched = [];     // 這次讀到的所有文章 id（含置頂），依頁面順序
        const fresh = [];       // 新文章，新的在前
        const freshIds = new Set();
        const take = items => items.forEach(i => {
            fetched.push(i.id);
            if (i.sticky || seen.has(i.id) || freshIds.has(i.id)) return;
            freshIds.add(i.id);
            fresh.push(i);
        });
        // 這一頁最下面一篇（不算置頂）也沒看過，代表下一頁可能還有新文章
        // 置頂文章不算：第 1 頁永遠有已看過的置頂，v1.0 因此在第 1 頁全是新文章時也不會往後讀
        const bottomIsNew = items => {
            const normal = items.filter(i => !i.sticky);
            return normal.length > 0 && !seen.has(normal[normal.length - 1].id);
        };

        take(first);
        let items = first;
        let page = 1;
        let capped = false;     // 讀到 MAX_PAGES_PER_CHECK 還沒接上已看過的文章
        let pageError = '';     // 往後讀時某一頁讀取失敗
        let challenge = false;  // 往後讀時被 Cloudflare 真人驗證擋下
        while (bottomIsNew(items)) {
            if (page >= MAX_PAGES_PER_CHECK) {
                capped = true;
                break;
            }
            renewLock();
            await sleep(GAP_BETWEEN_PAGES_MS);
            page++;
            try {
                items = await fetchPage(board, page);
            } catch (e) {
                pageError = `第 ${page} 頁讀取失敗（${e.message}）`;
                challenge = !!e.challenge;
                page--;
                break;
            }
            if (!items.length) break; // 已經是最後一頁
            take(items);
        }

        // 寫入前重讀一次，降低多分頁同時檢查造成重複通知
        const latest = GM_getValue(seenKey(board), stored);
        const latestSet = new Set(latest);
        const notified = fresh.filter(i => !latestSet.has(i.id));
        // 這次讀到的文章（含置頂）一律放到清單最前面：置頂文章不會因為清單滿了被擠掉而重複通知
        GM_setValue(seenKey(board), [...new Set([...fetched, ...latest])].slice(0, MAX_SEEN_PER_BOARD));
        return { board, fresh: notified, firstRun: false, pages: page, capped, pageError, challenge };
    }

    // ===== 通知 ============================================================
    function escapeHtml(s) {
        return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    }

    function telegramSend(text) {
        const token = GM_getValue(K_TG_TOKEN, '');
        const chatId = GM_getValue(K_TG_CHAT, '');
        if (!token || !chatId) return Promise.reject(new Error('尚未設定 Telegram（Tampermonkey 選單 → 設定 Telegram）'));
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: `https://api.telegram.org/bot${token}/sendMessage`,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({
                    chat_id: chatId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true
                }),
                timeout: 20000,
                onload(res) {
                    let json = null;
                    try { json = JSON.parse(res.responseText); } catch (e) { /* ignore */ }
                    if (res.status === 200 && json && json.ok) return resolve();
                    reject(new Error('Telegram 傳送失敗：' + ((json && json.description) || 'HTTP ' + res.status)));
                },
                onerror() { reject(new Error('無法連線到 Telegram')); },
                ontimeout() { reject(new Error('Telegram 連線逾時')); }
            });
        });
    }

    // Telegram 單則訊息上限 4096 字，超過就分段
    // 分段時，新的一則如果從文章或日期開始，先補上板塊與日期標題（續），手機上才看得出是哪個板塊、哪一天
    async function telegramSendLong(lines) {
        let buf = '';
        let boardHead = '';
        let dateHead = '';
        for (const line of lines) {
            if (line.startsWith('<b>[')) { boardHead = line; dateHead = ''; }
            else if (line.startsWith('📅')) dateHead = line;
            if (buf && (buf + '\n' + line).length > 3800) {
                await telegramSend(buf);
                const cont = [];
                if (line.startsWith('• ') || line.startsWith('📅')) {
                    if (boardHead) cont.push(boardHead + '（續）');
                    if (line.startsWith('• ') && dateHead) cont.push(dateHead + '（續）');
                }
                buf = [...cont, line].join('\n');
            } else {
                buf = buf ? buf + '\n' + line : line;
            }
        }
        if (buf) await telegramSend(buf);
    }

    // ===== 發文日期（台灣時間，依瀏覽器時區）================================
    const WEEKDAYS = '日一二三四五六';
    function dateKey(iso) {
        const d = iso ? new Date(iso) : null;
        if (!d || isNaN(d)) return '';
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    function dateLabel(key) {
        if (!key) return '日期不明';
        const [y, mo, da] = key.split('-').map(Number);
        const day = new Date(y, mo - 1, da);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const diff = Math.round((today - day) / 86400000);
        const rel = diff === 0 ? ' 今天' : diff === 1 ? ' 昨天' : '';
        return `${y !== today.getFullYear() ? y + '/' : ''}${mo}/${String(da).padStart(2, '0')}（${WEEKDAYS[day.getDay()]}）${rel}`;
    }
    // 依發文時間由舊到新排序（沒有時間的放最後，其餘維持原順序）
    function byPublished(list) {
        const t = i => (i.publishedAt ? Date.parse(i.publishedAt) : Infinity);
        return [...list].sort((a, b) => t(a) - t(b));
    }

    function desktopNotify(title, text, url) {
        GM_notification({
            title,
            text,
            timeout: 15000,
            onclick: () => { if (url) GM_openInTab(url, { active: true }); }
        });
    }

    // 新文章沒有全部讀到時的說明
    function incompleteNote(r) {
        if (r.capped) return `已讀到第 ${r.pages} 頁上限，更早的可能還有`;
        if (r.pageError) return `${r.pageError}，更早的可能還有`;
        return '';
    }

    async function notifyFresh(results) {
        const withNew = results.filter(r => r.fresh && r.fresh.length);
        if (!withNew.length) return;

        if (NOTIFY_DESKTOP) {
            withNew.forEach(r => {
                // 由舊到新（板塊列表是新的在上面）
                const list = [...r.fresh].reverse();
                const note = incompleteNote(r);
                if (list.length <= 3 && !note) {
                    list.forEach(i => desktopNotify(`[${r.board.name}] 新文章`, i.title, i.url));
                } else {
                    desktopNotify(
                        `[${r.board.name}] ${list.length} 篇新文章` + (r.pages > 1 ? `（${r.pages} 頁）` : ''),
                        (note ? note + '\n' : '') + list.slice(-3).map(i => i.title).join('\n') + (list.length > 3 ? '\n…' : ''),
                        location.origin + r.board.url
                    );
                }
            });
        }

        if (NOTIFY_TELEGRAM) {
            const lines = [];
            withNew.forEach(r => {
                const list = [...r.fresh].reverse();
                const boardLink = `<a href="${escapeHtml(location.origin + r.board.url)}">開啟板塊</a>`;
                const note = incompleteNote(r);
                lines.push(`<b>[${escapeHtml(r.board.name)}] ${list.length} 篇新文章</b>` +
                    (r.pages > 1 ? `（${r.pages} 頁）` : ''));
                if (note) lines.push('⚠️ ' + escapeHtml(note));
                if (TELEGRAM_SHOW_TITLES) {
                    const sorted = byPublished(list);
                    const shown = TELEGRAM_MAX_TITLES > 0 ? sorted.slice(-TELEGRAM_MAX_TITLES) : sorted;
                    if (shown.length < list.length) {
                        lines.push(`（只列最新 ${shown.length} 篇，另有 ${list.length - shown.length} 篇較舊的：${boardLink}）`);
                    }
                    // 依發文日期分組，每換一天加一行日期（完全抓不到日期時維持原本不分組）
                    const dated = shown.some(i => i.publishedAt);
                    let lastKey = null;
                    shown.forEach(i => {
                        const key = dateKey(i.publishedAt);
                        if (dated && key !== lastKey) {
                            lines.push(`📅 ${dateLabel(key)}`);
                            lastKey = key;
                        }
                        lines.push(`• <a href="${escapeHtml(i.url)}">${escapeHtml(i.title)}</a>`);
                    });
                } else {
                    lines.push(boardLink);
                }
                lines.push('');
            });
            try {
                await telegramSendLong(lines);
            } catch (e) {
                console.warn('[board-watch]', e.message);
                if (NOTIFY_DESKTOP) desktopNotify('板塊新文章通知', e.message);
            }
        }
    }

    // 「開啟時摘要」：只送各板塊新文章數量（標題由即時通知的電腦負責），沒有新文章也送，當作有檢查過的確認
    async function notifyDigest(results, errors, prevOkAt) {
        const rows = results.map(r => {
            if (r.firstRun) return { r, n: 0, plus: false, text: '首次記錄，下次開始計算' };
            const n = r.fresh.length;
            const plus = !!(r.capped || r.pageError);
            return { r, n, plus, text: n ? `${n}${plus ? '+' : ''} 篇` + (r.pages > 1 ? `（${r.pages} 頁）` : '') : '沒有新文章' };
        });
        const total = rows.reduce((sum, x) => sum + x.n, 0);
        const anyPlus = rows.some(x => x.plus);
        const totalText = `${total}${anyPlus ? '+' : ''}`;
        // 整個板塊讀取失敗的才另外列出；只有某一頁失敗的已用「+」表示
        const okNames = new Set(results.map(r => r.board.name));
        const failed = errors.filter(e => !okNames.has(e.split('：')[0]));

        if (NOTIFY_DESKTOP) {
            const top = rows.find(x => x.n);
            desktopNotify(
                `1080xin 摘要：${totalText} 篇新文章`,
                rows.map(x => `${x.r.board.name}：${x.text}`).concat(failed.map(e => '⚠️ ' + e)).join('\n'),
                location.origin + (top ? top.r.board.url : '/')
            );
        }

        if (NOTIFY_TELEGRAM) {
            const lines = [
                `<b>📋 1080xin 摘要：${totalText} 篇新文章</b>`,
                `上次檢查：${prevOkAt ? fmtTime(prevOkAt) : '—'}`,
                ''
            ];
            rows.forEach(x => lines.push(
                `• <a href="${escapeHtml(location.origin + x.r.board.url)}">${escapeHtml(x.r.board.name)}</a>：${escapeHtml(x.text)}`));
            failed.forEach(e => lines.push('⚠️ ' + escapeHtml(e)));
            if (anyPlus) lines.push('', `「+」表示超過 ${MAX_PAGES_PER_CHECK} 頁或有一頁讀取失敗，實際更多`);
            try {
                await telegramSendLong(lines);
            } catch (e) {
                console.warn('[board-watch]', e.message);
                if (NOTIFY_DESKTOP) desktopNotify('板塊新文章通知', e.message);
            }
        }
    }

    // ===== Cloudflare 真人驗證 =================================================
    // 腳本不會（也不該）自己通過驗證，只能請你親自打開網站點一下。第一次偵測到立即提醒，
    // 還沒通過的話每 CHALLENGE_REMIND_HOURS 小時再提醒；通過後下一次檢查成功時通知已恢復
    function openSiteForChallenge() {
        // 這個分頁本身就是驗證頁（例如瀏覽器啟動時開的分頁）：切到它；否則開新分頁
        if (isChallengePage() && document.documentElement.hasAttribute('data-x1080-tab-switcher')) {
            document.dispatchEvent(new CustomEvent('x1080-tab-switcher:focus'));
        } else {
            GM_openInTab(location.origin + '/', { active: true });
        }
    }

    async function onChallenge() {
        const st = GM_getValue(K_CHALLENGE, null);
        if (st && now() - st.notifiedAt < CHALLENGE_REMIND_HOURS * 3600 * 1000) return;
        const since = st ? st.since : now();
        GM_setValue(K_CHALLENGE, { since, notifiedAt: now() });

        const dev = deviceLabel();
        const site = location.origin + '/';
        const waited = st ? `（已暫停約 ${Math.max(1, Math.round((now() - since) / 3600000))} 小時）` : '';
        if (NOTIFY_DESKTOP) {
            GM_notification({
                title: `1080xin 需要真人驗證${waited}`,
                text: '板塊監控暫停中。請親自打開網站，點一下「驗證您是人類」，通過後會自動恢復。點這則通知開啟網站。',
                onclick: openSiteForChallenge
            });
        }
        if (NOTIFY_TELEGRAM) {
            try {
                await telegramSend(
                    `⚠️ <b>1080xin 跳出 Cloudflare 真人驗證</b>${waited}\n` +
                    `${dev} 上的板塊監控暫停中。請親自在 ${dev} 的瀏覽器打開網站，點一下「驗證您是人類」：` +
                    `<a href="${escapeHtml(site)}">開啟 1080xin</a>\n` +
                    `通過後會自動恢復，恢復時會再通知你。`);
            } catch (e) { /* ignore */ }
        }
        // 瀏覽器啟動時開的分頁正停在驗證頁：直接切到前面，讓你在這個分頁點驗證
        if (IS_STARTUP_TAB && isChallengePage() && document.documentElement.hasAttribute('data-x1080-tab-switcher')) {
            document.dispatchEvent(new CustomEvent('x1080-tab-switcher:focus'));
        }
    }

    async function onChallengeCleared() {
        const st = GM_getValue(K_CHALLENGE, null);
        if (!st) return;
        GM_setValue(K_CHALLENGE, null);
        const mins = Math.max(1, Math.round((now() - st.since) / 60000));
        const dur = mins < 60 ? `${mins} 分鐘` : `${Math.round(mins / 6) / 10} 小時`;
        const msg = `${deviceLabel()} 的板塊監控已恢復（暫停約 ${dur}）`;
        if (NOTIFY_DESKTOP) desktopNotify('1080xin 驗證已通過', msg);
        if (NOTIFY_TELEGRAM) {
            try { await telegramSend('✅ <b>1080xin 驗證已通過</b>\n' + escapeHtml(msg)); } catch (e) { /* ignore */ }
        }
    }

    // 讀取失敗等需要處理的狀況，每 6 小時最多提醒一次
    async function warnOnce(msg) {
        if (now() - GM_getValue(K_LAST_WARN, 0) < WARN_EVERY_MS) return;
        GM_setValue(K_LAST_WARN, now());
        if (NOTIFY_DESKTOP) desktopNotify('板塊新文章通知：需要處理', msg);
        if (NOTIFY_TELEGRAM) {
            try { await telegramSend(`⚠️ 板塊新文章通知（${deviceLabel()}）：` + escapeHtml(msg)); } catch (e) { /* ignore */ }
        }
    }

    // 各板塊連續讀不到列表的次數：成功就歸零，回傳更新後的次數
    function bumpEmptyStreak(name, failed) {
        const streak = GM_getValue(K_EMPTY_STREAK, {}) || {};
        streak[name] = failed ? (streak[name] || 0) + 1 : 0;
        GM_setValue(K_EMPTY_STREAK, streak);
        return streak[name];
    }

    // ===== 檢查流程（多分頁只讓一個分頁執行）================================
    // 回傳 null：沒有執行（已暫停，或其他分頁正在檢查）；ok：至少一個板塊讀取成功
    async function runCheck(force) {
        if (!force && GM_getValue(K_PAUSED, false)) return null;

        const lock = GM_getValue(K_LOCK, null);
        if (lock && lock.until > now() && lock.owner !== TAB_ID) return null;
        GM_setValue(K_LOCK, { owner: TAB_ID, until: now() + LOCK_MS });
        await sleep(800 + Math.random() * 700);
        const held = GM_getValue(K_LOCK, null);
        if (!held || held.owner !== TAB_ID) return null; // 被其他分頁搶先

        const digest = isDigestMode();
        const prevOkAt = GM_getValue(K_LAST_OK, 0);
        const results = [];
        const errors = [];
        let challengeHit = false;
        try {
            for (let i = 0; i < BOARDS.length; i++) {
                try {
                    const r = await checkBoard(BOARDS[i]);
                    bumpEmptyStreak(BOARDS[i].name, false);
                    results.push(r);
                    if (r.pageError) errors.push(`${BOARDS[i].name}：${r.pageError}`);
                    if (r.challenge) challengeHit = true;
                } catch (e) {
                    errors.push(`${BOARDS[i].name}：${e.message}`);
                    if (e.challenge) {
                        challengeHit = true;
                    } else if (e.emptyList) {
                        // 偶發一次不警告；連續 EMPTY_ALERT_AFTER 次才提醒，可能是網站改版或登入狀態失效
                        const n = bumpEmptyStreak(BOARDS[i].name, true);
                        if (n >= EMPTY_ALERT_AFTER) {
                            await warnOnce(`${BOARDS[i].name}：${e.message}。連續 ${n} 次檢查都這樣，可能是網站改版或登入狀態失效，請打開這個板塊看看`);
                        }
                    } else if (e.needsAttention) {
                        await warnOnce(`${BOARDS[i].name}：${e.message}`);
                    }
                }
                // 被真人驗證擋下時，其他板塊也會被擋，不再繼續讀
                if (challengeHit) break;
                renewLock();
                if (i < BOARDS.length - 1) await sleep(GAP_BETWEEN_BOARDS_MS);
            }
            if (challengeHit) await onChallenge();
            else if (results.length) await onChallengeCleared();
            if (results.length) GM_setValue(K_LAST_OK, now());
            if (!digest) {
                await notifyFresh(results);
            } else if (results.length) {
                // 全部板塊都讀取失敗時不送摘要、不記錄時間，下次（最快一個檢查間隔後）再試
                await notifyDigest(results, errors, prevOkAt);
                GM_setValue(K_LAST_DIGEST, now());
            }
        } finally {
            GM_setValue(K_LAST_CHECK, now());
            GM_setValue(K_LAST_RESULT, {
                at: now(),
                boards: results.map(r => ({
                    name: r.board.name,
                    fresh: r.fresh.length,
                    firstRun: r.firstRun,
                    pages: r.pages,
                    capped: r.capped
                })),
                errors,
                method: lastMethod,
                mode: digest ? MODE_DIGEST : MODE_REALTIME
            });
            GM_setValue(K_LOCK, null);
        }
        return { ok: results.length > 0 };
    }

    function tick() {
        if (GM_getValue(K_PAUSED, false)) return;
        let due = now() - GM_getValue(K_LAST_CHECK, 0) >= intervalMin() * 60 * 1000;
        // 摘要模式：分頁一直開著時，距離上次摘要滿 DIGEST_EVERY_HOURS 小時才再送
        if (due && isDigestMode()) due = now() - GM_getValue(K_LAST_DIGEST, 0) >= DIGEST_EVERY_HOURS * 3600 * 1000;
        if (due) runCheck(false).catch(e => console.warn('[board-watch]', e));
    }

    // 瀏覽器啟動時 x1080-tab-switcher 開的分頁：檢查一次（依本機模式通知）後請擴充功能關閉。
    // 讀取失敗（例如要先通過網站驗證）就留著分頁，通過驗證後網頁重新載入會再檢查一次
    async function startupTabCheck() {
        let keep = false;
        if (!GM_getValue(K_PAUSED, false) &&
            now() - GM_getValue(K_LAST_OK, 0) >= STARTUP_MIN_GAP_MIN * 60 * 1000) {
            try {
                GM_setValue(K_LOCK, null); // 上次關閉瀏覽器時可能留下沒釋放的鎖
                const outcome = await runCheck(false);
                keep = !!outcome && !outcome.ok;
            } catch (e) {
                console.warn('[board-watch]', e);
                keep = true;
            }
        }
        if (!keep) document.dispatchEvent(new CustomEvent('x1080-tab-switcher:closeStartup'));
    }

    // ===== 選單 ============================================================
    function configureTelegram() {
        const hasToken = !!GM_getValue(K_TG_TOKEN, '');
        const tokenInput = prompt(
            '請輸入 Telegram bot token（向 @BotFather 取得，格式像 123456789:AA…）' +
            (hasToken ? '\n留空則沿用目前已儲存的 token' : ''),
            ''
        );
        if (tokenInput === null) return;
        const token = tokenInput.trim() || GM_getValue(K_TG_TOKEN, '');
        if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) {
            alert('bot token 格式不正確');
            return;
        }
        const chatInput = prompt('請輸入你的 chat id（純數字，群組為負數）：', GM_getValue(K_TG_CHAT, ''));
        if (chatInput === null) return;
        const chatId = chatInput.trim();
        if (!/^-?\d+$/.test(chatId)) {
            alert('chat id 格式不正確，應為數字');
            return;
        }
        GM_setValue(K_TG_TOKEN, token);
        GM_setValue(K_TG_CHAT, chatId);
        alert('Telegram 設定已儲存，可用選單「測試 Telegram 通知」確認。');
    }

    function showStatus() {
        const r = GM_getValue(K_LAST_RESULT, null);
        const paused = GM_getValue(K_PAUSED, false);
        const digest = isDigestMode();
        const last = GM_getValue(K_LAST_CHECK, 0);
        const fullTime = t => new Date(t).toLocaleString('zh-TW', { hour12: false });
        const lines = [
            `模式：${modeLabel(digest ? MODE_DIGEST : MODE_REALTIME)}`,
            `狀態：${paused ? '已暫停' : '監控中'}`,
            `上次檢查：${last ? fullTime(last) : '尚未檢查'}`
        ];
        if (digest) {
            const lastDigest = GM_getValue(K_LAST_DIGEST, 0);
            lines.push(
                `上次摘要：${lastDigest ? fullTime(lastDigest) : '尚未送出'}`,
                `下次摘要：瀏覽器下次啟動時${lastDigest ? `，或分頁開著到 ${fullTime(lastDigest + DIGEST_EVERY_HOURS * 3600 * 1000)} 之後` : ''}`,
                `瀏覽器啟動時自動檢查：${parseFloat(document.documentElement.getAttribute('data-x1080-tab-switcher') || '0') >= 1.1 ? '已啟用（x1080-tab-switcher）' : '未啟用，需安裝 x1080-tab-switcher v1.1'}`
            );
        } else {
            lines.push(`下次檢查：${last && !paused ? fullTime(last + intervalMin() * 60 * 1000) + ' 之後' : '—'}`);
        }
        lines.push(`Telegram：${GM_getValue(K_TG_TOKEN, '') && GM_getValue(K_TG_CHAT, '') ? '已設定' : '未設定'}`, '');
        const chl = GM_getValue(K_CHALLENGE, null);
        if (chl) lines.push(`⚠️ 網站要求真人驗證，${fullTime(chl.since)} 起暫停中：請親自打開 1080xin 點一下驗證`, '');
        if (r && r.method) lines.push(`讀取方式：${r.method}`, '');
        if (r) {
            r.boards.forEach(b => lines.push(`${b.name}：${b.firstRun ? '首次記錄' : `新文章 ${b.fresh} 篇`}` +
                (b.pages > 1 ? `（讀了 ${b.pages} 頁${b.capped ? '，已到上限' : ''}）` : '')));
            r.errors.forEach(e => lines.push('⚠️ ' + e));
        }
        lines.push('', digest
            ? '提醒：摘要只送數量；要看標題請在另一台電腦用即時通知模式。'
            : '提醒：需保留至少一個 1080xin 分頁開著才會檢查。');
        alert(lines.join('\n'));
    }

    function switchMode() {
        const next = isDigestMode() ? MODE_REALTIME : MODE_DIGEST;
        const explain = next === MODE_DIGEST
            ? '瀏覽器啟動時檢查一次，送出各板塊新文章數量（不列標題）；分頁一直開著時每 ' + DIGEST_EVERY_HOURS +
              ' 小時再送一次。需安裝 x1080-tab-switcher v1.1，瀏覽器啟動時才會自動開分頁檢查。'
            : '每 ' + intervalMin() + ' 分鐘檢查一次，有新文章就送出標題；需保留一個 1080xin 分頁開著。';
        if (!confirm(`要把這台電腦切換為「${modeLabel(next)}」嗎？\n\n${explain}\n\n這個設定只影響這台電腦的瀏覽器。`)) return;
        GM_setValue(K_MODE, next);
        alert(`已切換為「${modeLabel(next)}」。重新整理 1080xin 分頁後，選單上的文字會更新。`);
    }

    function configureInterval() {
        const cur = intervalMin();
        const input = prompt(
            `即時通知每幾分鐘檢查一次？（${MIN_INTERVAL_MIN}～1440，預設 ${CHECK_INTERVAL_MIN}）\n\n` +
            '只影響這台電腦；開啟時摘要模式不受影響。間隔越短，對網站的請求越多。',
            String(cur));
        if (input === null) return;
        const v = Math.round(Number(String(input).trim()));
        if (!Number.isFinite(v) || v < MIN_INTERVAL_MIN || v > 1440) {
            alert(`請輸入 ${MIN_INTERVAL_MIN} 到 1440 之間的整數。`);
            return;
        }
        GM_setValue(K_INTERVAL, v);
        const last = GM_getValue(K_LAST_CHECK, 0);
        const nextAt = last + v * 60 * 1000;
        const next = last && nextAt > now() ? new Date(nextAt).toLocaleString('zh-TW', { hour12: false }) : '一分鐘內';
        alert(`已改為每 ${v} 分鐘檢查一次，下次檢查：${next}。\n重新整理 1080xin 分頁後，選單上的文字會更新。`);
    }

    GM_registerMenuCommand('立即檢查', () => {
        GM_setValue(K_LOCK, null);
        runCheck(true).then(showStatus);
    });
    GM_registerMenuCommand('顯示監控狀態', showStatus);
    GM_registerMenuCommand(`切換模式（目前：${modeLabel(GM_getValue(K_MODE, MODE_REALTIME))}）`, switchMode);
    GM_registerMenuCommand(`設定檢查間隔（目前每 ${intervalMin()} 分鐘）`, configureInterval);
    GM_registerMenuCommand('暫停／恢復監控', () => {
        const p = !GM_getValue(K_PAUSED, false);
        GM_setValue(K_PAUSED, p);
        alert(p ? '已暫停監控' : '已恢復監控');
    });
    GM_registerMenuCommand('設定 Telegram（bot token 與 chat id）', configureTelegram);
    GM_registerMenuCommand('測試 Telegram 通知', () => {
        telegramSend('✅ 板塊新文章通知：Telegram 測試成功')
            .then(() => alert('已送出測試訊息，請到 Telegram 確認'))
            .catch(e => alert(e.message));
    });
    GM_registerMenuCommand('重設已看過的文章（下次只記錄不通知）', () => {
        if (!confirm('確定重設？下次檢查會重新記錄各板塊現有文章，不會通知。')) return;
        BOARDS.forEach(b => GM_deleteValue(seenKey(b)));
        alert('已重設');
    });

    // ===== 啟動 ============================================================
    if (IS_STARTUP_TAB) {
        setTimeout(startupTabCheck, 3000 + Math.random() * 2000);
    } else {
        // 之前卡在真人驗證、而這個分頁已經正常打開（代表你剛通過驗證）：馬上檢查一次，不等 10 分鐘
        const resume = GM_getValue(K_CHALLENGE, null) && !isChallengePage();
        setTimeout(resume ? () => runCheck(false).catch(e => console.warn('[board-watch]', e)) : tick,
            5000 + Math.random() * 5000);
        setInterval(tick, TICK_MS);
    }
})();
