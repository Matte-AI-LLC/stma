// Runs in a dedicated node --expose-gc process. No server, client profile or
// project credentials are required. Hold the connection open after the first
// frame so only the bridge can close its socket.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { pushEvents } from '../../../cli/src/bridgeTransport.ts';

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const { id } = JSON.parse(Buffer.concat(chunks).toString());
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.on('close', () => server.emit('stream-closed'));
  res.write('data: ' + JSON.stringify({
    method: 'notifications/events/active',
    params: { _meta: { 'io.modelcontextprotocol/subscriptionId': id }, cursor: 'first', heartbeatMs: 15000 },
  }) + '\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const control = new AbortController();
  const stream = pushEvents({ token: 'fixture', server: 'http://127.0.0.1:' + server.address().port }, 'first', control.signal);
  const closed = once(server, 'stream-closed', { signal: AbortSignal.timeout(5000) });
  assert.equal((await stream.next()).value.active, true);
  const read = assert.rejects(stream.next(), { name: 'AbortError' });
  await turn();
  global.gc();
  await turn();
  global.gc();
  control.abort();
  await Promise.all([read, closed]);
} finally {
  server.closeAllConnections();
  server.close();
}
