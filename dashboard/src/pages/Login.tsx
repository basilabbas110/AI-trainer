import { useState } from 'react';
import { supabase } from '../lib/supabase';
import { Tabs } from '../components/ui';

export default function Login() {
  const [mode, setMode] = useState<'signin' | 'signup' | 'client'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      if (mode === 'signin') {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else if (mode === 'signup') {
        const { error } = await supabase.auth.signUp({ email, password, options: { data: { role: 'trainer', full_name: name } } });
        if (error) throw error;
        setMsg('Check your e-mail to confirm your account, then sign in.');
      } else {
        const { error } = await supabase.auth.signInWithOtp({
          email,
          options: { data: { role: 'client' }, emailRedirectTo: window.location.origin + import.meta.env.BASE_URL },
        });
        if (error) throw error;
        setMsg('We sent you a sign-in link. Open it on this device.');
      }
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="card">
        <h1>AI Personal Trainer</h1>
        <p className="muted" style={{ marginTop: 0 }}>Run your training business from WhatsApp.</p>
        <Tabs
          tabs={import.meta.env.VITE_ALLOW_SIGNUP === 'true'
            ? [['signin', 'Trainer sign in'], ['signup', 'Create account'], ['client', 'Client portal']]
            : [['signin', 'Trainer sign in'], ['client', 'Client portal']]}
          value={mode}
          onChange={setMode}
        />
        <form className="stack" onSubmit={submit}>
          {mode === 'signup' && (
            <label>Your name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          )}
          <label>E-mail<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          {mode !== 'client' && (
            <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} required /></label>
          )}
          {mode === 'client' && <p className="small muted" style={{ margin: 0 }}>Use the e-mail your trainer has on file. We'll send you a one-time sign-in link.</p>}
          {err && <div className="error">{err}</div>}
          {msg && <div className="badge good" style={{ whiteSpace: 'normal', padding: 10 }}>{msg}</div>}
          <button className="primary" disabled={busy}>
            {mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create trainer account' : 'Send sign-in link'}
          </button>
        </form>
      </div>
    </div>
  );
}
