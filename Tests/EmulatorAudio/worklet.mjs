import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let PCM;
const received = [];
vm.runInNewContext(readFileSync('Resources/Web/js/pcm-worklet.js','utf8'), {
  sampleRate: 48000,
  AudioWorkletProcessor: class { port = { postMessage: bytes => received.push(bytes) }; },
  registerProcessor(name, ctor) { assert.equal(name, 'simwisp-pcm'); PCM = ctor; }
});
const player = (rate, bits) => new PCM({ processorOptions: { rate, bits } });
const send = (p, samples) => p.port.onmessage({ data: samples.buffer });
function render(p, length = 128) {
  const out = new Float32Array(length);
  assert.equal(p.process([], [[out]]), true);
  return out;
}
const u8 = player(12000, 8);
assert.ok(render(u8).every(v => v === 0), 'silence before data');
const values = new Uint8Array(720).fill(128);
values.set([0,128,255]);
send(u8, values);
const block = render(u8, 2880);
assert.deepEqual([...block.slice(0, 5)], [-1,-.75,-.5,-.25,0], '12k to 48k interpolation');
assert.equal(block[8], 127 / 128, 'unsigned positive limit');
assert.ok(block.slice(12).every(v => v === 0), 'unsigned midpoint');
assert.ok(render(u8).every(v => !v), 'no stale repeat on underflow');
send(u8, Uint8Array.of(192));
assert.ok(render(u8).every(v => !v), 're-buffer after silence');
let click = [];
for (let i=0; i<25; ++i) click.push(...render(u8).filter(v => v !== 0));
assert.deepEqual(click, [.5,.5,.5,.5], 'short isolated click is not stranded');
send(u8, values);
u8.port.onmessage({ data: null });
assert.equal(u8.process([], []), false, 'retire the old worklet without replaying buffered PCM');
const s16 = player(48000, 16);
const full = new Int16Array(2880);
full.set([-32768, 0, 32767]); send(s16, full);
assert.deepEqual([...render(s16, 3)], [-1,0,32767 / 32768], 'signed PCM mapping');
assert.deepEqual(received, [720,1,720,5760], 'transfer acknowledgements are byte counts');
const ring = s16.ring;
for (let i = 0; i < 100; ++i) {
  send(s16, new Int16Array(1440).fill(i)); render(s16);
  assert.ok(s16.used >= 0 && s16.used <= 5760 && s16.ring === ring, 'fixed 120ms backing through wrap/overflow');
}
send(s16, new Int16Array(5760).fill(16384));
assert.ok(render(s16, 5760).every(v => v === .5), 'overflow keeps latest samples');
for (const rate of [8000,12000,16000,22050,24000,32000,44100,48000]) {
  const p = player(rate, 8);
  send(p, new Uint8Array(rate * .1).fill(192));
  const frames = render(p, 5000).filter(v => v === .5).length;
  assert.ok(Math.abs(frames - 4800) <= 1, `${rate}Hz duration`);
}
console.log('PASS PCM mapping, interpolation, duration at 8 rates, bounded ring, underrun, short sounds, acknowledgements');
