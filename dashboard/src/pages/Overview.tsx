import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { money, time, todayIn, zonedToUtc } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, Empty, ErrorBox, Loading, Stat } from '../components/ui';
import { useTrainer } from '../lib/trainer';

export default function Overview() {
  const { trainer } = useTrainer();
  const tz = trainer.timezone;
  const { data, error, loading } = useAsync(async () => {
    const today = todayIn(tz);
    const month = `${today.slice(0, 7)}-01`;
    const start = zonedToUtc(`${today}T00:00`, tz);
    const end = new Date(new Date(start).getTime() + 86400000).toISOString();
    const [fin, pending, todays, clients, review, low, monthBookings] = await Promise.all([
      supabase.from('monthly_financials').select('*').eq('month', month),
      supabase.from('payments').select('amount, currency').eq('status', 'pending'),
      supabase.from('bookings').select('*, clients(full_name)').gte('starts_at', start).lt('starts_at', end).order('starts_at'),
      supabase.from('clients').select('id', { count: 'exact', head: true }).eq('status', 'active').is('deleted_at', null),
      supabase.from('videos').select('id', { count: 'exact', head: true }).eq('status', 'needs_review'),
      supabase.from('client_session_balance').select('*').lte('sessions_remaining', 1).gt('sessions_purchased', 0),
      supabase.from('bookings').select('status').gte('starts_at', zonedToUtc(`${today.slice(0, 7)}-01T00:00`, tz)).lt('starts_at', end),
    ]);
    const owed = new Map<string, number>();
    for (const p of rows(pending)) owed.set(p.currency, (owed.get(p.currency) ?? 0) + Number(p.amount));
    const mb = rows(monthBookings) as any[];
    const done = mb.filter((b) => b.status === 'completed').length;
    const missed = mb.filter((b) => b.status === 'no_show').length;
    return {
      fin: rows(fin) as any[], owed: [...owed.entries()], todays: rows(todays) as any[], activeClients: clients.count ?? 0,
      review: review.count ?? 0, low: rows(low) as any[], attendance: done + missed ? Math.round((done / (done + missed)) * 100) : null, done,
    };
  }, [tz]);

  if (loading) return <Loading />;
  if (error || !data) return <ErrorBox error={error} />;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Good {new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 18 ? 'afternoon' : 'evening'}, {trainer.full_name.split(' ')[0]}</h1>
          <div className="muted">Here's your business today.</div>
        </div>
      </div>

      <div className="grid g4" style={{ marginBottom: 16 }}>
        <Stat k="Received this month" v={data.fin.length ? data.fin.map((f) => money(f.received ?? 0, f.currency)).join(' · ') : money(0, trainer.default_currency)} d={`${data.fin.reduce((a, f) => a + (f.paying_clients ?? 0), 0)} paying clients`} />
        <Stat k="Outstanding" v={data.owed.length ? data.owed.map(([c, v]) => money(v, c)).join(' · ') : money(0, trainer.default_currency)} />
        <Stat k="Active clients" v={data.activeClients} d={`${data.done} sessions completed this month`} />
        <Stat k="Attendance" v={data.attendance === null ? '—' : `${data.attendance}%`} d="completed vs no-show, this month" />
      </div>

      <div className="grid g2">
        <Card title="Today's sessions" actions={<Link to="/calendar">Open calendar</Link>}>
          {data.todays.length ? (
            data.todays.map((b) => (
              <div className="slot" key={b.id}>
                <span className="t">{time(b.starts_at, tz)}</span>
                <Link to={`/clients/${b.client_id}`} style={{ flex: 1 }}>{b.clients?.full_name}</Link>
                <Badge value={b.status} />
              </div>
            ))
          ) : (
            <Empty>No sessions today.</Empty>
          )}
        </Card>
        <div className="stack">
          <Card title="Needs your attention">
            <div className="stack">
              <div className="row between">
                <span>Videos waiting for review</span>
                <Link to="/videos"><strong>{data.review}</strong></Link>
              </div>
              {data.low.map((c) => (
                <div className="row between" key={c.client_id}>
                  <Link to={`/clients/${c.client_id}`}>{c.full_name}</Link>
                  <span className="badge warn">{c.sessions_remaining} session{c.sessions_remaining === 1 ? '' : 's'} left – renew</span>
                </div>
              ))}
              {!data.review && !data.low.length && <span className="muted">All clear.</span>}
            </div>
          </Card>
          <Card title="Try on WhatsApp">
            <ul className="muted" style={{ margin: 0, paddingLeft: 18 }}>
              <li>"Add a new client called Adam. He's paid 1,500 AED for 10 sessions."</li>
              <li>"Book Adam for Monday at 5 pm."</li>
              <li>"Show me Adam's squat progress over the last three months."</li>
              <li>Send a video with the caption "Adam squat".</li>
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
