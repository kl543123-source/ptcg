'use strict';
/* PTCG 收藏圖鑑 — 前端（無框架）
 * 資料：state.db（系列/卡片，由網站寫入）、state.listings（行情紀錄，爬蟲與網站共用）
 */

// ───────────── 小工具 ─────────────
const $ = (s, r = document) => r.querySelector(s);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el) { try { el[k] = v; } catch (e) { el.setAttribute(k, v); } }
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const SVGNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const fmt = n => Number(n).toLocaleString('en-US');
const pad2 = n => String(n).padStart(2, '0');
function fmtDate(iso, withTime) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const base = `${d.getMonth() + 1}/${d.getDate()}`;
  return withTime ? `${base} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : base;
}

// ───────────── 本機儲存（IndexedDB，備援 localStorage）─────────────
const DBNAME = 'ptcg-tracker', STORE = 'kv';
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DBNAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const kv = {
  async get(k) {
    try {
      const d = await idb();
      return await new Promise((res, rej) => { const q = d.transaction(STORE).objectStore(STORE).get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    } catch (e) { try { return JSON.parse(localStorage.getItem('ptcg:' + k)); } catch (e2) { return undefined; } }
  },
  async set(k, v) {
    try {
      const d = await idb();
      await new Promise((res, rej) => { const t = d.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
    } catch (e) { localStorage.setItem('ptcg:' + k, JSON.stringify(v)); }
  },
};
/** 上傳圖片：在手機上縮成 ≤480px 的 JPEG 存進資料庫（不需要伺服器） */
function fileToDataUrl(file, max = 480) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); res(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('無法讀取圖片')); };
    img.src = url;
  });
}

// ───────────── 狀態 ─────────────
const RARITY_ORDER = ['C', 'U', 'R', 'EX', 'STAR', 'RR', 'RRR', 'PR', 'AR', 'SR', 'MA', 'SAR', 'MUR', 'UR', 'HR', 'ACE', 'K', 'A', 'S', 'SSR', 'FUR', '再録', 'RGB', 'PROMO', '能量'];
const state = {
  meta: { lastBackup: null, dirty: 0 },
  db: { version: 1, series: [] },
  listings: [],
  tab: null,
  filters: {},
  showIgnored: false,
};

function filtersFor(id) {
  return state.filters[id] || (state.filters[id] = { rarities: new Set(), status: 'all', q: '' });
}
const findSeries = id => state.db.series.find(x => x.id === id);
/** 卡名顯示原文；中文名 zh 只用在搜尋和詳情 */
const label = c => c.name || '';
/** 系列清單顯示用的中文名。資料裡的 name 不能改（同步、分享連結靠它比對） */
const SERIES_LABEL = { '【日】カードセット PROMO': '【日】卡牌套組 PROMO' };
const srLabel = sr => SERIES_LABEL[sr.name] || sr.name;
const hay = c => `${c.no} ${c.name} ${c.zh || ''} ${c.rarity}`.toLowerCase();
const cardKey = (sr, c) => `${sr.id}:${c.id}`;
/** 張數是唯一依據；owned 由張數推得。t = 最後修改時間（多台裝置同步時，以較新的為準） */
const qtyOf = c => c.owned ? Math.max(1, c.qty || 1) : 0;
function setQty(c, n) {
  n = Math.min(999, Math.max(0, Math.floor(Number(n) || 0)));
  c.qty = n; c.owned = n > 0; c.t = Date.now();
  if (n > 0) c.want = false;        // 入手後不再「想要」
}
/** 閃卡版本：卡表的 foils 列出這張有哪些版本；張數另外存在 c.foil，不混進普卡張數 */
const FOILS = { b: ['球閃', '球'], r: ['火箭閃', 'R'], e: ['能量閃', '能'], p: ['精靈球閃', '球'], m: ['大師球閃', '大師'], h: ['鏡面閃', '鏡'] };
const BALLS = { M: '精靈球', D: '黑暗球', Q: '先機球', L: '甜蜜球', F: '友友球' };      // M2a 每張固定一種球，只影響顯示名稱
const foilName = (c, k) => k === 'b' && BALLS[c.ball] ? BALLS[c.ball] + '閃' : FOILS[k][0];
const foilKeys = c => [...(c.foils || '')].filter(k => FOILS[k]);
const foilQty = (c, k) => (c.foil && c.foil[k]) || 0;
const foilSum = c => foilKeys(c).reduce((n, k) => n + foilQty(c, k), 0);
const foilText = c => foilKeys(c).filter(k => foilQty(c, k)).map(k => `${FOILS[k][1]}×${foilQty(c, k)}`).join(' ');
const hasAny = c => c.owned || foilSum(c) > 0;              // 只收到閃卡，也算收到那一號
function setFoil(c, k, n) {
  c.foil = { ...c.foil, [k]: Math.min(999, Math.max(0, Math.floor(Number(n) || 0))) }; c.t = Date.now();
  if (foilQty(c, k)) c.want = false;
}
const RENAMED = { '活動・贈品卡': '【日】活動・贈品卡', '單卡收藏': '【日】單卡收藏' };    // 後來分成日／繁兩份
function normalize(db) { db.series.forEach(sr => {
    sr.name = RENAMED[sr.name] || sr.name;
    if (Object.values(RENAMED).includes(sr.name)) sr.cards.forEach(c => { if (/（繁中）$/.test(c.name || '')) c.home = sr.name.replace('【日】', '【繁中】'); });   // 雲端舊資料裡的繁中卡，合併後也要搬
  }); db.series.forEach(sr => sr.cards.forEach(c => { c.qty = qtyOf(c); if (c.no === 'GAR' && c.name === '基本草エネルギー') c.no = 'GRA'; })); return db; }   // 草能量舊代號打錯，改正時保留張數

let saveTimer = null;
function save() {
  const el = $('#save-state');
  el.textContent = '儲存中…';
  state.meta.dirty = (state.meta.dirty || 0) + 1;
  state.meta.unsynced = true;
  const bar = $('#backup-bar'), was = bar ? bar.offsetHeight : 0;
  renderBackupBar();
  const grew = bar ? bar.offsetHeight - was : 0;
  if (grew > 0) scrollBy(0, grew);                                // 提醒列出現時畫面不要往下跳，連按才不會按偏
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await kv.set('db', state.db); await kv.set('listings', state.listings); await kv.set('meta', state.meta); if (!sync.cfg) el.textContent = '✓ 已存在手機'; sync.schedule(); }
    catch (e) { el.textContent = '⚠ 儲存失敗'; toast('儲存失敗：' + e.message); }
  }, 250);
}
// 切到背景 / 關閉前立刻存一次
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && !location.hash.startsWith('#v=')) { kv.set('db', state.db); kv.set('listings', state.listings); kv.set('meta', state.meta); sync.flush(); } });

// ───────────── 行情計算 ─────────────
function listingsFor(key, includeIgnored) {
  return state.listings
    .filter(l => l.cardKey === key && (includeIgnored || !l.ignored))
    .sort((a, b) => new Date(a.firstSeen) - new Date(b.firstSeen));
}
function minPrice(sr, c) {
  const ps = listingsFor(cardKey(sr, c)).map(l => l.price).filter(p => p != null);
  return ps.length ? Math.min(...ps) : null;
}
/** 依時間順序標記：首次 / 新低（比之前所有紀錄都低） / 目前最低 */
function annotate(list) {
  let run = Infinity, first = true;
  const priced = list.filter(l => l.price != null);
  const gmin = priced.length ? Math.min(...priced.map(l => l.price)) : null;
  return list.map(l => {
    const a = { l, first: false, newLow: false, isMin: false };
    if (l.price != null) {
      if (first) a.first = true;
      else if (l.price < run) a.newLow = true;
      first = false;
      run = Math.min(run, l.price);
      a.isMin = l.price === gmin;
    }
    return a;
  });
}

// ───────────── 稀有度 / 圖片 ─────────────
const rarClass = r => (r || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'X';
function sortedRarities(sr) {
  const set = new Set(sr.cards.map(c => c.rarity || ''));
  return [...set].sort((a, b) => {
    const ia = RARITY_ORDER.indexOf(a.toUpperCase()), ib = RARITY_ORDER.indexOf(b.toUpperCase());
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
}
const numPart = no => { const m = String(no || '').match(/\d+/); return m ? parseInt(m[0], 10) : NaN; };
function cmpNo(a, b) {
  const at = no => /^\s*\d/.test(no || '') ? numPart(no) : NaN;      // E1、GRA、R/RGB 這類代號排在最後
  const x = at(a.no), y = at(b.no);
  return (isNaN(x) ? Infinity : x) - (isNaN(y) ? Infinity : y);
}
function imageSrc(sr, c) {
  if (c.image) return c.image;
  if (sr.imageTemplate && c.no) {
    const n = numPart(c.no);
    const raw = String(c.no).split('/')[0].trim();
    return sr.imageTemplate
      .replaceAll('{no}', raw)
      .replaceAll('{no3}', isNaN(n) ? raw : String(n).padStart(3, '0'))
      .replaceAll('{no4}', isNaN(n) ? raw : String(n).padStart(4, '0'))
      .replaceAll('{num}', isNaN(n) ? raw : String(n));
  }
  return '';
}
function placeholder(c) {
  return h('div', { class: 'ph' }, h('div', {}, label(c) || '(未命名)'), h('small', {}, [c.no, c.rarity].filter(Boolean).join(' · ')));
}
/** 台灣官網有時整站連不上，圖片會一直轉、不會報錯。每次開啟先試一張，6 秒沒回應就全部改用備用圖（同編號的日版圖） */
const SLOW = 'asia.pokemon-card.com';
const slow = { state: '', probe(src, onDown) {
  if (this.state) return; this.state = 'testing';
  const im = new Image(); im.referrerPolicy = 'no-referrer';
  const timer = setTimeout(() => { this.state = 'down'; onDown(); }, 6000);
  im.onload = im.onerror = () => { clearTimeout(timer); if (this.state !== 'down') this.state = 'ok'; };
  im.src = src;
} };
function artImg(sr, c) {
  const srcs = [imageSrc(sr, c), c.image2].filter(Boolean);     // 第一個來源失敗就換備用來源
  const isSlow = srcs.length > 1 && srcs[0].includes(SLOW);
  if (isSlow && slow.state === 'down') srcs.reverse();
  if (!srcs.length) return placeholder(c);
  let i = 0;
  const img = h('img', { alt: label(c), loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
  img.addEventListener('load', () => { if (img.naturalWidth > img.naturalHeight) img.classList.add('wide'); });
  img.addEventListener('error', () => { if (++i < srcs.length) img.src = srcs[i]; else img.replaceWith(placeholder(c)); });
  img.src = srcs[0];
  if (isSlow && slow.state !== 'ok') {
    img.dataset.slow = '1';
    slow.probe(srcs[0], () => document.querySelectorAll('img[data-slow]').forEach(x => { if (!(x.complete && x.naturalWidth)) x.dispatchEvent(new Event('error')); }));
  }
  return img;
}

// ───────────── Toast / Modal ─────────────
let toastTimer = null;
function toast(msg, undo) {
  const el = $('#toast');
  el.replaceChildren(h('span', {}, msg));
  if (undo) el.append(h('button', { onclick: () => { undo(); el.hidden = true; } }, '復原'));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 5000 : 3000);
}

function modal(title, body, opts = {}) {
  const esc = e => { if (e.key === 'Escape') close(); };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', esc); opts.onClose && opts.onClose(); };
  const overlay = h('div', { class: 'overlay', onmousedown: e => { if (e.target === overlay) close(); } },
    h('div', { class: 'modal' + (opts.wide ? ' wide' : ''), role: 'dialog' },
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'x', onclick: close }, '✕')),
      body));
  $('#modal-root').append(overlay);
  document.addEventListener('keydown', esc);
  return { close };
}
const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('span', { class: 'hint' }, hint));

// ───────────── 切換系列 ─────────────
/** 資料裡日版、繁中版是兩個系列（【日】X、【繁中】X），畫面上合成一套。先後順序照 db.series */
const LANGS = [['ja', '日', '【日】'], ['tw', '繁', '【繁中】']];
const langOf = sr => { const l = LANGS.find(x => srLabel(sr).startsWith(x[2])); return l ? l[0] : ''; };
function groupsAll() {
  const map = new Map();
  state.db.series.forEach(sr => {
    const lang = langOf(sr), full = srLabel(sr), name = lang ? full.slice(LANGS.find(x => x[0] === lang)[2].length).trim() : full;
    let g = map.get(name);
    if (!g || (g.by[lang])) { g = { key: g ? full + sr.id : name, name, by: {} }; map.set(g.key, g); }   // 同名同語言時各自成一套
    g.by[lang] = sr;
  });
  const last = g => /活動・|單卡收藏/.test(g.name) ? 1 : 0;               // 零散的卡固定排在整套系列後面
  return [...map.values()].sort((a, b) => last(a) - last(b));
}
const seriesOf = g => ['ja', 'tw', ''].map(l => g.by[l]).filter(Boolean);
const groupOf = sr => groupsAll().find(g => seriesOf(g).some(s => s.id === sr.id));
/** 卡片頁目前看的語言；這套沒有該語言時就看它有的那個 */
const current = g => g.by[state.meta.lang || 'ja'] || seriesOf(g)[0];
/** 清單要列出哪些語言（至少一個） */
const listLangs = () => state.meta.langs && state.meta.langs.length ? state.meta.langs : ['ja', 'tw'];
const shown = g => seriesOf(g).filter(s => !langOf(s) || listLangs().includes(langOf(s)));
/** 同一張卡在另一個語言版本裡的對應：靠編號；能量卡兩邊代號不同，另外對照 */
const ENERGY = ['GRA', 'FIR', 'WAT', 'LIG', 'PSY', 'FIG', 'DAR', 'MET'];
function pairKey(no) {
  no = String(no || '').trim();
  const e = ENERGY.indexOf(no); if (e >= 0) return 'E' + (e + 1);
  if (/^\d+(\/|$)/.test(no)) { const n = parseInt(no, 10); return n === 152 ? '151' : String(n); }   // 151、152 在繁中版是同一筆
  return no;
}
function matesFor(sr) {
  const g = groupOf(sr), other = g && ['ja', 'tw'].map(l => g.by[l]).find(s => s && s.id !== sr.id);
  if (!other || !langOf(sr)) return null;
  const map = new Map(); other.cards.forEach(c => { const k = pairKey(c.no); if (!map.has(k)) map.set(k, c); });
  return { lang: langOf(sr), get: c => map.get(pairKey(c.no)) };
}

function go(key) { state.tab = key; const f = filtersFor(key); f.series = new Set([key]); f.open = false; render(); }   // 換系列時，回到只看這一套
/** 新增或指定某個系列時用：連語言一起切過去 */
function goSeries(sr) { const l = langOf(sr); if (l) state.meta.lang = l; go(groupOf(sr).key); }

function render() {
  const gs = groupsAll(), g = gs.find(x => x.key === state.tab) || gs[0];
  state.tab = g ? g.key : null;
  const view = $('#view');
  view.replaceChildren();
  if (!g) return renderEmpty(view);
  renderSeries(view, g);
}
function renderEmpty(view) {
  view.append(h('div', { class: 'empty' },
    h('h2', {}, '還沒有任何系列'),
    h('div', {}, '只在想收的系列才建立分頁；零散買到的單卡，也可以建一個「單卡收藏」系列放。'),
    h('button', { class: 'btn', onclick: openAddSeries }, '＋ 新增第一個系列')));
}

/** 進度 100% 只算 AR（沒有 AR 的系列則是 SR）之前的編號；兩種都沒有的（PROMO、自建）全部都算 */
const secretOf = sr => ['AR', 'SR'].find(r => sr.cards.some(c => c.rarity === r && /^\s*\d/.test(c.no || '')));
function baseCards(sr) {
  const r = secretOf(sr); if (!r) return sr.cards;
  const first = Math.min(...sr.cards.filter(c => c.rarity === r && /^\s*\d/.test(c.no || '')).map(c => numPart(c.no)));
  return sr.cards.filter(c => /^\s*\d/.test(c.no || '') && numPart(c.no) < first);
}

// ───────────── 系列頁 ─────────────
function renderSeries(view, group) {
  const f = filtersFor(group.key), sr = current(group);
  const fillBar = h('i'), progText = h('span');
  const chipsWrap = h('div', { class: 'chips' });
  const grid = h('div', { class: 'grid' });
  const title = h('span'), picker = h('div', { class: 'picker' });
  const titleBtn = h('button', { class: 'switch', onclick: () => { f.open = !f.open; drawPicker(); } }, title, h('i', {}, '▾'));
  if (!f.series) f.series = new Set([group.key]);
  const groupsOn = () => groupsAll().filter(g => f.series.has(g.key));
  const single = () => { const on = groupsOn(); return on.length === 1 ? on[0] : null; };
  /** 看一套：只看切換鈕選的語言；看多套：清單勾選的語言都列出來，各自一段 */
  const picked = () => single() ? [current(single())] : groupsOn().flatMap(shown);
  // 日／繁切換：這套兩種都有時才出現
  const langSwitch = h('div', { class: 'seg lang', role: 'group', 'aria-label': '切換語言' });
  function drawLang() {
    const g = single(), two = g && g.by.ja && g.by.tw;
    langSwitch.hidden = !two;
    langSwitch.replaceChildren(...(two ? LANGS.map(([l, n]) => h('button', { class: current(g) === g.by[l] ? 'on' : '', 'aria-pressed': String(current(g) === g.by[l]), onclick: () => {
      if (current(g) === g.by[l]) return;
      const y = scrollY; state.meta.lang = l; kv.set('meta', state.meta); state.tab = g.key; filtersFor(g.key).series = new Set([g.key]); render(); scrollTo(0, y);
    } }, n)) : []));
  }

  function drawProgress() {
    drawLang();
    const ps = picked(), one = single(), cards = ps.flatMap(s => s.cards);
    title.textContent = one ? (one.by.ja && one.by.tw ? one.name : srLabel(ps[0])) : groupsOn().length ? `${groupsOn().length} 個系列` : '選擇系列';
    const base = ps.flatMap(baseCards), total = base.length, own = base.filter(hasAny).length;
    const restTotal = cards.length - total, restOwn = cards.filter(hasAny).length - own;
    const wants = cards.filter(c => c.want && !hasAny(c)).length;
    const slots = cards.flatMap(c => foilKeys(c).map(k => foilQty(c, k)));
    fillBar.style.width = total ? `${(own / total * 100).toFixed(1)}%` : '0';
    const dup = cards.reduce((n, c) => n + Math.max(0, qtyOf(c) - 1), 0) + slots.reduce((n, q) => n + Math.max(0, q - 1), 0);
    progText.textContent = `已收 ${own} / ${total}（${total ? Math.floor(own / total * 100) : 0}%）\n${restTotal ? `${ps.map(secretOf).includes('AR') ? 'AR' : 'SR'} 以後 ${restOwn} / ${restTotal} · ` : ''}重複 ${dup} · 想要 ${wants}${slots.length ? `\n閃卡 ${slots.filter(q => q).length} / ${slots.length}` : ''}`;
  }
  function drawChips() {
    chipsWrap.replaceChildren();
    const all = sortedRarities({ cards: picked().flatMap(s => s.cards) });
    [...f.rarities].forEach(x => { if (!all.includes(x)) f.rarities.delete(x); });
    const foils = picked().some(s => s.cards.some(c => c.foils)); if (!foils) f.foil = false;
    if (!all.length) return;
    chipsWrap.append(h('button', { class: 'chip' + (f.rarities.size || f.foil ? '' : ' on'), onclick: () => { f.rarities.clear(); f.foil = false; drawChips(); drawGrid(); } }, '全部稀有度'));
    if (foils) chipsWrap.append(h('button', { class: 'chip' + (f.foil ? ' on' : ''), onclick: () => { f.foil = !f.foil; f.rarities.clear(); drawChips(); drawGrid(); } }, '✦ 閃卡'));
    all.forEach(r => chipsWrap.append(h('button', {
      class: 'chip' + (f.rarities.has(r) ? ' on' : ''),
      onclick: () => { f.foil = false; f.rarities.has(r) ? f.rarities.delete(r) : f.rarities.add(r); drawChips(); drawGrid(); },
    }, r || '(無)')));
  }
  function drawPicker() {
    titleBtn.setAttribute('aria-expanded', String(!!f.open));
    picker.hidden = !f.open;
    if (!f.open) { picker.replaceChildren(); return; }
    const all = groupsAll().filter(g => shown(g).length), on = all.filter(g => f.series.has(g.key));
    const names = { all: '已收', owned: '已收', missing: '未收', dup: '可交換', want: '想要' };
    const n = s => f.status === 'all' ? s.cards.filter(hasAny).length : matches(s).length;
    const sum = list => {                       // 「日67 繁3」，0 不寫
      const by = ['ja', 'tw', ''].map(l => [l, list.filter(s => langOf(s) === l).reduce((a, s) => a + n(s), 0)]).filter(([, v]) => v);
      return by.map(([l, v]) => (l ? LANGS.find(x => x[0] === l)[1] : by.length > 1 ? '其他' : '') + v).join(' ') || '0';
    };
    const redraw = () => { drawPicker(); drawProgress(); drawChips(); drawGrid(); };
    const box = (checked, onchange, name, some) => { const b = h('input', { type: 'checkbox', checked, onchange, 'aria-label': name }); b.indeterminate = !!some; return h('label', { class: 'pick-box' }, b); };
    const two = groupsAll().some(g => g.by.ja) && groupsAll().some(g => g.by.tw);
    picker.replaceChildren(
      two ? h('div', { class: 'pick pick-lang' }, h('div', { class: 'seg', role: 'group', 'aria-label': '列出哪些語言' },
        [['全語言', ['ja', 'tw']], ['日文', ['ja']], ['繁中', ['tw']]].map(([t, next]) => {       // 單選：點哪個就只看哪個
          const isOn = listLangs().join() === next.join();
          return h('button', { class: isOn ? 'on' : '', 'aria-pressed': String(isOn), onclick: () => {
            if (isOn) return;
            state.meta.langs = next;
            if (next.length === 1) state.meta.lang = next[0];          // 只看一種語言時，卡片頁也跟著切過去
            kv.set('meta', state.meta);
            const left = groupsAll().filter(g => f.series.has(g.key) && shown(g).length);
            if (!left.length) { const g = groupsAll().find(x => shown(x).length); if (g) { go(g.key); filtersFor(g.key).open = true; render(); } return; }
            f.series = new Set(left.map(g => g.key)); const y = scrollY; render(); scrollTo(0, y);
          } }, t);
        }))) : '',
      h('div', { class: 'pick' },
        box(on.length === all.length, e => { f.series = new Set(e.target.checked ? all.map(g => g.key) : [group.key]); redraw(); }, '全選', on.length && on.length < all.length),
        h('span', { class: 'pn' }, '全選'), h('span', { class: 'pc' }, `${names[f.status]} ${sum(all.flatMap(shown))}`)),
      ...all.map(g => h('div', { class: 'pick' + (f.series.has(g.key) ? ' sel' : '') },
        box(f.series.has(g.key), e => { e.target.checked ? f.series.add(g.key) : f.series.delete(g.key); redraw(); }, '一起看 ' + g.name),
        h('button', { class: 'pn', onclick: () => go(g.key) }, g.name),
        h('span', { class: 'pc' }, sum(shown(g))))),
      h('button', { class: 'pick pick-add', onclick: openAddSeries }, '＋ 新增系列'));
  }
  function matches(s) {
    const q = f.q.trim().toLowerCase();
    return s.cards.filter(c => {
      if (f.rarities.size && !f.rarities.has(c.rarity || '')) return false;
      const fq = foilKeys(c).map(k => foilQty(c, k));
      if (f.foil && !fq.length) return false;                       // 選「閃卡」時，已收／未收／可交換都改看閃版
      if (f.status === 'owned' && !(f.foil ? fq.some(q => q) : hasAny(c))) return false;
      if (f.status === 'missing' && (f.foil ? fq.every(q => q) : hasAny(c))) return false;
      if (f.status === 'dup' && !((!f.foil && qtyOf(c) > 1) || fq.some(q => q > 1))) return false;
      if (f.status === 'want' && !(c.want && !hasAny(c))) return false;
      if (q && !hay(c).includes(q)) return false;
      return true;
    }).sort(cmpNo);
  }
  function drawGrid() {
    grid.replaceChildren();
    const ps = picked(), groups = ps.map(s => [s, matches(s)]).filter(([, l]) => l.length);
    if (!groups.length) grid.append(h('div', { class: 'no-result' }, !ps.length ? '請至少勾選一個系列' : ps.some(s => s.cards.length) ? '沒有符合篩選的卡片' : '這個系列還沒有卡片，按上方「批次匯入」或「新增卡片」。'));
    groups.forEach(([s, list]) => {
      if (ps.length > 1) grid.append(h('h3', { class: 'group' }, srLabel(s), h('span', {}, `${list.length} 張卡`)));
      const mates = matesFor(s);
      list.forEach(c => grid.append(cardEl(s, c, light, mates)));
    });
    drawPicker();
  }
  function refresh() { drawProgress(); drawGrid(); }
  function light() { drawProgress(); drawPicker(); }            // 點卡片時只更新數字，不重畫整頁（圖片不會閃）

  const segBtn = (val, label) => h('button', {
    class: f.status === val ? 'on' : '',
    onclick: e => { f.status = val; [...e.target.parentNode.children].forEach(b => b.classList.remove('on')); e.target.classList.add('on'); drawGrid(); },
  }, label);

  // 一排 2 張 ⇄ 3 張（只在手機寬度出現；記在這支手機）
  const colsBtn = h('button', { class: 'btn ghost small cols', onclick: () => { state.meta.cols = state.meta.cols === 3 ? 2 : 3; kv.set('meta', state.meta); drawCols(); } });
  function drawCols() {
    const n = state.meta.cols === 3 ? 3 : 2;
    grid.classList.toggle('c3', n === 3);
    colsBtn.replaceChildren(...Array.from({ length: n }, () => h('i')));
    colsBtn.setAttribute('aria-label', `目前一排 ${n} 張，點一下改成 ${5 - n} 張`);
  }
  drawCols();
  const more = h('div', { class: 'more', hidden: !f.more },          // 不常用的功能收在這裡，都只作用在上方選的系列
    h('button', { class: 'btn ghost small', onclick: () => openCardForm(sr, null, refresh) }, '＋ 新增卡片'),
    h('button', { class: 'btn ghost small', onclick: () => openBulk(sr, refresh) }, '批次匯入'),
    h('label', { class: 'btn ghost small' }, '批次選圖',
      h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: e => bulkImages(sr, e.target.files, refresh) })),
    h('button', { class: 'btn ghost small', onclick: () => openSeriesSettings(sr) }, '⚙ 系列設定'));

  view.append(
    h('div', { class: 'series-head' },
      h('div', { class: 'title-row' }, h('h2', {}, titleBtn), langSwitch), picker,
      h('div', { class: 'progress' }, h('div', { class: 'bar' }, fillBar), progText)),
    h('div', { class: 'toolbar' },
      h('input', { type: 'search', placeholder: '搜尋編號 / 名稱', value: f.q, oninput: e => { f.q = e.target.value; drawGrid(); } }),
      h('div', { class: 'seg' }, segBtn('all', '全部'), segBtn('owned', '已收'), segBtn('missing', '未收'), segBtn('dup', '可交換'), segBtn('want', '想要')),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => openQuickLight(sr, refresh) }, '⚡ 開盒登錄'),
      h('button', { class: 'btn ghost small', onclick: () => openShare(picked(), f) }, '分享'),
      h('button', { class: 'btn ghost small', 'aria-expanded': String(!!f.more), onclick: e => { f.more = !f.more; more.hidden = !f.more; e.currentTarget.setAttribute('aria-expanded', String(f.more)); } }, '⋯ 更多'),
      colsBtn, more),
    chipsWrap, grid);
  drawProgress(); drawChips(); drawGrid();
  // 讓詳情視窗關閉後能刷新當前頁
  state.refreshSeries = refresh;
}

function cardEl(sr, c, light, mates) {
  const el = h('div', {});
  const art = h('div', { class: 'art' }, artImg(sr, c),
    h('span', { class: 'no' }, c.no || '—'),
    c.rarity ? h('span', { class: `rar r-${rarClass(c.rarity)}` }, c.rarity) : null);
  const mate = mates && mates.get(c), badge = h('span', { class: 'both', hidden: true });
  const foilBadge = h('span', { class: 'foil-badge', hidden: true });
  art.append(badge, foilBadge);
  const extra = h('div', { class: 'extra' });
  const num = h('input', { class: 'qty-num', type: 'text', inputMode: 'numeric', 'aria-label': '張數',
    onfocus: e => e.target.select(),
    onkeydown: e => { if (e.key === 'Enter') e.target.blur(); },
    onchange: e => change(e.target.value.replace(/[０-９]/g, d => '０１２３４５６７８９'.indexOf(d)).replace(/[^0-9]/g, '')) });
  const stepper = h('div', { class: 'qty', onclick: e => e.stopPropagation() },
    h('button', { 'aria-label': '減一張', onclick: () => change(qtyOf(c) - 1) }, '−'),
    h('label', {}, '×', num),
    h('button', { 'aria-label': '加一張', onclick: () => change(qtyOf(c) + 1) }, '＋'));
  function change(n) {
    const prev = { qty: qtyOf(c), want: c.want };
    setQty(c, n); save(); paint(); light();
    if (prev.qty > 0 && !c.owned) toast(`${label(c) || c.no}：已歸零`, () => { setQty(c, prev.qty); c.want = prev.want; save(); paint(); light(); });
  }
  function paint() {
    const has = hasAny(c), wanted = !has && c.want, price = wanted ? minPrice(sr, c) : null;
    foilBadge.textContent = foilText(c); foilBadge.hidden = !foilSum(c);
    el.className = `card ${has ? 'owned' : 'dim'}${wanted ? ' want' : ''}`;
    num.value = qtyOf(c);
    if (mate && qtyOf(mate)) {                                   // 另一個語言也有時才標「日2 繁1」，0 張不寫
      const q = { [mates.lang]: qtyOf(c), [mates.lang === 'ja' ? 'tw' : 'ja']: qtyOf(mate) };
      badge.textContent = LANGS.filter(([l]) => q[l]).map(([l, n]) => n + q[l]).join(' ');
      badge.hidden = false;
    } else badge.hidden = true;
    extra.replaceChildren(has ? stepper : h('div', { class: 'add-row' },
      h('button', { class: 'want-btn' + (c.want ? ' on' : ''), onclick: e => { e.stopPropagation(); c.want = !c.want; c.t = Date.now(); save(); paint(); light(); } }, c.want ? '★ 想要中' : '☆ 想要'),
      h('button', { class: 'add-btn', 'aria-label': `登錄 ${label(c) || c.no}`, onclick: e => { e.stopPropagation(); change(1); } }, '＋')));
    if (price != null) extra.append(h('div', { class: 'price-chip' }, `最低 $${fmt(price)}`));
  }
  art.addEventListener('click', () => openZoom(sr, c));          // 點卡圖只放大，不登錄（滑動時才不會誤觸）
  el.append(art,
    h('div', { class: 'meta' },
      h('span', { class: 'nm', title: c.name }, label(c) || '(未命名)'),
      h('button', { class: 'info', title: '詳情 / 價格紀錄', onclick: () => openDetail(sr.id, c.id) }, 'ⓘ')),
    extra);
  paint();
  return el;
}

/** 放大看卡圖：點一下或往下滑就關掉 */
function openZoom(sr, c) {
  const y = scrollY, close = () => { box.remove(); removeEventListener('scroll', onScroll); removeEventListener('keydown', onKey); };
  const onScroll = () => { if (Math.abs(scrollY - y) > 30) close(); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  const box = h('div', { class: 'zoom', role: 'dialog', 'aria-label': label(c) || c.no, onclick: close },
    h('div', { class: 'art' }, artImg(sr, c)),
    h('div', { class: 'cap' }, [c.no, label(c), c.rarity].filter(Boolean).join(' · ')));
  document.body.append(box);
  addEventListener('scroll', onScroll, { passive: true }); addEventListener('keydown', onKey);
}

// ───────────── 新增 / 設定系列 ─────────────
function parseCards(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let parts = line.split(/[,，\t]+/).map(x => x.trim()).filter(Boolean);
    if (parts.length === 1) {
      const t = line.split(/\s+/);
      if (t.length >= 3) parts = [t[0], t.slice(1, -1).join(' '), t[t.length - 1]];
      else parts = t;
    }
    const [no, name, rarity, image] = parts;
    if (!no) continue;
    out.push({ no, name: name || '', rarity: (rarity || '').toUpperCase() === rarity ? rarity : (rarity || ''), image: image || '' });
  }
  return out;
}
const BULK_HINT = '每行一張：編號, 名稱, 稀有度, 圖片網址(選填)\n例：\n001/080, 妙蛙種子, C\n087/080, 烈空座, SAR\n也可用空白或 Tab 分隔：088 皮卡丘 AR';

function openAddSeries() {
  const name = h('input', { class: 'input', placeholder: '例如：綠寶石風暴', autofocus: true });
  const tpl = h('input', { class: 'input', placeholder: 'https://example.com/cards/{no3}.png（選填）' });
  const bulk = h('textarea', { placeholder: BULK_HINT });
  const m = modal('新增系列', h('div', {},
    field('系列名稱 *', name),
    field('卡牌清單（選填，之後也能再匯入）', bulk, '稀有度直接寫你要的篩選標籤，例如 C / U / R / RR / AR / SR / SAR'),
    field('圖片網址規則（選填）', tpl, '{no} = 編號、{no3} = 補零 3 位、{num} = 純數字。沒有規則也沒關係，之後可逐張貼網址或批次上傳。'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn', onclick: () => {
        if (!name.value.trim()) { name.focus(); return; }
        const sr = { id: uid(), name: name.value.trim(), imageTemplate: tpl.value.trim(), cards: [] };
        parseCards(bulk.value).forEach(p => sr.cards.push({ id: uid(), ...p, owned: false, want: false }));
        state.db.series.push(sr); save(); m.close(); goSeries(sr);
        toast(`已建立「${sr.name}」，共 ${sr.cards.length} 張卡`);
      } }, '建立'))));
  setTimeout(() => name.focus(), 30);
}

function openSeriesSettings(sr) {
  const name = h('input', { class: 'input', value: sr.name });
  const tpl = h('input', { class: 'input', value: sr.imageTemplate || '', placeholder: 'https://example.com/cards/{no3}.png' });
  const m = modal('系列設定', h('div', {},
    field('系列名稱', name),
    field('圖片網址規則', tpl, '只對「沒有個別圖片」的卡片生效。'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn danger', onclick: () => {
        if (!confirm(`確定刪除「${sr.name}」與其 ${sr.cards.length} 張卡片的收藏紀錄？（可先匯出備份）`)) return;
        state.db.series = state.db.series.filter(x => x.id !== sr.id); save(); m.close(); state.tab = null; render();
      } }, '刪除系列'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => {
        sr.name = name.value.trim() || sr.name; sr.imageTemplate = tpl.value.trim(); save(); m.close(); render();
      } }, '儲存'))));
}

// ───────────── 新增 / 編輯卡片 ─────────────
function openCardForm(sr, card, refresh) {
  const isNew = !card;
  const c = card || { id: uid(), no: '', name: '', rarity: '', image: '', owned: false, want: false };
  const no = h('input', { class: 'input', value: c.no, placeholder: '087/080' });
  const name = h('input', { class: 'input', value: c.name });
  const rar = h('input', { class: 'input', value: c.rarity, setAttribute: null, placeholder: 'SAR', list: 'rar-list' });
  const dl = h('datalist', { id: 'rar-list' }, [...new Set([...RARITY_ORDER, ...sortedRarities(sr)])].map(r => h('option', { value: r })));
  const img = h('input', { class: 'input', value: c.image || '', placeholder: '圖片網址，或用下方選圖' });
  const file = h('input', { type: 'file', accept: 'image/*', onchange: async e => {
    if (!e.target.files[0]) return;
    try { img.value = await fileToDataUrl(e.target.files[0]); toast('圖片已加入（儲存後生效）'); } catch (err) { toast('上傳失敗：' + err.message); }
  } });
  const m = modal(isNew ? '新增卡片' : '編輯卡片', h('div', {},
    h('div', { class: 'row' }, field('編號', no), field('稀有度', rar)), dl,
    field('名稱', name),
    field('圖片網址', img), field('或從相簿選圖', file),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn', onclick: () => {
        Object.assign(c, { no: no.value.trim(), name: name.value.trim(), rarity: rar.value.trim(), image: img.value.trim() });
        if (isNew) sr.cards.push(c);
        save(); m.close(); refresh && refresh();
      } }, '儲存'))));
}

function openBulk(sr, refresh) {
  const ta = h('textarea', { placeholder: BULK_HINT });
  const m = modal('批次匯入卡片', h('div', {},
    field('卡牌清單', ta, '編號相同的卡片會更新名稱 / 稀有度 / 圖片，不會動到你的已收與想要狀態。'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn', onclick: () => {
        const rows = parseCards(ta.value);
        let add = 0, upd = 0;
        rows.forEach(p => {
          const ex = sr.cards.find(c => c.no && c.no === p.no);
          if (ex) { if (p.name) ex.name = p.name; if (p.rarity) ex.rarity = p.rarity; if (p.image) ex.image = p.image; upd++; }
          else { sr.cards.push({ id: uid(), ...p, owned: false, want: false }); add++; }
        });
        save(); m.close(); refresh(); toast(`新增 ${add} 張、更新 ${upd} 張`);
      } }, '匯入'))));
}

function openQuickLight(sr, refresh) {
  const ta = h('textarea', { placeholder: '例如：1 2 5 12 87\n連號可用：101-127\n同一張抽到兩次就打兩次：5 5', rows: 4 });
  const m = modal('開盒登錄：' + srLabel(sr), h('div', {},
    field('輸入抽到的卡片編號', ta, '用空白、逗號或換行分隔。每出現一次就 +1 張。'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn', onclick: () => {
        const nums = [];
        for (const x of ta.value.matchAll(/(\d+)(?:\s*\/\s*[\dA-Za-z-]+)?(?:\s*[-~～]\s*(\d+))?/g)) {
          const a = +x[1], b = x[2] ? +x[2] : a;
          if (b < a || b - a > 400) { nums.push(a); continue; }
          for (let n = a; n <= b; n++) nums.push(n);
        }
        let lit = 0; const miss = [];
        nums.forEach(n => {
          const c = sr.cards.find(k => /^\s*\d/.test(k.no) && numPart(k.no) === n);
          if (c) { setQty(c, qtyOf(c) + 1); lit++; } else miss.push(n);
        });
        save(); m.close(); refresh();
        toast(`已加入 ${lit} 張` + (miss.length ? `；找不到編號：${[...new Set(miss)].join(', ')}` : ''));
      } }, '加入'))));
  setTimeout(() => ta.focus(), 30);
}

async function bulkImages(sr, files, refresh) {
  let ok = 0, miss = [];
  for (const f of files) {
    const n = numPart(f.name.replace(/\.[^.]+$/, ''));
    const hits = sr.cards.filter(c => numPart(c.no) === n);
    if (isNaN(n) || !hits.length) { miss.push(f.name); continue; }
    try { const url = await fileToDataUrl(f); hits.forEach(c => { c.image = url; }); ok++; } catch (e) { miss.push(f.name); }
  }
  save(); refresh();
  toast(`已套用 ${ok} 張圖片` + (miss.length ? `；未配對：${miss.slice(0, 4).join(', ')}${miss.length > 4 ? '…' : ''}` : '') + '（檔名需含卡片編號，如 087.jpg）');
}

// ───────────── 查日版 Mercari ─────────────
/** 圖鑑裡沒有日文版可對照的繁中卡：直接寫好日文搜尋字 */
const JP_QUERY = {
  '001/SV-P': 'ピカチュウ 001/SV-P', '109/S-P': '博士の研究 224/S-P', '125/S-P': 'アルセウスV 267/S-P', '128/S-P': 'リーフィアV 268/S-P', '129/S-P': 'グレイシアV 270/S-P', '216/M-P': 'Pokémon RUN ピカチュウ',
  'SV4K 071/066': 'サケブシッポ 071/066', 'SV2a 180/165': 'オムナイト 180/165', 'SV6 103/101': 'カミッチュ 103/101',
  'SV7 104/102': 'リリーラ 104/102', 'SV7a 071/064': 'ビブラーバ 071/064', 'SV11W 129/086': 'アーケン 129/086', 'M2 088/080': 'フライゴン 088/080',
  'SV10 124/098': 'ロケット団のファイヤー SAR',
};
const MERCARI_RARITY = ['RR', 'RRR', 'AR', 'SR', 'MA', 'SAR', 'FUR', 'MUR', 'UR'];
/** 搜尋字＝寶可夢名（不含 ex）＋稀有度，例如「ウガツホムラ SAR」；沒有稀有度可分的普卡、特典才用編號；繁中卡改用同編號的日文版去查 */
function mercariQuery(sr, c) {
  if (langOf(sr) === 'tw') {
    if (JP_QUERY[c.no]) return c.rarity === 'AR' ? JP_QUERY[c.no].split(' ')[0] + ' AR' : JP_QUERY[c.no];
    const g = groupsAll().find(x => x.by.tw === sr), jp = g && g.by.ja, k = pairKey(c.no);
    const mate = jp && jp.cards.find(x => pairKey(x.no) === k);
    if (mate) { sr = jp; c = mate; }
  }
  const name = (c.name || '').replace(/\s*[（(].*?[)）]\s*$/, '').replace(/\s*ex$/, '').trim(), no = String(c.no || '').trim();
  let tail = no;
  if (/^\d+$/.test(no)) tail = secretOf(sr) ? `${no}/${String(baseCards(sr).length).padStart(3, '0')}` : no;
  else if (/^[A-Za-z0-9]+ \d+\//.test(no)) tail = no.split(' ')[1];           // 「S12a 181/172」只留編號
  else if (!/\d/.test(no)) tail = (c.rarity === 'RGB' ? 'RGB ' : '') + '30th';    // 30 週年的能量、RGB 夢幻沒有數字編號
  return MERCARI_RARITY.includes(c.rarity) ? `${name} ${c.rarity}` : `${name} ${tail}`.trim();
}
const mercariUrl = (q, sold) => `https://jp.mercari.com/search?keyword=${encodeURIComponent(q)}&status=${sold ? 'sold_out' : 'on_sale'}`;   // 用預設的推薦排序，最相符的在前面

