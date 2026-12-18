# Countdown Calendar

Static web app that shows countdowns/count-ups for Google Calendar events. No backend; hosted on GitHub Pages.

- All-day events: days until / since.
- Timed events: days / hours / minutes (optionally seconds).
- Source: calendars set to **Show all** (e.g. a calendar named `Countdown`, auto-selected on first run) and/or **Label only** calendars, where events containing `#countdown` (the label is configurable) in the title/description, or ticked "Tracked", are shown.
- Per-event display (name, emoji, color, format, size, hidden) is stored in the event's private `extendedProperties`, so it lives in your calendar.

## Setup

1. In [Google Cloud Console](https://console.cloud.google.com/) create a project and enable the **Google Calendar API**.
2. Configure the OAuth consent screen (add yourself as a test user).
3. Create an **OAuth client ID** of type *Web application*. Add your Pages origin (e.g. `https://sdanley.github.io`) under *Authorized JavaScript origins* (and `http://localhost:8000` for local use).
4. Open the app, go to **Settings → Google connection**, paste the client ID, then sign in.

The client ID is not a secret and is stored only in your browser's localStorage. Scopes requested: `calendar.events` and `calendar.calendarlist.readonly`; plus `contacts.readonly` only if you enable *Include birthdays from Google Contacts* in Settings (also enable the **People API** in your Cloud project). Google's built-in Birthdays calendar isn't available through the Calendar API, so birthdays come from Contacts; they're read-only and their looks are stored in this browser.

## Using it

- **Cards:** click for full details (Markdown descriptions); **✎** edits title, date, description, calendar (changing it moves the event), look, and can delete. Keyboard: Tab to a card, Enter opens details, `e` edits, arrow keys move between cards.
- **Pin:** hover or focus a card to reveal 📌; select it (or focus the card and press `p`) to pin it to the top. Milestone cards can be pinned independently.
- **Size:** under **View & more**, **Auto / S / M / L** sets all cards; in Auto each card has a small ⤡ handle (bottom-right) that cycles S → M → L.
- **Search:** the header box filters by title, name, description, location and calendar.
- **Anniversaries:** birthday/yearly all-day events show next, last and first occurrence, leading with "since" for a configurable number of days.
- **Milestones:** in an anniversary's editor, set *Milestone ages* (e.g. `65, 67`) to add countdown cards for those future birthdays (e.g. retirement). They follow the parent event: editing, hiding or resizing one changes the original.
- **Custom date parts:** in the editor select *Custom date parts*, choose the largest unit, and check the smaller units to include. Omitted units roll into the next shown unit. Months and years require a matching calendar day; all-day dates use local midnight when showing hours or smaller. A milestone can have its own format by editing its card and selecting *Use a separate format*. Events with no explicit choice use the default in Settings; existing explicit choices remain unchanged.
- **Holidays:** the 🎉 picker adds US holidays you're missing.
- **Calendar modes (Settings):** *Off* (not shown), *Label only*, *Show all*, *Hide* (not shown and not offered in the editor). Read-only calendars (e.g. Birthdays) keep looks in this browser only.
- **Default format:** open **Settings → Countdown format** for the same controls as the event editor, with live all-day and timed examples. **Longer countdowns** includes presets such as *Years, months, days* and *Weeks, days*; choose *Custom date parts* for other combinations.
- **Expired sign-in:** **Save** tries to reconnect to the original Google account without asking for consent again. Google may still open a sign-in window. If the browser blocks it or you close it, your draft stays open; allow the popup if needed and choose **Save** again.
- **Export / Import:** Settings → Backup saves preferences as JSON; tick *Include card data* to include display choices for currently loaded events. Sign in and load matching events before importing card data. Calendar event content and unloaded event styles are not backed up, and offline-storage consent stays on this device. Backups can contain calendar IDs and card titles; keep them private.
- Layout adapts to phones (single column, full-width search and dialogs).

- **Hide:** the 🙈 button on a card (or `h` with the card focused) hides it, with an Undo toast. **Show hidden** under **View & more** reveals hidden cards (dimmed) so you can 👁 unhide them.
- **Offline:** the app shell is cached. To save event and contact details for offline viewing, opt in under Settings; anyone using the browser can read this data. Choose **Open saved offline cards** and confirm the account when signed out. Disabling the option clears the saved offline cards on this device. Sign in to refresh or edit. Existing unscoped card settings can be imported for the signed-in account after confirmation.
- **Unavailable series:** if Google cannot provide a recurring event's series, other cards still load and a warning identifies the calendar. The incomplete result does not replace saved offline cards; refresh to retry.

## Code layout / tests

`dates.js` (date + anniversary logic), `markdown.js`, `scene.js` (card looks), `app.js` (UI, Google API, editor). Unit tests: `npm test` (Node 18+, no dependencies).

Optional mocked browser checks: `python3 test/browser.py` with Python Playwright and Chrome installed (`CHROME` can point to the browser executable).

## Local

`python3 -m http.server 8000`
