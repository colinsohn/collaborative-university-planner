import { useState, type FormEvent } from 'react';
import {
  ApiError,
  type CalendarExportConsent,
  type GroupInvitation,
  type PrivacyPreferences,
  type StudyGroup,
} from '../api.ts';

export type ActiveCalendar =
  | { kind: 'personal' }
  | { kind: 'group'; groupId: string };

export interface CollaborationPanelProps {
  groups: StudyGroup[];
  invitations: GroupInvitation[];
  activeCalendar: ActiveCalendar;
  exportConsent: CalendarExportConsent;
  privacyPreferences: PrivacyPreferences;
  onSelectCalendar: (next: ActiveCalendar) => void;
  onCreateGroup: (name: string) => Promise<void>;
  onInviteMember: (groupId: string, email: string) => Promise<void>;
  onRespondInvitation: (invitationId: string, decision: 'accept' | 'decline') => Promise<void>;
  onUpdateExportConsent: (input: {
    icalExportEnabled: boolean;
    includeGroupSessions: boolean;
  }) => Promise<void>;
  onExportIcs: () => Promise<void>;
  onUpdatePrivacyPreferences: (sessionRetentionDays: number) => Promise<void>;
  onExportUserData: () => Promise<void>;
  onDeleteAccount: (password: string) => Promise<void>;
}

