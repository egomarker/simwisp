const rates = [8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const presets = { Economy: [8000, 8], Standard: [12000, 8], Balanced: [16000, 16], High: [44100, 16] };
const icon = `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 9h4l5-4v14l-5-4H3z"/><path class="sound-off" d="m16 10 5 5m0-5-5 5"/>
  <path class="sound-on" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.3 9.3 0 0 1 0 13"/></svg>`;
let audible = null; // One owner per document, including pending starts.
let soundChosen = false; // A manual start supersedes even a late reload handshake.
let nextID = 0;

export class EmulatorSound {
  #id; #key; #trigger; #menu; #listeners; #viewer; #paused = false; #revision = 0;
  #rate = 12000; #bits = 8; #quality = 'Standard'; #formatEdited = false; #error = ''; #player = null;

  constructor(trigger, id, identity) {
    this.#id = id; this.#trigger = trigger;
    this.#key = 'simwisp.sound.' + identity;
    try {
      this.#setFormat(JSON.parse(localStorage.getItem(this.#key)));
    } catch { /* Format preferences are optional. */ }
    trigger.innerHTML = icon;
    trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
    trigger.onclick = e => this.#menu ? this.#dismiss() : this.#open(e.detail === 0);
    this.#render();
  }

  #setFormat(format) {
    const { rate, bits, quality } = format || {};
    if (!rates.includes(rate) || ![8, 16].includes(bits)) return false;
    this.#rate = rate; this.#bits = bits;
    this.#quality = typeof quality === 'string' && presets[quality]?.[0] === rate && presets[quality]?.[1] === bits ? quality : 'Custom';
    return true;
  }

  reloadFormat(pending) {
    if (!this.#player) {
      if (!pending || audible || soundChosen) return null;
      if (!this.#formatEdited) return pending;
    }
    return { rate: this.#rate, bits: this.#bits, quality: this.#quality };
  }

  restore(format) {
    if (!this.#viewer || audible || !this.#setFormat(this.reloadFormat(format))) return false;
    audible = this;
    this.#player = { parked: true };
    this.#render();
    return true;
  }

  bind(viewer) {
    if (this.#viewer === viewer) return;
    this.#viewer = viewer; this.#revision = 0; this.#stop();
  }

  pause(hiddenTab) {
    this.#paused = true;
    this.#dismiss();
    const old = this.#player;
    if (!hiddenTab || !old) return this.#stop();
    if (old.parked && !old.waiting) return;
    // Keep only the browser's gesture-unlocked context. No socket, worklet
    // node or queued PCM survives a tab switch, even during startup.
    this.#detach(old);
    const { context, module } = old;
    this.#player = { parked: true, context, module };
    context?.suspend().catch(() => {});
    this.#render();
  }

  resume() {
    this.#paused = false;
    const player = this.#player;
    if (!player?.parked || player.prompt) { this.#render(); return; }
    // The control and audio sockets are independent. Wait for the matching
    // unpause before opening a fresh audio socket, not an arbitrary delay.
    player.waiting = ++this.#revision;
    player.timeout = setTimeout(() => {
      if (this.#player === player) this.#stop('Sound did not resume. Turn it on again.');
    }, 15000);
    return player.waiting;
  }

  ready(revision) {
    const player = this.#player;
    if (player?.waiting && player.waiting === revision) this.#start(player);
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
      this.#formatEdited = true;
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
      this.onChange?.();
      if (this.#player && !this.#player.parked && (oldRate !== this.#rate || oldBits !== this.#bits)) this.#start();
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
    this.#trigger.title = this.#player?.prompt ? 'Sound: waiting for a tap' : on ? 'Sound: on' : this.#error || 'Sound: off';
    this.#trigger.setAttribute('aria-label', this.#trigger.title);
    if (!menu) return;
    const toggle = menu.querySelector('button'), status = menu.querySelector('p');
    toggle.setAttribute('aria-checked', String(on)); toggle.disabled = !this.#viewer || this.#paused;
    menu.querySelector('[name=quality]').value = this.#quality;
    menu.querySelector('[name=bits]').value = this.#bits;
    menu.querySelector('[name=rate]').value = this.#rate;
    menu.querySelector('footer span:last-child').textContent = `${Math.round(this.#rate * this.#bits / 1000)} kbps${on ? '' : ' when on'}`;
    status.textContent = this.#error || (this.#player?.prompt ? 'Tap Resume sound to play.' : toggle.disabled ? 'Waiting for an emulator connection.' : on && !this.#player.open ? 'Connecting…' : on && !this.#player.node ? 'Waiting for sound…' : '');
    status.classList.toggle('error', !!this.#error);
    this.#position();
  }

  #promptForSound(player) {
    if (this.#player !== player || document.hidden || this.#paused) return;
    // Some browsers require a new gesture for every new document. Release the
    // suspended context and keep the choice, without starting an audio RPC.
    this.#detach(player);
    player.context?.close().catch(() => {});
    const prompt = document.createElement('div');
    prompt.className = 'sound-resume';
    prompt.innerHTML = `<button type="button">
      <svg width="20" height="20" viewBox="-10 -10 20 20" aria-hidden="true">
        <path fill="currentColor" d="M-9-2.8Q-9-4-7.8-4H-5L-.7-7.5C.05-8.1.9-7.75.9-6.8V6.8C.9 7.75.05 8.1-.7 7.5L-5 4H-7.8Q-9 4-9 2.8Z"/>
        <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.75" d="M4-3.55C6.03-1.6 6.03 1.6 4 3.55M6.95-6.4C10.7-2.97 10.7 2.97 6.95 6.4"/>
      </svg>Resume sound</button>
      <button type="button" aria-label="Turn sound off" title="Turn sound off">
        <svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true">
          <path stroke="currentColor" stroke-linecap="round" stroke-width="1.65" d="M-4.6-4.6 4.6 4.6M4.6-4.6-4.6 4.6"/>
        </svg>
      </button>`;
    this.#player = { parked: true, prompt };
    prompt.firstChild.onclick = () => { if (this.#player?.prompt === prompt) this.#start(); };
    prompt.lastChild.onclick = () => { if (this.#player?.prompt === prompt) this.#stop(); };
    this.#trigger.closest('.sim-panel').querySelector('.device-frame').append(prompt);
    this.#render();
  }

  async #start(parked = null) {
    if (!this.#viewer || this.#paused || document.hidden) return;
    if (parked) clearTimeout(parked.timeout);
    else { soundChosen = true; audible?.#stop(); }
    audible = this;
    const player = this.#player = { open: false, pending: 0 };
    if (!parked) this.onChange?.();
    const current = () => this.#player === player;
    const fail = () => { if (current()) this.#stop('Sound unavailable. Check the emulator connection and try again.'); };
    const rate = this.#rate, bits = this.#bits, limit = Math.floor(rate * .120) * (bits / 8);
    this.#error = ''; this.#render();
    try {
      // Resume inside the switch gesture, before awaiting network or module I/O.
      const context = player.context = parked?.context ?? new AudioContext({ latencyHint: 'interactive' });
      player.timeout = setTimeout(fail, 15000);
      // Autoplay denial can reject resume() or leave it pending indefinitely.
      if (parked) {
        player.unlockTimer = setTimeout(() => {
          if (context.state !== 'running') this.#promptForSound(player);
        }, 500);
      }
      const running = context.resume();
      player.module = parked?.module ?? context.audioWorklet.addModule('/js/pcm-worklet.js');
      await Promise.all([running, player.module]);
      clearTimeout(player.unlockTimer);
      if (!current() || document.hidden) return;
      if (context.state !== 'running') return parked ? this.#promptForSound(player) : fail();
      context.onstatechange = () => { if (!document.hidden && context.state !== 'running') fail(); };
      const socket = player.socket = new WebSocket(`wss://${location.host}/ws/audio`);
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        if (current() && !document.hidden) socket.send(JSON.stringify({ id: this.#id, viewer: this.#viewer, revision: ++this.#revision, rate, bits }));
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
    } catch (error) {
      if (parked && error?.name === 'NotAllowedError') this.#promptForSound(player);
      else fail();
    }
  }

  #detach({ timeout, unlockTimer, prompt, socket, node, context }) {
    clearTimeout(timeout); clearTimeout(unlockTimer); prompt?.remove();
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    if (node) {
      node.onprocessorerror = node.port.onmessage = null;
      node.disconnect(); node.port.postMessage(null); node.port.close();
    }
    if (context) context.onstatechange = null;
  }

  #stop(error = '') {
    const old = this.#player;
    this.#player = null; this.#error = error;
    if (audible === this) audible = null;
    if (old) {
      this.onChange?.();
      this.#detach(old);
      old.context?.close().catch(() => {});
    }
    this.#render();
  }
}
