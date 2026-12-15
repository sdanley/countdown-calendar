import test from 'node:test';
import assert from 'node:assert/strict';
import { setClock, isLeap, nextAnniv, prevAnniv, hasRealYear, autoAnniv, isAnniv, format, sortInfo, dayDiff } from '../dates.js';
import { markdown } from '../markdown.js';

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
