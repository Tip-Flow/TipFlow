import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canEditRules } from '../_shared/access.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Payouts a GM changed by hand wait here for the owner or a regional manager.
//   list   { location_id }                      → the payouts waiting at that location
//   decide { allocation_id, decision, note? }   → 'approve' or 'decline'
// GMs can't use this: approving your own changes isn't approval.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  try {
    let body: { action?: unknown; location_id?: unknown; allocation_id?: unknown; decision?: unknown; note?: unknown };
    try { body = await req.json(); } catch { throw new HttpError(400, 'Invalid request body'); }
    const action = String(body.action ?? '');
    if (!['list', 'decide'].includes(action)) throw new HttpError(400, 'Unknown action');

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    if (action === 'list') {
      const locationId = typeof body.location_id === 'string' ? body.location_id : '';
      if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
      if (!(await canEditRules(admin, user, locationId))) {
        throw new HttpError(403, 'Only the owner or a regional manager can approve payouts');
      }
      const { data, error } = await admin
        .from('tip_allocations')
        .select('id, calculated_amount, approval_note, breakdown, staff_members(name), shifts!inner(id, name, date, location_id)')
        .eq('approval_status', 'pending')
        .eq('shifts.location_id', locationId);
      if (error) throw new Error(`lookup failed: ${error.message}`);
      return respond({
        // deno-lint-ignore no-explicit-any
        items: (data ?? []).map((a: any) => ({
          id: a.id,
          staff_name: a.staff_members?.name ?? 'Unknown',
          shift_name: a.shifts?.name ?? '',
          shift_date: a.shifts?.date ?? '',
          amount_cents: Math.round(Number(a.calculated_amount)),
          note: a.approval_note ?? '',
          breakdown: a.breakdown ?? null,
        })).sort((x: { staff_name: string }, y: { staff_name: string }) => x.staff_name.localeCompare(y.staff_name)),
      });
    }

    // ── decide ────────────────────────────────────────────────────────────────
    const allocationId = typeof body.allocation_id === 'string' ? body.allocation_id : '';
    if (!UUID_RE.test(allocationId)) throw new HttpError(400, 'allocation_id is required');
    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'decline' ? 'declined' : null;
    if (!decision) throw new HttpError(400, "decision must be 'approve' or 'decline'");
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';

    const { data: alloc, error: aErr } = await admin
      .from('tip_allocations')
      .select('id, approval_status, paid_at, shifts(location_id)')
      .eq('id', allocationId)
      .maybeSingle();
    if (aErr) throw new Error(`lookup failed: ${aErr.message}`);
    if (!alloc) throw new HttpError(404, 'Payout not found');
    // deno-lint-ignore no-explicit-any
    const locationId = (alloc as any).shifts?.location_id ?? '';
    if (!(await canEditRules(admin, user, locationId))) {
      throw new HttpError(403, 'Only the owner or a regional manager can approve payouts');
    }
    if (alloc.paid_at) throw new HttpError(409, 'This payout has already been paid');
    if (alloc.approval_status !== 'pending') throw new HttpError(409, 'This payout is not waiting for approval');

    const { error: uErr } = await admin
      .from('tip_allocations')
      .update({
        approval_status: decision,
        approval_decided_by: user.id,
        approval_decided_at: new Date().toISOString(),
        approval_decision_note: note || null,
      })
      .eq('id', allocationId)
      .eq('approval_status', 'pending');
    if (uErr) throw new Error(`saving the decision failed: ${uErr.message}`);
    console.log('[approve-payout]', decision, '| allocation', allocationId, '| by', user.id);
    return respond({ success: true, status: decision });

  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[approve-payout] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
