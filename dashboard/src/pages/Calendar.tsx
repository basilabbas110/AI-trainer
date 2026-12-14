import { useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { time, todayIn, zonedToUtc } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, ErrorBox, Loading } from '../components/ui';
import { BookModal } from './ClientFolder';
import { useTrainer } from '../lib/trainer';

const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export default function Calendar() {
  const { trainer } = useTrainer();
  const tz = trainer.timezone;
  const [start, setStart] = useState(() => {
    const t = todayIn(tz);
    const dow = new Date(`${t}T12:00:00Z`).getUTCDay();
    return addDays(t, -((dow + 6) % 7)); // Monday
  });
  const [adding, setAdding] = useState(false);
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));

  const { data, error, loading, reload } = useAsync(async () => {
    const from = zonedToUtc(`${start}T00:00`, tz);
    const to = zonedToUtc(`${addDays(start, 7)}T00:00`, tz);
    return rows(await supabase.from('bookings').select('*, clients(full_name)').gte('starts_at', from).lt('starts_at', to).order('starts_at')) as any[];
  }, [start, tz]);

  const setStatus = async (id: string, status: string) => {
    const { error } = await supabase.from('bookings').update({ status }).eq('id', id);
    if (error) alert(error.message);
    reload();
  };
  const dayOf = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(iso));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Calendar</h1>
          <div className="muted">Times in {tz}. Double-bookings are blocked automatically; reminders go out 24 hours before.</div>
        </div>
        <div className="row">
          <button onClick={() => setStart(addDays(start, -7))}>← Prev</button>
          <button onClick={() => { const t = todayIn(tz); const dow = new Date(`${t}T12:00:00Z`).getUTCDay(); setStart(addDays(t, -((dow + 6) % 7))); }}>This week</button>
          <button onClick={() => setStart(addDays(start, 7))}>Next →</button>
          <button className="primary" onClick={() => setAdding(true)}>+ Book session</button>
        </div>
      </div>
      <Card>
        {loading ? <Loading /> : error ? <ErrorBox error={error} /> : days.map((d) => {
          const list = (data ?? []).filter((b) => dayOf(b.starts_at) === d);
          return (
            <div className="day" key={d}>
              <strong>{new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })}</strong>
              {d === todayIn(tz) && <span className="badge brand" style={{ marginLeft: 8 }}>Today</span>}
              {list.length ? list.map((b) => (
                <div className="slot" key={b.id}>
                  <span className="t">{time(b.starts_at, tz)}</span>
                  <Link to={`/clients/${b.client_id}?tab=bookings`} style={{ flex: 1 }}>{b.clients?.full_name}</Link>
                  <Badge value={b.status} />
                  {['scheduled', 'confirmed'].includes(b.status) && (
                    <span className="row">
                      <button className="link" onClick={() => setStatus(b.id, 'completed')}>Completed</button>
                      <button className="link" onClick={() => setStatus(b.id, 'no_show')}>No-show</button>
                      <button className="link danger" onClick={() => setStatus(b.id, 'cancelled')}>Cancel</button>
                    </span>
                  )}
                </div>
              )) : <div className="small muted" style={{ marginTop: 4 }}>No sessions</div>}
            </div>
          );
        })}
      </Card>
      {adding && <BookModal onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
    </>
  );
}
