import { createCollector } from '@saas-maker/collect';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { collectCommunityEvidence as collectCommunityCore,collectWebsiteEvidence as collectWebsiteCore } from './collection-core.mjs';
export { collectionTerms,communityTargets,normalizeCommunityResults } from './collection-core.mjs';

export async function assertPublicWebsite(value, resolveHost = lookup) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Public HTTPS website required');
  const addresses = isIP(host) ? [{ address: host }] : await resolveHost(host, { all: true });
  const publicAddress = (address) => {
    if (isIP(address) === 4) {
      const [a, b] = address.split('.').map(Number);
      return a !== 0 && a !== 10 && a !== 127 && a < 224
        && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
        && !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127)
        && !(a === 198 && (b === 18 || b === 19));
    }
    // Global IPv6 unicast only; embedded/mapped private IPv4 is rejected.
    return /^[23][0-9a-f]{3}:/i.test(address) && !address.toLowerCase().startsWith('2001:db8:');
  };
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error('Public website address required');
}

export const collectWebsiteEvidence=options=>collectWebsiteCore({...options,collectorFactory:options.collectorFactory??createCollector,validateUrl:assertPublicWebsite});
export const collectCommunityEvidence=options=>collectCommunityCore({...options,collectorFactory:options.collectorFactory??createCollector});
