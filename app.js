'use strict';

const SCOPES = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events';
const API = 'https://www.googleapis.com/calendar/v3';
const $ = (id) => document.getElementById(id);

const defaults = { clientId: '', tag: 'countdown', calendars: {}, maxPast: '', maxFuture: 730, local: {}, scenes: true, order: 'soonest', sinceWindow: 14, size: 'auto' };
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
  token = null; events = [];
  sessionStorage.removeItem('cd.token'); localStorage.removeItem('cd.signedIn');
  $('signin').hidden = false; $('signout').hidden = true; $('refresh').hidden = true; $('addBtn').hidden = true; $('holBtn').hidden = true;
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
  const text = await r.text(); // DELETE returns an empty body
  return text ? JSON.parse(text) : null;
}

// ---------- data ----------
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
    const timeMin = new Date(now - (settings.maxPast === '' ? 3650 : settings.maxPast) * 864e5).toISOString();
    const timeMax = new Date(now + (settings.maxFuture || 730) * 864e5).toISOString();
    const re = tagRegex();
    const out = [];
    await Promise.all(calendars.map(async (cal) => {
      const mode = settings.calendars[cal.id] || 'off';
      if (mode === 'off' || mode === 'hide') return;
      // Window of expanded instances, plus the unexpanded list for series masters and old one-off events.
      const [inst, base] = await Promise.all([
        listAll(cal.id, { singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax }),
        listAll(cal.id, { singleEvents: 'false', maxResults: '2500' }).catch(() => []),
      ]);
      const masters = new Map(base.filter((e) => e.recurrence).map((e) => [e.id, e]));
      const windowStart = new Date(timeMin).getTime();
      const old = settings.maxPast === '' ? base.filter((e) => !e.recurrence && !e.recurringEventId && e.start && startMs(e) < windowStart) : [];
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
    // Locally created events stay until the server list includes them.
    for (const p of pendingAdds.splice(0)) {
      if (out.some((i) => i.ev.id === p.ev.id || i.ev.recurringEventId === p.ev.id)) continue;
      out.push(p); stillPending.push(p);
    }
    pendingAdds.push(...stillPending.splice(0));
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
    const series = item.priv && item.priv.cdSeries;
    const key = item.ev.recurringEventId ? item.calId + '|' + item.ev.recurringEventId : series && item.calId + '|s:' + series;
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

const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
const originOf = (item) => item.originDate || item.ev.start.date || null;
// Anniversary mode defaults on for birthday-like events unless the user chose explicitly.
const ANNIV_TITLE = /birthday|b-?day|anniversary/i;
function autoAnniv(item) {
  if (!originOf(item) || !item.ev.start.date) return false;
  return item.ev.eventType === 'birthday' || ANNIV_TITLE.test(item.ev.summary || '')
    || (item.recurrence || []).some((r) => /FREQ=YEARLY/i.test(r));
}
const effAnniv = (item) => (item.style.anniv === undefined ? autoAnniv(item) : !!item.style.anniv);
const isAnniv = (item) => !!(originOf(item) && effAnniv(item));
// Contacts/Google birthdays without a birth year use a placeholder year (e.g. 1604).
const hasRealYear = (origin) => parseDate(origin).y > 1900;
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
function nextAnniv(origin) {
  const { m, d } = parseDate(origin);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  // Feb 29 falls on Feb 28 in non-leap years.
  const at = (y) => new Date(y, m - 1, m === 2 && d === 29 && !isLeap(y) ? 28 : d);
  let n = at(t.getFullYear());
  if (n < t) n = at(t.getFullYear() + 1);
  return n.getTime();
}
function prevAnniv(origin) { // most recent occurrence on or before today
  const { m, d } = parseDate(origin);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const at = (y) => new Date(y, m - 1, m === 2 && d === 29 && !isLeap(y) ? 28 : d);
  const n = at(t.getFullYear());
  return (n <= t ? n : at(t.getFullYear() - 1)).getTime();
}
const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

function format(item, now) {
  if (isAnniv(item)) {
    const o = parseDate(originOf(item));
    if (!hasRealYear(originOf(item))) {
      const until = dayDiff(nextAnniv(originOf(item)));
      return { text: until === 0 ? 'Today' : plural(until, 'day'), past: false, today: until === 0 };
    }
    const firstMs = new Date(o.y, o.m - 1, o.d).getTime();
    const sinceFirst = -dayDiff(firstMs);
    if (sinceFirst >= 0) {
      const nextMs = nextAnniv(originOf(item)), lastMs = prevAnniv(originOf(item));
      const until = dayDiff(nextMs), sinceLast = -dayDiff(lastMs);
      const win = item.style.window !== undefined && item.style.window !== '' ? +item.style.window : (settings.sinceWindow ?? 14);
      const showSince = sinceLast <= win; // recent enough to lead with "since last"
      const ago = (n) => (n === 0 ? 'today' : plural(n, 'day') + ' ago');
      const years = new Date(lastMs).getFullYear() - o.y; // completed years as of the last occurrence
      const lines = [`🎂 ${plural(years, 'year')} · ${years + 1} on ${fmtDate(nextMs)}`];
      if (!showSince) lines.push(sinceLast >= 0 && lastMs !== firstMs ? `Last: ${fmtDate(lastMs)} · ${ago(sinceLast)}` : null);
      else lines.push(until === 0 ? '🎉 Today!' : `Next: ${fmtDate(nextMs)} · in ${plural(until, 'day')}`);
      if (lastMs !== firstMs || !showSince) lines.push(`First: ${fmtDate(firstMs)} · ${ago(sinceFirst)}`);
      const sub = lines.filter(Boolean).join('\n');
      if (showSince) return { text: sinceLast === 0 ? 'Today' : plural(sinceLast, 'day'), past: true, today: sinceLast === 0, sub };
      return { text: until === 0 ? 'Today' : plural(until, 'day'), past: false, today: until === 0, sub };
    }
  }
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
function mdInline(src) {
  const codes = [];
  let s = esc(src).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

// Small, safe subset: everything is escaped first; only http(s) links are allowed.
function markdown(text) {
  let t = String(text || '').replace(/\r\n?/g, '\n');
  if (/<(br|p|div|li|ul|ol|a|b|i|u|strong|em)\b/i.test(t)) { // Google Calendar's own editor stores HTML
    t = t.replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gis, '[$2]($1)')
      .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|ul|ol)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
      .replace(/<(b|strong)>(.*?)<\/\1>/gis, '**$2**').replace(/<(i|em)>(.*?)<\/\1>/gis, '*$2*')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  }
  const out = [];
  let list = null, para = [], code = null;
  const flush = () => { if (para.length) out.push('<p>' + para.map(mdInline).join('<br>') + '</p>'); para = []; };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of t.split('\n')) {
    if (/^```/.test(line)) {
      if (code) { out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else { flush(); closeList(); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
    let m;
    if (!line.trim()) { flush(); closeList(); }
    else if ((m = line.match(/^(#{1,4})\s+(.*)/))) { flush(); closeList(); out.push(`<h${m[1].length + 2}>${mdInline(m[2])}</h${m[1].length + 2}>`); }
    else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); closeList(); out.push('<hr>'); }
    else if ((m = line.match(/^\s*>\s?(.*)/))) { flush(); closeList(); out.push(`<blockquote>${mdInline(m[1])}</blockquote>`); }
    else if ((m = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)/))) {
      flush();
      const kind = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${mdInline(m[2])}</li>`);
    } else { closeList(); para.push(line); }
  }
  if (code) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flush(); closeList();
  return out.join('');
}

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
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Timed events have no count-up: they disappear once their day has ended.
function expired(item) {
  if (isAllDay(item.ev)) return false;
  const ms = startMs(item.ev);
  const endOfDay = new Date(ms); endOfDay.setHours(24, 0, 0, 0);
  return Date.now() >= endOfDay.getTime();
}

// Anniversaries sort by their next occurrence.
function sortInfo(i) {
  const ms = startMs(i.ev);
  if (isAnniv(i)) {
    const o = parseDate(originOf(i));
    if (new Date(o.y, o.m - 1, o.d).getTime() <= Date.now()) return { ms: nextAnniv(originOf(i)), upcoming: true };
  }
  // All-day events happening today still count as upcoming.
  return { ms, upcoming: isAllDay(i.ev) ? dayDiff(ms) >= 0 : ms >= Date.now() };
}

let searchText = '';
function matchesSearch(i) {
  if (!searchText) return true;
  const src = i.master || i.ev;
  const hay = [i.style.name, i.ev.summary, src.description, src.location, i.calName].join(' ').toLowerCase();
  return searchText.split(/\s+/).every((w) => hay.includes(w));
}
$('search').oninput = (e) => { searchText = e.target.value.trim().toLowerCase(); render(); };

function visible() {
  return events
    .filter((i) => !i.style.hidden && !expired(i) && matchesSearch(i))
    .sort((a, b) => {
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

async function cycleSize(item) {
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
  if (!list.length && token) setStatus('No events found. Check Settings (calendars / tag).');
  else if (!token) setStatus(settings.clientId ? 'Sign in to see your countdowns.' : 'Open Settings and enter your Google OAuth client ID.');
  grid.innerHTML = list.map((item, idx) => {
    const st = item.style;
    // Anniversaries show their original date, not the nearest repeat.
    const when = isAllDay(item.ev) ? (isAnniv(item) ? originLabel(item) : item.ev.start.date) : new Date(item.ev.start.dateTime).toLocaleString();
    return `<article class="card ${sizeOf(st)}" data-i="${idx}" tabindex="0" role="button" aria-label="${esc(st.name || item.ev.summary || 'event')}" style="--accent:${esc(st.color || '#4f46e5')}">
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
    else if (e.target.closest('.grab')) cycleSize(item);
    else openDetail(item);
  };
  grid.onkeydown = (e) => {
    const card = e.target.closest('.card');
    if (!card || e.target !== card) return;
    const item = visible()[+card.dataset.i];
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(item); }
    else if (e.key === 'e') openEditor(item);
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
const pendingAdds = [];
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const writable = () => calendars.filter((c) => writableCal(c) && settings.calendars[c.id] !== 'hide');

function openEditor(item) {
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
  $('edFormat').value = st.format || 'auto';
  $('edSize').value = st.size || 'm';
  $('edHidden').checked = !!st.hidden;
  $('edAnniv').checked = adding ? false : effAnniv(item);
  $('edLook').value = st.scene === false ? 'none' : (st.look || 'auto');
  $('edSceneSeed').value = st.sceneSeed || '';
  $('edWindow').value = st.window === undefined ? '' : st.window;
  $('edError').textContent = '';
  $('edReset').hidden = adding;
  if (adding) $('edTracked').checked = true;
  else {
    const priv = item.priv || {};
    $('edTracked').checked = priv.cdTracked === '1' || tagRegex().test(item.ev.summary || '') || tagRegex().test(item.ev.description || '');
  }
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
    name: $('edName').value.trim(), emoji: $('edEmoji').value.trim(),
    format: $('edFormat').value, size: $('edSize').value, hidden: $('edHidden').checked,
  };
  // Only pin a color once chosen; otherwise the generated accent applies.
  if ((editing && editing.style.color) || $('edColor').value !== '#4f46e5') style.color = $('edColor').value;
  // Only pin the choice when it differs from the automatic default.
  const auto = editing ? autoAnniv(editing) : false;
  if ($('edLook').value !== 'auto') style.look = $('edLook').value;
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
  $('scenes').checked = settings.scenes !== false;
  $('order').value = settings.order || 'soonest';
  $('sinceWindow').value = settings.sinceWindow ?? 14;
  const list = $('calList');
  if (calendars.length) {
    list.innerHTML = calendars.map((c) => `<div class="cal"><span>${esc(c.summary)}</span>
      <select data-id="${esc(c.id)}">${['off', 'tag', 'all', 'hide'].map((m) =>
        `<option value="${m}" ${settings.calendars[c.id] === m ? 'selected' : ''}>${{ off: 'Off', tag: 'Tag only', all: 'Show all', hide: 'Hide (also from editor)' }[m]}</option>`).join('')}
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
  settings.order = $('order').value;
  settings.sinceWindow = $('sinceWindow').value === '' ? 14 : Math.max(0, +$('sinceWindow').value);
  document.querySelectorAll('#calList select').forEach((s) => { settings.calendars[s.dataset.id] = s.value; });
  saveSettings();
  $('settings').close();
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

render();
if (window.google) initAuth();
