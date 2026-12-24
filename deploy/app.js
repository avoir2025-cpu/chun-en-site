/* ============================================================
   CHUN.EN Visual OS｜Deploy — 影像部署模擬器 P0
   純前端、零後端。照片全程不離開瀏覽器。
   ------------------------------------------------------------
   本檔分區：
     §1 工具         §2 規格載入      §3 狀態
     §4 路由／步驟   §5 版位選擇      §6 裁切引擎（拖拉／縮放／有效像素）
     §7 裁切畫面     §8 舞台畫面      §9 輸出引擎（Canvas／預覽圖／ZIP）
     §10 下載畫面    §11 啟動
   疊層座標、尺寸、門檻、文案一律來自 specs/*.json，不寫死在程式。
   ============================================================ */

/* ================= §1 工具 ================= */
const $ = (id) => document.getElementById(id);
const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};
const SVGNS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => {
  const n = document.createElementNS(SVGNS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  return n;
};
const clamp = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));

/* GA4 事件。consent.js 要等訪客按「接受」才載入 gtag，而 deploy_open 在
   啟動當下就打了——直接送會整個漏掉（首次造訪的人本來就還沒同意）。
   所以未同意前先留在記憶體佇列，等 gtag 出現再補送；選「僅必要」就永遠
   不會出現，佇列原地作廢，不會有任何資料離開瀏覽器。 */
const track = (() => {
  const queue = [];
  const MAX_QUEUE = 50;
  const GIVE_UP_MS = 10 * 60 * 1000;   // 十分鐘還沒同意就別再輪詢
  let timer = null;
  let armedAt = 0;

  const flush = () => {
    if (typeof window.gtag !== 'function') return false;
    while (queue.length) {
      const ev = queue.shift();
      window.gtag('event', ev[0], ev[1]);
    }
    return true;
  };
  const disarm = () => { clearInterval(timer); timer = null; };
  const arm = () => {
    if (timer) return;
    armedAt = Date.now();
    timer = setInterval(() => {
      if (flush() || Date.now() - armedAt > GIVE_UP_MS) disarm();
    }, 1000);
  };

  return (name, params) => {
    queue.push([name, params || {}]);
    if (queue.length > MAX_QUEUE) queue.shift();
    if (!flush()) arm();
  };
})();

const todayStamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};
const safeName = (s) => (s || '').trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 20);
const fillTemplate = (tpl, fallback, name) =>
  tpl.replace('{name}', safeName(name) || fallback).replace('{date}', todayStamp());

const MAX_FILE_MB = 80;   // 交付原始檔常見 40–50MB，留足空間
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;
const MAX_WORK_PIXELS = 16.5e6;   // iOS Safari canvas 面積上限，超過先降採樣成工作圖
const ACCEPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const HEIC_LIB = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';

/* ================= §2 規格載入 ================= */
const SPECS = { index: null, platforms: {} };

/* 規格檔跟著頁面版本一起換快取。少了這行，改規格 push 上去舊訪客還是讀到舊 JSON，
   「改規格＝改檔案」這個設計就是假的。 */
const ASSET_V = (() => {
  const sc = document.querySelector('script[src*="app.js"]');
  const m = sc && sc.getAttribute('src').match(/[?&]v=([^&]+)/);
  return m ? '?v=' + m[1] : '';
})();

async function loadSpecs() {
  SPECS.index = await fetch('specs/index.json' + ASSET_V).then((r) => r.json());
  for (const p of SPECS.index.platforms) {
    if (!p.is_active) continue;
    SPECS.platforms[p.id] = await fetch(`specs/${p.file}${ASSET_V}`).then((r) => r.json());
  }
  /* 預設選取＝index.json 的第一個平台。排序是依使用頻率調整的，
     預設值跟著排序走，改順序時不必再回頭改程式裡的初始值。 */
  const first = SPECS.index.platforms.find((p) => p.is_active);
  if (first) state.platform = first.id;
}
const platformSpec = () => SPECS.platforms[state.platform];
const slotSpec = (slotId) => platformSpec().slots.find((s) => s.slot === slotId);

/* ================= §3 狀態 ================= */
const state = {
  screen: 'pick',
  platform: 'linkedin',
  mode: null,
  queue: [],
  cursor: 0,
  assets: {},       // slot -> { img, url, naturalW/H, workW/H, downsampled, transform:{zoom,nx,ny} }
  guidesOn: {},
  exportChecked: {},   // '平台:target id' -> bool（商務頭像組的勾選狀態）
  stageView: 'desktop',
  compare: false,
  name: '',
  headline: ''
};
const currentSlotId = () => state.queue[state.cursor];
const currentAsset = () => state.assets[currentSlotId()];
const allSlotsReady = () => state.queue.length > 0 && state.queue.every((s) => state.assets[s]);

/* ================= §4 路由／步驟 ================= */
const SCREENS = ['pick', 'crop', 'stage', 'export'];

