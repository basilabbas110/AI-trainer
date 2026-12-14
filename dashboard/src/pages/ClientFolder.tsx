import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, signedUrl, supabase } from '../lib/supabase';
import { date, dateTime, label, money, todayIn, zonedToUtc } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, Stat, Tabs } from '../components/ui';
import VideoReview from '../components/VideoReview';
import Progress from '../components/Progress';
import { useTrainer } from '../lib/trainer';

type Tab = 'overview' | 'payments' | 'bookings' | 'videos' | 'progress' | 'plans' | 'diet' | 'notes' | 'photos' | 'reports' | 'chat';

export default function ClientFolder() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) ?? 'overview';
  const setTab = (t: Tab) => setParams({ tab: t });

  const { data: client, error, loading, reload } = useAsync<any>(async () => rows(await supabase.from('clients').select('*').eq('id', id).single()), [id]);
  const { data: balance, reload: reloadBal } = useAsync(async () => (await supabase.from('client_session_balance').select('*').eq('client_id', id).maybeSingle()).data, [id]);

  if (loading) return <Loading />;
  if (error || !client) return <ErrorBox error={error ?? 'Not found'} />;
  const refresh = () => { reload(); reloadBal(); };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="small muted">Clients /</div>
          <h1>{client.full_name} <Badge value={client.status} /></h1>
          <div className="muted">{[client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details'}</div>
        </div>
        <div className="row">
          <Stat k="Sessions left" v={balance?.sessions_remaining ?? 0} d={`${balance?.sessions_used ?? 0} of ${balance?.sessions_purchased ?? 0} used`} />
        </div>
      </div>
      <Tabs<Tab>
        tabs={[['overview', 'Profile'], ['payments', 'Payments'], ['bookings', 'Bookings'], ['videos', 'Videos & analysis'], ['progress', 'Progress'], ['plans', 'Workout plans'], ['diet', 'Diet'], ['notes', 'Notes & goals'], ['photos', 'Photos'], ['reports', 'Reports'], ['chat', 'WhatsApp chat']]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'overview' && <Profile client={client} onSaved={refresh} />}
      {tab === 'payments' && <Payments client={client} onChanged={refresh} />}
      {tab === 'bookings' && <Bookings client={client} onChanged={refresh} />}
      {tab === 'videos' && <Videos clientId={id} />}
      {tab === 'progress' && <Progress clientId={id} />}
      {tab === 'plans' && <Plans clientId={id} />}
      {tab === 'diet' && <Diet clientId={id} />}
      {tab === 'chat' && <Chat client={client} />}
      {tab === 'notes' && <Notes client={client} />}
      {tab === 'photos' && <Photos clientId={id} />}
      {tab === 'reports' && <Reports client={client} />}
    </>
  );
}

