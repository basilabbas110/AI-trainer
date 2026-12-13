import PDFDocument from 'pdfkit';
import { DateTime } from 'luxon';
import { db, must } from './clients.js';
import { clientBalance } from './services.js';
import { fmtDate } from './time.js';

export type PeriodData = Awaited<ReturnType<typeof periodData>>;

/** Everything a report needs about one client for one period (dates are local, inclusive). */
export async function periodData(trainer: any, client: any, from: string, to: string) {
  const zone = trainer.timezone;
  const fromTs = DateTime.fromISO(from, { zone }).startOf('day').toUTC().toISO()!;
  const toTs = DateTime.fromISO(to, { zone }).endOf('day').toUTC().toISO()!;

  const [bookings, sets, prs, forms, measurements, goals, notes, exercises] = await Promise.all([
    db.from('bookings').select('starts_at, status').eq('client_id', client.id).gte('starts_at', fromTs).lte('starts_at', toTs),
    db.from('exercise_progress').select('*').eq('client_id', client.id).gte('performed_on', from).lte('performed_on', to),
    db.from('personal_records').select('*').eq('client_id', client.id),
    db.from('form_score_history').select('*').eq('client_id', client.id).lte('created_at', toTs).order('created_at'),
    db.from('body_measurements').select('*').eq('client_id', client.id).lte('measured_on', to).order('measured_on'),
    db.from('goals').select('*').eq('client_id', client.id),
    db.from('trainer_notes').select('body, created_at').eq('client_id', client.id).gte('created_at', fromTs).lte('created_at', toTs),
    db.from('exercises').select('id, name'),
  ]);
  const exName = new Map((exercises.data ?? []).map((e: any) => [e.id, e.name]));

  const b = bookings.data ?? [];
  const attended = b.filter((x: any) => x.status === 'completed').length;
  const noShows = b.filter((x: any) => x.status === 'no_show').length;

  // Progress per exercise inside the period: first vs last top weight
  const byEx = new Map<string, any[]>();
  for (const r of sets.data ?? []) {
    const k = exName.get(r.exercise_id) ?? 'Exercise';
    byEx.set(k, [...(byEx.get(k) ?? []), r]);
  }
  const exerciseProgress = [...byEx.entries()].map(([name, rows]) => {
    rows.sort((a, b) => a.performed_on.localeCompare(b.performed_on));
    return {
      exercise: name,
      first_kg: Number(rows[0].top_weight_kg ?? 0),
      latest_kg: Number(rows[rows.length - 1].top_weight_kg ?? 0),
      sessions: rows.length,
    };
  });

  const newPRs = (prs.data ?? [])
    .filter((p: any) => p.performed_on >= from && p.performed_on <= to)
    .map((p: any) => ({ exercise: exName.get(p.exercise_id) ?? 'Exercise', weight_kg: Number(p.weight_kg), reps: p.reps, on: p.performed_on }));

  const formAll = forms.data ?? [];
  const formInPeriod = formAll.filter((f: any) => f.created_at >= fromTs);
  const firstForm = formAll[0]?.overall_score ?? null;
  const latestForm = formAll[formAll.length - 1]?.overall_score ?? null;

  const m = measurements.data ?? [];
  return {
    client: { name: client.full_name },
    period: { from, to },
    sessions: { attended, no_shows: noShows, booked: b.length },
    balance: await clientBalance(client.id),
    exerciseProgress,
    newPRs,
    form: {
      first: firstForm === null ? null : Number(firstForm),
      latest: latestForm === null ? null : Number(latestForm),
      videos_in_period: formInPeriod.length,
    },
    measurements: { first: m[0] ?? null, latest: m[m.length - 1] ?? null },
    goals: (goals.data ?? []).map((g: any) => ({ title: g.title, status: g.status, target_date: g.target_date })),
    notes: (notes.data ?? []).map((n: any) => n.body),
  };
}

export function weeklySummaryText(d: PeriodData) {
  const lines = [`*${d.client.name}* – ${d.period.from} → ${d.period.to}`];
  lines.push(`Sessions: ${d.sessions.attended} attended${d.sessions.no_shows ? `, ${d.sessions.no_shows} no-show` : ''} · ${d.balance.sessions_remaining} left`);
  for (const e of d.exerciseProgress.slice(0, 5)) {
    lines.push(`• ${e.exercise}: ${e.first_kg === e.latest_kg ? `${e.latest_kg} kg` : `${e.first_kg} → ${e.latest_kg} kg`}`);
  }
  if (d.newPRs.length) lines.push(`🏆 PRs: ${d.newPRs.map((p) => `${p.exercise} ${p.weight_kg} kg×${p.reps}`).join(', ')}`);
  if (d.form.latest !== null) lines.push(`Form score: ${d.form.latest}${d.form.first !== null && d.form.first !== d.form.latest ? ` (started at ${d.form.first})` : ''}`);
  return lines.join('\n');
}

