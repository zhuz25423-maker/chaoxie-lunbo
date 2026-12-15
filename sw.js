/* 抄写轮播助手 Service Worker：外壳网络优先、断网回缓存。
   只缓存本站 GET 请求；语音/反馈接口在别的域名，本来就不会经过这里。 */
const CACHE = "chaoxie-lunbo-v1";
const SHELL = ["/", "/manifest.json", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/sw.js") return; // 总用最新的
  e.respondWith(
    fetch(e.request).then((res) => {
      // 只缓存成功的响应：出错的页面（500 等）不要进缓存，免得断网时拿出错页当正文
      if (res.ok){
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
