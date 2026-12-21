/**
 * BACKEND & SYNC ENGINE
 * ==========================================
 */

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Google stops a script after 6 minutes. Stopping earlier leaves time to save the result.
const MAX_RUN_MS = 5 * MINUTE_MS;
// Every copy starts its description with its setup's tag ("Sync-12345:") and the source event's id.
const ANY_TAG = 'Sync-\\d+:';

function doGet() {
    return HtmlService.createHtmlOutputFromFile('Index')
        .setTitle('Calendar Sync Settings')
        .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getAvailableCalendars() {
    return CalendarApp.getAllCalendars().map(c => ({ id: c.getId(), name: c.getName() }));
}

function getSettings() {
    const props = PropertiesService.getUserProperties();
    return {
        jobs: props.getProperty('SYNC_JOBS_CONFIG') ? JSON.parse(props.getProperty('SYNC_JOBS_CONFIG')) : [],
        frequency: parseInt(props.getProperty('SYNC_FREQUENCY') || "0", 10),
        lastRun: JSON.parse(props.getProperty('SYNC_LAST_RUN') || "null")
    };
}

/**
 * Saves settings and triggers an immediate sync + updates schedule.
 * Returns the result of that sync, or null if another sync was still busy.
 */
function saveSettings(jobs, frequency) {
    // Drop fields that older versions stored per source
    jobs.forEach(job => (job.SOURCES || []).forEach(s => { delete s.label; delete s.stripAttachments; }));

    const props = PropertiesService.getUserProperties();
    props.setProperty('SYNC_JOBS_CONFIG', JSON.stringify(jobs));
    props.setProperty('SYNC_FREQUENCY', frequency.toString());

    // 1. Update the background schedule
    manageTrigger(frequency);

    // 2. Trigger an immediate sync so the user sees results right away
    return runSyncLocked(120000) ? getSettings().lastRun : null;
}

function manageTrigger(frequency) {
    const triggers = ScriptApp.getProjectTriggers();
    triggers.forEach(t => { if (t.getHandlerFunction() === 'syncAllCalendars') ScriptApp.deleteTrigger(t); });

    if (frequency > 0) {
        const builder = ScriptApp.newTrigger('syncAllCalendars').timeBased();
        if (frequency < 60) builder.everyMinutes(frequency);
        else if (frequency < 1440) builder.everyHours(frequency / 60);
        else builder.everyDays(1);
        builder.create();
    }
}

/**
 * Entry point for the time-driven trigger.
 * If another sync (or a clear) is still running, waits briefly and then skips this run.
 */
function syncAllCalendars() {
    runSyncLocked(30000);
}

/**
 * Runs a full sync while holding the script lock, so two runs can never overlap
 * (which would create duplicate events). Returns false if the lock could not be obtained.
 */
function runSyncLocked(waitMs) {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(waitMs)) return false;
    try {
        runAllJobs();
        return true;
    } finally {
        lock.releaseLock();
    }
}

function runAllJobs() {
    const { jobs, lastRun } = getSettings();
    const run = {
        time: Date.now(), created: 0, updated: 0, removed: 0, problems: [],
        // Days covered per setup, so a shorter window also clears what lies beyond it
        windows: {}
    };
    const oldWindows = (lastRun && lastRun.windows) || {};
    const deadline = Date.now() + MAX_RUN_MS;

    jobs.forEach(job => {
        const report = (source, err) => addProblem(run, job.DESTINATION_CALENDAR_ID, source, err);
        const oldDays = oldWindows[job.SYNC_TAG] || 0;
        run.windows[job.SYNC_TAG] = oldDays;
        // One broken job must not stop the others
        try {
            const destCal = CalendarApp.getCalendarById(job.DESTINATION_CALENDAR_ID);
            if (!destCal) throw new Error('Calendar not found.');
            const days = Math.max(1, parseInt(job.SYNC_DAYS, 10) || 90);
            const start = new Date();
            const window = {
                start: start,
                end: new Date(start.getTime() + days * DAY_MS),
                cleanupEnd: new Date(start.getTime() + Math.max(days, oldDays) * DAY_MS),
                deadline: deadline
            };
            if (syncSources(job, destCal, window, run, report)) run.windows[job.SYNC_TAG] = days;
            else run.windows[job.SYNC_TAG] = Math.max(days, oldDays);
        } catch (err) {
            report('', err);
        }
    });

    PropertiesService.getUserProperties().setProperty('SYNC_LAST_RUN', JSON.stringify(run));
}

