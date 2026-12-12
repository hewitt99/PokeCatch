// Captures the game's module table before it freezes. Must run at document_start in the page world.
(function () {
  'use strict';
  if (window.__pcwrEarly) return;
  window.__pcwrEarly = true;

  // Deployment id from boot.js — bump when adapting to a new game build.
  const EXPECTED_BUILD = '2df7d0f5fb';
  window.__pcwrExpectedBuild = EXPECTED_BUILD;

  let listening = true;
  const isNamespace = (o) =>
    !!o &&
    typeof o === 'object' &&
    'STORY' in o &&
    'Adventure' in o &&
    'Game' in o &&
    'DAYTIME' in o;

  Object.freeze = new Proxy(Object.freeze, {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      if (listening) {
        try {
          if (isNamespace(result)) {
            window.__pcwrNS = result;
            listening = false;
          }
        } catch (_) {}
      }
      return result;
    },
  });
})();