/** Builds a branded monthly PDF, uploads it to storage and records it in `reports`. */
export async function monthlyPdf(trainer: any, client: any, month: string /* YYYY-MM */) {
  const start = DateTime.fromISO(`${month}-01`, { zone: trainer.timezone });
  const from = start.toISODate()!;
  const to = start.endOf('month').toISODate()!;
  const d = await periodData(trainer, client, from, to);

  const brand = (trainer.branding?.primary_color as string) ?? '#1F6F5C';
  const pdf = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks: Buffer[] = [];
  pdf.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => pdf.on('end', () => resolve(Buffer.concat(chunks))));

  pdf.rect(0, 0, pdf.page.width, 90).fill(brand);
  pdf.fillColor('#FFFFFF').fontSize(20).text(trainer.business_name ?? trainer.full_name, 50, 30);
  pdf.fontSize(11).text(`Monthly progress report - ${start.toFormat('LLLL yyyy')}`, 50, 58);
  pdf.fillColor('#111111').moveDown(3);

  pdf.fontSize(18).text(client.full_name, 50, 120);
  pdf.fontSize(10).fillColor('#555555').text(`${fmtDate(from, trainer.timezone)} - ${fmtDate(to, trainer.timezone)}`);
  pdf.moveDown();

  const stat = (label: string, value: string) => {
    pdf.fillColor('#555555').fontSize(9).text(label.toUpperCase());
    pdf.fillColor('#111111').fontSize(14).text(value).moveDown(0.5);
  };
  stat('Sessions attended', `${d.sessions.attended} of ${d.sessions.booked} booked`);
  stat('Sessions remaining', String(d.balance.sessions_remaining));
  if (d.form.latest !== null) stat('Technique score', `${d.form.latest}/100${d.form.first !== null ? ` (first recorded ${d.form.first})` : ''}`);

  if (d.exerciseProgress.length) {
    pdf.moveDown().fontSize(13).fillColor(brand).text('Strength progress');
    pdf.fillColor('#111111').fontSize(10);
    for (const e of d.exerciseProgress) {
      const diff = e.latest_kg - e.first_kg;
      pdf.text(`${e.exercise}: ${e.first_kg} kg -> ${e.latest_kg} kg${diff ? ` (${diff > 0 ? '+' : ''}${diff} kg)` : ''}`);
    }
  }
  if (d.newPRs.length) {
    pdf.moveDown().fontSize(13).fillColor(brand).text('Personal records');
    pdf.fillColor('#111111').fontSize(10);
    for (const p of d.newPRs) pdf.text(`${p.exercise}: ${p.weight_kg} kg x ${p.reps} (${p.on})`);
  }
  const ml = d.measurements.latest as any;
  if (ml) {
    pdf.moveDown().fontSize(13).fillColor(brand).text('Body measurements');
    pdf.fillColor('#111111').fontSize(10);
    if (ml.weight_kg) pdf.text(`Weight: ${ml.weight_kg} kg`);
    if (ml.body_fat_pct) pdf.text(`Body fat: ${ml.body_fat_pct}%`);
    for (const [k, v] of Object.entries(ml.measurements ?? {})) pdf.text(`${k.replace(/_/g, ' ')}: ${v}`);
  }
  if (d.goals.length) {
    pdf.moveDown().fontSize(13).fillColor(brand).text('Goals');
    pdf.fillColor('#111111').fontSize(10);
    for (const g of d.goals) pdf.text(`${g.status === 'achieved' ? '[achieved]' : '-'} ${g.title}${g.target_date ? ` (target ${g.target_date})` : ''}`);
  }
  pdf.end();
  const buffer = await done;

  const report = must(
    await db
      .from('reports')
      .insert({ trainer_id: trainer.id, client_id: client.id, type: 'monthly', period_start: from, period_end: to, content: d as any })
      .select('id')
      .single(),
  );
  const path = `${trainer.id}/${client.id}/${report.id}.pdf`;
  must(await db.storage.from('reports').upload(path, buffer, { contentType: 'application/pdf', upsert: true }), 'storage');
  await db.from('reports').update({ pdf_path: path }).eq('id', report.id);
  return { report_id: report.id, path, filename: `${client.full_name.replace(/[^\w ]/g, '')} ${month}.pdf` };
}
