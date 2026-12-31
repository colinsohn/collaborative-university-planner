import type { GroupSession } from './store.ts';
import type { StudySession } from './planner.ts';

export interface ICalExportInput {
  userEmail: string;
  personalSessions: StudySession[];
  groupSessions?: Array<{ groupName: string; session: GroupSession }>;
  generatedAtMs?: number;
}

/** Escape RFC 5545 TEXT property values (\, ;, ,, CR/LF). */
export function escapeICalText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n/g, '\\n')
    .replace(/\r/g, '\\n')
    .replace(/\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** Format Unix epoch milliseconds as RFC 5545 UTC DATE-TIME: YYYYMMDDTHHMMSSZ. */
export function formatICalUtc(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

/** Fold content lines to <= 75 UTF-8 octets per RFC 5545 Section 3.1 (CRLF + single space). */
export function foldICalLine(line: string): string {
  const maxBytes = 75;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
    return line;
  }
  const chunks: string[] = [];
  let current = '';
  let limit = maxBytes;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (Buffer.byteLength(current, 'utf8') + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      limit = maxBytes;
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.join('\r\n');
}

/**
 * Render an RFC 5545 iCalendar document compatible with Google Calendar, Apple Calendar, and Outlook.
 * Callers MUST enforce explicit user consent before invoking this exporter.
 */
export function renderICalendar(input: ICalExportInput): string {
  const dtstamp = formatICalUtc(input.generatedAtMs ?? Date.now());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Collaborative University Planner//Phase 3//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeICalText(`Study Planner (${input.userEmail})`)}`,
  ];

  const sortedPersonal = [...input.personalSessions].sort(
    (a, b) => a.start - b.start || a.id.localeCompare(b.id),
  );
  for (const s of sortedPersonal) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:personal-${s.id}@planner.local`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART:${formatICalUtc(s.start)}`,
      `DTEND:${formatICalUtc(s.end)}`,
      `SEQUENCE:${Math.max(0, s.version - 1)}`,
      `SUMMARY:${escapeICalText(s.title)}`,
      'CATEGORIES:PERSONAL',
      'END:VEVENT',
    );
  }

  const sortedGroup = [...(input.groupSessions ?? [])].sort(
    (a, b) =>
      a.session.start - b.session.start ||
      a.session.groupId.localeCompare(b.session.groupId) ||
      a.session.id.localeCompare(b.session.id),
  );
  for (const { groupName, session } of sortedGroup) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:group-${session.groupId}-${session.id}@planner.local`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART:${formatICalUtc(session.start)}`,
      `DTEND:${formatICalUtc(session.end)}`,
      `SEQUENCE:${Math.max(0, session.version - 1)}`,
      `SUMMARY:${escapeICalText(`[${groupName}] ${session.title}`)}`,
      `DESCRIPTION:${escapeICalText(`Shared study group: ${groupName}`)}`,
      'CATEGORIES:STUDY-GROUP',
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldICalLine).join('\r\n')}\r\n`;
}
