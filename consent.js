/* ============================================================
   CHUN.EN — Cookie 同意橫幅 + 追蹤/第三方元件載入
   ============================================================
   - 首次造訪顯示編輯感深色橫幅（接受 / 僅必要）
   - 選擇存 localStorage；footer「Cookie 設定」可隨時重開
   - 「接受」後才載入：GA4、Meta Pixel、Microsoft Clarity、LinkedIn Insight Tag、Elfsight 評論
   - 「僅必要」：評論區顯示靜態說明 + Google Maps 連結
   ============================================================ */
(function () {
  'use strict';

  var KEY = 'chunen-consent';

  /* ========== 追蹤工具設定 ========== */
  var GA_ID = 'G-SDGX47Z79R';           // Google Analytics 4
  var META_PIXEL_ID = '1974244583279228'; // Meta Pixel 資料集「CHUN.EN Web」（2026-08-16 啟用）
  var LINKEDIN_PARTNER_ID = '';          // LinkedIn Insight Tag（投放前填入）
  var CLARITY_ID = 'ztqlmr3ell';          // Microsoft Clarity 專案 ID（2026-12-16 user 同意安裝；空字串＝不載入）
  /* Clarity 不載入的頁：會處理客人照片或個資的頁面，一律不錄 */
  var CLARITY_SKIP = /^\/(scan|deploy)\/|^\/threads-data-deletion/;
  var ELFSIGHT_APP = 'elfsight-app-93473a4d-e044-4d20-a10b-664ca6a579f2';

  /* ========== GA4 事件 → Meta 事件對照 ==========
     全站事件都走 v5.js / deploy/app.js 的 track()，最後都落到 window.gtag('event', …)。
     這裡在 gtag 出口掛一個鏡射，把「對廣告有意義的那幾個」同步送一份給 Pixel，
     好處是 v5.js 與 app.js 一行都不用改，同意閘與佇列邏輯也完全沿用既有那套。

     只鏡射白名單內的事件，不是全部：Pixel 事件太雜會讓受眾與最佳化訊號變糊，
     而且每一發都是一次網路請求。要加新的就往這張表加。

     type='track' 是 Meta 標準事件（可拿來當廣告最佳化目標），
     type='custom' 是自訂事件（只能拿來做再行銷受眾，不能當最佳化目標）。 */
  var META_EVENT_MAP = {
    /* 主 CTA：點 LINE 加好友。這是全站最重要的轉換，廣告要最佳化的就是它 */
    click_line:         { type: 'track',  name: 'Lead',             params: { channel: 'line' } },
    /* 合作需求表單送出（apply.html），另一條真實的商業線索 */
    submit_application: { type: 'track',  name: 'Lead',             params: { channel: 'form' } },
    click_email:        { type: 'track',  name: 'Contact',          params: {} },
    /* 看過方案/價目：拿來做再行銷受眾（看過但沒加 LINE 的人） */
    view_pricing:       { type: 'track',  name: 'ViewContent',      params: { content_type: 'pricing' } },
    /* 開始填表但沒送出，是最值錢的再行銷名單，所以獨立成一個事件 */
    start_application:  { type: 'custom', name: 'StartApplication', params: {} }
  };

  function mirrorToMeta(name, params) {
    if (typeof window.fbq !== 'function') return;
    var m = META_EVENT_MAP[name];
    if (!m) return;                       // 不在白名單就不送
    var payload = { source_event: name, page: location.pathname };
    var k;
    for (k in m.params) { if (m.params.hasOwnProperty(k)) payload[k] = m.params[k]; }
    if (params && params.link_location) payload.link_location = params.link_location;
    window.fbq(m.type === 'track' ? 'track' : 'trackCustom', m.name, payload);
  }

  /* ========== 內部流量開關 ==========
     自己人（含手機、外出的網路）測站時，網址加 ?internal=1 開一次即可，
     這台瀏覽器之後所有事件都會帶 traffic_type=internal，
     被 GA4 的「內部流量」資料篩選器認出來。要關掉用 ?internal=0。
     IP 規則只擋得住固定網路，這個開關才擋得住手機網路與在外測試。 */
  var INTERNAL_KEY = 'chunen-internal';

  function isInternal() {
    var flag = false;
    try {
      var q = window.location.search;
      if (q.indexOf('internal=') > -1) {
        var on = q.indexOf('internal=0') === -1;
        if (on) { localStorage.setItem(INTERNAL_KEY, '1'); }
        else { localStorage.removeItem(INTERNAL_KEY); }
        console.info('[CHUN.EN] 內部流量標記：' + (on ? '開啟' : '關閉'));
      }
      flag = localStorage.getItem(INTERNAL_KEY) === '1';
    } catch (e) {}
    return flag;
  }

  /* ========== 站外 ?src= → GA4 來源 ==========
     GA4 只認 utm_*，不認我們自己的 ?src=。早期貼在 Threads／IG／信件的連結只帶 src，
     全部被記成 Direct（2026-09-23 實查：?src=threads_face 6 次、LINE 分享的
     ?openExternalBrowser=1 18 次都在 Direct 裡）。已經貼出去的貼文改不回來，
     所以在送 page_location 時補上 utm，不動網址列，也不影響 v5.js 以 ?src= 判斷冷流量。
     只認站外前綴；web_* 是站內導流，補了會讓 GA4 在工作階段中途換來源，不能動。
     網址本身已帶 utm_ 就完全不處理。新貼的連結請直接用 utm（對照表在內部文件）。 */
  var SRC_RULES = [
    [/^threads/,           'threads',   'social'],
    [/^(ig|instagram)/,    'instagram', 'social'],
    [/^(fb|facebook)/,     'facebook',  'social'],
    [/^linkedin/,          'linkedin',  'social'],
    [/^(mail|email|edm)/,  'email',     'outreach'],
    [/^line/,              'line',      'message'],
    [/^badminton/,         'print',     'offline']
  ];

  function campaignLocation() {
    try {
      if (/[?&]utm_/.test(window.location.search)) return null;
      var p = new URLSearchParams(window.location.search);
      var src = (p.get('src') || '').toLowerCase();
      var hit = null, i;
      for (i = 0; src && i < SRC_RULES.length; i++) {
        if (SRC_RULES[i][0].test(src)) { hit = SRC_RULES[i]; break; }
      }
      if (!hit && p.get('openExternalBrowser') === '1') {
        hit = [null, 'line', 'message']; src = 'line_share';
      }
      if (!hit) return null;
      p.set('utm_source', hit[1]);
      p.set('utm_medium', hit[2]);
      p.set('utm_campaign', src);
      return window.location.origin + window.location.pathname + '?' + p.toString() + window.location.hash;
    } catch (e) { return null; }
  }

  /* ========== Cloudflare Web Analytics（不使用 Cookie） ==========
     不放 Cookie、不存個人資料，只回報匿名的瀏覽人次與來源，
     已在 privacy.html 第一、三條揭露（2026-09-30 user 拍板）。
     用途是拿到真實進站人數：GA4 只看得到按了「接受」的人（粗估四到五成）。
     自己人（?internal=1 標記過的瀏覽器）不載入，數字才乾淨。
     token 是公開值，本來就會出現在網頁原始碼裡。 */
  var CF_BEACON_TOKEN = '16b7c61bf0b3445193617e297ba28dff';

  function loadCloudflareAnalytics() {
    if (!CF_BEACON_TOKEN || window.__cfLoaded || isInternal()) return;
    window.__cfLoaded = true;
    var c = document.createElement('script');
    c.defer = true;
    c.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    c.setAttribute('data-cf-beacon', JSON.stringify({ token: CF_BEACON_TOKEN }));
    document.head.appendChild(c);
  }

  function loadTrackers() {
    /* --- GA4 --- */
    if (GA_ID && GA_ID.indexOf('XXXX') === -1 && !window.__gaLoaded) {
      window.__gaLoaded = true;
      var s = document.createElement('script');
      s.async = true;
      s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
      document.head.appendChild(s);
      window.dataLayer = window.dataLayer || [];
      /* 事件同時鏡射給 Meta Pixel；'js' / 'config' 這類設定呼叫不鏡射 */
      function gtag() {
        window.dataLayer.push(arguments);
        if (arguments[0] === 'event') mirrorToMeta(arguments[1], arguments[2]);
      }
      window.gtag = gtag;
      gtag('js', new Date());
      var cfg = { anonymize_ip: true };
      if (isInternal()) cfg.traffic_type = 'internal';
      var loc = campaignLocation();
      if (loc) cfg.page_location = loc;
      gtag('config', GA_ID, cfg);
    }
    /* --- Meta Pixel ---
       內部流量完全不載入。Meta 沒有 GA4 那種「內部流量」篩選器，
       自己人的瀏覽與點擊一旦進了 Pixel 就洗不掉，還會被拿去算相似受眾。 */
    if (META_PIXEL_ID && !window.__fbLoaded && !isInternal()) {
      window.__fbLoaded = true;
      /* Meta 官方 base code（含載入前的呼叫佇列，不要改寫） */
      !function (f, b, e, v, n, t, s) {
        if (f.fbq) return; n = f.fbq = function () {
          n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
        };
        if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = [];
        t = b.createElement(e); t.async = !0; t.src = v;
        s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
      }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
      window.fbq('init', META_PIXEL_ID);
      window.fbq('track', 'PageView');
    }
    /* --- Microsoft Clarity ---
       用途：熱圖、捲動深度、互動錄影，以及 Clarity 的 AI Visibility 儀表板。
       - 只在按「接受」後載入（Clarity 會設 Cookie、會錄互動），寫在 loadTrackers 裡自然受同意閘管。
       - 內部流量不載入：自己人的點擊與錄影會讓熱圖失真，和 Pixel 同理。
       - /scan/、/deploy/ 會處理客人照片，/threads-data-deletion 有確認碼，這幾頁完全不載入。
       - 表單輸入值 Clarity 預設就會遮蔽；apply.html 的表單另外加 data-clarity-mask 整段遮。
       - 效能：瀏覽器閒置才插入，不搶首屏載入。 */
    if (CLARITY_ID && !window.__clarityLoaded && !isInternal() &&
        !CLARITY_SKIP.test(window.location.pathname)) {
      window.__clarityLoaded = true;
      var loadClarity = function () {
        /* Microsoft 官方 snippet（含載入前的呼叫佇列，不要改寫） */
        (function (c, l, a, r, i, t, y) {
          c[a] = c[a] || function () { (c[a].q = c[a].q || []).push(arguments); };
          t = l.createElement(r); t.async = 1; t.src = 'https://www.clarity.ms/tag/' + i;
          y = l.getElementsByTagName(r)[0]; y.parentNode.insertBefore(t, y);
        })(window, document, 'clarity', 'script', CLARITY_ID);
      };
      if ('requestIdleCallback' in window) { window.requestIdleCallback(loadClarity, { timeout: 4000 }); }
      else { setTimeout(loadClarity, 2000); }
    }
    /* --- LinkedIn Insight Tag --- */
    if (LINKEDIN_PARTNER_ID && !window.__liLoaded) {
      window.__liLoaded = true;
      window._linkedin_partner_id = LINKEDIN_PARTNER_ID;
      window._linkedin_data_partner_ids = window._linkedin_data_partner_ids || [];
      window._linkedin_data_partner_ids.push(LINKEDIN_PARTNER_ID);
      var l = document.createElement('script');
      l.async = true;
      l.src = 'https://snap.licdn.com/li.lms-analytics/insight.min.js';
      document.head.appendChild(l);
    }
    /* --- Elfsight（Google 評論元件，僅同意後載入） ---
       2026-08-05 防呆改版：
       - 內部流量（?internal=1 標記過的自己人）不載入 Elfsight，
         免費版 200 view/月額度留給真訪客，內部一律看靜態評論
       - 靜態評論(.tsm-grid)不再被清掉：widget 真的渲染出內容才隱藏，
         額度用完/腳本被擋/載入失敗時評論區維持靜態版，不會空白 */
    var slot = document.getElementById('elfsight-slot');
    if (slot && !slot.dataset.loaded && !isInternal()) {
      slot.dataset.loaded = 'true';
      var widget = document.createElement('div');
      widget.className = ELFSIGHT_APP;
      widget.setAttribute('data-elfsight-app-lazy', '');
      slot.appendChild(widget);
      var e = document.createElement('script');
      e.async = true;
      e.src = 'https://elfsightcdn.com/platform.js';
      document.head.appendChild(e);
      var staticGrid = slot.querySelector('.tsm-static, .tsm-grid');
      if (staticGrid) {
        /* widget 是 lazy 載入（滾到可視範圍才渲染），不能用固定時限輪詢；
           改盯尺寸：長出高度＝渲染成功，那一刻才收掉靜態版。
           只看高度不數子節點——Elfsight 渲染在 Shadow DOM，light DOM 可能是空的 */
        var hideStatic = function () {
          if (widget.offsetHeight > 60) { staticGrid.style.display = 'none'; return true; }
          return false;
        };
        if (!hideStatic()) {
          if (typeof ResizeObserver !== 'undefined') {
            var ro = new ResizeObserver(function () { if (hideStatic()) ro.disconnect(); });
            ro.observe(widget);
          } else {
            var timer = setInterval(function () { if (hideStatic()) clearInterval(timer); }, 800);
          }
        }
      }
    }
  }

  /* ========== 橫幅 ========== */
  function buildBanner() {
    if (document.querySelector('.consent-bar')) return;
    var bar = document.createElement('div');
    bar.className = 'consent-bar';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'Cookie 同意設定');
    bar.innerHTML =
      '<p class="consent-text">本網站使用 Cookie 以優化瀏覽體驗、匿名流量分析與評論展示。' +
      '<a href="/privacy.html">隱私權政策</a></p>' +
      '<div class="consent-actions">' +
      '<button class="consent-btn consent-accept" type="button">接受</button>' +
      '<button class="consent-btn consent-necessary" type="button">僅必要</button>' +
      '</div>';
    document.body.appendChild(bar);

    requestAnimationFrame(function () {
      requestAnimationFrame(function () { bar.classList.add('show'); });
    });

    function choose(value) {
      try { localStorage.setItem(KEY, value); } catch (e) {}
      bar.classList.remove('show');
      setTimeout(function () { bar.remove(); }, 500);
      if (value === 'all') loadTrackers();
    }
    bar.querySelector('.consent-accept').addEventListener('click', function () { choose('all'); });
    bar.querySelector('.consent-necessary').addEventListener('click', function () { choose('necessary'); });
  }

  /* ========== 初始化 ========== */
  function init() {
    isInternal();               // 先認網址上的開關，就算選「僅必要」也要記住
    loadCloudflareAnalytics();  // 無 Cookie 計數，已於隱私權政策揭露
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (e) {}
    if (saved === 'all') {
      loadTrackers();
    } else if (saved !== 'necessary') {
      buildBanner();
    }

    /* footer「Cookie 設定」→ 重開橫幅 */
    document.querySelectorAll('[data-cookie-settings]').forEach(function (a) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        try { localStorage.removeItem(KEY); } catch (e) {}
        buildBanner();
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
