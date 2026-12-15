'use strict';

const SCOPES = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events';
const API = 'https://www.googleapis.com/calendar/v3';
const $ = (id) => document.getElementById(id);

const defaults = { clientId: '', tag: 'countdown', calendars: {}, maxPast: '', maxFuture: 730 };
let settings = { ...defaults, ...JSON.parse(localStorage.getItem('cd.settings') || '{}') };
let token = null; // { value, expires }
let tokenClient = null;
let calendars = [];
let events = [];

const saveSettings = () => localStorage.setItem('cd.settings', JSON.stringify(settings));

// ---------- auth ----------
window.gisReady = initAuth;
function initAuth() {
  if (!window.google || !settings.clientId) return;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: settings.clientId,
    scope: SCOPES,
    callback: (resp) => {
      if (resp.error) { setStatus('Sign-in failed: ' + resp.error); return; }
      token = { value: resp.access_token, expires: Date.now() + (resp.expires_in - 60) * 1000 };
      sessionStorage.setItem('cd.token', JSON.stringify(token));
      localStorage.setItem('cd.signedIn', '1');
      onSignedIn();
    },
  });
  const saved = JSON.parse(sessionStorage.getItem('cd.token') || 'null');
  if (saved && saved.expires > Date.now()) { token = saved; onSignedIn(); }
  else if (localStorage.getItem('cd.signedIn')) tokenClient.requestAccessToken({ prompt: '' });
}

function onSignedIn() {
  $('signin').hidden = true; $('signout').hidden = false; $('refresh').hidden = false;
  load();
}

$('signin').onclick = () => {
  if (!settings.clientId) { openSettings(); return; }
  if (!tokenClient) initAuth();
  tokenClient.requestAccessToken({ prompt: 'consent' });
};
$('signout').onclick = () => {
  if (token) google.accounts.oauth2.revoke(token.value);
  token = null; events = [];
  sessionStorage.removeItem('cd.token'); localStorage.removeItem('cd.signedIn');
  $('signin').hidden = false; $('signout').hidden = true; $('refresh').hidden = true;
  render();
};
$('refresh').onclick = load;

