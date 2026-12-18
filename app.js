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
const format = (item, now) => formatItem(item, now, settings.sinceWindow ?? 14);
const $ = (id) => document.getElementById(id);

const defaults = { clientId: '', tag: 'countdown', calendars: {}, maxPast: '', maxFuture: 730, local: {}, scenes: true, order: 'soonest', sinceWindow: 14, size: 'auto', showHidden: false, contacts: false };
let settings = { ...defaults, ...JSON.parse(localStorage.getItem('cd.settings') || '{}') };
settings.local = settings.local || {};
let token = null; // { value, expires }
let tokenClient = null;
let calendars = [];
let events = [];
const stillPending = [];

const saveSettings = () => localStorage.setItem('cd.settings', JSON.stringify(settings));

// ---------- auth ----------
window.gisReady = initAuth;
function initAuth() {
  if (!window.google || !settings.clientId) return;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: settings.clientId,
    scope: BASE_SCOPES + (settings.contacts ? ' ' + CONTACTS_SCOPE : ''),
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
  $('signin').hidden = true; $('signout').hidden = false; $('refresh').hidden = false; $('addBtn').hidden = false; $('holBtn').hidden = false;
  load();
}

$('signin').onclick = () => {
  if (!settings.clientId) { openSettings(); return; }
  if (!tokenClient) initAuth();
  tokenClient.requestAccessToken({ prompt: 'consent' });
};
$('signout').onclick = () => {
  if (token) google.accounts.oauth2.revoke(token.value);
  token = null; events = []; localStorage.removeItem('cd.cache');
  sessionStorage.removeItem('cd.token'); localStorage.removeItem('cd.signedIn');
  $('signin').hidden = false; $('signout').hidden = true; $('refresh').hidden = true; $('addBtn').hidden = true; $('holBtn').hidden = true;
  render();
};
$('refresh').onclick = load;

