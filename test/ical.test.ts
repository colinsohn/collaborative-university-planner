import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeICalText,
  foldICalLine,
  formatICalUtc,
  renderICalendar,
} from '../src/ical.ts';

test('escapeICalText escapes RFC 5545 delimiters and newlines', () => {
  assert.equal(
    escapeICalText('CS 131; Room 3400, Boelter\\Hall\nBring notes'),
    'CS 131\\; Room 3400\\, Boelter\\\\Hall\\nBring notes',
  );
});

test('formatICalUtc formats epoch ms as UTC DATE-TIME', () => {
  const ms = Date.UTC(2026, 0, 15, 17, 30, 5);
  assert.equal(formatICalUtc(ms), '20260115T173005Z');
});

test('foldICalLine folds lines exceeding 75 UTF-8 octets with CRLF + space', () => {
  const longLine = `SUMMARY:${'A'.repeat(110)}`;
  const folded = foldICalLine(longLine);
  const segments = folded.split('\r\n');
  assert.ok(segments.length >= 2);
  for (const seg of segments) {
    assert.ok(Buffer.byteLength(seg, 'utf8') <= 75, `segment exceeded 75 bytes: ${seg.length}`);
  }
  assert.equal(segments.slice(1).every((s) => s.startsWith(' ')), true);
  assert.equal(folded.replace(/\r\n /g, ''), longLine);
});

test('renderICalendar emits RFC 5545 personal and group VEVENTs with CRLF endings', () => {
  const start = Date.UTC(2026, 1, 10, 18, 0, 0);
  const end = Date.UTC(2026, 1, 10, 19, 30, 0);
  const ics = renderICalendar({
    userEmail: 'alice@ucla.edu',
    generatedAtMs: Date.UTC(2026, 1, 10, 12, 0, 0),
    personalSessions: [
      { id: '7', title: 'Algorithms; HW, #3', start, end, version: 2 },
    ],
    groupSessions: [
      {
        groupName: 'CS 180 Group',
        session: {
          id: '12',
          groupId: '11111111-1111-4111-8111-111111111111',
          createdByUserId: 'u1',
          title: 'Midterm Review',
          start: end,
          end: end + 3_600_000,
          version: 1,
        },
      },
    ],
  });

  assert.ok(ics.endsWith('\r\n'));
  assert.ok(!/(?<!\r)\n/.test(ics), 'Every newline must be CRLF per RFC 5545');
  assert.match(ics, /BEGIN:VCALENDAR\r\nVERSION:2\.0\r\n/);
  assert.match(ics, /UID:personal-7@planner\.local/);
  assert.match(ics, /SEQUENCE:1/);
  assert.match(ics, /SUMMARY:Algorithms\\; HW\\, #3/);
  assert.match(ics, /UID:group-11111111-1111-4111-8111-111111111111-12@planner\.local/);
  assert.match(ics, /SUMMARY:\[CS 180 Group\] Midterm Review/);
  assert.match(ics, /END:VCALENDAR\r\n$/);
});
