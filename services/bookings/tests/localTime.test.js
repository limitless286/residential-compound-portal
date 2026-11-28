import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BOOKING_TIME_ZONE,
  addDaysToDate,
  dayOfWeekOfDate,
  localDateTimeToUtc,
  utcToLocalDate
} from '../src/utils/localTime.js';

test('the booking time zone is Africa/Cairo', () => {
  assert.equal(BOOKING_TIME_ZONE, 'Africa/Cairo');
});

test('localDateTimeToUtc converts Cairo wall-clock times across DST', () => {
  const cases = [
    ['winter UTC+2', '2026-01-15', '10:00', '2026-01-15T08:00:00.000Z'],
    ['summer UTC+3', '2026-07-15', '10:00', '2026-07-15T07:00:00.000Z'],
    ['last minute before the gap', '2026-04-23', '23:59', '2026-04-23T21:59:00.000Z'],
    ['first time after the gap', '2026-04-24', '01:00', '2026-04-23T22:00:00.000Z'],
    ['ambiguous time takes the earlier instant', '2026-10-29', '23:30', '2026-10-29T20:30:00.000Z'],
    ['first time after the overlap', '2026-10-30', '00:00', '2026-10-29T22:00:00.000Z']
  ];

  for (const [name, date, time, expected] of cases) {
    assert.equal(localDateTimeToUtc(date, time).toISOString(), expected, name);
  }
});

test('localDateTimeToUtc returns null for a time inside the spring-forward gap', () => {
  assert.equal(localDateTimeToUtc('2026-04-24', '00:30'), null);
  assert.equal(localDateTimeToUtc('2026-04-24', '00:00'), null);
});

test('localDateTimeToUtc uses the zone it is given', () => {
  assert.equal(
    localDateTimeToUtc('2026-07-15', '10:00', 'UTC').toISOString(),
    '2026-07-15T10:00:00.000Z'
  );
});

test('localDateTimeToUtc rejects invalid dates, times and zones', () => {
  const cases = [
    ['not a leap day', '2026-02-29', '10:00'],
    ['month 13', '2026-13-01', '10:00'],
    ['unpadded date', '2026-1-5', '10:00'],
    ['hour 24', '2026-01-15', '24:00'],
    ['unpadded hour', '2026-01-15', '9:00'],
    ['minute 60', '2026-01-15', '10:60'],
    ['date not a string', 20260115, '10:00'],
    ['time not a string', '2026-01-15', 1000]
  ];

  for (const [name, date, time] of cases) {
    assert.throws(() => localDateTimeToUtc(date, time), Error, name);
  }

  assert.throws(() => localDateTimeToUtc('2026-01-15', '10:00', 'Not/AZone'));
});

test('utcToLocalDate returns the Cairo calendar date of an instant', () => {
  const cases = [
    ['winter late evening is next day', '2026-01-15T22:30:00Z', '2026-01-16'],
    ['summer late evening is next day', '2026-07-15T21:30:00Z', '2026-07-16'],
    ['summer evening is same day', '2026-07-15T20:30:00Z', '2026-07-15']
  ];

  for (const [name, iso, expected] of cases) {
    assert.equal(utcToLocalDate(new Date(iso)), expected, name);
  }

  assert.throws(() => utcToLocalDate(new Date('not a date')));
  assert.throws(() => utcToLocalDate('2026-01-15T10:00:00Z'));
});

test('dayOfWeekOfDate counts 0 = Sunday to 6 = Saturday', () => {
  assert.equal(dayOfWeekOfDate('2026-11-28'), 6);
  assert.equal(dayOfWeekOfDate('2026-11-29'), 0);
  assert.equal(dayOfWeekOfDate('2026-11-30'), 1);
  assert.throws(() => dayOfWeekOfDate('2026-02-30'));
});

test('addDaysToDate does calendar arithmetic', () => {
  const cases = [
    ['across a month end', '2026-02-27', 2, '2026-03-01'],
    ['across a year end', '2026-12-31', 1, '2027-01-01'],
    ['into a leap day', '2028-02-28', 1, '2028-02-29'],
    ['backwards', '2026-03-01', -1, '2026-02-28'],
    ['zero days', '2026-11-28', 0, '2026-11-28']
  ];

  for (const [name, date, days, expected] of cases) {
    assert.equal(addDaysToDate(date, days), expected, name);
  }

  assert.throws(() => addDaysToDate('2026-11-28', 1.5));
  assert.throws(() => addDaysToDate('2026-11-28', '1'));
  assert.throws(() => addDaysToDate('2026-02-30', 1));
});
