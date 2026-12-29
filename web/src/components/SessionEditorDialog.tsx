import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api.ts';
import {
  findConflictingSession,
  formatDateInput,
  formatSessionRange,
  formatTimeInput,
  parseDateTimeRangeToMs,
  type StudySession,
} from '../calendar.ts';

export type EditorDraft =
  | { mode: 'create'; start: number; end: number }
  | { mode: 'edit'; session: StudySession };

export interface SessionEditorDialogProps {
  draft: EditorDraft;
  existingSessions: readonly StudySession[];
  onClose: () => void;
  onCreate: (input: { title: string; start: number; end: number }) => Promise<void>;
  onUpdate: (
    id: string,
    input: { title: string; start: number; end: number; version: number },
  ) => Promise<void>;
  onDelete: (id: string, version: number) => Promise<void>;
  onReloadSessions: () => Promise<StudySession[]>;
}

export function SessionEditorDialog({
  draft,
  existingSessions,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onReloadSessions,
}: SessionEditorDialogProps) {
  const initialStart = draft.mode === 'edit' ? draft.session.start : draft.start;
  const initialEnd = draft.mode === 'edit' ? draft.session.end : draft.end;

  const [title, setTitle] = useState(draft.mode === 'edit' ? draft.session.title : '');
  const [dateStr, setDateStr] = useState(formatDateInput(initialStart));
  const [startTime, setStartTime] = useState(formatTimeInput(initialStart));
  const [endTime, setEndTime] = useState(formatTimeInput(initialEnd));
  const [version, setVersion] = useState(draft.mode === 'edit' ? draft.session.version : 1);
  const [error, setError] = useState<string | null>(null);
  const [isStaleConflict, setIsStaleConflict] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const parsedRange = parseDateTimeRangeToMs(dateStr, startTime, endTime);
  const liveConflict =
    'start' in parsedRange
      ? findConflictingSession(
          existingSessions,
          parsedRange.start,
          parsedRange.end,
          draft.mode === 'edit' ? draft.session.id : undefined,
        )
      : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setIsStaleConflict(false);

    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 120) {
      setError('Title must be between 1 and 120 characters.');
      return;
    }

    if ('error' in parsedRange) {
      setError(parsedRange.error);
      return;
    }

    setSubmitting(true);
    try {
      if (draft.mode === 'create') {
        await onCreate({ title: trimmed, start: parsedRange.start, end: parsedRange.end });
      } else {
        await onUpdate(draft.session.id, {
          title: trimmed,
          start: parsedRange.start,
          end: parsedRange.end,
          version,
        });
      }
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setIsStaleConflict(err.isStaleVersion);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not save session.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (draft.mode !== 'edit') return;
    setError(null);
    setIsStaleConflict(false);
    setSubmitting(true);
    try {
      await onDelete(draft.session.id, version);
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setIsStaleConflict(err.isStaleVersion);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not delete session.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReloadLatest(): Promise<void> {
    setSubmitting(true);
    try {
      const fresh = await onReloadSessions();
      if (draft.mode === 'edit') {
        const latest = fresh.find((s) => s.id === draft.session.id);
        if (!latest) {
          onClose();
          return;
        }
        setVersion(latest.version);
        setError(
          `Synced to latest server version v${latest.version} ("${latest.title}"). Review your changes and save again.`,
        );
        setIsStaleConflict(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reload latest sessions.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-dialog-title"
      >
        <div className="dialog-header">
          <h2 id="session-dialog-title" className="dialog-title">
            {draft.mode === 'create' ? 'New Study Session' : 'Edit Study Session'}
          </h2>
          {draft.mode === 'edit' && <span className="badge">v{version}</span>}
        </div>

        {liveConflict && (
          <div role="status" className="alert alert-warn">
            <span>
              Local conflict preview: overlaps &ldquo;{liveConflict.title}&rdquo; (
              {formatSessionRange(liveConflict.start, liveConflict.end)}). Touching endpoints are
              allowed.
            </span>
          </div>
        )}

        {error && (
          <div role="alert" className="alert">
            <span>{error}</span>
            {isStaleConflict && (
              <div>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting}
                  onClick={handleReloadLatest}
                >
                  Reload latest sessions
                </button>
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate>
          <div className="form-field">
            <label htmlFor="session-title">Session Title</label>
            <input
              ref={titleInputRef}
              id="session-title"
              name="title"
              type="text"
              maxLength={120}
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="CS 131 Midterm Review"
              aria-describedby="session-title-count"
            />
            <span id="session-title-count" className="field-hint">
              {title.trim().length}/120 characters
            </span>
          </div>

          <div className="form-field">
            <label htmlFor="session-date">Date</label>
            <input
              id="session-date"
              name="date"
              type="date"
              required
              value={dateStr}
              onChange={(e) => setDateStr(e.target.value)}
            />
          </div>

          <div className="time-row">
            <div className="form-field">
              <label htmlFor="session-start">Start Time</label>
              <input
                id="session-start"
                name="startTime"
                type="time"
                required
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
              />
            </div>
            <div className="form-field">
              <label htmlFor="session-end">End Time</label>
              <input
                id="session-end"
                name="endTime"
                type="time"
                required
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
              />
            </div>
          </div>

          <div className="dialog-actions">
            <div>
              {draft.mode === 'edit' && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={submitting}
                  onClick={handleDelete}
                >
                  Delete Session
                </button>
              )}
            </div>
            <div className="dialog-actions-right">
              <button type="button" className="btn" onClick={onClose} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting
                  ? 'Saving…'
                  : draft.mode === 'create'
                    ? 'Create Session'
                    : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
