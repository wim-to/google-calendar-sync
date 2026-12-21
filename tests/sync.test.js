const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FakeCalendar, load, at, source, job, MIN, DAY } = require('./helpers');

const MEETING = { title: 'Salary talk', description: 'https://meet.example/abc', location: 'Room 4', start: at('2026-06-11T09:00:00Z'), end: at('2026-06-11T10:00:00Z') };
const titles = (calendar) => calendar.events.map((e) => e.title).sort();

function setup(options = {}) {
  const work = new FakeCalendar('work');
  const dest = new FakeCalendar('dest', options.dest);
  const app = load({ calendars: [work, dest, ...(options.more || [])], jobs: options.jobs || [job('dest', [source('work', options.source)])] });
  return { work, dest, ...app };
}

test('copies, updates and removes along with the source, and leaves other events alone', () => {
  const { work, dest, sync } = setup();
  const event = work.add(MEETING);
  dest.add({ ...MEETING, title: 'Made by hand', description: '' });
  sync();
  assert.deepEqual(titles(dest), ['Made by hand', 'Salary talk']);
  event.title = 'Review';
  sync();
  assert.deepEqual(titles(dest), ['Made by hand', 'Review']);
  event.deleteEvent();
  sync();
  assert.deepEqual(titles(dest), ['Made by hand']);
});

test('a second run changes nothing', () => {
  const { work, dest, sync } = setup();
  work.add(MEETING);
  sync();
  sync();
  assert.equal(dest.created, 1);
  assert.equal(dest.deleted, 0);
  assert.equal(dest.events[0].writes, undefined);
});

// --- Details that must not reach the other calendar ---

test('Private copies only a busy block: no title, description or location', () => {
  const { work, dest, sync } = setup({ source: { syncMode: 'private' } });
  const event = work.add(MEETING);
  sync();
  const [copy] = dest.events;
  assert.equal(copy.title, 'Busy');
  assert.equal(copy.description, `Sync-111: ${event.id}`);
  assert.equal(copy.location, '');
  assert.equal(copy.visibility, 'PRIVATE');
});

test('a private event stays private unless "public" is chosen', () => {
  for (const [visibilityOverride, original, expected] of [
    ['', 'PRIVATE', 'PRIVATE'], ['', 'CONFIDENTIAL', 'PRIVATE'], ['', 'PUBLIC', 'DEFAULT'], ['', 'DEFAULT', 'DEFAULT'],
    ['source', 'PRIVATE', 'PRIVATE'], ['public', 'PRIVATE', 'PUBLIC'], ['private', 'DEFAULT', 'PRIVATE'],
  ]) {
    const { work, dest, sync } = setup({ source: { visibilityOverride } });
    work.add({ ...MEETING, visibility: original });
    sync();
    assert.equal(dest.events[0].visibility, expected, `${visibilityOverride || 'default'} / ${original}`);
  }
});

test('a copy that could not be made private does not stay behind', () => {
  const { work, dest, sync } = setup({ source: { visibilityOverride: 'private' } });
  work.add(MEETING);
  dest.failVisibility = true;
  sync();
  assert.deepEqual(titles(dest), []);
});

// --- Duplicates and churn ---

test('the same meeting in two sources is copied once and then left alone', () => {
  const home = new FakeCalendar('home');
  const { work, dest, sync } = setup({ more: [home], jobs: [job('dest', [source('work'), source('home')])] });
  work.add({ ...MEETING, id: 'same@google.com' });
  home.add({ ...MEETING, id: 'same@google.com' });
  sync();
  sync();
  sync();
  assert.equal(dest.events.length, 1);
  assert.equal(dest.created, 1);
});

test('an id with unusual characters (invitations from other programs) is recognised again', () => {
  const { work, dest, sync } = setup();
  work.add({ ...MEETING, id: '{A1/b+c=d}:7@outlook' });
  sync();
  sync();
  assert.equal(dest.created, 1);
  assert.equal(dest.deleted, 0);
});

test('an all-day event is recognised when the calendars have different time zones', () => {
  const { work, dest, sync } = setup({ dest: { zoneOffset: 6 * 60 * MIN } });
  work.add({ ...MEETING, allDay: true, start: at('2026-06-12T00:00:00Z'), end: at('2026-06-13T00:00:00Z') });
  sync();
  sync();
  assert.equal(dest.created, 1);
  assert.equal(dest.deleted, 0);
});