/** Notes what went wrong for the settings page. Kept short: a property holds at most 9 KB. */
function addProblem(run, destination, source, err) {
    const message = String((err && err.message) || err).slice(0, 200);
    console.error(`Sync to ${destination}${source ? ` from ${source}` : ''} failed: ${message}`);
    if (run.problems.length < 10) run.problems.push({ destination: destination, source: source, message: message });
}

/** Returns true when every source was copied completely and leftovers were removed. */
function syncSources(job, destCal, window, run, report) {
    const existingEventsMap = getManagedEventsMap(job, destCal, window.start, window.cleanupEnd);
    const context = { job: job, destCal: destCal, window: window, run: run, existing: existingEventsMap, done: new Set() };
    // Only read when a source holds copies made by another setup
    context.isFromDestination = event => {
        const origins = getOriginIds(event);
        if (!origins.length) return false;
        if (!context.ownIds) context.ownIds = getOwnEventIds(destCal, window);
        return origins.some(id => context.ownIds.has(id));
    };
    let allSourcesOk = true;

    (job.SOURCES || []).forEach(sourceConfig => {
        // Copying a calendar into itself would double every event in it
        if (sourceConfig.id === job.DESTINATION_CALENDAR_ID) return;
        try {
            const failure = processSourceToDestination(context, sourceConfig);
            if (failure) {
                allSourcesOk = false;
                report(sourceConfig.id, failure);
            }
        } catch (err) {
            allSourcesOk = false;
            report(sourceConfig.id, err);
        }
    });

    // Only remove leftovers when every source was read completely. Otherwise a temporarily
    // unreachable source calendar would make its events look "orphaned" and get deleted.
    if (allSourcesOk) run.removed += deleteEvents(existingEventsMap.values());
    return allSourcesOk;
}

/**
 * Copies one source calendar. Returns the first error of an event that failed (the
 * other events are still copied), or null when everything went well.
 */
function processSourceToDestination(context, sourceConfig) {
    const { job, destCal, window, run, existing, done } = context;
    const sourceCal = CalendarApp.getCalendarById(sourceConfig.id);
    if (!sourceCal) throw new Error('Calendar not found.');

    // A copy can last longer than its source event, so look as far around the window as the buffers reach
    const from = new Date(window.start.getTime() - toBufferMs(sourceConfig.bufferAfterH, sourceConfig.bufferAfterM));
    const to = new Date(window.end.getTime() + toBufferMs(sourceConfig.bufferBeforeH, sourceConfig.bufferBeforeM));
    let failure = null;
    let failures = 0;

    for (const sourceEvent of sourceCal.getEvents(from, to)) {
        if (Date.now() > window.deadline) return new Error('Not finished in time. The next run continues.');
        try {
            if (sourceEvent.getDescription().includes(job.SYNC_TAG)) continue;
            if (sourceConfig.skipFreeEvents && sourceEvent.getTransparency() === CalendarApp.EventTransparency.TRANSPARENT) continue;
            if (sourceConfig.skipDeclinedEvents && sourceEvent.getMyStatus() === CalendarApp.GuestStatus.NO) continue;

            const data = prepareEventData(sourceConfig, sourceEvent, job.SYNC_TAG);
            const times = getDestTimes(sourceEvent, data);
            if (times.end <= window.start || times.start >= window.end) continue;

            // The same meeting can be in several sources (one invitation, two accounts): copy it once
            const eventKey = getEventKey(sourceEvent, times.start, sourceEvent.getId());
            if (done.has(eventKey) || context.isFromDestination(sourceEvent)) continue;

            const existingEvent = existing.get(eventKey);
            if (existingEvent) {
                if (updateEvent(existingEvent, sourceEvent, data, sourceConfig.color)) run.updated++;
                existing.delete(eventKey);
            } else {
                createEvent(destCal, sourceEvent, data, sourceConfig.color);
                run.created++;
            }
            done.add(eventKey);
        } catch (err) {
            failure = failure || err;
            // Many failures in one calendar mean a limit or an outage: leave the rest for the next run
            if (++failures >= 10) break;
        }
    }
    return failure;
}

/**
 * What a source event and its copy have in common: the start and the source event's id.
 * All-day events use their date, because their start time depends on the calendar's time zone.
 */
