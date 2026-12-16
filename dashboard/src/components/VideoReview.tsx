import { useEffect, useState } from 'react';
import { supabase, signedUrl } from '../lib/supabase';
import { date, label } from '../lib/format';
import { Badge, ScoreBar } from './ui';

/** One video with its AI analysis, plus trainer review/override controls. */
export default function VideoReview({ video, analysis, exercises, onChanged, readOnly = false }: {
  video: any; analysis: any | null; exercises: any[]; onChanged?: () => void; readOnly?: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const ov = analysis?.trainer_overrides ?? {};
  const [form, setForm] = useState({
    exercise_id: ov.exercise_id ?? analysis?.detected_exercise_id ?? video.exercise_id ?? '',
    rep_count: String(ov.rep_count ?? analysis?.rep_count ?? ''),
    overall_score: String(ov.overall_score ?? analysis?.overall_score ?? ''),
    feedback: ov.coaching_feedback ?? analysis?.coaching_feedback ?? '',
    visible: Boolean(analysis?.visible_to_client),
  });

  useEffect(() => {
    signedUrl('client-videos', video.storage_path).then(setUrl);
  }, [video.storage_path]);

  const seek = (t?: number) => {
    const el = document.getElementById(`v-${video.id}`) as HTMLVideoElement | null;
    if (el && t !== undefined) { el.currentTime = t; el.play(); }
  };

  const save = async (approveOnly = false) => {
    if (!analysis) return;
    const overrides = approveOnly ? ov : {
      ...ov,
      exercise_id: form.exercise_id || undefined,
      exercise: exercises.find((e) => e.id === form.exercise_id)?.name,
      rep_count: form.rep_count === '' ? undefined : Number(form.rep_count),
      overall_score: form.overall_score === '' ? undefined : Number(form.overall_score),
      coaching_feedback: form.feedback,
    };
    const { data: auth } = await supabase.auth.getUser();
    await supabase.from('video_analyses').update({
      trainer_overrides: overrides, reviewed_at: new Date().toISOString(), reviewed_by: auth.user?.id, visible_to_client: form.visible,
    }).eq('id', analysis.id);
    await supabase.from('videos').update({ status: 'analysed', exercise_id: form.exercise_id || null }).eq('id', video.id);
    setEditing(false);
    onChanged?.();
  };

  const exName = exercises.find((e) => e.id === (ov.exercise_id ?? analysis?.detected_exercise_id ?? video.exercise_id))?.name ?? video.exercise_hint ?? 'Exercise';
  const score = ov.overall_score ?? analysis?.overall_score;

  return (
    <div className="card">
      <div className="grid g2">
        <div>
          {url ? <video id={`v-${video.id}`} src={url} controls preload="metadata" /> : <div className="empty">Loading video…</div>}
          <div className="row between small muted" style={{ marginTop: 6 }}>
            <span>{date(video.created_at)}</span>
            <Badge value={video.status} />
          </div>
        </div>
        <div className="stack">
          <div className="row between">
            <div>
              <h3 style={{ margin: 0 }}>{exName}</h3>
              {analysis?.detected_variation && <div className="small muted">{analysis.detected_variation}</div>}
            </div>
            {score !== null && score !== undefined && (
              <div style={{ textAlign: 'right' }}>
                <div className="score">{Math.round(score)}<span className="muted" style={{ fontSize: 14 }}>/100</span></div>
                <div className="small muted">{analysis?.reviewed_at ? 'Trainer reviewed' : 'Heuristic – review'}</div>
              </div>
            )}
          </div>

          {!analysis && <div className="muted">{video.status === 'failed' ? `Analysis failed: ${video.error ?? ''}` : 'Analysis in progress…'}</div>}

          {analysis && (
            <>
              {analysis.report && (
                <div className="row small" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {analysis.report.form_score != null && <span className="badge">Form {analysis.report.form_score}/10</span>}
                  <span className={`badge ${analysis.report.analysis_status === 'completed' ? '' : 'warn'}`}>{label(analysis.report.analysis_status)}</span>
                  <span className={`badge ${['Good', 'Fair'].includes(analysis.report.video_quality) ? '' : 'warn'}`}>Video {String(analysis.report.video_quality).toLowerCase()}</span>
                  {analysis.report.hold_seconds != null && <span className="badge">Hold {Math.round(analysis.report.hold_seconds)} s</span>}
                  {analysis.report.cadence_spm != null && <span className="badge">{analysis.report.cadence_spm} steps/min</span>}
                  {video.client_notified_at && <span className="badge">Sent to client</span>}
                </div>
              )}
              {analysis.report?.posture_analysis && <p className="small" style={{ margin: 0 }}><strong>Posture:</strong> {analysis.report.posture_analysis}</p>}
              {Object.entries(analysis.scores ?? {}).map(([k, v]) => <ScoreBar key={k} name={k} value={Number(v)} />)}
              <div className="small">
                Reps: <strong>{ov.rep_count ?? analysis.rep_count ?? '—'}</strong>
                {analysis.report?.incomplete_repetitions ? <span className="muted"> ({analysis.report.incomplete_repetitions} incomplete)</span> : null}
                {analysis.rep_count_confidence !== null && analysis.rep_count_confidence < 0.6 && <span className="badge warn" style={{ marginLeft: 6 }}>low confidence</span>}
                {analysis.recognition_confidence !== null && <span className="muted"> · recognition {Math.round(analysis.recognition_confidence * 100)}%</span>}
              </div>
              {analysis.strengths?.length > 0 && (
                <div><strong className="small">Strengths</strong><ul style={{ margin: '4px 0', paddingLeft: 18 }}>{analysis.strengths.map((s: string) => <li key={s}>{s}</li>)}</ul></div>
              )}
              {analysis.issues?.length > 0 && (
                <div>
                  <strong className="small">Areas to review</strong>
                  <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                    {analysis.issues.map((i: any, n: number) => (
                      <li key={n}>
                        {label(i.label)} {i.detail && <span className="muted small">– {i.detail}</span>}{' '}
                        {(i.at ?? i.t_start) !== undefined && <button className="link small" onClick={() => seek(i.t_start ?? i.at)}>▶ {Number(i.at ?? i.t_start).toFixed(1)}s</button>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {analysis.report?.recommendations?.length > 0 && (
                <div><strong className="small">Recommendations</strong><ul style={{ margin: '4px 0', paddingLeft: 18 }}>{analysis.report.recommendations.map((r: string) => <li key={r}>{r}</li>)}</ul></div>
              )}
              <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{ov.coaching_feedback ?? analysis.coaching_feedback}</p>
              {analysis.report?.not_assessed?.length > 0 && (
                <div className="small muted">Not assessed: {analysis.report.not_assessed.join('; ')}</div>
              )}
              {analysis.comparison && (
                <div className="small">Vs {analysis.comparison.previous_date}: <strong>{analysis.comparison.overall_delta > 0 ? '+' : ''}{analysis.comparison.overall_delta}</strong> points</div>
              )}
              {analysis.quality_flags?.length > 0 && (
                <div className="row">{analysis.quality_flags.map((f: string) => <span className="badge warn" key={f}>{label(f)}</span>)}</div>
              )}

              {!readOnly && !editing && (
                <div className="row">
                  {!analysis.reviewed_at && <button className="primary" onClick={() => save(true)}>Approve</button>}
                  <button onClick={() => setEditing(true)}>Correct</button>
                </div>
              )}
              {!readOnly && editing && (
                <div className="form">
                  <label className="full">Exercise
                    <select value={form.exercise_id} onChange={(e) => setForm({ ...form, exercise_id: e.target.value })}>
                      <option value="">Unknown</option>
                      {exercises.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                    </select>
                  </label>
                  <label>Reps<input type="number" value={form.rep_count} onChange={(e) => setForm({ ...form, rep_count: e.target.value })} /></label>
                  <label>Overall score<input type="number" min="0" max="100" value={form.overall_score} onChange={(e) => setForm({ ...form, overall_score: e.target.value })} /></label>
                  <label className="full">Feedback<textarea value={form.feedback} onChange={(e) => setForm({ ...form, feedback: e.target.value })} /></label>
                  <label className="full" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <input type="checkbox" style={{ width: 'auto' }} checked={form.visible} onChange={(e) => setForm({ ...form, visible: e.target.checked })} /> Show in client portal
                  </label>
                  <div className="full row"><button className="primary" onClick={() => save()}>Save review</button><button onClick={() => setEditing(false)}>Cancel</button></div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
