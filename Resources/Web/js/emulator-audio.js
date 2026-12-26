const rates = [8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const presets = { Economy: [8000, 8], Standard: [12000, 8], Balanced: [16000, 16], High: [44100, 16] };
const icon = `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 9h4l5-4v14l-5-4H3z"/><path class="sound-off" d="m16 10 5 5m0-5-5 5"/>
  <path class="sound-on" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.3 9.3 0 0 1 0 13"/></svg>`;
let audible = null; // One owner per document, including pending starts.
let nextID = 0;

export class EmulatorSound {
  #id; #key; #trigger; #menu; #listeners; #viewer; #paused = false; #revision = 0;
  #rate = 12000; #bits = 8; #quality = 'Standard'; #error = ''; #player = null;

  constructor(trigger, id, identity) {
    this.#id = id; this.#trigger = trigger;
    this.#key = 'simwisp.sound.' + identity;
    try {
      const { rate, bits, quality } = JSON.parse(localStorage.getItem(this.#key) || '{}');
      if (rates.includes(rate) && [8, 16].includes(bits)) {
        this.#rate = rate; this.#bits = bits;
        this.#quality = presets[quality]?.[0] === rate && presets[quality]?.[1] === bits ? quality : 'Custom';
      }
    } catch { /* Storage is optional; never persist enabled state. */ }
    trigger.innerHTML = icon;
    trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
    trigger.onclick = e => this.#menu ? this.#dismiss() : this.#open(e.detail === 0);
    this.#render();
  }

  bind(viewer) {
    if (this.#viewer === viewer) return;
    this.#viewer = viewer; this.#revision = 0; this.#stop();
  }

  pause(value) {
    this.#paused = value;
    if (value) { this.#dismiss(); this.#stop(); }
    else this.#render();
  }

  destroy() {
    this.#dismiss(); this.#stop(); this.#trigger.onclick = null; this.#viewer = null;
  }

  #open(focus) {
    const menu = this.#menu = document.createElement('section');
    menu.className = 'android-accessibility-menu sound-menu';
    menu.id = 'emulator-sound-' + ++nextID;
    menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-label', 'Emulator sound');
    menu.innerHTML = `<header><h2>Sound</h2><span class="android-a11y-platform">Android</span></header>
      <button type="button" class="android-a11y-row" role="switch">${icon}<span class="android-a11y-label">Stream sound</span><span class="android-a11y-switch" aria-hidden="true"></span></button>
      <div class="android-a11y-divider"></div>
      <label>Quality<select name="quality">${[...Object.keys(presets), 'Custom'].map(q => `<option>${q}</option>`).join('')}</select></label>
      <label>Bit depth<select name="bits"><option value="8">8 bit</option><option value="16">16 bit</option></select></label>
      <label>Frequency<select name="rate">${rates.map(r => `<option value="${r}">${r / 1000} kHz</option>`).join('')}</select></label>
      <div class="android-a11y-divider"></div><footer><span>Mono PCM</span><span></span></footer>
      <p class="android-a11y-request-status" role="status"></p>`;
    document.body.append(menu);
    this.#trigger.setAttribute('aria-expanded', 'true'); this.#trigger.setAttribute('aria-controls', menu.id);
    this.#listeners = new AbortController();
    const { signal } = this.#listeners;
    const toggle = menu.querySelector('button');
    toggle.onclick = () => this.#player ? this.#stop() : this.#start();
    menu.onchange = e => {
      const oldRate = this.#rate, oldBits = this.#bits;
      if (e.target.name === 'quality') {
        this.#quality = e.target.value;
        if (presets[this.#quality]) [this.#rate, this.#bits] = presets[this.#quality];
      } else {
        this.#quality = 'Custom';
        this.#rate = +menu.querySelector('[name=rate]').value;
        this.#bits = +menu.querySelector('[name=bits]').value;
      }
      try { localStorage.setItem(this.#key, JSON.stringify({ rate: this.#rate, bits: this.#bits, quality: this.#quality })); } catch {}
      if (this.#player && (oldRate !== this.#rate || oldBits !== this.#bits)) this.#start();
      else this.#render();
    };
    const outside = e => { if (!menu.contains(e.target) && !this.#trigger.contains(e.target)) this.#dismiss(); };
    document.addEventListener('pointerdown', outside, { signal });
    document.addEventListener('focusin', outside, { signal });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); this.#dismiss(); this.#trigger.focus({ preventScroll: true }); }
    }, { signal });
    for (const target of [window, window.visualViewport]) {
      target?.addEventListener('resize', this.#position, { signal });
      target?.addEventListener('scroll', this.#position, { signal, capture: true });
    }
    this.#render();
    if (focus) menu.querySelector('button:not(:disabled), select').focus({ preventScroll: true });
  }

  #dismiss() {
    if (!this.#menu) return;
    this.#listeners.abort(); this.#listeners = null;
    this.#menu.remove(); this.#menu = null;
    this.#trigger.setAttribute('aria-expanded', 'false'); this.#trigger.removeAttribute('aria-controls');
  }

  #position = () => {
    const menu = this.#menu;
    if (!menu) return;
    const r = this.#trigger.getBoundingClientRect(), v = window.visualViewport;
    const x = v?.offsetLeft || 0, y = v?.offsetTop || 0, w = v?.width || innerWidth, h = v?.height || innerHeight;
    const width = Math.min(320, w - 24), above = r.top - y - 20, below = y + h - r.bottom - 20;
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(x + 12, Math.min(x + w - width - 12, r.left + r.width / 2 - width / 2))}px`;
    const up = above >= menu.scrollHeight || above >= below;
    menu.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    menu.style.top = `${Math.max(y + 12, up ? r.top - 8 - menu.offsetHeight : r.bottom + 8)}px`;
  };

  #render() {
    const on = !!this.#player, menu = this.#menu;
    this.#trigger.classList.toggle('audible', on);
    this.#trigger.title = on ? 'Sound: on' : this.#error || 'Sound: off';
    this.#trigger.setAttribute('aria-label', this.#trigger.title);
    if (!menu) return;
    const toggle = menu.querySelector('button'), status = menu.querySelector('p');
    toggle.setAttribute('aria-checked', String(on)); toggle.disabled = !this.#viewer || this.#paused;
    menu.querySelector('[name=quality]').value = this.#quality;
    menu.querySelector('[name=bits]').value = this.#bits;
    menu.querySelector('[name=rate]').value = this.#rate;
    menu.querySelector('footer span:last-child').textContent = `${Math.round(this.#rate * this.#bits / 1000)} kbps${on ? '' : ' when on'}`;
    status.textContent = this.#error || (toggle.disabled ? 'Waiting for an emulator connection.' : on && !this.#player.open ? 'Connecting…' : on && !this.#player.node ? 'Waiting for sound…' : '');
    status.classList.toggle('error', !!this.#error);
    this.#position();
  }

  async #start() {
    if (!this.#viewer || this.#paused || document.hidden) return;
    audible?.#stop();
    audible = this;
    const player = this.#player = { open: false, pending: 0 };
    const current = () => this.#player === player;
    const fail = () => { if (current()) this.#stop('Sound unavailable. Check the emulator connection and try again.'); };
    const rate = this.#rate, bits = this.#bits, limit = Math.floor(rate * .120) * (bits / 8);
    this.#error = ''; this.#render();
    try {
      // Resume inside the switch gesture, before awaiting network or module I/O.
      const context = player.context = new AudioContext({ latencyHint: 'interactive' });
      player.timeout = setTimeout(fail, 15000);
      await Promise.all([context.resume(), context.audioWorklet.addModule('/js/pcm-worklet.js')]);
      if (!current()) return;
      if (context.state !== 'running') return fail();
      context.onstatechange = () => { if (context.state !== 'running') fail(); };
      const socket = player.socket = new WebSocket(`wss://${location.host}/ws/audio`);
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        if (current()) socket.send(JSON.stringify({ id: this.#id, viewer: this.#viewer, revision: ++this.#revision, rate, bits }));
      };
      socket.onclose = socket.onerror = fail;
      socket.onmessage = ({ data }) => {
        if (!current()) return;
        try {
          if (!player.open) {
            if (typeof data !== 'string' || JSON.parse(data).type !== 'audio_open') return fail();
            // Silence can be indefinite. There is no first-sample timeout.
            player.open = true; clearTimeout(player.timeout); this.#render(); return;
          }
          if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > limit || data.byteLength % (bits / 8)) return fail();
          // Do not schedule worklet render callbacks for an initially silent
          // or rejected RPC. The context was unlocked by the original gesture.
          if (!player.node) {
            const node = player.node = new AudioWorkletNode(context, 'simwisp-pcm', {
              numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { rate, bits }
            });
            node.onprocessorerror = fail;
            node.port.onmessage = e => { player.pending -= e.data; };
            node.connect(context.destination);
            this.#render();
          }
          // Bound transfers waiting for the audio thread independently of its ring.
          if (player.pending + data.byteLength > limit) return;
          player.pending += data.byteLength;
          player.node.port.postMessage(data, [data]);
        } catch { fail(); }
      };
    } catch { fail(); }
  }

  #stop(error = '') {
    const old = this.#player;
    this.#player = null; this.#error = error;
    if (audible === this) audible = null;
    if (old) {
      const { socket, node, context } = old;
      clearTimeout(old.timeout);
      if (socket) {
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        socket.close();
      }
      if (node) {
        node.onprocessorerror = node.port.onmessage = null;
        node.disconnect(); node.port.close();
      }
      if (context) { context.onstatechange = null; context.close().catch(() => {}); }
    }
    this.#render();
  }
}