async function api(path, opts = {}) {
  if (!token || token.expires < Date.now()) throw new Error('Session expired — sign in again.');
  const r = await fetch(API + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token.value, 'Content-Type': 'application/json' },
  });
  if (!r.ok) throw new Error(`Google API ${r.status} on ${opts.method || 'GET'} ${path.split('?')[0].replace(/\/calendars\/[^/]+/, '/calendars/…')}: ${(await r.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
  return r.json();
}

// ---------- data ----------
const tagRegex = () => new RegExp('(^|\\s)#' + settings.tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');

async function loadCalendars() {
  const data = await api('/users/me/calendarList?minAccessRole=reader');
  calendars = data.items;
  // First run: auto-select a calendar called "Countdown"
  if (!Object.keys(settings.calendars).length) {
    for (const c of calendars) if (/^countdown$/i.test(c.summary)) settings.calendars[c.id] = 'all';
    for (const c of calendars) if (!settings.calendars[c.id]) settings.calendars[c.id] = c.primary ? 'tag' : 'off';
    saveSettings();
  }
}

async function load() {
  try {
    setStatus('Loading…');
    if (!calendars.length) await loadCalendars();
    const now = Date.now();
    const timeMin = new Date(now - (settings.maxPast === '' ? 3650 : settings.maxPast) * 864e5).toISOString();
    const timeMax = new Date(now + (settings.maxFuture || 730) * 864e5).toISOString();
    const re = tagRegex();
    const out = [];
    await Promise.all(calendars.map(async (cal) => {
      const mode = settings.calendars[cal.id] || 'off';
      if (mode === 'off') return;
      let pageToken = '';
      do {
        const qs = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', maxResults: '250', timeMin, timeMax });
        if (pageToken) qs.set('pageToken', pageToken);
        const data = await api(`/calendars/${encodeURIComponent(cal.id)}/events?${qs}`);
        for (const ev of data.items || []) {
          if (ev.status === 'cancelled') continue;
          const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
          const tagged = priv.cdTracked === '1' || re.test(ev.summary || '') || re.test(ev.description || '');
          if (mode === 'tag' && !tagged) continue;
          out.push({ ev, calId: cal.id, calName: cal.summary, priv, style: parseStyle(priv.cdStyle) });
        }
        pageToken = data.nextPageToken || '';
      } while (pageToken);
    }));
    // Styles are saved on the recurring master; instances don't carry them.
    const keys = [...new Set(out.filter((i) => i.ev.recurringEventId).map((i) => i.calId + '|' + i.ev.recurringEventId))];
    const masters = new Map();
    await Promise.all(keys.map(async (key) => {
      const [calId, id] = key.split('|');
      try {
        const m = await api(`/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}`);
        masters.set(key, (m.extendedProperties && m.extendedProperties.private) || {});
      } catch { masters.set(key, {}); }
    }));
    for (const i of out) {
      const mp = i.ev.recurringEventId && masters.get(i.calId + '|' + i.ev.recurringEventId);
      if (mp) { i.priv = { ...i.priv, ...mp }; i.style = parseStyle(i.priv.cdStyle); }
    }
    events = collapseRecurring(out);
    setStatus('');
    render();
  } catch (e) { setStatus(e.message); }
}

function parseStyle(s) { try { return s ? JSON.parse(s) : {}; } catch { return {}; } }

// Recurring series show only their nearest instance to now.
function collapseRecurring(list) {
  const best = new Map(); const rest = [];
  for (const item of list) {
    const key = item.ev.recurringEventId && item.calId + '|' + item.ev.recurringEventId;
    if (!key) { rest.push(item); continue; }
    const cur = best.get(key);
    if (!cur || Math.abs(startMs(item.ev) - Date.now()) < Math.abs(startMs(cur.ev) - Date.now())) best.set(key, item);
  }
  return rest.concat([...best.values()]);
}

// ---------- time ----------
const isAllDay = (ev) => !!ev.start.date;
function startMs(ev) {
  if (isAllDay(ev)) { const [y, m, d] = ev.start.date.split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
  return new Date(ev.start.dateTime).getTime();
}

function dayDiff(ms) { // calendar-day difference between local today and event day
  const a = new Date(); a.setHours(0, 0, 0, 0);
  return Math.round((ms - a.getTime()) / 864e5);
}

function format(item, now) {
  const ms = startMs(item.ev);
  const fmt = item.style.format || 'auto';
  const allDay = isAllDay(item.ev);
  if (!allDay && ms <= now) return { text: 'Started', past: true, today: true };
  if ((allDay && fmt === 'auto') || fmt === 'days') {
    const d = allDay ? dayDiff(ms) : Math.trunc((ms - now) / 864e5);
    const n = Math.abs(d);
    return { text: d === 0 ? 'Today' : `${n} day${n === 1 ? '' : 's'}`, past: d < 0, today: d === 0 };
  }
  let diff = Math.abs(ms - now) / 1000 | 0;
  const d = Math.floor(diff / 86400); diff %= 86400;
  const h = Math.floor(diff / 3600); diff %= 3600;
  const m = Math.floor(diff / 60); const s = diff % 60;
  let text = `${d}d ${h}h ${m}m`;
  if (fmt === 'dhms') text += ` ${s}s`;
  return { text, past: ms < now };
}

// ---------- render ----------
function setStatus(t) { $('status').textContent = t; }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Timed events have no count-up: they disappear once their day has ended.
function expired(item) {
  if (isAllDay(item.ev)) return false;
  const ms = startMs(item.ev);
  const endOfDay = new Date(ms); endOfDay.setHours(24, 0, 0, 0);
  return Date.now() >= endOfDay.getTime();
}

function visible() {
  return events
    .filter((i) => !i.style.hidden && !expired(i))
    .sort((a, b) => {
      const na = startMs(a.ev) >= Date.now(), nb = startMs(b.ev) >= Date.now();
      if (na !== nb) return na ? -1 : 1;
      return na ? startMs(a.ev) - startMs(b.ev) : startMs(b.ev) - startMs(a.ev);
    });
}

function render() {
  const grid = $('grid');
  const list = visible();
  if (!list.length && token) setStatus('No events found. Check Settings (calendars / tag).');
  else if (!token) setStatus(settings.clientId ? 'Sign in to see your countdowns.' : 'Open Settings and enter your Google OAuth client ID.');
  grid.innerHTML = list.map((item, idx) => {
    const st = item.style;
    const when = isAllDay(item.ev) ? item.ev.start.date : new Date(item.ev.start.dateTime).toLocaleString();
    return `<article class="card ${st.size || 'm'}" data-i="${idx}" style="--accent:${esc(st.color || '#4f46e5')}">
      <button class="edit" data-i="${idx}" title="Customize">✎</button>
      <div class="name">${esc(st.emoji ? st.emoji + ' ' : '')}${esc(st.name || item.ev.summary || '(no title)')}</div>
      <div class="when">${esc(when)} · ${esc(item.calName)}</div>
      <div class="big"></div><div class="dir"></div>
    </article>`;
  }).join('');
  grid.onclick = (e) => { const b = e.target.closest('.edit'); if (b) openEditor(visible()[+b.dataset.i]); };
  renderedCount = list.length;
  tick();
}

let renderedCount = 0;
function tick() {
  const now = Date.now();
  const list = visible();
  if (list.length !== renderedCount) { render(); return; }
  document.querySelectorAll('.card').forEach((el) => {
    const item = list[+el.dataset.i]; if (!item) return;
    const f = format(item, now);
    el.classList.toggle('past', f.past); el.classList.toggle('future', !f.past);
    el.querySelector('.big').textContent = f.text;
    el.querySelector('.dir').style.visibility = f.today ? 'hidden' : 'visible';
  });
}
setInterval(tick, 1000);

// ---------- event editor ----------
let editing = null;
function openEditor(item) {
  editing = item;
  const st = item.style;
  $('edTitle').textContent = item.ev.summary || '(no title)';
  $('edName').value = st.name || '';
  $('edEmoji').value = st.emoji || '';
  $('edColor').value = st.color || '#4f46e5';
  $('edFormat').value = st.format || 'auto';
  $('edSize').value = st.size || 'm';
  $('edHidden').checked = !!st.hidden;
  const priv = item.priv || {};
  $('edTracked').checked = priv.cdTracked === '1' || tagRegex().test(item.ev.summary || '') || tagRegex().test(item.ev.description || '');
  $('editor').showModal();
}

async function patchEvent(item, style, tracked) {
  // Recurring instances: store on the series so all instances share the style.
  const id = item.ev.recurringEventId || item.ev.id;
  const priv = { cdStyle: JSON.stringify(style) };
  if (tracked !== undefined) priv.cdTracked = tracked ? '1' : '0';
  const res = await api(`/calendars/${encodeURIComponent(item.calId)}/events/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify({ extendedProperties: { private: priv } }),
  });
  // Apply locally so the change shows immediately, without waiting on a re-fetch that may return stale data.
  const saved = parseStyle(res.extendedProperties && res.extendedProperties.private && res.extendedProperties.private.cdStyle);
  for (const it of events) {
    if (it.calId === item.calId && (it.ev.id === id || it.ev.recurringEventId === id)) {
      it.style = saved;
      it.priv = { ...it.priv, cdStyle: JSON.stringify(saved) };
    }
  }
}

