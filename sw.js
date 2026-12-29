// 只快取程式本體，讓網站離線也能開；資料在 IndexedDB，卡圖由瀏覽器自己快取。
const V = 'ptcg-v3';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'catalog.json', 'manifest.json', 'icon.svg', 'icon-180.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;   // 外部卡圖不攔截
  // 網路優先，每次都向伺服器確認有沒有新版（GitHub Pages 預設會讓瀏覽器沿用舊檔 10 分鐘）；連不上才用快取
  e.respondWith(fetch(u.href, { cache: 'no-cache' }).then(r => { const cp = r.clone(); caches.open(V).then(c => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
});