// ───────────── 卡片詳情 + 價格紀錄 ─────────────
function priceChart(items) {
  const pts = items.filter(a => a.l.price != null);
  if (!pts.length) return h('div', { class: 'hint' }, '尚無價格資料');
  const W = 640, H = 190, L = 48, R = 18, T = 20, B = 30;
  const xs = pts.map(a => new Date(a.l.firstSeen).getTime());
  const ys = pts.map(a => a.l.price);
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x0 === x1) { x0 -= 86400000; x1 += 86400000; }
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  const padY = (y1 - y0) * 0.2 || y1 * 0.1 || 10;
  y0 = Math.max(0, y0 - padY); y1 += padY;
  const X = t => L + (t - x0) / (x1 - x0) * (W - L - R);
  const Y = v => H - B - (v - y0) / (y1 - y0) * (H - T - B);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
  for (let i = 0; i <= 3; i++) {
    const v = y0 + (y1 - y0) * i / 3, y = Y(v);
    svg.append(s('line', { x1: L, x2: W - R, y1: y, y2: y, stroke: '#343a52', 'stroke-width': 1 }),
      s('text', { x: L - 6, y: y + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#8b91a8' }, fmt(Math.round(v))));
  }
  svg.append(s('polyline', { points: pts.map(a => `${X(new Date(a.l.firstSeen))},${Y(a.l.price)}`).join(' '), fill: 'none', stroke: '#ffcb05', 'stroke-width': 2 }));
  pts.forEach(a => {
    const cx = X(new Date(a.l.firstSeen)), cy = Y(a.l.price);
    svg.append(s('circle', { cx, cy, r: a.isMin ? 6 : 4, fill: a.isMin ? '#34d399' : '#ffcb05', stroke: '#12141c', 'stroke-width': 2 }),
      s('text', { x: cx, y: cy - 10, 'text-anchor': 'middle', 'font-size': 11, fill: a.isMin ? '#34d399' : '#e8eaf2' }, fmt(a.l.price)),
      s('text', { x: cx, y: H - 10, 'text-anchor': 'middle', 'font-size': 11, fill: '#8b91a8' }, fmtDate(a.l.firstSeen)));
  });
  return h('div', { class: 'chart' }, svg);
}

function openDetail(seriesId, cardId) {
  const sr = findSeries(seriesId); if (!sr) return;
  const c = sr.cards.find(x => x.id === cardId); if (!c) return;
  const key = cardKey(sr, c);
  const body = h('div', {});
  const m = modal(`${srLabel(sr)}｜${c.no ? '#' + c.no + ' ' : ''}${c.zh ? `${c.name}（${c.zh}）` : c.name || ''}`, body, { wide: true, onClose: () => { state.refreshSeries && state.refreshSeries(); } });

  function draw() {
    body.replaceChildren();
    const all = listingsFor(key, true);
    const live = all.filter(l => !l.ignored);
    const ann = annotate(live);
    const annMap = new Map(ann.map(a => [a.l.id, a]));
    const minP = ann.filter(a => a.l.price != null).map(a => a.l.price);

    const list = (state.showIgnored ? all : live);
    const tbl = list.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['日期', '賣家', '價格', '來源', '連結 / 備註', ''].map(t => h('th', {}, t)))),
      h('tbody', {}, list.slice().reverse().map(l => {
        const a = annMap.get(l.id) || {};
        return h('tr', { class: l.ignored ? 'ignored' : '' },
          h('td', {}, fmtDate(l.firstSeen)),
          h('td', {}, l.seller),
          h('td', { class: 'price' }, l.price != null ? '$' + fmt(l.price) : '—',
            a.isMin ? h('span', { class: 'tag low' }, '目前最低') : (a.newLow ? h('span', { class: 'tag low' }, '當時新低') : (a.first ? h('span', { class: 'tag first' }, '首次') : null))),
          h('td', {}, h('span', { class: 'tag src' }, '手動')),
          h('td', {}, l.url ? h('a', { href: l.url, target: '_blank', rel: 'noopener' }, l.title || l.url) : (l.title || '')),
          h('td', {}, h('button', { class: 'btn ghost small', onclick: () => {
            state.listings = state.listings.filter(x => x.id !== l.id); save(); draw();
          } }, '刪除')));
      }))) : h('div', { class: 'hint' }, '還沒有行情紀錄。看到賣價時可以在下方手動記一筆，之後就能看走勢。');

    // 手動新增行情
    const d = h('input', { class: 'input', type: 'date', value: new Date().toISOString().slice(0, 10) });
    const seller = h('input', { class: 'input', placeholder: '賣家' });
    const price = h('input', { class: 'input', type: 'number', min: 0, placeholder: '價格' });
    const url = h('input', { class: 'input', placeholder: '貼文網址（選填）' });
    const note = h('input', { class: 'input', placeholder: '備註（選填，例如 FB 社團名稱）' });
    const addForm = h('details', {}, h('summary', { class: 'hint', style: { cursor: 'pointer' } }, '＋ 手動記錄一筆行情（例如在 FB 社團看到的）'),
      h('div', { class: 'row', style: { marginTop: '8px' } }, d, seller, price),
      h('div', { class: 'row', style: { marginTop: '8px' } }, url, note,
        h('button', { class: 'btn small', style: { flex: '0 0 auto' }, onclick: () => {
          if (!price.value) { price.focus(); return; }
          state.listings.push({
            id: uid() + uid(), cardKey: key, seriesId: sr.id, cardId: c.id, seriesName: sr.name, cardName: c.name, rarity: c.rarity,
            seller: seller.value.trim() || '（未填）', price: parseInt(price.value, 10), url: url.value.trim(), title: note.value.trim(),
            source: 'manual', firstSeen: new Date(d.value + 'T12:00:00').toISOString(), ignored: false,
          });
          save(); draw(); toast('已新增行情');
        } }, '新增')));

    const left = h('div', {},
      h('div', { class: 'art' }, artImg(sr, c)),
      h('div', { class: 'actions', style: { justifyContent: 'center' } },
        h('button', { class: 'btn small', onclick: () => { setQty(c, qtyOf(c) + 1); save(); draw(); } }, c.owned ? `已收 ×${qtyOf(c)}（＋1）` : '標記為已收'),
        c.owned ? h('button', { class: 'btn ghost small', onclick: () => { setQty(c, qtyOf(c) - 1); save(); draw(); } }, '−1') : null,
        hasAny(c) ? null : h('button', { class: 'btn ghost small', onclick: () => { c.want = !c.want; c.t = Date.now(); save(); draw(); } }, c.want ? '★ 取消想要' : '☆ 想要')),
      foilKeys(c).length ? h('div', { class: 'foils' }, foilKeys(c).map(k => { const add = d => { setFoil(c, k, foilQty(c, k) + d); save(); draw(); }; return h('div', {},
        h('span', {}, foilName(c, k)),
        h('button', { 'aria-label': `${foilName(c, k)}減一張`, disabled: !foilQty(c, k), onclick: () => add(-1) }, '−'),
        h('b', { class: foilQty(c, k) ? 'on' : '' }, String(foilQty(c, k))),
        h('button', { 'aria-label': `${foilName(c, k)}加一張`, onclick: () => add(1) }, '＋')); })) : null,
      h('div', { class: 'actions', style: { justifyContent: 'center' } },
        h('button', { class: 'btn ghost small', onclick: () => { m.close(); openCardForm(sr, c, () => { state.refreshSeries && state.refreshSeries(); }); } }, '編輯卡片'),
        h('button', { class: 'btn danger small', onclick: () => {
          if (!confirm(`刪除卡片「${c.name || c.no}」？`)) return;
          sr.cards = sr.cards.filter(x => x.id !== c.id); save(); m.close(); render();
        } }, '刪除')),
      (q => h('div', { class: 'mercari' },
        h('div', { class: 'row' },
          h('a', { class: 'btn small', href: mercariUrl(q), target: '_blank', rel: 'noopener' }, 'Mercari 販售中'),
          h('a', { class: 'btn ghost small', href: mercariUrl(q, true), target: '_blank', rel: 'noopener' }, '已售出')),
        h('div', { class: 'hint' }, `搜尋「${q}」${langOf(sr) === 'tw' ? '（日文版）' : ''}`)))(mercariQuery(sr, c)));

    const right = h('div', {},
      h('div', { class: 'sect', style: { marginTop: 0 } },
        h('h3', {}, '價格歷史', minP.length ? h('span', { class: 'hint' }, `目前最低 $${fmt(Math.min(...minP))}・共 ${live.length} 筆`) : null),
        priceChart(ann), tbl,
        null),
      h('div', { class: 'sect' }, addForm));

    body.append(h('div', { class: 'detail' }, left, right));
  }
  draw();
}

