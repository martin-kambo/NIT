/* eTaifa Link — PWA support script.
 *
 * Part 1 — service-worker registration and offline-state class (Phase 4B.48). Code unchanged in Phase 4B.48A.
 * Part 2 — "Install App" button (Phase 4B.48A). Independent of Part 1: it never touches the service worker or any
 *          cache, and it keeps working where service workers are unsupported (for example, to show iOS instructions).
 *
 * Neither part contains auth, API calls, voting/payment logic or push. Failures are logged and swallowed so they can
 * never break the application. */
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

/* ── Part 2: Install App button (Phase 4B.48A) ───────────────────────────────────────────────────────────────
 * States:  hidden -> native -> accepted -> installed     (the browser offered an install prompt)
 *          hidden -> help                                (the browser has no install prompt: show instructions)
 * The saved beforeinstallprompt event is single-use, so it is cleared as soon as prompt() has been called.
 * The prompt is only ever shown in response to a click; it is never forced or repeated automatically.
 * Markup and styles live in index.html (#installAppBtn and friends); if that markup is absent this does nothing. */
(function () {
  'use strict';

  var btn, ddBtn, triggers, chip, chipText, live, help, helpText, helpClose;   // triggers: header button + account-menu item (narrow signed-in phones)
  var savedEvent = null;
  var state = 'hidden';      // 'hidden' | 'native' | 'help' | 'accepted' | 'installed'
  var helpOpen = false;
  var busy = false;
  var lastTrigger = null;
  var nativeCapable = ('onbeforeinstallprompt' in window);

  var HELP = {
    'ios-safari': 'Tap the Share button in Safari, then choose \u201CAdd to Home Screen\u201D.',
    'ios-other': 'Open this page in Safari, tap the Share button, then choose \u201CAdd to Home Screen\u201D.',
    'android': 'Open your browser menu (\u22EE) and choose \u201CInstall app\u201D or \u201CAdd to Home screen\u201D.',
    'desktop': 'In Chrome or Edge, use the install icon at the right end of the address bar, or open the browser menu and choose Install. ' +
               'In Safari on a Mac, choose File \u2192 Add to Dock. Some browsers, such as Firefox, may not support installing websites as apps.'
  };

  // Never let a failure here surface as an application error.
  function safe(fn) {
    return function () {
      try { return fn.apply(this, arguments); }
      catch (err) { console.warn('[pwa] install button: ' + (err && err.name) + ': ' + (err && err.message)); }
    };
  }

  function standalone() {
    try {
      if (window.navigator.standalone === true) { return true; }                       // iOS home-screen app
      var modes = ['standalone', 'minimal-ui', 'window-controls-overlay'];
      for (var i = 0; i < modes.length; i++) {
        if (window.matchMedia('(display-mode: ' + modes[i] + ')').matches) { return true; }
      }
    } catch (e) { /* treat as not installed */ }
    return false;
  }

  function platform() {
    var ua = navigator.userAgent || '';
    var iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;   // iPad asking for the desktop site
    if (/iPhone|iPad|iPod/.test(ua) || iPadOS) {
      return /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua) ? 'ios-other' : 'ios-safari';
    }
    if (/Android/i.test(ua)) { return 'android'; }
    return 'desktop';
  }

  function setHidden(el, hide) {
    if (!el) { return; }
    if (hide) { el.setAttribute('hidden', ''); } else { el.removeAttribute('hidden'); }
  }

  function say(message) {                       // screen-reader announcement (visually hidden live region)
    if (!live) { return; }
    live.textContent = '';
    live.textContent = message;
  }

  function focusVisibleTrigger() {          // the header button, or the menu item if the header button is not displayed
    var order = lastTrigger ? [lastTrigger].concat(triggers || []) : (triggers || []);
    for (var i = 0; i < order.length; i++) {
      if (order[i] && !order[i].hidden && order[i].offsetParent !== null) { order[i].focus(); return; }
    }
  }

  function closeHelp(returnFocus) {
    if (!helpOpen) { return; }
    helpOpen = false;
    setHidden(help, true);
    if (returnFocus) { focusVisibleTrigger(); }
  }

  function openHelp() {
    if (!help || !helpText) { return; }
    helpText.textContent = HELP[platform()];
    helpOpen = true;
    setHidden(help, false);
  }

  function render() {
    if (!btn || !triggers) { return; }
    if (standalone()) { state = 'hidden'; savedEvent = null; }   // already running as the installed app: show nothing
    var showButton = (state === 'native' || state === 'help');
    for (var i = 0; i < triggers.length; i++) {
      var t = triggers[i];
      setHidden(t, !showButton);
      if (state === 'help') {                                      // the trigger toggles the instructions panel
        t.setAttribute('aria-controls', 'installAppHelp');
        t.setAttribute('aria-expanded', helpOpen ? 'true' : 'false');
      } else {
        t.removeAttribute('aria-controls');
        t.removeAttribute('aria-expanded');
      }
      t.disabled = busy;
      if (busy) { t.setAttribute('aria-busy', 'true'); } else { t.removeAttribute('aria-busy'); }
    }
    if (state !== 'help') { closeHelp(false); }

    var chipMessage = state === 'installed' ? 'App installed' : (state === 'accepted' ? 'Install accepted' : '');
    setHidden(chip, !chipMessage);
    if (chipText) { chipText.textContent = chipMessage; }
  }

  var onClick = safe(function (e) {
    lastTrigger = (e && e.currentTarget) || btn;
    if (state === 'help') {
      if (helpOpen) { closeHelp(true); } else { openHelp(); }
      render();
      return;
    }
    if (state !== 'native' || !savedEvent || busy) { return; }

    var promptEvent = savedEvent;
    savedEvent = null;                                              // single use: never call prompt() twice
    busy = true;
    render();

    var settled = false;                                            // finish/fallBack may both fire; only the first one counts
    var finish = safe(function (outcome) {
      if (settled) { return; }
      settled = true;
      busy = false;
      if (outcome === 'accepted') { state = 'accepted'; say('Install accepted.'); }
      else if (outcome === 'dismissed') { state = 'hidden'; say('Installation cancelled.'); }
      else { state = 'hidden'; }
      render();
    });
    var fallBack = safe(function () {                               // never leave a dead button: show the instructions instead
      if (settled) { return; }
      settled = true;
      busy = false;
      state = 'help';
      render();
    });

    try {
      var result = promptEvent.prompt();
      if (result && typeof result.then === 'function') { result.then(null, fallBack); }   // prompt() itself rejected
      Promise.resolve(promptEvent.userChoice || result).then(function (choice) { finish(choice && choice.outcome); }, fallBack);
    } catch (err) {
      fallBack();
    }
  });

  // Registered immediately (not after login) so visitors who are not signed in are covered too.
  window.addEventListener('beforeinstallprompt', safe(function (e) {
    e.preventDefault();                                             // keep the event for the button; also suppresses Chrome's automatic mini-infobar
    savedEvent = e;
    if (standalone() || state === 'installed' || state === 'accepted') { return; }
    state = 'native';
    render();
  }));

  window.addEventListener('appinstalled', safe(function () {
    savedEvent = null;
    busy = false;
    if (standalone()) { state = 'hidden'; }
    else { state = 'installed'; say('App installed.'); }
    render();
  }));

  try {
    var displayMode = window.matchMedia('(display-mode: standalone)');
    var onModeChange = safe(render);
    if (displayMode.addEventListener) { displayMode.addEventListener('change', onModeChange); }
    else if (displayMode.addListener) { displayMode.addListener(onModeChange); }
  } catch (e) { /* matchMedia unavailable: skip live display-mode updates */ }

  var init = safe(function () {
    btn = document.getElementById('installAppBtn');
    if (!btn) { return; }                                           // markup not present: do nothing
    ddBtn = document.getElementById('ddInstallApp');
    triggers = ddBtn ? [btn, ddBtn] : [btn];
    chip = document.getElementById('installAppChip');
    chipText = document.getElementById('installAppChipText');
    live = document.getElementById('installAppLive');
    help = document.getElementById('installAppHelp');
    helpText = document.getElementById('installAppHelpText');
    helpClose = document.getElementById('installAppHelpClose');

    for (var i = 0; i < triggers.length; i++) { triggers[i].addEventListener('click', onClick); }
    if (helpClose) { helpClose.addEventListener('click', safe(function () { closeHelp(true); render(); })); }
    document.addEventListener('keydown', safe(function (e) {
      if (helpOpen && (e.key === 'Escape' || e.key === 'Esc')) { closeHelp(true); render(); }
    }));
    document.addEventListener('pointerdown', safe(function (e) {   // tapping elsewhere closes the (non-modal) panel
      if (helpOpen && help && !help.contains(e.target) && !triggers.some(function (t) { return t.contains(e.target); })) { closeHelp(false); render(); }
    }));

    // Browsers with no install prompt (Safari, Firefox, iOS browsers): offer instructions instead of nothing.
    if (state === 'hidden' && !nativeCapable && !standalone()) { state = 'help'; }
    render();
  });

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); }
  else { init(); }
})();