// ---------------------------------------------------------------- profile
function Profile({ client, onSaved }: { client: any; onSaved: () => void }) {
  const { trainer } = useTrainer();
  const nav = useNavigate();
  const [f, setF] = useState({
    full_name: client.full_name, phone: client.phone ?? '', email: client.email ?? '', status: client.status,
    experience_level: client.experience_level ?? '', date_of_birth: client.date_of_birth ?? '', aliases: (client.aliases ?? []).join(', '),
    available_equipment: (client.available_equipment ?? []).join(', '), physical_limitations: client.physical_limitations ?? '',
    consent: Boolean(client.consent_given_at),
  });
  const [msg, setMsg] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<any>) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.from('clients').update({
      full_name: f.full_name, phone: f.phone || null, email: f.email || null, status: f.status, experience_level: f.experience_level || null,
      date_of_birth: f.date_of_birth || null, aliases: list(f.aliases), available_equipment: list(f.available_equipment),
      physical_limitations: f.physical_limitations || null,
      consent_given_at: f.consent ? client.consent_given_at ?? new Date().toISOString() : null,
    }).eq('id', client.id);
    setMsg(error ? error.message : 'Saved');
    if (!error) onSaved();
  };

  const erase = async () => {
    if (!confirm(`Permanently delete ${client.full_name} and ALL their data, videos and files? This cannot be undone.`)) return;
    for (const bucket of ['client-videos', 'client-images', 'voice-notes', 'reports', 'invoices']) {
      await removeFolder(bucket, `${trainer.id}/${client.id}`);
    }
    const { error } = await supabase.rpc('purge_client', { p_client_id: client.id });
    if (error) return alert(error.message);
    nav('/clients');
  };

  return (
    <div className="grid g2">
      <Card title="Client profile">
        <form className="form" onSubmit={save}>
          <label className="full">Full name<input value={f.full_name} onChange={set('full_name')} required /></label>
          <label>WhatsApp number<input value={f.phone} onChange={set('phone')} placeholder="+971…" /></label>
          <label>E-mail<input type="email" value={f.email} onChange={set('email')} /></label>
          <label>Status<select value={f.status} onChange={set('status')}><option value="active">Active</option><option value="paused">Paused</option><option value="archived">Archived</option></select></label>
          <label>Experience<select value={f.experience_level} onChange={set('experience_level')}><option value="">—</option><option value="beginner">Beginner</option><option value="intermediate">Intermediate</option><option value="advanced">Advanced</option></select></label>
          <label>Date of birth<input type="date" value={f.date_of_birth} onChange={set('date_of_birth')} /></label>
          <label>Nicknames (comma separated)<input value={f.aliases} onChange={set('aliases')} /></label>
          <label className="full">Available equipment<input value={f.available_equipment} onChange={set('available_equipment')} placeholder="barbell, dumbbells, cable machine" /></label>
          <label className="full">Physical limitations / injuries<textarea value={f.physical_limitations} onChange={set('physical_limitations')} /></label>
          <label className="full" style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" style={{ width: 'auto' }} checked={f.consent} onChange={set('consent')} /> Client consented to data and video processing
          </label>
          <div className="full row"><button className="primary">Save</button>{msg && <span className="muted">{msg}</span>}</div>
        </form>
      </Card>
      <div className="stack">
        <Onboarding client={client} onChanged={onSaved} />
        <Card title="Client portal">
          <p className="muted" style={{ marginTop: 0 }}>
            {client.auth_user_id ? 'This client has signed in to the portal.' : client.email ? `Ask ${client.full_name.split(' ')[0]} to open the dashboard link and choose "Client portal" with ${client.email}.` : 'Add an e-mail address to give this client portal access.'}
          </p>
        </Card>
        <Card title="Data & privacy">
          <p className="muted" style={{ marginTop: 0 }}>Client since {date(client.created_at)}. Deleting removes the folder, payments, bookings, videos, analyses and files.</p>
          <button className="danger" onClick={erase}>Delete client permanently</button>
        </Card>
      </div>
    </div>
  );
}

