/**
 * BACKEND & SYNC ENGINE
 * ==========================================
 */

function doGet() {
    return HtmlService.createHtmlOutputFromFile('Index')
        .setTitle('Calendar Sync Settings')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
        .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getAvailableCalendars() {
    return CalendarApp.getAllCalendars().map(c => ({ id: c.getId(), name: c.getName() }));
}

function getSettings() {
    const props = PropertiesService.getUserProperties();
    return {
        jobs: props.getProperty('SYNC_JOBS_CONFIG') ? JSON.parse(props.getProperty('SYNC_JOBS_CONFIG')) : [],
        frequency: parseInt(props.getProperty('SYNC_FREQUENCY') || "0", 10)
    };
}

/**
 * Saves settings and triggers an immediate sync + updates schedule.
 * Returns true if the immediate sync ran, false if another sync was still busy.
 */
function saveSettings(jobs, frequency) {
    // Drop the unused 'label' field that older versions stored per source
    jobs.forEach(job => (job.SOURCES || []).forEach(s => { delete s.label; }));

    const props = PropertiesService.getUserProperties();
    props.setProperty('SYNC_JOBS_CONFIG', JSON.stringify(jobs));
    props.setProperty('SYNC_FREQUENCY', frequency.toString());

    // 1. Update the background schedule
    manageTrigger(frequency);

    // 2. Trigger an immediate sync so the user sees results right away
    return runSyncLocked(120000);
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
    const settings = getSettings();
    if (!settings.jobs.length) return;

    settings.jobs.forEach(job => {
        // One broken job must not stop the others
        try {
            const destCal = CalendarApp.getCalendarById(job.DESTINATION_CALENDAR_ID);
            if (!destCal) return;
            const days = Math.max(1, parseInt(job.SYNC_DAYS, 10) || 90);
            const now = new Date();
            const future = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
            syncSources(job, destCal, now, future);
        } catch (err) {
            console.error(`Sync job for destination ${job.DESTINATION_CALENDAR_ID} failed: ${err}`);
        }
    });
}

function syncSources(job, destCal, start, end) {
    const existingEventsMap = getManagedEventsMap(job, destCal, start, end);
    let allSourcesOk = true;

    (job.SOURCES || []).forEach(sourceConfig => {
        try {
            if (!processSourceToDestination(job, sourceConfig, destCal, existingEventsMap, start, end)) allSourcesOk = false;
        } catch (err) {
            allSourcesOk = false;
            console.error(`Source ${sourceConfig.id} failed: ${err}`);
        }
    });

    // Only remove leftovers when every source was read completely. Otherwise a temporarily
    // unreachable source calendar would make its events look "orphaned" and get deleted.
    if (allSourcesOk) cleanupOrphanedEvents(existingEventsMap);
}

/**
 * Returns false if the source calendar could not be opened.
 */
function processSourceToDestination(job, sourceConfig, destCal, existingEventsMap, start, end) {
    const sourceCal = CalendarApp.getCalendarById(sourceConfig.id);
    if (!sourceCal) return false;

    sourceCal.getEvents(start, end).forEach(sourceEvent => {
        if (sourceEvent.getDescription().includes(job.SYNC_TAG)) return;
        if (sourceConfig.skipFreeEvents && sourceEvent.getTransparency() === CalendarApp.EventTransparency.TRANSPARENT) return;

        const data = prepareEventData(sourceConfig, sourceEvent, job.SYNC_TAG);

        // The destination event may start earlier than the source (buffer before),
        // so the lookup key is based on the destination start time.
        const destStartMs = sourceEvent.getStartTime().getTime() - data.bufferBeforeMs;
        const eventKey = `${destStartMs}-${sourceEvent.getId()}`;
        const existingEvent = existingEventsMap.get(eventKey);

        if (existingEvent) {
            existingEventsMap.delete(eventKey);
            updateEvent(existingEvent, sourceEvent, data, sourceConfig.color);
        } else {
            createEvent(destCal, sourceEvent, data, sourceConfig.color);
        }
    });
    return true;
}

/**
 * Converts hours + minutes (from the settings UI) to milliseconds.
 * Invalid, empty or negative values count as 0.
 */
function toBufferMs(hours, minutes) {
    const h = Math.max(0, parseInt(hours, 10) || 0);
    const m = Math.max(0, parseInt(minutes, 10) || 0);
    return (h * 60 + m) * 60 * 1000;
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
    let visibility = CalendarApp.Visibility.DEFAULT;
    let transparency = config.transparencyOverride === "busy" ? CalendarApp.EventTransparency.OPAQUE :
                       (config.transparencyOverride === "free" ? CalendarApp.EventTransparency.TRANSPARENT : event.getTransparency());

    if (config.syncMode === 'private') {
        // Private mode always locks the event, the privacy override does not apply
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
        stripAttachments: (config.syncMode === 'custom' && config.stripAttachments) || config.syncMode === 'private',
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

    newEvent.setVisibility(data.visibility);
    newEvent.setTransparency(data.transparency);
    if (colorId && data.applyColor) newEvent.setColor(colorId.toString());
    if (data.stripAttachments) {
      try { newEvent.getAttachments().forEach(a => newEvent.removeAttachment(a)); } catch(e) {}
    }
}

function updateEvent(destEvent, sourceEvent, data, colorId) {
    if (destEvent.getTitle() !== data.title) destEvent.setTitle(data.title);
    if (destEvent.getDescription() !== data.description) destEvent.setDescription(data.description);
    if (destEvent.getLocation() !== data.location) destEvent.setLocation(data.location);
    if (destEvent.getVisibility() !== data.visibility) destEvent.setVisibility(data.visibility);
    if (destEvent.getTransparency() !== data.transparency) destEvent.setTransparency(data.transparency);

    if (sourceEvent.isAllDayEvent()) {
        if (!destEvent.isAllDayEvent() ||
            destEvent.getAllDayStartDate().toDateString() !== sourceEvent.getAllDayStartDate().toDateString() ||
            destEvent.getAllDayEndDate().toDateString() !== sourceEvent.getAllDayEndDate().toDateString()) {
            destEvent.setAllDayDates(sourceEvent.getAllDayStartDate(), sourceEvent.getAllDayEndDate());
        }
    } else {
        const times = getDestTimes(sourceEvent, data);
        if (destEvent.isAllDayEvent() || destEvent.getStartTime().getTime() !== times.start.getTime() || destEvent.getEndTime().getTime() !== times.end.getTime()) {
            destEvent.setTime(times.start, times.end);
        }
    }

    if (colorId && data.applyColor && destEvent.getColor() !== colorId.toString()) {
        destEvent.setColor(colorId.toString());
    }
    if (data.stripAttachments) {
      try { destEvent.getAttachments().forEach(a => destEvent.removeAttachment(a)); } catch(e) {}
    }
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getManagedEventsMap(job, calendar, start, end) {
    const map = new Map();
    const regex = new RegExp(`${escapeRegExp(job.SYNC_TAG)}\\s*([\\w.@-]+)`);
    calendar.getEvents(start, end).forEach(e => {
        const m = e.getDescription().match(regex);
        if (!m) return;
        const key = `${e.getStartTime().getTime()}-${m[1]}`;
        if (map.has(key)) {
            // Second copy of the same source event (e.g. left over from overlapping runs)
            try { e.deleteEvent(); } catch(err) {}
        } else {
            map.set(key, e);
        }
    });
    return map;
}

function cleanupOrphanedEvents(map) {
    map.forEach(e => { try { e.deleteEvent(); } catch(err) {} });
}

/**
 * Deletes ALL events from one destination calendar (called from the UI).
 * The calendar must be a destination in the SAVED settings. Settings, sources and
 * triggers are left untouched. Returns the number of deleted events.
 */
function clearDestinationCalendar(calendarId) {
    const isSavedDestination = getSettings().jobs.some(job => job.DESTINATION_CALENDAR_ID === calendarId);
    if (!calendarId || !isSavedDestination) {
        throw new Error("This calendar is not a saved destination yet. Save your settings first.");
    }
    const cal = CalendarApp.getCalendarById(calendarId);
    if (!cal) throw new Error("Calendar not found.");

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(120000)) throw new Error("A sync is currently running. Please try again in a minute.");
    try {
        let deleted = 0;
        cal.getEvents(new Date("2000-01-01"), new Date("2100-01-01")).forEach(e => {
            try { e.deleteEvent(); deleted++; } catch(err) {}
        });
        return deleted;
    } finally {
        lock.releaseLock();
    }
}
