import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  SLOT_END_HOUR,
  SLOT_START_HOUR,
  computeTotalHours,
  formatHourLabel,
  formatSessionRange,
  formatTimeInput,
  formatWeekRangeLabel,
  getSessionsInSlot,
  getSessionsInWeek,
  getSlotRangeMs,
  getWeekDays,
  moveGridFocus,
  type GridCoordinate,
  type StudySession,
} from '../calendar.ts';

export type CalendarViewMode = 'grid' | 'agenda';

export interface WeekCalendarGridProps {
  weekStartMs: number;
  sessions: readonly StudySession[];
  viewMode: CalendarViewMode;
  onViewModeChange: (mode: CalendarViewMode) => void;
  onPrevWeek: () => void;
  onToday: () => void;
  onNextWeek: () => void;
  onCreateAtSlot: (startMs: number, endMs: number) => void;
  onEditSession: (session: StudySession) => void;
}

const HOURS = Array.from(
  { length: SLOT_END_HOUR - SLOT_START_HOUR },
  (_, idx) => SLOT_START_HOUR + idx,
);

export function WeekCalendarGrid({
  weekStartMs,
  sessions,
  viewMode,
  onViewModeChange,
  onPrevWeek,
  onToday,
  onNextWeek,
  onCreateAtSlot,
  onEditSession,
}: WeekCalendarGridProps) {
  const [focused, setFocused] = useState<GridCoordinate>({ dayIndex: 0, hour: 9 });
  const cellRefs = useRef(new Map<string, HTMLTableCellElement>());
  const shouldMoveFocusRef = useRef(false);

  const weekDays = getWeekDays(weekStartMs);
  const weekSessions = getSessionsInWeek(sessions, weekStartMs);
  const totalHours = computeTotalHours(weekSessions);

  useEffect(() => {
    if (!shouldMoveFocusRef.current) return;
    shouldMoveFocusRef.current = false;
    const key = `${focused.dayIndex}:${focused.hour}`;
    cellRefs.current.get(key)?.focus();
  }, [focused]);

  function handleCellKeyDown(
    event: KeyboardEvent<HTMLTableCellElement>,
    dayIndex: number,
    hour: number,
    slotSessions: StudySession[],
  ): void {
    const next = moveGridFocus({ dayIndex, hour }, event.key);
    if (next) {
      event.preventDefault();
      shouldMoveFocusRef.current = true;
      setFocused(next);
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (slotSessions.length > 0) {
        onEditSession(slotSessions[0]);
      } else {
        const range = getSlotRangeMs(weekStartMs, dayIndex, hour);
        onCreateAtSlot(range.start, range.end);
      }
    }
  }

  return (
    <section aria-label="Weekly calendar workspace">
      <div className="toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className="btn"
            onClick={onPrevWeek}
            aria-label="Previous week"
          >
            ← Prev
          </button>
          <button type="button" className="btn" onClick={onToday}>
            Today
          </button>
          <button
            type="button"
            className="btn"
            onClick={onNextWeek}
            aria-label="Next week"
          >
            Next →
          </button>
          <h2 className="week-heading">{formatWeekRangeLabel(weekStartMs)}</h2>
        </div>

        <div className="toolbar-group">
          <span className="badge" aria-label="Weekly summary">
            {weekSessions.length} {weekSessions.length === 1 ? 'session' : 'sessions'} ·{' '}
            {totalHours}h
          </span>
          <div role="group" aria-label="Calendar view mode" className="toolbar-group">
            <button
              type="button"
              className="btn"
              aria-pressed={viewMode === 'grid'}
              onClick={() => onViewModeChange('grid')}
            >
              Week Grid
            </button>
            <button
              type="button"
              className="btn"
              aria-pressed={viewMode === 'agenda'}
              onClick={() => onViewModeChange('agenda')}
            >
              Agenda List
            </button>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              const range = getSlotRangeMs(weekStartMs, focused.dayIndex, focused.hour);
              onCreateAtSlot(range.start, range.end);
            }}
          >
            + New Session
          </button>
        </div>
      </div>

      <p className="keyboard-help">
        Keyboard shortcuts: Arrow keys navigate the grid, Enter/Space creates or edits a slot,
        N opens a new session, T jumps to current week, [ / ] switches weeks.
      </p>

      {viewMode === 'grid' ? (
        <div className="calendar-grid-wrapper">
          <table
            className="calendar-grid"
            role="grid"
            aria-label={`Weekly study schedule for ${formatWeekRangeLabel(weekStartMs)}`}
          >
            <thead>
              <tr>
                <th scope="col" className="hour-col">
                  Time
                </th>
                {weekDays.map((day) => (
                  <th key={day.isoDate} scope="col">
                    {day.shortName} {day.dateLabel}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {HOURS.map((hour) => (
                <tr key={hour}>
                  <th scope="row" className="hour-col">
                    {formatHourLabel(hour)}
                  </th>
                  {weekDays.map((day) => {
                    const slotSessions = getSessionsInSlot(
                      sessions,
                      weekStartMs,
                      day.dayIndex,
                      hour,
                    );
                    const isFocused =
                      focused.dayIndex === day.dayIndex && focused.hour === hour;
                    const cellKey = `${day.dayIndex}:${hour}`;
                    const slotLabel =
                      slotSessions.length > 0
                        ? `${day.shortName} ${day.dateLabel} ${formatHourLabel(hour)}, ${slotSessions
                            .map((s) => `${s.title} (${formatTimeInput(s.start)}–${formatTimeInput(s.end)})`)
                            .join(', ')}`
                        : `${day.shortName} ${day.dateLabel} ${formatHourLabel(hour)}, empty slot`;

                    return (
                      <td
                        key={cellKey}
                        ref={(el) => {
                          if (el) cellRefs.current.set(cellKey, el);
                          else cellRefs.current.delete(cellKey);
                        }}
                        role="gridcell"
                        tabIndex={isFocused ? 0 : -1}
                        aria-label={slotLabel}
                        data-day-index={day.dayIndex}
                        data-hour={hour}
                        className={`grid-cell${isFocused ? ' grid-cell-focused' : ''}`}
                        onFocus={() => setFocused({ dayIndex: day.dayIndex, hour })}
                        onKeyDown={(e) => handleCellKeyDown(e, day.dayIndex, hour, slotSessions)}
                        onClick={() => {
                          setFocused({ dayIndex: day.dayIndex, hour });
                          if (slotSessions.length === 0) {
                            const range = getSlotRangeMs(weekStartMs, day.dayIndex, hour);
                            onCreateAtSlot(range.start, range.end);
                          }
                        }}
                      >
                        {slotSessions.map((session) => (
                          <button
                            key={session.id}
                            type="button"
                            className="session-chip"
                            tabIndex={-1}
                            onClick={(e) => {
                              e.stopPropagation();
                              onEditSession(session);
                            }}
                          >
                            {formatTimeInput(session.start)} {session.title}
                          </button>
                        ))}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <section aria-label="Agenda session list">
          {sessions.length === 0 ? (
            <p className="field-hint">
              No study sessions scheduled yet. Press N or select + New Session to schedule one.
            </p>
          ) : (
            <ul className="agenda-list">
              {sessions.map((session) => (
                <li key={session.id} className="agenda-item">
                  <div>
                    <strong>{session.title}</strong>
                    <div className="field-hint">
                      {formatSessionRange(session.start, session.end)} · v{session.version}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onEditSession(session)}
                  >
                    Edit
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
