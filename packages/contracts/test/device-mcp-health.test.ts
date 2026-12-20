import { expect, it } from 'vitest';
import {
  DeviceMcpHealthReportV1,
  DeviceMcpHealthPublicationV1,
  DeviceMcpHealthGrantV1,
  DeviceMcpHealthConsentV1,
} from '../src/device-mcp-health.js';
const epoch = '11111111-1111-4111-8111-111111111111';
const report = { checked_at: 1, rows: [{ project_id: 'daddyrad', status: 'passed' }] };
it('accepts only one bounded status receipt per supported project identity', () => {
  expect(DeviceMcpHealthReportV1.parse(report)).toEqual(report);
  expect(DeviceMcpHealthPublicationV1.parse({ ...report, consent_epoch: epoch })).toEqual({
    ...report,
    consent_epoch: epoch,
  });
  expect(DeviceMcpHealthGrantV1.parse({ publisher_id: epoch, enabled: true })).toEqual({
    publisher_id: epoch,
    enabled: true,
  });
  expect(DeviceMcpHealthConsentV1.parse({ consent_epoch: epoch, last_received_at: null })).toEqual({
    consent_epoch: epoch,
    last_received_at: null,
  });
  for (const bad of [
    { ...report, rows: [...report.rows, ...report.rows] },
    { ...report, rows: [{ project_id: 'unregistered', status: 'passed' }] },
    { ...report, rows: [{ project_id: 'daddyrad', status: 'healthy' }] },
    { ...report, checked_at: -1 },
    { ...report, extra: 'private' },
  ])
    expect(DeviceMcpHealthReportV1.safeParse(bad).success).toBe(false);
  expect(DeviceMcpHealthPublicationV1.safeParse({ ...report, consent_epoch: 'old' }).success).toBe(
    false,
  );
  expect(
    DeviceMcpHealthPublicationV1.safeParse({
      ...report,
      rows: [...report.rows, ...report.rows],
      consent_epoch: epoch,
    }).success,
  ).toBe(false);
});
