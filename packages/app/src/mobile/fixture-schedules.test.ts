import { describe, expect, it } from 'vitest';
import { createFixtureClient } from './fixture-client';
import { createScheduleCommand, fixtureSchedules } from './fixture-schedules';
import { lastRunSummary, scheduleStatus } from '../desktop/schedule-status';

describe('fixture schedules', () => {
  it('cover every status, several cadences and every run outcome', () => {
    const all = fixtureSchedules();
    expect(all.length).toBeGreaterThanOrEqual(6);
    expect(new Set(all.map(scheduleStatus))).toEqual(new Set(['active', 'paused', 'ended']));
    expect(new Set(all.map(s => s.cron.split(' ').slice(2).join(' ')))).toContain('* * 1-5');
    const states = new Set(all.flatMap(s => s.runs.map(r => r.state)));
    expect(states).toContain('done'); expect(states).toContain('failed'); expect(states).toContain('running');
    expect(all.some(s => s.runs.length === 0)).toBe(true);
    expect(all.some(s => s.name.length > 80)).toBe(true);
    expect(all.some(s => lastRunSummary(s)?.state === 'failed' || s.runs.some(r => r.state === 'failed'))).toBe(true);
  });
  it('save, pause, resume, run and delete work in memory', async () => {
    const store = fixtureSchedules(), command = createScheduleCommand(store, () => ['t1']);
    const before = store.length;
    await command('save_schedule', { schedule: { ...store[0], id: '', name: 'Fresh', prompt: 'Go' } });
    expect(store).toHaveLength(before + 1);
    const created = store[0];
    expect(created.id).toBeTruthy(); expect(created.next_due).toBeGreaterThan(Date.now());
    await command('save_schedule', { schedule: { ...created, name: 'Renamed' } });
    expect(store).toHaveLength(before + 1); expect(store[0].name).toBe('Renamed');
    await command('schedule_action', { schedule: created.id, action: 'pause' });
    expect(scheduleStatus(store[0])).toBe('paused');
    await command('schedule_action', { schedule: created.id, action: 'resume' });
    expect(scheduleStatus(store[0])).toBe('active');
    await command('schedule_action', { schedule: created.id, action: 'run' });
    expect(store[0].runs.at(-1)?.state).toBe('running');
    await command('schedule_action', { schedule: created.id, action: 'delete' });
    expect(store).toHaveLength(before);
  });
  it('rejects an unknown schedule, an unknown action and a nameless save', async () => {
    const command = createScheduleCommand(fixtureSchedules(), () => []);
    await expect(command('schedule_action', { schedule: 'nope', action: 'pause' })).rejects.toThrow('not found');
    await expect(command('schedule_action', { schedule: 'fx-sched-1', action: 'explode' })).rejects.toThrow('Unknown schedule action');
    await expect(command('save_schedule', { schedule: { ...fixtureSchedules()[0], name: ' ' } })).rejects.toThrow('name and task prompt');
  });
  it('the fixture client exposes the schedules and the command, and the Add project browser', async () => {
    const client = createFixtureClient();
    expect(client.scheduleCommand).toBeTypeOf('function');
    expect((await client.snapshot(new AbortController().signal)).schedules?.length).toBeGreaterThanOrEqual(6);
    const listing = await client.projectFolders!('browse_folders', {});
    expect(listing.folders.length).toBeGreaterThan(0);
    expect((await client.addProject!(listing.folders[0].path)).id).toBeTruthy();
  });
});
