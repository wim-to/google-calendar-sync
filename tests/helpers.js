// Runs src/Code.js in a sandbox with stand-ins for the Google services it uses.
// No dependencies: `node --test tests/*.test.js`.
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = process.env.CODE_JS || path.join(__dirname, '..', 'src', 'Code.js');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let nextId = 1;

class FakeEvent {
  constructor(calendar, fields) {
    Object.assign(
      this,
      {
        calendar, id: `ev${nextId++}@google.com`, title: '', description: '', location: '', visibility: 'DEFAULT',
        transparency: 'OPAQUE', color: '', status: 'OWNER', allDay: false,
      },
      fields
    );
  }
  getId() { return this.id; }
  getTitle() { return this.title; }
  getDescription() { return this.description; }
  getLocation() { return this.location; }
  getVisibility() { return this.visibility; }
  getTransparency() { return this.transparency; }
  getColor() { return this.color; }
  getMyStatus() { return this.status; }
  isAllDayEvent() { return this.allDay; }
  // Google gives an all-day event's times in its calendar's own time zone.
  getStartTime() { return new Date(this.start.getTime() + (this.allDay ? this.calendar.zoneOffset : 0)); }
  getEndTime() { return new Date(this.end.getTime() + (this.allDay ? this.calendar.zoneOffset : 0)); }
  getAllDayStartDate() { return new Date(this.start); }
  getAllDayEndDate() { return new Date(this.end); }
  setTitle(v) { this.title = v; this.writes = (this.writes || 0) + 1; }
  setDescription(v) { this.description = v; this.writes = (this.writes || 0) + 1; }
  setLocation(v) { this.location = v; }
  setVisibility(v) {
    if (this.calendar.failVisibility) throw new Error('Service error');
    this.visibility = v;
  }
  setTransparency(v) { this.transparency = v; }
  setColor(v) { this.color = v; }
  setTime(start, end) { Object.assign(this, { start, end, allDay: false }); }
  setAllDayDates(start, end) { Object.assign(this, { start, end, allDay: true }); }
  deleteEvent() {
    this.calendar.events = this.calendar.events.filter((e) => e !== this);
    this.calendar.deleted++;
  }
}

class FakeCalendar {
  constructor(id, { zoneOffset = 0 } = {}) {
    Object.assign(this, { id, zoneOffset, events: [], created: 0, deleted: 0 });
  }
  getId() { return this.id; }
  getName() { return `Name of ${this.id}`; }
  getEvents(from, to) {
    if (this.broken) throw new Error('Service unavailable');
    return this.events.filter((e) => e.getStartTime() < to && e.getEndTime() > from);
  }
  add(fields) {
    const event = new FakeEvent(this, fields);
    this.events.push(event);
    return event;
  }
  createEvent(title, start, end, options) {
    if (this.failTitle === title) throw new Error('Cannot create');
    this.created++;
    return this.add({ title, start, end, ...options });
  }
  createAllDayEvent(title, start, end, options) {
    this.created++;
    return this.add({ title, start, end, allDay: true, ...options });
  }
}

function load({ calendars = [], jobs = [], now = Date.parse('2026-06-10T10:00:00Z'), properties = {} } = {}) {
  const clock = { now };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  const store = { SYNC_JOBS_CONFIG: JSON.stringify(jobs), ...properties };
  const context = vm.createContext({
    Date: FakeDate,
    console: { error() {}, log() {} },
    CalendarApp: {
      Visibility: { DEFAULT: 'DEFAULT', PRIVATE: 'PRIVATE', PUBLIC: 'PUBLIC', CONFIDENTIAL: 'CONFIDENTIAL' },
      EventTransparency: { OPAQUE: 'OPAQUE', TRANSPARENT: 'TRANSPARENT' },
      GuestStatus: { NO: 'NO', YES: 'YES', OWNER: 'OWNER' },
      getAllCalendars: () => calendars,
      getCalendarById: (id) => calendars.find((c) => c.id === id) || null,
    },
    PropertiesService: {
      getUserProperties: () => ({
        getProperty: (key) => store[key] ?? null,
        setProperty: (key, value) => { store[key] = value; },
      }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => !clock.locked, releaseLock() {} }) },
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: () => { throw new Error('unused'); } },
    HtmlService: {},
  });
  vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), context, { filename: 'Code.js' });
  return {
    store,
    clock,
    context,
    sync: () => context.syncAllCalendars(),
    setJobs: (next) => { store.SYNC_JOBS_CONFIG = JSON.stringify(next); },
  };
}

const at = (iso) => new Date(iso);
const source = (id, extra = {}) => ({ id, syncMode: 'full', skipFreeEvents: true, ...extra });
const job = (destination, sources, extra = {}) => ({
  DESTINATION_CALENDAR_ID: destination, SYNC_DAYS: 90, SYNC_TAG: 'Sync-111:', SOURCES: sources, ...extra,
});

module.exports = { FakeCalendar, load, at, source, job, MIN, HOUR, DAY };
