import { z } from 'zod';

// Only identities with a supported, explicitly approved local probe.
export const DeviceMcpHealthProjectV1 = z.enum([
  'pace',
  'nutrition-formula-engine',
  'free-ai',
  'meme-lab',
  'app-health',
  'rolepatch',
  'techdata',
  'domain-inbox',
  'anchor',
  'knowledge-base',
  'codevetter',
  'fleet-social',
  'posttrainllm',
  'daddyrad',
]);
export const DeviceMcpHealthStatusV1 = z.enum(['passed', 'failed', 'unverified']);
export type DeviceMcpHealthStatus = z.infer<typeof DeviceMcpHealthStatusV1>;
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const deviceMcpHealthBody = z
  .object({
    checked_at: timestamp,
    rows: z
      .array(
        z
          .object({ project_id: DeviceMcpHealthProjectV1, status: DeviceMcpHealthStatusV1 })
          .strict(),
      )
      .max(DeviceMcpHealthProjectV1.options.length),
  })
  .strict();
const distinctProjects = ({ rows }: z.infer<typeof deviceMcpHealthBody>) =>
  new Set(rows.map(({ project_id }) => project_id)).size === rows.length;
export const DeviceMcpHealthReportV1 = deviceMcpHealthBody.refine(distinctProjects);
export const DeviceMcpHealthPublicationV1 = deviceMcpHealthBody
  .extend({ consent_epoch: z.string().uuid() })
  .strict()
  .refine(distinctProjects);
export type DeviceMcpHealthReport = z.infer<typeof DeviceMcpHealthReportV1>;
export const DeviceMcpHealthGrantV1 = z
  .object({
    publisher_id: z.string().uuid(),
    enabled: z.boolean(),
  })
  .strict();
export const DeviceMcpHealthConsentV1 = z
  .object({
    consent_epoch: z.string().uuid(),
    last_received_at: timestamp.nullable(),
  })
  .strict();
export type DeviceMcpHealthConsent = z.infer<typeof DeviceMcpHealthConsentV1>;
export const DEVICE_MCP_HEALTH_INTERVAL_MS = 24 * 3_600_000;
export const DEVICE_MCP_HEALTH_MAX_AGE_MS = 36 * 3_600_000;