function Onboarding({ client, onChanged }: { client: any; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const d = client.consent_details ?? {};
  const first = client.full_name.split(' ')[0];
  const status = d.onboarding_completed_at
    ? `Completed ${date(d.onboarding_completed_at)}.`
    : d.consent_declined_at
      ? `${first} declined consent on ${date(d.consent_declined_at)}.`
      : d.onboarding_started_at
        ? `Sent ${date(d.onboarding_started_at)}; waiting for ${first} to answer${client.consent_given_at ? ' (consent given)' : ''}.`
        : 'Not sent yet.';
  const send = async () => {
    setBusy(true); setMsg(null);
    try { await api('/api/onboarding', { client_id: client.id }); setMsg('Sent on WhatsApp.'); onChanged(); }
    catch (e: any) { setMsg(/fetch/i.test(e.message) ? 'The AI PT server is not reachable.' : e.message); }
    finally { setBusy(false); }
  };
  return (
    <Card title="WhatsApp onboarding">
      <p className="muted" style={{ marginTop: 0 }}>
        Asks {first} for consent, then goals, experience, injuries, equipment and contact details. Answers fill this folder and you get a summary. {status}
      </p>
      <div className="row">
        <button onClick={send} disabled={busy || !client.phone}>{busy ? 'Sending…' : d.onboarding_started_at ? 'Send again' : 'Send onboarding'}</button>
        {!client.phone && <span className="small muted">Add a WhatsApp number first.</span>}
        {msg && <span className="small muted">{msg}</span>}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- diet
function Diet({ clientId }: { clientId: string }) {
  const { trainer } = useTrainer();
  const { data, error, loading } = useAsync(async () => {
    const r = await supabase.from('diet_plans').select('*').eq('client_id', clientId).order('created_at', { ascending: false });
    if (r.error) {
      if (/diet_plans/.test(r.error.message)) return null; // table not created yet
      throw new Error(r.error.message);
    }
    return r.data as any[];
  }, [clientId]);
  if (loading) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (data === null) return <Card><p className="muted" style={{ margin: 0 }}>Diet plans need a one-time database update. In Supabase, open the SQL editor and run <code>supabase/migrations/20261213000000_diet_plans.sql</code>.</p></Card>;
  if (!data.length) return <Card><Empty>No diet plan yet. On WhatsApp, say “Create a 1800 kcal high-protein diet plan for this client”.</Empty></Card>;
  return (
    <div className="stack">
      {data.map((p) => (
        <Card key={p.id} title={p.title} actions={<Badge value={p.status} />}>
          <div className="muted small" style={{ marginBottom: 10 }}>
            {p.generated_by_ai ? 'Written by the assistant' : 'Written by you'}, {dateTime(p.created_at, trainer.timezone)}{p.sent_at ? `. Sent ${dateTime(p.sent_at, trainer.timezone)}` : ''}
          </div>
          <div style={{ whiteSpace: 'pre-wrap', maxWidth: '72ch' }}>{p.content}</div>
        </Card>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- whatsapp chat
function Chat({ client }: { client: any }) {
  const { trainer } = useTrainer();
  const { data, loading } = useAsync(async () => rows(await supabase.from('whatsapp_messages').select('id, direction, type, body, transcript, sent_at')
    .eq('client_id', client.id).order('sent_at', { ascending: false }).limit(100)) as any[], [client.id]);
  if (loading) return <Loading />;
  if (!data?.length) return <Card><Empty>{client.full_name.split(' ')[0]} hasn’t chatted with the assistant yet.</Empty></Card>;
  return (
    <Card title={`Chat with ${client.full_name}`}>
      <div className="chat">
        {[...data].reverse().map((m) => (
          <div key={m.id} className={`bubble ${m.direction === 'inbound' ? 'in' : 'out'}`}>
            <div>{m.transcript ? `🎤 ${m.transcript}` : m.body ?? `[${m.type}]`}</div>
            <time>{dateTime(m.sent_at, trainer.timezone)}</time>
          </div>
        ))}
      </div>
    </Card>
  );
}

async function removeFolder(bucket: string, prefix: string) {
  const { data } = await supabase.storage.from(bucket).list(prefix, { limit: 1000 });
  if (!data?.length) return;
  const files = data.filter((f) => f.id).map((f) => `${prefix}/${f.name}`);
  const dirs = data.filter((f) => !f.id).map((f) => `${prefix}/${f.name}`);
  if (files.length) await supabase.storage.from(bucket).remove(files);
  for (const d of dirs) await removeFolder(bucket, d);
}

// ---------------------------------------------------------------- payments
function InvoiceLink({ payment, onCreated }: { payment: any; onCreated: () => void }) {
  const [busy, setBusy] = useState(false);
  const inv = payment.invoices?.[0];
  const open = async (path: string) => {
    const url = await signedUrl('invoices', path, 300);
    if (url) window.open(url, '_blank');
  };
  if (inv?.pdf_path) return <button className="link" onClick={() => open(inv.pdf_path)}>{inv.invoice_number}</button>;
  const create = async () => {
    setBusy(true);
    try { const r = await api<any>('/api/invoices', { payment_id: payment.id }); await open(r.pdf_path); onCreated(); }
    catch (e: any) { alert(/fetch/i.test(e.message) ? 'The AI PT server is not reachable.' : e.message); }
    finally { setBusy(false); }
  };
  return <button className="link" onClick={create} disabled={busy}>{busy ? 'Creating…' : 'Invoice'}</button>;
}

function Payments({ client, onChanged }: { client: any; onChanged: () => void }) {
  const { trainer } = useTrainer();
  const [adding, setAdding] = useState<null | 'manual' | 'link'>(null);
  const { data, reload } = useAsync(async () => {
    const [p, k] = await Promise.all([
      supabase.from('payments').select('*, invoices(id, invoice_number, pdf_path)').eq('client_id', client.id).order('created_at', { ascending: false }),
      supabase.from('session_packages').select('*').eq('client_id', client.id).order('created_at', { ascending: false }),
    ]);
    return { payments: rows(p) as any[], packages: rows(k) as any[] };
  }, [client.id]);

  const markPaid = async (p: any) => {
    await supabase.from('payments').update({ status: 'paid', paid_at: new Date().toISOString() }).eq('id', p.id);
    if (p.package_id) await supabase.from('session_packages').update({ status: 'active' }).eq('id', p.package_id).eq('status', 'cancelled');
    reload(); onChanged();
  };

  return (
    <div className="grid g2">
      <Card title="Payment history" actions={<div className="row"><button onClick={() => setAdding('link')}>Card payment link</button><button className="primary" onClick={() => setAdding('manual')}>+ Record payment</button></div>}>
        {data?.payments.length ? (
          <table>
            <thead><tr><th>Date</th><th className="num">Amount</th><th>Method</th><th>Status</th><th /></tr></thead>
            <tbody>
              {data.payments.map((p) => (
                <tr key={p.id}>
                  <td>{date(p.paid_at ?? p.created_at)}{p.due_on && p.status === 'pending' && <div className="small muted">due {p.due_on}</div>}</td>
                  <td className="num">{money(p.amount, p.currency)}</td>
                  <td>{p.method ? label(p.method) : '—'}{p.stripe_checkout_url && p.status === 'pending' && <div><a className="small" href={p.stripe_checkout_url} target="_blank" rel="noreferrer">payment link</a></div>}</td>
                  <td><Badge value={p.status} /></td>
                  <td>
                    {p.status === 'pending' && <button className="link" onClick={() => markPaid(p)}>Mark paid</button>}
                    {p.status === 'paid' && <InvoiceLink payment={p} onCreated={reload} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <Empty>No payments yet.</Empty>}
      </Card>
      <Card title="Session packages">
        {data?.packages.length ? (
          <table>
            <thead><tr><th>Package</th><th className="num">Used</th><th className="num">Left</th><th>Status</th></tr></thead>
            <tbody>{data.packages.map((k) => <tr key={k.id}><td>{k.name}<div className="small muted">{money(k.price, k.currency)} · from {k.starts_on}</div></td><td className="num">{k.sessions_used}/{k.sessions_total}</td><td className="num"><strong>{k.sessions_remaining}</strong></td><td><Badge value={k.status} /></td></tr>)}</tbody>
          </table>
        ) : <Empty>No packages. Sessions are deducted automatically when a booking is marked completed.</Empty>}
      </Card>
      {adding && <PaymentModal mode={adding} client={client} currency={trainer.default_currency} onClose={() => setAdding(null)} onSaved={() => { setAdding(null); reload(); onChanged(); }} />}
    </div>
  );
}

function PaymentModal({ mode, client, currency, onClose, onSaved }: { mode: 'manual' | 'link'; client: any; currency: string; onClose: () => void; onSaved: () => void }) {
  const { trainer } = useTrainer();
  const [f, setF] = useState({ amount: '', currency, sessions: '', status: 'paid', method: 'cash', due_on: '', description: '' });
  const [err, setErr] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<any>) => setF({ ...f, [k]: e.target.value });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      if (mode === 'link') {
        const r = await api<{ url: string }>('/api/payment-link', { client_id: client.id, amount: Number(f.amount), currency: f.currency, sessions: f.sessions ? Number(f.sessions) : undefined, description: f.description || undefined });
        setLink(r.url);
        return;
      }
      let packageId: string | null = null;
      if (f.sessions) {
        packageId = (rows(await supabase.from('session_packages').insert({ trainer_id: trainer.id, client_id: client.id, name: `${f.sessions}-session pack`, sessions_total: Number(f.sessions), price: Number(f.amount), currency: f.currency.toUpperCase() }).select('id').single()) as any).id;
      }
      rows(await supabase.from('payments').insert({
        trainer_id: trainer.id, client_id: client.id, package_id: packageId, amount: Number(f.amount), currency: f.currency.toUpperCase(), status: f.status,
        method: f.method, due_on: f.due_on || null, paid_at: f.status === 'paid' ? new Date().toISOString() : null,
      }).select('id').single());
      onSaved();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <Modal title={mode === 'link' ? 'Create card payment link' : 'Record payment'} onClose={link ? onSaved : onClose}>
      {link ? (
        <div className="stack">
          <p>Payment link created. Share it with {client.full_name}; the payment is marked paid automatically.</p>
          <input readOnly value={link} onFocus={(e) => e.target.select()} />
          <button className="primary" onClick={() => navigator.clipboard.writeText(link)}>Copy link</button>
        </div>
      ) : (
        <form className="form" onSubmit={save}>
          <label>Amount<input type="number" step="0.01" min="0.01" value={f.amount} onChange={set('amount')} required /></label>
          <label>Currency<input value={f.currency} onChange={set('currency')} maxLength={3} required /></label>
          <label>Sessions included<input type="number" min="1" value={f.sessions} onChange={set('sessions')} /></label>
          {mode === 'manual' ? (
            <>
              <label>Status<select value={f.status} onChange={set('status')}><option value="paid">Paid</option><option value="pending">Pending</option></select></label>
              <label>Method<select value={f.method} onChange={set('method')}><option value="cash">Cash</option><option value="bank_transfer">Bank transfer</option><option value="card">Card</option><option value="other">Other</option></select></label>
              {f.status === 'pending' && <label>Due date<input type="date" value={f.due_on} onChange={set('due_on')} /></label>}
            </>
          ) : (
            <label className="full">Description<input value={f.description} onChange={set('description')} placeholder="10 personal training sessions" /></label>
          )}
          {err && <div className="error full">{err}</div>}
          <div className="full row" style={{ justifyContent: 'flex-end' }}><button type="button" onClick={onClose}>Cancel</button><button className="primary">{mode === 'link' ? 'Create link' : 'Save'}</button></div>
        </form>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- bookings
function Bookings({ client, onChanged }: { client: any; onChanged: () => void }) {
  const { trainer } = useTrainer();
  const [adding, setAdding] = useState(false);
  const { data, reload } = useAsync(async () => rows(await supabase.from('bookings').select('*').eq('client_id', client.id).order('starts_at', { ascending: false }).limit(100)) as any[], [client.id]);
  const setStatus = async (b: any, status: string) => {
    const { error } = await supabase.from('bookings').update({ status }).eq('id', b.id);
    if (error) alert(error.message);
    reload(); onChanged();
  };
  return (
    <Card title="Sessions" actions={<button className="primary" onClick={() => setAdding(true)}>+ Book session</button>}>
      {data?.length ? (
        <table>
          <thead><tr><th>When</th><th>Status</th><th>Source</th><th /></tr></thead>
          <tbody>
            {data.map((b) => (
              <tr key={b.id}>
                <td>{dateTime(b.starts_at, trainer.timezone)}</td>
                <td><Badge value={b.status} /></td>
                <td className="muted small">{label(b.source)}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>
                  {['scheduled', 'confirmed'].includes(b.status) && (
                    <>
                      <button className="link" onClick={() => setStatus(b, 'completed')}>Completed</button>
                      <button className="link" onClick={() => setStatus(b, 'no_show')}>No-show</button>
                      <button className="link danger" onClick={() => setStatus(b, 'cancelled')}>Cancel</button>
                    </>
                  )}
                  {b.status === 'completed' && <button className="link" onClick={() => setStatus(b, 'scheduled')}>Undo</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <Empty>No sessions yet.</Empty>}
      {adding && <BookModal clientId={client.id} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); onChanged(); }} />}
    </Card>
  );
}

export function BookModal({ clientId, onClose, onSaved }: { clientId?: string; onClose: () => void; onSaved: () => void }) {
  const { trainer } = useTrainer();
  const { data: clients } = useAsync(async () => rows(await supabase.from('clients').select('id, full_name').eq('status', 'active').is('deleted_at', null).order('full_name')) as any[]);
  const [f, setF] = useState({ client_id: clientId ?? '', date: todayIn(trainer.timezone), time: '17:00', minutes: String(trainer.default_session_minutes), location: '' });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<any>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const start = zonedToUtc(`${f.date}T${f.time}`, trainer.timezone);
    const end = new Date(new Date(start).getTime() + Number(f.minutes) * 60000).toISOString();
    const { error } = await supabase.from('bookings').insert({ trainer_id: trainer.id, client_id: f.client_id, starts_at: start, ends_at: end, source: 'dashboard', location: f.location || null });
    if (error) return setErr(error.message.includes('bookings_no_overlap') ? 'That time overlaps another session.' : error.message);
    onSaved();
  };
  return (
    <Modal title="Book session" onClose={onClose}>
      <form className="form" onSubmit={save}>
        <label className="full">Client
          <select value={f.client_id} onChange={set('client_id')} required>
            <option value="">Choose…</option>
            {(clients ?? []).map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
          </select>
        </label>
        <label>Date<input type="date" value={f.date} onChange={set('date')} required /></label>
        <label>Time ({trainer.timezone})<input type="time" value={f.time} onChange={set('time')} required /></label>
        <label>Minutes<input type="number" min="15" max="240" step="5" value={f.minutes} onChange={set('minutes')} /></label>
        <label>Location<input value={f.location} onChange={set('location')} /></label>
        {err && <div className="error full">{err}</div>}
        <div className="full row" style={{ justifyContent: 'flex-end' }}><button type="button" onClick={onClose}>Cancel</button><button className="primary">Book</button></div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- videos
function Videos({ clientId }: { clientId: string }) {
  const { data, reload } = useAsync(async () => {
    const [v, a, e] = await Promise.all([
      supabase.from('videos').select('*').eq('client_id', clientId).order('created_at', { ascending: false }),
      supabase.from('video_analyses').select('*').eq('client_id', clientId).order('created_at', { ascending: false }),
      supabase.from('exercises').select('id, name, category').order('name'),
    ]);
    return { videos: rows(v) as any[], analyses: rows(a) as any[], exercises: rows(e) as any[] };
  }, [clientId]);
  if (!data) return <Loading />;
  if (!data.videos.length) return <Card><Empty>No videos yet. Send one on WhatsApp with the client's name, e.g. "Adam squat".</Empty></Card>;
  return (
    <div className="stack" style={{ gap: 16 }}>
      {data.videos.map((v) => (
        <VideoReview key={v.id} video={v} analysis={data.analyses.find((a) => a.video_id === v.id) ?? null} exercises={data.exercises} onChanged={reload} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- plans
function Plans({ clientId }: { clientId: string }) {
  const { data, reload } = useAsync(async () => {
    const plans = rows(await supabase.from('workout_plans').select('*').eq('client_id', clientId).order('created_at', { ascending: false })) as any[];
    const items = plans.length ? (rows(await supabase.from('workout_plan_items').select('*, exercises(name)').in('plan_id', plans.map((p) => p.id)).order('day_label').order('position')) as any[]) : [];
    return plans.map((p) => ({ ...p, items: items.filter((i) => i.plan_id === p.id) }));
  }, [clientId]);
  const setStatus = async (p: any, status: string) => {
    await supabase.from('workout_plans').update({ status, approved_at: status === 'approved' ? new Date().toISOString() : p.approved_at }).eq('id', p.id);
    reload();
  };
  if (!data) return <Loading />;
  if (!data.length) return <Card><Empty>No plans yet. Ask the assistant: "Create a 4-week strength plan for Adam, 3 days a week."</Empty></Card>;
  return (
    <div className="stack" style={{ gap: 16 }}>
      {data.map((p) => {
        const days = [...new Set(p.items.map((i: any) => i.day_label))] as string[];
        return (
          <Card key={p.id} title={<>{p.title} <Badge value={p.status} /></>} actions={
            <div className="row">
              {p.status === 'draft' && <button className="primary" onClick={() => setStatus(p, 'approved')}>Approve</button>}
              {p.status !== 'archived' && <button onClick={() => setStatus(p, 'archived')}>Archive</button>}
            </div>
          }>
            <div className="muted small" style={{ marginBottom: 10 }}>{p.goal} · {p.starts_on} → {p.ends_on} {p.generated_by_ai && '· AI draft'}</div>
            {p.generation_inputs?.coach_notes && <p className="small">{p.generation_inputs.coach_notes}</p>}
            <div className="grid g2">
              {days.map((d) => (
                <div key={d}>
                  <h3>{d}</h3>
                  <table>
                    <tbody>
                      {p.items.filter((i: any) => i.day_label === d).map((i: any) => (
                        <tr key={i.id}><td>{i.exercises?.name}{i.notes && <div className="small muted">{i.notes}</div>}</td><td className="num">{i.sets}×{i.reps}</td><td className="num">{i.target_weight_kg ? `${i.target_weight_kg} kg` : ''}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
            <p className="small muted">To send it to the client, tell the assistant: "Send {p.title} to the client".</p>
          </Card>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- notes, goals, measurements
function Notes({ client }: { client: any }) {
  const { trainer } = useTrainer();
  const [note, setNote] = useState('');
  const [goal, setGoal] = useState('');
  const [m, setM] = useState({ weight_kg: '', body_fat_pct: '', waist_cm: '' });
  const { data, reload } = useAsync(async () => {
    const [n, g, ms] = await Promise.all([
      supabase.from('trainer_notes').select('*').eq('client_id', client.id).order('created_at', { ascending: false }),
      supabase.from('goals').select('*').eq('client_id', client.id).order('created_at'),
      supabase.from('body_measurements').select('*').eq('client_id', client.id).order('measured_on', { ascending: false }),
    ]);
    return { notes: rows(n) as any[], goals: rows(g) as any[], meas: rows(ms) as any[] };
  }, [client.id]);

  const addNote = async () => {
    if (!note.trim()) return;
    await supabase.from('trainer_notes').insert({ trainer_id: trainer.id, client_id: client.id, body: note.trim(), source: 'dashboard' });
    setNote(''); reload();
  };
  const addGoal = async () => {
    if (!goal.trim()) return;
    await supabase.from('goals').insert({ trainer_id: trainer.id, client_id: client.id, title: goal.trim() });
    setGoal(''); reload();
  };
  const toggleGoal = async (g: any) => {
    const achieved = g.status !== 'achieved';
    await supabase.from('goals').update({ status: achieved ? 'achieved' : 'active', achieved_at: achieved ? new Date().toISOString() : null }).eq('id', g.id);
    reload();
  };
  const addMeasurement = async () => {
    await supabase.from('body_measurements').insert({
      trainer_id: trainer.id, client_id: client.id, weight_kg: m.weight_kg ? Number(m.weight_kg) : null,
      body_fat_pct: m.body_fat_pct ? Number(m.body_fat_pct) : null, measurements: m.waist_cm ? { waist_cm: Number(m.waist_cm) } : {},
    });
    setM({ weight_kg: '', body_fat_pct: '', waist_cm: '' }); reload();
  };
  const toggleVisible = async (n: any) => { await supabase.from('trainer_notes').update({ visible_to_client: !n.visible_to_client }).eq('id', n.id); reload(); };

  return (
    <div className="grid g2">
      <Card title="Trainer notes">
        <div className="stack">
          <textarea placeholder="Add an observation…" value={note} onChange={(e) => setNote(e.target.value)} />
          <div><button className="primary" onClick={addNote}>Add note</button></div>
          {data?.notes.map((n) => (
            <div key={n.id} style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
              <div className="row between small muted">
                <span>{dateTime(n.created_at, trainer.timezone)} · {label(n.source)}</span>
                <button className="link small" onClick={() => toggleVisible(n)}>{n.visible_to_client ? 'Visible to client' : 'Private'}</button>
              </div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{n.body}</div>
              {n.voice_path && <VoicePlayer path={n.voice_path} />}
            </div>
          ))}
        </div>
      </Card>
      <div className="stack">
        <Card title="Goals & achievements">
          <div className="row" style={{ marginBottom: 10 }}><input placeholder="e.g. Squat 100 kg by June" value={goal} onChange={(e) => setGoal(e.target.value)} style={{ flex: 1, width: 'auto' }} /><button onClick={addGoal}>Add</button></div>
          {data?.goals.length ? data.goals.map((g) => (
            <div key={g.id} className="row between" style={{ padding: '6px 0' }}>
              <span style={{ textDecoration: g.status === 'abandoned' ? 'line-through' : undefined }}>{g.title}{g.target_date && <span className="small muted"> · by {g.target_date}</span>}</span>
              <button className="link" onClick={() => toggleGoal(g)}><Badge value={g.status} /></button>
            </div>
          )) : <span className="muted">No goals yet.</span>}
        </Card>
        <Card title="Body measurements">
          <div className="row" style={{ marginBottom: 10 }}>
            <input placeholder="Weight kg" value={m.weight_kg} onChange={(e) => setM({ ...m, weight_kg: e.target.value })} style={{ width: 110 }} />
            <input placeholder="Body fat %" value={m.body_fat_pct} onChange={(e) => setM({ ...m, body_fat_pct: e.target.value })} style={{ width: 110 }} />
            <input placeholder="Waist cm" value={m.waist_cm} onChange={(e) => setM({ ...m, waist_cm: e.target.value })} style={{ width: 110 }} />
            <button onClick={addMeasurement}>Add</button>
          </div>
          {data?.meas.length ? (
            <table>
              <thead><tr><th>Date</th><th className="num">Weight</th><th className="num">Body fat</th><th>Other</th></tr></thead>
              <tbody>{data.meas.map((x) => <tr key={x.id}><td>{x.measured_on}</td><td className="num">{x.weight_kg ?? '—'}</td><td className="num">{x.body_fat_pct ? `${x.body_fat_pct}%` : '—'}</td><td className="small">{Object.entries(x.measurements ?? {}).map(([k, v]) => `${label(k)} ${v}`).join(', ')}</td></tr>)}</tbody>
            </table>
          ) : <span className="muted">No measurements yet.</span>}
        </Card>
      </div>
    </div>
  );
}

function VoicePlayer({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { signedUrl('voice-notes', path).then(setUrl); }, [path]);
  return url ? <audio controls src={url} style={{ width: '100%', marginTop: 6 }} /> : null;
}

// ---------------------------------------------------------------- photos
function Photos({ clientId }: { clientId: string }) {
  const { trainer } = useTrainer();
  const { data, reload } = useAsync(async () => {
    const list = rows(await supabase.from('client_photos').select('*').eq('client_id', clientId).order('taken_on', { ascending: false })) as any[];
    return Promise.all(list.map(async (p) => ({ ...p, url: await signedUrl('client-images', p.storage_path) })));
  }, [clientId]);
  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const id = crypto.randomUUID();
    const path = `${trainer.id}/${clientId}/photos/${id}.${file.name.split('.').pop()}`;
    const up = await supabase.storage.from('client-images').upload(path, file, { contentType: file.type });
    if (up.error) return alert(up.error.message);
    await supabase.from('client_photos').insert({ id, trainer_id: trainer.id, client_id: clientId, storage_path: path });
    reload();
  };
  return (
    <Card title="Progress photos" actions={<label className="btn" style={{ flexDirection: 'row' }}>Upload<input type="file" accept="image/*" hidden onChange={upload} /></label>}>
      {data?.length ? (
        <div className="thumbs">{data.map((p) => <a key={p.id} href={p.url ?? '#'} target="_blank" rel="noreferrer"><img src={p.url ?? ''} alt={p.caption ?? 'progress photo'} /><div className="small muted">{p.taken_on}</div></a>)}</div>
      ) : <Empty>No photos yet.</Empty>}
    </Card>
  );
}

// ---------------------------------------------------------------- reports
function Reports({ client }: { client: any }) {
  const { trainer } = useTrainer();
  const lastMonth = (() => { const d = new Date(); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })();
  const [month, setMonth] = useState(lastMonth);
  const [busy, setBusy] = useState(false);
  const { data, reload } = useAsync(async () => rows(await supabase.from('reports').select('*').eq('client_id', client.id).order('created_at', { ascending: false })) as any[], [client.id]);
  const generate = async () => {
    setBusy(true);
    try { await api('/api/reports/monthly', { client_id: client.id, month }); reload(); } catch (e: any) { alert(e.message); } finally { setBusy(false); }
  };
  const open = async (path: string) => { const u = await signedUrl('reports', path); if (u) window.open(u, '_blank'); };
  return (
    <Card title="Reports" actions={<div className="row"><input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ width: 160 }} /><button className="primary" disabled={busy} onClick={generate}>{busy ? 'Generating…' : 'Generate monthly PDF'}</button></div>}>
      {data?.length ? (
        <table>
          <thead><tr><th>Type</th><th>Period</th><th>Created</th><th /></tr></thead>
          <tbody>{data.map((r) => <tr key={r.id}><td><Badge value={r.type} /></td><td>{r.period_start} → {r.period_end}</td><td>{dateTime(r.created_at, trainer.timezone)}</td><td>{r.pdf_path ? <button className="link" onClick={() => open(r.pdf_path)}>Open PDF</button> : <span className="muted small">summary only</span>}</td></tr>)}</tbody>
        </table>
      ) : <Empty>No reports yet. Weekly summaries are generated every Monday; monthly PDFs on the 1st.</Empty>}
    </Card>
  );
}
