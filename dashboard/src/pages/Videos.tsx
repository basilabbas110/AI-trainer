import { useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { rows, useAsync } from '../lib/useAsync';
import { Card, Empty, Loading, Tabs } from '../components/ui';
import VideoReview from '../components/VideoReview';

type T = 'review' | 'all';

export default function Videos() {
  const [tab, setTab] = useState<T>('review');
  const { data, reload } = useAsync(async () => {
    let q = supabase.from('videos').select('*, clients(full_name)').order('created_at', { ascending: false }).limit(50);
    if (tab === 'review') q = q.in('status', ['needs_review', 'analysed', 'processing', 'uploaded', 'failed']);
    const videos = rows(await q) as any[];
    const ids = videos.map((v) => v.id);
    const [a, e] = await Promise.all([
      ids.length ? supabase.from('video_analyses').select('*').in('video_id', ids) : Promise.resolve({ data: [], error: null }),
      supabase.from('exercises').select('id, name').order('name'),
    ]);
    const analyses = rows(a as any) as any[];
    const list = tab === 'review' ? videos.filter((v) => !analyses.find((x) => x.video_id === v.id)?.reviewed_at) : videos;
    return { videos: list, analyses, exercises: rows(e) as any[] };
  }, [tab]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Video review</h1>
          <div className="muted">AI scores are heuristic until you approve or correct them. Corrections override the AI everywhere.</div>
        </div>
      </div>
      <Tabs<T> tabs={[['review', 'Waiting for review'], ['all', 'All videos']]} value={tab} onChange={setTab} />
      {!data ? <Loading /> : data.videos.length ? (
        <div className="stack" style={{ gap: 16 }}>
          {data.videos.map((v) => (
            <div key={v.id}>
              <Link to={`/clients/${v.client_id}?tab=videos`}><strong>{v.clients?.full_name}</strong></Link>
              <VideoReview video={v} analysis={data.analyses.find((a) => a.video_id === v.id) ?? null} exercises={data.exercises} onChanged={reload} />
            </div>
          ))}
        </div>
      ) : <Card><Empty>Nothing to review.</Empty></Card>}
    </>
  );
}
