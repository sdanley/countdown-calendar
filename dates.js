// Pure date / anniversary logic (no DOM, no network) so it can be unit tested.
let clock = () => Date.now();
export const setClock = (fn) => { clock = fn; };
const today0 = () => { const t = new Date(clock()); t.setHours(0, 0, 0, 0); return t; };

export const isAllDay = (ev) => !!ev.start.date;
export function startMs(ev) {
  if (isAllDay(ev)) { const [y, m, d] = ev.start.date.split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
  return new Date(ev.start.dateTime).getTime();
}

export function dayDiff(ms) { // calendar-day difference between local today and event day
  const a = today0();
  return Math.round((ms - a.getTime()) / 864e5);
}

export const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
export const originOf = (item) => item.originDate || item.ev.start.date || null;
// Anniversary mode defaults on for birthday-like events unless the user chose explicitly.
export const ANNIV_TITLE = /birthday|b-?day|anniversary/i;
export function autoAnniv(item) {
  if (!originOf(item) || !item.ev.start.date) return false;
  return item.ev.eventType === 'birthday' || ANNIV_TITLE.test(item.ev.summary || '')
    || (item.recurrence || []).some((r) => /FREQ=YEARLY/i.test(r));
}
export const effAnniv = (item) => (item.style.anniv === undefined ? autoAnniv(item) : !!item.style.anniv);
export const isAnniv = (item) => !!(originOf(item) && effAnniv(item));
// Contacts/Google birthdays without a birth year use a placeholder year (e.g. 1604).
export const hasRealYear = (origin) => parseDate(origin).y > 1900;
export const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export function nextAnniv(origin) {
  const { m, d } = parseDate(origin);
  const t = today0();
  // Feb 29 falls on Feb 28 in non-leap years.
  const at = (y) => new Date(y, m - 1, m === 2 && d === 29 && !isLeap(y) ? 28 : d);
  let n = at(t.getFullYear());
  if (n < t) n = at(t.getFullYear() + 1);
  return n.getTime();
}
export function prevAnniv(origin) { // most recent occurrence on or before today
  const { m, d } = parseDate(origin);
  const t = today0();
  const at = (y) => new Date(y, m - 1, m === 2 && d === 29 && !isLeap(y) ? 28 : d);
  const n = at(t.getFullYear());
  return (n <= t ? n : at(t.getFullYear() - 1)).getTime();
}
export const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
export const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

export const DATE_UNITS = ['years', 'months', 'weeks', 'days', 'hours', 'minutes', 'seconds'];

// Add calendar months without inventing a day that does not exist in the target month.
function matchingMonth(date, months) {
  const index = date.getFullYear() * 12 + date.getMonth() + months;
  const year = Math.floor(index / 12), month = index - year * 12;
  const result = new Date(date);
  result.setDate(1);
  result.setFullYear(year, month, 1);
  result.setDate(date.getDate());
  return result.getMonth() === month && result.getFullYear() === year ? result : null;
}

export function dateParts(from, to, config) {
  const first = DATE_UNITS.indexOf(config?.cornerstone);
  if (first < 0 || !Array.isArray(config.units)) throw new Error('Invalid date-part format');
  const enabled = DATE_UNITS.filter((unit, i) => i >= first && (i === first || config.units.includes(unit)));
  let cursor = new Date(Math.min(from, to));
  const end = new Date(Math.max(from, to));
  if (!Number.isFinite(cursor.getTime()) || !Number.isFinite(end.getTime())) throw new Error('Invalid date');
  const result = [];
  for (const unit of enabled) {
    let count = 0;
    if (unit === 'years' || unit === 'months') {
      const step = unit === 'years' ? 12 : 1;
      const months = (end.getFullYear() - cursor.getFullYear()) * 12 + end.getMonth() - cursor.getMonth();
      count = Math.floor(months / step);
      let candidate = matchingMonth(cursor, count * step);
      while (count > 0 && (!candidate || candidate > end)) candidate = matchingMonth(cursor, --count * step);
      if (candidate) cursor = candidate;
    } else if (unit === 'weeks' || unit === 'days') {
      const ordinal = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5;
      const step = unit === 'weeks' ? 7 : 1;
      count = Math.floor((ordinal(end) - ordinal(cursor)) / step);
      const advance = (n) => { const d = new Date(cursor); d.setDate(d.getDate() + n * step); return d; };
      let candidate = advance(count);
      while (count > 0 && candidate > end) candidate = advance(--count);
      cursor = candidate;
    } else {
      const duration = { hours: 3600000, minutes: 60000, seconds: 1000 }[unit];
      count = Math.floor((end - cursor) / duration);
      cursor = new Date(cursor.getTime() + count * duration);
    }
    result.push({ unit, count });
  }
  return result;
}

function customText(item, target, now, fallback) {
  const config = item.style.dateParts;
  if (!config) return fallback;
  const first = DATE_UNITS.indexOf(config.cornerstone);
  if (first < 0 || !Array.isArray(config.units)) return fallback;
  const hasSubday = DATE_UNITS.slice(4).some((u, i) => i + 4 >= first && (u === config.cornerstone || config.units.includes(u)));
  const current = new Date(now);
  if (isAllDay(item.ev) && !hasSubday) current.setHours(0, 0, 0, 0);
  return dateParts(current.getTime(), target, config)
    .map(({ unit, count }) => plural(count, unit.slice(0, -1))).join(', ');
}

export function format(item, now, sinceWindow = 14) {
  if (isAnniv(item)) {
    const o = parseDate(originOf(item));
    if (!hasRealYear(originOf(item))) {
      const until = dayDiff(nextAnniv(originOf(item)));
      return { text: customText(item, nextAnniv(originOf(item)), now, until === 0 ? 'Today' : plural(until, 'day')), past: false, today: until === 0 };
    }
    const firstMs = new Date(o.y, o.m - 1, o.d).getTime();
    const sinceFirst = -dayDiff(firstMs);
    if (sinceFirst >= 0) {
      const nextMs = nextAnniv(originOf(item)), lastMs = prevAnniv(originOf(item));
      const until = dayDiff(nextMs), sinceLast = -dayDiff(lastMs);
      const win = item.style.window !== undefined && item.style.window !== '' ? +item.style.window : sinceWindow;
      const showSince = sinceLast <= win; // recent enough to lead with "since last"
      const ago = (n) => (n === 0 ? 'today' : plural(n, 'day') + ' ago');
      const years = new Date(lastMs).getFullYear() - o.y; // completed years as of the last occurrence
      const lines = [`🎂 ${plural(years, 'year')} · ${years + 1} on ${fmtDate(nextMs)}`];
      if (!showSince) lines.push(sinceLast >= 0 && lastMs !== firstMs ? `Last: ${fmtDate(lastMs)} · ${ago(sinceLast)}` : null);
      else lines.push(until === 0 ? '🎉 Today!' : `Next: ${fmtDate(nextMs)} · in ${plural(until, 'day')}`);
      if (lastMs !== firstMs || !showSince) lines.push(`First: ${fmtDate(firstMs)} · ${ago(sinceFirst)}`);
      const sub = lines.filter(Boolean).join('\n');
      if (showSince) return { text: customText(item, lastMs, now, sinceLast === 0 ? 'Today' : plural(sinceLast, 'day')), past: true, today: sinceLast === 0, sub };
      return { text: customText(item, nextMs, now, until === 0 ? 'Today' : plural(until, 'day')), past: false, today: until === 0, sub };
    }
  }
  const ms = startMs(item.ev);
  const fmt = item.style.format || 'auto';
  const allDay = isAllDay(item.ev);
  if (!allDay && ms <= now) return { text: 'Started', past: true, today: true };
  if (item.style.dateParts) {
    const d = allDay ? dayDiff(ms) : null;
    return { text: customText(item, ms, now, ''), past: allDay ? d < 0 : ms < now, today: allDay && d === 0 };
  }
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

export function expired(item) {
  if (isAllDay(item.ev)) return false;
  const ms = startMs(item.ev);
  const endOfDay = new Date(ms); endOfDay.setHours(24, 0, 0, 0);
  return clock() >= endOfDay.getTime();
}

// Anniversaries sort by their next occurrence.
export function sortInfo(i) {
  const ms = startMs(i.ev);
  if (isAnniv(i)) {
    const o = parseDate(originOf(i));
    if (new Date(o.y, o.m - 1, o.d).getTime() <= clock()) return { ms: nextAnniv(originOf(i)), upcoming: true };
  }
  // All-day events happening today still count as upcoming.
  return { ms, upcoming: isAllDay(i.ev) ? dayDiff(ms) >= 0 : ms >= clock() };
}

export const pad = (n) => String(n).padStart(2, '0');
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
