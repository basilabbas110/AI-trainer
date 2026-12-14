import { useState } from 'react';
import { api, supabase } from '../lib/supabase';
import { rows, useAsync } from '../lib/useAsync';
import { Card } from '../components/ui';
import { useTrainer } from '../lib/trainer';
import { SecureAccountCard } from '../components/SecureAccount';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ZONES = (Intl as any).supportedValuesOf?.('timeZone') ?? ['Asia/Dubai', 'Europe/London', 'Asia/Kolkata', 'America/New_York'];

export default function Settings() {
  const { trainer, refresh, anonymous } = useTrainer();
  const [f, setF] = useState({
    full_name: trainer.full_name, business_name: trainer.business_name ?? '', whatsapp_number: trainer.whatsapp_number ?? '',
    timezone: trainer.timezone, default_currency: trainer.default_currency, default_session_minutes: String(trainer.default_session_minutes),
    primary_color: trainer.branding?.primary_color ?? '#1F6F5C',
  });
  const [msg, setMsg] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<any>) => setF({ ...f, [k]: e.target.value });
  const params = new URLSearchParams(location.search);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.from('trainers').update({
      full_name: f.full_name, business_name: f.business_name || null, whatsapp_number: f.whatsapp_number || null, timezone: f.timezone,
      default_currency: f.default_currency.toUpperCase(), default_session_minutes: Number(f.default_session_minutes),
      branding: { ...(trainer.branding ?? {}), primary_color: f.primary_color },
    }).eq('id', trainer.id);
    setMsg(error ? error.message : 'Saved');
    if (!error) refresh();
  };

  const test = async () => {
    try { await api('/api/test-message', {}); setMsg('Test message sent to your WhatsApp.'); } catch (e: any) { setMsg(e.message); }
  };
  const connectGoogle = async () => {
    try { const { url } = await api<{ url: string }>('/api/google/connect-url'); window.location.href = url; } catch (e: any) { setMsg(e.message); }
  };

  return (
    <>
      <div className="page-head"><div><h1>Settings</h1></div></div>
      {anonymous && <div style={{ marginBottom: 16 }}><SecureAccountCard /></div>}
      <div className="grid g2">
        <Card title="Business & WhatsApp">
          <form className="form" onSubmit={save}>
            <label>Your name<input value={f.full_name} onChange={set('full_name')} required /></label>
            <label>Business name<input value={f.business_name} onChange={set('business_name')} /></label>
            <label className="full">Your WhatsApp number
              <input value={f.whatsapp_number} onChange={set('whatsapp_number')} placeholder="+919876543210" pattern="^\+\d{7,15}$" />
              <span className="small">Messages from this number to the assistant are treated as you, the trainer.</span>
            </label>
            <label>Time zone<select value={f.timezone} onChange={set('timezone')}>{ZONES.map((z: string) => <option key={z}>{z}</option>)}</select></label>
            <label>Default currency<input value={f.default_currency} onChange={set('default_currency')} maxLength={3} /></label>
            <label>Session length (min)<input type="number" min="15" max="240" step="5" value={f.default_session_minutes} onChange={set('default_session_minutes')} /></label>
            <label>Report colour<input type="color" value={f.primary_color} onChange={set('primary_color')} style={{ height: 38 }} /></label>
            <div className="full row">
              <button className="primary">Save</button>
              <button type="button" onClick={test}>Send test WhatsApp</button>
              {msg && <span className="muted">{msg}</span>}
            </div>
          </form>
        </Card>
        <div className="stack">
          <WorkingHours />
          <Card title="Google Calendar">
            <p className="muted" style={{ marginTop: 0 }}>
              {trainer.google_connected_at ? `Connected ${new Date(trainer.google_connected_at).toLocaleDateString()}. New bookings are added to your calendar.` : 'Mirror every booking to your Google Calendar.'}
            </p>
            {params.get('google') === 'error' && <div className="error">{params.get('message')}</div>}
            <button onClick={connectGoogle}>{trainer.google_connected_at ? 'Reconnect' : 'Connect Google Calendar'}</button>
          </Card>
        </div>
      </div>
    </>
  );
}

function WorkingHours() {
  const { trainer } = useTrainer();
  const { data, reload } = useAsync(async () => rows(await supabase.from('availability_rules').select('*').order('weekday').order('start_time')) as any[]);
  const [n, setN] = useState({ weekday: '1', start: '07:00', end: '20:00' });
  const add = async () => {
    const { error } = await supabase.from('availability_rules').insert({ trainer_id: trainer.id, weekday: Number(n.weekday), start_time: n.start, end_time: n.end });
    if (error) alert(error.message);
    reload();
  };
  const remove = async (id: string) => { await supabase.from('availability_rules').delete().eq('id', id); reload(); };
  return (
    <Card title="Working hours">
      <p className="muted small" style={{ marginTop: 0 }}>Clients can only self-book inside these hours. You can also say "I'm off on Friday" on WhatsApp.</p>
      {(data ?? []).map((r) => (
        <div key={r.id} className="row between" style={{ padding: '4px 0' }}>
          <span>{DAYS[r.weekday]} {r.start_time.slice(0, 5)}–{r.end_time.slice(0, 5)}</span>
          <button className="link danger" onClick={() => remove(r.id)}>Remove</button>
        </div>
      ))}
      <div className="row" style={{ marginTop: 10 }}>
        <select value={n.weekday} onChange={(e) => setN({ ...n, weekday: e.target.value })} style={{ width: 140 }}>{DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select>
        <input type="time" value={n.start} onChange={(e) => setN({ ...n, start: e.target.value })} style={{ width: 120 }} />
        <input type="time" value={n.end} onChange={(e) => setN({ ...n, end: e.target.value })} style={{ width: 120 }} />
        <button onClick={add}>Add</button>
      </div>
    </Card>
  );
}
