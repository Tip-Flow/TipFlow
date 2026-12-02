import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { reconcileAllocation } from '../_shared/reconcile.ts';

// Runs every 15 minutes (pg_cron). Finds payouts Zum Rails didn't confirm in
// time and asks Zum Rails what happened: records the ones that went, frees the
// ones that never arrived so Resume can pay them. Deployed without JWT checks;
// the caller proves itself with the Vault secret (x-cron-secret).
const BATCH = 20;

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
  if (checkErr || ok !== true) return respond({ error: 'Unauthorized' }, 401);

  const { data: stuck, error } = await admin
    .from('tip_allocations')
    .select('id')
    .is('paid_at', null)
    .like('eft_ref', 'claiming-%')
    .limit(BATCH);
  if (error) return respond({ error: `lookup failed: ${error.message}` }, 500);

  const results: Record<string, number> = {};
  for (const a of stuck ?? []) {
    const r = await reconcileAllocation(admin, a.id);
    results[r.outcome] = (results[r.outcome] ?? 0) + 1;
  }
  console.log('[reconcile-payouts] checked', (stuck ?? []).length, '|', JSON.stringify(results));
  return respond({ checked: (stuck ?? []).length, results });
});