// ───────────── 匯出 / 匯入 ─────────────
function downloadJson(obj, name) {
  const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
}
// ───────────── 備份到雲端（分享選單）/ 還原 ─────────────
const daysSince = iso => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : null;
function renderBackupBar() {
  const bar = $('#backup-bar'); if (!bar) return;
  const d = state.meta.dirty || 0, ds = daysSince(state.meta.lastBackup);
  const show = !(sync.cfg && !sync.error) && d > 0 && (ds === null || ds >= 3 || d >= 10);
  bar.hidden = !show;
  if (!show) return;
  bar.replaceChildren(
    h('span', {}, `有 ${d} 筆變更還沒備份（上次備份：${ds === null ? '從未' : ds === 0 ? '今天' : ds + ' 天前'}）`),
    h('button', { class: 'btn small', onclick: backupNow }, '☁ 立即備份'));
}
async function backupNow() {
  const day = new Date().toISOString().slice(0, 10);
  const name = `ptcg-backup-${day}.json`;
  const text = JSON.stringify({ app: 'ptcg-tracker', version: 2, exportedAt: new Date().toISOString(), collection: state.db, listings: state.listings });
  const file = new File([text], name, { type: 'application/json' });
  let done = false;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'PTCG 圖鑑備份' });   // 跳出分享選單：選「儲存到檔案」、Google 雲端硬碟、Dropbox…
      done = true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') { toast('已取消，尚未備份'); return; }   // 使用者自己關掉選單
  }
  if (!done) {                                   // 不支援分享（例如電腦瀏覽器）→ 改成下載
    const a = h('a', { href: URL.createObjectURL(file), download: name });
    document.body.append(a); a.click(); a.remove();
    done = true;
  }
  state.meta.lastBackup = new Date().toISOString(); state.meta.dirty = 0;
  kv.set('meta', state.meta); renderBackupBar();
  toast('✓ 已建立備份檔（記得在選單中選你的雲端位置）');
}
$('#btn-export').addEventListener('click', backupNow);

