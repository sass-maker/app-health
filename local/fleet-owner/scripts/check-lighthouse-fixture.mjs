// PR-only loopback server probe. Store a single flag per browser navigation,
// never the headers. The curl readiness probe is not a document navigation.
import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const flags = join(process.env.RUNNER_TEMP, 'lighthouse-navigation.flags');
writeFileSync(flags, '', { flag: 'wx' });
subscribe('http.server.request.start', ({ request }) => {
  if (request.headers['sec-fetch-dest'] !== 'document') return;
  appendFileSync(flags, request.headers['user-agent']?.endsWith(' FleetLabBot/1.0') ? '1' : '0');
});
