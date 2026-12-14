import { useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { supabase } from '../lib/supabase';
import { rows, useAsync } from '../lib/useAsync';
import { Card, Empty, Loading, Stat } from './ui';

const BRAND = '#1f4fd8';
const axis = { fontSize: 12, fill: '#5b6675' };

/** Strength, technique and body-composition progress for one client (works for trainer and portal). */
export default function Progress({ clientId }: { clientId: string }) {
  const [exId, setExId] = useState<string>('');
  const { data, loading } = useAsync(async () => {
    const [prog, prs, forms, meas, ex] = await Promise.all([
      supabase.from('exercise_progress').select('*').eq('client_id', clientId).order('performed_on'),
      supabase.from('personal_records').select('*').eq('client_id', clientId),
      supabase.from('form_score_history').select('*').eq('client_id', clientId).order('created_at'),
      supabase.from('body_measurements').select('*').eq('client_id', clientId).order('measured_on'),
      supabase.from('exercises').select('id, name'),
    ]);
    return { prog: rows(prog) as any[], prs: rows(prs) as any[], forms: rows(forms) as any[], meas: rows(meas) as any[], names: new Map((rows(ex) as any[]).map((e) => [e.id, e.name])) };
  }, [clientId]);

  const exercisesWithData = useMemo(() => [...new Set((data?.prog ?? []).map((p) => p.exercise_id))], [data]);
  const current = exId || exercisesWithData[0] || '';
  const series = (data?.prog ?? []).filter((p) => p.exercise_id === current).map((p) => ({ date: p.performed_on, top: Number(p.top_weight_kg), e1rm: p.est_1rm_kg ? Math.round(p.est_1rm_kg) : null }));
  const formSeries = (data?.forms ?? []).map((f) => ({ date: f.created_at.slice(0, 10), score: Number(f.overall_score), ex: data?.names.get(f.exercise_id) }));

  if (loading || !data) return <Loading />;

  const firstForm = formSeries[0]?.score;
  const lastForm = formSeries[formSeries.length - 1]?.score;

  // First vs latest top weight per exercise
  const table = exercisesWithData.map((id) => {
    const r = data.prog.filter((p) => p.exercise_id === id);
    return { id, name: data.names.get(id), first: Number(r[0].top_weight_kg), last: Number(r[r.length - 1].top_weight_kg) };
  });

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="grid g3">
        <Stat k="Initial form score" v={firstForm !== undefined ? `${Math.round(firstForm)}%` : '—'} />
        <Stat k="Latest form score" v={lastForm !== undefined ? `${Math.round(lastForm)}%` : '—'} d={firstForm !== undefined && lastForm !== undefined && formSeries.length > 1 ? `${lastForm - firstForm >= 0 ? '+' : ''}${Math.round(lastForm - firstForm)} percentage points` : undefined} />
        <Stat k="Personal records" v={data.prs.length} />
      </div>

      <Card title="Strength progress" actions={exercisesWithData.length > 0 && (
        <select value={current} onChange={(e) => setExId(e.target.value)} style={{ width: 220 }}>
          {exercisesWithData.map((id) => <option key={id} value={id}>{data.names.get(id)}</option>)}
        </select>
      )}>
        {series.length ? (
          <ResponsiveContainer width="100%" height={260}>
            <LineChart data={series} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid stroke="#eaedf1" vertical={false} />
              <XAxis dataKey="date" tick={axis} tickLine={false} axisLine={{ stroke: '#dce1e8' }} />
              <YAxis tick={axis} tickLine={false} axisLine={false} unit=" kg" width={64} />
              <Tooltip />
              <Line type="monotone" dataKey="top" name="Top set" stroke={BRAND} strokeWidth={2} dot={{ r: 3 }} />
              <Line type="monotone" dataKey="e1rm" name="Est. 1RM" stroke="#9db1ea" strokeWidth={2} strokeDasharray="4 4" dot={false} />
            </LineChart>
          </ResponsiveContainer>
        ) : <Empty>No logged sets yet. Tell the assistant e.g. "Adam squatted 3×8 at 65 kg".</Empty>}
      </Card>

      <div className="grid g2">
        <Card title="Exercise history">
          {table.length ? (
            <table>
              <thead><tr><th>Exercise</th><th className="num">Initial</th><th className="num">Latest</th></tr></thead>
              <tbody>{table.map((t) => <tr key={t.id}><td>{t.name}</td><td className="num">{t.first} kg</td><td className="num"><strong>{t.last} kg</strong></td></tr>)}</tbody>
            </table>
          ) : <Empty>No history yet.</Empty>}
        </Card>
        <Card title="Technique score">
          {formSeries.length ? (
            <ResponsiveContainer width="100%" height={220}>
              <LineChart data={formSeries} margin={{ top: 8, right: 16, bottom: 0, left: -16 }}>
                <CartesianGrid stroke="#eaedf1" vertical={false} />
                <XAxis dataKey="date" tick={axis} tickLine={false} axisLine={{ stroke: '#dce1e8' }} />
                <YAxis domain={[0, 100]} tick={axis} tickLine={false} axisLine={false} />
                <Tooltip />
                <Line type="monotone" dataKey="score" name="Score" stroke={BRAND} strokeWidth={2} dot={{ r: 3 }} />
              </LineChart>
            </ResponsiveContainer>
          ) : <Empty>No analysed videos yet.</Empty>}
        </Card>
      </div>

      {data.meas.length > 0 && (
        <Card title="Body weight">
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={data.meas.filter((m) => m.weight_kg).map((m) => ({ date: m.measured_on, kg: Number(m.weight_kg) }))} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid stroke="#eaedf1" vertical={false} />
              <XAxis dataKey="date" tick={axis} tickLine={false} axisLine={{ stroke: '#dce1e8' }} />
              <YAxis tick={axis} tickLine={false} axisLine={false} unit=" kg" width={64} domain={['auto', 'auto']} />
              <Tooltip />
              <Line type="monotone" dataKey="kg" name="Weight" stroke={BRAND} strokeWidth={2} dot={{ r: 3 }} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
      )}
    </div>
  );
}
