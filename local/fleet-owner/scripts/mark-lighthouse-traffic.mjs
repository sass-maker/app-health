// Loaded only in the PSI Swarm child. The pinned runner inherits Lighthouse's
// emulated UA for both presets, overriding any Chrome command-line UA.
// Keep that UA and the measured URL intact apart from a recognizable bot suffix.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const cli = createRequire(process.argv[1]);
const settingsURL = pathToFileURL(cli.resolve('lighthouse/core/config/constants.js'));
const { defaultSettings } = await import(settingsURL.href);
const agent = defaultSettings.emulatedUserAgent;
if (typeof agent !== 'string' || !agent.trim()) {
  throw new Error('Expected the pinned Lighthouse emulated browser user agent');
}
defaultSettings.emulatedUserAgent = agent + ' FleetLabBot/1.0';
