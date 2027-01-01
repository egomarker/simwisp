// A real macOS curl upload to an owned loopback server. Decode the production
// frames independently of Swift and accept no alternate endpoint or gesture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http2 from 'node:http2';

function decode(stream) {
  const points = [];
  for (let i = 0; i < stream.length;) {
    assert.equal(stream[i++], 0);
    const end = i + 4 + stream.readUInt32BE(i); i += 4;
    for (const tag of [18, 10]) {
      assert.equal(stream[i++], tag); // InputEvent.touch_event -> TouchEvent.touches
      assert.equal(stream[i++], end - i);
    }
    const point = [];
    for (const tag of [8, 16, 24, 32]) {
      assert.equal(stream[i++], tag);
      const byte = stream[i++];
      point.push(byte < 128 ? byte : (byte & 127) + 128 * stream[i++]);
    }
    assert.equal(i, end); points.push(point);
  }
  return points;
}
const server = http2.createServer(), calls = [];
server.on('stream', (stream, headers) => {
  const chunks = [], times = [];
  stream.on('data', data => { if (data.length) { chunks.push(data); times.push(performance.now()); } });
  stream.on('end', () => {
    calls.push({ headers, bytes:Buffer.concat(chunks), times });
    stream.respond({ ':status':200, 'content-type':'application/grpc' }, { waitForTrailers:true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status':'0' }));
    stream.end(Buffer.alloc(5));
  });
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
try {
  const child = spawn(process.argv[2], [String(server.address().port)], { stdio:'inherit', timeout:20000 });
  const [code] = await once(child, 'close'); assert.equal(code, 0, `Swift fixture failed after ${calls.length} RPCs`);
  assert.equal(calls.length, 5);
  const routes = [[810,1200,270,1200], [270,1200,810,1200], [540,1680,540,720], [540,720,540,1680]];
  for (const [i, { headers, bytes, times }] of calls.entries()) {
    assert.equal(headers[':path'], '/android.emulation.control.EmulatorController/streamInputEvent');
    assert.equal(headers[':method'], 'POST'); assert.equal(headers.authorization, 'Bearer fixture');
    assert.equal(headers['content-type'], 'application/grpc'); assert.equal(headers.te, 'trailers');
    const points = decode(bytes);
    assert.ok(times.at(-1) - times[0] >= 55, 'Upload was not paced');
    if (i === 4) assert.deepEqual(points, [1024,0,1024,0].map(p => [540,1200,1,p]));
    else {
      const [x,y,a,b] = routes[i];
      const expected = Array.from({length:13}, (_,j) => [Math.round(x + (a-x)*j/12),Math.round(y + (b-y)*j/12),1,1024]);
      assert.deepEqual(points, [...expected,[a,b,1,0]]);
    }
  }
  console.log('TalkBack gRPC: 5 ordered, authenticated, paced RPCs / 60 decoded contacts PASS');
} finally { server.close(); }