test('a calendar that is both source and destination is never copied into itself', () => {
  const { dest, sync } = setup({ jobs: [job('dest', [source('dest')])] });
  dest.add(MEETING);
  sync();
  assert.equal(dest.events.length, 1);
});

test('two calendars synced both ways do not get their own events back', () => {
  const { work, dest, sync } = setup({
    jobs: [job('dest', [source('work')]), job('work', [source('dest')], { SYNC_TAG: 'Sync-222:' })],
  });
  work.add(MEETING);
  dest.add({ ...MEETING, title: 'Dentist' });
  for (let i = 0; i < 3; i++) sync();
  assert.deepEqual(titles(work), ['Dentist', 'Salary talk']);
  assert.deepEqual(titles(dest), ['Dentist', 'Salary talk']);
});

test('copies can still travel on through a chain of calendars', () => {
  const end = new FakeCalendar('end');
  const { work, sync } = setup({
    more: [end],
    jobs: [job('dest', [source('work')]), job('end', [source('dest')], { SYNC_TAG: 'Sync-222:' })],
  });
  work.add(MEETING);
  sync();
  sync();
  assert.deepEqual(titles(end), ['Salary talk']);
});

test('a setup never removes copies of another setup', () => {
  // Setup 1 used to fill "old". Its copies there now travel on to "dest" through setup 2.
  const old = new FakeCalendar('old');
  const jobs = [
    job('dest', [source('old')], { SYNC_TAG: 'Sync-222:' }),
    job('dest', [source('work')]),
  ];
  const { dest, sync } = setup({ more: [old], jobs });
  old.add({ ...MEETING, description: 'Sync-111: gone@google.com' });
  sync();
  sync();
  assert.deepEqual(titles(dest), ['Salary talk']);
  assert.equal(dest.created, 1);
  assert.equal(dest.deleted, 0);
});

test('an event deleted or moved away in a two-way sync does not come back', () => {
  for (const mode of [{ syncMode: 'private' }, { syncMode: 'full' }, { syncMode: 'custom', titleMode: 'keep', stripDescription: true }]) {
    for (const change of [(e) => e.deleteEvent(), (e) => e.setTime(at('2026-10-20T09:00:00Z'), at('2026-10-20T10:00:00Z'))]) {
      const jobs = [job('dest', [source('work', mode)]), job('work', [source('dest', mode)], { SYNC_TAG: 'Sync-222:' })];
      const { work, dest, sync } = setup({ jobs });
      const event = dest.add(MEETING);
      sync();
      assert.equal(work.events.length, 1);
      change(event);
      sync();
      assert.equal(work.events.length, 0, `${mode.syncMode}: copy removed`);
      assert.equal(dest.events.filter((e) => e !== event).length, 0, `${mode.syncMode}: nothing came back`);
      assert.equal(dest.created, 0);
    }
  }
});

test('three calendars in a circle settle, also when an event is deleted', () => {
  const mode = { syncMode: 'private' };
  const c = new FakeCalendar('c');
  const jobs = [
    job('c', [source('dest', mode)], { SYNC_TAG: 'Sync-3:' }),
    job('dest', [source('work', mode)], { SYNC_TAG: 'Sync-2:' }),
    job('work', [source('c', mode)], { SYNC_TAG: 'Sync-1:' }),
  ];
  const { work, dest, sync } = setup({ more: [c], jobs });
  const event = work.add(MEETING);
  for (let i = 0; i < 5; i++) sync();
  assert.deepEqual([work, dest, c].map((x) => x.events.length), [1, 1, 1]);
  event.deleteEvent();
  for (let i = 0; i < 5; i++) sync();
  assert.deepEqual([work, dest, c].map((x) => x.events.length), [0, 0, 0]);
});

test('a two-way setup with a second source still passes that one on', () => {
  const other = new FakeCalendar('other');
  const jobs = [job('dest', [source('work')]), job('work', [source('dest'), source('other')], { SYNC_TAG: 'Sync-222:' })];
  const { work, dest, sync } = setup({ more: [other], jobs });
  other.add(MEETING);
  sync();
  sync();
  sync();
  assert.deepEqual([titles(work), titles(dest)], [['Salary talk'], ['Salary talk']]);
  assert.equal(dest.created, 1);
});

