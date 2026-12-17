import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startOwner } from '../start-owner.mjs';

async function fakeService(t, handler) {
  const service = createServer(handler);
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => service.close(resolve)));
  return 'http://127.0.0.1:' + service.address().port;
}

test('the migrated launcher leaves an active Site Health backend alone', async (t) => {
  const requests = [];
  const backendUrl = await fakeService(t, (request, response) => {
    requests.push([request.method, request.url]);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ service: 'site-health-backend', brandEvidence: 'native-v2' }));
  });
  const webUrl = await fakeService(t, (_request, response) => response.end('Existing owner'));
  await assert.rejects(startOwner({ backendUrl, webUrl, env: {} }), /ports are busy/);
  assert.deepEqual(requests, [['GET', '/health']]);
});