function go(screen) {
  if (!SCREENS.includes(screen)) return;
  state.screen = screen;
  SCREENS.forEach((s) => { $('screen-' + s).hidden = s !== screen; });
  $('stepper').hidden = screen === 'pick' && !state.mode;
  renderStepper();
  if (screen === 'crop') renderCrop();
  if (screen === 'stage') renderStage();
  if (screen === 'export') renderExport();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function renderStepper() {
  const order = { pick: 0, crop: 1, stage: 2, export: 3 };
  const now = order[state.screen];
  document.querySelectorAll('.step').forEach((btn) => {
    const i = order[btn.dataset.goto];
    btn.classList.toggle('on', i === now);
    btn.classList.toggle('done', i < now);
  });
}
document.querySelectorAll('.step').forEach((btn) => {
  btn.addEventListener('click', () => { if (btn.classList.contains('done')) go(btn.dataset.goto); });
});

/* ================= §5 版位選擇畫面 ================= */
function renderPicker() {
  const row = $('platformRow');
  row.innerHTML = '';
  SPECS.index.platforms.forEach((p) => {
    const b = el('button', 'plat' + (p.id === state.platform ? ' on' : ''));
    b.appendChild(el('span', null, p.short_name || p.display_name));   /* 手機省寬度，其餘畫面一律 display_name */
    if (!p.is_active) b.appendChild(el('span', 'ph', '即將開放'));
    b.disabled = !p.is_active;
    b.setAttribute('aria-pressed', String(p.id === state.platform));
    b.addEventListener('click', () => { state.platform = p.id; state.mode = null; renderPicker(); });
    row.appendChild(b);
  });
  /* 平台說明原本只放在 title（滑鼠停留才看得到，手機看不到），改成選中後直接顯示 */
  const cur = SPECS.index.platforms.find((p) => p.id === state.platform);
  $('platTagline').textContent = (cur && cur.tagline) || '';

  const spec = platformSpec();

  /* 版位選項卡＝唯一能點的那排。示意圖放在這裡（原本放在不能點的規格卡上，
     最吸睛的東西反而點了沒反應）。英文小標 subtitle 保留在 JSON，畫面不顯示。 */
  const grid = $('modeGrid');
  grid.innerHTML = '';
  spec.modes.forEach((m) => {
    const b = el('button', 'mode' + (m.id === state.mode ? ' on' : '') + (m.recommended ? ' rec' : ''));
    const dias = el('div', 'm-dias');
    dias.setAttribute('aria-hidden', 'true');
    m.slots.forEach((id) => {
      const s = slotSpec(id);
      if (!s) return;
      const d = el('div', 'm-dia');
      d.style.setProperty('--ar', `${s.output.width} / ${s.output.height}`);
      d.appendChild(diagramFor(s));
      dias.appendChild(d);
    });
    b.appendChild(dias);
    const head = el('div', 'm-head');
    head.appendChild(el('span', 'm-tc', m.display_name));
    if (m.recommended) head.appendChild(el('span', 'm-rec', '建議'));
    b.appendChild(head);
    b.appendChild(el('p', 'm-sum', m.summary));
    b.appendChild(el('span', 'm-size', m.slots.map((id) => {
      const s = slotSpec(id);
      return s ? `${s.display_name} ${s.output.width}×${s.output.height}` : '';
    }).filter(Boolean).join('・')));
    b.addEventListener('click', () => {
      state.mode = m.id;
      state.queue = m.slots.slice();
      state.cursor = 0;
      track('deploy_mode_select', { platform: state.platform, mode: m.id });
      renderPicker();
      go('crop');
    });
    grid.appendChild(b);
  });

  const cards = $('slotCards');
  cards.innerHTML = '';
  spec.slots.filter((s) => s.is_active).forEach((s) => cards.appendChild(slotCard(s)));

  $('specStamp').textContent =
    `規格版本 ${spec.version}｜資料來源：${SPECS.index.source}。各平台規格會不定期改版，重大變動時本工具隨之更新。`;
  $('footSpec').textContent = `規格組版本 ${SPECS.index.bundle_version}`;
}

function slotCard(s) {
  const c = el('div', 'slot-card');
  const dia = el('div', 'sc-dia');
  dia.appendChild(diagramFor(s));
  c.appendChild(dia);

  const t = el('div', 'sc-title');
  t.appendChild(el('b', null, s.display_name));
  t.appendChild(el('span', null, s.display_name_en));
  c.appendChild(t);

  c.appendChild(el('div', 'sc-size',
    `${s.output.width} × ${s.output.height}（${s.output.aspect_ratio}）`));
  c.appendChild(el('p', 'sc-purpose', s.card.purpose));

  const ov = s.avatar_overlap;
  const meta = el('div', 'sc-meta');
  [['建議照片', s.card.shot_type],
   ['主體位置', s.card.subject_position],
   ['頭像遮擋', ov ? `有，約 ${ov.width}×${ov.height}（見疊層）` : null],   /* 不適用的列不顯示 */
   ['顯示形狀', s.display_shape === 'circle' ? '圓形（四角會被切掉）' : '矩形']
  ].forEach(([k, v]) => {
    if (v == null) return;
    const d = el('div');
    d.appendChild(el('span', null, k));
    d.appendChild(el('p', null, v));
    meta.appendChild(d);
  });
  c.appendChild(meta);
  return c;
}

function diagramFor(s) {
  const W = s.output.width, H = s.output.height;
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${s.display_name} 版位示意` });
  const sk = Math.max(2, W / 220);
  const fs = Math.round(Math.max(Math.min(W, H) * 0.055, W * 0.032));
  const dash = `${(sk * 5).toFixed(0)} ${(sk * 4).toFixed(0)}`;
  svg.appendChild(svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: '#E9E5DC', stroke: 'rgba(0,0,0,0.14)', 'stroke-width': sk * 0.8 }));

  // 沒有圓形遮罩、也沒有遮擋區的版位（履歷照）：直接畫 guides 裡的安全範圍
  if (s.display_shape !== 'circle' && !s.avatar_overlap && !s.mobile_crop) {
    s.guides.filter((g) => g.default_on !== false).forEach((g) => {
      const col = g.tone === 'warn' ? '#93702C' : '#4F7D4A';
      if (g.kind === 'circle') {
        svg.appendChild(svgEl('circle', { cx: g.geometry.cx, cy: g.geometry.cy, r: g.geometry.r, fill: 'none', stroke: col, 'stroke-width': sk * 0.8, 'stroke-dasharray': dash }));
      } else if (g.kind === 'rect') {
        svg.appendChild(svgEl('rect', { x: g.geometry.x, y: g.geometry.y, width: g.geometry.width, height: g.geometry.height, fill: 'rgba(127,163,122,0.14)', stroke: col, 'stroke-width': sk * 0.8, 'stroke-dasharray': dash }));
      }
    });
    svg.appendChild(svgText(W / 2, H / 2 + fs * 0.35, '安全範圍', fs, '#3F6A3B'));
    return svg;
  }

  if (s.display_shape === 'circle') {
    const g = s.guides.find((x) => x.id === 'circle_mask');
    if (g) {
      svg.appendChild(svgEl('path', {
        d: `M0,0 H${W} V${H} H0 Z M${g.geometry.cx},${g.geometry.cy - g.geometry.r} a${g.geometry.r},${g.geometry.r} 0 1,0 0.01,0 Z`,
        fill: 'rgba(180,101,90,0.28)', 'fill-rule': 'evenodd'
      }));
      svg.appendChild(svgEl('circle', { cx: g.geometry.cx, cy: g.geometry.cy, r: g.geometry.r, fill: 'none', stroke: '#8A6A33', 'stroke-width': sk }));
    }
    const sub = s.guides.find((x) => x.id === 'subject_zone');
    if (sub) svg.appendChild(svgEl('circle', { cx: sub.geometry.cx, cy: sub.geometry.cy, r: sub.geometry.r, fill: 'none', stroke: '#4F7D4A', 'stroke-width': sk * 0.8, 'stroke-dasharray': dash }));
  } else {
    if (s.mobile_crop) {
      const m = s.mobile_crop;
      svg.appendChild(svgEl('rect', { x: 0, y: 0, width: m.x, height: H, fill: 'rgba(29,28,26,0.16)' }));
      svg.appendChild(svgEl('rect', { x: m.x + m.width, y: 0, width: W - m.x - m.width, height: H, fill: 'rgba(29,28,26,0.16)' }));
      svg.appendChild(svgEl('rect', { x: m.x, y: 1, width: m.width, height: H - 2, fill: 'none', stroke: '#93702C', 'stroke-width': sk * 0.8, 'stroke-dasharray': dash }));
    }
    if (s.avatar_overlap) {
      const a = s.avatar_overlap;
      svg.appendChild(svgEl('rect', { x: a.x, y: a.y, width: a.width, height: a.height, fill: 'rgba(180,101,90,0.3)', stroke: '#A44A3E', 'stroke-width': sk * 0.8 }));
      svg.appendChild(svgText(a.x + a.width / 2, a.y + a.height / 2 + fs * 0.35, '頭像遮擋', fs, '#8E3B30'));
    }
    if (s.safe_zone && s.safe_zone.shape === 'rect') {
      const z = s.safe_zone;
      svg.appendChild(svgEl('rect', { x: z.x, y: z.y, width: z.width, height: z.height, fill: 'rgba(127,163,122,0.16)', stroke: '#4F7D4A', 'stroke-width': sk * 0.8, 'stroke-dasharray': dash }));
      svg.appendChild(svgText(z.x + z.width / 2, z.y + z.height / 2 + fs * 0.35, '安全區', fs, '#3F6A3B'));
    }
  }
  return svg;
}

function svgText(x, y, str, size, fill) {
  const t = svgEl('text', { x, y, 'text-anchor': 'middle', 'font-size': size, fill, 'font-family': 'Noto Sans TC, sans-serif', 'letter-spacing': '2' });
  t.textContent = str;
  return t;
}

/* ================= §6 裁切引擎 =================
   模型：
     baseScale = cover 所需縮放（zoom=1 時影像剛好填滿裁切框）
     zoom      ≥1，使用者放大倍率
     nx, ny    影像左上角相對裁切框的位移，以裁切框寬高為單位（-1 ~ 0 之間）
   位移一律正規化，視窗縮放後不會跑掉。
   ------------------------------------------------------------ */
function frameSize() {
  const r = $('canvasFrame').getBoundingClientRect();
  return { w: r.width, h: r.height };
}

function baseScale(asset, s) {
  const f = frameSize();
  return Math.max(f.w / asset.workW, f.h / asset.workH);
}

/* 依目前 transform 算出影像在裁切框中的顯示幾何（px） */
function layout(asset, s) {
  const f = frameSize();
  const sc = baseScale(asset, s) * asset.transform.zoom;
  const dw = asset.workW * sc, dh = asset.workH * sc;
  let ox = asset.transform.nx * f.w;
  let oy = asset.transform.ny * f.h;
  ox = clamp(ox, f.w - dw, 0);
  oy = clamp(oy, f.h - dh, 0);
  return { f, sc, dw, dh, ox, oy };
}

/* 目前取樣到的原圖區域（工作圖像素）。
   只用 transform 推導、不依賴畫面尺寸，確保預覽與輸出取到完全相同的區域。 */
function cropRect(asset, s) {
  const target = s.output.width / s.output.height;
  const iw = asset.workW, ih = asset.workH;
  const coverW = Math.min(iw, ih * target);          // zoom=1 時取樣寬度
  const sw = coverW / asset.transform.zoom;
  const sh = sw / target;
  return {
    sx: clamp(-asset.transform.nx * sw, 0, iw - sw),
    sy: clamp(-asset.transform.ny * sh, 0, ih - sh),
    sw, sh
  };
}

function setTransform(asset, patch) {
  Object.assign(asset.transform, patch);
  const L = layout(asset, currentSlot());
  asset.transform.nx = L.ox / L.f.w;
  asset.transform.ny = L.oy / L.f.h;
  asset.dirty = true;
}

const currentSlot = () => slotSpec(currentSlotId());

function applyTransform() {
  const asset = currentAsset();
  if (!asset) return;
  const s = currentSlot();
  const L = layout(asset, s);
  const img = $('sourceImg');
  img.style.width = L.dw + 'px';
  img.style.height = L.dh + 'px';
  img.style.left = L.ox + 'px';
  img.style.top = L.oy + 'px';
  refreshReadouts(s, asset);
}

let rafPending = false;
function scheduleApply() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; applyTransform(); });
}

/* ---- 預設位置 ----
   水平置中；直式照片（人像居多）垂直方向改取上方 20%，
   正中央裁會切到頭頂（2:3 原圖放進 1:1 版位時最明顯）。橫式照片維持置中。 */
const PORTRAIT_TOP_BIAS = 0.2;
function resetTransform(asset) {
  asset.transform = { zoom: 1, nx: 0, ny: 0 };
  const s = currentSlot();
  const f = frameSize();
  const sc = baseScale(asset, s);
  const vBias = asset.workH > asset.workW ? PORTRAIT_TOP_BIAS : 0.5;
  asset.transform.nx = (f.w - asset.workW * sc) / 2 / f.w;
  asset.transform.ny = (f.h - asset.workH * sc) * vBias / f.h;
  asset.dirty = true;
}

/* ---- 以焦點縮放 ---- */
function zoomAt(asset, newZoom, fx, fy) {
  const s = currentSlot();
  const before = layout(asset, s);
  newZoom = clamp(newZoom, 1, 4);
  const ratio = newZoom / asset.transform.zoom;
  const ox = fx - (fx - before.ox) * ratio;
  const oy = fy - (fy - before.oy) * ratio;
  asset.transform.zoom = newZoom;
  asset.transform.nx = ox / before.f.w;
  asset.transform.ny = oy / before.f.h;
  setTransform(asset, {});
  $('zoom').value = Math.round(newZoom * 100);
  $('zoomVal').textContent = Math.round(newZoom * 100) + '%';
}

/* ---- 指標互動：拖拉＋雙指縮放 ---- */
const pointers = new Map();
let dragStart = null;
let pinchStart = null;

const frameEl = $('canvasFrame');

frameEl.addEventListener('pointerdown', (e) => {
  const asset = currentAsset();
  if (!asset) return;
  frameEl.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const L = layout(asset, currentSlot());
  if (pointers.size === 1) {
    dragStart = { x: e.clientX, y: e.clientY, ox: L.ox, oy: L.oy };
    frameEl.classList.add('grabbing');
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchStart = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: asset.transform.zoom };
    dragStart = null;
  }
});

frameEl.addEventListener('pointermove', (e) => {
  const asset = currentAsset();
  if (!asset || !pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2 && pinchStart) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const r = frameEl.getBoundingClientRect();
    zoomAt(asset, pinchStart.zoom * (dist / pinchStart.dist),
      (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
    scheduleApply();
    return;
  }
  if (dragStart) {
    const f = frameSize();
    setTransform(asset, {
      nx: (dragStart.ox + (e.clientX - dragStart.x)) / f.w,
      ny: (dragStart.oy + (e.clientY - dragStart.y)) / f.h
    });
    scheduleApply();
  }
});

/* 只認 up/cancel：已 setPointerCapture，指標移出框外仍會收到 pointerup；
   若連 pointerleave 也結束拖曳，捕捉當下就可能被誤判為放開。 */
['pointerup', 'pointercancel'].forEach((ev) =>
  frameEl.addEventListener(ev, (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchStart = null;
    if (pointers.size === 0) { dragStart = null; frameEl.classList.remove('grabbing'); }
  }));

frameEl.addEventListener('wheel', (e) => {
  const asset = currentAsset();
  if (!asset) return;
  e.preventDefault();
  const r = frameEl.getBoundingClientRect();
  zoomAt(asset, asset.transform.zoom * (e.deltaY > 0 ? 0.94 : 1.06), e.clientX - r.left, e.clientY - r.top);
  scheduleApply();
}, { passive: false });

/* 鍵盤：方向鍵微調位置（Shift 加大步距），+／- 縮放。拖曳以外的替代操作。 */
frameEl.addEventListener('keydown', (e) => {
  const asset = currentAsset();
  if (!asset) return;
  const L = layout(asset, currentSlot());
  const step = (e.shiftKey ? 0.1 : 0.02);
  const mv = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
  if (mv) {
    e.preventDefault();
    /* 方向鍵＝「看那一邊」：按右鍵畫面往右看，影像往左移 */
    setTransform(asset, { nx: (L.ox + mv[0] * L.f.w) / L.f.w, ny: (L.oy + mv[1] * L.f.h) / L.f.h });
    scheduleApply();
    return;
  }
  if (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '_') {
    e.preventDefault();
    zoomBy(asset, (e.key === '+' || e.key === '=') ? 1.1 : 1 / 1.1);
  }
});

function zoomBy(asset, k) {
  const f = frameSize();
  zoomAt(asset, asset.transform.zoom * k, f.w / 2, f.h / 2);
  scheduleApply();
}
$('btnZoomIn').addEventListener('click', () => { const a = currentAsset(); if (a) zoomBy(a, 1.1); });
$('btnZoomOut').addEventListener('click', () => { const a = currentAsset(); if (a) zoomBy(a, 1 / 1.1); });

new ResizeObserver(() => { if (state.screen === 'crop') scheduleApply(); }).observe(frameEl);

/* ================= §7 裁切畫面 ================= */
function renderCrop() {
  const s = currentSlot();
  const asset = currentAsset();

  $('cropTitle').textContent = `${platformSpec().display_name}　${s.display_name}`;
  renderSlotTabs();
  const frame = $('canvasFrame');
  frame.style.aspectRatio = `${s.output.width} / ${s.output.height}`;
  // 高版位（頭像 1:1）會撐爆螢幕：高度封頂 --frame-cap（桌面 60vh、手機 42vh），寬度照比例縮
  frame.style.width = `min(100%, calc(var(--frame-cap, 60vh) * ${(s.output.width / s.output.height).toFixed(4)}))`;

  const img = $('sourceImg');
  /* 同一個版位的照片跨平台共用：換平台時明講「已沿用」，不讓人以為卡住或弄錯 */
  $('reuseNote').hidden = !(asset && asset.platform && asset.platform !== state.platform);
  if (asset) {
    img.src = asset.url;
    img.hidden = false;
    $('dropzone').hidden = true;
    $('controls').hidden = false;
    frame.tabIndex = 0;
    $('zoom').disabled = false;
    $('btnReset').disabled = false;
    $('zoom').value = Math.round(asset.transform.zoom * 100);
    $('zoomVal').textContent = Math.round(asset.transform.zoom * 100) + '%';
    applyTransform();
  } else {
    img.removeAttribute('src');
    img.hidden = true;
    $('dropzone').hidden = false;
    $('controls').hidden = true;
    frame.removeAttribute('tabindex');
  }

  // 下一步按鈕：不是最後一個版位就標明下一張是什麼
  $('btnToNext').textContent = state.cursor < state.queue.length - 1
    ? `下一張：${slotSpec(state.queue[state.cursor + 1]).display_name}`
    : '下一步：檢視效果';

  renderGuides(s);
  renderGuideToggles(s);
  renderPanelStatic(s);
  refreshReadouts(s, asset);
}

/* 版位切換籤：在版位之間來回編輯；沒選到的版位就地補選，不用退回上一頁 */
function renderSlotTabs() {
  const box = $('slotTabs');
  box.innerHTML = '';
  const all = platformSpec().slots.filter((s) => s.is_active);
  if (all.length < 2) return;

  all.forEach((s) => {
    const idx = state.queue.indexOf(s.slot);
    const inQueue = idx >= 0;
    const b = el('button', 'stab' + (inQueue ? (idx === state.cursor ? ' on' : '') : ' add'));
    b.appendChild(el('span', null, (inQueue ? '編輯' : '＋ 加入') + s.display_name));
    if (inQueue && state.assets[s.slot]) b.appendChild(el('i', 'ok', '✓'));
    b.title = inQueue ? '' : `把${s.display_name}一起加進這次部署`;
    b.addEventListener('click', () => {
      if (inQueue) {
        if (idx === state.cursor) return;
        state.cursor = idx;
      } else {
        addSlotToQueue(s.slot);
      }
      renderCrop();
    });
    box.appendChild(b);
  });
}

/* 中途補選版位：照規格順序插入，並把 mode 對回去（檔名與 ZIP 都吃 queue） */
function addSlotToQueue(slotId) {
  const order = platformSpec().slots.map((s) => s.slot);
  state.queue = [...state.queue, slotId].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  state.cursor = state.queue.indexOf(slotId);
  const m = platformSpec().modes.find(
    (m) => m.slots.length === state.queue.length && m.slots.every((s) => state.queue.includes(s)));
  if (m) state.mode = m.id;
  track('deploy_slot_add', { platform: state.platform, slot: slotId });
}

function renderGuides(s) {
  const svg = $('canvasGuides');
  svg.setAttribute('viewBox', `0 0 ${s.output.width} ${s.output.height}`);
  svg.innerHTML = '';
  const W = s.output.width, H = s.output.height;
  // 線寬與字級以 viewBox 寬度換算：橫幅 1584 寬在手機縮到兩成，固定線寬會細到看不見
  const sk = Math.max(2.5, W / 200);
  const fs = Math.round(Math.max(Math.min(W, H) * 0.045, W * 0.03));
  const dash = `${(sk * 5).toFixed(0)} ${(sk * 4).toFixed(0)}`;
  const TONE = { danger: '#B4655A', warn: '#C9A96E', safe: '#7FA37A', info: '#9E9A92' };

  s.guides.forEach((g) => {
    if (state.guidesOn[g.id] === false) return;
    const col = TONE[g.tone] || TONE.info;
    const geo = g.geometry;
    if (g.kind === 'circle_mask') {
      svg.appendChild(svgEl('path', {
        d: `M0,0 H${W} V${H} H0 Z M${geo.cx},${geo.cy - geo.r} a${geo.r},${geo.r} 0 1,0 0.01,0 Z`,
        fill: 'rgba(244,241,235,0.78)', 'fill-rule': 'evenodd'
      }));
      svg.appendChild(svgEl('circle', { cx: geo.cx, cy: geo.cy, r: geo.r, fill: 'none', stroke: '#8A6A33', 'stroke-width': sk * 1.1 }));
    } else if (g.kind === 'circle') {
      svg.appendChild(svgEl('circle', { cx: geo.cx, cy: geo.cy, r: geo.r, fill: 'none', stroke: col, 'stroke-width': sk, 'stroke-dasharray': dash }));
    } else if (g.kind === 'rect') {
      svg.appendChild(svgEl('rect', {
        x: geo.x, y: geo.y, width: geo.width, height: geo.height,
        fill: g.tone === 'danger' ? 'rgba(180,101,90,0.28)' : 'rgba(127,163,122,0.16)',
        stroke: col, 'stroke-width': sk,
        'stroke-dasharray': g.tone === 'safe' ? dash : 'none'
      }));
      svg.appendChild(svgText(geo.x + geo.width / 2, geo.y + geo.height / 2 + fs * 0.35, g.label, fs, col));
    } else if (g.kind === 'outside_rect') {
      svg.appendChild(svgEl('rect', { x: 0, y: 0, width: geo.x, height: H, fill: 'rgba(244,241,235,0.8)' }));
      svg.appendChild(svgEl('rect', { x: geo.x + geo.width, y: 0, width: W - geo.x - geo.width, height: H, fill: 'rgba(244,241,235,0.8)' }));
      svg.appendChild(svgEl('rect', { x: geo.x + 1, y: 1, width: geo.width - 2, height: H - 2, fill: 'none', stroke: col, 'stroke-width': sk * 0.85, 'stroke-dasharray': dash }));
      svg.appendChild(svgText(geo.x / 2, H / 2, '手機裁掉', Math.round(fs * 0.8), '#93702C'));
    } else if (g.kind === 'crosshair') {
      svg.appendChild(svgEl('line', { x1: geo.cx, y1: 0, x2: geo.cx, y2: H, stroke: col, 'stroke-width': sk * 0.55, 'stroke-dasharray': dash }));
      svg.appendChild(svgEl('line', { x1: 0, y1: geo.cy, x2: W, y2: geo.cy, stroke: col, 'stroke-width': sk * 0.55, 'stroke-dasharray': dash }));
    } else if (g.kind === 'avatar_live') {
      /* 真實疊加：把已裁好的頭像（含姓名）直接疊在裁切畫面上 */
      const avUrl = state.assets.avatar ? croppedDataURL('avatar', 300) : null;
      if (avUrl) {
        const clipId = 'gclip_' + g.id;
        const defs = svgEl('defs', {});
        const clip = svgEl('clipPath', { id: clipId });
        clip.appendChild(svgEl('circle', { cx: geo.cx, cy: geo.cy, r: geo.r }));
        defs.appendChild(clip);
        svg.appendChild(defs);
        const img = svgEl('image', {
          x: geo.cx - geo.r, y: geo.cy - geo.r, width: geo.r * 2, height: geo.r * 2,
          'clip-path': `url(#${clipId})`, preserveAspectRatio: 'xMidYMid slice'
        });
        img.setAttribute('href', avUrl);
        svg.appendChild(img);
        svg.appendChild(svgEl('circle', { cx: geo.cx, cy: geo.cy, r: geo.r, fill: 'none', stroke: 'rgba(10,10,10,0.55)', 'stroke-width': sk * 1.6 }));
      } else {
        svg.appendChild(svgEl('circle', { cx: geo.cx, cy: geo.cy, r: geo.r, fill: 'rgba(10,10,10,0.35)', stroke: col, 'stroke-width': sk, 'stroke-dasharray': dash }));
        svg.appendChild(svgText(geo.cx, geo.cy + fs * 0.35, '頭像', fs, col));
      }
      if (g.show_name) {
        const cfg = platformSpec().stage;
        const nm = svgText(geo.cx, geo.cy + geo.r + fs * 2.1,
          state.name.trim() || (cfg.placeholder && cfg.placeholder.name) || '您的姓名', Math.round(fs * 1.35), '#F5F1E8');
        nm.setAttribute('paint-order', 'stroke');
        nm.setAttribute('stroke', 'rgba(0,0,0,0.55)');
        nm.setAttribute('stroke-width', sk * 0.9);
        svg.appendChild(nm);
        const st = svgText(geo.cx, geo.cy + geo.r + fs * 3.6,
          state.headline.trim() || (cfg.placeholder && cfg.placeholder.headline) || '狀態訊息', Math.round(fs * 0.9), '#CBC8C1');
        st.setAttribute('paint-order', 'stroke');
        st.setAttribute('stroke', 'rgba(0,0,0,0.55)');
        st.setAttribute('stroke-width', sk * 0.7);
        svg.appendChild(st);
      }
    }
  });
}

