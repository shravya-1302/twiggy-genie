import { useEffect, useState } from 'react';
import { allergenLabel, DIETS, type Diet } from './options';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  city: string;
  address: { line: string; city: string; lat: number; lng: number };
  diet: Diet;
  allergens: string[];
  budget: number;
}

type Mode = 'signin' | 'signup';

/** Cities and allergen ids come from the server (GET /api/meta), so the UI never has a stale copy. */
interface Meta {
  cities: string[];
  allergens: string[];
}

async function postJson<T = any>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Make sure the backend is running.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Request failed (HTTP ${res.status}).`);
  }
  return data as T;
}

export default function AuthScreen({ onAuthed }: { onAuthed: (token: string, user: AuthUser) => void }) {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [diet, setDiet] = useState<Diet>('nonveg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [city, setCity] = useState('');
  const [budget, setBudget] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/meta')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const cities: string[] = data.cities ?? [];
        setMeta({ cities, allergens: data.allergens ?? [] });
        setCity((prev) => prev || data.default_city || cities[0] || '');
        setDiet((prev) => prev || ((data.default_diet as Diet) || 'nonveg'));
        setBudget((prev) => prev || String(data.default_budget ?? ''));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  function go(next: Mode) {
    setMode(next);
    setError(null);
    setBusy(false);
    setPassword('');
    setConfirmPassword('');
  }

  function toggleAllergen(id: string) {
    setAllergens((prev) => (prev.includes(id) ? prev.filter((a) => a !== id) : [...prev, id]));
  }

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  }

  const signIn = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const data = await postJson<{ token: string; user: AuthUser }>('/api/auth/login', { email, password });
      onAuthed(data.token, data.user);
    });
  };

  const signUp = (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('The two passwords do not match.');
      return;
    }
    run(async () => {
      const data = await postJson<{ token: string; user: AuthUser }>('/api/auth/signup', {
        email,
        password,
        name: name.trim() || undefined,
        diet,
        allergens,
        city: city || undefined,
        budget: budget === '' ? undefined : Number(budget),
        address: address.trim() || undefined,
      });
      onAuthed(data.token, data.user);
    });
  };

  const useDemoProfile = () => {
    run(async () => {
      // Demo login uses the profile currently chosen in the form.
      const data = await postJson<{ token: string }>('/api/eval/token', {
        diet,
        allergens,
        city: city || undefined,
        budget: budget === '' ? undefined : Number(budget),
      });
      const me = await fetch('/api/me', { headers: { Authorization: `Bearer ${data.token}` } });
      const meData = await me.json();
      onAuthed(data.token, meData.user as AuthUser);
    });
  };

  const subtitle = mode === 'signin' ? 'Sign in with your email and password.' : 'Create your account with email and password.';

  return (
    <div className="onboard-bg">
      <div className="onboard-card auth-card">
        <div className="onboard-brand">
          <div className="brand-mark large" aria-hidden>
            ✦
          </div>
          <div>
            <div className="onboard-title">Twiggy Genie</div>
            <div className="onboard-sub">{subtitle}</div>
          </div>
        </div>

        {mode === 'signin' ? (
          <form className="onboard-form" onSubmit={signIn}>
            <div className="field">
              <label htmlFor="auth-email">Email</label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="auth-password">Password</label>
              <input
                id="auth-password"
                type="password"
                required
                autoComplete="current-password"
                placeholder="Your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            {error && <div className="form-error">{error}</div>}

            <button type="submit" className="btn primary big" disabled={busy}>
              {busy ? 'Please wait…' : 'Sign in →'}
            </button>

            <div className="auth-switch">
              <p>
                New to Twiggy?{' '}
                <button type="button" className="text-link strong" onClick={() => go('signup')}>
                  Create account
                </button>
              </p>
            </div>
          </form>
        ) : (
          <form className="onboard-form" onSubmit={signUp}>
            <div className="field-row">
              <div className="field">
                <label htmlFor="auth-email">Email</label>
                <input
                  id="auth-email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-name">
                  Your name <span className="label-hint">optional</span>
                </label>
                <input
                  id="auth-name"
                  type="text"
                  autoComplete="given-name"
                  placeholder="e.g. Asha"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={80}
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label htmlFor="auth-password">
                  Password <span className="label-hint">at least 6 characters</span>
                </label>
                <input
                  id="auth-password"
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  placeholder="Choose a password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-confirm-password">Confirm password</label>
                <input
                  id="auth-confirm-password"
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  placeholder="Type it again"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label>Your diet</label>
              <div className="diet-grid">
                {DIETS.map((d) => (
                  <button
                    type="button"
                    key={d.id}
                    className={`diet-option ${diet === d.id ? 'active' : ''}`}
                    onClick={() => setDiet(d.id)}
                  >
                    <span className="diet-label">{d.label}</span>
                    <span className="diet-hint">{d.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>
                Allergens <span className="label-hint">Genie will never add these</span>
              </label>
              <div className="chip-grid">
                {(meta?.allergens ?? []).map((id) => (
                  <button
                    type="button"
                    key={id}
                    className={`allergen-chip ${allergens.includes(id) ? 'active' : ''}`}
                    onClick={() => toggleAllergen(id)}
                  >
                    {allergens.includes(id) ? '✓ ' : '+ '}
                    {allergenLabel(id)}
                  </button>
                ))}
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label htmlFor="auth-city">City</label>
                <select id="auth-city" value={city} onChange={(e) => setCity(e.target.value)} disabled={!meta}>
                  {!city && <option value="">Select city</option>}
                  {(meta?.cities ?? []).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="auth-budget">
                  Default budget <span className="label-hint">in ₹</span>
                </label>
                <input
                  id="auth-budget"
                  type="number"
                  min={0}
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="auth-address">
                Delivery address <span className="label-hint">optional</span>
              </label>
              <input
                id="auth-address"
                type="text"
                autoComplete="street-address"
                placeholder="Flat, street, landmark"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                maxLength={160}
              />
            </div>

            {error && <div className="form-error">{error}</div>}

            <button type="submit" className="btn primary big" disabled={busy}>
              {busy ? 'Creating your account…' : 'Create account & start ordering →'}
            </button>

            <div className="auth-switch">
              <p>
                Already have an account?{' '}
                <button type="button" className="text-link strong" onClick={() => go('signin')}>
                  Sign in
                </button>
              </p>
            </div>
            <p className="onboard-note">You will be signed in right away. Next time, use your email and password.</p>
          </form>
        )}

        {mode === 'signin' && (
          <div className="auth-demo">
            <button type="button" className="text-link" onClick={useDemoProfile} disabled={busy}>
              Just exploring? Try a demo profile without an account
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
