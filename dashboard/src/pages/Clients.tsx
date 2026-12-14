import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { money } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, Empty, ErrorBox, Loading, Modal } from '../components/ui';
import { useTrainer } from '../lib/trainer';

export default function Clients() {
  const { trainer } = useTrainer();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('active');
  const [adding, setAdding] = useState(false);

  const { data, error, loading, reload } = useAsync(async () => {
    const [clients, bal, pay] = await Promise.all([
      supabase.from('clients').select('*').is('deleted_at', null).order('full_name'),
      supabase.from('client_session_balance').select('*'),
      supabase.from('client_payment_status').select('*'),
    ]);
    const b = new Map((rows(bal) as any[]).map((r) => [r.client_id, r]));
    const p = new Map((rows(pay) as any[]).map((r) => [r.client_id, r]));
    return (rows(clients) as any[]).map((c) => ({ ...c, balance: b.get(c.id), payment: p.get(c.id) }));
  });

  const list = useMemo(
    () => (data ?? []).filter((c) => (status === 'all' || c.status === status) && c.full_name.toLowerCase().includes(q.toLowerCase())),
    [data, q, status],
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Clients</h1>
          <div className="muted">Every client has a permanent folder. Mention a name on WhatsApp and the assistant opens it.</div>
        </div>
        <button className="primary" onClick={() => setAdding(true)}>+ Add client</button>
      </div>
      <Card>
        <div className="row" style={{ marginBottom: 12 }}>
          <input placeholder="Search clients…" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 320 }} />
          <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 160 }}>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>
        </div>
        {loading ? <Loading /> : error ? <ErrorBox error={error} /> : list.length ? (
          <table>
            <thead>
              <tr><th>Name</th><th>Phone</th><th className="num">Sessions left</th><th>Latest payment</th><th>Status</th></tr>
            </thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} className="click" onClick={() => nav(`/clients/${c.id}`)}>
                  <td><strong>{c.full_name}</strong></td>
                  <td className="muted">{c.phone ?? '—'}</td>
                  <td className="num">{c.balance?.sessions_remaining ?? 0}</td>
                  <td>{c.payment ? <>{money(c.payment.amount, c.payment.currency)} <Badge value={c.payment.status} /></> : <span className="muted">—</span>}</td>
                  <td><Badge value={c.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty>No clients yet. Add one here or tell the WhatsApp assistant.</Empty>
        )}
      </Card>
      {adding && <AddClient currency={trainer.default_currency} onClose={() => setAdding(false)} onSaved={(id) => { reload(); nav(`/clients/${id}`); }} />}
    </>
  );
}

function AddClient({ currency, onClose, onSaved }: { currency: string; onClose: () => void; onSaved: (id: string) => void }) {
  const { trainer } = useTrainer();
  const [f, setF] = useState({ name: '', phone: '', email: '', sessions: '', amount: '', currency, paid: 'paid' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const { data, error } = await supabase.rpc('create_client_with_package', {
      p_trainer_id: trainer.id,
      p_full_name: f.name.trim(),
      p_phone: f.phone.trim() || null,
      p_sessions: f.sessions ? Number(f.sessions) : null,
      p_price: f.amount ? Number(f.amount) : null,
      p_currency: f.currency.toUpperCase(),
      p_paid: f.paid === 'paid',
    });
    if (error) { setErr(error.message); setBusy(false); return; }
    if (f.email) await supabase.from('clients').update({ email: f.email.trim() }).eq('id', (data as any).client_id);
    onSaved((data as any).client_id);
  };

  return (
    <Modal title="Add client" onClose={onClose}>
      <form className="form" onSubmit={save}>
        <label className="full">Full name<input value={f.name} onChange={set('name')} required /></label>
        <label>WhatsApp number<input value={f.phone} onChange={set('phone')} placeholder="+971501234567" pattern="^\+\d{7,15}$" /></label>
        <label>E-mail (client portal)<input type="email" value={f.email} onChange={set('email')} /></label>
        <label>Sessions purchased<input type="number" min="1" value={f.sessions} onChange={set('sessions')} /></label>
        <label>Amount<input type="number" min="0" step="0.01" value={f.amount} onChange={set('amount')} /></label>
        <label>Currency<input value={f.currency} onChange={set('currency')} maxLength={3} /></label>
        <label>Payment status<select value={f.paid} onChange={set('paid')}><option value="paid">Paid</option><option value="pending">Pending</option></select></label>
        {err && <div className="error full">{err}</div>}
        <div className="full row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy}>Create client folder</button>
        </div>
      </form>
    </Modal>
  );
}