/** 合併系列檔：同名系列只更新卡表，不動已收/想要 */
function mergeSeries(incoming) {
  let add = 0, upd = 0;
  incoming.forEach(inc => {
    let sr = state.db.series.find(x => x.name === inc.name);
    if (!sr) { sr = { id: uid(), name: inc.name, imageTemplate: inc.imageTemplate || '', cards: [] }; state.db.series.push(sr); }
    (inc.cards || []).forEach(c => {
      const ex = (c.officialId && sr.cards.find(x => x.officialId === c.officialId)) ||
                 sr.cards.find(x => !x.officialId && c.no && x.no === c.no);
      if (ex) { Object.assign(ex, { name: c.name || ex.name, zh: c.zh || ex.zh, no: c.no || ex.no, image: c.image && !String(ex.image).startsWith('data:') ? c.image : ex.image, image2: c.image2 || ex.image2, officialId: c.officialId || ex.officialId, home: c.home || ex.home, foils: c.foils || ex.foils, ball: c.ball || ex.ball }); if (c.rarity) ex.rarity = c.rarity; upd++; }
      else { sr.cards.push({ id: uid(), no: c.no || '', name: c.name || '', zh: c.zh, rarity: c.rarity || '', image: c.image || '', image2: c.image2, officialId: c.officialId, home: c.home, foils: c.foils, ball: c.ball, owned: false, qty: 0, want: false }); add++; }
    });
  });
  return { add, upd };
}
/** 單卡的 home（例如「【日】S12a」）＝它原本屬於的系列；那套已經在圖鑑裡時，回傳那套裡的同一張 */
function homeCard(c, series) {
  const m = /^(【.+?】)(.+)$/.exec(c.home || ''); if (!m) return null;
  const same = series.find(x => x.name === c.home);                  // 只是換語言分頁：編號整個相同
  if (same) { const card = same.cards.find(x => x.no === c.no); return card ? { sr: same, card } : null; }
  const sr = series.find(x => x.name.startsWith(m[1]) && x.name.endsWith(' ' + m[2])); if (!sr) return null;
  const n = numPart(String(c.no).split(' ').pop()), card = sr.cards.find(x => /^\s*\d/.test(x.no || '') && numPart(x.no) === n);
  return card ? { sr, card } : null;
}
/** 單卡所屬的整套加進來後：張數、想要、行情搬過去，單卡收藏裡就不再重複列。取較大的張數，重跑也不會變兩倍 */
function moveHome() {
  state.db.series.forEach(sr => {
    sr.cards = sr.cards.filter(c => {
      const to = c.home && homeCard(c, state.db.series); if (!to) return true;
      if (qtyOf(c) > qtyOf(to.card)) setQty(to.card, qtyOf(c));
      else if (c.want && !to.card.owned && !to.card.want) { to.card.want = true; to.card.t = Date.now(); }
      const old = cardKey(sr, c);
      state.listings.forEach(l => { if (l.cardKey === old) Object.assign(l, { cardKey: cardKey(to.sr, to.card), seriesId: to.sr.id, cardId: to.card.id, seriesName: to.sr.name }); });
      return false;
    });
  });
}
/** 合併完整備份：兩邊「已收」取聯集（任一邊收到就算收到），行情紀錄取聯集 */
function mergeBackup(coll, listings) {
  const keyMap = new Map();            // 備份裡的 seriesId:cardId → 本機的 seriesId:cardId
  let lit = 0, add = 0;
  coll.series.forEach(inc => {
    let sr = state.db.series.find(x => x.name === inc.name);
    if (!sr) { sr = { id: inc.id || uid(), name: inc.name, imageTemplate: inc.imageTemplate || '', cards: [] }; state.db.series.push(sr); }
    (inc.cards || []).forEach(c => {
      let ex = (c.officialId && sr.cards.find(x => x.officialId === c.officialId)) ||
               sr.cards.find(x => x.no === c.no && x.name === c.name);
      if (!ex) { ex = { ...c, id: uid(), owned: !!c.owned, qty: qtyOf(c), want: !!c.want }; sr.cards.push(ex); add++; }
      else {
        if (qtyOf(c) > qtyOf(ex)) { if (!ex.owned) lit++; setQty(ex, qtyOf(c)); }
        Object.keys(c.foil || {}).forEach(k => { if (c.foil[k] > ((ex.foil && ex.foil[k]) || 0)) setFoil(ex, k, c.foil[k]); });
        if (!hasAny(ex) && c.want) ex.want = true;
        if (!ex.image && c.image) ex.image = c.image;
      }
      if (hasAny(ex)) ex.want = false;
      keyMap.set(`${inc.id}:${c.id}`, `${sr.id}:${ex.id}`);
    });
  });
  const have = new Set(state.listings.map(l => l.id));
  let ls = 0;
  (listings || []).forEach(l => {
    if (have.has(l.id)) return;
    const k = keyMap.get(l.cardKey); if (!k) return;
    const [sid, cid] = k.split(':');
    state.listings.push({ ...l, cardKey: k, seriesId: sid, cardId: cid }); ls++;
  });
  return { lit, add, ls };
}
$('#file-import').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    if (j.collection && Array.isArray(j.collection.series)) {       // 完整備份：讓使用者選合併或取代
      const m = modal('還原備份', h('div', {},
        h('p', {}, `備份檔內有 ${j.collection.series.length} 個系列。要怎麼處理？`),
        h('p', { class: 'hint' }, '「合併」：保留你目前的資料，把備份裡收到的卡也加進來（適合電腦、手機兩邊都登錄過）。「取代」：整個換成備份檔的內容（適合換新手機、資料被清掉）。'),
        h('div', { class: 'actions' },
          h('button', { class: 'btn ghost', onclick: () => m.close() }, '取消'),
          h('button', { class: 'btn danger', onclick: async () => {
            if (!confirm('確定用備份檔「取代」目前所有資料？')) return;
            state.db = normalize(j.collection); state.meta.cat = 0; state.listings = Array.isArray(j.listings) ? j.listings : [];
            state.tab = null; sync.replaceNext = true; await loadCatalog(); save(); m.close(); render(); toast('已用備份取代');
          } }, '取代'),
          h('button', { class: 'btn', onclick: () => {
            const r = mergeBackup(normalize(j.collection), j.listings); moveHome(); save(); m.close(); render();
            toast(`已合併：新增點亮 ${r.lit} 張、新增卡片 ${r.add} 張、行情 ${r.ls} 筆`);
          } }, '合併'))));
    } else if (Array.isArray(j.series)) {                            // 系列檔 → 合併
      const hasProgress = j.series.some(sr => (sr.cards || []).some(c => c.owned || c.want || c.foil));
      if (hasProgress) {                                              // 桌機版的 collection.json（含已收/想要）→ 合併進度
        const r = mergeBackup({ series: j.series }, []); save(); render();
        toast(`已合併桌機版資料：新增點亮 ${r.lit} 張、新增卡片 ${r.add} 張`);
      } else {
        const r = mergeSeries(j.series); save(); render(); toast(`系列已匯入：新增 ${r.add} 張、更新 ${r.upd} 張（不影響已收/想要）`);
      }
    } else throw new Error('不是有效的備份檔或系列檔');
  } catch (err) { toast('匯入失敗：' + err.message); }
  e.target.value = '';
});

