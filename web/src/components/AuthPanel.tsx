import { useState, type FormEvent } from 'react';
import { ApiError } from '../api.ts';

export type AuthMode = 'login' | 'register';

export interface AuthPanelProps {
  onSubmit: (mode: AuthMode, email: string, password: string) => Promise<void>;
}

export function AuthPanel({ onSubmit }: AuthPanelProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setError('Enter a valid university email address.');
      return;
    }
    if (password.length < 10 || password.length > 128) {
      setError('Password must be between 10 and 128 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await onSubmit(mode, trimmedEmail, password);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Authentication request failed.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="auth-card" aria-labelledby="auth-heading">
      <h2 id="auth-heading" className="dialog-title">
        {mode === 'login' ? 'Sign in to your study planner' : 'Create a student account'}
      </h2>
      <p className="field-hint">
        Per-user isolated calendar backed by PostgreSQL half-open interval conflict enforcement.
      </p>

      <div className="tablist" role="tablist" aria-label="Authentication mode">
        <button
          type="button"
          role="tab"
          id="tab-login"
          aria-selected={mode === 'login'}
          className="tab-btn"
          onClick={() => {
            setMode('login');
            setError(null);
          }}
        >
          Sign In
        </button>
        <button
          type="button"
          role="tab"
          id="tab-register"
          aria-selected={mode === 'register'}
          className="tab-btn"
          onClick={() => {
            setMode('register');
            setError(null);
          }}
        >
          Create Account
        </button>
      </div>

      {error && (
        <div role="alert" className="alert">
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label htmlFor="auth-email">University Email</label>
          <input
            id="auth-email"
            name="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={error !== null}
            placeholder="student@ucla.edu"
          />
        </div>

        <div className="form-field">
          <label htmlFor="auth-password">Password</label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={10}
            maxLength={128}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-describedby="auth-password-hint"
            aria-invalid={error !== null}
          />
          <span id="auth-password-hint" className="field-hint">
            Minimum 10 characters (hashed with scrypt; bearer tokens stored as SHA-256 hashes).
          </span>
        </div>

        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting
            ? mode === 'login'
              ? 'Signing in…'
              : 'Creating account…'
            : mode === 'login'
              ? 'Sign In'
              : 'Create Account'}
        </button>
      </form>
    </section>
  );
}