export function CollaborationPanel({
  groups,
  invitations,
  activeCalendar,
  exportConsent,
  privacyPreferences,
  onSelectCalendar,
  onCreateGroup,
  onInviteMember,
  onRespondInvitation,
  onUpdateExportConsent,
  onExportIcs,
  onUpdatePrivacyPreferences,
  onExportUserData,
  onDeleteAccount,
}: CollaborationPanelProps) {
  const [groupName, setGroupName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedGroup =
    activeCalendar.kind === 'group'
      ? groups.find((g) => g.id === activeCalendar.groupId) ?? null
      : null;

  async function handleCreateGroup(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!groupName.trim()) {
      setError('Enter a study group name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreateGroup(groupName.trim());
      setGroupName('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to create study group');
    } finally {
      setBusy(false);
    }
  }

  async function handleInvite(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!selectedGroup) return;
    if (!inviteEmail.trim()) {
      setError('Enter a classmate email to invite.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onInviteMember(selectedGroup.id, inviteEmail.trim());
      setInviteEmail('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to send invitation');
    } finally {
      setBusy(false);
    }
  }

  async function handleConsentToggle(
    icalExportEnabled: boolean,
    includeGroupSessions: boolean,
  ): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onUpdateExportConsent({
        icalExportEnabled,
        includeGroupSessions: icalExportEnabled ? includeGroupSessions : false,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to update export consent');
    } finally {
      setBusy(false);
    }
  }

  async function handleDownload(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onExportIcs();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to export calendar');
    } finally {
      setBusy(false);
    }
  }

  async function handleRetentionChange(days: number): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onUpdatePrivacyPreferences(days);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to update retention setting');
    } finally {
      setBusy(false);
    }
  }

  async function handleDownloadUserData(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onExportUserData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to download personal data');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAccountSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!deletePassword) {
      setError('Enter your password to confirm account deletion.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onDeleteAccount(deletePassword);
      setDeletePassword('');
      setDeleteOpen(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to delete account');
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="collab-sidebar" aria-label="Study groups and calendar export">
      {error && (
        <div role="alert" className="alert">
          <span>{error}</span>
        </div>
      )}

      <section className="panel-card" aria-labelledby="calendars-heading">
        <h2 id="calendars-heading" className="panel-title">
          Calendars
        </h2>
        <div className="calendar-switcher" role="group" aria-label="Calendar selection">
          <button
            type="button"
            className={`switcher-btn ${activeCalendar.kind === 'personal' ? 'switcher-active' : ''}`}
            aria-pressed={activeCalendar.kind === 'personal'}
            onClick={() => onSelectCalendar({ kind: 'personal' })}
          >
            Personal Calendar
          </button>
          {groups.map((g) => {
            const active = activeCalendar.kind === 'group' && activeCalendar.groupId === g.id;
            return (
              <button
                key={g.id}
                type="button"
                className={`switcher-btn ${active ? 'switcher-active' : ''}`}
                aria-pressed={active}
                onClick={() => onSelectCalendar({ kind: 'group', groupId: g.id })}
              >
                <span>{g.name}</span>
                <span className="badge">{g.members.length}</span>
              </button>
            );
          })}
        </div>

        <form className="inline-form" onSubmit={handleCreateGroup}>
          <label htmlFor="new-group-name" className="sr-only">
            New study group name
          </label>
          <input
            id="new-group-name"
            type="text"
            placeholder="New study group (e.g. CS 131)"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            maxLength={120}
            disabled={busy}
          />
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Create Group
          </button>
        </form>
      </section>

      {selectedGroup && (
        <section className="panel-card" aria-labelledby="members-heading">
          <h2 id="members-heading" className="panel-title">
            {selectedGroup.name} Members
          </h2>
          <ul className="member-list">
            {selectedGroup.members.map((m) => (
              <li key={m.userId} className="member-item">
                <span>{m.email}</span>
                <span className="badge">{m.role}</span>
              </li>
            ))}
          </ul>
          {selectedGroup.role === 'owner' && (
            <form className="inline-form" onSubmit={handleInvite}>
              <label htmlFor="invite-email" className="sr-only">
                Invite classmate email
              </label>
              <input
                id="invite-email"
                type="email"
                placeholder="classmate@ucla.edu"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                disabled={busy}
              />
              <button type="submit" className="btn" disabled={busy}>
                Invite
              </button>
            </form>
          )}
        </section>
      )}

      {invitations.length > 0 && (
        <section className="panel-card" aria-labelledby="invitations-heading">
          <h2 id="invitations-heading" className="panel-title">
            Pending Invitations ({invitations.length})
          </h2>
          <ul className="invite-list">
            {invitations.map((inv) => (
              <li key={inv.id} className="invite-item">
                <div>
                  <strong>{inv.groupName}</strong>
                  <div className="field-hint">Invited by {inv.invitedByEmail}</div>
                </div>
                <div className="toolbar-group">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => void onRespondInvitation(inv.id, 'accept')}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void onRespondInvitation(inv.id, 'decline')}
                  >
                    Decline
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel-card" aria-labelledby="export-heading">
        <h2 id="export-heading" className="panel-title">
          Calendar Export (.ics)
        </h2>
        <p className="field-hint">
          Exporting is opt-in and generates an RFC 5545 iCalendar file for Google Calendar or Apple
          Calendar.
        </p>
        <label className="checkbox-row" htmlFor="consent-ical-export">
          <input
            id="consent-ical-export"
            type="checkbox"
            checked={exportConsent.icalExportEnabled}
            disabled={busy}
            onChange={(e) =>
              void handleConsentToggle(e.target.checked, exportConsent.includeGroupSessions)
            }
          />
          <span>I consent to exporting my calendar as .ics</span>
        </label>
        <label className="checkbox-row" htmlFor="consent-include-groups">
          <input
            id="consent-include-groups"
            type="checkbox"
            checked={exportConsent.includeGroupSessions}
            disabled={busy || !exportConsent.icalExportEnabled}
            onChange={(e) =>
              void handleConsentToggle(exportConsent.icalExportEnabled, e.target.checked)
            }
          />
          <span>Include shared study-group sessions</span>
        </label>
        <button
          type="button"
          className="btn"
          disabled={busy || !exportConsent.icalExportEnabled}
          onClick={() => void handleDownload()}
        >
          Export .ics Calendar
        </button>
      </section>

      <section className="panel-card" aria-labelledby="privacy-heading">
        <h2 id="privacy-heading" className="panel-title">
          Privacy &amp; Data Controls
        </h2>
        <div className="inline-form">
          <label htmlFor="retention-days" className="field-hint">
            Past session retention window
          </label>
          <select
            id="retention-days"
            value={privacyPreferences.sessionRetentionDays}
            disabled={busy}
            onChange={(e) => void handleRetentionChange(Number(e.target.value))}
          >
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
            <option value={180}>180 days</option>
            <option value={365}>365 days</option>
          </select>
        </div>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void handleDownloadUserData()}
        >
          Download My Data (JSON)
        </button>
        <div className="danger-zone">
          {!deleteOpen ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => setDeleteOpen(true)}
            >
              Delete Account
            </button>
          ) : (
            <form className="inline-form" onSubmit={handleDeleteAccountSubmit}>
              <label htmlFor="delete-account-password" className="field-hint">
                Confirm password to permanently delete account
              </label>
              <input
                id="delete-account-password"
                type="password"
                autoComplete="current-password"
                placeholder="Current password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                disabled={busy}
              />
              <div className="toolbar-group">
                <button type="submit" className="btn btn-danger" disabled={busy}>
                  Confirm Erase
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setDeleteOpen(false);
                    setDeletePassword('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </aside>
  );
}