function renderGuideToggles(s) {
  const box = $('guideToggles');
  box.innerHTML = '';
  s.guides.forEach((g) => {
    if (state.guidesOn[g.id] === undefined) state.guidesOn[g.id] = g.default_on !== false;
    const b = el('button', 'gt' + (state.guidesOn[g.id] ? ' on' : ''));
    b.setAttribute('aria-pressed', String(!!state.guidesOn[g.id]));
    b.dataset.tone = g.tone;
    b.title = g.description || '';
    b.appendChild(el('span', 'sw-dot'));
    b.appendChild(el('span', null, g.label));
    b.addEventListener('click', () => {
      state.guidesOn[g.id] = !state.guidesOn[g.id];
      renderGuides(s);
      renderGuideToggles(s);
    });
    box.appendChild(b);
  });
}

function renderPanelStatic(s) {
  $('pnlPurpose').textContent = s.card.purpose;
  const good = $('pnlGood'); good.innerHTML = '';
  s.card.good_for.forEach((t) => good.appendChild(el('li', null, t)));
  const avoid = $('pnlAvoid'); avoid.innerHTML = '';
  s.card.avoid.forEach((t) => avoid.appendChild(el('li', null, t)));
  const adv = $('pnlAdvice'); adv.innerHTML = '';
  s.advice.forEach((t) => adv.appendChild(el('li', null, t)));
  $('resOutput').textContent = `${s.output.width} × ${s.output.height}`;
  buildMiniPreviews(s);
}

/* ---- 隨拖拉即時更新的讀數與預覽 ---- */
function refreshReadouts(s, asset) {
  if (!asset) {
    $('resSource').textContent = '－';
    $('resEffective').textContent = '－';
    setStatus('idle', '還沒放照片', '放上照片後，馬上檢查尺寸夠不夠這個版位用。');
    $('btnToNext').disabled = true;
    drawMiniPreviews(s, null);
    return;
  }
  $('resSource').textContent = `${asset.naturalW} × ${asset.naturalH}` + (asset.downsampled ? '（已降採樣處理）' : '');
  const c = cropRect(asset, s);
  const effW = Math.round(c.sw * asset.srcRatio);
  const effH = Math.round(c.sh * asset.srcRatio);
  $('resEffective').textContent = `${effW} × ${effH}`;
  const r = judge(effW, s);
  setStatus(r.tone, r.label, r.msg);
  $('btnToNext').disabled = false;
  drawMiniPreviews(s, asset);
}

function judge(effW, s) {
  const t = s.resolution_tiers;
  const st = SPECS.index.resolution_status;
  const need = s.output.width;
  if (effW >= t.good) return { tone: st.good.tone, label: st.good.label, msg: `尺寸夠用：裁切後寬 ${effW}px，這個版位只需要 ${need}px。` };
  if (effW >= t.acceptable) return { tone: st.acceptable.tone, label: st.acceptable.label, msg: `裁切後只保留 ${effW}px，此版位建議至少 ${need}px。手機可接受，桌面可能略糊。請減少放大比例，或更換原始檔。` };
  if (effW >= t.poor) return { tone: st.poor.tone, label: st.poor.label, msg: `裁切後只保留 ${effW}px，低於此版位建議的 ${need}px。請減少放大比例，或更換解析度更高的原始檔。` };
  return { tone: st.unusable.tone, label: st.unusable.label, msg: `裁切後只保留 ${effW}px，低於最低需求 ${s.minimum_effective.width}px。請減少放大比例，或更換原始檔。` };
}

/* 螢幕報讀：拖曳時訊息每格都在變，只在「判斷結果」換檔時念一次，避免洗版 */
let srLast = '';
function setStatus(tone, label, msg) {
  const chip = $('statusChip');
  chip.dataset.tone = tone;
  chip.textContent = label;
  $('statusMsg').textContent = msg;
  if (label !== srLast) {
    srLast = label;
    $('srStatus').textContent = `尺寸檢查：${label}`;
  }
}

/* ---- 即時成品預覽（canvas，畫的是真正的裁切結果） ---- */
let miniCanvases = [];
function buildMiniPreviews(s) {
  const box = $('miniPreviews');
  box.innerHTML = '';
  miniCanvases = [];
  const circle = s.display_shape === 'circle';
  const sizes = circle ? (platformSpec().stage.small_preview_sizes || [96, 48, 32]) : [240];
  // 手機縮小顯示尺寸（標註維持平台實際 px）
  const scale = window.matchMedia('(max-width: 640px)').matches ? 0.72 : 1;

  sizes.forEach((px) => {
    const w = Math.round(px * scale);
    const h = circle ? w : Math.round(w * s.output.height / s.output.width);
    const m = el('div', 'mini');
    const cv = document.createElement('canvas');
    cv.className = 'box' + (circle ? ' circle' : '');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = w * dpr; cv.height = h * dpr;
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    m.appendChild(cv);
    m.appendChild(el('div', 'cap', circle ? `${px}px` : s.display_name));
    box.appendChild(m);
    miniCanvases.push(cv);
  });
}

function drawMiniPreviews(s, asset) {
  miniCanvases.forEach((cv) => {
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (!asset) return;
    const c = cropRect(asset, s);
    ctx.drawImage(asset.img, c.sx, c.sy, c.sw, c.sh, 0, 0, cv.width, cv.height);
  });
}

/* ---- 上傳 ---- */
const dropzone = $('dropzone');
const filePicker = $('filePicker');

dropzone.addEventListener('click', () => filePicker.click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); filePicker.click(); }
});
$('btnReplace').addEventListener('click', () => filePicker.click());
$('btnReuseReplace').addEventListener('click', () => filePicker.click());
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('drag'); }));
dropzone.addEventListener('drop', (e) => { if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });
filePicker.addEventListener('change', (e) => {
  if (e.target.files && e.target.files[0]) handleFile(e.target.files[0]);
  filePicker.value = '';
});

