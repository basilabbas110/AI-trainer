import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis } from 'recharts';
import { api, supabase } from '../lib/supabase';
import { money } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Card, Empty, ErrorBox, Loading } from '../components/ui';
import { useTrainer } from '../lib/trainer';

type A = {
  period: { days: number; from: string; to: string };
  revenue: {
    by_currency: { currency: string; amount: number }[];
    consolidated: number | null;
    consolidated_previous: number | null;
    change_pct: number | null;
    base_currency: string;
    outstanding_by_currency: { currency: string; amount: number }[];
    paying_clients: number;
  };
  clients: { active: number; new: number; trained: number };
  sessions: { completed: number; no_shows: number; cancelled: number; previous_completed: number };
  attendance_rate: number | null;
  retention: { rate: number | null; retained: number; of: number };
  utilisation: { rate: number | null; booked_hours: number; available_hours: number };
  top_clients: { name: string; sessions: number }[];
};

const PERIODS: [number, string][] = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '12 months']];
const PLATE = { blue: '#1f4fd8', green: '#168a4f', yellow: '#e8a800', red: '#d02f3f', idle: '#c3cad4' };

/** Health colour for a percentage: the plate you'd want to see on the bar. */
const tone = (v: number | null) => (v === null ? PLATE.idle : v >= 75 ? PLATE.green : v >= 50 ? PLATE.yellow : PLATE.red);

/** Percentage gauge drawn as a bumper plate: coloured rubber ring around a steel hub. */
function PlateGauge({ value, label }: { value: number | null; label: string }) {
  const r = 50;
  const c = 2 * Math.PI * r;
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setShown(value ?? 0), 60);
    return () => clearTimeout(t);
  }, [value]);
  return (
    <div className="plate" role="img" aria-label={`${label}: ${value === null ? 'no data yet' : `${value}%`}`}>
      <svg viewBox="0 0 132 132">
        <circle cx="66" cy="66" r="64" fill="#eef1f4" />
        <circle cx="66" cy="66" r={r} fill="none" stroke="#dde2e8" strokeWidth="18" />
        <circle
          className="arc" cx="66" cy="66" r={r} fill="none" stroke={tone(value)} strokeWidth="18"
          strokeDasharray={c} strokeDashoffset={c * (1 - Math.min(100, Math.max(0, shown)) / 100)}
          transform="rotate(-90 66 66)"
        />
        <circle cx="66" cy="66" r="31" fill="#fff" stroke="#dce1e8" />
        {value === null ? (
          <text x="66" y="72" textAnchor="middle" className="unit">no data</text>
        ) : (
          <text x="66" y="76" textAnchor="middle"><tspan className="val">{value}</tspan><tspan className="unit" dx="1">%</tspan></text>
        )}
      </svg>
    </div>
  );
}

function Delta({ pct }: { pct: number | null }) {
  if (pct === null) return null;
  const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  return <span className={`delta ${cls}`}>{pct > 0 ? '▲' : pct < 0 ? '▼' : '■'} {Math.abs(pct)}% on the previous period</span>;
}

