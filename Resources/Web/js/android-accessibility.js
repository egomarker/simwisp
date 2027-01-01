let openMenu = null;
const icon = content => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${content}</svg>`;
const fields = [
  ['talkback', 'TalkBack', icon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="7" r="1"/><path d="m7 10 5 1 5-1M12 11v4m0 0-3 3m3-3 3 3"/>')],
  ['text_size', '200% text size', '<span class="android-a11y-letter" aria-hidden="true">Aa</span>'],
  ['bold_font', 'Bold font', '<span class="android-a11y-letter android-a11y-bold" aria-hidden="true">B</span>'],
  ['high_contrast', 'High contrast', icon('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17Z" fill="currentColor" stroke="none"/>')],
];

// Construction/stream events never read device settings. Only open() does.
export class AndroidAccessibilityMenu {
  static nextID = 0;
  #trigger; #menu; #status; #settings; #content; #activity; #read; #write; #toggleInspector; #onError;
  #focusAfterBusy = null;
  #listeners = []; #disposed = false; #generation = 0; #loading = false; #writing = false; #values = {};
  constructor(trigger, { read, write, toggleInspector, navigation = false, onError = () => {} }) {
    this.#trigger = trigger; this.#read = read; this.#write = write;
    this.#toggleInspector = toggleInspector; this.#onError = onError;
    const menu = document.createElement('section'); this.#menu = menu;
    menu.className = 'android-accessibility-menu'; menu.hidden = true; menu.tabIndex = -1;
    menu.id = `android-accessibility-menu-${++AndroidAccessibilityMenu.nextID}`;
    menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', 'Android accessibility');
    menu.innerHTML = `<header><h2>Accessibility</h2><span class="android-a11y-platform">Android</span></header><div class="android-a11y-settings" role="group" aria-label="Android accessibility settings"><div class="android-a11y-content">${fields.map(([key, label, symbol]) => `<button type="button" class="android-a11y-row" data-setting="${key}" role="switch" aria-checked="false" aria-label="${label}" disabled>${symbol}<span class="android-a11y-label">${label}</span><span class="android-a11y-switch" aria-hidden="true"></span></button>`).join('')}</div><div class="android-a11y-loading" role="status" aria-label="Loading accessibility settings" hidden><span class="spinner" aria-hidden="true"></span></div></div><div class="android-a11y-divider"></div><button type="button" class="android-a11y-row" data-action="show-inspector">${icon('<rect x="2.5" y="4.5" width="19" height="15" rx="2.5"/><path d="m7 9 3 3-3 3m6 0h4"/>')}<span class="android-a11y-label">Show TalkBack inspector</span>${icon('<path d="m9 6 6 6-6 6"/>')}</button><p class="android-a11y-request-status" role="status" aria-live="polite"></p>`;
    if (navigation) {
      this.navigation = new TalkBackToolbar(trigger);
      this.inspectorButton.insertAdjacentHTML('beforebegin',         `<button type="button" class="android-a11y-row" data-action="talkback-navigation">
          ${icon('<path d="M3 12h18M7 8l-4 4 4 4m10-8 4 4-4 4M12 3v18m-4-14 4-4 4 4m-8 10 4 4 4-4"/>')}
          <span class="android-a11y-label">TalkBack navigation</span>${icon('<path d="m9 6 6 6-6 6"/>')}
        </button>`);
    }
    this.#settings = menu.querySelector('.android-a11y-settings');
    this.#content = menu.querySelector('.android-a11y-content');
    this.#activity = menu.querySelector('.android-a11y-loading');
    this.#status = menu.querySelector('.android-a11y-request-status');
    this.#status.id = menu.id + '-status'; menu.setAttribute('aria-describedby', this.#status.id);
    trigger.setAttribute('aria-controls', menu.id); trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
    document.body.append(menu);
    const listen = (node, type, handler, options) => { node.addEventListener(type, handler, options); this.#listeners.push(() => node.removeEventListener(type, handler, options)); };
    listen(trigger, 'click', e => this.open(menu.hidden, e.detail === 0));
    listen(menu, 'click', e => {
      const button = e.target.closest('button'); if (!button || button.disabled || !menu.contains(button)) return;
      if (button.dataset.setting) this.#toggle(button.dataset.setting);
      else if (button.dataset.action === 'talkback-navigation') {
        if (this.#loading || this.#writing) return;
        if (!this.navigation?.available) return this.#error(Error('Connect to a supported emulator to use navigation.'));
        if (this.#values.talkback !== true) return this.#error(Error('Turn on TalkBack before opening navigation.'));
        this.open(false); this.navigation.open();
      } else if (button.dataset.action === 'show-inspector') {
        this.open(false, true);
        Promise.resolve().then(() => { if (!this.#disposed) return this.#toggleInspector(); }).catch(error => { if (!this.#disposed) this.#onError(error); });
      }
    });
    listen(menu, 'keydown', e => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const buttons = [...menu.querySelectorAll('button:not(:disabled)')]; if (!buttons.length) return;
      e.preventDefault(); const i = buttons.indexOf(document.activeElement), n = buttons.length;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      buttons[next].focus({ preventScroll: true });
    });
    listen(document, 'keydown', e => { if (e.key === 'Escape' && !menu.hidden) { e.preventDefault(); this.open(false, true); } });
    listen(document, 'pointerdown', e => { if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) this.open(false); });
    listen(document, 'focusin', e => { if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) this.open(false); });
    listen(document, 'visibilitychange', () => { if (document.hidden) this.open(false); });
    listen(window, 'pagehide', () => this.open(false));
    listen(window, 'resize', () => this.#position()); listen(window, 'scroll', () => this.#position(), true);
    if (window.visualViewport) { listen(window.visualViewport, 'resize', () => this.#position()); listen(window.visualViewport, 'scroll', () => this.#position()); }
    this.#render();
  }
  get inspectorButton() { return this.#menu.querySelector('[data-action="show-inspector"]'); }
  setInspectorOpen(value) {
    if (this.#disposed) return;
    this.inspectorButton.querySelector('.android-a11y-label').textContent = value ? 'Hide TalkBack inspector' : 'Show TalkBack inspector';
    this.#position();
  }
  #render() {
    const busy = this.#loading || this.#writing;
    this.#settings.setAttribute('aria-busy', String(busy));
    if (this.navigation) this.#menu.querySelector('[data-action="talkback-navigation"]').disabled = busy;
    if (busy && !this.#content.inert && this.#content.contains(document.activeElement)) {
      this.#focusAfterBusy = document.activeElement; this.#menu.focus({ preventScroll: true });
    }
    this.#content.inert = busy; this.#activity.hidden = !busy;
    this.#activity.setAttribute('aria-label', this.#writing ? 'Updating accessibility settings' : 'Loading accessibility settings');
    for (const button of this.#menu.querySelectorAll('[data-setting]')) {
      const value = this.#values[button.dataset.setting], known = typeof value === 'boolean';
      button.disabled = busy || !known;
      button.setAttribute('aria-checked', String(known && value));
    }
    if (!busy && this.#focusAfterBusy) {
      const target = this.#focusAfterBusy; this.#focusAfterBusy = null;
      if (!this.#menu.hidden && document.activeElement === this.#menu) {
        (target.disabled ? this.#menu.querySelector('button:not(:disabled)') : target)?.focus({ preventScroll: true });
      }
    }
    this.#position();
  }
  #error(error) {
    this.#status.textContent = String(error?.message || 'Settings unavailable. Close and reopen the menu to retry.').slice(0, 240);
    this.#status.classList.add('error'); this.#position();
  }
  async #toggle(setting) {
    if (this.#disposed || this.#menu.hidden || this.#loading || this.#writing || typeof this.#values[setting] !== 'boolean') return;
    const generation = this.#generation, enabled = !this.#values[setting];
    this.#writing = true; this.#status.textContent = ''; this.#status.classList.remove('error'); this.#render();
    try {
      const response = await this.#write(setting, enabled);
      if (this.#disposed || generation !== this.#generation) return;
      if (response?.setting !== setting || response.enabled !== enabled) throw Error('Setting not confirmed. Reopen the menu to read its current state.');
      this.#values[setting] = enabled;
    } catch (error) {
      if (!this.#disposed && generation === this.#generation) { delete this.#values[setting]; this.#error(error); }
    } finally {
      this.#writing = false; if (!this.#disposed) this.#render();
    }
  }
  open(value, focus = false) {
    if (this.#disposed || value === !this.#menu.hidden) return;
    if (value && openMenu && openMenu !== this) openMenu.open(false);
    const generation = ++this.#generation;
    this.#menu.hidden = !value; this.#trigger.setAttribute('aria-expanded', String(value));
    if (!value) { this.#focusAfterBusy = null; if (openMenu === this) openMenu = null; if (focus && this.#trigger.isConnected) this.#trigger.focus({ preventScroll: true }); return; }
    openMenu = this; this.#values = {}; this.#loading = true;
    this.#status.textContent = ''; this.#status.classList.remove('error'); this.#render();
    if (focus) this.#menu.focus({ preventScroll: true });
    Promise.resolve().then(() => {
      if (this.#disposed || generation !== this.#generation || this.#menu.hidden) return null;
      return this.#read();
    }).then(values => {
      if (this.#disposed || generation !== this.#generation || this.#menu.hidden) return;
      if (!fields.every(([key]) => typeof values?.[key] === 'boolean')) throw Error('Settings unavailable. Close and reopen the menu to retry.');
      this.#values = Object.fromEntries(fields.map(([key]) => [key, values[key]])); this.#status.textContent = '';
    }).catch(error => { if (!this.#disposed && generation === this.#generation && !this.#menu.hidden) this.#error(error); }).finally(() => {
      if (this.#disposed || generation !== this.#generation || this.#menu.hidden) return;
      this.#loading = false; this.#render();
      if (document.activeElement === this.#menu) this.#menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    });
  }
  #position() {
    const menu = this.#menu; if (this.#disposed || menu.hidden) return;
    const viewport = window.visualViewport, left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, t = this.#trigger.getBoundingClientRect(), w = Math.max(1, Math.min(320, width - 24));
    menu.style.width = w + 'px'; menu.style.left = Math.max(left + 12, Math.min(t.left, left + width - w - 12)) + 'px';
    menu.style.maxHeight = Math.max(0, t.top - top - 20) + 'px';
    menu.style.top = Math.max(top + 10, t.top - menu.getBoundingClientRect().height - 8) + 'px';
  }
  destroy() {
    if (this.#disposed) return; this.open(false); this.navigation?.bind(null); this.#disposed = true; this.#generation++;
    this.#listeners.splice(0).forEach(remove => remove()); this.#menu.remove();
  }
}

// Keep the real action group in flow, even while inert. Its normal flex wrapping
// (including after a resize) is the sole source of this slot's height.
class TalkBackToolbar {
  #trigger; #tools; #bar; #scroll; #status; #socket = null;
  #sequence = 0; #pending = null; #timer; #reopen = false;

  constructor(trigger) {
    this.#trigger = trigger;
    const tools = this.#tools = trigger.closest('.panel-actions');
    const slot = document.createElement('div'); slot.className = 'action-slot';
    const bar = this.#bar = document.createElement('div');
    bar.hidden = true; bar.className = 'talkback-bar';
    bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'TalkBack navigation');
    const arrow = (action, label, angle) => `<button type="button" data-gesture="${action}" aria-label="${label}" title="${label}">${icon(`<path transform="rotate(${angle} 12 12)" d="M3 12h18m-8-8 8 8-8 8"/>`)}</button>`;
    bar.innerHTML = `
      <button type="button" class="talkback-tools" aria-label="Close TalkBack navigation" title="Close TalkBack navigation and show simulator tools">
        ${icon('<path d="M6 6l12 12M18 6 6 18"/>')}
      </button>
      <div class="talkback-pair">${arrow('previous', 'Previous item (swipe left)', 180)}${arrow('next', 'Next item (swipe right)', 0)}</div>
      <div class="talkback-pair">${arrow('increase', 'Increase (swipe up)', -90)}${arrow('decrease', 'Decrease (swipe down)', 90)}</div>
      <button type="button" class="talkback-scroll" aria-label="Two-finger scroll" aria-pressed="false" title="Two-finger scroll: drag on the emulator screen">
        ${icon('<path d="M7 20V4m-4 4 4-4 4 4M17 4v16m-4-4 4 4 4-4"/>')}
      </button>
      <button type="button" data-gesture="activate" aria-label="Activate (double tap)" title="Activate (double tap)">
        ${icon('<path d="M6 9a5.5 5.5 0 1 1 10-3m-8 10V7a1.7 1.7 0 0 1 3.4 0v5l5 1a4 4 0 0 1 3.2 4l-.6 4H9l-5-6a1.7 1.7 0 0 1 2.4-2.4Z"/>')}<span>Activate</span>
      </button>
      <span class="talkback-error" role="alert"></span>`;
    this.#scroll = bar.querySelector('.talkback-scroll');
    this.#status = bar.querySelector('.talkback-error');
    tools.replaceWith(slot); slot.append(tools, bar);
    bar.querySelector('.talkback-tools').addEventListener('click', () => this.close(true));
    bar.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); this.close(true); }
    });
    bar.addEventListener('click', e => {
      if (document.hidden || bar.hidden || this.#pending || this.#status.textContent) return;
      const button = e.target.closest('button');
      if (button === this.#scroll) this.#scroll.setAttribute('aria-pressed', String(!this.twoFingerMode));
      else if (button?.dataset.gesture) this.#request(button.dataset.gesture);
    });
  }

  bind(socket) {
    if (socket === this.#socket) return;
    this.close(); this.#socket = socket;
  }
  get available() { return this.#socket?.readyState === WebSocket.OPEN; }
  get twoFingerMode() { return this.#scroll.getAttribute('aria-pressed') === 'true'; }
  // Carry a previously verified choice across rapid reloads, never a new,
  // unconfirmed menu click, a failed request, or the old server session.
  get reloadOpen() { return this.#reopen; }
  restore() {
    if (!this.available || !this.#bar.hidden) return;
    this.#reopen = true;
    this.open(false);
  }
  open(focus = true) {
    if (!this.#bar.hidden) return;
    this.#tools.inert = true; this.#status.textContent = ''; this.#bar.hidden = false;
    if (focus) this.#bar.querySelector('[data-gesture="previous"]').focus({ preventScroll: true });
    this.#request('open');
  }
  #request(action) {
    const request = ++this.#sequence;
    this.#pending = { request, action };
    this.#bar.setAttribute('aria-busy', 'true');
    for (const button of this.#bar.querySelectorAll('button:not(.talkback-tools)')) button.setAttribute('aria-disabled', 'true');
    this.#timer = setTimeout(() => this.receive({ request, message: 'No response. Check the emulator before retrying.' }), 6000);
    if (this.available) this.#socket.send(JSON.stringify({ type: 'talkback', action, request }));
    else this.close(true);
  }
  pause() {
    // Never replay interrupted gestures or retain an unverified opening.
    if (this.#pending?.action === 'open') this.close();
    else if (this.#pending) this.#finish();
  }
  receive({ request, ok, message }) {
    if (!this.#pending || request !== this.#pending.request) return;
    this.#finish(ok === true ? null : message || 'TalkBack navigation unavailable.');
  }
  #finish(error) {
    if (error || this.#pending.action === 'open') {
      this.#reopen = !error;
      this.onChange?.();
    }
    clearTimeout(this.#timer); this.#pending = null;
    this.#bar.setAttribute('aria-busy', 'false');
    if (error) {
      this.#scroll.setAttribute('aria-pressed', 'false');
      if (this.#bar.contains(document.activeElement)) this.#bar.querySelector('.talkback-tools').focus({ preventScroll: true });
      this.#status.textContent = error;
      return;
    }
    for (const button of this.#bar.querySelectorAll('button:not(.talkback-tools)')) button.removeAttribute('aria-disabled');
  }
  close(focus = false) {
    const wasOpen = this.#reopen;
    this.#reopen = false;
    if (wasOpen) this.onChange?.();
    if (this.#bar.hidden) return;
    clearTimeout(this.#timer); this.#pending = null;
    this.#scroll.setAttribute('aria-pressed', 'false');
    this.#bar.hidden = true; this.#tools.inert = false;
    if (this.available) this.#socket.send(JSON.stringify({ type: 'talkback', action: 'close' }));
    if (focus) this.#trigger.focus({ preventScroll: true });
  }
}