$('edSave').onclick = async (e) => {
  e.preventDefault();
  const style = {
    name: $('edName').value.trim(), emoji: $('edEmoji').value.trim(), color: $('edColor').value,
    format: $('edFormat').value, size: $('edSize').value, hidden: $('edHidden').checked,
  };
  try {
    await patchEvent(editing, style, $('edTracked').checked);
    $('editor').close(); render();
  } catch (err) { setStatus(err.message); $('editor').close(); }
};
$('edReset').onclick = async () => {
  try { await patchEvent(editing, {}, undefined); $('editor').close(); render(); }
  catch (err) { setStatus(err.message); $('editor').close(); }
};
document.querySelector('#editorForm [value=cancel]').onclick = () => $('editor').close();

// ---------- settings ----------
$('settingsBtn').onclick = openSettings;
function openSettings() {
  $('clientId').value = settings.clientId;
  $('tag').value = settings.tag;
  $('maxPast').value = settings.maxPast;
  $('maxFuture').value = settings.maxFuture;
  const list = $('calList');
  if (calendars.length) {
    list.innerHTML = calendars.map((c) => `<div class="cal"><span>${esc(c.summary)}</span>
      <select data-id="${esc(c.id)}">${['off', 'tag', 'all'].map((m) =>
        `<option value="${m}" ${settings.calendars[c.id] === m ? 'selected' : ''}>${{ off: 'Off', tag: 'Tag only', all: 'Show all' }[m]}</option>`).join('')}
      </select></div>`).join('');
  }
  $('settings').showModal();
}
document.querySelector('#settingsForm [value=cancel]').onclick = () => $('settings').close();
$('saveSettings').onclick = (e) => {
  e.preventDefault();
  const newId = $('clientId').value.trim();
  const idChanged = newId !== settings.clientId;
  settings.clientId = newId;
  settings.tag = $('tag').value.trim().replace(/^#/, '') || 'countdown';
  settings.maxPast = $('maxPast').value;
  settings.maxFuture = +$('maxFuture').value || 730;
  document.querySelectorAll('#calList select').forEach((s) => { settings.calendars[s.dataset.id] = s.value; });
  saveSettings();
  $('settings').close();
  if (idChanged) { tokenClient = null; initAuth(); }
  if (token) load(); else render();
};

render();
if (window.google) initAuth();