async function api(path, opts = {}, base = API) {
  if (!token || token.expires < Date.now()) throw new Error('Session expired — sign in again.');
  const r = await fetch(base + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token.value, 'Content-Type': 'application/json' },
  });
  if (!r.ok) throw new Error(`Google API ${r.status} on ${opts.method || 'GET'} ${path.split('?')[0].replace(/\/calendars\/[^/]+/, '/calendars/…')}: ${(await r.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
  const text = await r.text(); // DELETE returns an empty body
  return text ? JSON.parse(text) : null;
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
      const priv = settings.local['contacts|' + id] || {};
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

async function loadCalendars() {
  const data = await api('/users/me/calendarList?minAccessRole=reader&showHidden=true');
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
    const pastDays = settings.maxPast === '' ? 3650 : +settings.maxPast;
    const futureDays = settings.maxFuture || 730;
    const re = tagRegex();
    const out = [];
    await Promise.all(calendars.map(async (cal) => {
      const mode = settings.calendars[cal.id] || 'off';
      // Read-only calendars (holidays, subscriptions) list one event per year, so only look back a month and ahead a year.
      const timeMin = new Date(now - (writableCal(cal) ? pastDays : Math.min(pastDays, 30)) * 864e5).toISOString();
      const timeMax = new Date(now + (writableCal(cal) ? futureDays : Math.min(futureDays, 365)) * 864e5).toISOString();
      if (mode === 'off' || mode === 'hide') return;
      // Window of expanded instances, plus the unexpanded list for series masters and old one-off events.
      const [inst, base] = await Promise.all([
        listAll(cal.id, { singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax }),
        listAll(cal.id, { singleEvents: 'false', maxResults: '2500' }).catch(() => []),
      ]);
      const masters = new Map(base.filter((e) => e.recurrence).map((e) => [e.id, e]));
      const windowStart = new Date(timeMin).getTime();
      const old = settings.maxPast === '' && writableCal(cal) ? base.filter((e) => !e.recurrence && !e.recurringEventId && e.start && startMs(e) < windowStart) : [];
      const have = new Set(inst.map((e) => e.id));
      for (const ev of [...inst, ...old.filter((e) => !have.has(e.id))]) {
        if (ev.status === 'cancelled') continue;
        const master = ev.recurringEventId ? masters.get(ev.recurringEventId) : null;
        const m = master || ev;
        const own = (m.extendedProperties && m.extendedProperties.private) || {};
        const ro = !writableCal(cal) || m.eventType === 'birthday';
        const priv = ro ? { ...own, ...(settings.local[cal.id + '|' + m.id] || {}) } : own;
        const tagged = priv.cdTracked === '1' || re.test(ev.summary || '') || re.test(ev.description || '');
        if (mode === 'tag' && !tagged) continue;
        out.push({
          ev, calId: cal.id, calName: cal.summary, priv, ro, masterId: m.id, style: parseStyle(priv.cdStyle),
          recurrence: m.recurrence || [], originDate: master && master.start.date,
          master: master && { summary: master.summary, description: master.description, location: master.location, start: master.start },
        });
      }
    }));
    if (settings.contacts) {
      try { out.push(...await loadContactBirthdays()); }
      catch (e) { setStatus('Contact birthdays unavailable: ' + e.message); }
    }
    // Locally created events stay until the server list includes them.
    for (const p of pendingAdds.splice(0)) {
      if (out.some((i) => i.ev.id === p.ev.id || i.ev.recurringEventId === p.ev.id)) continue;
      out.push(p); stillPending.push(p);
    }
    pendingAdds.push(...stillPending.splice(0));
    events = collapseRecurring(out);
    if (!/^Contact birthdays/.test($('status').textContent)) setStatus('');
    saveCache();
    render();
  } catch (e) { setStatus(events.length ? `Offline or error — showing saved data. (${e.message})` : e.message); }
}

// Last successful load, so the page can show something instantly (and offline).
function saveCache() {
  try { localStorage.setItem('cd.cache', JSON.stringify({ events, calendars, at: Date.now() })); } catch { /* storage full */ }
}
function loadCache() {
  try { const c = JSON.parse(localStorage.getItem('cd.cache') || 'null'); if (c) { events = c.events || []; calendars = c.calendars || []; } } catch { /* ignore */ }
}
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
        style: { ...it.style, ...(it.style.milestoneFormats?.[age] || {}), dateParts: it.style.milestoneFormats?.[age] ? it.style.milestoneFormats[age].dateParts : it.style.dateParts, name: `${base} · age ${age}`, anniv: false, milestones: undefined },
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
function markSizes() { for (const b of $('sizes').children) b.classList.toggle('on', b.dataset.s === (settings.size || 'auto')); }
$('sizes').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  settings.size = b.dataset.s; saveSettings(); markSizes(); render();
};
markSizes();

let toastTimer;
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
    item.style = { ...item.style, hidden: h };
    item.priv = { ...(item.priv || {}), cdStyle: JSON.stringify(item.style), cdTracked: (item.priv || {}).cdTracked || '0' };
    render();
    try { await writeMeta(item, item.priv); saveCache(); } catch (err) { setStatus(err.message); }
  };
  await apply(hidden);
  if (hidden) toast('Card hidden', () => apply(prev));
}
$('showHidden').checked = !!settings.showHidden;
$('showHidden').onchange = (e) => { settings.showHidden = e.target.checked; saveSettings(); render(); };

async function setPinned(view, pinned) {
  const age = view.milestoneAge;
  const item = real(view);
  if (age) {
    const milestonePinned = { ...(item.style.milestonePinned || {}) };
    if (pinned) milestonePinned[age] = true;
    else delete milestonePinned[age];
    item.style = { ...item.style, milestonePinned };
  } else item.style = { ...item.style, pinned: pinned || undefined };
  item.priv = { ...(item.priv || {}), cdStyle: JSON.stringify(item.style), cdTracked: (item.priv || {}).cdTracked || '0' };
  render();
  try { await writeMeta(item, item.priv); saveCache(); }
  catch (err) { setStatus(err.message); }
}
async function cycleSize(item) {
  item = real(item);
  const next = { s: 'm', m: 'l', l: 's' }[item.style.size || 'm'];
  item.style = { ...item.style, size: next };
  const priv = { ...(item.priv || {}), cdStyle: JSON.stringify(item.style), cdTracked: (item.priv || {}).cdTracked || '0' };
  item.priv = priv;
  render();
  try { await writeMeta(item, priv); } catch (err) { setStatus(err.message); }
}

function render() {
  const grid = $('grid');
  const list = visible();
  if (!list.length && token) setStatus('No events found. Check Settings (calendars / label).');
  else if (!token) setStatus(settings.clientId ? 'Sign in to see your countdowns.' : 'Open Settings and enter your Google OAuth client ID.');
  grid.innerHTML = list.map((item, idx) => {
    const st = item.style;
    // Anniversaries show their original date, not the nearest repeat.
    const when = isAllDay(item.ev) ? (isAnniv(item) ? originLabel(item) : item.ev.start.date) : new Date(item.ev.start.dateTime).toLocaleString();
    return `<article class="card ${sizeOf(st)}${st.hidden ? ' is-hidden' : ''}" data-i="${idx}" tabindex="0" role="button" aria-label="${esc(st.name || item.ev.summary || 'event')}" style="--accent:${esc(st.color || '#4f46e5')}">
      <button class="hide" data-i="${idx}" title="${st.hidden ? 'Unhide' : 'Hide'} (h)" aria-label="${st.hidden ? 'Unhide' : 'Hide'}">${st.hidden ? '👁' : '🙈'}</button>
      <button class="pin${(item.milestoneAge ? st.milestonePinned?.[item.milestoneAge] : st.pinned) ? ' on' : ''}" data-i="${idx}" title="${(item.milestoneAge ? st.milestonePinned?.[item.milestoneAge] : st.pinned) ? 'Unpin from top' : 'Pin to top'} (p)" aria-label="${(item.milestoneAge ? st.milestonePinned?.[item.milestoneAge] : st.pinned) ? 'Unpin from top' : 'Pin to top'}">📌</button>
      <button class="edit" data-i="${idx}" title="Customize" aria-label="Customize">✎</button>
      ${settings.size === 'auto' ? `<button class="grab" data-i="${idx}" title="Resize card (S → M → L)" aria-label="Resize card">⤡</button>` : ''}
      <div class="name">${esc(st.emoji ? st.emoji + ' ' : '')}${esc(st.name || item.ev.summary || '(no title)')}</div>
      <div class="when">${esc(when)} · ${esc(item.calName)}</div>
      <div class="scene"></div><div class="big"></div><div class="dir"></div><div class="next"></div>
    </article>`;
  }).join('');
  grid.onclick = (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const item = visible()[+card.dataset.i];
    if (e.target.closest('.edit')) openEditor(item);
    else if (e.target.closest('.pin')) setPinned(item, !(item.milestoneAge ? item.style.milestonePinned?.[item.milestoneAge] : item.style.pinned));
    else if (e.target.closest('.hide')) setHidden(item, !item.style.hidden);
    else if (e.target.closest('.grab')) cycleSize(item);
    else openDetail(item);
  };
  grid.onkeydown = (e) => {
    const card = e.target.closest('.card');
    if (!card || e.target !== card) return;
    const item = visible()[+card.dataset.i];
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(item); }
    else if (e.key === 'e') openEditor(item);
    else if (e.key === 'p') setPinned(item, !(item.milestoneAge ? item.style.milestonePinned?.[item.milestoneAge] : item.style.pinned));
    else if (e.key === 'h') setHidden(item, !item.style.hidden);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); (card.nextElementSibling || card).focus(); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); (card.previousElementSibling || card).focus(); }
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
    el.querySelector('.next').textContent = f.sub || '';
    el.querySelector('.dir').style.visibility = f.today ? 'hidden' : 'visible';
  });
}
setInterval(tick, 1000);

// ---------- event editor ----------
let editing = null; // null while adding a new event
let editingView = null;
let draftParts = null;
const pendingAdds = [];
const writable = () => calendars.filter((c) => writableCal(c) && settings.calendars[c.id] !== 'hide');

const defaultParts = () => ({ cornerstone: 'days', units: ['days', 'hours', 'minutes'] });
function updatePartsEditor() {
  const separate = !editingView?.parent || $('edMilestoneFormat').checked;
  $('edFormat').disabled = !separate;
  $('edParts').hidden = !separate || $('edFormat').value !== 'parts';
  if ($('edParts').hidden) return;
  const first = DATE_UNITS.indexOf(draftParts.cornerstone);
  $('edCornerstone').value = draftParts.cornerstone;
  $('edUnitButtons').innerHTML = DATE_UNITS.map((u, i) =>
    `<button type="button" data-unit="${u}" aria-pressed="${i === first || (i > first && draftParts.units.includes(u))}" title="${i < first ? 'Hold to make largest' : i === first ? 'Largest unit' : 'Toggle remainder; hold to make largest'}">${u}</button>`).join('');
  if (!$('edDate').value) { $('edPartsPreview').textContent = 'Choose a date to preview.'; return; }
  let previewItem = editingView || { ev: { start: { date: $('edDate').value }, summary: '' }, style: {}, recurrence: [] };
  if (!previewItem.parent) {
    const date = $('edDate').value, time = $('edTime').value;
    const start = time ? { dateTime: new Date(`${date}T${time}`).toISOString() } : { date };
    previewItem = { ...previewItem, ev: { ...previewItem.ev, start }, originDate: time ? null : date };
  }
  const preview = { ...previewItem, style: { ...previewItem.style, dateParts: draftParts } };
  $('edPartsPreview').textContent = 'Preview: ' + format(preview, Date.now()).text;
}

$('edCornerstone').innerHTML = DATE_UNITS.map((u) => `<option value="${u}">${u}</option>`).join('');
$('edCornerstone').onchange = (e) => {
  draftParts.cornerstone = e.target.value;
  updatePartsEditor();
};
$('edFormat').onchange = () => { if (!draftParts) draftParts = defaultParts(); updatePartsEditor(); };
$('edMilestoneFormat').onchange = updatePartsEditor;
$('edDate').addEventListener('change', updatePartsEditor);
$('edTime').addEventListener('change', updatePartsEditor);
let holdTimer, holdUnit = '', held = false;
$('edUnitButtons').onpointerdown = (e) => {
  const button = e.target.closest('button');
  if (!button || e.button !== 0) return;
  held = false;
  holdUnit = button.dataset.unit;
  holdTimer = setTimeout(() => {
    held = true;
    draftParts.cornerstone = holdUnit;
    // Keep the button in the DOM until pointerup so the following click is suppressed.
    $('edCornerstone').value = holdUnit;
  }, 600);
};
$('edUnitButtons').addEventListener('pointerup', () => clearTimeout(holdTimer));
for (const name of ['pointercancel', 'pointerleave']) {
  $('edUnitButtons').addEventListener(name, () => {
    clearTimeout(holdTimer);
    if (held) { held = false; updatePartsEditor(); }
  });
}
$('edUnitButtons').onclick = (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const unit = button.dataset.unit;
  if (held) {
    held = false;
    updatePartsEditor();
    $('edUnitButtons').querySelector(`[data-unit="${unit}"]`).focus();
    return;
  }
  if (DATE_UNITS.indexOf(unit) <= DATE_UNITS.indexOf(draftParts.cornerstone)) return;
  draftParts.units = draftParts.units.includes(unit) ? draftParts.units.filter((u) => u !== unit) : [...draftParts.units, unit];
  updatePartsEditor();
  $('edUnitButtons').querySelector(`[data-unit="${unit}"]`).focus();
};
$('edUnitButtons').oncontextmenu = (e) => e.preventDefault();

function openEditor(item) {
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
  else { const d = new Date(item.ev.start.dateTime); $('edDate').value = ymd(d); $('edTime').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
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
  $('edFormat').value = formatStyle.dateParts ? 'parts' : (formatStyle.format || 'auto');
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
    const key = item.calId + '|' + item.masterId;
    settings.local[key] = { ...(settings.local[key] || {}), ...priv };
    saveSettings();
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
  const priv = { cdStyle: JSON.stringify(style), cdTracked: tracked ? '1' : '0' };
  if (editing && editing.ro) { await writeMeta(editing, priv); return; }
  const summary = $('edSummary').value.trim();
  const desc = $('edDesc').value;
  const date = $('edDate').value, time = $('edTime').value;
  if (!summary || !date) throw new Error('Title and date are required.');
  if (!editing) {
    const calId = $('edCal').value;
    const body = { summary, ...whenBody(date, time), extendedProperties: { private: priv } };
    if (desc.trim()) body.description = desc;
    if ($('edYearly').checked) body.recurrence = ['RRULE:FREQ=YEARLY'];
    const created = await api(`/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', body: JSON.stringify(body) });
    showCalendar(calId);
    // Keep it on screen even if the next list call lags behind the insert.
    const cal = calendars.find((c) => c.id === calId);
    pendingAdds.push({ ev: created, calId, calName: cal ? cal.summary : '', priv, style, masterId: created.id, recurrence: created.recurrence || [], originDate: created.recurrence && created.start.date });
    return;
  }
  const ev = editing.ev;
  const id = editing.masterId; // style/title/date live on the series
  let calId = editing.calId;
  const newCal = $('edCal').value;
  if (newCal && newCal !== calId) {
    await api(`/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}/move?destination=${encodeURIComponent(newCal)}`, { method: 'POST' });
    calId = newCal;
    showCalendar(calId);
  }
  const body = { extendedProperties: { private: priv } };
  if (summary !== (ev.summary || '')) body.summary = summary;
  if (desc !== ((editing.master || ev).description || '')) body.description = desc;
  const curDate = editing.originDate || (isAllDay(ev) ? ev.start.date : '');
  const d0 = isAllDay(ev) ? null : new Date(ev.start.dateTime);
  const curTime = d0 ? `${pad(d0.getHours())}:${pad(d0.getMinutes())}` : '';
  if (isAllDay(ev) ? (date !== curDate || time) : (date !== ymd(d0) || time !== curTime)) {
    const dur = isAllDay(ev) ? 0 : new Date(ev.end.dateTime) - d0;
    Object.assign(body, whenBody(date, time, dur, true));
  }
  await api(`/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

$('edSave').onclick = async (e) => {
  e.preventDefault();
  const style = {
    ...(editing?.style || {}),
    name: $('edName').value.trim(), emoji: $('edEmoji').value.trim(),
    size: $('edSize').value, hidden: $('edHidden').checked,
  };
  const selectedFormat = $('edFormat').value === 'parts'
    ? { format: 'parts', dateParts: { cornerstone: draftParts.cornerstone, units: [...draftParts.units] } }
    : { format: $('edFormat').value };
  if (editingView?.parent) {
    const milestoneFormats = { ...(style.milestoneFormats || {}) };
    if ($('edMilestoneFormat').checked) milestoneFormats[editingView.milestoneAge] = selectedFormat;
    else delete milestoneFormats[editingView.milestoneAge];
    style.milestoneFormats = milestoneFormats;
  } else {
    style.format = selectedFormat.format;
    if (selectedFormat.dateParts) style.dateParts = selectedFormat.dateParts;
    else delete style.dateParts;
  }
  // Only pin a color once chosen; otherwise the generated accent applies.
  if ((editing && editing.style.color) || $('edColor').value !== '#4f46e5') style.color = $('edColor').value;
  // Only pin the choice when it differs from the automatic default.
  const auto = editing ? autoAnniv(editing) : false;
  delete style.look; delete style.window; delete style.sceneSeed; delete style.anniv; delete style.milestones;
  if ($('edLook').value !== 'auto') style.look = $('edLook').value;
  if ($('edMilestones').value.trim()) style.milestones = $('edMilestones').value.trim();
  if ($('edWindow').value !== '') style.window = Math.max(0, +$('edWindow').value);
  if ($('edSceneSeed').value.trim()) style.sceneSeed = $('edSceneSeed').value.trim();
  if ($('edAnniv').checked !== auto) style.anniv = $('edAnniv').checked;
  try {
    await saveEvent(style, $('edTracked').checked);
    $('editor').close(); load();
  } catch (err) { $('edError').textContent = err.message; }
};
$('edReset').onclick = async () => {
  try { await writeMeta(editing, { cdStyle: '{}' }); $('editor').close(); load(); }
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
    $('editor').close(); render();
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
  try {
    const qs = new URLSearchParams({ maxResults: '2500', singleEvents: 'false', timeMin: new Date(Date.now() - 400 * 864e5).toISOString() });
    const data = await api(`/calendars/${encodeURIComponent(calId)}/events?${qs}`);
    for (const ev of data.items || []) titles.push(norm(ev.summary || ''));
  } catch { /* fall back to what is on the page */ }
  return titles;
}

async function refreshHolidayList() {
  const titles = await holidayTitles($('holCal').value);
  $('holList').innerHTML = HOLIDAYS.map((h, i) => {
    const have = holidayPresent(h, titles);
    return `<label class="row ${have ? 'have' : ''}"><input type="checkbox" data-i="${i}" ${have ? 'disabled' : ''}> ${esc(h.e)} ${esc(h.n)}${have ? ' ✓' : ''}</label>`;
  }).join('');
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
    await Promise.all(jobs);
    if (!settings.calendars[calId] || settings.calendars[calId] === 'off') { settings.calendars[calId] = 'tag'; saveSettings(); }
    $('holidays').close(); load();
  } catch (err) { setStatus(err.message); $('holidays').close(); }
};

// ---------- settings ----------
$('settingsBtn').onclick = openSettings;
function openSettings() {
  $('clientId').value = settings.clientId;
  $('tag').value = settings.tag;
  $('maxPast').value = settings.maxPast;
  $('maxFuture').value = settings.maxFuture;
  $('contacts').checked = !!settings.contacts;
  $('scenes').checked = settings.scenes !== false;
  $('order').value = settings.order || 'soonest';
  $('sinceWindow').value = settings.sinceWindow ?? 14;
  const list = $('calList');
  if (calendars.length) {
    list.innerHTML = calendars.map((c) => `<div class="cal"><span>${esc(c.summary)}</span>
      <select data-id="${esc(c.id)}">${['off', 'tag', 'all', 'hide'].map((m) =>
        `<option value="${m}" ${settings.calendars[c.id] === m ? 'selected' : ''}>${{ off: 'Off', tag: 'Label only', all: 'Show all', hide: 'Hide (also from editor)' }[m]}</option>`).join('')}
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
  settings.scenes = $('scenes').checked;
  const contactsChanged = $('contacts').checked !== !!settings.contacts;
  settings.contacts = $('contacts').checked;
  settings.order = $('order').value;
  settings.sinceWindow = $('sinceWindow').value === '' ? 14 : Math.max(0, +$('sinceWindow').value);
  document.querySelectorAll('#calList select').forEach((s) => { settings.calendars[s.dataset.id] = s.value; });
  saveSettings();
  $('settings').close();
  if (contactsChanged && settings.contacts && token) {
    // New scope: ask for consent again.
    tokenClient = null; token = null; sessionStorage.removeItem('cd.token'); localStorage.removeItem('cd.signedIn');
    initAuth(); tokenClient.requestAccessToken({ prompt: 'consent' });
    return;
  }
  if (idChanged) { tokenClient = null; initAuth(); }
  if (token) load(); else render();
};

// ---------- export / import ----------
$('exportBtn').onclick = () => {
  const data = { app: 'countdown-calendar', version: 1, settings };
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
$('importFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const msg = $('ioMsg');
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'countdown-calendar' || typeof data.settings !== 'object') throw new Error('Not a Countdown Calendar export.');
    settings = { ...defaults, ...data.settings };
    saveSettings();
    let done = 0, skipped = 0;
    if (Array.isArray(data.cards) && data.cards.length) {
      if (!token) throw new Error('Settings imported. Sign in, then import again to restore card data.');
      for (const c of data.cards) {
        const it = events.find((i) => i.calId === c.calId && i.masterId === c.id);
        if (!it) { skipped++; continue; }
        await writeMeta(it, { cdStyle: c.cdStyle, cdTracked: c.cdTracked }); done++;
      }
    }
    msg.textContent = `Imported settings${data.cards ? `; ${done} cards restored, ${skipped} not found` : ''}.`;
    openSettings(); if (token) load(); else render();
  } catch (err) { msg.textContent = err.message; }
};

loadCache();
render();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (window.google) initAuth();