async function handleFile(file) {
  const isHeic = /\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type);

  if (file.size > MAX_FILE_BYTES) {
    setStatus('danger', '檔案過大', `單檔上限 ${MAX_FILE_MB}MB，這個檔案 ${(file.size / 1048576).toFixed(1)}MB。請改用稍小的版本。`);
    return;
  }
  if (!isHeic && file.type && !ACCEPT_TYPES.includes(file.type)) {
    setStatus('danger', '格式不支援', '支援 JPG／PNG／WebP／HEIC。請確認檔案格式後再試一次。');
    return;
  }

  let blob = file;
  if (isHeic && !(await canDecode(file))) {
    setStatus('warn', 'HEIC 轉檔中', '這台裝置的瀏覽器無法直接讀取 HEIC，正在本機轉檔，請稍候。');
    try { blob = await convertHeic(file); }
    catch (err) {
      setStatus('danger', 'HEIC 轉檔失敗', '請在 iPhone 相簿選擇「編輯後拷貝」輸出 JPG，或改用雲端交付的原始 JPG 檔。');
      return;
    }
  }

  let img;
  try { img = await decodeImage(blob); }
  catch (err) {
    setStatus('danger', '圖片無法讀取', '檔案可能已損壞或不是有效的影像。請更換檔案再試一次。');
    return;
  }

  const slot = currentSlotId();
  const prev = state.assets[slot];
  if (prev && prev.url) URL.revokeObjectURL(prev.url);

  // 超大圖降採樣成工作圖（避免 iOS canvas 面積上限）；原始尺寸照實顯示
  const natW = img.naturalWidth, natH = img.naturalHeight;
  let work = img, workW = natW, workH = natH, downsampled = false;
  if (natW * natH > MAX_WORK_PIXELS) {
    const k = Math.sqrt(MAX_WORK_PIXELS / (natW * natH));
    workW = Math.round(natW * k); workH = Math.round(natH * k);
    const cv = document.createElement('canvas');
    cv.width = workW; cv.height = workH;
    cv.getContext('2d').drawImage(img, 0, 0, workW, workH);
    work = cv;
    downsampled = true;
  }

  state.assets[slot] = {
    img: work,
    url: URL.createObjectURL(blob),
    naturalW: natW, naturalH: natH,
    workW, workH,
    srcRatio: natW / workW,     // 工作圖像素 → 原始像素的換算
    downsampled,
    transform: { zoom: 1, nx: 0, ny: 0 },
    platform: state.platform,   // 上傳時所在平台；換平台沿用時顯示提示
    dirty: true
  };

  track('deploy_upload', { platform: state.platform, slot, w: natW, h: natH });
  renderCrop();
  resetTransform(state.assets[slot]);   // 置中；同步做，不等 rAF（分頁在背景時 rAF 不會觸發）
  applyTransform();
}

function decodeImage(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const im = new Image();
    im.onload = () => { res(im); };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('decode')); };
    im.src = url;
  });
}
function canDecode(file) {
  return decodeImage(file).then(() => true).catch(() => false);
}

let heicLoading = null;
function loadHeicLib() {
  if (window.heic2any) return Promise.resolve();
  if (heicLoading) return heicLoading;
  heicLoading = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = HEIC_LIB;
    sc.onload = res; sc.onerror = rej;
    document.head.appendChild(sc);
  });
  return heicLoading;
}
async function convertHeic(file) {
  await loadHeicLib();
  const out = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.95 });
  return Array.isArray(out) ? out[0] : out;
}

