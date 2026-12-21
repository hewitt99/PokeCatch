(function () {
  'use strict';
  if (window.__pcwrBoot) return;
  window.__pcwrBoot = true;

  const PCWR = globalThis.PCWR;
  if (!PCWR?.bridge || !PCWR?.ui) {
    console.warn('[PokeCatch 助手] modules missing');
    return;
  }

  function start() {
    PCWR.ui.render();
    try {
      PCWR.shinyDexBadge?.start?.();
    } catch {}
    PCWR.bridge.exposeDebug({ started: true });
    PCWR.wasmHost?.exposeDebug?.();
    // Keep fab alive across SPA route swaps; refresh open panel when idle.
    // Closed: still refresh shiny neon on the topbar button.
    setInterval(() => {
      if (!document.getElementById('pcwr-root')) {
        try {
          PCWR.ui.render();
        } catch {}
        return;
      }
      if (PCWR.wasmHost?.busy?.() || PCWR.sim?.busy?.()) return;
      if (PCWR.ui.state.open) {
        PCWR.ui.render();
        return;
      }
      try {
        PCWR.ui.syncFabShinyNeon?.();
      } catch {}
    }, 4000);
  }

  PCWR.bridge
    .waitReady()
    .then(start)
    .catch((err) => {
      console.warn('[PokeCatch 助手]', err);
      PCWR.ui.render();
    });

  // Show fab immediately while waiting
  try {
    PCWR.ui.render();
  } catch (_) {}
  try {
    PCWR.shinyDexBadge?.start?.();
  } catch (_) {}
})();
