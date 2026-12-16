import test from 'node:test';
import assert from 'node:assert/strict';
import { setClock, isLeap, nextAnniv, prevAnniv, hasRealYear, autoAnniv, isAnniv, format, sortInfo, dayDiff, dateParts } from '../dates.js';
import { markdown } from '../markdown.js';
import { execFileSync } from 'node:child_process';

const at = (y, m, d, h = 12) => setClock(() => new Date(y, m - 1, d, h).getTime());
const day = (y, m, d) => new Date(y, m - 1, d).getTime();
const allDay = (date, extra = {}) => ({ ev: { start: { date }, end: { date }, summary: 'x' }, style: {}, recurrence: [], ...extra });

test('leap years', () => {
  assert.deepEqual([2024, 1900, 2000, 2026].map(isLeap), [true, false, true, false]);
});

test('Feb 29 falls on Feb 28 in non-leap years, Feb 29 in leap years', () => {
  at(2026, 1, 10);
  assert.equal(nextAnniv('2000-02-29'), day(2026, 2, 28));
  at(2027, 12, 1);
  assert.equal(nextAnniv('2000-02-29'), day(2028, 2, 29));
  at(2026, 3, 1);
  assert.equal(prevAnniv('2000-02-29'), day(2026, 2, 28));
});

test('occurrence today counts as both next and previous', () => {
  at(2026, 5, 5, 18);
  assert.equal(nextAnniv('1990-05-05'), day(2026, 5, 5));
  assert.equal(prevAnniv('1990-05-05'), day(2026, 5, 5));
});

test('year rollover', () => {
  at(2026, 12, 15);
  assert.equal(nextAnniv('1990-01-02'), day(2027, 1, 2));
  at(2026, 1, 1);
  assert.equal(prevAnniv('1990-12-31'), day(2025, 12, 31));
});

test('placeholder years (<= 1900) are not real', () => {
  assert.equal(hasRealYear('1604-05-05'), false);
  assert.equal(hasRealYear('1900-05-05'), false);
  assert.equal(hasRealYear('1901-05-05'), true);
});

test('placeholder-year birthday shows only days until next', () => {
  at(2026, 5, 1);
  const it = allDay('1604-05-05', { ev: { eventType: 'birthday', start: { date: '1604-05-05' }, summary: 'Sam' } });
  const f = format(it, Date.now());
  assert.equal(f.text, '4 days'); assert.equal(f.past, false); assert.equal(f.sub, undefined);
});

test('anniversary leads with since inside the window, until outside', () => {
  const it = allDay('1990-05-05', { recurrence: ['RRULE:FREQ=YEARLY'] });
  at(2026, 5, 10);
  let f = format(it, Date.now(), 14);
  assert.equal(f.past, true); assert.equal(f.text, '5 days');
  at(2026, 6, 1);
  f = format(it, Date.now(), 14);
  assert.equal(f.past, false); assert.equal(f.text, '338 days');
  assert.match(f.sub, /36 years · 37 on/);
});

test('auto anniversary detection', () => {
  assert.equal(autoAnniv(allDay('2000-01-01', { ev: { start: { date: '2000-01-01' }, summary: "Mom's Birthday" } })), true);
  assert.equal(autoAnniv(allDay('2000-01-01', { recurrence: ['RRULE:FREQ=YEARLY'] })), true);
  assert.equal(autoAnniv(allDay('2030-01-01')), false);
  assert.equal(isAnniv(allDay('2030-01-01', { style: { anniv: true } })), true);
});

test('plain all-day events count days until/since, and today', () => {
  at(2026, 1, 10);
  assert.equal(format(allDay('2026-01-20'), Date.now()).text, '10 days');
  assert.equal(format(allDay('2026-01-05'), Date.now()).past, true);
  assert.equal(format(allDay('2026-01-10'), Date.now()).text, 'Today');
  assert.equal(dayDiff(day(2026, 1, 11)), 1);
});

