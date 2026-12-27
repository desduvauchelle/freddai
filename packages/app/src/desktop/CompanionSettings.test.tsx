import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { CompanionSettings } from './CompanionSettings';
import { useSatelliteMode } from './satellite';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock('./satellite', () => ({ useSatelliteMode: vi.fn() }));
const devices = { code: null, expires: null, pending: null, devices: [], relay: null };
beforeEach(() => {
  vi.mocked(invoke).mockImplementation(async (command: string) => command === 'companion_devices' ? devices : undefined);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('offers satellite setup on a normal desktop app', async () => {
  vi.mocked(useSatelliteMode).mockReturnValue(false);
  render(<CompanionSettings native />);
  fireEvent.click(await screen.findByRole('button', { name: /Set up satellite app/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('satellite_set_mode', { enabled: true }));
  expect(screen.queryByText('This computer is a satellite. Work runs on your original Mac.')).toBeNull();
  expect(screen.getByText('Paired devices')).toBeTruthy();
});

it('shows the satellite block with reconnect and local-mode actions in a satellite app', async () => {
  vi.mocked(useSatelliteMode).mockReturnValue(true);
  const paired = vi.fn();
  window.addEventListener('freddai:satellite-pair', paired);
  render(<CompanionSettings native />);
  expect(await screen.findByText('This computer is a satellite. Work runs on your original Mac.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Set up satellite app/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Connect to another Mac' }));
  expect(paired).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: /Use this computer locally/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('satellite_set_mode', { enabled: false }));
  expect(screen.getByText('Paired devices')).toBeTruthy();
  window.removeEventListener('freddai:satellite-pair', paired);
});

it('shows a failed switch next to the button instead of doing nothing visible', async () => {
  vi.mocked(useSatelliteMode).mockReturnValue(false);
  vi.mocked(invoke).mockImplementation(async (command: string) => {
    if (command === 'satellite_set_mode') throw 'Command satellite_set_mode not found';
    return command === 'companion_devices' ? devices : undefined;
  });
  render(<CompanionSettings native />);
  const setup = await screen.findByRole('region', { name: 'Satellite app setup' });
  fireEvent.click(within(setup).getByRole('button'));
  expect((await within(setup).findByRole('alert')).textContent).toContain('satellite_set_mode not found');
  expect((within(setup).getByRole('button') as HTMLButtonElement).disabled).toBe(false);
});

it('offers only the satellite app on Windows, where phone pairing does not exist', async () => {
  const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  vi.mocked(useSatelliteMode).mockReturnValue(false);
  render(<CompanionSettings native />);
  expect(await screen.findByRole('button', { name: /Set up satellite app/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Pair device' })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith('companion_devices');
  platform.mockRestore();
});
