'use strict';

const BASE_SCOPES = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events';
const CONTACTS_SCOPE = 'https://www.googleapis.com/auth/contacts.readonly';
const PEOPLE = 'https://people.googleapis.com/v1';
const API = 'https://www.googleapis.com/calendar/v3';
import {
  isAllDay, startMs, dayDiff, parseDate, originOf, autoAnniv, effAnniv, isAnniv, hasRealYear,
  nextAnniv, expired, sortInfo, pad, ymd, DATE_UNITS, format as formatItem,
} from './dates.js';
import { esc, markdown } from './markdown.js';
const format = (item, now) => {
  const style = item.style;
  const effective = !style.dateParts && style.format === undefined
    ? { ...style, ...(settings.defaultFormat || { format: 'auto' }) }
    : style;
  return formatItem({ ...item, style: effective }, now, settings.sinceWindow ?? 14);
};
const $ = (id) => document.getElementById(id);

const defaults = { clientId: '', tag: 'countdown', calendars: {}, maxPast: '', maxFuture: 730, local: {}, scenes: true, order: 'soonest', sinceWindow: 14, size: 'auto', showHidden: false, contacts: false };
let settings = { ...defaults, ...JSON.parse(localStorage.getItem('cd.settings') || '{}') };
settings.local = settings.local || {};
let token = null; // { value, expires }
let tokenClient = null;
let calendars = [];
let events = [];
let activeAccount = null;
let loadGeneration = 0;
const stillPending = [];

const saveSettings = () => localStorage.setItem('cd.settings', JSON.stringify(settings));

// ---------- auth ----------
window.gisReady = initAuth;
const requestedScopes = () => BASE_SCOPES + (settings.contacts ? ' ' + CONTACTS_SCOPE : '');
function accessToken(resp, scopes) {
  if (resp.error) throw new Error(resp.error);
  if (resp.scope && scopes.split(' ').some((scope) => !resp.scope.split(' ').includes(scope))) {
    throw new Error('Google did not grant all requested permissions.');
  }
  return { value: resp.access_token, expires: Date.now() + (resp.expires_in - 60) * 1000 };
}
function rememberToken(next) {
  token = next;
  sessionStorage.setItem('cd.token', JSON.stringify(token));
  localStorage.setItem('cd.signedIn', '1');
}
function initAuth() {
  if (!window.google || !settings.clientId) return;
  const scope = requestedScopes();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: settings.clientId,
    scope,
    callback: (resp) => {
      try { rememberToken(accessToken(resp, scope)); }
      catch (err) { setStatus('Sign-in failed: ' + err.message); return; }
      onSignedIn();
    },
    error_callback: (error) => setStatus('Google sign-in failed: ' + (error.message || error.type || 'Please try again.')),
  });
  const saved = JSON.parse(sessionStorage.getItem('cd.token') || 'null');
  if (saved && saved.expires > Date.now()) { token = saved; onSignedIn(); }
  else if (saved) sessionStorage.removeItem('cd.token');
}

function onSignedIn() {
  ++loadGeneration;
  activeAccount = null; calendars = []; events = []; pendingAdds.length = 0; stillPending.length = 0;
  setStatus('Loading…'); render();
  showSignedInControls();
  load();
}

function showSignedInControls() {
  updateOfflineButton();
  $('signin').hidden = true; $('signout').hidden = false; $('refresh').hidden = false; $('addBtn').hidden = false; $('holBtn').hidden = false;
}

$('signin').onclick = () => {
  if (!settings.clientId) { openSettings(); return; }
  if (!tokenClient) initAuth();
  if (!tokenClient) { setStatus('Google sign-in is unavailable. Check your connection and try again.'); return; }
  tokenClient.requestAccessToken({ prompt: 'consent' });
};
$('signout').onclick = () => {
  ++loadGeneration;
  if (token) google.accounts.oauth2.revoke(token.value);
  token = null; events = []; calendars = []; activeAccount = null; pendingAdds.length = 0; stillPending.length = 0;
  sessionStorage.removeItem('cd.token'); localStorage.removeItem('cd.signedIn');
  updateOfflineButton();
  $('signin').hidden = false; $('signout').hidden = true; $('refresh').hidden = true; $('addBtn').hidden = true; $('holBtn').hidden = true;
  setStatus(''); render();
};
$('refresh').onclick = load;

function expireSession() {
  token = null;
  sessionStorage.removeItem('cd.token');
  $('signin').hidden = false; $('signout').hidden = true; $('refresh').hidden = true; $('addBtn').hidden = true; $('holBtn').hidden = true;
  updateOfflineButton();
}
class AuthorizationExpired extends Error {}
async function request(path, opts, base, credentials) {
  const r = await fetch(base + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + credentials.value, 'Content-Type': 'application/json' },
  });
  if (r.status === 401) throw new AuthorizationExpired('Google authorization expired — sign in again.');
  if (!r.ok) throw new Error(`Google API ${r.status} on ${opts.method || 'GET'} ${path.split('?')[0].replace(/\/calendars\/[^/]+/, '/calendars/…')}: ${(await r.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
  const text = await r.text(); // DELETE returns an empty body
  return text ? JSON.parse(text) : null;
}
async function api(path, opts = {}, base = API) {
  if (!token || token.expires <= Date.now()) { expireSession(); throw new AuthorizationExpired('Session expired — sign in again.'); }
  const credentials = token;
  try { return await request(path, opts, base, credentials); }
  catch (err) {
    if (err instanceof AuthorizationExpired && token === credentials) expireSession();
    throw err;
  }
}

async function reconnectForSave(account) {
  if (!account || !window.google || !settings.clientId) throw new Error('Google sign-in is unavailable. Your changes are still in the editor.');
  const scope = requestedScopes();
  const clientId = settings.clientId;
  const previous = token;
  $('edError').textContent = 'Reconnecting to Google…';
  try {
    const next = await new Promise((resolve, reject) => {
      google.accounts.oauth2.initTokenClient({
        client_id: clientId, scope, hint: account,
        callback: resolve,
        error_callback: (error) => reject(new Error(error.type === 'popup_failed_to_open'
          ? 'Allow Google’s sign-in popup, then choose Save again.' : 'Google sign-in was interrupted. Choose Save to retry.')),
      }).requestAccessToken({ prompt: '' });
    }).then((resp) => accessToken(resp, scope));
    const primary = await request('/users/me/calendarList/primary', {}, API, next);
    if (primary?.id !== account || activeAccount !== account || token !== previous || settings.clientId !== clientId) {
      throw new Error('Reconnect with the Google account that opened this editor.');
    }
    rememberToken(next);
    showSignedInControls();
  } catch (err) {
    throw new Error(`${err.message} Your changes are still in the editor.`);
  }
}

// ---------- data ----------
// Google's Birthdays calendar isn't exposed by the Calendar API, so read birthdays from Contacts instead.
async function loadContactBirthdays() {
  const out = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ personFields: 'names,birthdays', pageSize: '1000' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await api('/people/me/connections?' + q, {}, PEOPLE);
    for (const p of r.connections || []) {
      const b = (p.birthdays || []).find((x) => x.date && x.date.month && x.date.day);
      if (!b) continue;
      const { year, month, day } = b.date;
      const date = `${year || 1604}-${pad(month)}-${pad(day)}`; // 1604 = Google's "no year" placeholder
      const name = (p.names && p.names[0] && p.names[0].displayName) || '(unnamed)';
      const id = p.resourceName;
      const priv = localForAccount()['contacts|' + id] || {};
      out.push({
        ev: { id, summary: `${name}'s birthday`, eventType: 'birthday', start: { date }, end: { date } },
        calId: 'contacts', calName: 'Contacts birthdays', priv, ro: true, masterId: id, style: parseStyle(priv.cdStyle),
        recurrence: ['RRULE:FREQ=YEARLY'], originDate: date, master: null,
      });
    }
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  return out;
}

const writableCal = (c) => !!c && (c.accessRole === 'owner' || c.accessRole === 'writer');
const holidayCal = (c) => /#holiday@group\.v\.calendar\.google\.com$/i.test(c.id);

