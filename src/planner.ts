export type StudySession = { id: string; title: string; start: number; end: number; version: number };
export type SessionInput = Pick<StudySession, 'title' | 'start' | 'end'>;
export class PlannerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class Planner {
  private readonly sessions = new Map<string, StudySession>();
  private nextId = 1;
  list(): StudySession[] { return [...this.sessions.values()].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)).map(x => ({ ...x })); }
  private validate(input: unknown, exclude?: string): SessionInput {
    if (!input || typeof input !== 'object') throw new PlannerError(400, 'Expected session object');
    const { title, start, end } = input as Partial<SessionInput>;
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 120 || typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) throw new PlannerError(400, 'Title and valid epoch-millisecond interval required');
    if ([...this.sessions.values()].some(s => s.id !== exclude && start < s.end && s.start < end)) throw new PlannerError(409, 'Session overlaps an existing session');
    return { title: title.trim(), start, end };
  }
  create(input: unknown): StudySession {
    const fields = this.validate(input);
    const session = { ...fields, id: String(this.nextId++), version: 1 };
    this.sessions.set(session.id, session);
    return { ...session };
  }
  update(id: string, expectedVersion: unknown, input: unknown): StudySession {
    const current = this.sessions.get(id);
    if (!current) throw new PlannerError(404, 'Session not found');
    if (expectedVersion !== current.version) throw new PlannerError(409, 'Stale version; refresh before editing');
    const session = { ...this.validate(input, id), id, version: current.version + 1 };
    this.sessions.set(id, session);
    return { ...session };
  }
  delete(id: string, expectedVersion: unknown): void {
    const current = this.sessions.get(id);
    if (!current) throw new PlannerError(404, 'Session not found');
    if (expectedVersion !== current.version) throw new PlannerError(409, 'Stale version; refresh before deleting');
    this.sessions.delete(id);
  }
}