function getEventKey(event, start, id) {
    const when = event.isAllDayEvent() ? event.getAllDayStartDate().toDateString() : start.getTime();
    return `${when}|${(String(id).match(/^[^\s<]+/) || [''])[0]}`;
}

/** Ids of the events that a copy was made from, along every setup it went through. */
function getOriginIds(event) {
    return [...event.getDescription().matchAll(new RegExp(`${ANY_TAG}\\s*([^\\s<]+)`, 'g'))].map(m => m[1]);
}

/** Ids of the destination's own events: the ones no setup put there. */
function getOwnEventIds(calendar, window) {
    const isCopy = tagPattern(ANY_TAG);
    const ids = new Set();
    // Wider than the window: a copy with buffers can overlap it when its original no longer does
    calendar.getEvents(new Date(window.start.getTime() - 7 * DAY_MS), new Date(window.cleanupEnd.getTime() + 7 * DAY_MS))
        .forEach(e => { if (!isCopy.test(e.getDescription())) ids.add(e.getId()); });
    return ids;
}

/**
 * Converts hours + minutes (from the settings UI) to milliseconds.
 * Invalid, empty or negative values count as 0.
 */
function toBufferMs(hours, minutes) {
    const h = Math.max(0, parseInt(hours, 10) || 0);
    const m = Math.max(0, parseInt(minutes, 10) || 0);
    return (h * 60 + m) * MINUTE_MS;
}

/**
 * Start/end of the destination event: source times extended by the buffers.
 */
function getDestTimes(sourceEvent, data) {
    return {
        start: new Date(sourceEvent.getStartTime().getTime() - data.bufferBeforeMs),
        end: new Date(sourceEvent.getEndTime().getTime() + data.bufferAfterMs)
    };
}

function prepareEventData(config, event, tag) {
    let title = event.getTitle();
    let desc = event.getDescription();
    let loc = event.getLocation();
    // A private event stays private in the destination, which may be shared with other people
    const isPrivate = [CalendarApp.Visibility.PRIVATE, CalendarApp.Visibility.CONFIDENTIAL].includes(event.getVisibility());
    let visibility = isPrivate ? CalendarApp.Visibility.PRIVATE : CalendarApp.Visibility.DEFAULT;
    let transparency = config.transparencyOverride === "busy" ? CalendarApp.EventTransparency.OPAQUE :
                       (config.transparencyOverride === "free" ? CalendarApp.EventTransparency.TRANSPARENT : event.getTransparency());

    if (config.syncMode === 'private') {
        // Only a busy block: whoever can edit the destination calendar sees everything in it
        title = "Busy";
        desc = "";
        loc = "";
        visibility = CalendarApp.Visibility.PRIVATE;
    } else {
        if (config.syncMode === 'custom') {
            if (config.titleMode === 'prefix') title = config.titleContent + title;
            if (config.titleMode === 'replace') title = config.titleContent;
            if (config.stripDescription) desc = "";
            if (config.stripLocation) loc = "";
        }
        if (config.visibilityOverride === 'private') visibility = CalendarApp.Visibility.PRIVATE;
        else if (config.visibilityOverride === 'public') visibility = CalendarApp.Visibility.PUBLIC;
        else if (config.visibilityOverride === 'source') visibility = event.getVisibility();
    }

    // Buffers only apply to timed events, never to all-day events.
    const isTimed = !event.isAllDayEvent();

    return {
        title: title,
        description: `${tag} ${event.getId()}${desc ? "\n\n" + desc : ""}`,
        location: loc,
        visibility: visibility,
        transparency: transparency,
        // Colors are never applied in Private (Lock) mode
        applyColor: config.syncMode !== 'private',
        bufferBeforeMs: isTimed ? toBufferMs(config.bufferBeforeH, config.bufferBeforeM) : 0,
        bufferAfterMs: isTimed ? toBufferMs(config.bufferAfterH, config.bufferAfterM) : 0
    };
}

function createEvent(calendar, sourceEvent, data, colorId) {
    const options = { description: data.description, location: data.location, sendInvites: false };
    let newEvent;
    if (sourceEvent.isAllDayEvent()) {
        newEvent = calendar.createAllDayEvent(data.title, sourceEvent.getAllDayStartDate(), sourceEvent.getAllDayEndDate(), options);
    } else {
        const times = getDestTimes(sourceEvent, data);
        newEvent = calendar.createEvent(data.title, times.start, times.end, options);
    }

    try {
        newEvent.setVisibility(data.visibility);
        newEvent.setTransparency(data.transparency);
        if (colorId && data.applyColor) newEvent.setColor(colorId.toString());
    } catch (err) {
        // Never leave a copy behind that others can read; the next run tries again
        newEvent.deleteEvent();
        throw err;
    }
}

