import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// A staff member's milestones, worked out from their own nights on confirmed
// end-of-night reports: tip % = tips ÷ net sales for each night they served.
// Staff can't read the reports themselves, so the server does the maths and
// returns only their own numbers.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const TARGET_PCT = 20;           // '3 in a Row' threshold
const MIN_SALES_CENTS = 5000;    // nights under $50 sales are too small to count

type Night = { date: string; pct: number };
type Milestone = { key: string; progress: number; total: number; earned: boolean; locked: boolean; detail?: string };

function round1(n: number) { return Math.round(n * 10) / 10; }

// Longest run, ending at the latest night, of nights passing `ok`.
function currentRun(nights: Night[], ok: (n: Night, i: number) => boolean): number {
  let run = 0;
  for (let i = nights.length - 1; i >= 0 && ok(nights[i], i); i--) run++;
  return run;
}
function bestRun(nights: Night[], ok: (n: Night, i: number) => boolean): number {
  let best = 0, run = 0;
  nights.forEach((n, i) => { run = ok(n, i) ? run + 1 : 0; best = Math.max(best, run); });
  return best;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { autoRefreshToken: false, persistSession: false } },
  );

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const { data: { user } } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (!user?.email) return respond({ error: 'Unauthorized' }, 401);

    const { data: members } = await admin
      .from('staff_members').select('id').ilike('email', user.email).limit(5);
    const ids = (members ?? []).map((m: { id: string }) => m.id);
    if (!ids.length) return respond({ staff_id: null, nights: 0, milestones: [] });

    // Every confirmed-report line for this person, by night.
    const { data: lines } = await admin
      .from('pos_report_lines')
      .select('staff_member_id, net_sales_cents, card_tips_cents, cash_tips_cents, pos_reports!inner(business_date, status)')
      .in('staff_member_id', ids)
      .eq('pos_reports.status', 'confirmed');

    const byDate = new Map<string, { sales: number; tips: number }>();
    // deno-lint-ignore no-explicit-any
    for (const l of (lines ?? []) as any[]) {
      const d = l.pos_reports?.business_date;
      if (!d) continue;
      const cur = byDate.get(d) ?? { sales: 0, tips: 0 };
      cur.sales += Number(l.net_sales_cents ?? 0);
      cur.tips += Number(l.card_tips_cents ?? 0) + Number(l.cash_tips_cents ?? 0);
      byDate.set(d, cur);
    }
    const nights: Night[] = [...byDate.entries()]
      .filter(([, v]) => v.sales >= MIN_SALES_CENTS)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, pct: (v.tips / v.sales) * 100 }));

    // Personal average up to (not including) each night, so a night is
    // compared with what came before it.
    const priorAvg = nights.map((_, i) => i === 0 ? null : nights.slice(0, i).reduce((t, n) => t + n.pct, 0) / i);
    const aboveAvg = (n: Night, i: number) => priorAvg[i] !== null && n.pct > (priorAvg[i] as number);
    const overall = nights.length ? nights.reduce((t, n) => t + n.pct, 0) / nights.length : 0;

    // This week = Monday to today (restaurant time).
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
    const t = new Date(`${today}T12:00:00Z`);
    t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
    const weekStart = t.toISOString().slice(0, 10);
    const week = nights.filter((n) => n.date >= weekStart);
    const before = nights.filter((n) => n.date < weekStart);
    const weekAvg = week.length ? week.reduce((s, n) => s + n.pct, 0) / week.length : null;
    const beforeAvg = before.length ? before.reduce((s, n) => s + n.pct, 0) / before.length : null;

    const last = nights[nights.length - 1];
    const bestBefore = nights.length > 1 ? Math.max(...nights.slice(0, -1).map((n) => n.pct)) : null;

    const over20 = (n: Night) => n.pct >= TARGET_PCT;
    const streak5Best = bestRun(nights, aboveAvg);

    const milestones: Milestone[] = [
      {
        key: 'three_in_a_row', total: 3,
        progress: Math.min(3, currentRun(nights, over20)),
        earned: bestRun(nights, over20) >= 3, locked: false,
      },
      {
        key: 'personal_best', total: 1,
        progress: last && bestBefore !== null && last.pct > bestBefore ? 1 : 0,
        earned: nights.some((n, i) => i > 0 && n.pct > Math.max(...nights.slice(0, i).map((x) => x.pct))),
        locked: false,
        detail: nights.length ? `Best so far: ${round1(Math.max(...nights.map((n) => n.pct)))}%` : undefined,
      },
      {
        key: 'beat_average', total: 1,
        progress: weekAvg !== null && beforeAvg !== null && weekAvg > beforeAvg ? 1 : 0,
        earned: weekAvg !== null && beforeAvg !== null && weekAvg > beforeAvg,
        locked: false,
        detail: weekAvg !== null ? `This week ${round1(weekAvg)}% · before ${beforeAvg === null ? '—' : `${round1(beforeAvg)}%`}` : undefined,
      },
      {
        key: 'five_streak', total: 5,
        progress: Math.min(5, currentRun(nights, aboveAvg)),
        earned: streak5Best >= 5, locked: false,
      },
      {
        key: 'ten_streak', total: 10,
        progress: Math.min(10, currentRun(nights, aboveAvg)),
        earned: bestRun(nights, aboveAvg) >= 10, locked: streak5Best < 5,
      },
    ];

    return respond({
      staff_id: ids[0],
      nights: nights.length,
      average_pct: round1(overall),
      last: last ? { date: last.date, pct: round1(last.pct) } : null,
      milestones,
    });
  } catch (e) {
    console.error('[my-milestones] error', e instanceof Error ? e.message : String(e));
    return respond({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
