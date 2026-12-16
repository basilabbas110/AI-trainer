import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './lib/supabase';
import './styles.css';
import Overview from './pages/Overview';
import Clients from './pages/Clients';
import ClientFolder from './pages/ClientFolder';
import Calendar from './pages/Calendar';
import Payments from './pages/Payments';
import Videos from './pages/Videos';
import Settings from './pages/Settings';
import Portal from './pages/Portal';
import Login from './pages/Login';
import Analytics from './pages/Analytics';
import { Loading } from './components/ui';
import { TrainerCtx, type Trainer } from './lib/trainer';


// Automatic sign-in is for running the dashboard on your own computer only (dashboard/.env).
// Never set VITE_AUTO_LOGIN_* for a public deployment: the values end up in the public
// JavaScript and anyone opening the site would be signed in. Without them: normal login screen.
const AUTO_EMAIL = import.meta.env.VITE_AUTO_LOGIN_EMAIL as string | undefined;
const AUTO_PASSWORD = import.meta.env.VITE_AUTO_LOGIN_PASSWORD as string | undefined;
const AUTO_LOGIN = Boolean(AUTO_EMAIL && AUTO_PASSWORD);

// Shared promise: React StrictMode runs effects twice in development.
let signingIn: Promise<{ session: Session | null; error: string | null }> | null = null;
function autoSignIn() {
  signingIn ??= (async () => {
    const email = AUTO_EMAIL;
    const password = AUTO_PASSWORD;
    if (!email || !password) {
      const { data } = await supabase.auth.getSession();
      return { session: data.session, error: null };
    }
    const { data } = await supabase.auth.getSession();
    if (data.session?.user.email === email) return { session: data.session, error: null };
    if (data.session) await supabase.auth.signOut();
    const r = await supabase.auth.signInWithPassword({ email, password });
    return { session: r.data.session, error: r.error?.message ?? null };
  })();
  return signingIn;
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [role, setRole] = useState<'trainer' | 'client' | 'none' | null>(null);
  const [trainer, setTrainer] = useState<Trainer | null>(null);

  const [authError, setAuthError] = useState<string | null>(null);

  // Local: open as the owner trainer automatically. Public: existing session or the login screen.
  useEffect(() => {
    autoSignIn().then(({ session, error }) => {
      if (error) setAuthError(error);
      setSession(session);
    });
    const { data } = supabase.auth.onAuthStateChange((e, s) => {
      if (s) setSession(s);
      else if (e === 'SIGNED_OUT' && !AUTO_LOGIN) setSession(null);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const loadRole = async () => {
    if (!session) return;
    const { data: t } = await supabase.from('trainers').select('*').eq('id', session.user.id).maybeSingle();
    if (t) {
      setTrainer(t as Trainer);
      setRole('trainer');
      return;
    }
    const { data: c } = await supabase.from('clients').select('id').eq('auth_user_id', session.user.id).maybeSingle();
    setRole(c ? 'client' : 'none');
  };
  useEffect(() => {
    setRole(null);
    loadRole();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  if (session === undefined) return <Loading />;
  if (!session && !AUTO_LOGIN) return <Login />;
  if (!session)
    return (
      <div className="login">
        <div className="card stack">
          <h2>The dashboard couldn’t open</h2>
          <p className="muted">{authError ?? 'Automatic sign-in failed.'}</p>
          <p className="muted">Check VITE_AUTO_LOGIN_EMAIL and VITE_AUTO_LOGIN_PASSWORD in dashboard/.env, then reload.</p>
        </div>
      </div>
    );
  const anonymous = false;
  if (role === null) return <Loading />;
  if (role === 'client') return <Portal />;
  if (role === 'none' || !trainer)
    return (
      <div className="login">
        <div className="card stack">
          <h2>No trainer account found</h2>
          <p className="muted">{AUTO_LOGIN ? 'The automatic sign-in account in dashboard/.env is not linked to a trainer.' : 'This account is not linked to a trainer.'}</p>
          {!AUTO_LOGIN && <button onClick={() => supabase.auth.signOut()}>Sign out</button>}
        </div>
      </div>
    );

  return (
    <TrainerCtx.Provider value={{ trainer, refresh: loadRole, anonymous }}>
      <div className="shell">
        <nav className="sidebar">
          <div className="brand">
            {trainer.business_name ?? 'AI PT'}
            <span>Trainer dashboard</span>
          </div>
          <NavLink to="/" end>Overview</NavLink>
          <NavLink to="/clients">Clients</NavLink>
          <NavLink to="/calendar">Calendar</NavLink>
          <NavLink to="/payments">Payments</NavLink>
          <NavLink to="/analytics">Analytics</NavLink>
          <NavLink to="/videos">Video review</NavLink>
          <NavLink to="/settings">Settings</NavLink>
          <div className="spacer" />
          {!AUTO_LOGIN && (
            <button className="link small" style={{ textAlign: 'left' }} onClick={() => supabase.auth.signOut()}>Sign out</button>
          )}
        </nav>
        <main className="main">
          <Routes>
            <Route path="/" element={<Overview />} />
            <Route path="/clients" element={<Clients />} />
            <Route path="/clients/:id" element={<ClientFolder />} />
            <Route path="/calendar" element={<Calendar />} />
            <Route path="/payments" element={<Payments />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/videos" element={<Videos />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/paid" element={<Navigate to="/payments" />} />
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </main>
      </div>
    </TrainerCtx.Provider>
  );
}

const BASE = import.meta.env.BASE_URL.replace(/\/$/, ''); // '' locally, '/AI-trainer' on GitHub Pages

function Root() {
  // Public thank-you page after Stripe checkout (no login needed)
  if (location.pathname.slice(BASE.length) === '/paid') {
    const cancelled = new URLSearchParams(location.search).has('cancelled');
    return (
      <div className="login">
        <div className="card stack">
          <h2>{cancelled ? 'Payment cancelled' : 'Thank you! 🎉'}</h2>
          <p className="muted">{cancelled ? 'No payment was taken. You can use the link again any time.' : 'Your payment was received. Your trainer has been notified.'}</p>
        </div>
      </div>
    );
  }
  return (
    <BrowserRouter basename={BASE || undefined}>
      <App />
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