/** Returns true if anything had to change. */
function updateEvent(destEvent, sourceEvent, data, colorId) {
    let changed = false;
    const change = apply => { apply(); changed = true; };

    // Visibility first, so an event that just became private is hidden before anything else is written
    if (destEvent.getVisibility() !== data.visibility) change(() => destEvent.setVisibility(data.visibility));
    if (destEvent.getTitle() !== data.title) change(() => destEvent.setTitle(data.title));
    if (destEvent.getDescription() !== data.description) change(() => destEvent.setDescription(data.description));
    if (destEvent.getLocation() !== data.location) change(() => destEvent.setLocation(data.location));
    if (destEvent.getTransparency() !== data.transparency) change(() => destEvent.setTransparency(data.transparency));

    if (sourceEvent.isAllDayEvent()) {
        if (!destEvent.isAllDayEvent() ||
            destEvent.getAllDayStartDate().toDateString() !== sourceEvent.getAllDayStartDate().toDateString() ||
            destEvent.getAllDayEndDate().toDateString() !== sourceEvent.getAllDayEndDate().toDateString()) {
            change(() => destEvent.setAllDayDates(sourceEvent.getAllDayStartDate(), sourceEvent.getAllDayEndDate()));
        }
    } else {
        const times = getDestTimes(sourceEvent, data);
        if (destEvent.isAllDayEvent() || destEvent.getStartTime().getTime() !== times.start.getTime() || destEvent.getEndTime().getTime() !== times.end.getTime()) {
            change(() => destEvent.setTime(times.start, times.end));
        }
    }

    if (colorId && data.applyColor && destEvent.getColor() !== colorId.toString()) {
        change(() => destEvent.setColor(colorId.toString()));
    }
    return changed;
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a description that starts with the tag; group 1 is the source event's id.
 * Editing an event in Google Calendar can put HTML in front of it.
 */
function tagPattern(tagSource) {
    return new RegExp(`^\\s*(?:<[^>]*>\\s*)*${tagSource}\\s*([^\\s<]+)`);
}

function getManagedEventsMap(job, calendar, start, end) {
    const map = new Map();
    const pattern = tagPattern(escapeRegExp(job.SYNC_TAG));
    calendar.getEvents(start, end).forEach(e => {
        const m = e.getDescription().match(pattern);
        if (!m) return;
        const key = getEventKey(e, e.getStartTime(), m[1]);
        // Second copy of the same source event (e.g. left over from overlapping runs)
        if (map.has(key)) deleteEvents([e]);
        else map.set(key, e);
    });
    return map;
}

/** Deletes events and returns how many could be deleted. */
function deleteEvents(events) {
    let deleted = 0;
    for (const e of events) {
        try { e.deleteEvent(); deleted++; } catch (err) { console.error(`Could not delete an event: ${err}`); }
    }
    return deleted;
}

/**
 * Deletes the events the sync put in one destination calendar (called from the UI).
 * Other events stay. The calendar must be a destination in the SAVED settings.
 * Returns the number of deleted events.
 */
function clearDestinationCalendar(calendarId) {
    const savedJobs = getSettings().jobs.filter(job => job.DESTINATION_CALENDAR_ID === calendarId);
    if (!calendarId || !savedJobs.length) {
        throw new Error("This calendar is not a saved destination yet. Save your settings first.");
    }
    const cal = CalendarApp.getCalendarById(calendarId);
    if (!cal) throw new Error("Calendar not found.");

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(120000)) throw new Error("A sync is currently running. Please try again in a minute.");
    try {
        // Also copies of setups that were removed earlier
        const tags = [ANY_TAG, ...savedJobs.map(job => escapeRegExp(job.SYNC_TAG))];
        const pattern = tagPattern(`(?:${tags.join('|')})`);
        return deleteEvents(
            cal.getEvents(new Date("2000-01-01"), new Date("2100-01-01")).filter(e => pattern.test(e.getDescription()))
        );
    } finally {
        lock.releaseLock();
    }
}