async function listAll(calId, params) {
  const items = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({ maxResults: '250', ...params });
    if (pageToken) qs.set('pageToken', pageToken);
    const data = await api(`/calendars/${encodeURIComponent(calId)}/events?${qs}`);
    items.push(...(data.items || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

const tagRegex = () => new RegExp('(^|\\s)#' + settings.tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');

async function loadCalendars(generation) {
  const found = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ minAccessRole: 'reader', showHidden: 'true' });
    if (pageToken) query.set('pageToken', pageToken);
    const data = await api('/users/me/calendarList?' + query);
    found.push(...(data.items || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  if (generation !== loadGeneration) return false;
  const primary = found.find((c) => c.primary);
  if (!primary?.id) throw new Error('Unable to identify the primary calendar for this account.');
  calendars = found;
  activeAccount = primary.id;
  settings.localAccounts = settings.localAccounts || {};
  if (Object.keys(settings.local || {}).length) {
    if (confirm(`This browser has older local card settings. Import them for ${activeAccount}? Only accept if they belong to this Google account.`)) {
      settings.localAccounts[activeAccount] = { ...settings.local, ...settings.localAccounts[activeAccount] };
      settings.local = {};
      saveSettings();
    }
  }
  // First run: auto-select a calendar called "Countdown"
  if (!Object.keys(settings.calendars).length) {
    for (const c of calendars) if (/^countdown$/i.test(c.summary)) settings.calendars[c.id] = 'all';
    for (const c of calendars) if (!settings.calendars[c.id]) settings.calendars[c.id] = c.primary ? 'tag' : 'off';
    saveSettings();
  }
  return true;
}

async function load() {
  const generation = ++loadGeneration;
  try {
    setStatus('Loading…');
    if (!calendars.length && !await loadCalendars(generation)) return;
    const now = Date.now();
    const pastDays = settings.maxPast === '' ? 3650 : +settings.maxPast;
    const futureDays = settings.maxFuture || 730;
    const re = tagRegex();
    const out = [];
    const seriesErrors = [];
    await Promise.all(calendars.map(async (cal) => {
      const mode = settings.calendars[cal.id] || 'off';
      const timeMin = new Date(now - (holidayCal(cal) ? Math.min(pastDays, 30) : pastDays) * 864e5).toISOString();
      const timeMax = new Date(now + (holidayCal(cal) ? Math.min(futureDays, 365) : futureDays) * 864e5).toISOString();
      if (mode === 'off' || mode === 'hide') return;
      // Window of expanded instances, plus the unexpanded list for series masters and old one-off events.
      const [inst, base] = await Promise.all([
        listAll(cal.id, { singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax }),
        listAll(cal.id, { singleEvents: 'false', maxResults: '2500' }),
      ]);
      if (generation !== loadGeneration) return;
      const masters = new Map(base.filter((e) => e.id && e.start && e.recurrence && e.status !== 'cancelled').map((e) => [e.id, e]));
      const windowStart = new Date(timeMin).getTime();
      const old = settings.maxPast === '' && !holidayCal(cal) ? base.filter((e) => !e.recurrence && !e.recurringEventId && e.start && startMs(e) < windowStart) : [];
      const have = new Set(inst.map((e) => e.id));
      for (const ev of [...inst, ...old.filter((e) => !have.has(e.id))]) {
        if (ev.status === 'cancelled') continue;
        let master = ev.recurringEventId ? masters.get(ev.recurringEventId) : null;
        if (ev.recurringEventId && !masters.has(ev.recurringEventId)) {
          try {
            master = await api(`/calendars/${encodeURIComponent(cal.id)}/events/${encodeURIComponent(ev.recurringEventId)}`);
            if (!master || master.id !== ev.recurringEventId || !master.start || master.status === 'cancelled') {
              throw new Error('The series is unavailable.');
            }
          } catch (err) {
            if (!token) throw err;
            seriesErrors.push(`${cal.summary}: ${err.message}`);
            master = null;
          }
          if (generation !== loadGeneration) return;
          masters.set(ev.recurringEventId, master);
        }
        if (ev.recurringEventId && !master) continue;
        const m = master || ev;
        const own = (m.extendedProperties && m.extendedProperties.private) || {};
        const ro = !writableCal(cal) || m.eventType === 'birthday';
        const priv = ro ? { ...own, ...(localForAccount()[cal.id + '|' + m.id] || {}) } : own;
        const tagged = priv.cdTracked === '1' || re.test(ev.summary || '') || re.test(ev.description || '');
        if (mode === 'tag' && !tagged) continue;
        out.push({
          ev, calId: cal.id, calName: cal.summary, priv, ro, masterId: m.id, style: parseStyle(priv.cdStyle),
          recurrence: m.recurrence || [], originDate: master && master.start.date,
          master: master && { summary: master.summary, description: master.description, location: master.location, start: master.start, end: master.end },
        });
      }
    }));
    if (generation !== loadGeneration) return;
    let contactError = '';
    if (settings.contacts) {
      try { out.push(...await loadContactBirthdays()); }
      catch (e) { contactError = 'Contact birthdays unavailable: ' + e.message; }
    }
    if (generation !== loadGeneration) return;
    // Locally created events stay until the server list includes them.
    for (const p of pendingAdds.splice(0)) {
      if (out.some((i) => i.ev.id === p.ev.id || i.ev.recurringEventId === p.ev.id)) continue;
      out.push(p); stillPending.push(p);
    }
    pendingAdds.push(...stillPending.splice(0));
    events = collapseRecurring(out);
    setStatus('');
    const cacheError = seriesErrors.length ? '' : saveCache();
    render();
    const seriesWarning = seriesErrors.length
      ? `${seriesErrors.length} recurring ${seriesErrors.length === 1 ? 'series was' : 'series were'} not shown. ${seriesErrors[0]} Refresh to retry.${settings.offlineCache ? ' Saved offline cards were not updated.' : ''}`
      : '';
    if (seriesWarning || contactError || cacheError) setStatus([seriesWarning, contactError, cacheError].filter(Boolean).join(' '));
  } catch (e) {
    if (generation === loadGeneration) setStatus(events.length ? `Refresh failed — showing previously loaded data. (${e.message})` : e.message);
  }
}

function localForAccount() {
  if (!activeAccount) return {};
  settings.localAccounts = settings.localAccounts || {};
  return settings.localAccounts[activeAccount] || {};
}

// Cached cards are opt-in and explicitly selected by account when offline.
function saveCache() {
  if (!settings.offlineCache || !activeAccount || !token) return;
  try {
    const saved = JSON.parse(localStorage.getItem('cd.offline') || '{}');
    saved[activeAccount] = { events, calendars, at: Date.now() };
    localStorage.setItem('cd.offline', JSON.stringify(saved));
    updateOfflineButton();
  } catch (err) {
    const message = 'Could not save offline cards: ' + err.message;
    setStatus(message);
    return message;
  }
}
function savedOfflineCards() {
  try {
    const saved = JSON.parse(localStorage.getItem('cd.offline') || '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid saved data');
    return saved;
  } catch (err) {
    setStatus('Could not read offline cards: ' + err.message);
    return {};
  }
}
function updateOfflineButton() {
  const saved = savedOfflineCards();
  $('offlineView').hidden = !!token || !settings.offlineCache || !Object.keys(saved).length;
}
$('offlineView').onclick = () => {
  const saved = savedOfflineCards();
  const accounts = Object.keys(saved);
  const selected = accounts.length === 1 ? accounts[0] : prompt('Enter the account shown below to open its saved cards:\n' + accounts.join('\n'));
  if (!selected || !saved[selected]) return;
  if (!confirm(`Open offline cards saved for ${selected}? Anyone using this browser can view saved data.`)) return;
  activeAccount = selected;
  events = saved[selected].events || [];
  calendars = saved[selected].calendars || [];
  render();
  setStatus(`Offline cards for ${selected}, saved ${new Date(saved[selected].at).toLocaleString()}. Sign in to refresh.`);
};
function parseStyle(s) { try { return s ? JSON.parse(s) : {}; } catch { return {}; } }

// Recurring series show only their nearest instance to now.
function collapseRecurring(list) {
  const best = new Map(); const rest = [];
  for (const item of list) {
    const series = item.priv && item.priv.cdSeries;
    const key = item.ev.recurringEventId ? item.calId + '|' + item.ev.recurringEventId : series && item.calId + '|s:' + series;
    if (!key) { rest.push(item); continue; }
    const cur = best.get(key);
    if (!cur || Math.abs(startMs(item.ev) - Date.now()) < Math.abs(startMs(cur.ev) - Date.now())) best.set(key, item);
  }
  return rest.concat([...best.values()]);
}

// ---------- time ----------
// ---------- generated scene backgrounds ----------
const SERIES_MONTH = { easter: 4 };
const sceneCache = new Map();
// Repeating events use the series master (never the occurrence) so the look is stable across repeats.
function sceneInput(item) {
  const series = item.priv && item.priv.cdSeries;
  const seedText = item.style.sceneSeed || '';
  if (series && !item.master) return { key: `series|${series}|${seedText}`, month: SERIES_MONTH[series] || 6, hour: null };
  const src = item.master || { summary: item.ev.summary, description: item.ev.description, location: item.ev.location, start: item.ev.start };
  const date = src.start.date || (src.start.dateTime || '').slice(0, 10);
  const hour = src.start.dateTime ? new Date(src.start.dateTime).getHours() : null;
  return {
    key: [src.summary || '', src.description || '', date, src.location || '', seedText].join('|'),
    month: +date.slice(5, 7) || 6, hour,
  };
}
function lookFor(item) {
  const { key, month, hour } = sceneInput(item);
  const kind = ['scene', 'pattern', 'gradient'].includes(item.style.look) ? item.style.look : undefined;
  const ck = `${key}#${month}#${hour}#${kind}`;
  if (!sceneCache.has(ck)) sceneCache.set(ck, Scene.look(key, { month, hour, kind }));
  return sceneCache.get(ck);
}
const lookOff = (item) => settings.scenes === false || item.style.look === 'none' || item.style.scene === false;

// ---------- markdown (descriptions) ----------
// ---------- event details ----------
let detailItem = null;
function originLabel(item) {
  const o = parseDate(originOf(item));
  return hasRealYear(originOf(item)) ? originOf(item) : new Date(2000, o.m - 1, o.d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function openDetail(item) {
  detailItem = item;
  const ev = item.ev, src = item.master || ev, st = item.style;
  $('detTitle').textContent = (st.emoji ? st.emoji + ' ' : '') + (st.name || ev.summary || '(no title)');
  const when = isAllDay(ev) ? (isAnniv(item) ? originLabel(item) : ev.start.date) : new Date(ev.start.dateTime).toLocaleString();
  const rows = [['When', when], ['Calendar', item.calName]];
  if (item.recurrence.length) rows.push(['Repeats', item.recurrence.join(', ').replace(/^RRULE:/, '')]);
  if (src.location || ev.location) rows.push(['Where', src.location || ev.location]);
  const f = format(item, Date.now());
  rows.unshift(['Countdown', [f.text, f.sub].filter(Boolean).join(' — ').replace(/\n/g, ' · ')]);
  $('detMeta').innerHTML = rows.map(([k, v]) => `<div><b>${esc(k)}</b> ${esc(v)}</div>`).join('');
  const desc = ev.description || src.description || '';
  $('detBody').innerHTML = desc ? markdown(desc) : '<em>No description.</em>';
  $('detLink').hidden = !ev.htmlLink;
  if (ev.htmlLink) $('detLink').href = ev.htmlLink;
  $('detail').showModal();
}
$('detClose').onclick = () => $('detail').close();
$('detEdit').onclick = () => { $('detail').close(); openEditor(detailItem); };

// ---------- render ----------
function setStatus(t) { $('status').textContent = t; }

// Timed events have no count-up: they disappear once their day has ended.
let searchText = '';
function matchesSearch(i) {
  if (!searchText) return true;
  const src = i.master || i.ev;
  const hay = [i.style.name, i.ev.summary, src.description, src.location, i.calName].join(' ').toLowerCase();
  return searchText.split(/\s+/).every((w) => hay.includes(w));
}
$('search').oninput = (e) => { searchText = e.target.value.trim().toLowerCase(); render(); };

// "Milestone ages" on an anniversary (e.g. 65, 67) add upcoming countdown cards for those birthdays.
function withMilestones(list) {
  const out = [];
  for (const it of list) {
    out.push(it);
    const ages = String(it.style.milestones || '').split(/[\s,]+/).map(Number).filter((n) => n > 0);
    if (!ages.length || !isAnniv(it) || !hasRealYear(originOf(it))) continue;
    const o = parseDate(originOf(it));
    for (const age of ages) {
      const y = o.y + age;
      const d = o.m === 2 && o.d === 29 && !((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 28 : o.d;
      const date = `${y}-${pad(o.m)}-${pad(d)}`;
      if (startMs({ start: { date } }) < new Date().setHours(0, 0, 0, 0)) continue;
      const base = it.style.name || it.ev.summary || '';
      out.push({
        ...it, parent: it, milestoneAge: age, ev: { ...it.ev, id: `${it.ev.id}#m${age}`, start: { date }, end: { date }, eventType: 'default' },
        style: { ...it.style, ...(it.style.milestoneFormats?.[age] || {}), ...(it.style.milestoneFormats?.[age]?.useDefault ? { format: undefined, dateParts: undefined } : { dateParts: it.style.milestoneFormats?.[age] ? it.style.milestoneFormats[age].dateParts : it.style.dateParts }), name: `${base} · age ${age}`, anniv: false, milestones: undefined },
        recurrence: [], originDate: null, master: null,
      });
    }
  }
  return out;
}
const real = (i) => i.parent || i;

function visible() {
  return withMilestones(events)
    .filter((i) => (settings.showHidden || !i.style.hidden) && !expired(i) && matchesSearch(i))
    .sort((a, b) => {
      const pinnedA = a.milestoneAge ? !!a.style.milestonePinned?.[a.milestoneAge] : !!a.style.pinned;
      const pinnedB = b.milestoneAge ? !!b.style.milestonePinned?.[b.milestoneAge] : !!b.style.pinned;
      if (pinnedA !== pinnedB) return pinnedA ? -1 : 1;
      const A = sortInfo(a), B = sortInfo(b);
      if (settings.order === 'date') return A.ms - B.ms;
      if (A.upcoming !== B.upcoming) return A.upcoming ? -1 : 1;
      return A.upcoming ? A.ms - B.ms : B.ms - A.ms;
    });
}

const sizeOf = (st) => (settings.size !== 'auto' && settings.size) || st.size || 'm';
function markSizes() {
  for (const b of $('sizes').children) {
    const selected = b.dataset.s === (settings.size || 'auto');
    b.classList.toggle('on', selected);
    b.setAttribute('aria-pressed', String(selected));
  }
}
$('sizes').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  settings.size = b.dataset.s; saveSettings(); markSizes(); render();
};
markSizes();

let toastTimer;
const pendingMetadata = new Set();
async function saveCardStyle(item, style) {
  const key = item.calId + '|' + item.masterId;
  if (pendingMetadata.has(key)) throw new Error('A change to this event is already saving. Please try again.');
  pendingMetadata.add(key);
  const priv = { ...(item.priv || {}), cdStyle: JSON.stringify(style) };
  try {
    await writeMeta(item, priv);
    item.style = style;
    item.priv = priv;
    saveCache();
    render();
  } finally { pendingMetadata.delete(key); }
}
function toast(text, undo) {
  const t = $('toast');
  t.innerHTML = `<span>${esc(text)}</span>${undo ? '<button type="button">Undo</button>' : ''}`;
  t.hidden = false;
  if (undo) t.querySelector('button').onclick = () => { t.hidden = true; undo(); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
}
async function setHidden(item, hidden) {
  item = real(item);
  const prev = !!item.style.hidden;
  const apply = async (h) => {
    try { await saveCardStyle(item, { ...item.style, hidden: h }); return true; }
    catch (err) { setStatus('Could not save visibility: ' + err.message); return false; }
  };
  if (await apply(hidden) && hidden) toast('Card hidden', () => apply(prev));
}
$('showHidden').checked = !!settings.showHidden;
$('showHidden').onchange = (e) => { settings.showHidden = e.target.checked; saveSettings(); render(); };

async function setPinned(view, pinned) {
  const age = view.milestoneAge;
  const item = real(view);
  let style;
  if (age) {
    const milestonePinned = { ...(item.style.milestonePinned || {}) };
    if (pinned) milestonePinned[age] = true;
    else delete milestonePinned[age];
    style = { ...item.style, milestonePinned };
  } else style = { ...item.style, pinned: pinned || undefined };
  try { await saveCardStyle(item, style); }
  catch (err) { setStatus('Could not save pin: ' + err.message); }
}
async function cycleSize(item) {
  item = real(item);
  const next = { s: 'm', m: 'l', l: 's' }[item.style.size || 'm'];
  try { await saveCardStyle(item, { ...item.style, size: next }); }
  catch (err) { setStatus('Could not save size: ' + err.message); }
}

const cardKey = (item) => JSON.stringify([item.calId, item.masterId, item.milestoneAge ?? null, item.ev.id]);
let renderedKeys = [];
function render() {
  const grid = $('grid');
  const focused = document.activeElement?.closest('.card');
  const focusedKey = focused && renderedKeys[+focused.dataset.i];
  const focusedAction = focused && [...document.activeElement.classList].find((c) => ['card-main', 'hide', 'pin', 'edit', 'grab'].includes(c));
  const focusedIndex = focused ? +focused.dataset.i : -1;
  const list = visible();
  if (!list.length && !$('status').textContent) {
    setStatus(token ? 'No events found. Check Settings (calendars / label).' : settings.clientId ? 'Sign in to see your countdowns.' : 'Open Settings and enter your Google OAuth client ID.');
  }
  grid.innerHTML = list.map((item, idx) => {
    const st = item.style;
    const title = st.name || item.ev.summary || 'event';
    const pinned = item.milestoneAge ? st.milestonePinned?.[item.milestoneAge] : st.pinned;
    // Anniversaries show their original date, not the nearest repeat.
    const when = isAllDay(item.ev) ? (isAnniv(item) ? originLabel(item) : item.ev.start.date) : new Date(item.ev.start.dateTime).toLocaleString();
    return `<article class="card ${sizeOf(st)}${st.hidden ? ' is-hidden' : ''}" data-i="${idx}" style="--accent:${esc(st.color || '#4f46e5')}">
      <div class="scene"></div>
      <button class="card-main" aria-label="Open details for ${esc(title)}" aria-describedby="count-${idx} direction-${idx} next-${idx}">
        <span class="name">${esc(st.emoji ? st.emoji + ' ' : '')}${esc(st.name || item.ev.summary || '(no title)')}</span>
        <span class="when">${esc(when)} · ${esc(item.calName)}</span>
        <span class="big" id="count-${idx}"></span><span class="dir" id="direction-${idx}"></span><span class="next" id="next-${idx}"></span>
      </button>
      <button class="hide" data-i="${idx}" title="${st.hidden ? 'Unhide' : 'Hide'} (h)" aria-label="${st.hidden ? 'Unhide' : 'Hide'} ${esc(title)}">${st.hidden ? '👁' : '🙈'}</button>
      <button class="pin${pinned ? ' on' : ''}" data-i="${idx}" title="${pinned ? 'Unpin from top' : 'Pin to top'} (p)" aria-label="${pinned ? 'Unpin' : 'Pin'} ${esc(title)}">📌</button>
      <button class="edit" data-i="${idx}" title="Customize" aria-label="Customize ${esc(title)}">✎</button>
      ${settings.size === 'auto' ? `<button class="grab" data-i="${idx}" title="Resize card (S → M → L)" aria-label="Resize ${esc(title)}">⤡</button>` : ''}
    </article>`;
  }).join('');
  grid.onclick = (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const item = list[+card.dataset.i];
    if (e.target.closest('.edit')) openEditor(item);
    else if (e.target.closest('.pin')) setPinned(item, !(item.milestoneAge ? item.style.milestonePinned?.[item.milestoneAge] : item.style.pinned));
    else if (e.target.closest('.hide')) setHidden(item, !item.style.hidden);
    else if (e.target.closest('.grab')) cycleSize(item);
    else openDetail(item);
  };
  grid.onkeydown = (e) => {
    const card = e.target.closest('.card');
    if (!card || !e.target.classList.contains('card-main')) return;
    const item = list[+card.dataset.i];
    if (e.key === 'e') openEditor(item);
    else if (e.key === 'p') setPinned(item, !(item.milestoneAge ? item.style.milestonePinned?.[item.milestoneAge] : item.style.pinned));
    else if (e.key === 'h') setHidden(item, !item.style.hidden);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); (card.nextElementSibling || card).querySelector('.card-main').focus(); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); (card.previousElementSibling || card).querySelector('.card-main').focus(); }
  };
  grid.querySelectorAll('.card').forEach((el) => {
    const item = list[+el.dataset.i];
    const sc = el.querySelector('.scene');
    if (lookOff(item)) { sc.remove(); return; }
    const lk = lookFor(item);
    Object.assign(sc.style, { backgroundColor: lk.bgColor, backgroundImage: lk.image, backgroundSize: lk.size, backgroundRepeat: lk.repeat });
    if (!item.style.color) el.style.setProperty('--accent', lk.accent);
    el.style.setProperty('--bw', lk.borderWidth + 'px');
    el.style.setProperty('--edge', lk.edge);
    el.style.setProperty('--bs', lk.edgeStyle);
    el.style.setProperty('--ew', (lk.edgeStyle === 'double' ? 3 : 1) + 'px');
    el.style.borderRadius = lk.radius + 'px';
  });
  renderedKeys = list.map(cardKey);
  tick();
  if (focused && list.length) {
    const index = renderedKeys.indexOf(focusedKey);
    const target = grid.children[index < 0 ? Math.min(focusedIndex, list.length - 1) : index];
    (target?.querySelector(`.${focusedAction}`) || target?.querySelector('.card-main'))?.focus();
  }
}

function tick() {
  const now = Date.now();
  const list = visible();
  if (list.length !== renderedKeys.length || list.some((item, index) => cardKey(item) !== renderedKeys[index])) { render(); return; }
  document.querySelectorAll('.card').forEach((el) => {
    const item = list[+el.dataset.i]; if (!item) return;
    const f = format(item, now);
    el.classList.toggle('past', f.past); el.classList.toggle('future', !f.past);
    el.querySelector('.big').textContent = f.text;
    el.querySelector('.next').textContent = f.sub || '';
    el.querySelector('.dir').textContent = f.today ? '' : f.past ? 'since' : 'until';
  });
}
setInterval(tick, 1000);

// ---------- event editor ----------
let editing = null; // null while adding a new event
let editingView = null;
let editingAccount = null;
let editorSaving = false;
let draftParts = null;
let defaultDraftParts = null;
const pendingAdds = [];
const writable = () => calendars.filter((c) => writableCal(c) && settings.calendars[c.id] !== 'hide');

const defaultParts = () => ({ cornerstone: 'days', units: ['days', 'hours', 'minutes'] });
const FORMAT_PRESETS = new Map([
  ['ymd', ['years', 'months', 'days']],
  ['ymwd', ['years', 'months', 'weeks', 'days']],
  ['ym', ['years', 'months']],
  ['md', ['months', 'days']],
  ['wd', ['weeks', 'days']],
]);
function formatOption(style, fallback) {
  if (style.dateParts) return FORMAT_PRESETS.has(style.format) ? style.format : 'parts';
  return style.format ?? fallback;
}
function drawUnits(container, draft) {
  const first = DATE_UNITS.indexOf(draft.cornerstone);
  container.innerHTML = DATE_UNITS.slice(first + 1).map((u) =>
    `<label class="unit-option"><input type="checkbox" value="${u}" ${draft.units.includes(u) ? 'checked' : ''}> ${u}</label>`).join('');
}
function formatChoice(select, draft) {
  const format = select.value;
  const units = FORMAT_PRESETS.get(format);
  if (units) return { format, dateParts: { cornerstone: units[0], units: [...units] } };
  if (format === 'parts') return { format, dateParts: { cornerstone: draft.cornerstone, units: [...draft.units] } };
  return { format };
}
function bindFormatControls(prefix, getDraft, update) {
  const largest = $(prefix + 'Cornerstone'), units = $(prefix + 'UnitButtons');
  const presets = document.createElement('optgroup');
  presets.label = 'Longer countdowns';
  for (const [value, parts] of FORMAT_PRESETS) {
    const label = parts.join(', ');
    presets.append(new Option(label[0].toUpperCase() + label.slice(1), value));
  }
  $(prefix + 'Format').querySelector('[value="parts"]').before(presets);
  largest.innerHTML = DATE_UNITS.map((unit) => `<option value="${unit}">${unit}</option>`).join('');
  largest.onchange = () => { getDraft().cornerstone = largest.value; update(); };
  units.onchange = ({ target }) => {
    const draft = getDraft(), unit = target.value;
    draft.units = target.checked ? [...new Set([...draft.units, unit])] : draft.units.filter((u) => u !== unit);
    update();
    units.querySelector(`input[value="${unit}"]`)?.focus();
  };
}
const previewText = (result) => [result.text, result.today ? '' : result.past ? 'since' : 'until', result.sub].filter(Boolean).join(' · ');
function updatePartsEditor() {
  const separate = !editingView?.parent || $('edMilestoneFormat').checked;
  $('edFormat').disabled = !separate;
  $('edParts').hidden = !separate || $('edFormat').value !== 'parts';
  $('edCornerstone').value = draftParts.cornerstone;
  drawUnits($('edUnitButtons'), draftParts);
  if (!$('edDate').value || !$('edDate').validity.valid || !$('edTime').validity.valid) { $('edPartsPreview').textContent = 'Choose a valid date and time to preview.'; return; }
  let previewItem = editingView || { ev: { start: { date: $('edDate').value }, summary: '' }, style: {}, recurrence: [] };
  if (previewItem.parent) {
    const origin = parseDate($('edDate').value);
    const year = origin.y + previewItem.milestoneAge;
    const day = origin.m === 2 && origin.d === 29 && new Date(year, 1, 29).getMonth() !== 1 ? 28 : origin.d;
    previewItem = { ...previewItem, ev: { ...previewItem.ev, start: { date: `${year}-${pad(origin.m)}-${pad(day)}` } } };
  } else {
    const date = $('edDate').value, time = $('edTime').value;
    const datetime = time && new Date(`${date}T${time}`);
    if (datetime && !Number.isFinite(datetime.getTime())) { $('edPartsPreview').textContent = 'Choose a valid date and time to preview.'; return; }
    const start = time ? { dateTime: datetime.toISOString() } : { date };
    previewItem = { ...previewItem, ev: { ...previewItem.ev, start }, originDate: time ? null : date };
  }
  const style = { ...(!separate ? editing.style : previewItem.style) };
  style.anniv = previewItem.parent ? false : $('edAnniv').checked;
  if (!previewItem.parent) {
    if ($('edWindow').value === '') delete style.window;
    else style.window = Math.max(0, +$('edWindow').value);
  }
  if (separate) {
    const choice = formatChoice($('edFormat'), draftParts);
    delete style.format;
    delete style.dateParts;
    if (choice.format !== 'inherit') Object.assign(style, choice);
  }
  const preview = { ...previewItem, style };
  const result = format(preview, Date.now());
  $('edPartsPreview').textContent = 'Preview: ' + previewText(result);
}

bindFormatControls('ed', () => draftParts, updatePartsEditor);
$('edFormat').onchange = () => { if (!draftParts) draftParts = defaultParts(); updatePartsEditor(); };
$('edMilestoneFormat').onchange = updatePartsEditor;
$('edDate').addEventListener('change', updatePartsEditor);
$('edTime').addEventListener('change', updatePartsEditor);
$('edDate').addEventListener('input', updatePartsEditor);
$('edTime').addEventListener('input', updatePartsEditor);
$('edAnniv').addEventListener('change', updatePartsEditor);
$('edWindow').addEventListener('input', updatePartsEditor);
function updateDefaultParts() {
  $('defaultParts').hidden = $('defaultFormat').value !== 'parts';
  $('defaultCornerstone').value = defaultDraftParts.cornerstone;
  drawUnits($('defaultUnitButtons'), defaultDraftParts);
  const now = new Date();
  const sample = new Date(now);
  sample.setDate(sample.getDate() + 409);
  const style = formatChoice($('defaultFormat'), defaultDraftParts);
  const timed = new Date(sample);
  timed.setHours(timed.getHours() + 3, timed.getMinutes() + 6, timed.getSeconds() + 7);
  const previews = [{ date: ymd(sample) }, { dateTime: timed.toISOString() }].map((start) =>
    previewText(formatItem({ ev: { start }, style }, +now)));
  $('defaultPartsPreview').textContent = `All-day example: ${previews[0]}\nTimed example: ${previews[1]}`;
}
$('defaultFormat').onchange = updateDefaultParts;
bindFormatControls('default', () => defaultDraftParts, updateDefaultParts);

function openEditor(item) {
  editingAccount = activeAccount;
  editingView = item || null;
  item = item && real(item);
  editing = item || null;
  const adding = !item;
  const ro = !adding && item.ro; // e.g. the Birthdays calendar: styles are kept in this browser only
  const st = adding ? {} : item.style;
  const src = adding ? {} : (item.master || item.ev);
  $('edTitle').textContent = adding ? 'New event' : (item.ev.summary || '(no title)');
  $('edSummary').value = adding ? '' : (item.ev.summary || '');
  $('edDesc').value = adding ? '' : (src.description || item.ev.description || '');
  if (adding) { $('edDate').value = ymd(new Date()); $('edTime').value = ''; }
  else if (isAllDay(item.ev)) { $('edDate').value = item.originDate || item.ev.start.date; $('edTime').value = ''; }
  else { const d = new Date(src.start.dateTime); $('edDate').value = ymd(d); $('edTime').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  $('edYearlyRow').hidden = !adding;
  const cals = writable();
  $('edCal').innerHTML = cals.map((c) => `<option value="${esc(c.id)}">${esc(c.summary)}</option>`).join('');
  if (adding) {
    const pref = cals.find((c) => settings.calendars[c.id] === 'all') || cals.find((c) => /^countdown$/i.test(c.summary));
    if (pref) $('edCal').value = pref.id;
    $('edYearly').checked = false;
  } else $('edCal').value = item.calId;
  $('edCalRow').hidden = ro;
  for (const id of ['edSummary', 'edDesc', 'edDate', 'edTime']) $(id).disabled = ro;
  $('edRoNote').hidden = !ro;
  $('edDelete').hidden = adding || ro;
  $('edName').value = st.name || '';
  $('edEmoji').value = st.emoji || '';
  $('edColor').value = st.color || '#4f46e5';
  const override = editingView?.parent && st.milestoneFormats?.[editingView.milestoneAge];
  const formatStyle = override || st;
  $('edMilestoneFormatRow').hidden = !editingView?.parent;
  $('edMilestoneFormat').checked = !!override;
  $('edFormat').value = formatStyle.useDefault ? 'inherit' : formatOption(formatStyle, 'inherit');
  draftParts = formatStyle.dateParts ? { cornerstone: formatStyle.dateParts.cornerstone, units: [...formatStyle.dateParts.units] } : defaultParts();
  $('edSize').value = st.size || 'm';
  $('edHidden').checked = !!st.hidden;
  $('edAnniv').checked = adding ? false : effAnniv(item);
  $('edLook').value = st.scene === false ? 'none' : (st.look || 'auto');
  $('edSceneSeed').value = st.sceneSeed || '';
  $('edMilestones').value = st.milestones || '';
  $('edWindow').value = st.window === undefined ? '' : st.window;
  $('edError').textContent = '';
  $('edReset').hidden = adding;
  if (adding) $('edTracked').checked = true;
  else {
    const priv = item.priv || {};
    $('edTracked').checked = priv.cdTracked === '1' || tagRegex().test(item.ev.summary || '') || tagRegex().test(item.ev.description || '');
  }
  updatePartsEditor();
  $('editor').showModal();
}
$('addBtn').onclick = () => openEditor(null);

// start/end body for all-day (blank time) or timed events
// clear=true adds nulls so a PATCH can switch between all-day and timed; POST must omit them.
function whenBody(date, time, durationMs, clear = false) {
  const nul = clear ? null : undefined;
  if (!time) {
    const { y, m, d } = parseDate(date);
    return { start: { date, dateTime: nul, timeZone: nul }, end: { date: ymd(new Date(y, m - 1, d + 1)), dateTime: nul, timeZone: nul } };
  }
  const start = new Date(`${date}T${time}`);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    start: { dateTime: start.toISOString(), timeZone: tz, date: nul },
    end: { dateTime: new Date(start.getTime() + (durationMs || 36e5)).toISOString(), timeZone: tz, date: nul },
  };
}

// Writable calendars keep metadata on the event; read-only ones (Birthdays) keep it in this browser.
async function writeMeta(item, priv) {
  if (item.ro) {
    if (!activeAccount || !token || token.expires < Date.now()) throw new Error('Sign in before saving local card settings.');
    const key = item.calId + '|' + item.masterId;
    const previous = settings.localAccounts;
    const accounts = previous || {};
    const local = accounts[activeAccount] || {};
    settings.localAccounts = { ...accounts, [activeAccount]: { ...local, [key]: { ...(local[key] || {}), ...priv } } };
    try { saveSettings(); } catch (err) { settings.localAccounts = previous; throw err; }
    return;
  }
  await api(`/calendars/${encodeURIComponent(item.calId)}/events/${encodeURIComponent(item.masterId)}`, {
    method: 'PATCH', body: JSON.stringify({ extendedProperties: { private: priv } }),
  });
}
const showCalendar = (calId) => {
  if (!settings.calendars[calId] || settings.calendars[calId] === 'off') { settings.calendars[calId] = 'tag'; saveSettings(); }
};

async function saveEvent(style, tracked) {
  const account = editingAccount;
  let reconnected = false;
  const reconnect = async () => {
    reconnected = true;
    await reconnectForSave(account);
  };
  const ensureAccount = () => {
    if (!account || activeAccount !== account) throw new Error('Open the editor again from the original Google account before saving.');
  };
  const saveRequest = async (path, opts) => {
    ensureAccount();
    if (!reconnected && (!token || token.expires <= Date.now())) await reconnect();
    try { return await api(path, opts); }
    catch (err) {
      if (!(err instanceof AuthorizationExpired)) throw err;
      if (reconnected) throw new Error('Google authorization expired. Choose Save to reconnect and retry.');
      await reconnect();
      return api(path, opts);
    }
  };
  const priv = { ...(editing?.priv || {}), cdStyle: JSON.stringify(style), cdTracked: tracked ? '1' : '0' };
  if (editing && editing.ro) {
    ensureAccount();
    if (!token || token.expires <= Date.now()) await reconnect();
    await writeMeta(editing, priv);
    return;
  }
  const summary = $('edSummary').value.trim();
  const desc = $('edDesc').value;
  const date = $('edDate').value, time = $('edTime').value;
  if (!summary || !date) throw new Error('Title and date are required.');
  if (!editing) {
    const calId = $('edCal').value;
    const body = { summary, ...whenBody(date, time), extendedProperties: { private: priv } };
    if (desc.trim()) body.description = desc;
    if ($('edYearly').checked) body.recurrence = ['RRULE:FREQ=YEARLY'];
    const created = await saveRequest(`/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', body: JSON.stringify(body) });
    showCalendar(calId);
    // Keep it on screen even if the next list call lags behind the insert.
    const cal = calendars.find((c) => c.id === calId);
    pendingAdds.push({ ev: created, calId, calName: cal ? cal.summary : '', priv, style, masterId: created.id, recurrence: created.recurrence || [], originDate: created.recurrence && created.start.date });
    return;
  }
  const ev = editing.ev;
  let id = editing.masterId; // style/title/date live on the series
  let calId = editing.calId;
  const newCal = $('edCal').value;
  let moved = false;
  if (newCal && newCal !== calId) {
    const movedEvent = await saveRequest(`/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}/move?destination=${encodeURIComponent(newCal)}`, { method: 'POST' });
    calId = newCal;
    moved = true;
    editing.calId = calId;
    id = movedEvent?.id || id;
    editing.masterId = id;
    editing.calName = calendars.find((c) => c.id === calId)?.summary || calId;
    showCalendar(calId);
  }
  const body = { extendedProperties: { private: priv } };
  if (summary !== (ev.summary || '')) body.summary = summary;
  if (desc !== ((editing.master || ev).description || '')) body.description = desc;
  const curDate = editing.originDate || (isAllDay(ev) ? ev.start.date : '');
  const d0 = isAllDay(ev) ? null : new Date((editing.master || ev).start.dateTime);
  const curTime = d0 ? `${pad(d0.getHours())}:${pad(d0.getMinutes())}` : '';
  if (isAllDay(ev) ? (date !== curDate || time) : (date !== ymd(d0) || time !== curTime)) {
    const dur = isAllDay(ev) ? 0 : new Date((editing.master || ev).end.dateTime) - d0;
    Object.assign(body, whenBody(date, time, dur, true));
  }
  try {
    await saveRequest(`/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
  } catch (err) {
    if (moved) throw new Error(`The event was moved to ${editing.calName}, but its other changes were not saved: ${err.message}`);
    throw err;
  }
}

$('edSave').onclick = async (e) => {
  e.preventDefault();
  if (editorSaving) return;
  const style = {
    ...(editing?.style || {}),
    name: $('edName').value.trim(), emoji: $('edEmoji').value.trim(),
    size: $('edSize').value, hidden: $('edHidden').checked,
  };
  const selectedFormat = formatChoice($('edFormat'), draftParts);
  if (editingView?.parent) {
    const milestoneFormats = { ...(style.milestoneFormats || {}) };
    if ($('edMilestoneFormat').checked) milestoneFormats[editingView.milestoneAge] = selectedFormat.format === 'inherit' ? { useDefault: true } : selectedFormat;
    else delete milestoneFormats[editingView.milestoneAge];
    style.milestoneFormats = milestoneFormats;
  } else {
    if (selectedFormat.format === 'inherit') { delete style.format; delete style.dateParts; }
    else {
      style.format = selectedFormat.format;
      if (selectedFormat.dateParts) style.dateParts = selectedFormat.dateParts;
      else delete style.dateParts;
    }
  }
  // Only pin a color once chosen; otherwise the generated accent applies.
  if ((editing && editing.style.color) || $('edColor').value !== '#4f46e5') style.color = $('edColor').value;
  // Only pin the choice when it differs from the automatic default.
  const draftEvent = {
    ...(editing?.ev || {}),
    summary: $('edSummary').value.trim(),
    start: $('edTime').value ? { dateTime: `${$('edDate').value}T${$('edTime').value}` } : { date: $('edDate').value },
  };
  const auto = autoAnniv({ ev: draftEvent, style: {}, originDate: draftEvent.start.date, recurrence: editing?.recurrence || ($('edYearly').checked ? ['RRULE:FREQ=YEARLY'] : []) });
  delete style.look; delete style.window; delete style.sceneSeed; delete style.anniv; delete style.milestones;
  if ($('edLook').value !== 'auto') style.look = $('edLook').value;
  if ($('edMilestones').value.trim()) style.milestones = $('edMilestones').value.trim();
  if ($('edWindow').value !== '') style.window = Math.max(0, +$('edWindow').value);
  if ($('edSceneSeed').value.trim()) style.sceneSeed = $('edSceneSeed').value.trim();
  if ($('edAnniv').checked !== auto) style.anniv = $('edAnniv').checked;
  const controls = $('editor').querySelectorAll('menu button');
  const fields = $('editorForm').querySelectorAll(':scope > fieldset, :scope > details');
  editorSaving = true;
  controls.forEach((button) => { button.disabled = true; });
  fields.forEach((section) => { section.inert = true; });
  $('edError').textContent = '';
  try {
    await saveEvent(style, $('edTracked').checked);
    $('editor').close(); load();
  } catch (err) { $('edError').textContent = err.message; }
  finally {
    editorSaving = false;
    controls.forEach((button) => { button.disabled = false; });
    fields.forEach((section) => { section.inert = false; });
    if ($('editor').open) $('edSave').focus();
  }
};
$('editor').addEventListener('cancel', (event) => { if (editorSaving) event.preventDefault(); });
$('edReset').onclick = async () => {
  const style = { ...editing.style };
  if (editingView?.parent) {
    style.milestoneFormats = { ...(style.milestoneFormats || {}) };
    delete style.milestoneFormats[editingView.milestoneAge];
  } else {
    for (const key of ['name', 'emoji', 'color', 'size', 'hidden', 'format', 'dateParts', 'look', 'scene', 'sceneSeed', 'anniv', 'window']) delete style[key];
  }
  try { await writeMeta(editing, { cdStyle: JSON.stringify(style) }); $('editor').close(); load(); }
  catch (err) { $('edError').textContent = err.message; }
};
$('edDelete').onclick = async () => {
  const it = editing;
  const series = it.ev.recurringEventId || it.recurrence.length;
  const title = it.ev.summary || '(no title)';
  if (!confirm(series ? `Delete "${title}" and ALL of its repeats from Google Calendar?` : `Delete "${title}" from Google Calendar?`)) return;
  try {
    await api(`/calendars/${encodeURIComponent(it.calId)}/events/${encodeURIComponent(it.masterId)}`, { method: 'DELETE' });
    for (let i = pendingAdds.length - 1; i >= 0; i--) if (pendingAdds[i].masterId === it.masterId) pendingAdds.splice(i, 1);
    events = events.filter((i) => !(i.calId === it.calId && i.masterId === it.masterId));
    saveCache(); $('editor').close(); render();
  } catch (err) { $('edError').textContent = err.message; }
};
document.querySelector('#editorForm [value=cancel]').onclick = () => $('editor').close();

// ---------- US holidays ----------
const HOLIDAYS = [
  { n: "New Year's Day", e: '🎆', m: 1, d: 1, keys: ['newyearsday'] },
  { n: 'Martin Luther King Jr. Day', e: '✊', m: 1, nth: 3, dow: 1, keys: ['martinlutherking', 'mlkday'] },
  { n: "Valentine's Day", e: '💘', m: 2, d: 14, keys: ['valentine'] },
  { n: "Presidents' Day", e: '🇺🇸', m: 2, nth: 3, dow: 1, keys: ['presidentsday', 'washingtonsbirthday'] },
  { n: "St. Patrick's Day", e: '☘️', m: 3, d: 17, keys: ['stpatrick', 'saintpatrick'] },
  { n: 'Easter', e: '🐣', easter: true, keys: ['easter', 'eastersunday'] },
  { n: "Mother's Day", e: '💐', m: 5, nth: 2, dow: 0, keys: ['mothersday'] },
  { n: 'Memorial Day', e: '🎖️', m: 5, nth: -1, dow: 1, keys: ['memorialday'] },
  { n: "Father's Day", e: '👔', m: 6, nth: 3, dow: 0, keys: ['fathersday'] },
  { n: 'Juneteenth', e: '🎗️', m: 6, d: 19, keys: ['juneteenth'] },
  { n: 'Independence Day', e: '🎇', m: 7, d: 4, keys: ['independenceday', 'fourthofjuly', 'july4'] },
  { n: 'Labor Day', e: '🛠️', m: 9, nth: 1, dow: 1, keys: ['laborday'] },
  { n: 'Halloween', e: '🎃', m: 10, d: 31, keys: ['halloween'] },
  { n: 'Columbus Day', e: '⛵', m: 10, nth: 2, dow: 1, keys: ['columbusday', 'indigenouspeoples'] },
  { n: 'Veterans Day', e: '🎖️', m: 11, d: 11, keys: ['veteransday'] },
  { n: 'Thanksgiving', e: '🦃', m: 11, nth: 4, dow: 4, keys: ['thanksgiving'] },
  { n: 'Christmas Eve', e: '🎄', m: 12, d: 24, keys: ['christmaseve'] },
  { n: 'Christmas Day', e: '🎄', m: 12, d: 25, keys: ['christmasday', 'christmas'] },
  { n: "New Year's Eve", e: '🥂', m: 12, d: 31, keys: ['newyearseve'] },
];
const DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '');

function easterDate(y) { // anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mo = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, mo - 1, day);
}
function holidayDate(h, y) {
  if (h.easter) return easterDate(y);
  if (h.d) return new Date(y, h.m - 1, h.d);
  if (h.nth > 0) {
    const off = (h.dow - new Date(y, h.m - 1, 1).getDay() + 7) % 7;
    return new Date(y, h.m - 1, 1 + off + (h.nth - 1) * 7);
  }
  const last = new Date(y, h.m, 0);
  return new Date(y, h.m - 1, last.getDate() - ((last.getDay() - h.dow + 7) % 7));
}
function nextHolidayDate(h) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  let d = holidayDate(h, t.getFullYear());
  if (d < t) d = holidayDate(h, t.getFullYear() + 1);
  return d;
}
// Short or ambiguous keys must match the whole title ("christmas" must not match "Christmas Eve").
const EXACT_ONLY = new Set(['easter', 'christmas']);
const holidayPresent = (h, titles) => titles.some((t) => h.keys.some((k) => t === k || (!EXACT_ONLY.has(k) && k.length >= 8 && t.includes(k))));

async function holidayTitles(calId) {
  const titles = events.map((i) => norm(i.ev.summary || ''));
  const found = await listAll(calId, { maxResults: '2500', singleEvents: 'false', timeMin: new Date(Date.now() - 400 * 864e5).toISOString() });
  for (const ev of found) titles.push(norm(ev.summary || ''));
  return titles;
}

let holidayCheck = 0;
async function refreshHolidayList() {
  const check = ++holidayCheck;
  $('holAdd').disabled = true;
  $('holList').textContent = 'Checking calendar…';
  try {
    const titles = await holidayTitles($('holCal').value);
    if (check !== holidayCheck) return;
    $('holList').innerHTML = HOLIDAYS.map((h, i) => {
      const have = holidayPresent(h, titles);
      return `<label class="row ${have ? 'have' : ''}"><input type="checkbox" data-i="${i}" ${have ? 'disabled' : ''}> ${esc(h.e)} ${esc(h.n)}${have ? ' ✓' : ''}</label>`;
    }).join('');
    $('holAdd').disabled = false;
  } catch (err) {
    if (check === holidayCheck) $('holList').textContent = 'Could not check for existing holidays: ' + err.message;
  }
}

$('holBtn').onclick = async () => {
  const cals = writable();
  $('holCal').innerHTML = cals.map((c) => `<option value="${esc(c.id)}">${esc(c.summary)}</option>`).join('');
  const pref = cals.find((c) => settings.calendars[c.id] === 'all') || cals.find((c) => /^countdown$/i.test(c.summary));
  if (pref) $('holCal').value = pref.id;
  $('holList').innerHTML = '<em>Checking calendar…</em>';
  $('holidays').showModal();
  refreshHolidayList();
};
$('holCal').onchange = refreshHolidayList;
$('holCancel').onclick = () => $('holidays').close();
$('holAdd').onclick = async (e) => {
  e.preventDefault();
  const calId = $('holCal').value;
  const picked = [...document.querySelectorAll('#holList input:checked')].map((c) => HOLIDAYS[+c.dataset.i]);
  if (!picked.length) { $('holidays').close(); return; }
  const make = (h, date, recurrence) => {
    const body = {
      summary: h.n, ...whenBody(ymd(date), ''),
      extendedProperties: { private: { cdStyle: JSON.stringify({ emoji: h.e, anniv: false }), cdTracked: '1', ...(h.easter ? { cdSeries: 'easter' } : {}) } },
    };
    if (recurrence) body.recurrence = [recurrence];
    return api(`/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', body: JSON.stringify(body) });
  };
  try {
    setStatus('Adding holidays…');
    const jobs = [];
    for (const h of picked) {
      const first = nextHolidayDate(h);
      if (h.easter) {
        for (let y = first.getFullYear(); y < first.getFullYear() + 5; y++) jobs.push(make(h, easterDate(y)));
      } else {
        const rule = h.d ? 'RRULE:FREQ=YEARLY'
          : `RRULE:FREQ=YEARLY;BYMONTH=${h.m};BYDAY=${h.nth}${DOW[h.dow]}`;
        jobs.push(make(h, first, rule));
      }
    }
    const results = await Promise.allSettled(jobs);
    const failures = results.filter((result) => result.status === 'rejected');
    if (!settings.calendars[calId] || settings.calendars[calId] === 'off') { settings.calendars[calId] = 'tag'; saveSettings(); }
    $('holidays').close(); await load();
    if (failures.length) setStatus(`${results.length - failures.length} holiday events added; ${failures.length} failed. Check the calendar before retrying. ${failures[0].reason.message}`);
  } catch (err) { setStatus(err.message); $('holidays').close(); }
};

// ---------- settings ----------
$('settingsBtn').onclick = openSettings;
function openSettings() {
  $('clientId').value = settings.clientId;
  if (!settings.clientId) $('googleSettings').open = true;
  $('tag').value = settings.tag;
  $('maxPast').value = settings.maxPast;
  $('maxFuture').value = settings.maxFuture;
  $('contacts').checked = !!settings.contacts;
  $('offlineCache').checked = !!settings.offlineCache;
  $('scenes').checked = settings.scenes !== false;
  $('order').value = settings.order || 'soonest';
  $('sinceWindow').value = settings.sinceWindow ?? 14;
  const defaultFormat = settings.defaultFormat || { format: 'auto' };
  $('defaultFormat').value = formatOption(defaultFormat, 'auto');
  defaultDraftParts = defaultFormat.dateParts ? { cornerstone: defaultFormat.dateParts.cornerstone, units: [...defaultFormat.dateParts.units] } : defaultParts();
  updateDefaultParts();
  const list = $('calList');
  if (calendars.length) {
    list.innerHTML = calendars.map((c) => `<div class="cal"><span>${esc(c.summary)}</span>
      <select data-id="${esc(c.id)}" aria-label="Display mode for ${esc(c.summary)}">${['off', 'tag', 'all', 'hide'].map((m) =>
        `<option value="${m}" ${settings.calendars[c.id] === m ? 'selected' : ''}>${{ off: 'Off', tag: 'Label only', all: 'Show all', hide: 'Hide (also from editor)' }[m]}</option>`).join('')}
      </select></div>`).join('');
  } else list.innerHTML = '<em>Sign in to load calendars.</em>';
  if (!$('settings').open) $('settings').showModal();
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
  settings.scenes = $('scenes').checked;
  settings.offlineCache = $('offlineCache').checked;
  if (!settings.offlineCache) { localStorage.removeItem('cd.offline'); localStorage.removeItem('cd.cache'); }
  updateOfflineButton();
  const contactsChanged = $('contacts').checked !== !!settings.contacts;
  settings.contacts = $('contacts').checked;
  settings.order = $('order').value;
  settings.defaultFormat = formatChoice($('defaultFormat'), defaultDraftParts);
  settings.sinceWindow = $('sinceWindow').value === '' ? 14 : Math.max(0, +$('sinceWindow').value);
  document.querySelectorAll('#calList select').forEach((s) => { settings.calendars[s.dataset.id] = s.value; });
  saveSettings();
  $('settings').close();
  if (contactsChanged && settings.contacts && token) {
    // New scope: ask for consent again.
    ++loadGeneration;
    tokenClient = null; expireSession(); localStorage.removeItem('cd.signedIn');
    initAuth();
    if (tokenClient) tokenClient.requestAccessToken({ prompt: 'consent' });
    else setStatus('Google sign-in is unavailable. Check your connection and sign in again.');
    return;
  }
  if (idChanged) { tokenClient = null; initAuth(); }
  if (token) load(); else render();
};

// ---------- export / import ----------
$('exportBtn').onclick = () => {
  const { local, localAccounts, offlineCache, ...preferences } = settings;
  const data = { app: 'countdown-calendar', version: 1, settings: preferences };
  if ($('exportCards').checked) {
    data.cards = events.filter((i) => i.priv && (i.priv.cdStyle || i.priv.cdTracked)).map((i) => ({
      calId: i.calId, calName: i.calName, id: i.masterId, title: (i.master || i.ev).summary || '',
      cdStyle: i.priv.cdStyle || '{}', cdTracked: i.priv.cdTracked || '0',
    }));
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = 'countdown-calendar-' + ymd(new Date()) + '.json';
  a.click(); URL.revokeObjectURL(a.href);
};
$('importBtn').onclick = () => $('importFile').click();
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
function validateBackup(data) {
  if (!isRecord(data) || data.app !== 'countdown-calendar' || !isRecord(data.settings)) throw new Error('Not a Countdown Calendar export.');
  const s = data.settings;
  if ((s.clientId !== undefined && typeof s.clientId !== 'string') ||
      (s.tag !== undefined && typeof s.tag !== 'string') ||
      (s.calendars !== undefined && (!isRecord(s.calendars) || Object.values(s.calendars).some((mode) => !['off', 'tag', 'all', 'hide'].includes(mode))))) {
    throw new Error('Invalid settings in backup.');
  }
  if (s.defaultFormat !== undefined) {
    const f = s.defaultFormat;
    if (!isRecord(f) || !(['auto', 'days', 'dhm', 'dhms', 'parts'].includes(f.format) || FORMAT_PRESETS.has(f.format)) ||
        ((f.format === 'parts' || FORMAT_PRESETS.has(f.format)) && (!isRecord(f.dateParts) || !DATE_UNITS.includes(f.dateParts.cornerstone) ||
          !Array.isArray(f.dateParts.units) || f.dateParts.units.some((unit) => !DATE_UNITS.includes(unit))))) {
      throw new Error('Invalid default format in backup.');
    }
  }
  if (data.cards !== undefined && (!Array.isArray(data.cards) || data.cards.some((c) =>
    !isRecord(c) || typeof c.calId !== 'string' || typeof c.id !== 'string' ||
    typeof c.cdStyle !== 'string' || !['0', '1'].includes(c.cdTracked)))) {
    throw new Error('Invalid card data in backup.');
  }
  if (data.cards) {
    for (const card of data.cards) {
      let style;
      try { style = JSON.parse(card.cdStyle); } catch { throw new Error('Invalid card style in backup.'); }
      if (!isRecord(style)) throw new Error('Invalid card style in backup.');
    }
  }
}
$('importFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const msg = $('ioMsg');
  try {
    const data = JSON.parse(await f.text());
    validateBackup(data);
    const previousLocal = settings.local;
    const previousAccounts = settings.localAccounts || {};
    const offlineCache = settings.offlineCache;
    const importedAccounts = data.settings.localAccounts || {};
    const importedLocal = data.settings.local || {};
    if (typeof importedAccounts !== 'object' || Array.isArray(importedAccounts) || typeof importedLocal !== 'object' || Array.isArray(importedLocal)) throw new Error('Invalid local card settings in backup.');
    const mergedAccounts = { ...previousAccounts };
    for (const [account, styles] of Object.entries(importedAccounts)) {
      if (!styles || typeof styles !== 'object' || Array.isArray(styles)) throw new Error('Invalid account card settings in backup.');
      mergedAccounts[account] = { ...styles, ...previousAccounts[account] };
    }
    settings = { ...defaults, ...data.settings };
    settings.local = { ...importedLocal, ...previousLocal };
    settings.localAccounts = mergedAccounts;
    settings.offlineCache = offlineCache;
    saveSettings();
    let done = 0, skipped = 0;
    if (Array.isArray(data.cards) && data.cards.length) {
      if (!token) throw new Error('Settings imported. Sign in, then import again to restore card data.');
      for (const c of data.cards) {
        const it = events.find((i) => i.calId === c.calId && i.masterId === c.id);
        if (!it) { skipped++; continue; }
        try { await writeMeta(it, { cdStyle: c.cdStyle, cdTracked: c.cdTracked }); done++; }
        catch (err) { throw new Error(`Settings imported; ${done} cards restored, ${skipped} not found. Restore stopped: ${err.message}`); }
      }
    }
    msg.textContent = `Imported settings${data.cards ? `; ${done} cards restored, ${skipped} not found` : ''}.`;
    openSettings(); if (token) load(); else render();
  } catch (err) { msg.textContent = err.message; }
};

if (!settings.offlineCache) localStorage.removeItem('cd.cache');
updateOfflineButton();
render();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (window.google) initAuth();