export default function Analytics() {
  const { trainer } = useTrainer();
  const base = trainer.default_currency;
  const [days, setDays] = useState(30);
  const { data, error, loading } = useAsync(() => api<A>(`/api/analytics?days=${days}`), [days]);

  // Six-month revenue trend, consolidated into the trainer's currency where FX rates exist
  const trend = useAsync(async () => {
    const [m, fx] = await Promise.all([
      supabase.from('monthly_financials').select('month, currency, received'),
      supabase.from('fx_rates').select('*').eq('quote_currency', base).order('rate_date', { ascending: false }),
    ]);
    const months = rows(m) as any[];
    const rates = rows(fx) as any[];
    const rate = (cur: string) => (cur === base ? 1 : Number(rates.find((r) => r.base_currency === cur)?.rate ?? 0));
    const now = new Date();
    return Array.from({ length: 6 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const total = months.filter((x) => String(x.month).startsWith(key)).reduce((a, x) => a + Number(x.received ?? 0) * rate(x.currency), 0);
      return { key, label: d.toLocaleString('en-GB', { month: 'short' }), total: Math.round(total), current: i === 5 };
    });
  }, [base]);

  const head = (
    <div className="page-head">
      <div>
        <h1>Business analytics</h1>
        <div className="muted">
          {data ? `${fmtDay(data.period.from)} to ${fmtDay(data.period.to)}, compared with the ${days} days before.` : 'Revenue, retention, attendance and utilisation.'}
        </div>
      </div>
      <div className="segmented" role="group" aria-label="Period">
        {PERIODS.map(([d, l]) => (
          <button key={d} className={d === days ? 'on' : ''} aria-pressed={d === days} onClick={() => setDays(d)}>{l}</button>
        ))}
      </div>
    </div>
  );

  if (loading && !data) return <>{head}<Loading /></>;
  if (error || !data) {
    const offline = error && /fetch/i.test(error);
    return <>{head}<ErrorBox error={offline ? 'Analytics need the AI PT server, and it isn’t reachable. Start the server, then reload this page.' : error} /></>;
  }

  const r = data.revenue;
  const headline = r.consolidated !== null ? money(r.consolidated, base) : r.by_currency.length ? money(r.by_currency[0].amount, r.by_currency[0].currency) : money(0, base);
  const s = data.sessions;
  const held = s.completed + s.no_shows + s.cancelled;
  const topMax = Math.max(1, ...data.top_clients.map((c) => c.sessions));

  return (
    <>
      {head}

      <section className="an-hero" aria-label="Revenue">
        <div className="money">
          <span className="label">Revenue received in the last {PERIODS.find(([d]) => d === days)?.[1]}</span>
          <span className="total">{headline}</span>
          <Delta pct={r.change_pct} />
          {r.consolidated === null && <span className="label">Some currencies have no FX rate, so they’re shown separately below.</span>}
          {r.by_currency.length > 1 || (r.by_currency.length === 1 && r.by_currency[0].currency !== base) ? (
            <div className="per-cur">{r.by_currency.map((x) => <span key={x.currency}><b>{money(x.amount, x.currency)}</b></span>)}</div>
          ) : null}
        </div>
        <div className="trend" aria-label="Revenue by month">
          {trend.data && trend.data.some((m) => m.total > 0) ? (
            <ResponsiveContainer width="100%" height={190}>
              <BarChart data={trend.data} margin={{ top: 10, right: 10, bottom: 0, left: 10 }}>
                <XAxis dataKey="label" tick={{ fontSize: 13, fill: '#9aa6b5' }} tickLine={false} axisLine={false} />
                <Tooltip
                  cursor={{ fill: 'rgba(255,255,255,.06)' }}
                  contentStyle={{ background: '#fff', border: 0, borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,.25)', fontFamily: 'Barlow' }}
                  formatter={(v) => [money(Number(v), base), 'Received']}
                />
                <Bar dataKey="total" radius={[5, 5, 0, 0]} maxBarSize={38}>
                  {trend.data.map((m) => <Cell key={m.key} fill={m.current ? PLATE.blue : '#3a4759'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="label" style={{ color: '#9aa6b5', padding: '70px 10px', textAlign: 'center' }}>Monthly revenue appears here once payments are recorded.</div>
          )}
        </div>
        <div className="facts">
          <div>
            <div className="k">Outstanding</div>
            <div className="v">{r.outstanding_by_currency.length ? r.outstanding_by_currency.map((x) => money(x.amount, x.currency)).join(' + ') : money(0, base)}</div>
          </div>
          <div>
            <div className="k">Paying clients</div>
            <div className="v">{r.paying_clients}</div>
          </div>
          <div>
            <div className="k">Previous period</div>
            <div className="v">{r.consolidated_previous === null ? 'Mixed currencies' : money(r.consolidated_previous, base)}</div>
          </div>
        </div>
      </section>

      <div className="plates">
        <Card className="plate-card">
          <PlateGauge value={data.retention.rate} label="Client retention" />
          <div>
            <h2>Client retention</h2>
            <p>
              {data.retention.of
                ? `${data.retention.retained} of ${data.retention.of} clients from the previous ${days} days trained again or have a session booked.`
                : `Shows once clients have completed sessions in the previous ${days} days.`}
            </p>
          </div>
        </Card>
        <Card className="plate-card">
          <PlateGauge value={data.attendance_rate} label="Attendance" />
          <div>
            <h2>Attendance</h2>
            <p>{s.completed + s.no_shows ? `${s.completed} attended, ${s.no_shows} no-show.` : 'Shows once sessions are marked attended or no-show.'}</p>
          </div>
        </Card>
        <Card className="plate-card">
          <PlateGauge value={data.utilisation.rate} label="Utilisation" />
          <div>
            <h2>Utilisation</h2>
            <p>
              {data.utilisation.available_hours
                ? `${data.utilisation.booked_hours} of ${data.utilisation.available_hours} working hours filled with sessions.`
                : <>Set your working hours in <Link to="/settings">Settings</Link> to measure how full your diary is.</>}
            </p>
          </div>
        </Card>
      </div>

      <div className="grid g3">
        <Card title="Sessions">
          <div className="stat"><div className="v">{s.completed}</div><div className="d">completed, against {s.previous_completed} in the previous period</div></div>
          {held ? (
            <>
              <div className="split" aria-hidden>
                <span style={{ width: `${(s.completed / held) * 100}%`, background: PLATE.green }} />
                <span style={{ width: `${(s.no_shows / held) * 100}%`, background: PLATE.red }} />
                <span style={{ width: `${(s.cancelled / held) * 100}%`, background: PLATE.idle }} />
              </div>
              <div className="legend">
                <span><i style={{ background: PLATE.green }} /><b>{s.completed}</b>completed</span>
                <span><i style={{ background: PLATE.red }} /><b>{s.no_shows}</b>no-show</span>
                <span><i style={{ background: PLATE.idle }} /><b>{s.cancelled}</b>cancelled</span>
              </div>
            </>
          ) : <p className="muted" style={{ marginBottom: 0 }}>No sessions in this period yet. Book one on WhatsApp: “Book Adam for Monday at 5 pm”.</p>}
        </Card>

        <Card title="Clients">
          <div className="clients-trio">
            <div><div className="v">{data.clients.active}</div><div className="k">active</div></div>
            <div><div className="v">{data.clients.new}</div><div className="k">new</div></div>
            <div><div className="v">{data.clients.trained}</div><div className="k">trained</div></div>
          </div>
          <p className="muted small" style={{ marginBottom: 0 }}>New and trained count only this period. <Link to="/clients">Open clients</Link></p>
        </Card>

        <Card title="Most active clients">
          {data.top_clients.length ? (
            data.top_clients.map((c) => (
              <div className="leader" key={c.name}>
                <span className="name">{c.name}</span>
                <span className="n">{c.sessions}</span>
                <div className="track"><div style={{ width: `${(c.sessions / topMax) * 100}%` }} /></div>
              </div>
            ))
          ) : <Empty>Clients appear here as they complete sessions.</Empty>}
        </Card>
      </div>
    </>
  );
}

const fmtDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
