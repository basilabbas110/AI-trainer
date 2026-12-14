import { useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { Card } from './ui';

/**
 * A trainer account created by the old automatic (anonymous) sign-in has no e-mail or
 * password, so signing out would lose it for good. This links an e-mail and password to
 * the same account, keeping all its data.
 */
export function SecureAccountCard() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null); setMsg(null);
    try {
      // Supabase needs the e-mail confirmed before a password can be set on an anonymous user.
      const first = await supabase.auth.updateUser({ email });
      if (first.error) throw first.error;
      const second = await supabase.auth.updateUser({ password });
      setMsg(second.error
        ? `Check ${email} and click the confirmation link, then come back here and set your password again.`
        : `Done. Confirm the link sent to ${email}; after that you can sign in with this e-mail and password.`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Secure your account">
      <p className="muted" style={{ marginTop: 0 }}>
        You're using a temporary account with no e-mail or password. Add them now, or you'll lose access to your data when you sign out or clear this browser.
      </p>
      <form className="form" onSubmit={submit}>
        <label>E-mail<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
        <label>Password<input type="password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        <div className="full row">
          <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save e-mail and password'}</button>
        </div>
        {msg && <div className="full muted">{msg}</div>}
        {err && <div className="full error">{err}</div>}
      </form>
    </Card>
  );
}

export function TemporaryAccountBanner() {
  return (
    <div className="error" style={{ marginBottom: 16 }}>
      You're on a temporary account. <Link to="/settings">Add an e-mail and password in Settings</Link> before signing out, or you'll lose access to this data.
    </div>
  );
}
