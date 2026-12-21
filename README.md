# google-calendar-sync

Google Apps Script that copies events from one or more source calendars into a
destination calendar, with a small settings page (web app) to choose what is copied.

## What it does

- **Several setups**: each destination calendar has its own list of source calendars.
- **Sync mode per source**: *Everything* (title, description and location), *Only busy*
  (a private event called "Busy", no details) or *Custom* (change the title, leave
  out the description or location). Guests and attachments are never copied.
- **Per source**: event color, availability (busy/free) and privacy overrides,
  skip free events and declined invitations, and extra time before/after timed events.
- **Private events stay private** in the destination, unless you choose *Always public*.
- **Automatic runs**: every 15 or 30 minutes, every hour or once a day.
- Events that disappear from a source are removed from the destination. When a
  source can't be read, nothing is removed, so a temporary error never wipes events.
- A lock makes sure two runs never overlap (no duplicate events).
- The same meeting in two source calendars is copied once, and calendars can be synced
  both ways: an event's copy is never sent back to the calendar it came from.
- The settings page shows when the last sync ran and what went wrong.

The sync recognises its copies by the first line of their description
(`Sync-12345: …`). Leave that line in place.

## Where the settings live

Nothing personal is stored in this repository. The settings you make on the
settings page (calendar IDs, setups, frequency) are saved in the script's
**User Properties** in your own Google account, and the time trigger is created
by the script when you save. Your script ID goes in `.clasp.json`, which is not
committed.

## Files

| File | What it is |
| --- | --- |
| `src/Code.js` | Sync engine and server functions |
| `src/Index.html` | Settings page (Vue from a CDN, checked with an integrity hash) |
| `src/appsscript.json` | Apps Script manifest (time zone, web app access) |
| `tests/` | Tests of the sync engine against a stand-in for Google Calendar: `node --test tests/*.test.js` |
| `docs/audit/` | Report of the December 2026 audit |

## Install

1. Install [clasp](https://github.com/google/clasp) and sign in:
   ```
   npm install -g @google/clasp
   clasp login
   ```
2. Create a new Apps Script project, or use an existing one, and copy
   `.clasp.json.example` to `.clasp.json` with your script ID.
   ```
   cp .clasp.json.example .clasp.json
   clasp push
   ```
   Without clasp: create a project at [script.google.com](https://script.google.com)
   and paste the three files in by hand (`Code.gs`, `Index.html`, and the manifest
   via *Project settings → Show "appsscript.json"*).
3. *Deploy → New deployment → Web app*, run as yourself, access "Only myself".
4. Open the web app URL, add a destination, switch on sources and press
   **Save and sync**. The first save asks for calendar permissions and runs a sync.

## Removing copies

**Remove synced events** deletes the copies that setups made in that destination
calendar. Your own events in it stay.
