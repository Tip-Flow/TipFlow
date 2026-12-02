import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { syncPushHours } from '../_shared/pushHours.ts';

// Runs every morning (scheduled in the database with pg_cron). Pulls the
// night before's hours from Push for every location that uses Push.
// Deployed without JWT checks, so it proves who's calling with a secret
// kept in Vault (x-cron-secret), checked by check_cron_secret().
const RESTAURANT_TZ = 'America/Toronto';

function restaurantYesterday(): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: RESTAURANT_TZ }).format(new Date());
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

Deno.serve(async (req: Request) => {
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { autoRefreshToken: false, persistSession: false } },
  );

  const secret = req.headers.get('x-cron-secret') ?? '';
  if (!secret) return respond({ error: 'Unauthorized' }, 401);
  const { data: ok, error: checkErr } = await admin.rpc('check_cron_secret', { p_secret: secret });
  if (checkErr || ok !== true) {
    console.error('[nightly-push-sync] refused | check error:', checkErr?.message ?? null);
    return respond({ error: 'Unauthorized' }, 401);
  }

  let date = restaurantYesterday();
  try {
    const body = await req.json();
    if (typeof body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) date = body.date;
  } catch { /* no body: yesterday */ }

  const { data: locs, error: locErr } = await admin
    .from('locations')
    .select('id, name, push_company_id')
    .not('push_company_id', 'is', null);
  if (locErr) return respond({ error: `locations lookup failed: ${locErr.message}` }, 500);

  const results: Array<{ location: string; employees?: number; matched?: number; error?: string }> = [];
  for (const loc of locs ?? []) {
    try {
      const r = await syncPushHours(admin, loc.id, Number(loc.push_company_id), date);
      results.push({ location: loc.name, employees: r.employees.length, matched: r.matchedCount });
    } catch (e) {
      results.push({ location: loc.name, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
    }
  }
  console.log('[nightly-push-sync] date', date, '|', JSON.stringify(results));
  return respond({ date, results });
});
