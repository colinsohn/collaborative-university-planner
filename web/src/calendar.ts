export type StudySession = {
  id: string;
  title: string;
  start: number;
  end: number;
  version: number;
};

export type GridCoordinate = {
  dayIndex: number; // 0 (Mon) .. 6 (Sun)
  hour: number; // SLOT_START_HOUR .. SLOT_END_HOUR - 1
};

export const DAYS_IN_WEEK = 7;
export const SLOT_START_HOUR = 6;
export const SLOT_END_HOUR = 22; // Exclusive last hour slot starts at 21:00
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const DAY_SHORT_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/**
 * Returns local midnight (00:00:00.000) of the Monday for the week containing `epochMs`.
 */
export function getWeekStartMs(epochMs: number): number {
  const d = new Date(epochMs);
  d.setHours(0, 0, 0, 0);
  const jsDay = d.getDay(); // 0 = Sun, 1 = Mon, ... 6 = Sat
  const mondayOffset = (jsDay + 6) % 7;
  d.setDate(d.getDate() - mondayOffset);
  return d.getTime();
}

export function addDaysLocal(baseMidnightMs: number, deltaDays: number): number {
  const d = new Date(baseMidnightMs);
  d.setDate(d.getDate() + deltaDays);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function getSlotRangeMs(weekStartMs: number, dayIndex: number, hour: number): {
  start: number;
  end: number;
} {
  const dayStart = new Date(addDaysLocal(weekStartMs, dayIndex));
  dayStart.setHours(hour, 0, 0, 0);
  const start = dayStart.getTime();
  const endDate = new Date(dayStart.getTime());
  endDate.setHours(hour + 1, 0, 0, 0);
  return { start, end: endDate.getTime() };
}

export function getWeekDays(weekStartMs: number): Array<{
  dayIndex: number;
  dateMs: number;
  shortName: string;
  dateLabel: string;
  isoDate: string;
}> {
  return Array.from({ length: DAYS_IN_WEEK }, (_, dayIndex) => {
    const dateMs = addDaysLocal(weekStartMs, dayIndex);
    const d = new Date(dateMs);
    return {
      dayIndex,
      dateMs,
      shortName: DAY_SHORT_NAMES[dayIndex],
      dateLabel: `${MONTH_SHORT_NAMES[d.getMonth()]} ${d.getDate()}`,
      isoDate: formatDateInput(dateMs),
    };
  });
}

export function formatWeekRangeLabel(weekStartMs: number): string {
  const start = new Date(weekStartMs);
  const end = new Date(addDaysLocal(weekStartMs, 6));
  const startMonth = MONTH_SHORT_NAMES[start.getMonth()];
  const endMonth = MONTH_SHORT_NAMES[end.getMonth()];
  if (start.getFullYear() === end.getFullYear()) {
    if (startMonth === endMonth) {
      return `${startMonth} ${start.getDate()}–${end.getDate()}, ${start.getFullYear()}`;
    }
    return `${startMonth} ${start.getDate()} – ${endMonth} ${end.getDate()}, ${start.getFullYear()}`;
  }
  return `${startMonth} ${start.getDate()}, ${start.getFullYear()} – ${endMonth} ${end.getDate()}, ${end.getFullYear()}`;
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateInput(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatTimeInput(epochMs: number): string {
  const d = new Date(epochMs);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatHourLabel(hour: number): string {
  return `${pad2(hour)}:00`;
}

export function formatSessionRange(startMs: number, endMs: number): string {
  const s = new Date(startMs);
  const e = new Date(endMs);
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate();
  if (sameDay) {
    return `${formatDateInput(startMs)} ${formatTimeInput(startMs)}–${formatTimeInput(endMs)}`;
  }
  return `${formatDateInput(startMs)} ${formatTimeInput(startMs)} – ${formatDateInput(endMs)} ${formatTimeInput(endMs)}`;
}

/**
 * Parses HTML date (`YYYY-MM-DD`) and time (`HH:MM`) inputs into a validated
 * half-open `[start, end)` epoch-millisecond interval matching backend invariants.
 */
export function parseDateTimeRangeToMs(
  dateStr: string,
  startTimeStr: string,
  endTimeStr: string,
): { start: number; end: number } | { error: string } {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const startMatch = /^(\d{2}):(\d{2})$/.exec(startTimeStr.trim());
  const endMatch = /^(\d{2}):(\d{2})$/.exec(endTimeStr.trim());
  if (!dateMatch || !startMatch || !endMatch) {
    return { error: 'Enter a valid date (YYYY-MM-DD) and start/end times (HH:MM).' };
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const sh = Number(startMatch[1]);
  const sm = Number(startMatch[2]);
  const eh = Number(endMatch[1]);
  const em = Number(endMatch[2]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || sh > 23 || sm > 59 || eh > 23 || em > 59) {
    return { error: 'Date or time components are out of range.' };
  }

  const startDate = new Date(year, month - 1, day, sh, sm, 0, 0);
  const endDate = new Date(year, month - 1, day, eh, em, 0, 0);

  // Reject calendar rollovers like 2026-02-31.
  if (
    startDate.getFullYear() !== year ||
    startDate.getMonth() !== month - 1 ||
    startDate.getDate() !== day
  ) {
    return { error: 'Selected calendar date does not exist.' };
  }

  const start = startDate.getTime();
  const end = endDate.getTime();
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return { error: 'End time must be strictly after start time.' };
  }

  return { start, end };
}

/**
 * Exact half-open interval overlap predicate matching `src/planner.ts` and
 * PostgreSQL `int8range(start_ms, end_ms, '[)') && ...`.
 * Touching endpoints (`a.end === b.start`) are strictly non-overlapping.
 */
export function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function findConflictingSession(
  sessions: readonly StudySession[],
  start: number,
  end: number,
  excludeSessionId?: string,
): StudySession | null {
  for (const s of sessions) {
    if (excludeSessionId && s.id === excludeSessionId) continue;
    if (intervalsOverlap(start, end, s.start, s.end)) {
      return s;
    }
  }
  return null;
}

export function getSessionsInSlot(
  sessions: readonly StudySession[],
  weekStartMs: number,
  dayIndex: number,
  hour: number,
): StudySession[] {
  const { start, end } = getSlotRangeMs(weekStartMs, dayIndex, hour);
  return sessions.filter((s) => intervalsOverlap(s.start, s.end, start, end));
}

export function getSessionsInWeek(
  sessions: readonly StudySession[],
  weekStartMs: number,
): StudySession[] {
  const weekEndMs = addDaysLocal(weekStartMs, DAYS_IN_WEEK);
  return sessions.filter((s) => intervalsOverlap(s.start, s.end, weekStartMs, weekEndMs));
}

export function computeTotalHours(sessions: readonly StudySession[]): number {
  const totalMs = sessions.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
  return Math.round((totalMs / HOUR_MS) * 100) / 100;
}

/**
 * Roving-tabindex WAI-ARIA grid keyboard navigation transition.
 * Returns the updated grid coordinate or `null` if the key is unhandled.
 */
export function moveGridFocus(
  current: GridCoordinate,
  key: string,
): GridCoordinate | null {
  const maxDay = DAYS_IN_WEEK - 1;
  const maxHour = SLOT_END_HOUR - 1;
  switch (key) {
    case 'ArrowRight':
      return { dayIndex: Math.min(maxDay, current.dayIndex + 1), hour: current.hour };
    case 'ArrowLeft':
      return { dayIndex: Math.max(0, current.dayIndex - 1), hour: current.hour };
    case 'ArrowDown':
      return { dayIndex: current.dayIndex, hour: Math.min(maxHour, current.hour + 1) };
    case 'ArrowUp':
      return { dayIndex: current.dayIndex, hour: Math.max(SLOT_START_HOUR, current.hour - 1) };
    case 'Home':
      return { dayIndex: 0, hour: current.hour };
    case 'End':
      return { dayIndex: maxDay, hour: current.hour };
    case 'PageUp':
      return { dayIndex: current.dayIndex, hour: SLOT_START_HOUR };
    case 'PageDown':
      return { dayIndex: current.dayIndex, hour: maxHour };
    default:
      return null;
  }
}