test('all-day events are not copied again around midnight when time zones differ', () => {
  for (const zone of [2, -5, 13]) {
    const { work, dest, sync, clock } = setup({ dest: { zoneOffset: -zone * 60 * MIN } });
    work.add({ ...MEETING, allDay: true, start: at('2026-06-11T00:00:00Z'), end: at('2026-06-12T00:00:00Z') });
    for (let i = 0; i < 4 * 24; i++) {
      clock.now += 60 * MIN;
      sync();
    }
    assert.deepEqual([dest.created, dest.deleted], [1, 0], `zone ${zone}`);
  }
});

// --- Time window ---

test('a copy with time added after it stays while that time runs', () => {
  const { work, dest, sync, clock } = setup({ source: { bufferAfterM: 30 } });
  work.add({ ...MEETING, start: at('2026-06-10T11:00:00Z'), end: at('2026-06-10T12:00:00Z') });
  sync();
  assert.equal(dest.events[0].end.toISOString(), '2026-06-10T12:30:00.000Z');
  clock.now = Date.parse('2026-06-10T12:15:00Z');
  sync();
  assert.equal(dest.events.length, 1);
  assert.equal(dest.created, 1);
  clock.now = Date.parse('2026-06-10T13:00:00Z');
  sync();
  assert.equal(dest.events.length, 1, 'past copies stay as history');
});

test('a finished event without added time is not copied', () => {
  const { work, dest, sync } = setup({ source: { bufferBeforeM: 30 } });
  work.add({ ...MEETING, start: at('2026-06-10T09:00:00Z'), end: at('2026-06-10T09:59:00Z') });
  sync();
  assert.equal(dest.events.length, 0);
});

test('a shorter window removes the copies beyond it', () => {
  const { work, dest, sync, setJobs } = setup();
  work.add({ ...MEETING, start: new Date(Date.parse('2026-06-10T10:00:00Z') + 60 * DAY), end: new Date(Date.parse('2026-06-10T11:00:00Z') + 60 * DAY) });
  sync();
  assert.equal(dest.events.length, 1);
  setJobs([job('dest', [source('work')], { SYNC_DAYS: 30 })]);
  sync();
  assert.equal(dest.events.length, 0);
});

// --- Trouble ---

test('a source that cannot be read removes nothing and is reported', () => {
  const { work, dest, sync, context } = setup();
  work.add(MEETING);
  sync();
  work.broken = true;
  sync();
  assert.equal(dest.events.length, 1);
  const { lastRun } = context.getSettings();
  assert.match(lastRun.problems[0].message, /Service unavailable/);
  assert.equal(lastRun.problems[0].source, 'work');
});

test('one event that fails does not stop the others', () => {
  const { work, dest, sync, context } = setup();
  dest.failTitle = 'Bad';
  work.add({ ...MEETING, title: 'Bad' });
  work.add({ ...MEETING, title: 'Good' });
  sync();
  assert.deepEqual(titles(dest), ['Good']);
  assert.equal(context.getSettings().lastRun.problems.length, 1);
});

test('a missing destination is reported', () => {
  const { sync, context } = setup({ jobs: [job('gone', [source('work')])] });
  sync();
  assert.equal(context.getSettings().lastRun.problems[0].destination, 'gone');
});

test('declined invitations are left out when chosen', () => {
  const { work, dest, sync } = setup({ source: { skipDeclinedEvents: true } });
  work.add({ ...MEETING, status: 'NO' });
  work.add({ ...MEETING, title: 'Going', status: 'YES' });
  sync();
  assert.deepEqual(titles(dest), ['Going']);
});

test('removing synced events leaves events the sync did not make', () => {
  const { work, dest, sync, context } = setup();
  work.add(MEETING);
  dest.add({ ...MEETING, title: 'Made by hand', description: 'My note about Sync-111: things' });
  sync();
  assert.equal(context.clearDestinationCalendar('dest'), 1);
  assert.deepEqual(titles(dest), ['Made by hand']);
  assert.throws(() => context.clearDestinationCalendar('work'), /not a saved destination/);
});
