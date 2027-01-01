// Loaded only while the user is listening. Keep a single mono ring at the
// emulator's rate; convert to the output device's rate as samples are read.
class EmulatorPCM extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate, bits } }) {
    super();
    this.bits = bits;
    this.step = rate / sampleRate;
    this.target = Math.round(rate * .060);
    this.ring = new Float32Array(this.target * 2);
    this.read = this.used = this.phase = 0;
    this.wait = 0;
    this.playing = false;
    this.port.onmessage = ({ data }) => {
      // The context can outlive this node across a visibility pause.
      if (data === null) { this.stopped = true; return; }
      const samples = bits === 8 ? new Uint8Array(data) : new Int16Array(data);
      const count = samples.length, capacity = this.ring.length;
      if (!this.used) this.wait = Math.ceil(sampleRate * .060);
      if (this.used + count > capacity) {
        // After a stall, discard old samples instead of accumulating latency.
        const drop = this.used - Math.max(0, this.target - count);
        this.read = (this.read + drop) % capacity;
        this.used -= drop; this.phase = 0;
      }
      let at = (this.read + this.used) % capacity;
      for (let i = 0; i < count; ++i) {
        this.ring[at] = bits === 8 ? (samples[i] - 128) / 128 : samples[i] / 32768;
        if (++at === capacity) at = 0;
      }
      this.used += count;
      this.port.postMessage(data.byteLength);
    };
  }

  process(_, outputs) {
    if (this.stopped) return false;
    const out = outputs[0][0]; // Web Audio zero-fills every render quantum.
    if (!this.used) return true;
    // Also play isolated clicks shorter than the jitter target.
    if (!this.playing && this.used < this.target && (this.wait -= out.length) > 0) return true;
    this.playing = true;
    const ring = this.ring;
    for (let i = 0; i < out.length; i++) {
      const a = ring[this.read], b = this.used > 1 ? ring[(this.read + 1) % ring.length] : a;
      out[i] = a + (b - a) * this.phase;
      this.phase += this.step;
      const advance = Math.floor(this.phase);
      if (advance >= this.used) {
        this.used = this.phase = 0; this.playing = false;
        break;
      }
      this.read = (this.read + advance) % ring.length;
      this.used -= advance; this.phase -= advance;
    }
    return true;
  }
}
registerProcessor('simwisp-pcm', EmulatorPCM);