test('sorting: anniversaries by next occurrence, today is upcoming', () => {
  at(2026, 5, 10);
  const bday = sortInfo(allDay('1990-05-05', { recurrence: ['RRULE:FREQ=YEARLY'] }));
  assert.equal(bday.ms, day(2027, 5, 5)); assert.equal(bday.upcoming, true);
  assert.equal(sortInfo(allDay('2026-05-10')).upcoming, true);
  assert.equal(sortInfo(allDay('2026-05-09')).upcoming, false);
});

test('markdown escapes HTML and only allows http(s) links', () => {
  const h = markdown('**b** <script>x</script> [a](javascript:alert(1)) [ok](https://e.com)');
  assert.ok(!h.includes('<script>'));
  assert.ok(!/href="javascript/.test(h));
  assert.ok(h.includes('<strong>b</strong>') && h.includes('href="https://e.com"'));
});

test('weeks cornerstone includes whole years and months in the total', () => {
  const config = { cornerstone: 'weeks', units: ['weeks', 'days'] };
  assert.deepEqual(dateParts(day(2025, 1, 1), day(2026, 2, 14), config), [
    { unit: 'weeks', count: 58 }, { unit: 'days', count: 3 },
  ]);
});

test('omitted units roll into the next visible remainder', () => {
  const config = { cornerstone: 'years', units: ['years', 'days'] };
  assert.deepEqual(dateParts(day(2024, 1, 1), day(2025, 2, 10), config), [
    { unit: 'years', count: 1 }, { unit: 'days', count: 40 },
  ]);
});

test('month and year units require matching calendar dates', () => {
  const months = { cornerstone: 'months', units: ['months', 'days'] };
  assert.deepEqual(dateParts(day(2025, 1, 31), day(2025, 2, 28), months), [
    { unit: 'months', count: 0 }, { unit: 'days', count: 28 },
  ]);
  assert.deepEqual(dateParts(day(2025, 1, 31), day(2025, 3, 31), months), [
    { unit: 'months', count: 2 }, { unit: 'days', count: 0 },
  ]);
  assert.deepEqual(dateParts(day(2024, 2, 29), day(2025, 2, 28), { cornerstone: 'years', units: ['days'] }), [
    { unit: 'years', count: 0 }, { unit: 'days', count: 365 },
  ]);
});

test('sub-day precision is truncated and direction does not change totals', () => {
  const cfg = { cornerstone: 'hours', units: ['minutes', 'seconds'] };
  assert.deepEqual(dateParts(0, 3661999, cfg), [
    { unit: 'hours', count: 1 }, { unit: 'minutes', count: 1 }, { unit: 'seconds', count: 1 },
  ]);
  assert.deepEqual(dateParts(3661999, 0, cfg), dateParts(0, 3661999, cfg));
});

test('custom format retains anniversary target and default formats remain unchanged', () => {
  at(2026, 5, 10);
  const now = new Date(2026, 4, 10, 12).getTime();
  const item = allDay('1990-05-05', { recurrence: ['RRULE:FREQ=YEARLY'] });
  assert.equal(format(item, now, 14).text, '5 days');
  item.style.dateParts = { cornerstone: 'days', units: ['days', 'hours'] };
  assert.equal(format(item, now, 14).text, '5 days, 12 hours');
  assert.equal(format(item, now, 14).past, true);
});

test('custom all-day date parts use midnight for sub-day precision', () => {
  at(2026, 1, 10);
  const item = allDay('2026-01-11', { style: { dateParts: { cornerstone: 'hours', units: ['hours'] } } });
  assert.equal(format(item, new Date(2026, 0, 10, 12).getTime()).text, '12 hours');
});

test('calendar days and elapsed hours account for daylight saving time', () => {
  const script = `
    import { dateParts } from './dates.js';
    const from = new Date(2026, 2, 7, 12).getTime();
    const to = new Date(2026, 2, 8, 12).getTime();
    console.log(JSON.stringify([
      dateParts(from, to, { cornerstone: 'days', units: ['hours'] }),
      dateParts(from, to, { cornerstone: 'hours', units: [] }),
    ]));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8',
  }));
  assert.deepEqual(result, [[{ unit: 'days', count: 1 }, { unit: 'hours', count: 0 }], [{ unit: 'hours', count: 23 }]]);
});
