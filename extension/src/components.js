/**
 * Light-DOM Web Components for the extension panel.
 * No Shadow DOM: content-script CSS under #pcwr-root must keep styling these tags.
 * Event wiring stays on data-* + ui.js delegation.
 */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const api = (PCWR.components = PCWR.components || {});

  function define(tag, Ctor) {
    if (customElements.get(tag)) return;
    customElements.define(tag, Ctor);
    api.tags = api.tags || {};
    api.tags[tag] = Ctor;
  }

  function setBoolAttr(el, name, on) {
    if (on) el.setAttribute(name, '');
    else el.removeAttribute(name);
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Autonomous chip (role=button). Keeps data-* for ui.js click delegation. */
  class PcwrChip extends HTMLElement {
    static get observedAttributes() {
      return ['on', 'disabled'];
    }

    connectedCallback() {
      this.classList.add('pcwr-chip');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'button');
      this.#sync();
      if (!this._keysBound) {
        this._keysBound = true;
        this.addEventListener('keydown', (e) => {
          if (this.hasAttribute('disabled')) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            this.click();
          }
        });
      }
    }

    attributeChangedCallback() {
      this.#sync();
    }

    #sync() {
      const on = this.hasAttribute('on');
      const disabled = this.hasAttribute('disabled');
      this.classList.toggle('on', on);
      this.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (this.getAttribute('role') === 'tab') {
        this.setAttribute('aria-selected', on ? 'true' : 'false');
      }
      this.tabIndex = disabled ? -1 : 0;
      this.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    }

    get on() {
      return this.hasAttribute('on');
    }
    set on(v) {
      setBoolAttr(this, 'on', !!v);
    }
  }

  class PcwrChipGroup extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-chip-group');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'group');
    }
  }

  class PcwrPillBar extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-pills');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'tablist');
    }
  }

  class PcwrBadge extends HTMLElement {
    static get observedAttributes() {
      return ['tone'];
    }

    connectedCallback() {
      this.classList.add('pcwr-badge');
      this.#syncTone();
    }

    attributeChangedCallback() {
      this.#syncTone();
    }

    #syncTone() {
      for (const t of ['good', 'warn', 'muted']) this.classList.remove(t);
      const tone = this.getAttribute('tone');
      if (tone) this.classList.add(tone);
    }
  }

  class PcwrCandyType extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-candy-type');
    }
  }

  /** Legacy floating launcher tag (panel entry is now a topbar `button#pcwr-fab`). */
  class PcwrFab extends HTMLElement {
    connectedCallback() {
      if (!this.id) this.id = 'pcwr-fab';
      if (!this.hasAttribute('role')) this.setAttribute('role', 'button');
      if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
      if (!this._keysBound) {
        this._keysBound = true;
        this.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            this.click();
          }
        });
      }
    }
  }

  /** Main panel shell (keeps #pcwr-panel). */
  class PcwrPanel extends HTMLElement {
    connectedCallback() {
      if (!this.id) this.id = 'pcwr-panel';
    }
  }

  class PcwrTabsWrap extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-tabs-wrap');
    }
  }

  class PcwrTabBar extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-tabs');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'tablist');
      if (this.hasAttribute('predict')) this.classList.add('predict');
      if (this.hasAttribute('primary')) this.classList.add('primary');
    }
  }

  /** Fight card shell (data-key stays for ui.js lookups). */
  class PcwrFight extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-fight');
    }
  }

  class PcwrFightHead extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-fight-h');
    }
  }

  /** Action button row under a fight card (children stay native buttons). */
  class PcwrActions extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-actions');
      if (this.hasAttribute('top')) this.classList.add('pcwr-actions-top');
    }
  }

  /** Result pane switcher (当前 / 可用 / 目标 …). */
  class PcwrPanes extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-panes');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'tablist');
    }
  }

  /** Target-lane sub-switcher. */
  class PcwrSubpanes extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-subpanes');
      if (!this.hasAttribute('role')) this.setAttribute('role', 'tablist');
    }
  }

  class PcwrPaneBody extends HTMLElement {
    connectedCallback() {
      this.classList.add('pcwr-pane-body');
    }
  }

  define('pcwr-chip', PcwrChip);
  define('pcwr-chip-group', PcwrChipGroup);
  define('pcwr-pill-bar', PcwrPillBar);
  define('pcwr-badge', PcwrBadge);
  define('pcwr-candy-type', PcwrCandyType);
  define('pcwr-fab', PcwrFab);
  define('pcwr-panel', PcwrPanel);
  define('pcwr-tabs-wrap', PcwrTabsWrap);
  define('pcwr-tab-bar', PcwrTabBar);
  define('pcwr-fight', PcwrFight);
  define('pcwr-fight-head', PcwrFightHead);
  define('pcwr-actions', PcwrActions);
  define('pcwr-panes', PcwrPanes);
  define('pcwr-subpanes', PcwrSubpanes);
  define('pcwr-pane-body', PcwrPaneBody);

  api.esc = esc;

  /** String helpers for ui.js template builders (tags upgrade after insert). */
  api.badgeHtml = (text, tone, title) => {
    const t = tone ? ` tone="${esc(tone)}"` : '';
    const tip = title ? ` title="${esc(title)}"` : '';
    return `<pcwr-badge${t}${tip}>${esc(text)}</pcwr-badge>`;
  };

  api.chipHtml = ({
    label,
    on,
    value,
    dataset = {},
    role,
    disabled,
  } = {}) => {
    const attrs = [];
    if (on) attrs.push('on');
    if (disabled) attrs.push('disabled');
    if (value != null && value !== '') attrs.push(`value="${esc(value)}"`);
    if (role) attrs.push(`role="${esc(role)}"`);
    for (const [k, v] of Object.entries(dataset)) {
      if (v == null || v === '') continue;
      attrs.push(`data-${k}="${esc(v)}"`);
    }
    return `<pcwr-chip ${attrs.join(' ')}>${esc(label ?? '')}</pcwr-chip>`;
  };
})();