/* ---- 裁切頁按鈕 ---- */
$('btnBackPick').addEventListener('click', () => go('pick'));
$('btnToNext').addEventListener('click', () => {
  const asset = currentAsset();
  const s = currentSlot();
  const c = cropRect(asset, s);
  track('deploy_crop_done', {
    platform: state.platform, slot: currentSlotId(),
    zoom: Math.round(asset.transform.zoom * 100),
    effective_w: Math.round(c.sw * asset.srcRatio)
  });
  if (state.cursor < state.queue.length - 1) {
    state.cursor++;
    renderCrop();
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else {
    go('stage');
  }
});
$('btnReset').addEventListener('click', () => {
  const a = currentAsset();
  if (!a) return;
  resetTransform(a);
  $('zoom').value = 100;
  $('zoomVal').textContent = '100%';
  applyTransform();
});
$('zoom').addEventListener('input', (e) => {
  const a = currentAsset();
  if (!a) return;
  const f = frameSize();
  zoomAt(a, Number(e.target.value) / 100, f.w / 2, f.h / 2);
  scheduleApply();
});

/* ================= §8 舞台畫面 ================= */
/* 手機進來預設看手機版（原本一律桌面版，手機使用者要自己切） */
if (window.matchMedia('(max-width: 640px)').matches) state.stageView = 'mobile';
function syncStageSwitch() {
  document.querySelectorAll('.sw').forEach((x) => {
    const on = x.dataset.view === state.stageView;
    x.classList.toggle('on', on);
    x.setAttribute('aria-pressed', String(on));
  });
}
document.querySelectorAll('.sw').forEach((b) => {
  b.addEventListener('click', () => {
    state.stageView = b.dataset.view;
    renderStage();
  });
});
$('fieldName').addEventListener('input', (e) => { state.name = e.target.value; renderStage(); });
$('fieldHeadline').addEventListener('input', (e) => { state.headline = e.target.value; renderStage(); });
$('chkCompare').addEventListener('change', (e) => { state.compare = e.target.checked; renderStage(); });

/* 舞台與下載都用真正的裁切結果，不是原圖 */
function croppedDataURL(slotId, maxW) {
  const asset = state.assets[slotId];
  if (!asset) return null;
  const s = slotSpec(slotId);
  const key = 'preview_' + maxW;
  if (!asset.dirty && asset[key]) return asset[key];
  const w = Math.min(maxW, s.output.width);
  const h = Math.round(w * s.output.height / s.output.width);
  asset[key] = renderCropCanvas(slotId, w, h).toDataURL('image/jpeg', 0.9);
  return asset[key];
}

function renderCropCanvas(slotId, w, h) {
  const asset = state.assets[slotId];
  const s = slotSpec(slotId);
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  const c = cropRect(asset, s);
  ctx.drawImage(asset.img, c.sx, c.sy, c.sw, c.sh, 0, 0, w, h);
  return cv;
}

/* 效果預覽模板：由平台 JSON 的 stage.template 決定畫什麼版面。
   profile_header＝封面＋壓在上面的圓形頭像（LinkedIn／Facebook）
   resume_card   ＝履歷版面＋平台實際顯示尺寸 1:1 檢視（人力銀行） */
const STAGE_TEMPLATES = {
  profile_header: mockProfile,
  resume_card: mockResumeCard,
  avatar_matrix: mockAvatarMatrix,
  line_profile: mockLineProfile,
  ig_grid: mockIgGrid,
  yt_channel: mockYtChannel,
  gbp_card: mockGbpCard
};
/* 桌面／手機切換與 A/B 對這些模板沒有意義 */
const SINGLE_VIEW_TEMPLATES = ['avatar_matrix', 'line_profile', 'ig_grid', 'yt_channel', 'gbp_card'];
const HEADLINE_LABEL = { line_profile: '狀態訊息', ig_grid: '簡介', resume_card: '應徵職務', gbp_card: '商家類別' };

function renderStage() {
  const cfg = platformSpec().stage;
  const area = $('stageArea');
  area.innerHTML = '';
  const tpl = cfg.template || 'profile_header';
  const draw = STAGE_TEMPLATES[tpl] || mockProfile;
  const single = SINGLE_VIEW_TEMPLATES.includes(tpl);
  $('stageSwitch').hidden = single;
  $('compareLabel').hidden = single;
  syncStageSwitch();
  /* 第二個欄位在各平台代表的東西不同；頭像組、YouTube 的模擬畫面用不到，直接收起 */
  const hl = HEADLINE_LABEL[tpl] || '職稱';
  $('headlineLabel').hidden = tpl === 'avatar_matrix' || tpl === 'yt_channel';   // 這兩個模擬畫面不吃這個欄位
  $('headlineLabel').querySelector('span').textContent = hl;
  $('nameLabel').querySelector('span').textContent = tpl === 'gbp_card' ? '商家名稱' : '姓名';
  const ph = (cfg.placeholder && cfg.placeholder.headline) || '';
  $('fieldHeadline').placeholder = !ph || ph.includes('例：') ? ph : `例：${ph}`;
  const views = single ? ['desktop'] : (state.compare ? ['desktop', 'mobile'] : [state.stageView]);
  views.forEach((v) => area.appendChild(draw(cfg, v)));
  /* 預覽說明依平台而異（頭像疊橫幅、履歷小圖、九宮格…要看的東西不一樣），
     文案放各平台 JSON 的 stage.intro，別再寫死在 HTML。沒寫時用通用句。 */
  $('stageIntro').textContent = cfg.intro
    || '這是正式下載前的必要步驟。單看裁切框，看不出照片進入平台版面後的實際樣子。';
  $('stageNote').textContent = cfg.disclaimer;
  renderStageActions();
  state.queue.forEach((slot) => { const a = state.assets[slot]; if (a) a.dirty = false; });
  track('deploy_stage_view', { platform: state.platform, view: state.stageView, compare: state.compare });
}

function mockProfile(cfg, view) {
  const c = cfg[view];
  const bannerSpec = slotSpec('banner');
  const avatarUrl = croppedDataURL('avatar', 400);
  const bannerUrl = croppedDataURL('banner', 1200);

  const wrapEl = el('div', 'mock-wrap');
  const card = el('div', 'mock' + (view === 'mobile' ? ' phone' : ''));

  const band = el('div', 'mock-banner');
  band.style.aspectRatio = view === 'mobile'
    ? `${Math.round(bannerSpec.output.width * c.banner_visible_ratio)} / ${bannerSpec.output.height}`
    : `${bannerSpec.output.width} / ${bannerSpec.output.height}`;
  if (bannerUrl) {
    const i = el('img'); i.src = bannerUrl; i.alt = ''; band.appendChild(i);
  } else {
    band.appendChild(el('div', 'ph-fill', '尚未設定橫幅'));
  }

  const av = el('div', 'mock-avatar');
  av.style.width = (c.avatar_diameter_ratio * 100) + '%';
  av.style.aspectRatio = '1 / 1';
  av.style.left = (c.avatar_left_ratio * 100) + '%';
  av.style.top = '100%';
  av.style.transform = `translateY(${-c.avatar_overlap_ratio * 100}%)`;
  if (avatarUrl) { const i = el('img'); i.src = avatarUrl; i.alt = ''; av.appendChild(i); }
  band.appendChild(av);
  card.appendChild(band);

  const body = el('div', 'mock-body');
  body.style.paddingTop = `calc(${(c.avatar_diameter_ratio * (1 - c.avatar_overlap_ratio) * 100).toFixed(2)}% + 0.8rem)`;
  body.appendChild(el('div', 'mock-name', state.name.trim() || cfg.placeholder.name));
  body.appendChild(el('div', 'mock-headline', state.headline.trim() || cfg.placeholder.headline));
  body.appendChild(el('div', 'mock-meta', cfg.placeholder.meta));
  const btns = el('div', 'mock-btns');
  ['建立關係', '訊息', '更多'].forEach((t) => btns.appendChild(el('i', null, t)));
  body.appendChild(btns);
  card.appendChild(body);

  wrapEl.appendChild(card);
  wrapEl.appendChild(el('div', 'mock-cap', view === 'desktop' ? '桌面版' : '手機版'));
  return wrapEl;
}

/* 履歷卡：照片放進履歷版面，另附平台實際顯示尺寸的 1:1 檢視 */
function mockResumeCard(cfg, view) {
  const c = cfg[view] || cfg.desktop;
  const wrapEl = el('div', 'mock-wrap');
  const card = el('div', 'mock resume' + (view === 'mobile' ? ' phone' : ''));

  state.queue.forEach((slotId) => {
    const s = slotSpec(slotId);
    const url = croppedDataURL(slotId, 600);

    const row = el('div', 'res-card');

    const photo = el('div', 'res-photo');
    photo.style.width = (c.photo_width_ratio * 100) + '%';
    photo.style.aspectRatio = `${s.output.width} / ${s.output.height}`;
    if (url) { const i = el('img'); i.src = url; i.alt = ''; photo.appendChild(i); }
    else photo.appendChild(el('div', 'ph-fill', '尚未設定'));
    row.appendChild(photo);

    const info = el('div', 'res-info');
    info.appendChild(el('div', 'res-plat', s.display_name));
    info.appendChild(el('div', 'mock-name', state.name.trim() || cfg.placeholder.name));
    info.appendChild(el('div', 'mock-headline', state.headline.trim() || cfg.placeholder.headline));
    info.appendChild(el('div', 'mock-meta', cfg.placeholder.meta));
    const lines = el('div', 'res-lines');
    [82, 96, 70].forEach((w) => { const l = el('span'); l.style.width = w + '%'; lines.appendChild(l); });
    info.appendChild(lines);
    row.appendChild(info);

    card.appendChild(row);

    // 平台實際顯示尺寸：1:1 檢視
    const px = (cfg.actual_size || {})[slotId];
    if (px && url) {
      const act = el('div', 'res-actual');
      const box = el('div', 'res-actual-box');
      box.style.width = px + 'px';
      box.style.height = Math.round(px * s.output.height / s.output.width) + 'px';
      const i = el('img'); i.src = url; i.alt = ''; box.appendChild(i);
      act.appendChild(box);
      act.appendChild(el('div', 'cap',
        `${s.display_name}　平台實際顯示尺寸 ${px}×${Math.round(px * s.output.height / s.output.width)}px`));
      card.appendChild(act);
    }
  });

  wrapEl.appendChild(card);
  wrapEl.appendChild(el('div', 'mock-cap', view === 'desktop' ? '桌面版' : '手機版'));
  return wrapEl;
}

/* LINE 頭像的位置與大小只有一個真相：背景版位 guides 裡的 avatar_live 座標。
   裁切疊層、效果預覽、預覽圖輸出三處都從這裡換算，才不會各畫各的。 */
function lineAvatarGeo() {
  const bg = slotSpec('background');
  const g = bg && bg.guides.find((x) => x.kind === 'avatar_live');
  if (g) return { cyr: g.geometry.cy / bg.output.height, rr: g.geometry.r / bg.output.width };
  return { cyr: platformSpec().stage.avatar_cy_ratio || 0.54, rr: 0.139 };
}

/* LINE 個人檔案：9:16 背景全屏、頭像與姓名疊在中央帶；佇列含 VOOM 時並排貼文卡 */
function mockLineProfile(cfg) {
  const wrapEl = el('div', 'mock-wrap wide');
  const row = el('div', 'line-stage');

  if (state.queue.includes('background') || state.queue.includes('avatar')) {
    const col = el('div', 'line-col');
    const phone = el('div', 'line-phone');
    const bgUrl = state.queue.includes('background') ? croppedDataURL('background', 720) : null;
    if (bgUrl) { const i = el('img'); i.src = bgUrl; i.alt = ''; i.className = 'line-bg'; phone.appendChild(i); }
    else phone.appendChild(el('div', 'ph-fill', '尚未設定背景'));

    const geo = lineAvatarGeo();
    const PHONE_W = 280;
    const avD = Math.round(PHONE_W * geo.rr * 2);

    // 頭像中心精準釘在 guide 座標上（translate -50% 只對頭像自己）
    const av = el('div', 'line-avatar');
    av.style.width = avD + 'px';
    av.style.height = avD + 'px';
    av.style.top = (geo.cyr * 100) + '%';
    const avUrl = state.queue.includes('avatar') ? croppedDataURL('avatar', 300) : null;
    if (avUrl) { const i = el('img'); i.src = avUrl; i.alt = ''; av.appendChild(i); }
    phone.appendChild(av);

    // 姓名區另外定位在頭像下緣
    const meta = el('div', 'line-meta');
    meta.style.top = `calc(${geo.cyr * 100}% + ${Math.round(avD / 2) + 10}px)`;
    meta.appendChild(el('div', 'line-name', state.name.trim() || cfg.placeholder.name));
    meta.appendChild(el('div', 'line-status', state.headline.trim() || cfg.placeholder.headline));
    phone.appendChild(meta);

    col.appendChild(phone);
    col.appendChild(el('div', 'mock-cap', '個人檔案'));
    row.appendChild(col);
  }

  if (state.queue.includes('voom')) {
    const col = el('div', 'line-col');
    const card = el('div', 'voom-card');
    const head = el('div', 'voom-head');
    const av = el('div', 'voom-avatar');
    const avUrl = state.queue.includes('avatar') ? croppedDataURL('avatar', 120) : null;
    if (avUrl) { const i = el('img'); i.src = avUrl; i.alt = ''; av.appendChild(i); }
    head.appendChild(av);
    const ht = el('div');
    ht.appendChild(el('div', 'voom-name', state.name.trim() || cfg.placeholder.name));
    ht.appendChild(el('div', 'voom-time', '剛剛'));
    head.appendChild(ht);
    card.appendChild(head);

    const img = el('div', 'voom-img');
    const vUrl = croppedDataURL('voom', 700);
    if (vUrl) { const i = el('img'); i.src = vUrl; i.alt = ''; img.appendChild(i); }
    else img.appendChild(el('div', 'ph-fill', '尚未設定貼文圖'));
    card.appendChild(img);
    card.appendChild(el('div', 'voom-foot', '♡ 123　💬 8　↗ 分享'));

    col.appendChild(card);
    col.appendChild(el('div', 'mock-cap', 'VOOM'));
    row.appendChild(col);
  }

  wrapEl.appendChild(row);
  return wrapEl;
}

/* 頭像矩陣：同一張裁切在各平台常見顯示尺寸下並排檢視 */
function mockAvatarMatrix(cfg) {
  const url = croppedDataURL('avatar', 400);
  const wrapEl = el('div', 'mock-wrap wide');
  const card = el('div', 'mock matrix');

  platformSpec().export_targets.forEach((t) => {
    const tile = el('div', 'ax-tile' + (t.default_on ? '' : ' dim'));
    const box = el('div', 'ax-circle');
    box.style.width = t.display_px + 'px';
    box.style.height = t.display_px + 'px';
    if (url) { const i = el('img'); i.src = url; i.alt = ''; box.appendChild(i); }
    tile.appendChild(box);
    tile.appendChild(el('div', 'ax-label', t.label));
    tile.appendChild(el('div', 'ax-note', t.display_note));
    if (t.audience_note) tile.appendChild(el('div', 'ax-aud', t.audience_note));
    card.appendChild(tile);
  });

  wrapEl.appendChild(card);
  return wrapEl;
}

/* 裁切視窗：把一張完整輸出圖，只露出 crop 指定的那一塊。
   關鍵：CSS 的百分比 margin（含 marginTop）一律以「containing block 的寬」換算，
   所以只要把圖寬設成 srcW/crop.width，1 個原圖 px 就等於 (1/crop.width) 的容器寬，
   x、y 位移用同一個分母就對得準。yt_channel／gbp_card／ig_grid 共用這一支，
   別各自算各自的（LINE 頭像三處各算各的那個 bug 就是這樣來的）。 */
function cropWindowEl(url, crop, srcW, placeholderText) {
  const box = el('div', 'cropwin');
  box.style.aspectRatio = `${crop.width} / ${crop.height}`;
  if (!url) {
    box.appendChild(el('div', 'ph-fill', placeholderText || '尚未設定'));
    return box;
  }
  const i = el('img');
  i.src = url; i.alt = '';
  i.style.width = (srcW / crop.width * 100) + '%';
  i.style.marginLeft = (-crop.x / crop.width * 100) + '%';
  i.style.marginTop = (-crop.y / crop.width * 100) + '%';
  box.appendChild(i);
  return box;
}

/* Instagram：左邊動態貼文（4:5 原樣），右邊個人檔案九宮格（3:4 再裁一次）。
   兩邊並排才看得出「同一張照片在兩個地方不一樣」——這就是本平台存在的理由。 */
function mockIgGrid(cfg) {
  const g = cfg.grid;
  const postUrl = state.queue.includes('post') ? croppedDataURL('post', 720) : null;
  const avatarUrl = state.queue.includes('avatar') ? croppedDataURL('avatar', 300) : null;

  const wrapEl = el('div', 'mock-wrap wide');
  const row = el('div', 'ig-stage');

  /* --- 左：動態貼文 --- */
  if (state.queue.includes('post')) {
    const col = el('div', 'ig-col');
    const card = el('div', 'ig-post');
    const head = el('div', 'ig-post-head');
    const av = el('div', 'ig-post-av');
    if (avatarUrl) { const i = el('img'); i.src = avatarUrl; i.alt = ''; av.appendChild(i); }
    head.appendChild(av);
    head.appendChild(el('div', 'ig-post-name', state.name.trim() || cfg.placeholder.name));
    card.appendChild(head);

    const img = el('div', 'ig-post-img');
    if (postUrl) { const i = el('img'); i.src = postUrl; i.alt = ''; img.appendChild(i); }
    else img.appendChild(el('div', 'ph-fill', '尚未設定貼文'));
    card.appendChild(img);
    card.appendChild(el('div', 'ig-post-foot', '♡ 248　💬 12　↗'));

    col.appendChild(card);
    col.appendChild(el('div', 'mock-cap', '動態貼文　4:5 完整顯示'));
    row.appendChild(col);
  }

  /* --- 右：個人檔案九宮格 --- */
  const col2 = el('div', 'ig-col');
  const phone = el('div', 'ig-phone');

  const bar = el('div', 'ig-bar');
  const bav = el('div', 'ig-bar-av');
  if (avatarUrl) { const i = el('img'); i.src = avatarUrl; i.alt = ''; bav.appendChild(i); }
  bar.appendChild(bav);
  const bmeta = el('div', 'ig-bar-meta');
  bmeta.appendChild(el('div', 'ig-bar-name', state.name.trim() || cfg.placeholder.name));
  bmeta.appendChild(el('div', 'ig-bar-sub', state.headline.trim() || cfg.placeholder.headline));
  bmeta.appendChild(el('div', 'ig-bar-stat', cfg.placeholder.meta));
  bar.appendChild(bmeta);
  phone.appendChild(bar);

  const grid = el('div', 'ig-grid');
  const total = g.cols * g.rows;
  for (let n = 0; n < total; n++) {
    const cell = el('div', 'ig-cell');
    cell.style.aspectRatio = g.thumb_aspect;
    if (n === g.filled_index && postUrl) {
      const i = el('img'); i.src = postUrl; i.alt = '';
      cell.appendChild(i);
      cell.classList.add('on');
    }
    grid.appendChild(cell);
  }
  phone.appendChild(grid);

  col2.appendChild(phone);
  col2.appendChild(el('div', 'mock-cap', '個人檔案九宮格　3:4 左右再被裁'));
  row.appendChild(col2);

  wrapEl.appendChild(row);
  return wrapEl;
}

/* YouTube：頻道頁首（橫幅只露桌機可視帶）＋三裝置可視範圍對照。
   重點是讓人看到「上傳的整張」與「手機真的看得到的那一條」差多少。 */
function mockYtChannel(cfg) {
  const bs = state.queue.includes('banner') ? slotSpec('banner') : null;
  const bannerUrl = bs ? croppedDataURL('banner', 1280) : null;
  const avatarUrl = state.queue.includes('avatar') ? croppedDataURL('avatar', 300) : null;

  const wrapEl = el('div', 'mock-wrap wide');
  const col = el('div', 'yt-stage');

  /* --- 頻道頁首（桌機） --- */
  const card = el('div', 'yt-channel');
  const desk = (cfg.devices || []).find((d) => d.id === 'desktop');
  if (bs && desk) {
    card.appendChild(cropWindowEl(bannerUrl, desk.crop, bs.output.width, '尚未設定橫幅'));
  }
  const head = el('div', 'yt-head');
  const av = el('div', 'yt-av');
  if (avatarUrl) { const i = el('img'); i.src = avatarUrl; i.alt = ''; av.appendChild(i); }
  head.appendChild(av);
  const ht = el('div', 'yt-ht');
  ht.appendChild(el('div', 'yt-name', state.name.trim() || cfg.placeholder.name));
  ht.appendChild(el('div', 'yt-sub', cfg.placeholder.headline));
  ht.appendChild(el('div', 'yt-desc', state.headline.trim() || cfg.placeholder.meta));
  head.appendChild(ht);
  card.appendChild(head);
  col.appendChild(card);
  col.appendChild(el('div', 'mock-cap', '頻道頁首（桌機）'));

  /* --- 三裝置可視範圍 --- */
  if (bs) {
    const devRow = el('div', 'yt-devices');
    (cfg.devices || []).forEach((d) => {
      const box = el('div', 'yt-dev');
      box.appendChild(cropWindowEl(bannerUrl, d.crop, bs.output.width, '尚未設定'));
      box.appendChild(el('div', 'yt-dev-label', d.label));
      box.appendChild(el('div', 'yt-dev-note', d.note));
      devRow.appendChild(box);
    });
    col.appendChild(devRow);
    col.appendChild(el('div', 'mock-cap', '同一張橫幅，三種裝置看到的範圍'));
  }

  wrapEl.appendChild(col);
  return wrapEl;
}

/* Google 商家檔案：搜尋知識面板示意卡＋封面在窄版面的裁切對照 */
function mockGbpCard(cfg) {
  const cs = state.queue.includes('cover') ? slotSpec('cover') : null;
  const coverUrl = cs ? croppedDataURL('cover', 900) : null;
  const logoUrl = state.queue.includes('logo') ? croppedDataURL('logo', 300) : null;

  const wrapEl = el('div', 'mock-wrap wide');
  const row = el('div', 'gbp-stage');

  const col = el('div', 'gbp-col');
  const card = el('div', 'gbp-card');
  const cover = el('div', 'gbp-cover');
  if (coverUrl) { const i = el('img'); i.src = coverUrl; i.alt = ''; cover.appendChild(i); }
  else cover.appendChild(el('div', 'ph-fill', '尚未設定封面'));
  card.appendChild(cover);

  const body = el('div', 'gbp-body');
  const lg = el('div', 'gbp-logo');
  if (logoUrl) { const i = el('img'); i.src = logoUrl; i.alt = ''; lg.appendChild(i); }
  body.appendChild(lg);
  const bt = el('div', 'gbp-bt');
  bt.appendChild(el('div', 'gbp-name', state.name.trim() || cfg.placeholder.name));
  bt.appendChild(el('div', 'gbp-cat', state.headline.trim() || cfg.placeholder.headline));
  bt.appendChild(el('div', 'gbp-meta', cfg.placeholder.meta));
  body.appendChild(bt);
  card.appendChild(body);

  col.appendChild(card);
  col.appendChild(el('div', 'mock-cap', '搜尋商家資訊卡（示意）'));
  row.appendChild(col);

  if (cs) {
    const col2 = el('div', 'gbp-col narrow');
    col2.appendChild(cropWindowEl(coverUrl, cs.mobile_crop, cs.output.width, '尚未設定封面'));
    col2.appendChild(el('div', 'mock-cap', '窄版面裁切（保守估計）'));
    row.appendChild(col2);
  }

  wrapEl.appendChild(row);
  return wrapEl;
}

/* 每個版位各給一顆返回鍵：從舞台看出問題，直接跳回那一張 */
function renderStageActions() {
  const box = $('stageActions');
  box.innerHTML = '';
  $('stageNext').innerHTML = '';   // 手機上一輪的主按鈕在這裡，不清會出現兩顆
  state.queue.forEach((slotId, i) => {
    const s = slotSpec(slotId);
    const b = el('button', 'btn btn-ghost', `返回編輯${s.display_name}`);
    b.addEventListener('click', () => { state.cursor = i; go('crop'); });
    box.appendChild(b);
  });
  const next = el('button', 'btn btn-gold', '確認，前往下載');
  next.addEventListener('click', () => go('export'));
  box.appendChild(next);
  placeStageNext();
}

/* 手機三顆按鈕全黏在底部會吃掉近 1/6 屏，只把主要動作固定在底部 */
const stageMQ = window.matchMedia('(max-width: 1080px)');   // 與裁切頁按鈕列同一個斷點
function placeStageNext() {
  const next = document.querySelector('#stageActions .btn-gold, #stageNext .btn-gold');
  if (!next) return;
  (stageMQ.matches ? $('stageNext') : $('stageActions')).appendChild(next);
  $('stageNext').hidden = !stageMQ.matches;
}
stageMQ.addEventListener('change', placeStageNext);

/* ================= §9 輸出引擎 ================= */
function exportSlotBlob(slotId) {
  const s = slotSpec(slotId);
  const cv = renderCropCanvas(slotId, s.output.width, s.output.height);
  return new Promise((res) => cv.toBlob(res, s.output.file_format, s.output.quality));
}

/* 效果預覽圖：依平台模板合成一張可交付的圖 */
async function exportStageBlob() {
  const cfg = platformSpec().stage;
  const tpl = cfg.template || 'profile_header';
  if (tpl === 'resume_card') return exportResumeCardBlob(cfg);
  if (tpl === 'avatar_matrix') return exportAvatarMatrixBlob(cfg);
  if (tpl === 'line_profile') return exportLineProfileBlob(cfg);
  if (tpl === 'ig_grid') return exportIgGridBlob(cfg);
  if (tpl === 'yt_channel') return exportYtChannelBlob(cfg);
  if (tpl === 'gbp_card') return exportGbpCardBlob(cfg);
  return exportProfileHeaderBlob(cfg);
}

async function exportLineProfileBlob(cfg) {
  const hasProfile = state.queue.includes('background') || state.queue.includes('avatar');
  const hasVoom = state.queue.includes('voom');
  const pad = 70, phoneW = 540, phoneH = 960, voomW = 620;
  const W = pad * 2 + (hasProfile ? phoneW : 0) + (hasProfile && hasVoom ? pad : 0) + (hasVoom ? voomW : 0);
  const H = phoneH + pad * 2;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);

  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }
  ctx.textBaseline = 'alphabetic';

  let x = pad;
  if (hasProfile) {
    if (state.assets.background) {
      ctx.drawImage(renderCropCanvas('background', phoneW, phoneH), x, pad);
    } else {
      ctx.fillStyle = '#E9E5DC';
      ctx.fillRect(x, pad, phoneW, phoneH);
    }
    // 頭像＋姓名疊中央帶（位置與大小同 guide 座標）
    const geo = lineAvatarGeo();
    const cx = x + phoneW / 2;
    const cy = pad + phoneH * geo.cyr;
    const r = Math.round(phoneW * geo.rr);
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, r + 5, 0, Math.PI * 2); ctx.fillStyle = 'rgba(10,10,10,0.55)'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
    if (state.assets.avatar) ctx.drawImage(renderCropCanvas('avatar', r * 2, r * 2), cx - r, cy - r);
    else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(cx - r, cy - r, r * 2, r * 2); }
    ctx.restore();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#F5F1E8';
    ctx.font = '400 34px "Noto Serif TC", serif';
    ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 8;
    ctx.fillText(state.name.trim() || cfg.placeholder.name, cx, cy + r + 52);
    ctx.font = '400 22px "Noto Sans TC", sans-serif';
    ctx.fillStyle = '#CBC8C1';
    ctx.fillText(state.headline.trim() || cfg.placeholder.headline, cx, cy + r + 90);
    ctx.shadowBlur = 0;
    ctx.textAlign = 'left';
    x += phoneW + pad;
  }

  if (hasVoom) {
    const top = pad + 60;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(x, top, voomW, voomW + 150);
    // header
    const ar = 26, acx = x + 24 + ar, acy = top + 24 + ar;
    ctx.save();
    ctx.beginPath(); ctx.arc(acx, acy, ar, 0, Math.PI * 2); ctx.clip();
    if (state.assets.avatar) ctx.drawImage(renderCropCanvas('avatar', ar * 2, ar * 2), acx - ar, acy - ar);
    else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(acx - ar, acy - ar, ar * 2, ar * 2); }
    ctx.restore();
    ctx.fillStyle = '#1D1C1A';
    ctx.font = '400 24px "Noto Sans TC", sans-serif';
    ctx.fillText(state.name.trim() || cfg.placeholder.name, x + 24 + ar * 2 + 16, acy - 2);
    ctx.fillStyle = '#6F6B64';
    ctx.font = '400 18px "Noto Sans TC", sans-serif';
    ctx.fillText('剛剛', x + 24 + ar * 2 + 16, acy + 24);
    // image
    const iy = top + 24 + ar * 2 + 20;
    if (state.assets.voom) ctx.drawImage(renderCropCanvas('voom', voomW - 48, voomW - 48), x + 24, iy);
    else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(x + 24, iy, voomW - 48, voomW - 48); }
    ctx.fillStyle = '#6F6B64';
    ctx.font = '400 20px "Noto Sans TC", sans-serif';
    ctx.fillText('♡ 123　💬 8　↗ 分享', x + 24, iy + voomW - 48 + 42);
  }

  stageFooter(ctx, cfg, pad, W, H);

  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

