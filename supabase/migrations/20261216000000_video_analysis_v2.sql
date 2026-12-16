-- =============================================================================
-- Video analysis v2: WhatsApp video validation, structured AI report,
-- client WhatsApp notifications and the extended exercise catalogue.
-- =============================================================================

-- Where a video came from decides who is notified: clients who send a video on
-- WhatsApp get their analysis back on WhatsApp; trainer uploads stay with the trainer.
alter table public.videos
  add column if not exists source          text not null default 'trainer'
    check (source in ('client_whatsapp', 'trainer_whatsapp', 'trainer', 'dashboard')),
  add column if not exists mime_type       text,
  add column if not exists size_bytes      bigint check (size_bytes >= 0),
  add column if not exists client_notified_at timestamptz;

-- Structured report, e.g.
-- {"exercise_name":"Bicep Curl","confidence":0.94,"repetitions":12,"form_score":7,
--  "posture_analysis":"...","mistakes":[...],"recommendations":[...],
--  "video_quality":"Good","analysis_status":"completed"}
-- Values the analysis cannot measure reliably are null, never guessed.
alter table public.video_analyses
  add column if not exists report jsonb,
  add column if not exists metrics jsonb,      -- raw measurements: angles per rep, rep timeline, probe, frame stats
  add column if not exists transcript text;    -- speech heard in the video (OpenAI transcription), if any

-- Required exercise catalogue (global). Existing rows are kept; aliases help the
-- recogniser and the trainer's free-text corrections match the right exercise.
insert into public.exercises (name, category, aliases, primary_muscles) values
  ('Bicep Curl',       'Curl',     array['bicep curl','biceps curl','curl','dumbbell curl','barbell curl'], array['biceps']),
  ('Hammer Curl',      'Curl',     array['hammer curl','hammer curls','neutral grip curl'],                array['brachialis','biceps','forearms']),
  ('Shoulder Press',   'Press',    array['shoulder press','dumbbell shoulder press','seated press'],        array['shoulders','triceps']),
  ('Lateral Raise',    'Raise',    array['lateral raise','lateral raises','side raise','side lateral'],     array['side delts']),
  ('Push-up',          'Press',    array['push up','pushup','push-ups','press up'],                         array['chest','triceps','core']),
  ('Squat',            'Squats',   array['bodyweight squat','air squat','squats'],                          array['quads','glutes']),
  ('Lunge',            'Lunge',    array['forward lunge','reverse lunge','static lunge'],                   array['quads','glutes']),
  ('Plank',            'Core',     array['plank','front plank','forearm plank','plank hold'],               array['core']),
  ('Lat Pulldown',     'Pull',     array['lat pulldown','pulldown','pull down','lat pull down'],            array['lats','biceps']),
  ('Chest Fly',        'Fly',      array['chest fly','fly','flye','dumbbell fly','pec fly','cable fly'],    array['chest']),
  ('Tricep Pushdown',  'Pushdown', array['tricep pushdown','triceps pushdown','pushdown','rope pushdown'],   array['triceps']),
  ('Treadmill Running','Cardio',   array['treadmill','running','treadmill run','jogging'],                  array['legs','cardio'])
on conflict do nothing;
