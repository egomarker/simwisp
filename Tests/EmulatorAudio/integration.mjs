import { chromeExecutable } from '../chrome.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Real Chrome, WSS, Swift session lifecycle and system HTTP/2 transport. Only
// the Android SDK, inventory and gRPC endpoint are synthetic. No npm modules.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fs.mkdtempSync(join(tmpdir(), 'simwisp-sound-test-'));
const host = '127.0.0.1';
const requests = [], active = new Set(), peers = new Set(), exceptions = [];
let service, chrome, send, evaluate, count = 0;
function check(value, title) { assert.ok(value, title); console.log('PASS', ++count, title); }
async function until(test, name, limit = 6000) {
  const end = Date.now() + limit;
  do {
    if (service?.exitCode != null || service?.signalCode) throw Error('Fixture exited');
    if (await test()) return;
    await sleep(30);
  } while (Date.now() < end);
  throw Error('Timeout: ' + name);
}
function variable(value) {
  const bytes = [];
  while (value > 127) { bytes.push(value % 128 + 128); value = Math.floor(value / 128); }
  return bytes.concat(value);
}
function frame(bytes) { const g = Buffer.alloc(5); g.writeUInt32BE(bytes.length, 1); return Buffer.concat([g, Buffer.from(bytes)]); }
function packet(rate, bits, pcm, stereo = false) {
  const format = [8, ...variable(rate), ...stereo ? [16,1] : [], ...bits === 16 ? [24,1] : []];
  return frame([10, format.length, ...format, 16, ...variable(Date.now() * 1000), 26, ...variable(pcm.length), ...pcm]);
}
const grpc = http2.createServer();
grpc.on('session', s => { peers.add(s); s.on('error', () => {}); s.on('close', () => peers.delete(s)); });
grpc.on('stream', (stream, headers) => {
  const chunks = [];
  stream.on('error', () => {});
  stream.on('data', data => chunks.push(data));
  stream.on('close', () => active.delete(stream));
  stream.on('end', () => {
    if (stream.destroyed) return;
    active.add(stream);
    requests.push({ stream, headers, body: Buffer.concat(chunks) });
    if (process.argv[3] !== 'delayed') stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
  });
});
async function start() {
  fs.copyFileSync(process.argv[2], root + '/fixture');
  fs.cpSync('Resources/Web', root + '/Web', { recursive: true });
  fs.appendFileSync(root + '/Web/js/app.js', '\nObject.assign(window, { addSimPanel, removeSimPanel, simPanels, createPill });\n');
  for (const name of ['platform-tools/adb','emulator/emulator']) {
    const path = `${root}/sdk/${name}`;
    fs.mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(path, '#!/bin/sh\ntouch "${0%/*}/../../unexpected-sdk"\nexit 1\n', { mode: 0o700 });
  }
  grpc.listen(0, host); await once(grpc, 'listening');
  const reserve = net.createServer().listen(0, host); await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  service = spawn(root + '/fixture', [root, String(port), String(grpc.address().port)], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root }, stdio: ['ignore','ignore','inherit']
  });
  await until(() => fs.existsSync(root + '/ready'), 'fixture TLS', 18000);
  const url = `https://${host}:${port}/`;
  chrome = spawn(chromeExecutable(), [
    '--headless=new','--remote-debugging-pipe','--no-default-browser-check','--no-first-run',
    '--disable-background-networking','--disable-sync','--disable-extensions','--mute-audio',
    '--ignore-certificate-errors','--window-size=1280,920',`--user-data-dir=${root}/chrome`, 'about:blank'
  ], { stdio: ['ignore','ignore','ignore','pipe','pipe'] });
  let serial = 0, pending = new Map(), text = '', sessionId;
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    const messages = (text + chunk).split('\0'); text = messages.pop();
    for (const message of messages) {
      const { id, result, error, method, params } = JSON.parse(message);
      if (method === 'Runtime.exceptionThrown') exceptions.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      if (pending.has(id)) { pending.get(id)(result, error); pending.delete(id); }
    }
  });
  send = (method, params = {}, target = sessionId) => new Promise((resolve, reject) => {
    const id = ++serial, timer = setTimeout(() => reject(Error('CDP timeout: ' + method)), 8000);
    pending.set(id, (value, error) => { clearTimeout(timer); error ? reject(Error(error.message)) : resolve(value); });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId: target }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
  evaluate = async expression => {
    const output = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (output.exceptionDetails) throw Error(output.exceptionDetails.exception?.description || output.exceptionDetails.text);
    return output.result.value;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.contexts = []; window.audio = []; window.controllers = []; window.acks = []; window.nodeCount = 0;
    window.AudioContext = class extends AudioContext { constructor(...a) { super(...a); contexts.push(this); } };
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(...a) { super(...a); ++nodeCount; this.port.addEventListener('message', e => acks.push(e.data)); }
    };
    window.WebSocket = class extends WebSocket {
      constructor(...a) {
        super(...a);
        const path = new URL(this.url).pathname;
        if (path === '/ws/audio') audio.push(this);
        else if (path.startsWith('/ws/emulator-')) controllers.push(this);
        this.addEventListener('message', e => {
          if (typeof e.data === 'string') {
            const msg = JSON.parse(e.data);
            if (msg.audio_viewer) this.viewer = msg.audio_viewer;
          } else if (path === '/ws/audio') this.bytes = [...new Uint8Array(e.data)];
        });
      }
    };
    window.speaker = i => document.querySelectorAll('[data-action=sound]')[i];
    window.menu = () => document.querySelector('.sound-menu');
    window.toggle = () => menu().querySelector('[role=switch]');
    window.pick = (name, value) => { const s = menu().querySelector('[name=' + name + ']'); s.value = value; s.dispatchEvent(new Event('change', { bubbles:true })); };
    window.rejectAudio = config => new Promise(resolve => {
      const ws = new WebSocket('wss://' + location.host + '/ws/audio');
      let opened = false, delivered = false;
      ws.onopen = () => { opened = true; ws.send(JSON.stringify(config)); };
      ws.onmessage = () => { delivered = true; ws.close(); };
      ws.onclose = () => resolve([opened, delivered]);
    });
  ` });
  const value = createHash('sha256').update('simwisp-session-v1:isolated-sound-viewer').digest('hex');
  await send('Network.setCookie', { name: 'simwisp_session', value, url, secure: true, httpOnly: true });
  await send('Page.navigate', { url });
  await until(() => evaluate('!!window.addSimPanel'), 'application modules');
  await evaluate(`addSimPanel('emulator-5554','Alpha',320,640,'android'); addSimPanel('emulator-5556','Beta',320,640,'android'); void 0`);
  await until(() => evaluate('controllers.length === 2 && controllers.every(w => w.viewer)'), 'two bound viewers');
  await evaluate('speaker(0).click()');
  await until(() => evaluate('!!menu() && !toggle().disabled'), 'bound sound popup');
}
async function expectSource(index, serial, rate, bits) {
  await until(() => requests.length === index && active.size === 1 && active.has(requests.at(-1).stream), 'one audio source #' + index);
  const { headers, body, stream } = requests.at(-1);
  assert.equal(headers[':path'], '/android.emulation.control.EmulatorController/streamAudio');
  assert.equal(headers.authorization, 'Bearer audio-fixture-' + serial);
  assert.deepEqual(body, frame([8, ...variable(rate), 16, 0, 24, bits === 16 ? 1 : 0]));
  return stream;
}
async function idle() {
  await until(async () => active.size === 0 && !peers.size && !fs.readdirSync(root).some(n => n.startsWith('simwisp-audio-')) &&
    await evaluate('audio.every(w=>w.readyState===3) && contexts.every(c=>c.state==="closed") && !document.querySelector(".audible")'), 'all audio resources released');
}
async function popup() {
  check(await evaluate(`speaker(0).previousElementSibling.dataset.action==='accessibility' && speaker(0).nextElementSibling.dataset.action==='kbd'`), 'speaker after accessibility before keyboard');
  check(await evaluate(`[['fixture-usb','android',true],['emulator-5554','android',true],['emulator-5554','ios',false]].every(([id,p,f]) => !createPill(id,'test',p,f).querySelector('[data-action=sound]'))`), 'no physical or iOS speaker');
  check(await evaluate(`!toggle().checked && toggle().getAttribute('aria-checked')==='false' && menu().innerText.includes('96 kbps when on')`), 'default off 96 kbps');
  check(await evaluate(`document.activeElement===toggle() && menu().getBoundingClientRect().bottom<=speaker(0).getBoundingClientRect().top`), 'keyboard focus and upward positioning');
  await evaluate(`pick('quality','High'); pick('rate','24000')`);
  check(await evaluate(`menu().querySelector('[name=quality]').value==='Custom' && menu().innerText.includes('384 kbps')`), 'custom frequency updates bandwidth locally');
  await evaluate(`pick('bits','8'); pick('quality','Standard'); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
  check(await evaluate('!menu() && document.activeElement===speaker(0)'), 'Escape removes menu and restores focus');
  await sleep(160);
  check(!requests.length && await evaluate('!contexts.length && !audio.length && !performance.getEntries().some(e=>e.name.includes("pcm-worklet"))'), 'no idle transport, context or worklet load');
}
async function playback() {
  await evaluate('toggle().click()');
  const source = await expectSource(1, 'emulator-5554', 12000, 8);
  const pcm = Buffer.alloc(360, 128); pcm[0] = 241;
  const first = packet(12000, 8, pcm);
  source.write(first.subarray(0,3)); await sleep(20); source.write(Buffer.concat([first.subarray(3), first]));
  await until(() => evaluate('acks.length===2'), 'U8 worklet received two packets');
  check(await evaluate(`acks.every(b=>b===360) && audio[0].bytes[0]===241 && audio[0].bytes[359]===128`), 'authenticated native U8/12 kHz mono, fragmented and joined gRPC packets reach real worklet');
  await evaluate(`pick('quality','Balanced')`);
  const second = await expectSource(2, 'emulator-5554', 16000, 16);
  second.write(packet(16000,16,Buffer.alloc(960)));
  await until(() => evaluate('acks.at(-1)===960'), 'signed PCM receipt');
  check(await evaluate(`contexts[0].state==='closed' && contexts[1].state==='running' && controllers.length===2 && controllers.every(w=>w.readyState===1)`), 'quality change retires only previous audio');
  await evaluate(`speaker(1).click(); toggle().click()`);
  await expectSource(3, 'emulator-5556', 12000, 8);
  check(await evaluate(`!speaker(0).classList.contains('audible') && speaker(1).classList.contains('audible') && contexts.filter(c=>c.state==='running').length===1`), 'one audible emulator per tab, preferences independent');
  await evaluate(`toggle().click()`); await idle();
  check(requests.length === 3, 'manual off releases quiet RPC, pipes and playback without retry');
}
async function guards() {
  for (const [title, patch] of [['physical ID',{id:'fixture-usb'}],['wrong viewer',{viewer:'wrong'}],['wrong device',{id:'emulator-5556'}],['invalid rate',{rate:11111}],['invalid bits',{bits:24}],['negative revision',{revision:-1}]]) {
    const outcome = await evaluate(`rejectAudio({viewer:controllers[0].viewer,id:'emulator-5554',rate:12000,bits:8,revision:1,...${JSON.stringify(patch)}})`);
    check(outcome[0] && !outcome[1] && !requests.length, title + ' rejected without RPC');
  }
  await evaluate('toggle().click()');
  const rpc = await expectSource(1,'emulator-5554',12000,8);
  const stale = await evaluate(`rejectAudio({viewer:controllers[0].viewer,id:'emulator-5554',rate:24000,bits:16,revision:1})`);
  check(stale[0] && !stale[1] && active.has(rpc), 'stale revision cannot replace current sound');
  rpc.write(packet(12000,8,Buffer.alloc(360),true)); await idle();
  check(await evaluate(`menu().querySelector('.error') && !acks.length && controllers.every(w=>w.readyState===1)`), 'stereo mismatch stops audio alone');
  await evaluate('toggle().click()');
  (await expectSource(2,'emulator-5554',12000,8)).write(Buffer.from([0,0x01,0,0,0])); await idle();
  check(!active.size, 'oversize envelope rejected before body');
  await send('Network.clearBrowserCookies');
  const denied = await evaluate('rejectAudio({})');
  check(!denied[0] && !denied[1], 'no session cookie: no upgrade');
}
async function lifecycle() {
  await evaluate(`for (let i=0;i<5;i++){toggle().click();toggle().click()}`); await idle();
  check(!requests.length, 'rapid cancellation before worklet initialization leaves no late source');
  await evaluate('toggle().click()');
  const quiet = await expectSource(1,'emulator-5554',12000,8);
  await sleep(8400);
  check(active.has(quiet) && await evaluate(`contexts.at(-1).state==='running' && !acks.length`), 'silence beyond image deadline is valid');
  await evaluate(`controllers[0].send(JSON.stringify({type:'settings',stream_paused:true}))`); await idle();
  check(await evaluate(`controllers[0].readyState===1`), 'server pause cancels a quiet stream before next sample');
  await evaluate(`controllers[0].send(JSON.stringify({type:'settings',stream_paused:false})); toggle().click()`);
  await expectSource(2,'emulator-5554',12000,8);
  await evaluate(`Object.defineProperty(document,'hidden',{value:true,configurable:true}); document.dispatchEvent(new Event('visibilitychange'))`); await idle();
  check(await evaluate(`!menu()`), 'hidden page stops sound and dismisses menu');
  await evaluate(`delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); speaker(0).click()`);
  check(await evaluate(`toggle().getAttribute('aria-checked')==='false'`), 'foreground does not restart sound');
  await evaluate('toggle().click()'); await expectSource(3,'emulator-5554',12000,8);
  await evaluate(`window.replacement=new WebSocket('wss://'+location.host+'/ws/emulator-5554')`); await idle();
  check(await evaluate('controllers[0].readyState===3'), 'controller replacement revokes audio');
  await evaluate('speaker(1).click(); toggle().click()'); await expectSource(4,'emulator-5556',12000,8);
  await evaluate(`removeSimPanel('emulator-5556'); void 0`); await idle();
  check(await evaluate('!menu() && !speaker(1)'), 'panel removal destroys audio and popup');
}
async function delayed() {
  await evaluate('toggle().click()');
  const first = await expectSource(1, 'emulator-5554', 12000, 8);
  await sleep(15400);
  check(active.has(first) && await evaluate('!nodeCount && menu().innerText.includes("Waiting for sound")'), 'no response headers beyond setup timeout: no render node or premature timeout');
  first.respond({ ':status':200, 'content-type':'application/grpc' });
  first.write(packet(12000, 8, Buffer.alloc(360, 128)));
  await until(() => evaluate('acks.at(-1)===360'), 'first sample after delayed headers');
  check(await evaluate('nodeCount===1 && !menu().querySelector("p").textContent'), 'delayed first sample starts exactly one worklet');
  await evaluate('pick("bits", "16")');
  const rejected = await expectSource(2, 'emulator-5554', 12000, 16);
  rejected.respond({ ':status':200, 'content-type':'application/grpc', 'grpc-status':'7' });
  rejected.end(packet(12000, 16, Buffer.alloc(720))); await idle();
  check(await evaluate('nodeCount===1 && acks.length===1 && menu().querySelector("p").classList.contains("error")'), 'gRPC permission denied: no playback or leaked pipeline');
  await evaluate('toggle().click()');
  await expectSource(3, 'emulator-5554', 12000, 16);
  await evaluate('speaker(1).click(); toggle().click()');
  const next = await expectSource(4, 'emulator-5556', 12000, 8);
  check(await evaluate('contexts.slice(0,-1).every(c=>c.state==="closed") && contexts.at(-1).state==="running"'), 'handoff cancels a call still awaiting headers');
  next.respond({ ':status':200, 'content-type':'application/grpc' });
  next.write(packet(12000, 8, Buffer.alloc(240,128)));
  await until(() => evaluate('acks.at(-1)===240'), 'second device sound');
  await evaluate('pick("quality", "High")');
  const high = await expectSource(5, 'emulator-5556', 44100, 16);
  high.respond({ ':status':200, 'content-type':'application/grpc' });
  high.write(packet(44100, 16, Buffer.alloc(2640)));
  await until(() => evaluate('acks.at(-1)===2640'), 'signed high quality after change');
  check(await evaluate('nodeCount===3 && controllers.length===2 && controllers.every(w=>w.readyState===1)'), 'signed 44.1 kHz on second emulator with both controllers intact');
  await evaluate('contexts.at(-1).suspend()'); await idle();
  check(await evaluate('!document.querySelector(".audible")'), 'browser audio interruption closes the transport');
  await evaluate('toggle().click()');
  await expectSource(6, 'emulator-5556', 44100, 16);
  await evaluate('toggle().click()'); await idle();
  check(await evaluate('nodeCount===3 && contexts.length===6'), 'off before headers releases every context without starting another worklet');
}
async function finish(child) {
  if (!child || child.exitCode != null || child.signalCode) return;
  child.kill('SIGTERM');
  await Promise.race([once(child,'exit'), sleep(4500, null, { ref:false }).then(() => { throw Error('Owned child did not exit'); })]);
}
try {
  await start();
  const phase = process.argv[3];
  await ({ popup, playback, guards, lifecycle, delayed })[phase]();
  assert.deepEqual(exceptions, []);
  assert.ok(!fs.existsSync(root + '/unexpected-sdk'), 'No SDK commands');
  console.log(phase, 'PASS, no browser exceptions or SDK calls');
} catch (error) {
  console.error('requests', requests.length, 'active', active.size, 'exceptions', exceptions.slice(0,2));
  if (evaluate) console.error(await evaluate(`({page:location.pathname,controllers:window.controllers?.map(s=>[s.readyState,!!s.viewer]),audio:window.audio?.map(s=>s.readyState),contexts:window.contexts?.map(c=>c.state),menu:window.menu?.()?.innerText})`).catch(() => null));
  throw error;
} finally {
  for (const peer of peers) peer.destroy();
  grpc.close(); await finish(chrome); await finish(service);
  fs.rmSync(root,{ recursive:true, force:true, maxRetries:4 });
}