async function exportAvatarMatrixBlob(cfg) {
  const targets = platformSpec().export_targets;
  const W = 1600, pad = 70, cell = Math.floor((W - pad * 2) / targets.length);
  const H = 460;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);

  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#1D1C1A';
  ctx.font = '400 40px "Noto Serif TC", serif';
  ctx.fillText(state.name.trim() || cfg.placeholder.name, pad, 88);
  ctx.fillStyle = '#8A6A33';
  ctx.font = '400 22px "Noto Sans TC", sans-serif';
  ctx.fillText('商務頭像組｜各平台常見顯示尺寸', pad, 126);

  targets.forEach((t, i) => {
    const cx = pad + cell * i + cell / 2;
    const cy = 240;
    const r = t.display_px / 2 * 1.6;   // 輸出圖放大 1.6 倍以便閱讀，比例關係不變
    if (state.assets.avatar) {
      const ac = renderCropCanvas('avatar', Math.ceil(r * 2), Math.ceil(r * 2));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(ac, cx - r, cy - r, r * 2, r * 2);
      ctx.restore();
    }
    ctx.fillStyle = '#46433E';
    ctx.font = '400 19px "Noto Sans TC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(t.label.length > 10 ? t.label.slice(0, 9) + '…' : t.label, cx, 340);
    ctx.fillStyle = '#6F6B64';
    ctx.font = '400 16px "Noto Sans TC", sans-serif';
    ctx.fillText(t.display_note, cx, 368);
    ctx.textAlign = 'left';
  });

  ctx.fillStyle = '#6F6B64';
  ctx.font = '400 18px "Noto Sans TC", sans-serif';
  ctx.fillText(cfg.disclaimer, pad, H - 26);

  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

/* 把某版位的輸出圖，只取 crop 那一塊畫進畫布（等比縮到 dw×dh）。
   與 cropWindowEl 是同一套換算，只是換成 canvas。 */
function drawCropped(ctx, slotId, crop, dx, dy, dw) {
  const s = slotSpec(slotId);
  const dh = Math.round(dw * crop.height / crop.width);
  if (!state.assets[slotId]) {
    ctx.fillStyle = '#E9E5DC';
    ctx.fillRect(dx, dy, dw, dh);
    return dh;
  }
  const full = renderCropCanvas(slotId, s.output.width, s.output.height);
  ctx.drawImage(full, crop.x, crop.y, crop.width, crop.height, dx, dy, dw, dh);
  return dh;
}

function stageHeader(ctx, cfg, pad, title) {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#1D1C1A';
  ctx.font = '400 40px "Noto Serif TC", serif';
  ctx.fillText(state.name.trim() || cfg.placeholder.name, pad, 88);
  ctx.fillStyle = '#8A6A33';
  ctx.font = '400 22px "Noto Sans TC", sans-serif';
  ctx.fillText(title, pad, 126);
}

function stageFooter(ctx, cfg, pad, W, H) {
  ctx.fillStyle = '#6F6B64';
  ctx.font = '400 18px "Noto Sans TC", sans-serif';
  ctx.textAlign = 'left';
  // 放不下就折成兩行（往上長），不截斷：免責說明要完整
  const max = W - pad * 2;
  const text = cfg.disclaimer;
  let cut = text.length;
  while (cut > 1 && ctx.measureText(text.slice(0, cut)).width > max) cut--;
  if (cut < text.length) {
    ctx.fillText(text.slice(0, cut), pad, H - 52);
    ctx.fillText(text.slice(cut), pad, H - 26);
  } else {
    ctx.fillText(text, pad, H - 26);
  }
}

