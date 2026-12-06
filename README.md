# google-calendar-sync

Google Apps Script that copies events from one or more source calendars into a
destination calendar, with a small settings page (web app) to choose what is copied.

## What it does

- **Several setups**: each destination calendar has its own list of source calendars.
- **Sync mode per source**: *Full* (copy everything), *Private (Lock)* (only "busy"
  blocks, no details) or *Custom Mask* (prefix or replace the title, strip
  description, location or attachments).
- **Per source**: event color, availability (busy/free) and privacy overrides,
  ignore "free" events, and buffer time before/after timed events.
- **Automatic runs**: every 15 or 30 minutes, every hour or once a day.
- Events that disappear from a source are removed from the destination. When a
  source can't be read, nothing is removed, so a temporary error never wipes events.
- A lock makes sure two runs never overlap (no duplicate events).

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
| `src/Index.html` | Settings page (Vue + Tailwind from a CDN) |
| `src/appsscript.json` | Apps Script manifest (time zone, web app access) |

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
   **Save Settings**. The first save asks for calendar permissions and runs a sync.

## Note

**Clear Events** deletes *every* event in that destination calendar, also events
the sync didn't create. Use a separate calendar as destination.
