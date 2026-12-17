import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CatalogPublishers } from '../src/CatalogPublishers.js';
import { selectWorkspace } from '../src/lib/workspace-scope.js';

const schedule = vi.hoisted(() => ({ refresh: undefined as (() => void) | undefined }));
vi.mock('../src/lib/visible-poll.js', () => ({
  pollWhileVisible: (refresh: () => void) => {
    schedule.refresh = refresh;
    return () => {
      schedule.refresh = undefined;
    };
  },
}));

afterEach(() => {
  act(() => selectWorkspace(''));
  vi.unstubAllGlobals();
});

it.each([200, 503])(
  'retains confirmed consent when an earlier list request finishes with %s',
  async (status) => {
    const now = Date.now();
    const publishers = [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        label: 'Fleet Mac',
        approved_at: now - 10,
        last_attempt_at: now,
        last_success_at: now,
        last_error: null,
        revoked_at: null,
        fleet_metrics_enabled: false,
      },
    ];
    let complete!: (response: Response) => void;
    const earlier = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ publishers }))
      .mockReturnValueOnce(earlier)
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);

    const { container } = render(<CatalogPublishers />);
    await act(async () => {
      const details = container.querySelector('details')!;
      details.open = true;
      fireEvent(details, new Event('toggle'));
    });
    const enable = await screen.findByRole('button', { name: 'Enable Fleet metrics sync' });
    act(() => schedule.refresh?.());
    fireEvent.click(enable);
    expect(await screen.findByRole('button', { name: 'Disable Fleet metrics sync' })).toBeVisible();
    await act(async () => complete(Response.json({ publishers }, { status })));
    expect(screen.getByRole('button', { name: 'Disable Fleet metrics sync' })).toBeVisible();
    expect(screen.getByText(/Fleet metrics setting saved/)).toBeVisible();
    expect(screen.getByText(/Fleet metrics sync is enabled/)).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(3);
  },
);
