const CACHE = 'pflegefokus-v75-activity-all-time';
const SUPABASE_SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
const ASSETS = [
  './', './index.html', './manifest.webmanifest', './icon.svg',
  './cloud-config.js', './account.js?v=11', './learning-activity.js?v=2', './design.css?v=12',
  './assets/pflegefokus-willkommen.webp?v=3', './library.css?v=9',
  './disease-library.js?v=3', './library.js?v=15', './assets/atmung-schema.svg',
  './assets/haut-schema.svg', './glossary.js?v=12', './exam-practice.html',
  './practical-training.css?v=2', './practical-training.js?v=5', './model-application.js?v=3', './oral-guided.js?v=3', './exam-practice.js?v=19', './written-settings.js?v=1', './learning-upgrade.js?v=12', './anatomy-depth.js?v=1', './learning-expansion.js?v=10', './curriculum.js?v=2',
  './visual-library.js?v=26', './visual-library.css?v=13',
  './study-layout.css?v=12', './forum.css?v=3', './forum.js?v=4', './study-icons.js', './practice-decisions.js', './emergency-decisions.js', './advanced-training.js?v=2', './exam-answers.js?v=2', './voice-answers.js?v=8', './transcription-worker.js?v=1',
  './assets/setting-avatare.webp', './assets/setting-avatare-ergaenzung.webp', './assets/anastasia-pflege-illustration.svg', './assets/heart-study.webp',
  './assets/lung-study.webp', './assets/glucose-study.webp'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS);
    try {
      const response = await fetch(SUPABASE_SDK, {signal: AbortSignal.timeout(8000)});
      if (response.ok) await cache.put(SUPABASE_SDK, response);
    } catch {
      // The local app can install even if the auth library is temporarily unreachable.
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE && key.startsWith('pflegefokus-v'))
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET'
      || (new URL(request.url).origin !== self.location.origin && request.url !== SUPABASE_SDK)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(request);
      if (response.ok) event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
      return response;
    } catch {
      const cached = await cache.match(request);
      if (cached) return cached;
      if (request.mode === 'navigate') {
        return (await cache.match('./index.html')) || Response.error();
      }
      return Response.error();
    }
  })());
});

