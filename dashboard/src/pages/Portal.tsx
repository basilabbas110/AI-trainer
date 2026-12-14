import { useState } from 'react';
import { signedUrl, supabase } from '../lib/supabase';
import { dateTime, money } from '../lib/format';
import { rows, useAsync } from '../lib/useAsync';
import { Badge, Card, Empty, Loading, Stat, Tabs } from '../components/ui';
import Progress from '../components/Progress';
import VideoReview from '../components/VideoReview';

type T = 'home' | 'progress' | 'plan' | 'videos' | 'reports';

/** Read-only client portal. RLS limits every query to the signed-in client's own records. */
export default function Portal() {
  const [tab, setTab] = useState<T>('home');
  const { data } = useAsync(async () => {
    const { data: auth } = await supabase.auth.getUser();
    const client = rows(await supabase.from('clients').select('*').eq('auth_user_id', auth.user!.id).single()) as any;
    const [bal, bookings, payments, plan, notes] = await Promise.all([
      supabase.from('client_session_balance').select('*').eq('client_id', client.id).maybeSingle(),
      supabase.from('bookings').select('*').eq('client_id', client.id).gte('starts_at', new Date().toISOString()).in('status', ['scheduled', 'confirmed']).order('starts_at'),
      supabase.from('payments').select('*').eq('client_id', client.id).order('created_at', { ascending: false }).limit(10),
      supabase.from('workout_plans').select('*, workout_plan_items(*, exercises(name))').eq('client_id', client.id).order('created_at', { ascending: false }).limit(1),
      supabase.from('trainer_notes').select('*').eq('client_id', client.id).order('created_at', { ascending: false }).limit(10),
    ]);
    return { client, bal: bal.data, bookings: rows(bookings) as any[], payments: rows(payments) as any[], plan: (rows(plan) as any[])[0], notes: rows(notes) as any[] };
  });

  if (!data) return <Loading />;
  const { client } = data;

  return (
    <div className="main" style={{ margin: '0 auto' }}>
      <div className="page-head">
        <div><h1>Hi {client.full_name.split(' ')[0]} 👋</h1><div className="muted">Your training at a glance.</div></div>
        <button onClick={() => supabase.auth.signOut()}>Sign out</button>
      </div>
      <Tabs<T> tabs={[['home', 'Overview'], ['progress', 'Progress'], ['plan', 'Workout plan'], ['videos', 'Video feedback'], ['reports', 'Reports']]} value={tab} onChange={setTab} />
      {tab === 'home' && (
        <div className="stack" style={{ gap: 16 }}>
          <div className="grid g3">
            <Stat k="Sessions left" v={data.bal?.sessions_remaining ?? 0} d={`${data.bal?.sessions_used ?? 0} used`} />
            <Stat k="Next session" v={data.bookings[0] ? dateTime(data.bookings[0].starts_at) : '—'} />
            <Stat k="Payments due" v={data.payments.filter((p) => p.status === 'pending').length} />
          </div>
          <div className="grid g2">
            <Card title="Upcoming sessions">
              {data.bookings.length ? data.bookings.map((b) => <div className="slot" key={b.id}><span style={{ flex: 1 }}>{dateTime(b.starts_at)}</span><Badge value={b.status} /></div>) : <Empty>No sessions booked. Message your trainer's assistant on WhatsApp to book.</Empty>}
            </Card>
            <Card title="Payments">
              {data.payments.length ? (
                <table><tbody>{data.payments.map((p) => (
                  <tr key={p.id}><td>{money(p.amount, p.currency)}</td><td><Badge value={p.status} /></td><td>{p.status === 'pending' && p.stripe_checkout_url && <a href={p.stripe_checkout_url}>Pay now</a>}</td></tr>
                ))}</tbody></table>
              ) : <Empty>No payments.</Empty>}
            </Card>
          </div>
          {data.notes.length > 0 && <Card title="Notes from your trainer">{data.notes.map((n) => <p key={n.id} style={{ whiteSpace: 'pre-wrap' }}>{n.body}</p>)}</Card>}
        </div>
      )}
      {tab === 'progress' && <Progress clientId={client.id} />}
      {tab === 'plan' && (
        data.plan ? (
          <Card title={data.plan.title}>
            <div className="muted small" style={{ marginBottom: 10 }}>{data.plan.goal}</div>
            {[...new Set(data.plan.workout_plan_items.map((i: any) => i.day_label))].sort().map((d: any) => (
              <div key={d} style={{ marginBottom: 14 }}>
                <h3>{d}</h3>
                <table><tbody>{data.plan.workout_plan_items.filter((i: any) => i.day_label === d).sort((a: any, b: any) => a.position - b.position).map((i: any) => (
                  <tr key={i.id}><td>{i.exercises?.name}{i.notes && <div className="small muted">{i.notes}</div>}</td><td className="num">{i.sets}×{i.reps}</td><td className="num">{i.target_weight_kg ? `${i.target_weight_kg} kg` : ''}</td></tr>
                ))}</tbody></table>
              </div>
            ))}
          </Card>
        ) : <Card><Empty>Your trainer hasn't shared a plan yet.</Empty></Card>
      )}
      {tab === 'videos' && <ClientVideos clientId={client.id} />}
      {tab === 'reports' && <ClientReports clientId={client.id} />}
    </div>
  );
}

function ClientVideos({ clientId }: { clientId: string }) {
  const { data } = useAsync(async () => {
    const analyses = rows(await supabase.from('video_analyses').select('*').eq('client_id', clientId).order('created_at', { ascending: false })) as any[];
    const videos = analyses.length ? (rows(await supabase.from('videos').select('*').in('id', analyses.map((a) => a.video_id))) as any[]) : [];
    const exercises = rows(await supabase.from('exercises').select('id, name')) as any[];
    return { analyses, videos, exercises };
  }, [clientId]);
  if (!data) return <Loading />;
  if (!data.analyses.length) return <Card><Empty>No reviewed videos yet.</Empty></Card>;
  return <div className="stack" style={{ gap: 16 }}>{data.analyses.map((a) => {
    const v = data.videos.find((x) => x.id === a.video_id);
    return v ? <VideoReview key={a.id} video={v} analysis={a} exercises={data.exercises} readOnly /> : null;
  })}</div>;
}

function ClientReports({ clientId }: { clientId: string }) {
  const { data } = useAsync(async () => rows(await supabase.from('reports').select('*').eq('client_id', clientId).not('pdf_path', 'is', null).order('created_at', { ascending: false })) as any[], [clientId]);
  const open = async (p: string) => { const u = await signedUrl('reports', p); if (u) window.open(u, '_blank'); };
  if (!data) return <Loading />;
  return <Card title="Monthly reports">{data.length ? data.map((r) => <div key={r.id} className="row between" style={{ padding: '6px 0' }}><span>{r.period_start.slice(0, 7)}</span><button className="link" onClick={() => open(r.pdf_path)}>Open PDF</button></div>) : <Empty>No reports yet.</Empty>}</Card>;
}
