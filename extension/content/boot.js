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
    PCWR.bridge.exposeDebug({ started: true });
    try {
      PCWR.predictJournal?.startObserver?.();
    } catch {}
    // Re-render occasionally so team changes in-game show up when panel is open
    setInterval(() => {
      if (PCWR.ui.state.open && !PCWR.sim.busy()) PCWR.ui.render();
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
})();
