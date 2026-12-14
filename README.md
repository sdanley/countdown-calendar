# Countdown Calendar

Static web app that shows countdowns/count-ups for Google Calendar events. No backend; hosted on GitHub Pages.

- All-day events: days until / since.
- Timed events: days / hours / minutes (optionally seconds).
- Source: calendars set to **Show all** (e.g. a calendar named `Countdown`, auto-selected on first run) and/or **Tag only** calendars, where events containing `#countdown` (configurable) in the title/description, or ticked "Tracked", are shown.
- Per-event display (name, emoji, color, format, size, hidden) is stored in the event's private `extendedProperties`, so it lives in your calendar.

## Setup

1. In [Google Cloud Console](https://console.cloud.google.com/) create a project and enable the **Google Calendar API**.
2. Configure the OAuth consent screen (add yourself as a test user).
3. Create an **OAuth client ID** of type *Web application*. Add your Pages origin (e.g. `https://sdanley.github.io`) under *Authorized JavaScript origins* (and `http://localhost:8000` for local use).
4. Open the app, go to **Settings**, paste the client ID, then sign in.

The client ID is not a secret and is stored only in your browser's localStorage. Scopes requested: `calendar.events` and `calendar.calendarlist.readonly`.

## Local

`python3 -m http.server 8000`