/* IG：左貼文（4:5）右九宮格（3:4），一眼看出同一張照片被裁掉哪裡 */
async function exportIgGridBlob(cfg) {
  const g = cfg.grid;
  const pad = 70, gap = 60;
  const postW = 520, postH = Math.round(postW * 5 / 4);
  const cellW = 200, cellH = Math.round(cellW * 4 / 3), cellGap = 8;
  const gridW = cellW * g.cols + cellGap * (g.cols - 1);
  const W = pad * 2 + postW + gap + gridW;
  const gridH = cellH * g.rows + cellGap * (g.rows - 1);
  const top = 170;
  const H = top + Math.max(postH, gridH) + 110;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);
  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }
  stageHeader(ctx, cfg, pad, 'Instagram｜動態貼文 vs 個人檔案九宮格');

  const ps = state.queue.includes('post') ? slotSpec('post') : null;
  if (ps) {
    drawCropped(ctx, 'post', { x: 0, y: 0, width: ps.output.width, height: ps.output.height }, pad, top, postW);
  } else {
    ctx.fillStyle = '#E9E5DC'; ctx.fillRect(pad, top, postW, postH);
  }
  ctx.fillStyle = '#46433E';
  ctx.font = '400 19px "Noto Sans TC", sans-serif';
  ctx.fillText('動態貼文　4:5 完整顯示', pad, top + postH + 34);

  const gx = pad + postW + gap;
  for (let n = 0; n < g.cols * g.rows; n++) {
    const cx = gx + (n % g.cols) * (cellW + cellGap);
    const cy = top + Math.floor(n / g.cols) * (cellH + cellGap);
    if (n === g.filled_index && ps) {
      // 3:4 縮圖＝從 4:5 原圖水平置中裁到 height×3/4
      const cw = Math.round(ps.output.height * 3 / 4);
      drawCropped(ctx, 'post',
        { x: Math.round((ps.output.width - cw) / 2), y: 0, width: cw, height: ps.output.height },
        cx, cy, cellW);
    } else {
      ctx.fillStyle = '#E9E5DC';
      ctx.fillRect(cx, cy, cellW, cellH);
    }
  }
  ctx.fillStyle = '#93702C';
  ctx.font = '400 19px "Noto Sans TC", sans-serif';
  ctx.fillText('個人檔案九宮格　3:4 左右再被裁', gx, top + gridH + 34);

  stageFooter(ctx, cfg, pad, W, H);
  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

/* YouTube：三裝置可視範圍上下堆疊，比例真實，落差自己會說話 */
async function exportYtChannelBlob(cfg) {
  const pad = 70, W = 1600, inner = W - pad * 2;
  const devices = cfg.devices || [];
  const bs = state.queue.includes('banner') ? slotSpec('banner') : null;

  let H = 170;
  const rows = devices.map((d) => {
    const dw = Math.round(inner * d.crop.width / 2560);
    const dh = Math.round(dw * d.crop.height / d.crop.width);
    H += dh + 76;
    return { d, dw, dh };
  });
  H += 60;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);
  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }
  stageHeader(ctx, cfg, pad, 'YouTube 頻道橫幅｜同一張圖，三種裝置看到的範圍');

  let y = 170;
  rows.forEach(({ d, dw, dh }) => {
    if (bs) drawCropped(ctx, 'banner', d.crop, pad, y, dw);
    else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(pad, y, dw, dh); }
    ctx.strokeStyle = 'rgba(0,0,0,0.14)';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad + 0.5, y + 0.5, dw - 1, dh - 1);
    ctx.fillStyle = '#1D1C1A';
    ctx.font = '400 22px "Noto Sans TC", sans-serif';
    ctx.fillText(d.label, pad, y + dh + 32);
    ctx.fillStyle = '#6F6B64';
    ctx.font = '400 18px "Noto Sans TC", sans-serif';
    ctx.fillText(d.note, pad + 80, y + dh + 32);
    y += dh + 76;
  });

  stageFooter(ctx, cfg, pad, W, H);
  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

/* Google 商家：搜尋資訊卡示意＋窄版面裁切對照 */
async function exportGbpCardBlob(cfg) {
  const pad = 70, W = 1600;
  const cardW = 860;
  const cs = state.queue.includes('cover') ? slotSpec('cover') : null;
  const coverH = Math.round(cardW * 9 / 16);
  const top = 170;
  const bodyH = 150;
  const narrowW = W - pad * 2 - cardW - 60;
  const H = top + coverH + bodyH + 110;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);
  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }
  stageHeader(ctx, cfg, pad, 'Google 商家檔案｜搜尋資訊卡示意');

  if (cs) drawCropped(ctx, 'cover', { x: 0, y: 0, width: cs.output.width, height: cs.output.height }, pad, top, cardW);
  else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(pad, top, cardW, coverH); }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(pad, top + coverH, cardW, bodyH);
  const lr = 46, lcx = pad + 40 + lr, lcy = top + coverH + 75;
  ctx.save();
  ctx.beginPath(); ctx.arc(lcx, lcy, lr, 0, Math.PI * 2); ctx.clip();
  if (state.assets.logo) ctx.drawImage(renderCropCanvas('logo', lr * 2, lr * 2), lcx - lr, lcy - lr);
  else { ctx.fillStyle = '#E9E5DC'; ctx.fillRect(lcx - lr, lcy - lr, lr * 2, lr * 2); }
  ctx.restore();

  const tx = lcx + lr + 28;
  ctx.fillStyle = '#1D1C1A';
  ctx.font = '400 30px "Noto Serif TC", serif';
  ctx.fillText(state.name.trim() || cfg.placeholder.name, tx, lcy - 8);
  ctx.fillStyle = '#46433E';
  ctx.font = '400 20px "Noto Sans TC", sans-serif';
  ctx.fillText(state.headline.trim() || cfg.placeholder.headline, tx, lcy + 24);
  ctx.fillStyle = '#6F6B64';
  ctx.font = '400 18px "Noto Sans TC", sans-serif';
  ctx.fillText(cfg.placeholder.meta, tx, lcy + 54);

  if (cs && narrowW > 160) {
    const nx = pad + cardW + 60;
    const nh = drawCropped(ctx, 'cover', cs.mobile_crop, nx, top, narrowW);
    ctx.fillStyle = '#93702C';
    ctx.font = '400 19px "Noto Sans TC", sans-serif';
    ctx.fillText('窄版面裁切（保守估計）', nx, top + nh + 34);
  }

  stageFooter(ctx, cfg, pad, W, H);
  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

async function exportResumeCardBlob(cfg) {
  const W = 1600;
  const pad = 70;
  const ph = 370;            // 左側照片高度
  const gap = 60;
  // 每列高度要容下右側的 1:1 實際尺寸圖，否則會壓到下一列與底部說明
  const rows = state.queue.map((slotId) => {
    const s = slotSpec(slotId);
    const px = (cfg.actual_size || {})[slotId];
    const ah = px && state.assets[slotId] ? Math.round(px * s.output.height / s.output.width) : 0;
    return Math.max(ph, ah ? 240 + ah : 200) + gap;
  });
  const tops = rows.map((_, i) => pad + rows.slice(0, i).reduce((a, b) => a + b, 0));
  const H = pad * 2 + rows.reduce((a, b) => a + b, 0);

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);

  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }

  state.queue.forEach((slotId, i) => {
    const s = slotSpec(slotId);
    const top = tops[i];
    const pw = Math.round(ph * s.output.width / s.output.height);

    if (state.assets[slotId]) {
      ctx.drawImage(renderCropCanvas(slotId, pw, ph), pad, top);
    } else {
      ctx.fillStyle = '#E9E5DC';
      ctx.fillRect(pad, top, pw, ph);
    }

    const tx = pad + pw + 60;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#8A6A33';
    ctx.font = '400 24px "Noto Sans TC", sans-serif';
    ctx.fillText(`${s.display_name}　${s.output.width}×${s.output.height}`, tx, top + 40);
    ctx.fillStyle = '#1D1C1A';
    ctx.font = '400 44px "Noto Serif TC", serif';
    ctx.fillText(state.name.trim() || cfg.placeholder.name, tx, top + 108);
    ctx.fillStyle = '#46433E';
    ctx.font = '400 26px "Noto Serif TC", serif';
    ctx.fillText(state.headline.trim() || cfg.placeholder.headline, tx, top + 156);
    ctx.fillStyle = '#6F6B64';
    ctx.font = '400 21px "Noto Sans TC", sans-serif';
    ctx.fillText(cfg.placeholder.meta, tx, top + 200);

    // 平台實際顯示尺寸 1:1
    const px = (cfg.actual_size || {})[slotId];
    if (px && state.assets[slotId]) {
      const ah = Math.round(px * s.output.height / s.output.width);
      ctx.drawImage(renderCropCanvas(slotId, px, ah), tx, top + 240);
      ctx.fillStyle = '#6F6B64';
      ctx.font = '400 19px "Noto Sans TC", sans-serif';
      ctx.fillText(`平台實際顯示尺寸 ${px}×${ah}px`, tx + px + 20, top + 240 + ah / 2);
    }
  });

  ctx.fillStyle = '#6F6B64';
  ctx.font = '400 19px "Noto Sans TC", sans-serif';
  ctx.fillText(cfg.disclaimer, pad, H - 26);

  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

async function exportProfileHeaderBlob(cfg) {
  const c = cfg.desktop;
  const bSpec = slotSpec('banner');
  const W = 1600;
  const bandH = Math.round(W * bSpec.output.height / bSpec.output.width);
  const avD = Math.round(W * c.avatar_diameter_ratio);
  const avL = Math.round(W * c.avatar_left_ratio);
  const below = Math.round(avD * (1 - c.avatar_overlap_ratio));
  const bodyH = below + 190;
  const H = bandH + bodyH;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#F4F1EB';
  ctx.fillRect(0, 0, W, H);

  if (state.assets.banner) {
    const bc = renderCropCanvas('banner', W, bandH);
    ctx.drawImage(bc, 0, 0);
  } else {
    ctx.fillStyle = '#E9E5DC';
    ctx.fillRect(0, 0, W, bandH);
  }

  if (state.assets.avatar) {
    const ac = renderCropCanvas('avatar', avD, avD);
    const cx = avL + avD / 2;
    const cy = bandH - avD * c.avatar_overlap_ratio + avD / 2;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, avD / 2 + 5, 0, Math.PI * 2);
    ctx.fillStyle = '#F4F1EB';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, avD / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(ac, avL, cy - avD / 2, avD, avD);
    ctx.restore();
  }

  try { await document.fonts.ready; } catch (e) { /* 字型未就緒不影響輸出 */ }
  const baseY = bandH + below + 56;
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#1D1C1A';
  ctx.font = '400 42px "Noto Serif TC", serif';
  ctx.fillText(state.name.trim() || cfg.placeholder.name, avL, baseY);
  ctx.fillStyle = '#46433E';
  ctx.font = '400 24px "Noto Serif TC", serif';
  ctx.fillText(state.headline.trim() || cfg.placeholder.headline, avL, baseY + 44);
  ctx.fillStyle = '#6F6B64';
  ctx.font = '400 19px "Noto Sans TC", sans-serif';
  ctx.fillText(cfg.disclaimer, avL, H - 26);

  return new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
}

function readmeText() {
  const spec = platformSpec();
  const lines = [];
  lines.push('CHUN.EN 影像部署模擬器｜輸出說明');
  lines.push('');
  lines.push(`平台：${spec.display_name}`);
  lines.push(`規格版本：${spec.version}（規格組 ${SPECS.index.bundle_version}）`);
  lines.push(`輸出日期：${todayStamp()}`);
  lines.push(`資料來源：${SPECS.index.source}`);
  lines.push('');
  lines.push('── 檔案 ──');
  if (spec.export_targets) {
    const a = state.assets.avatar;
    const s = slotSpec('avatar');
    const c = a ? cropRect(a, s) : null;
    checkedTargets().forEach((t) => {
      lines.push(targetFilename(t));
      lines.push(`  平台：${t.label}　輸出：${t.width}×${t.width}（1:1 圓形顯示）`);
      lines.push('');
    });
    if (c) lines.push(`共用裁切：有效像素 ${Math.round(c.sw * a.srcRatio)}×${Math.round(c.sh * a.srcRatio)}（原始檔 ${a.naturalW}×${a.naturalH}）`);
    lines.push('');
  } else {
    state.queue.forEach((slotId) => {
      const s = slotSpec(slotId);
      const a = state.assets[slotId];
      const c = a ? cropRect(a, s) : null;
      lines.push(`${fillTemplate(s.naming.template, s.naming.fallback_name, state.name)}.${s.output.extension}`);
      lines.push(`  版位：${s.display_name}　輸出：${s.output.width}×${s.output.height}（${s.output.aspect_ratio}）`);
      if (c) lines.push(`  裁切後有效像素：${Math.round(c.sw * a.srcRatio)}×${Math.round(c.sh * a.srcRatio)}（原始檔 ${a.naturalW}×${a.naturalH}）`);
      lines.push('');
    });
  }
  lines.push(`${fillTemplate(spec.export.preview_naming.template, spec.export.preview_naming.fallback_name, state.name)}.jpg`);
  lines.push('  效果預覽圖（版位模擬，非平台實際截圖）');
  lines.push('');
  lines.push('── 使用建議 ──');
  state.queue.forEach((slotId) => {
    const s = slotSpec(slotId);
    lines.push(`【${s.display_name}】`);
    lines.push(`用途：${s.card.purpose}`);
    lines.push(`主體位置：${s.card.subject_position}`);
    s.advice.forEach((t) => lines.push(`・${t}`));
    lines.push('');
  });
  lines.push('── 上傳說明 ──');
  lines.push('1. 請直接上傳本次輸出的檔案，畫質最完整。');
  lines.push('2. 平台會自行縮圖，上傳大圖畫質最好。');
  lines.push('3. 各平台規格會不定期改版，若顯示與預期不同，請回到模擬器確認最新規格版本。');
  lines.push('');
  lines.push(spec.stage.disclaimer);
  lines.push('');
  lines.push('© 2026 CHUN.EN 形象美學');
  return lines.join('\r\n');
}

function saveBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---- 極簡 ZIP（store，不壓縮）：JPG 本來就壓過了，省一個外部相依 ---- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosTime(d) {
  return ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() / 2)) & 0xFFFF;
}
function dosDate(d) {
  return (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
}
function buildZip(entries) {
  const enc = new TextEncoder();
  const now = new Date();
  const t = dosTime(now), dt = dosDate(now);
  const chunks = [];
  const central = [];
  let offset = 0;

  entries.forEach((e) => {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true);      // UTF-8 檔名
    lh.setUint16(8, 0, true);           // store
    lh.setUint16(10, t, true);
    lh.setUint16(12, dt, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, e.data.length, true);
    lh.setUint32(22, e.data.length, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    chunks.push(new Uint8Array(lh.buffer), name, e.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, t, true);
    ch.setUint16(14, dt, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, e.data.length, true);
    ch.setUint32(24, e.data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + e.data.length;
  });

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const eo = new DataView(new ArrayBuffer(22));
  eo.setUint32(0, 0x06054b50, true);
  eo.setUint16(8, entries.length, true);
  eo.setUint16(10, entries.length, true);
  eo.setUint32(12, centralSize, true);
  eo.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(eo.buffer)], { type: 'application/zip' });
}

/* ================= §10 下載畫面 ================= */

/* 勾選狀態：依平台記住，第一次進來吃 JSON 的 default_on */
function targetChecked(t) {
  const key = state.platform + ':' + t.id;
  if (state.exportChecked[key] === undefined) state.exportChecked[key] = t.default_on !== false;
  return state.exportChecked[key];
}
const checkedTargets = () => (platformSpec().export_targets || []).filter(targetChecked);

function targetFilename(t) {
  return fillTemplate(t.naming.template, t.naming.fallback_name, state.name) + '.jpg';
}
function exportTargetBlob(t) {
  const s = slotSpec('avatar');
  const cv = renderCropCanvas('avatar', t.width, t.width);
  return new Promise((res) => cv.toBlob(res, s.output.file_format, s.output.quality));
}

/* 勾選式下載清單（商務頭像組）：一組裁切、逐平台勾選 */
function renderTargetExport(spec) {
  const list = $('fileList');
  const ready = allSlotsReady();

  spec.export_targets.forEach((t) => {
    const li = el('li', 'tgt');
    const lab = el('label', 'tgt-check');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = targetChecked(t);
    cb.addEventListener('change', () => {
      state.exportChecked[state.platform + ':' + t.id] = cb.checked;
      keepDoneNote = !$('doneNote').hidden;
      renderExport();
    });
    lab.appendChild(cb);
    const left = el('div', 'f-txt');
    left.appendChild(fWhat(t.label, `${t.width} × ${t.width}`));
    left.appendChild(el('div', 'fm', t.display_note));
    if (t.audience_note) left.appendChild(el('div', 'fm aud', t.audience_note));
    left.appendChild(el('div', 'fn', targetFilename(t)));
    lab.appendChild(left);
    li.appendChild(lab);

    if (ready) {
      const b = el('button', 'btn btn-ghost sm', '下載');
      b.addEventListener('click', async () => {
        b.disabled = true; b.textContent = '輸出中';
        saveBlob(await exportTargetBlob(t), targetFilename(t));
        b.disabled = false; b.textContent = '下載';
        track('deploy_download', { platform: state.platform, target: t.id, kind: 'single' });
      });
      li.appendChild(b);
    } else {
      li.appendChild(el('span', 'fm', '還沒放照片'));
    }
    list.appendChild(li);
  });

  const pname = fillTemplate(spec.export.preview_naming.template, spec.export.preview_naming.fallback_name, state.name) + '.jpg';
  const li = el('li');
  const left = el('div', 'f-txt');
  left.appendChild(el('div', 'f-what', '效果預覽圖'));
  left.appendChild(el('div', 'fm', '頭像在各平台縮小後的樣子，方便自己留底或傳給別人確認'));
  left.appendChild(el('div', 'fn', pname));
  li.appendChild(left);
  const pb = el('button', 'btn btn-ghost sm', '下載');
  pb.disabled = !ready;
  pb.addEventListener('click', async () => {
    pb.disabled = true; pb.textContent = '輸出中';
    saveBlob(await exportStageBlob(), pname);
    pb.disabled = false; pb.textContent = '下載';
    track('deploy_download', { platform: state.platform, kind: 'preview' });
  });
  li.appendChild(pb);
  list.appendChild(li);

  const any = ready && checkedTargets().length > 0;
  $('btnDlAll').disabled = !any;
  $('btnDlZip').disabled = !any;
  if (ready) track('deploy_export_view', { platform: state.platform, mode: state.mode, targets: checkedTargets().length });
}

/* 用途＋尺寸；尺寸整塊不斷行（原本會斷成「（720」「× 720）」） */
function fWhat(label, size) {
  const d = el('div', 'f-what', label);
  d.appendChild(el('span', 'f-size', `（${size}）`));
  return d;
}
let keepDoneNote = false;   // 勾選變動會重繪清單，這時不要把剛出現的提示收掉
function renderExport() {
  const spec = platformSpec();
  const list = $('fileList');
  list.innerHTML = '';
  if (!keepDoneNote) $('doneNote').hidden = true;
  keepDoneNote = false;

  if (spec.export_targets) { renderTargetExport(spec); return; }

  state.queue.forEach((slotId) => {
    const s = slotSpec(slotId);
    const a = state.assets[slotId];
    const fname = fillTemplate(s.naming.template, s.naming.fallback_name, state.name) + '.' + s.output.extension;
    const li = el('li');
    const left = el('div', 'f-txt');
    left.appendChild(fWhat(s.display_name, `${s.output.width} × ${s.output.height}`));
    left.appendChild(el('div', 'fn', fname));
    li.appendChild(left);
    if (a) {
      const b = el('button', 'btn btn-ghost sm', '下載');
      b.addEventListener('click', async () => {
        b.disabled = true; b.textContent = '輸出中';
        saveBlob(await exportSlotBlob(slotId), fname);
        b.disabled = false; b.textContent = '下載';
        track('deploy_download', { platform: state.platform, slot: slotId, kind: 'single' });
      });
      li.appendChild(b);
    } else {
      li.appendChild(el('span', 'fm', '還沒放照片'));
    }
    list.appendChild(li);
  });

  const pname = fillTemplate(spec.export.preview_naming.template, spec.export.preview_naming.fallback_name, state.name) + '.jpg';
  const li = el('li');
  const left = el('div', 'f-txt');
  left.appendChild(el('div', 'f-what', '效果預覽圖'));
  left.appendChild(el('div', 'fm', '照片放進平台版面的模擬圖，方便自己留底或傳給別人確認'));
  left.appendChild(el('div', 'fn', pname));
  li.appendChild(left);
  const pb = el('button', 'btn btn-ghost sm', '下載');
  pb.disabled = !allSlotsReady();
  pb.addEventListener('click', async () => {
    pb.disabled = true; pb.textContent = '輸出中';
    saveBlob(await exportStageBlob(), pname);
    pb.disabled = false; pb.textContent = '下載';
    track('deploy_download', { platform: state.platform, kind: 'preview' });
  });
  li.appendChild(pb);
  list.appendChild(li);

  const ready = allSlotsReady();
  $('btnDlAll').disabled = !ready;
  $('btnDlZip').disabled = !ready;
  if (ready) track('deploy_export_view', { platform: state.platform, mode: state.mode });
}

$('btnDlAll').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true; b.textContent = '輸出中';
  const spec = platformSpec();
  if (spec.export_targets) {
    for (const t of checkedTargets()) {
      saveBlob(await exportTargetBlob(t), targetFilename(t));
      await new Promise((r) => setTimeout(r, 300));
    }
  } else {
    for (const slotId of state.queue) {
      const s = slotSpec(slotId);
      saveBlob(await exportSlotBlob(slotId),
        fillTemplate(s.naming.template, s.naming.fallback_name, state.name) + '.' + s.output.extension);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  saveBlob(await exportStageBlob(),
    fillTemplate(spec.export.preview_naming.template, spec.export.preview_naming.fallback_name, state.name) + '.jpg');
  b.disabled = false; b.textContent = '分別下載各張圖片';
  track('deploy_download', { platform: state.platform, kind: 'all' });
  showDoneNote();
});

$('btnDlZip').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true; b.textContent = '打包中';
  try {
    const spec = platformSpec();
    const entries = [];
    if (spec.export_targets) {
      for (const t of checkedTargets()) {
        const blob = await exportTargetBlob(t);
        entries.push({ name: targetFilename(t), data: new Uint8Array(await blob.arrayBuffer()) });
      }
    } else {
      for (const slotId of state.queue) {
        const s = slotSpec(slotId);
        const blob = await exportSlotBlob(slotId);
        entries.push({
          name: fillTemplate(s.naming.template, s.naming.fallback_name, state.name) + '.' + s.output.extension,
          data: new Uint8Array(await blob.arrayBuffer())
        });
      }
    }
    const pv = await exportStageBlob();
    entries.push({
      name: fillTemplate(spec.export.preview_naming.template, spec.export.preview_naming.fallback_name, state.name) + '.jpg',
      data: new Uint8Array(await pv.arrayBuffer())
    });
    entries.push({ name: '使用說明與規格版本.txt', data: new TextEncoder().encode('﻿' + readmeText()) });

    saveBlob(buildZip(entries),
      fillTemplate(spec.export.zip_naming.template, spec.export.zip_naming.fallback_name, state.name) + '.zip');
    track('deploy_download', { platform: state.platform, kind: 'zip', mode: state.mode });
    showDoneNote();
  } catch (err) {
    alert('打包失敗，請改用「分別下載各張圖片」逐檔取得。');
  }
  b.disabled = false; b.textContent = '下載完整部署包 ZIP';
});

/* 下載完給一句「接下來做什麼」，原本按完沒有任何回應 */
function showDoneNote() {
  const n = $('doneNote');
  n.hidden = false;
  n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
$('btnOtherPlat').addEventListener('click', () => { state.mode = null; renderPicker(); go('pick'); });

/* ================= §11 啟動 ================= */
/* 頂列中央＝模擬器首頁。是真的連結（可另開分頁），但同頁點擊改走內部回首頁，
   不重新載入，已上傳的照片就不會消失。 */
$('toolHome').addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  go('pick');
});

/* 成品預覽＋解析度檢查：桌面放右欄頂端，手機移到裁切框正下方（同一畫面內看得到）；
   按鈕列在手機固定在螢幕底部 */
const liveMQ = window.matchMedia('(max-width: 1080px)');
function placeLiveWrap() {
  const lw = $('liveWrap');
  const acts = $('pnlActions');
  if (liveMQ.matches) {
    $('controls').after(lw);
    lw.classList.add('inline');
    // 放到整個裁切版面的最後、用 sticky 黏在螢幕底部：調整照片時「下一步」一直看得到
    document.querySelector('.crop-layout').append(acts);
    acts.classList.add('inline');
  } else {
    document.querySelector('.crop-panel').prepend(lw);
    lw.classList.remove('inline');
    lw.after(acts);
    acts.classList.remove('inline');
  }
  // 跨過斷點時重建成品預覽（顯示尺寸隨版型縮放）
  if (state.screen === 'crop' && state.queue.length) {
    const s = currentSlot();
    buildMiniPreviews(s);
    drawMiniPreviews(s, currentAsset());
  }
}
liveMQ.addEventListener('change', placeLiveWrap);
window.addEventListener('resize', placeLiveWrap);   // 部分環境 matchMedia change 不觸發，resize 兜底

window.addEventListener('beforeunload', (e) => {
  if (Object.keys(state.assets).length && state.screen !== 'pick') {
    e.preventDefault();
    e.returnValue = '';
  }
});

(async function init() {
  try {
    await loadSpecs();
  } catch (err) {
    document.querySelector('#screen-pick .wrap').appendChild(
      el('p', 'engine-todo', '規格檔載入失敗。請以本機伺服器開啟（file:// 無法讀取 JSON），或確認 specs/ 目錄已部署。'));
    return;
  }
  placeLiveWrap();
  renderPicker();
  go('pick');
  track('deploy_open', { platform: state.platform });
})();
