/* eTaifa Link — service-worker registration and offline-state class (Phase 4B.48).
 * Deliberately tiny and independent: no install prompt, no auth, no API calls, no voting/payment logic,
 * no push. Failures are logged and swallowed so they can never break the application. */
(function () {
  'use strict';

  var root = document.documentElement;

  function syncOfflineClass() {
    if (navigator.onLine === false) { root.classList.add('offline'); }
    else { root.classList.remove('offline'); }
  }
  window.addEventListener('online', syncOfflineClass);
  window.addEventListener('offline', syncOfflineClass);
  syncOfflineClass();

  if (!('serviceWorker' in navigator)) {
    console.info('[pwa] Service workers are not available here (unsupported browser or insecure context); skipping registration.');
    return;
  }

  function register() {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then(function (reg) {
        console.info('[pwa] Service worker registered. scope=' + reg.scope);
      })
      .catch(function (err) {
        console.warn('[pwa] Service worker registration failed: ' + (err && err.name) + ': ' + (err && err.message));
      });
  }

  if (document.readyState === 'complete') { register(); }
  else { window.addEventListener('load', register); }
})();