// ───────────── 內建卡表（catalog.json）─────────────
/** 版本變新時才合併一次：只更新卡表與卡圖，不動張數；自己刪掉的系列也只在卡表改版時才會回來 */
async function loadCatalog() {
  try {
    const r = await fetch('catalog.json', { cache: 'no-cache' }); if (!r.ok) return false;
    const cat = await r.json();
    if ((state.meta.cat || 0) >= cat.version) return false;
    // 舊版把 151-152 當成一張，拆成兩張並保留已收狀態
    state.db.series.forEach(sr => {
      const old = sr.cards.find(c => c.no === '151-152'); if (!old) return;
      ['151', '152'].forEach(no => { if (!sr.cards.some(c => c.no === no)) sr.cards.push({ ...old, id: no === '151' ? old.id : uid(), no }); });
      sr.cards = sr.cards.filter(c => c !== old);
    });
    mergeSeries(cat.series); moveHome();
    state.meta.cat = cat.version;
    state.meta.unsynced = true;                                    // 新卡表也要同步，否則會被雲端的舊資料蓋掉
    await kv.set('db', state.db); await kv.set('meta', state.meta);
    return true;
  } catch (e) { return false; }
}

// ───────────── GitHub 同步（把收藏資料存到你自己的私人 repo）─────────────
const sync = {
  cfg: null, error: '', replaceNext: false, timer: null, busy: null, FILE: 'ptcg-data.json',
  status(s) { $('#save-state').textContent = s; $('#btn-sync').classList.toggle('on', !!this.cfg && !this.error); },
  async api(path, opt = {}) {
    const r = await fetch(`https://api.github.com/repos/${this.cfg.owner}/${this.cfg.repo}${path}`, { cache: 'no-store', ...opt,
      headers: { Authorization: `Bearer ${this.cfg.token}`, Accept: opt.accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    return r;
  },
  explain(st) {
    return st === 401 ? 'token 無效或已過期' : st === 403 ? 'token 沒有寫入權限（Contents 要選 Read and write）' : st === 404 ? '找不到這個 repo，或 token 沒有包含它' : `GitHub 回應 ${st}`;
  },
  async pull() {
    const r = await this.api('/contents/' + this.FILE);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(this.explain(r.status));
    const j = await r.json();
    let text;
    if (j.encoding === 'base64' && j.content) text = new TextDecoder().decode(Uint8Array.from(atob(j.content.replace(/\s/g, '')), c => c.charCodeAt(0)));
    else { const q = await this.api('/contents/' + this.FILE, { accept: 'application/vnd.github.raw+json' }); if (!q.ok) throw new Error(this.explain(q.status)); text = await q.text(); }
    return { sha: j.sha, data: JSON.parse(text) };
  },
  async push(sha) {
    const snap = JSON.stringify({ app: 'ptcg-tracker', version: 3, exportedAt: new Date().toISOString(), collection: state.db, listings: state.listings });
    const bytes = new TextEncoder().encode(snap); let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
    const r = await this.api('/contents/' + this.FILE, { method: 'PUT', body: JSON.stringify({ message: '更新收藏', content: btoa(bin), ...(sha ? { sha } : {}) }) });
    if (r.status === 409 || r.status === 422) return false;       // 別台裝置剛寫過 → 重拉再合併
    if (!r.ok) throw new Error(this.explain(r.status));
    state.meta.sha = (await r.json()).content.sha; return true;
  },
  /** 每張卡比較修改時間，較新的贏 */
  merge(data) {
    normalize(data.collection).series.forEach(inc => {
      const sr = state.db.series.find(x => x.id === inc.id) || state.db.series.find(x => x.name === inc.name);
      if (!sr) { state.db.series.push(inc); return; }
      inc.cards.forEach(c => {
        const ex = sr.cards.find(x => x.id === c.id) || sr.cards.find(x => x.no === c.no && x.name === c.name);
        if (!ex) sr.cards.push(c);
        else if ((c.t || 0) > (ex.t || 0) || (!ex.t && !c.t && qtyOf(c) > qtyOf(ex))) Object.assign(ex, { qty: c.qty, owned: c.owned, want: c.want, foil: c.foil || ex.foil, t: c.t });
      });
    });
    const have = new Set(state.listings.map(l => l.id));
    (data.listings || []).forEach(l => { if (!have.has(l.id)) state.listings.push(l); });
  },
  run() { return this.busy = (this.busy || Promise.resolve()).then(() => this._run()); },
  async _run() {
    if (!this.cfg) return;
    clearTimeout(this.timer); this.status('同步中…');
    try {
      for (let i = 0; i < 4; i++) {
        const remote = await this.pull();
        const changed = remote && remote.sha !== state.meta.sha;
        if (changed && !this.replaceNext) {
          if (state.meta.unsynced || !state.meta.sha) this.merge(remote.data);
          else { state.db = normalize(remote.data.collection); state.listings = remote.data.listings || []; }
          moveHome();
          state.meta.unsynced = state.meta.unsynced || !state.meta.sha;
          state.meta.sha = remote.sha; if (!$('#modal-root').children.length) render();
        }
        if (remote && !state.meta.unsynced) break;
        state.meta.unsynced = false;                               // 上傳途中又有修改的話，save() 會再設回 true
        let ok = false;
        try { ok = await this.push(remote && remote.sha); } finally { if (!ok) state.meta.unsynced = true; }
        if (ok) { this.replaceNext = false; if (!state.meta.unsynced) break; }
      }
      this.error = ''; if (!state.meta.unsynced) { state.meta.dirty = 0; state.meta.lastSync = new Date().toISOString(); }
      this.status(state.meta.unsynced ? '⚠ 稍後再同步' : '✓ 已同步 GitHub');
      if (state.meta.unsynced) this.schedule();
    } catch (e) {
      this.error = e instanceof TypeError ? '目前連不上網路' : e.message;
      this.status('⚠ 未同步（已存手機）');
    }
    await kv.set('db', state.db); await kv.set('listings', state.listings); await kv.set('meta', state.meta);
    renderBackupBar();
  },
  schedule() { if (!this.cfg) return; clearTimeout(this.timer); this.status('待同步…'); this.timer = setTimeout(() => this.run(), 4000); },
  flush() { if (this.cfg && state.meta.unsynced) this.run(); },
};
function openSync() {
  const c = sync.cfg || {};
  const guess = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
  const owner = h('input', { class: 'input', value: c.owner || guess, placeholder: '你的 GitHub 帳號', autocapitalize: 'off', autocomplete: 'off' });
  const repo = h('input', { class: 'input', value: c.repo || 'ptcg-data', autocapitalize: 'off', autocomplete: 'off' });
  const token = h('input', { class: 'input', type: 'password', value: c.token || '', placeholder: 'github_pat_…', autocomplete: 'off' });
  const msg = h('p', { class: 'hint' }, sync.cfg ? (sync.error ? '⚠ ' + sync.error : `已連線。上次同步：${state.meta.lastSync ? fmtDate(state.meta.lastSync, true) : '—'}`) : '連好之後，每次登錄約 4 秒後會自動存到 GitHub，不用再手動備份。');
  const m = modal('GitHub 同步', h('div', {}, msg,
    field('帳號', owner), field('存資料的 repo（請設為 Private）', repo),
    field('Token', token, 'token 只存在這支手機，不會放進備份檔或 repo。'),
    h('div', { class: 'actions' },
      sync.cfg ? h('button', { class: 'btn ghost', onclick: async () => { sync.cfg = null; sync.error = ''; await kv.set('sync', null); m.close(); sync.status('已停止同步'); renderBackupBar(); } }, '停止同步') : null,
      h('button', { class: 'btn', onclick: async e => {
        const next = { owner: owner.value.trim(), repo: repo.value.trim(), token: token.value.trim() };
        if (!next.owner || !next.repo || !next.token) { msg.textContent = '⚠ 三格都要填'; return; }
        const btn = e.currentTarget, before = sync.cfg; btn.disabled = true; msg.textContent = '測試連線中…';
        sync.cfg = next;
        try {
          const r = await sync.api(''); if (!r.ok) throw new Error(sync.explain(r.status));
          const info = await r.json();
          if (!info.private && !confirm('這個 repo 是公開的，任何人都看得到你的收藏。仍要使用嗎？')) throw new Error('請改用 Private repo');
          if (!before || before.owner !== next.owner || before.repo !== next.repo) state.meta.sha = null;
          await sync.run(); if (sync.error) throw new Error(sync.error);
          await kv.set('sync', next); m.close(); render(); toast('✓ 已連上 GitHub，之後會自動同步');
        } catch (err) { sync.cfg = before; sync.status(''); msg.textContent = '⚠ ' + (err instanceof TypeError ? '連不上 GitHub' : err.message); btn.disabled = false; }
      } }, sync.cfg ? '儲存並同步' : '連線'))));
}
$('#btn-sync').addEventListener('click', openSync);

// ───────────── 分享：唯讀連結 / HTML 檔 ─────────────
const esc = v => String(v ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const SHARE_CSS = `body{margin:0;background:#12141c;color:#e8eaf2;font:15px/1.5 "PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;-webkit-text-size-adjust:100%}
.sh{max-width:1200px;margin:0 auto;padding:calc(16px + env(safe-area-inset-top)) 10px 40px}.sh h1{font-size:20px;margin:0 0 2px}.sh p{margin:0 0 12px;color:#a3a9bd;font-size:13px}
.sh input{position:absolute;opacity:0;pointer-events:none}.sh .f{display:flex;border:1px solid #2f3448;border-radius:8px;overflow:hidden;margin-bottom:12px}
.sh .f label{flex:1;text-align:center;padding:9px 0;font-size:14px;color:#a3a9bd;cursor:pointer}
#f-all:checked~.f [for=f-all],#f-owned:checked~.f [for=f-owned],#f-missing:checked~.f [for=f-missing],#f-dup:checked~.f [for=f-dup],#f-want:checked~.f [for=f-want]{background:#232738;color:#ffcb05;font-weight:700}
.sh .g{display:grid;grid-template-columns:repeat(auto-fill,minmax(105px,1fr));gap:8px}
#f-owned:checked~.s:not(.o),#f-missing:checked~.s:not(.m),#f-dup:checked~.s:not(.d),#f-want:checked~.s:not(.w),#f-owned:checked~.g>:not(.o),#f-missing:checked~.g>.o,#f-dup:checked~.g>:not(.d),#f-want:checked~.g>:not(.w){display:none}
.sh .s{font-size:16px;margin:18px 0 8px;color:#ffcb05}
.sh .c{min-width:0;background:#1b1e2a;border:1px solid #2f3448;border-radius:9px;padding:4px;font-size:11px;color:#a3a9bd}.sh .c.o{border-color:#8a7400;color:#e8eaf2}.sh .c.w{border-color:#ffcb05}
.sh .i{aspect-ratio:63/88;background:#232738;border-radius:6px;overflow:hidden}.sh .i img{width:100%;height:100%;object-fit:contain;display:block}
.sh .c:not(.o) img{filter:grayscale(1) brightness(.72);opacity:.6}
.sh .t{display:flex;justify-content:space-between;margin-top:4px}.sh .t b{color:#ffcb05;font-size:13px}.sh .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sh .own{display:inline-block;margin-top:20px;color:#7ab0ff}`;
const shareTitle = list => list.length === 1 ? srLabel(list[0]) : `我的寶可夢圖鑑（${list.length} 個系列）`;
/** groups = [{ sr, cards }]；兩個系列以上時各加小標題 */
function shareBody(groups, status, date) {
  const every = groups.flatMap(g => g.cards), own = every.filter(hasAny).length;
  const tabs = [['all', '全部'], ['owned', '已收'], ['missing', '未收'], ['dup', '可交換'], ['want', '想要']];
  const dup = c => qtyOf(c) > 1 || foilKeys(c).some(k => foilQty(c, k) > 1);
  return `<div class="sh"><h1>${esc(shareTitle(groups.map(g => g.sr)))}</h1><p>已收 ${own} / ${every.length}・${esc(date)}</p>` +
    tabs.map(([k]) => `<input type="radio" name="f" id="f-${k}"${k === status ? ' checked' : ''}>`).join('') +
    `<div class="f">${tabs.map(([k, n]) => `<label for="f-${k}">${n}</label>`).join('')}</div>` + groups.map(({ sr, cards }) => {
      const cls = [['o', hasAny], ['m', c => !hasAny(c)], ['d', dup], ['w', c => !hasAny(c) && c.want]].filter(([, fn]) => cards.some(fn)).map(([k]) => k).join(' ');
      return (groups.length > 1 ? `<h2 class="s ${cls}">${esc(srLabel(sr))}</h2>` : '') + '<div class="g">' + cards.map(c => {
      const q = qtyOf(c), has = hasAny(c), ft = foilText(c), a = imageSrc(sr, c) || c.image2 || '', b = a !== c.image2 && c.image2 || '';
      return `<div class="c${has ? ' o' : ''}${dup(c) ? ' d' : ''}${!has && c.want ? ' w' : ''}"><div class="i">${a ? `<img loading="lazy" referrerpolicy="no-referrer" alt="${esc(label(c))}" src="${esc(a)}"${b ? ` data-b="${esc(b)}" onerror="this.onerror=null;this.src=this.dataset.b"` : ''}>` : ''}</div>` +
        `<div class="t"><span>${esc(c.no)} ${esc(c.rarity)}</span>${q ? `<b>×${q}</b>` : !has && c.want ? '<b>★</b>' : ''}</div>${ft ? `<div class="t"><b>✦ ${esc(ft)}</b></div>` : ''}<div class="n">${esc(label(c))}</div></div>`;
      }).join('') + '</div>';
    }).join('') + '</div>';
}
const today = () => { const d = new Date(); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; };
/** 連結格式 #v=系列序號.日期.篩選.每張一碼；多個系列時，序號和代碼各用 - 分隔（0-3…、201-05…）。每碼（0-9a-y=張數、z=想要）；順序依 catalog.json，日後卡表只能往後加 */
function shareLink(list, status) {      // list = [{ sr, idx, base }]
  const code = list.map(({ sr, base }) => base.cards.map(b => {
    const c = sr.cards.find(x => (b.officialId && x.officialId === b.officialId) || (!x.officialId && x.no === b.no)); if (!c) return '0';
    return qtyOf(c) ? Math.min(34, qtyOf(c)).toString(36) : c.want ? 'z' : '0';
  }).join('').replace(/0+$/, '')).join('-');
  return `${location.origin}${location.pathname}#v=${list.map(x => x.idx).join('-')}.${today().replace(/\//g, '-')}.${status}.${code}`;
}
async function getCatalog() { try { return await (await fetch('catalog.json')).json(); } catch (e) { return null; } }
async function openShare(series, f) {
  if (!series.length) return toast('請先勾選至少一個系列');
  const q = f.q.trim().toLowerCase(), status = f.status;
  const groups = series.map(sr => ({ sr, cards: sr.cards.filter(c => (!f.rarities.size || f.rarities.has(c.rarity || '')) && (!q || hay(c).includes(q))).sort(cmpNo) })).filter(g => g.cards.length);
  const cat = await getCatalog();
  const linkable = series.map(sr => { const idx = cat ? cat.series.findIndex(s => s.name === sr.name) : -1; return { sr, idx, base: cat && cat.series[idx] }; }).filter(x => x.base);
  const link = linkable.length ? shareLink(linkable, status) : '', title = shareTitle(series), left = series.length - linkable.length;
  const m = modal('分享「' + title + '」', h('div', {},
    h('p', { class: 'hint' }, '對方只能看，不能改你的紀錄。內容是現在的樣子，之後有變動要再分享一次。'),
    link ? h('div', { class: 'field' },
      h('button', { class: 'btn', onclick: async () => {
        try { if (navigator.share) { await navigator.share({ title: shareTitle(linkable.map(x => x.sr)), url: link }); m.close(); return; } } catch (e) { if (e.name === 'AbortError') return; }
        try { await navigator.clipboard.writeText(link); toast('已複製連結'); m.close(); } catch (e) { prompt('複製這個連結：', link); }
      } }, '分享連結'),
      h('span', { class: 'hint' }, `${linkable.length > 1 ? `包含勾選的 ${linkable.length} 個系列` : '整個系列'}，點開就能看，最適合貼到 LINE。${left ? `（自己新增的 ${left} 個系列不能用連結分享，不會包含在內）` : ''}`)) : h('p', { class: 'hint' }, '自己新增的系列不能用連結分享，請輸出 HTML。'),
    h('div', { class: 'field' },
      h('button', { class: 'btn ghost', onclick: async () => {
        const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${SHARE_CSS}</style></head><body>${shareBody(groups, status, today())}</body></html>`;
        const file = new File([html], `${title.replace(/[【】\\/:*?"<>|]/g, ' ').trim().replace(/\s+/g, '-')}-${today().replace(/\//g, '-')}.html`, { type: 'text/html' });
        try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); m.close(); return; } } catch (e) { if (e.name === 'AbortError') return; }
        const a = h('a', { href: URL.createObjectURL(file), download: file.name }); document.body.append(a); a.click(); a.remove(); m.close();
      } }, '輸出 HTML 檔'),
      h('span', { class: 'hint' }, `${groups.reduce((n, g) => n + g.cards.length, 0)} 張（會套用你選的稀有度和搜尋）。看卡圖需要網路。`))));
}
/** 用分享連結打開：只顯示，完全不讀寫這支手機上的收藏 */
async function renderShared() {
  const [i, date = '', status, code = ''] = decodeURIComponent(location.hash.slice(3)).split('.');
  const cat = await getCatalog(), codes = code.split('-');
  const groups = i.split('-').map((n, g) => [cat && cat.series[+n], codes[g] || '']).filter(([base]) => base).map(([base, s]) => ({ sr: { name: base.name },
    cards: base.cards.map((c, k) => { const v = s[k] || '0', n = v === 'z' ? 0 : parseInt(v, 36) || 0; return { ...c, qty: n, owned: n > 0, want: v === 'z' }; }).filter(c => c.owned || c.want || !homeCard(c, cat.series)).sort(cmpNo) }));
  if (!groups.length) { document.body.innerHTML = '<p style="padding:24px">這個分享連結打不開，請確認網路，或請對方重新分享。</p>'; return; }
  document.querySelector('link[rel=stylesheet]').remove();
  document.head.append(h('style', {}, SHARE_CSS)); document.title = shareTitle(groups.map(g => g.sr));
  document.body.innerHTML = shareBody(groups, ['all', 'owned', 'missing', 'dup', 'want'].includes(status) ? status : 'all', date.replace(/-/g, '/'));
  const first = document.querySelector(`img[data-b][src*="${SLOW}"]`);
  if (first) slow.probe(first.src, () => document.querySelectorAll(`img[data-b][src*="${SLOW}"]`).forEach(x => { if (!(x.complete && x.naturalWidth)) x.src = x.dataset.b; }));
  $('.sh').append(h('a', { class: 'own', href: location.pathname }, '建立自己的圖鑑 →'));
}

// ───────────── 啟動 ─────────────
window.addEventListener('hashchange', () => location.reload());
(async function init() {
  if (location.hash.startsWith('#v=')) return renderShared();
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
  const db = await kv.get('db'); if (db && Array.isArray(db.series)) state.db = normalize(db);
  const ls = await kv.get('listings'); if (Array.isArray(ls)) state.listings = ls;
  const meta = await kv.get('meta'); if (meta && typeof meta === 'object') Object.assign(state.meta, meta);
  await loadCatalog();
  sync.cfg = await kv.get('sync') || null;
  render(); renderBackupBar();
  sync.run();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync.run(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
