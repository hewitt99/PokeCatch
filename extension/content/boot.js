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
    // Re-render occasionally so team changes in-game show up when panel is open.
    // Skip while typing — innerHTML replace would kill the input.
    setInterval(() => {
      if (!PCWR.ui.state.open || PCWR.sim.busy()) return;
      const ae = document.activeElement;
      const panel = document.getElementById('pcwr-panel');
      if (PCWR.ui.state.composing) return;
      if (
        ae &&
        panel?.contains(ae) &&
        (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)
      ) {
        return;
      }
      PCWR.ui.render();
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
