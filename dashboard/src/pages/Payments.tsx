import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { supabase } from '../lib/supabase';
import { date, label, money } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, Empty, ErrorBox, Loading, Stat } from '../components/ui';
import { useTrainer } from '../lib/trainer';

export default function Payments() {
  const { trainer } = useTrainer();
  const [status, setStatus] = useState('all');
  const { data, error, loading } = useAsync(async () => {
    const [p, m, fx] = await Promise.all([
      supabase.from('payments').select('*, clients(full_name)').order('created_at', { ascending: false }).limit(500),
      supabase.from('monthly_financials').select('*').order('month'),
      supabase.from('fx_rates').select('*').eq('quote_currency', trainer.default_currency).order('rate_date', { ascending: false }),
    ]);
    return { payments: rows(p) as any[], months: rows(m) as any[], fx: rows(fx) as any[] };
  }, [trainer.default_currency]);

  if (loading) return <Loading />;
  if (error || !data) return <ErrorBox error={error} />;

  const base = trainer.default_currency;
  const rate = (c: string) => (c === base ? 1 : data.fx.find((r) => r.base_currency === c)?.rate);
  const thisMonth = new Date().toISOString().slice(0, 7);
  const cur = data.months.filter((m) => m.month.startsWith(thisMonth));
  const owed = new Map<string, number>();
  for (const p of data.payments.filter((p) => p.status === 'pending')) owed.set(p.currency, (owed.get(p.currency) ?? 0) + Number(p.amount));
  const consolidated = cur.every((m) => rate(m.currency) !== undefined) ? cur.reduce((a, m) => a + Number(m.received ?? 0) * Number(rate(m.currency)), 0) : null;

  // Last 6 months, consolidated where FX rates exist
  const chart = [...new Set(data.months.map((m) => m.month))].slice(-6).map((month) => ({
    month: month.slice(0, 7),
    received: Math.round(data.months.filter((m) => m.month === month).reduce((a, m) => a + Number(m.received ?? 0) * Number(rate(m.currency) ?? 0), 0)),
  }));
  const list = data.payments.filter((p) => status === 'all' || p.status === status);

  return (
    <>
      <div className="page-head">
        <div><h1>Payments</h1><div className="muted">Each currency is kept separately; the consolidated figure uses your FX rates.</div></div>
      </div>
      <div className="grid g4" style={{ marginBottom: 16 }}>
        <Stat k="Received this month" v={cur.length ? cur.map((m) => money(m.received ?? 0, m.currency)).join(' · ') : money(0, base)} />
        <Stat k={`Consolidated (${base})`} v={consolidated === null ? 'FX rate missing' : money(consolidated, base)} />
        <Stat k="Outstanding" v={owed.size ? [...owed.entries()].map(([c, v]) => money(v, c)).join(' · ') : money(0, base)} />
        <Stat k="Paying clients" v={cur.reduce((a, m) => a + (m.paying_clients ?? 0), 0)} d="this month" />
      </div>
      <div className="grid g2" style={{ marginBottom: 16 }}>
        <Card title={`Revenue by month (${base})`}>
          {chart.length ? (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={chart} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#eaedf1" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 12, fill: '#5b6675' }} tickLine={false} axisLine={{ stroke: '#dce1e8' }} />
                <YAxis tick={{ fontSize: 12, fill: '#5b6675' }} tickLine={false} axisLine={false} width={70} />
                <Tooltip formatter={(v) => money(Number(v), base)} />
                <Bar dataKey="received" fill="#1f4fd8" radius={[4, 4, 0, 0]} maxBarSize={36} />
              </BarChart>
            </ResponsiveContainer>
          ) : <Empty>No payments yet.</Empty>}
        </Card>
        <Card title="Outstanding">
          {data.payments.filter((p) => p.status === 'pending').length ? (
            <table><tbody>{data.payments.filter((p) => p.status === 'pending').map((p) => (
              <tr key={p.id}><td><Link to={`/clients/${p.client_id}?tab=payments`}>{p.clients?.full_name}</Link></td><td className="num">{money(p.amount, p.currency)}</td><td className="small muted">{p.due_on ? `due ${p.due_on}` : ''}</td></tr>
            ))}</tbody></table>
          ) : <Empty>Nothing outstanding 🎉</Empty>}
        </Card>
      </div>
      <Card title="All payments" actions={
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 140 }}>
          <option value="all">All</option><option value="paid">Paid</option><option value="pending">Pending</option><option value="refunded">Refunded</option>
        </select>
      }>
        {list.length ? (
          <table>
            <thead><tr><th>Date</th><th>Client</th><th className="num">Amount</th><th>Method</th><th>Status</th></tr></thead>
            <tbody>{list.map((p) => (
              <tr key={p.id}>
                <td>{date(p.paid_at ?? p.created_at)}</td>
                <td><Link to={`/clients/${p.client_id}?tab=payments`}>{p.clients?.full_name}</Link></td>
                <td className="num">{money(p.amount, p.currency)}</td>
                <td>{p.method ? label(p.method) : '—'}</td>
                <td><Badge value={p.status} /></td>
              </tr>
            ))}</tbody>
          </table>
        ) : <Empty>No payments.</Empty>}
      </Card>
    </>
  );
}
