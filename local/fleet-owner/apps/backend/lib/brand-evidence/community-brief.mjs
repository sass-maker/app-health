import { createCollector } from '@saas-maker/collect';
import { assertPublicWebsite } from './collection.mjs';
import { prepareCommunityBrief as prepareCore } from './community-brief-core.mjs';
export { normalizeProductAnalysis,normalizeDrafts } from './community-brief-core.mjs';
export const prepareCommunityBrief=options=>prepareCore({...options,collectorFactory:options.collectorFactory??createCollector,validateUrl:assertPublicWebsite});
