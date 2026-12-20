import { WorkerEntrypoint } from 'cloudflare:workers';
import { createAnalyticsQuery } from './analytics-engine.js';
import { readFleetNativeUsage, type NativeUsageEnvironment } from './fleet-native-usage.js';

/** Service-only fixed owner aggregate. No public route or caller-controlled scope. */
export class FleetNativeUsageAggregate extends WorkerEntrypoint<NativeUsageEnvironment> {
  async read() {
    const env = this.env;
    const query =
      env.CLOUDFLARE_ACCOUNT_ID && env.ANALYTICS_ENGINE_QUERY_TOKEN
        ? createAnalyticsQuery({
            accountId: env.CLOUDFLARE_ACCOUNT_ID,
            token: env.ANALYTICS_ENGINE_QUERY_TOKEN,
          })
        : undefined;
    return readFleetNativeUsage(env, query, Date.now());
  }
}
