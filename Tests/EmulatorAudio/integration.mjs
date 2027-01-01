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
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fs.mkdtempSync(join(tmpdir(), 'simwisp-sound-test-'));
const host = '127.0.0.1';
const requests = [], active = new Set(), peers = new Set(), exceptions = [];
const reloadTest = ['reload', 'reloadGuards', 'reloadRaces', 'reloadLocal'].includes(process.argv[3]);
let videoCalls = 0;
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
const metro = http.createServer((_, response) => response.end('[]'));
const grpc = http2.createServer();
grpc.on('session', s => { peers.add(s); s.on('error', () => {}); s.on('close', () => peers.delete(s)); });
grpc.on('stream', (stream, headers) => {
  const chunks = [];
  stream.on('error', () => {});
  stream.on('data', data => chunks.push(data));
  stream.on('close', () => active.delete(stream));
  stream.on('end', () => {
    if (stream.destroyed) return;
    if (reloadTest && headers[':path'].endsWith('/streamScreenshot')) {
      ++videoCalls;
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      const pixels = Buffer.alloc(160 * 320 * 4, 190);
      const format = [8, 1, 24, ...variable(160), 32, ...variable(320)];
      let sequence = 0;
      const timer = setInterval(() => {
        if (!stream.destroyed) stream.write(frame(Buffer.concat([
          Buffer.from([10, format.length, ...format, 34, ...variable(pixels.length)]), pixels,
          Buffer.from([40, ...variable(++sequence), 48, ...variable(Date.now() * 1000)])
        ])));
      }, 90);
      stream.on('close', () => clearInterval(timer));
      return;
    }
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
  metro.listen(0, host); await once(metro, 'listening');
  grpc.listen(0, host); await once(grpc, 'listening');
  const reserve = net.createServer().listen(0, host); await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  service = spawn(root + '/fixture', [root, String(port), String(grpc.address().port), String(metro.address().port)], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root }, stdio: ['ignore','ignore','inherit']
  });
  await until(() => fs.existsSync(root + '/ready'), 'fixture TLS', 18000);
  const url = `https://${host}:${port}/`;
  chrome = spawn(chromeExecutable(), [
    '--use-mock-keychain','--password-store=basic','--disable-component-update',
    ...(['reload','reloadLocal'].includes(process.argv[3]) ? ['--autoplay-policy=no-user-gesture-required'] : []),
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
    const id = ++serial, timer = setTimeout(() => reject(Error('CDP timeout: ' + method)), 16000);
    pending.set(id, (value, error) => { clearTimeout(timer); error ? reject(Error(error.message)) : resolve(value); });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId: target ?? undefined }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
  evaluate = async (expression, userGesture = !reloadTest) => {
    const output = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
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
    window.bar = i => document.querySelectorAll('.talkback-bar')[i];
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
  if (reloadTest) await evaluate(`for (const name of ['Alpha','Beta','Replacement']) {
    localStorage.setItem('simwisp.android-backends.v1:'+name,JSON.stringify({capture:'raw',input:'current'}));
  }`);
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
function serverIdle() {
  return !active.size && !peers.size && !fs.readdirSync(root).some(n => n.startsWith('simwisp-audio-'));
}
async function idle() {
  await until(async () => serverIdle() &&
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
  await evaluate(`controllers[0].send(JSON.stringify({type:'settings',stream_paused:false})); pick('quality','Balanced'); toggle().click()`);
  const playing = await expectSource(2,'emulator-5554',16000,16);
  playing.write(packet(16000,16,Buffer.alloc(960)));
  await until(() => evaluate('acks.length===1'), 'playing before tab switch');
  // A real tab switch: don't simulate a new user gesture on the way back.
  await evaluate('window.beforeHide=contexts.at(-1); void 0');
  const other = await send('Target.createTarget', { url: 'about:blank' }, null);
  await until(async () => serverIdle() && await evaluate(`document.hidden && !menu() && audio.every(w=>w.readyState===3) && contexts.at(-1).state==='suspended'`), 'hidden tab releases audio RPC, socket and scratch files');
  await sleep(350);
  check(serverIdle() && requests.length===2, 'no sound source, HTTP/2 peer or server audio directory while hidden');
  await send('Page.bringToFront');
  const resumed = await expectSource(3,'emulator-5554',16000,16);
  resumed.write(packet(16000,16,Buffer.alloc(960)));
  await until(() => evaluate('acks.length===2'), 'resumed worklet');
  check(await evaluate(`!document.hidden && nodeCount===2 && contexts.at(-1)===beforeHide && beforeHide.state==='running' && controllers.length===2 && controllers.every(w=>w.readyState===1) && speaker(0).classList.contains('audible') && !speaker(1).classList.contains('audible')`), 'automatic restart reuses the unlocked context, selected format and device only');
  await send('Target.closeTarget', { targetId:other.targetId }, null);
  // Multiple transitions within one task put the first acknowledgement in flight.
  await evaluate(`window.visibility = hidden => {
    if (hidden) Object.defineProperty(document,'hidden',{value:true,configurable:true});
    else delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }; visibility(true); visibility(false); visibility(true); visibility(true)`);
  await until(async () => serverIdle() && await evaluate('audio.every(w=>w.readyState===3)'), 'second pause');
  await sleep(250);
  check(requests.length===3 && serverIdle(), 'late ready message cannot restart audio in the background');
  await evaluate('visibility(false); visibility(false)');
  await expectSource(4,'emulator-5554',16000,16);
  await evaluate('speaker(0).click(); toggle().click()'); await idle();
  await evaluate('visibility(true); visibility(false)'); await sleep(250);
  check(requests.length===4 && serverIdle() && await evaluate('!document.querySelector(".audible")'), 'one restart after rapid switching; off stays off');
  await evaluate('speaker(0).click(); toggle().click(); visibility(true)');
  await until(() => evaluate('contexts.at(-1).state==="suspended"'), 'suspended during setup');
  check(serverIdle() && requests.length===4, 'hide before setup completes opens no source');
  await evaluate('visibility(false)'); await expectSource(5,'emulator-5554',16000,16);
  await evaluate(`window.replacement=new WebSocket('wss://'+location.host+'/ws/emulator-5554')`); await idle();
  check(await evaluate('controllers[0].readyState===3'), 'controller replacement revokes audio');
  await evaluate('speaker(1).click(); toggle().click()'); await expectSource(6,'emulator-5556',12000,8);
  await evaluate('visibility(true)');
  await until(serverIdle, 'quiet source stopped on hide');
  await evaluate(`removeSimPanel('emulator-5556'); visibility(false); void 0`); await idle();
  check(requests.length===6 && await evaluate('!menu() && !speaker(1)'), 'hidden panel removal clears resume intent and destroys audio');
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
// Use real top-level reloads. No user activation during automatic recovery.
const probes = () => fs.readdirSync(root).filter(name => name.startsWith('probe-')).length;
const live = 'simPanels.size===2 && [...simPanels.values()].every(p=>p.overlayEl.classList.contains("hidden"))';
const verified = `!bar(0).hidden && bar(0).getAttribute('aria-busy')==='false' && !bar(0).querySelector('.talkback-error').textContent`;
async function refresh() {
  const previous = await evaluate('performance.timeOrigin');
  await send('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`performance.timeOrigin!==${previous} && performance.getEntriesByType('navigation')[0]?.type==='reload' &&
    window.controllers?.length===2 && controllers.every(w=>w.readyState===1 && !!w.viewer)`).catch(() => false), 'fresh bound viewers', 15000);
}
async function openNavigation() {
  await evaluate(`document.querySelector('[data-action=accessibility]').click()`);
  const row = `document.querySelector('.android-accessibility-menu:not([hidden]) [data-action=talkback-navigation]')`;
  await until(() => evaluate(`${row}?.disabled===false`), 'TalkBack available');
  await evaluate(`${row}.click()`);
  await until(() => evaluate(verified), 'toolbar verified');
}
async function reload() {
  await until(() => evaluate(live), 'two live panels');
  await evaluate(`pick('quality','High'); pick('rate','24000'); toggle().click()`, true);
  await expectSource(1, 'emulator-5554', 24000, 16);
  await openNavigation();
  const viewer = await evaluate('controllers[0].viewer');
  // Simulate a different tab changing shared preferences before reload.
  await evaluate(`localStorage.setItem('simwispSession',JSON.stringify({openUdids:['emulator-5556']}));
    localStorage.setItem('simwisp.sound.Alpha',JSON.stringify({quality:'Economy',rate:8000,bits:8}))`);
  await refresh();
  const source = await expectSource(2, 'emulator-5554', 24000, 16);
  source.write(packet(24000,16,Buffer.alloc(960)));
  await until(() => evaluate(`(${verified}) && acks.includes(960)`), 'restored worklet and verified navigation');
  check(viewer !== await evaluate('controllers[0].viewer') && await evaluate(`audio.length===1 && speaker(0).classList.contains('audible') && !speaker(1).classList.contains('audible') && bar(1).hidden`), 'fresh audio and navigation only on original emulator');
  check(probes()===2 && !await evaluate(`JSON.stringify([localStorage,sessionStorage]).includes('${viewer}')`), 'exactly one new opening and no stored viewer credential');
  check(await evaluate(`simPanels.get('emulator-5554').stream.reloadControls.sound.quality==='Custom' && !document.querySelector('.sound-menu')`), 'custom quality kept across tabs without reopening popup');

  await send('Target.createTarget', { url: 'about:blank' });
  await until(async () => serverIdle() && await evaluate('document.hidden'), 'hidden page released audio and video');
  const calls = videoCalls;
  await refresh();
  await sleep(600);
  check(serverIdle() && calls===videoCalls && probes()===2 && requests.length===2 && await evaluate('document.hidden && !contexts.length && !audio.length'), 'hidden reload does not start capture, Web Audio or verification');
  await send('Page.bringToFront');
  await expectSource(3, 'emulator-5554', 24000, 16);
  await until(() => evaluate(verified), 'on return after hidden reload');
  check(probes()===3 && await evaluate('audio.length===1 && bar(1).hidden'), 'visible again: one stream, one fresh check');
  await send('Target.createTarget', { url: 'about:blank' });
  await until(async () => serverIdle() && await evaluate('document.hidden'), 'ordinary hide');
  await send('Page.bringToFront');
  await expectSource(4, 'emulator-5554', 24000, 16);
  check(probes()===3 && await evaluate(verified), 'ordinary tab switch after reload still reuses verification');

  await evaluate(`bar(0).querySelector('.talkback-tools').click(); speaker(0).click(); toggle().click()`);
  await until(() => !active.size, 'explicit off');
  await refresh();
  await until(() => evaluate(live), 'panels after explicit off');
  check(probes()===3 && requests.length===4 && await evaluate('!audio.length && !contexts.length && bar(0).hidden && bar(1).hidden'), 'Tools and explicit off survive reload');
  await openNavigation();
  await evaluate('speaker(1).click(); pick("quality","Balanced"); toggle().click()', true);
  await expectSource(5, 'emulator-5556', 16000, 16);
  await refresh();
  await expectSource(6, 'emulator-5556', 16000, 16);
  await until(() => evaluate(verified), 'independent toolbar');
  check(probes()===5 && await evaluate(`bar(1).hidden && speaker(1).classList.contains('audible') && !speaker(0).classList.contains('audible')`), 'toolbar on first and sound on second remain independent');
}
async function reloadGuards() {
  await until(() => evaluate(live), 'live before autoplay check');
  await evaluate('toggle().click()', true);
  await expectSource(1, 'emulator-5554', 12000, 8);
  await openNavigation();
  await refresh();
  const prompt = `document.querySelector('.sound-resume')`;
  await until(() => evaluate(`(${verified}) && !!${prompt}`), 'gesture prompt with toolbar open');
  check(requests.length===1 && active.size===0 && await evaluate(`!audio.length && contexts.every(c=>c.state==='closed') && !${prompt}.closest('[inert]')`), 'autoplay blocked: explicit resume available, no idle audio capture');
  const point = await evaluate(`(()=>{const r=${prompt}.firstChild.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{ type, ...point, button:'left', clickCount:1 });
  const source = await expectSource(2, 'emulator-5554', 12000, 8);
  source.write(packet(12000,8,Buffer.alloc(360,128)));
  await until(() => evaluate('acks.includes(360)'), 'user-unlocked playback');
  check(probes()===2 && await evaluate(`!${prompt} && (${verified})`), 'one click unlocks sound without sending emulator input or closing navigation');

  await evaluate('controllers[0].close()');
  await until(() => evaluate('controllers.length>=3 && !!controllers.at(-1).viewer && bar(0).hidden'), 'genuine disconnect');
  await refresh();
  await until(() => evaluate(live), 'after disconnect and refresh');
  check(probes()===2 && requests.length===2 && await evaluate('bar(0).hidden && !contexts.length'), 'real disconnect forgets both choices before reload');
  await openNavigation();
  fs.writeFileSync(root+'/disabled','');
  await refresh();
  await until(() => evaluate(`!bar(0).hidden && !!bar(0).querySelector('.talkback-error').textContent`), 'rejected new opening');
  check(probes()===4 && await evaluate(`bar(0).querySelector('[data-gesture]').getAttribute('aria-disabled')==='true' && !bar(0).querySelector('.talkback-tools').disabled && !audio.length`), 'failed fresh verification leaves Tools usable and gestures disabled');
  fs.unlinkSync(root+'/disabled');
  await refresh();
  await until(() => evaluate(live), 'after failed verification');
  check(probes()===4 && await evaluate('bar(0).hidden'), 'failed toolbar opening is not retried on later reload');
  await evaluate('speaker(0).click(); toggle().click()', true);
  await expectSource(3, 'emulator-5554', 12000, 8);
  await openNavigation();
  fs.writeFileSync(root+'/replaced','');
  await refresh();
  await until(() => evaluate(live), 'same serial with a different AVD');
  check(probes()===5 && requests.length===3 && await evaluate(`bar(0).hidden && !contexts.length && !audio.length && !${prompt}`), 'serial reuse by a different AVD inherits neither choice');
}
async function reloadRaces() {
  const prompt = `document.querySelector('.sound-resume')`;
  const alpha = `simPanels.get('emulator-5554').stream.reloadControls`;
  await until(() => evaluate(live), 'live before interrupted refresh');
  await evaluate('toggle().click()', true);
  await expectSource(1, 'emulator-5554', 12000, 8);
  await openNavigation();
  // Hold real replies at specific boundaries without changing the app or server.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const hold = sessionStorage.getItem('hold'); sessionStorage.removeItem('hold');
    if (hold === 'list') {
      const fetchNow = window.fetch;
      window.fetch = (...args) => String(args[0]).endsWith('/api/sims')
        ? new Promise(resolve => { window.release = () => resolve(fetchNow(...args)); }) : fetchNow(...args);
    } else if (hold) {
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          if (!this.url.includes('/ws/emulator-5554')) return;
          const wait = e => {
            if (typeof e.data !== 'string' || JSON.parse(e.data).type !== hold) return;
            e.stopImmediatePropagation(); this.removeEventListener('message', wait);
            window.release = () => this.dispatchEvent(new MessageEvent('message', { data: e.data }));
          };
          this.addEventListener('message', wait);
        }
      };
    }` });
  async function holdList() {
    await evaluate(`sessionStorage.setItem('hold','list')`);
    await send('Page.reload', { ignoreCache: true });
    await until(() => evaluate(`!!window.release && !!window.addSimPanel && !simPanels.size`).catch(() => false), 'waiting for device list');
  }
  await holdList();
  await evaluate(`sessionStorage.setItem('hold','talkback_result')`);
  await refresh();
  await until(() => evaluate(`!!window.release && !!${prompt}`), 'restoring before verification reply');
  check(probes()===2 && await evaluate(`bar(0).getAttribute('aria-busy')==='true' && ${alpha}.navigation`), 'rapid reload before discovery keeps confirmed choices, not previous authority');
  await refresh();
  await until(() => evaluate(`(${verified}) && !!${prompt}`), 'rapid reload before restored toolbar reply');
  check(probes()===3 && requests.length===1 && await evaluate(`!audio.length && ${prompt}.closest('.sim-panel')===speaker(0).closest('.sim-panel')`), 'refresh during fresh verification preserves the choice and local prompt');
  await send('Target.createTarget', {url:'about:blank'});
  await until(async () => serverIdle() && await evaluate('document.hidden'), 'park prompt');
  await send('Page.bringToFront');
  await until(() => evaluate(`!document.hidden && (${verified})`), 'return to prompt');
  check(probes()===3 && await evaluate(`contexts.length===1 && !audio.length && document.querySelectorAll('.sound-resume').length===1`), 'return to blocked sound does not silently retry or duplicate prompts');
  await evaluate(`${prompt}.lastChild.click()`);
  await refresh();
  await until(() => evaluate(verified), 'navigation after prompt cancellation');
  check(probes()===4 && requests.length===1 && await evaluate(`!${prompt} && !contexts.length && !${alpha}.sound`), 'cancel prompt forgets only sound on refresh');

  await evaluate(`bar(0).querySelector('.talkback-tools').click(); speaker(0).click(); toggle().click()`, true);
  await expectSource(2, 'emulator-5554', 12000, 8);
  await evaluate(`sessionStorage.setItem('hold','input_capabilities')`);
  await refresh();
  await evaluate(`speaker(0).click(); pick('quality','Balanced'); release()`);
  await until(() => evaluate(`!!${prompt}`), 'delayed sound restore');
  check(await evaluate(`${alpha}.sound.rate===16000 && ${alpha}.sound.bits===16`), 'format changed during startup beats stored format');
  await evaluate(`sessionStorage.setItem('hold','input_capabilities')`);
  await refresh();
  await evaluate(`speaker(1).click(); toggle().click()`, true);
  await expectSource(3, 'emulator-5556', 12000, 8);
  await evaluate('toggle().click(); release()');
  await until(async () => !active.size && await evaluate('contexts.every(c=>c.state==="closed")'), 'second sound source stopped');
  check(await evaluate(`!${alpha} && !${prompt} && contexts.length===1`) && requests.length===3, 'manual sound switch then off invalidates late restore on other emulator');
  await evaluate(`speaker(1).click(); speaker(0).click(); toggle().click()`, true);
  await expectSource(4, 'emulator-5554', 16000, 16);
  await until(() => evaluate(live), 'video ready after held capabilities');
  await openNavigation();
  await holdList();
  await evaluate(`addSimPanel('emulator-5556','Beta',320,640,'android'); release(); void 0`);
  await until(() => evaluate(`controllers.length && controllers.every(w=>!!w.viewer) && bar(0)?.hidden`), 'manual panel during startup');
  check(await evaluate(`simPanels.size===1 && simPanels.has('emulator-5556') && !contexts.length`) && probes()===5, 'manual panel selection wins over pending saved panels');
}
async function reloadLocal() {
  const saved = `JSON.parse(localStorage.getItem('simwisp.panelSessions')||'[]').find(s=>s.entry===history.state?.simwispPanel)`;
  const choice = `${saved}?.controls['emulator-5554']`;
  await until(() => evaluate(live), 'video ready');
  await evaluate(`pick('quality','Balanced'); toggle().click()`, true);
  await expectSource(1, 'emulator-5554', 16000, 16);
  await openNavigation();
  check(await evaluate(`${choice}.navigation && ${choice}.sound.rate===16000 && ${saved}.openUdids.length===2`), 'both choices saved in the video session before unload');
  // Simulate sockets already closing by pagehide. Do not depend on the old
  // document writing anything at shutdown or on sessionStorage surviving.
  await evaluate(`sessionStorage.clear(); window.addEventListener('beforeunload',()=>{
    controllers.forEach(w=>w.close()); audio.forEach(w=>w.close());
  }); window.addEventListener('pagehide',e=>e.stopImmediatePropagation(),true)`);
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    sessionStorage.clear();
    const raf = requestAnimationFrame.bind(window), pending = [];
    window.requestAnimationFrame = fn => pending.push(fn);
    window.draw = () => { window.requestAnimationFrame = raf; pending.forEach(raf); };
  ` });
  await refresh();
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  check(await evaluate(`!!${choice} && !contexts.length && !audio.length && bar(0).hidden`) && probes()===1, 'no sound or navigation before the first video draw');
  await evaluate('draw()');
  await expectSource(2, 'emulator-5554', 16000, 16);
  await until(() => evaluate(`(${verified}) && (${live})`), 'both videos and verified toolbar');
  check(probes()===2 && await evaluate(`${live} && !bar(0).hidden && bar(1).hidden && speaker(0).classList.contains('audible')`), 'video start restores both choices without a shutdown save');
  await evaluate(`bar(0).querySelector('.talkback-tools').click(); speaker(0).click(); pick('quality','Economy')`,true);
  await expectSource(3, 'emulator-5554', 8000, 8);
  check(await evaluate(`!${choice}.navigation && ${choice}.sound.rate===8000`), 'Tools and quality changes persist immediately');
  await evaluate('toggle().click()');
  check(await evaluate(`!${saved}`), 'off clears saved controls without waiting for unload');
  await refresh();
  await until(() => evaluate(live), 'off after reload');
  check(probes()===2 && requests.length===3 && await evaluate('bar(0).hidden && !contexts.length'), 'off survives next video restart');
}
async function finish(child) {
  if (!child || child.exitCode != null || child.signalCode) return;
  child.kill('SIGTERM');
  await Promise.race([once(child,'exit'), sleep(4500, null, { ref:false }).then(() => { throw Error('Owned child did not exit'); })]);
}
try {
  await start();
  const phase = process.argv[3];
  await ({ popup, playback, guards, lifecycle, delayed, reload, reloadGuards, reloadRaces, reloadLocal })[phase]();
  assert.deepEqual(exceptions, []);
  assert.ok(!fs.existsSync(root + '/unexpected-sdk'), 'No SDK commands');
  console.log(phase, 'PASS, no browser exceptions or SDK calls');
} catch (error) {
  console.error('requests', requests.length, 'active', active.size, 'exceptions', exceptions.slice(0,2));
  if (evaluate) console.error(await evaluate(`({page:location.pathname,hidden:document.hidden,bars:[...document.querySelectorAll('.talkback-bar')].map(b=>[b.hidden,b.getAttribute('aria-busy'),b.querySelector('.talkback-error').textContent]),prompt:!!document.querySelector('.sound-resume'),controllers:window.controllers?.map(s=>[s.readyState,!!s.viewer]),audio:window.audio?.map(s=>s.readyState),contexts:window.contexts?.map(c=>c.state),menu:window.menu?.()?.innerText})`).catch(() => null));
  throw error;
} finally {
  for (const peer of peers) peer.destroy();
  grpc.close(); metro.closeAllConnections(); metro.close(); await finish(chrome); await finish(service);
  // The last Chrome helper can still be flushing its disposable profile.
  await fs.promises.rm(root, { recursive:true, force:true, maxRetries:8, retryDelay:150 });
}
