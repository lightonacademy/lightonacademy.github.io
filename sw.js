/* LightOn Academy — service worker
 * - The app opens straight from the phone, online or offline, and gets the newest copy in the background.
 * - Entries saved offline are sent from here when the network returns, even if the app is closed (Android).
 * - Lists from the server are never cached here; the app keeps its own copy.
 * Bump VERSION whenever you upload new files so phones pick up the update.
 */
var VERSION = 'lighton-v6.14.0';
var SHELL = ['./', 'index.html', 'config.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); })); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION && k !== 'lo-share'; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('message', function (e) { if (e.data === 'skipWaiting') self.skipWaiting(); });

function keep(name, res) { if (res && res.ok) { var copy = res.clone(); return caches.open(VERSION).then(function (c) { return c.put(name, copy); }).then(function () { return res; }); } return res; }
function saved(name) { return caches.open(VERSION).then(function (c) { return c.match(name, { ignoreSearch: true }); }); }

/* Sharing from WhatsApp (or Contacts) into the installed app: a contact card, an exported chat or text.
   The shared item is kept for a moment, then the app opens Leads with it filled in. */
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'POST' || new URL(req.url).pathname.indexOf('/share-target') < 0) return;
  e.respondWith(req.formData().then(function (fd) {
    var d = { title: fd.get('title') || '', text: fd.get('text') || '', url: fd.get('url') || '' };
    var files = fd.getAll('file').filter(function (f) { return f && typeof f.text === 'function'; });
    return Promise.all(files.map(function (f) { return f.text().then(function (t) { return { name: f.name || '', type: f.type || '', text: t }; }); })).then(function (list) {
      list.forEach(function (f) {
        if (/vcard|\.vcf$/i.test(f.type + ' ' + f.name)) d.vcf = (d.vcf || '') + '\n' + f.text;
        else { d.file = (d.file || '') + '\n' + f.text.slice(0, 200000); d.fileName = d.fileName || f.name; }
      });
      return caches.open('lo-share').then(function (c) { return c.put('./__shared', new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json' } })); });
    });
  }).catch(function () {}).then(function () { return Response.redirect('./?share=1', 303); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;                                  // server calls (POST) go straight to the network
  var url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') {                                     // the saved app at once; the newest copy for next time
    var fresh = /[?&]fresh=/.test(url.search);
    var net = fetch('index.html', { cache: 'no-cache' }).then(function (res) { return keep('index.html', res); });
    e.respondWith(fresh ? net.catch(function () { return saved('index.html'); }) : saved('index.html').then(function (hit) { return hit || net; }));
    e.waitUntil(net.catch(function () {}));
    return;
  }
  if (/config\.js$/.test(url.pathname)) {                            // the latest settings, but never wait long for them
    var got = fetch(new Request(req.url, { cache: 'no-store' })).then(function (res) { return keep('config.js', res); });
    e.respondWith(new Promise(function (done, fail) {
      var t = setTimeout(function () { saved('config.js').then(function (r) { if (r) done(r); }); }, 1500);
      got.then(function (r) { clearTimeout(t); if (r.ok) return done(r); return saved('config.js').then(function (s) { done(s || r); }); })
        .catch(function (err) { clearTimeout(t); saved('config.js').then(function (s) { if (s) done(s); else fail(err); }); });
    }));
    return;
  }
  e.respondWith(caches.match(req).then(function (r) { return r || fetch(req).then(function (res) { return keep(req, res); }); }));
});

/* ---------- background sending ---------- */
function db() {
  return new Promise(function (res, rej) {
    var r = indexedDB.open('lighton', 1);
    r.onupgradeneeded = function () { ['q', 'done', 'kv'].forEach(function (n) { r.result.createObjectStore(n, { keyPath: n === 'kv' ? 'k' : 'rid' }); }); };
    r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
  });
}
function run(d, store, mode, job) {
  return new Promise(function (res, rej) { var t = d.transaction(store, mode), q = job(t.objectStore(store)); t.oncomplete = function () { res(q && q.result); }; t.onerror = t.onabort = function () { rej(t.error); }; });
}
function sendWaiting() {
  return db().then(function (d) {
    return run(d, 'kv', 'readonly', function (s) { return s.get('me'); }).then(function (me) {
      if (!me || !me.api) return;
      return run(d, 'q', 'readonly', function (s) { return s.getAll(); }).then(function (list) {
        list = list.filter(function (x) { return x.who === me.who; }).sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; });
        var step = function () {
          var x = list.shift(); if (!x) return;
          var args = x.args.map(function (a) { return a === '~' ? me.token : a; });
          return fetch(me.api, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn: 'apiSend', args: [x.rid, x.fn, args] }) })
            .then(function (r) { if (!r.ok) throw new Error('retry'); return r.json(); }).then(function (j) {
              var err = j && !j.ok ? String(j.error || '') : '';
              if (/STILL_SAVING|lock timeout|holding the lock|too many times|simultaneous/i.test(err)) throw new Error('retry');
              if (/SESSION_EXPIRED|Unknown request/.test(err)) { list = []; return; }      // wait for the person to log in / the server update
              return run(d, 'done', 'readwrite', function (s) { return s.put({ rid: x.rid, ok: !err, r: j.result, err: err.replace(/^Exception:\s*/, '') }); })
                .then(function () { return run(d, 'q', 'readwrite', function (s) { return s.delete(x.rid); }); }).then(step);
            });
        };
        return step();
      });
    });
  }).then(function () { return self.clients.matchAll(); }).then(function (cs) { cs.forEach(function (c) { c.postMessage('lo-done'); }); });
}
self.addEventListener('sync', function (e) { if (e.tag === 'lo-send') e.waitUntil(sendWaiting()); });
