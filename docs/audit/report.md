# Audit, December 2026

Scope: `src/`, the live script's settings page (with a stand-in for Google's services) and the
sync engine (`tests/`). No real calendar was read or changed during the audit.

Baseline: no tests. Now: 24 tests, of which 16 of the first 20 fail on the code from before the audit.

## Inventory

- One page (`doGet`), access "Only myself", runs as the owner.
- Server functions the page calls: `getAvailableCalendars`, `getSettings`, `saveSettings`,
  `clearDestinationCalendar`. The time trigger calls `syncAllCalendars`.
- Stored: User Properties `SYNC_JOBS_CONFIG`, `SYNC_FREQUENCY`, `SYNC_LAST_RUN` (time, counts and
  up to 10 error messages with calendar IDs, no event contents).
- Outside requests: Vue from unpkg.com (version and hash fixed). Nothing is sent to it.

## Findings

All confirmed. Those marked "test" are reproduced in `tests/sync.test.js`.

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| 1 | High | Private mode copied the title, description and location, although it promised only a busy block | Fixed, test |
| 2 | High | Private events were copied with all details and normal visibility | Fixed, test |
| 3 | High | "Clear Events" deleted every event in the calendar, also ones the sync did not make | Fixed, test |
| 4 | Medium | A copy stayed visible to others when making it private failed | Fixed, test |
| 5 | Medium | The same meeting in two sources was created and deleted again on every run | Fixed, test |
| 6 | Medium | Events with unusual IDs, and all-day events between time zones, were deleted and recreated on every run | Fixed, test |
| 7 | Medium | Two calendars synced both ways got their own events back as copies | Fixed, test |
| 8 | Medium | A calendar could be copied into itself | Fixed, test |
| 9 | Medium | One setup could delete another setup's copies | Fixed, test |
| 10 | Medium | A copy with extra time after it disappeared while that time was running | Fixed, test |
| 11 | Medium | After choosing fewer days, copies further ahead stayed forever | Fixed, test |
| 12 | Medium | One event that failed stopped the rest of its calendar | Fixed, test |
| 13 | Medium | Errors were only in Google's log; an unavailable source silently stopped all cleanup | Fixed, test; shown on the page |
| 14 | Medium | The page loaded a changeable script (Tailwind) with access to the calendar functions | Fixed: own styles, Vue pinned by hash |
| 15 | Medium | The page stayed on "Loading" after an error, did not fit a phone and had unlabelled fields | Fixed |
| 16 | Low | Other websites could show the page in a frame | Fixed |
| 17 | Low | "Strip Attachments" did nothing: attachments are never copied | Removed |
| 18 | Low | Declined invitations were copied | Fixed, test: new option, on for newly added sources |
| 19 | Low | Going back to "Calendar color" does not reset the color of existing copies | Won't fix: it can't be told apart from a color set by hand |
| 20 | Low | Settings are limited to 9 KB by Google, roughly 20 source calendars | Open |

An independent review of the first version of these fixes found that an event deleted in a two-way
sync could come back as a "Busy" block, and that all-day events were still copied again around
midnight between time zones. Both are fixed, with tests.

**Copies from before this version**: the sync only rewrites copies from now on. Past copies made in
the old Private mode keep their details until "Remove synced events" is used once.

## Sound

Overlapping runs (lock), nothing removed when a source can't be read, no HTML from calendars on
the page (Vue escapes it), access limited to the owner, no secrets or personal settings in the
repository.
