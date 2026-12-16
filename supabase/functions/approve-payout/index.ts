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

// The owner's and regional managers' controls for one restaurant.
//   list      { location_id }                    → payouts waiting for approval
//   decide    { allocation_id, decision, note? } → 'approve' or 'decline'
//   alerts    { location_id }                    → open alerts
//   resolve   { alert_id }                       → mark an alert seen
//   log       { location_id }                    → the last 150 payout changes, with names
//   get_limit / set_limit { location_id, cents|null } → hold payouts over this amount
// GMs can't use this: approving your own changes isn't approval.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  try {
    let body: { action?: unknown; location_id?: unknown; allocation_id?: unknown; decision?: unknown; note?: unknown; alert_id?: unknown; cents?: unknown; names?: unknown };
    try { body = await req.json(); } catch { throw new HttpError(400, 'Invalid request body'); }
    const action = String(body.action ?? '');
    if (!['list', 'decide', 'alerts', 'resolve', 'log', 'get_limit', 'set_limit', 'get_comps', 'set_comps'].includes(action)) throw new HttpError(400, 'Unknown action');

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const mustReview = async (locationId: string) => {
      if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
      if (!(await canEditRules(admin, user, locationId))) {
        throw new HttpError(403, 'Only the owner or a regional manager can see this');
      }
    };
    const locArg = typeof body.location_id === 'string' ? body.location_id : '';

    if (action === 'alerts') {
      await mustReview(locArg);
      const { data, error } = await admin
        .from('mise_alerts')
        .select('id, created_at, kind, title, body')
        .eq('location_id', locArg).is('resolved_at', null)
        .order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error(`alerts lookup failed: ${error.message}`);
      return respond({ alerts: data ?? [] });
    }

    if (action === 'resolve') {
      const alertId = Number(body.alert_id);
      if (!Number.isInteger(alertId)) throw new HttpError(400, 'alert_id is required');
      const { data: al } = await admin.from('mise_alerts').select('location_id').eq('id', alertId).maybeSingle();
      if (!al) throw new HttpError(404, 'Alert not found');
      await mustReview(al.location_id);
      await admin.from('mise_alerts').update({ resolved_at: new Date().toISOString(), resolved_by: user.id })
        .eq('id', alertId).is('resolved_at', null);
      return respond({ success: true });
    }

    if (action === 'log') {
      await mustReview(locArg);
      const { data, error } = await admin
        .from('payout_changes')
        .select('id, at, action, changed_by, staff_id, shift_id, before, after')
        .eq('location_id', locArg)
        .order('at', { ascending: false }).limit(150);
      if (error) throw new Error(`log lookup failed: ${error.message}`);
      // Names for whoever made each change: managers first, then their login email.
      // deno-lint-ignore no-explicit-any
      const ids = [...new Set((data ?? []).map((c: any) => c.changed_by).filter(Boolean))] as string[];
      const names = new Map<string, string>();
      if (ids.length) {
        const { data: mgrs } = await admin.from('managers').select('auth_user_id, name').in('auth_user_id', ids);
        for (const m of mgrs ?? []) if (m.auth_user_id && m.name) names.set(m.auth_user_id, m.name);
        for (const id of ids.filter((i) => !names.has(i))) {
          const { data: u } = await admin.auth.admin.getUserById(id);
          if (u?.user?.email) names.set(id, u.user.email);
        }
      }
      // deno-lint-ignore no-explicit-any
      const rows = (data ?? []) as any[];
      const staffIds = [...new Set(rows.map((c) => c.staff_id).filter(Boolean))];
      const shiftIds = [...new Set(rows.map((c) => c.shift_id).filter(Boolean))];
      const staffNames = new Map<string, string>();
      const shiftNames = new Map<string, string>();
      if (staffIds.length) {
        const { data: st } = await admin.from('staff_members').select('id, name').in('id', staffIds);
        for (const x of st ?? []) staffNames.set(x.id, x.name);
      }
      if (shiftIds.length) {
        const { data: sh } = await admin.from('shifts').select('id, name, date').in('id', shiftIds);
        for (const x of sh ?? []) shiftNames.set(x.id, `${x.name} · ${x.date}`);
      }
      return respond({
        changes: rows.map((c) => ({
          id: c.id, at: c.at, action: c.action,
          by: c.changed_by ? (names.get(c.changed_by) ?? 'Someone') : 'Mise',
          staff_name: staffNames.get(c.staff_id) ?? 'Unknown',
          shift: shiftNames.get(c.shift_id) ?? '(shift since removed)',
          before: c.before, after: c.after,
        })),
      });
    }

    // Comps and promos nobody tips out on: the payment names on this
    // restaurant's cashout (matched on the start of each name).
    if (action === 'get_comps' || action === 'set_comps') {
      await mustReview(locArg);
      if (action === 'set_comps') {
        if (!Array.isArray(body.names)) throw new HttpError(400, 'names must be a list');
        const names = [...new Set((body.names as unknown[])
          .map((n) => String(n ?? '').trim().slice(0, 60))
          .filter((n) => n.length >= 2))].slice(0, 200);
        const { error } = await admin.from('locations').update({ comp_tenders: names }).eq('id', locArg);
        if (error) throw new Error(`saving comps failed: ${error.message}`);
        console.log('[approve-payout] comps', locArg, '→', names.length, 'names | by', user.id);
      }
      const { data: loc } = await admin.from('locations').select('comp_tenders').eq('id', locArg).maybeSingle();
      return respond({ names: (loc?.comp_tenders ?? []) as string[] });
    }

    if (action === 'get_limit' || action === 'set_limit') {
      await mustReview(locArg);
      if (action === 'set_limit') {
        const raw = body.cents;
        const cents = raw === null || raw === '' || raw === undefined ? null : Math.round(Number(raw));
        if (cents !== null && (!Number.isFinite(cents) || cents <= 0)) throw new HttpError(400, 'The limit must be more than $0, or empty for no limit');
        const { error } = await admin.from('locations').update({ approval_over_cents: cents }).eq('id', locArg);
        if (error) throw new Error(`saving the limit failed: ${error.message}`);
        console.log('[approve-payout] limit', locArg, '→', cents, '| by', user.id);
      }
      const { data: loc } = await admin.from('locations').select('approval_over_cents').eq('id', locArg).maybeSingle();
      return respond({ cents: loc?.approval_over_cents ?? null });
    }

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
