import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';
import { ALLOC_SELECT, classify, settleShift, type AllocRow } from '../_shared/payState.ts';

// The GM confirms they handed someone their tips in cash. Recorded as paid
// (eft_ref 'CASH', no fee), then the shift is settled like any other payout.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    const body = await req.json().catch(() => ({}));
    const id = typeof body?.allocation_id === 'string' ? body.allocation_id : '';
    if (!UUID_RE.test(id)) return respond({ error: 'allocation_id is required' }, 400);

    const authHeader = req.headers.get('Authorization') ?? '';
    const { data: { user } } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (!user) return respond({ error: 'Unauthorized' }, 401);

    const { data: a } = await admin.from('tip_allocations')
      .select(`${ALLOC_SELECT}, shift_id, shifts(location_id)`)
      .eq('id', id).maybeSingle();
    if (!a) return respond({ error: 'Payout not found' }, 404);
    // deno-lint-ignore no-explicit-any
    const locationId = (a as any).shifts?.location_id;
    if (!locationId || !(await canActOnLocation(admin, user, locationId))) {
      return respond({ error: 'Not a manager for this location' }, 403);
    }

    const cls = classify(a as AllocRow);
    if (cls === 'paid') return respond({ ok: true, already: true });
    if (cls === 'approval') return respond({ error: 'This payout is waiting for approval.' }, 409);
    if (cls !== 'cash') return respond({ error: 'This person is not set to be paid in cash.' }, 409);

    const { data: saved } = await admin.from('tip_allocations')
      .update({ paid_at: new Date().toISOString(), eft_ref: 'CASH', paid_by: user.id })
      .eq('id', id).is('paid_at', null).is('eft_ref', null)
      .select('id').maybeSingle();
    if (!saved) return respond({ error: 'This payout changed just now. Refresh and try again.' }, 409);

    console.log('[mark-cash-paid]', id, '| by', user.id);
    // deno-lint-ignore no-explicit-any
    await settleShift(admin, (a as any).shift_id);
    return respond({ ok: true });
  } catch (e) {
    console.error('[mark-cash-paid] error', e instanceof Error ? e.message : String(e));
    return respond({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
