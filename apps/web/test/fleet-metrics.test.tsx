import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FleetMetrics } from '../src/FleetMetrics.js';
import {
  selectWorkspace,
  updateWorkspaceRole,
  workspaceScope,
} from '../src/lib/workspace-scope.js';

function chooseWorkspace(id: string, role: 'owner' | 'viewer') {
  act(() => {
    selectWorkspace(id);
    updateWorkspaceRole(role, workspaceScope().epoch);
  });
}

afterEach(() => {
  act(() => selectWorkspace(''));
  vi.unstubAllGlobals();
});

it('opens the report on demand for owners and imports into their current workspace', async () => {
  const value = Date.now();
  const snapshot = {
    schema_version: 1,
    source: 'fleet-local',
    generated_at: value,
    projects: [
      {
        catalog_id: 'example',
        observations: [
          {
            metric: 'domain_rating',
            value: 0,
            observed_at: value - 120,
            fresh_until: value - 10,
            state: 'current',
          },
        ],
      },
    ],
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ snapshot: null }))
    .mockResolvedValueOnce(Response.json({ generated_at: value }))
    .mockResolvedValueOnce(Response.json({ snapshot }));
  vi.stubGlobal('fetch', fetch);

  chooseWorkspace('example', 'owner');
  render(<FleetMetrics ownerToken="" />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
  const input = screen.getByLabelText('App Health Fleet summary');
  const file = Object.assign(new File(['{}'], 'metrics.json'), {
    text: async () => JSON.stringify(snapshot),
  });
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: 'Import summary' }));
  await screen.findByText('Fleet metric summary imported.');
  expect(await screen.findByText('0/100')).toBeVisible();
  expect(screen.getByText('stale')).toBeVisible();
  const [, init] = fetch.mock.calls[1];
  expect(init.method).toBe('PUT');
  expect(init.headers['x-app-health-workspace']).toBe('example');
  chooseWorkspace('other', 'viewer');
  expect(screen.queryByText('0/100')).toBeNull();
});

it('does not upload a file that finishes reading after a workspace switch', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ snapshot: null }));
  vi.stubGlobal('fetch', fetch);
  chooseWorkspace('first', 'owner');
  render(<FleetMetrics ownerToken="" />);
  fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
  let complete!: (data: string) => void;
  const file = Object.assign(new File(['{}'], 'pending.json'), {
    text: () =>
      new Promise<string>((resolve) => {
        complete = resolve;
      }),
  });
  fireEvent.change(screen.getByLabelText('App Health Fleet summary'), {
    target: { files: [file] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Import summary' }));
  chooseWorkspace('other', 'owner');
  await act(async () => {
    complete('{}');
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('distinguishes a failed read from an empty snapshot and validates files before upload', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  chooseWorkspace('example', 'owner');
  render(<FleetMetrics ownerToken="" />);
  fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Fleet metrics.');
  expect(screen.queryByText('No Fleet metric summary has been imported.')).toBeNull();

  const file = Object.assign(new File(['{}'], 'readiness.json'), {
    text: async () => JSON.stringify({ readiness: [{ ownerNotes: 'local evidence' }] }),
  });
  fireEvent.change(screen.getByLabelText('App Health Fleet summary'), {
    target: { files: [file] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Import summary' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Select a valid App Health Fleet summary.',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
