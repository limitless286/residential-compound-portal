import assert from 'node:assert/strict';
import test from 'node:test';

import { calculateAvailableSlots } from '../src/services/availabilitySlots.js';
import { dayOfWeekOfDate } from '../src/utils/localTime.js';

const MONDAY = '2026-12-07';
const EARLY_NOW = new Date('2026-12-01T00:00:00Z');

function hoursFor(date, opensAt, closesAt) {
  return [{ dayOfWeek: dayOfWeekOfDate(date), opensAt, closesAt }];
}

function slots(overrides = {}) {
  return calculateAvailableSlots({
    date: MONDAY,
    durationMinutes: 60,
    allowedDurationMinutes: [60, 120],
    openingHours: hoursFor(MONDAY, '08:00', '12:00'),
    busyPeriods: [],
    now: EARLY_NOW,
    ...overrides
  });
}

function starts(result) {
  return result.map((slot) => `${slot.startAt}/${slot.endAt}`);
}

test('the test date is a Monday', () => {
  assert.equal(dayOfWeekOfDate(MONDAY), 1);
});

test('60-minute slots start every hour and end by closing time (winter, UTC+2)', () => {
  assert.deepEqual(starts(slots()), [
    '2026-12-07T06:00:00.000Z/2026-12-07T07:00:00.000Z',
    '2026-12-07T07:00:00.000Z/2026-12-07T08:00:00.000Z',
    '2026-12-07T08:00:00.000Z/2026-12-07T09:00:00.000Z',
    '2026-12-07T09:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
});

test('120-minute slots must also end by closing time', () => {
  assert.deepEqual(starts(slots({ durationMinutes: 120 })), [
    '2026-12-07T06:00:00.000Z/2026-12-07T08:00:00.000Z',
    '2026-12-07T07:00:00.000Z/2026-12-07T09:00:00.000Z',
    '2026-12-07T08:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
});

test('a day without opening hours has no slots', () => {
  assert.deepEqual(slots({ openingHours: hoursFor('2026-12-08', '08:00', '12:00') }), []);
  assert.deepEqual(slots({ openingHours: [] }), []);
});

test('slots start from a half-hour opening time', () => {
  assert.deepEqual(starts(slots({ openingHours: hoursFor(MONDAY, '08:30', '11:00') })), [
    '2026-12-07T06:30:00.000Z/2026-12-07T07:30:00.000Z',
    '2026-12-07T07:30:00.000Z/2026-12-07T08:30:00.000Z'
  ]);
});

test('a booking removes only the slots it overlaps; touching edges do not clash', () => {
  const booking = { startAt: '2026-12-07T07:00:00.000Z', endAt: '2026-12-07T08:00:00.000Z' };

  assert.deepEqual(starts(slots({ busyPeriods: [booking] })), [
    '2026-12-07T06:00:00.000Z/2026-12-07T07:00:00.000Z',
    '2026-12-07T08:00:00.000Z/2026-12-07T09:00:00.000Z',
    '2026-12-07T09:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
  assert.deepEqual(starts(slots({ durationMinutes: 120, busyPeriods: [booking] })), [
    '2026-12-07T08:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
});

test('busy periods may be Dates or strings, in any order', () => {
  const result = slots({
    busyPeriods: [
      { startAt: new Date('2026-12-07T09:00:00Z'), endAt: new Date('2026-12-07T10:00:00Z') },
      { startAt: '2026-12-07T06:00:00Z', endAt: '2026-12-07T07:00:00Z' }
    ]
  });

  assert.deepEqual(starts(result), [
    '2026-12-07T07:00:00.000Z/2026-12-07T08:00:00.000Z',
    '2026-12-07T08:00:00.000Z/2026-12-07T09:00:00.000Z'
  ]);
});

test('a closure covering the day removes every slot', () => {
  const closure = { startAt: '2026-12-07T00:00:00Z', endAt: '2026-12-08T00:00:00Z' };
  assert.deepEqual(slots({ busyPeriods: [closure] }), []);
});

test('slots that have already started are left out', () => {
  assert.deepEqual(starts(slots({ now: new Date('2026-12-07T07:30:00Z') })), [
    '2026-12-07T08:00:00.000Z/2026-12-07T09:00:00.000Z',
    '2026-12-07T09:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
  assert.deepEqual(starts(slots({ now: new Date('2026-12-07T08:00:00Z') })), [
    '2026-12-07T09:00:00.000Z/2026-12-07T10:00:00.000Z'
  ]);
  assert.deepEqual(slots({ now: new Date('2026-12-08T00:00:00Z') }), []);
});

test('summer dates use UTC+3', () => {
  const date = '2026-07-15';
  const result = slots({
    date,
    openingHours: hoursFor(date, '10:00', '11:00'),
    now: new Date('2026-07-01T00:00:00Z')
  });

  assert.deepEqual(starts(result), ['2026-07-15T07:00:00.000Z/2026-07-15T08:00:00.000Z']);
});

test('on the spring-forward night the missing hour is skipped', () => {
  const date = '2026-04-24';
  const result = slots({
    date,
    openingHours: hoursFor(date, '00:00', '03:00'),
    now: new Date('2026-04-01T00:00:00Z')
  });

  assert.deepEqual(starts(result), [
    '2026-04-23T22:00:00.000Z/2026-04-23T23:00:00.000Z',
    '2026-04-23T23:00:00.000Z/2026-04-24T00:00:00.000Z'
  ]);
});

test('on the autumn night a slot may not run past the real closing time', () => {
  const date = '2026-10-29';
  const result = slots({
    date,
    openingHours: hoursFor(date, '22:00', '23:59'),
    now: new Date('2026-10-01T00:00:00Z')
  });

  assert.deepEqual(starts(result), ['2026-10-29T19:00:00.000Z/2026-10-29T20:00:00.000Z']);
});

test('invalid input is refused', () => {
  const cases = [
    ['duration not allowed', { durationMinutes: 90 }],
    ['duration as string', { durationMinutes: '60' }],
    ['allowed durations missing', { allowedDurationMinutes: undefined }],
    ['now not a Date', { now: '2026-12-01T00:00:00Z' }],
    ['now invalid', { now: new Date('bad') }],
    ['bad date', { date: '2026-02-30' }],
    ['opening hours not an array', { openingHours: null }],
    ['busy periods not an array', { busyPeriods: null }],
    ['busy period with a bad timestamp', { busyPeriods: [{ startAt: 'bad', endAt: '2026-12-07T08:00:00Z' }] }],
    ['busy period ending before it starts', { busyPeriods: [{ startAt: '2026-12-07T08:00:00Z', endAt: '2026-12-07T07:00:00Z' }] }],
    ['two entries for the same day', { openingHours: [...hoursFor(MONDAY, '08:00', '10:00'), ...hoursFor(MONDAY, '12:00', '14:00')] }],
    ['opening time not HH:MM', { openingHours: hoursFor(MONDAY, '8:00', '12:00') }],
    ['closing before opening', { openingHours: hoursFor(MONDAY, '12:00', '08:00') }]
  ];

  for (const [name, overrides] of cases) {
    assert.throws(() => slots(overrides), Error, name);
  }
});

test('the inputs are not changed', () => {
  const allowed = [60, 120];
  const openingHours = hoursFor(MONDAY, '08:00', '12:00');
  const busyPeriods = [{ startAt: '2026-12-07T07:00:00Z', endAt: '2026-12-07T08:00:00Z' }];
  const copies = JSON.stringify([allowed, openingHours, busyPeriods]);

  slots({ allowedDurationMinutes: allowed, openingHours, busyPeriods });

  assert.equal(JSON.stringify([allowed, openingHours, busyPeriods]), copies);
});
