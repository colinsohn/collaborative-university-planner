import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAYS_IN_WEEK,
  SLOT_END_HOUR,
  SLOT_START_HOUR,
  computeTotalHours,
  findConflictingSession,
  formatDateInput,
  formatTimeInput,
  getSessionsInSlot,
  getSlotRangeMs,
  getWeekDays,
  getWeekStartMs,
  intervalsOverlap,
  moveGridFocus,
  parseDateTimeRangeToMs,
  type StudySession,
} from '../web/src/calendar.ts';

test('weekly grid calculation starts on Monday and generates 7 consecutive local days', () => {
  // Wednesday, Jan 14, 2026 at 14:30 local time.
  const wed = new Date(2026, 0, 14, 14, 30, 0, 0).getTime();
  const weekStart = getWeekStartMs(wed);
  const startDate = new Date(weekStart);
  assert.equal(startDate.getDay(), 1); // Monday
  assert.equal(formatDateInput(weekStart), '2026-01-12');
  assert.equal(formatTimeInput(weekStart), '00:00');

  const days = getWeekDays(weekStart);
  assert.equal(days.length, DAYS_IN_WEEK);
  assert.equal(days[0].shortName, 'Mon');
  assert.equal(days[0].isoDate, '2026-01-12');
  assert.equal(days[6].shortName, 'Sun');
  assert.equal(days[6].isoDate, '2026-01-18');
});

test('half-open [start, end) overlap detection allows touching endpoints and flags overlaps', () => {
  assert.equal(intervalsOverlap(1000, 2000, 2000, 3000), false);
  assert.equal(intervalsOverlap(2000, 3000, 1000, 2000), false);
  assert.equal(intervalsOverlap(1000, 2000, 1999, 3000), true);
  assert.equal(intervalsOverlap(1000, 2000, 1200, 1800), true);

  const sessions: StudySession[] = [
    { id: '1', title: 'Algorithms', start: 1000, end: 2000, version: 1 },
    { id: '2', title: 'Databases', start: 2000, end: 3000, version: 1 },
  ];

  // Touching boundary [3000, 4000) has no conflict.
  assert.equal(findConflictingSession(sessions, 3000, 4000), null);
  // Overlapping [1500, 2500) conflicts with Algorithms.
  assert.equal(findConflictingSession(sessions, 1500, 2500)?.id, '1');
  // Self-exclusion when editing session '1' in-place.
  assert.equal(findConflictingSession(sessions, 1000, 2000, '1'), null);
});

test('parseDateTimeRangeToMs validates calendar dates and enforces end > start', () => {
  const valid = parseDateTimeRangeToMs('2026-01-12', '09:00', '10:30');
  assert.ok('start' in valid);
  assert.equal(valid.end - valid.start, 90 * 60 * 1000);

  // Equal or reversed times are rejected.
  assert.ok('error' in parseDateTimeRangeToMs('2026-01-12', '10:00', '10:00'));
  assert.ok('error' in parseDateTimeRangeToMs('2026-01-12', '11:00', '10:00'));

  // Non-existent rollover date (Feb 31) is rejected.
  assert.ok('error' in parseDateTimeRangeToMs('2026-02-31', '09:00', '10:00'));

  // Malformed strings are rejected.
  assert.ok('error' in parseDateTimeRangeToMs('bad', '09:00', '10:00'));
});

test('roving-tabindex keyboard grid navigation clamps cleanly at grid boundaries', () => {
  assert.deepEqual(moveGridFocus({ dayIndex: 0, hour: 9 }, 'ArrowRight'), {
    dayIndex: 1,
    hour: 9,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 0, hour: 9 }, 'ArrowLeft'), {
    dayIndex: 0,
    hour: 9,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 6, hour: 9 }, 'ArrowRight'), {
    dayIndex: 6,
    hour: 9,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 2, hour: SLOT_START_HOUR }, 'ArrowUp'), {
    dayIndex: 2,
    hour: SLOT_START_HOUR,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 2, hour: SLOT_END_HOUR - 1 }, 'ArrowDown'), {
    dayIndex: 2,
    hour: SLOT_END_HOUR - 1,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 3, hour: 12 }, 'Home'), { dayIndex: 0, hour: 12 });
  assert.deepEqual(moveGridFocus({ dayIndex: 3, hour: 12 }, 'End'), { dayIndex: 6, hour: 12 });
  assert.deepEqual(moveGridFocus({ dayIndex: 3, hour: 12 }, 'PageUp'), {
    dayIndex: 3,
    hour: SLOT_START_HOUR,
  });
  assert.deepEqual(moveGridFocus({ dayIndex: 3, hour: 12 }, 'PageDown'), {
    dayIndex: 3,
    hour: SLOT_END_HOUR - 1,
  });
  assert.equal(moveGridFocus({ dayIndex: 3, hour: 12 }, 'Escape'), null);
});

test('slot lookup and weekly hour aggregation respect half-open slot boundaries', () => {
  const weekStart = getWeekStartMs(new Date(2026, 0, 12, 12, 0, 0, 0).getTime());
  const mon9 = getSlotRangeMs(weekStart, 0, 9);
  const mon10 = getSlotRangeMs(weekStart, 0, 10);
  const sessions: StudySession[] = [
    { id: '1', title: 'CS 118', start: mon9.start, end: mon9.end, version: 1 },
    { id: '2', title: 'CS 131', start: mon10.start, end: mon10.end + 30 * 60 * 1000, version: 1 },
  ];

  // 09:00–10:00 slot contains ONLY CS 118, NOT CS 131 starting at 10:00.
  const at9 = getSessionsInSlot(sessions, weekStart, 0, 9);
  assert.deepEqual(
    at9.map((s) => s.id),
    ['1'],
  );

  // 10:00–11:00 slot contains ONLY CS 131.
  const at10 = getSessionsInSlot(sessions, weekStart, 0, 10);
  assert.deepEqual(
    at10.map((s) => s.id),
    ['2'],
  );

  // Total duration = 1.0 + 1.5 = 2.5 hours.
  assert.equal(computeTotalHours(sessions), 2.5);
});
