import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EFT_FEE_CENTS = 99;      // payouts at or below the fee can't be sent
const CONCURRENCY = 3;         // payments sent at the same time
const TIME_BUDGET_MS = 110_000; // stop starting new payments after this; Resume finishes

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Pays every unpaid person on a calculated shift, on the server, so leaving
// the Payouts page can't stop it partway. Each payment goes through
// process-eft-payout, which claims it first, so a payment is never sent twice
// (calling pay-shift again simply finishes whatever is left).
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const admin = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    let body: { shift_id?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const shiftId = typeof body.shift_id === 'string' ? body.shift_id : '';
    if (!UUID_RE.test(shiftId)) throw new HttpError(400, 'shift_id is required');

    // ── Who is calling, and may they pay this location? ───────────────────────
    const authHeader = req.headers.get('Authorization') ?? '';
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const { data: shift, error: shiftErr } = await admin
      .from('shifts')
      .select('id, name, location_id, status')
      .eq('id', shiftId)
      .maybeSingle();
    if (shiftErr) throw new Error(`shift lookup failed: ${shiftErr.message}`);
    if (!shift) throw new HttpError(404, 'Shift not found');

    if (!(await canActOnLocation(admin, user, shift.location_id))) {
      throw new HttpError(403, 'This shift does not belong to your location');
    }

    if (shift.status === 'paid') return respond({ status: 'paid', message: 'This shift is already paid.' });
    if (!['calculated', 'pending', 'paying'].includes(shift.status)) {
      throw new HttpError(409, 'Calculate and save this shift before paying it.');
    }

    const { data: allocs, error: allocErr } = await admin
      .from('tip_allocations')
      .select('id, staff_id, calculated_amount, paid_at, eft_ref, approval_status, staff_members(name)')
      .eq('shift_id', shiftId);
    if (allocErr) throw new Error(`payouts lookup failed: ${allocErr.message}`);

    // Declined payouts are never paid; ones waiting for approval wait.
    const payable = (allocs ?? []).filter((a) =>
      Math.round(Number(a.calculated_amount)) > EFT_FEE_CENTS && a.approval_status !== 'declined');
    const todo = payable.filter((a) => !a.paid_at && a.approval_status !== 'pending');
    const waiting = payable.filter((a) => !a.paid_at && a.approval_status === 'pending').length;

    await admin.from('shifts')
      .update({
        status: 'paying',
        payout_started_at: new Date().toISOString(),
        payout_note: `Paying ${todo.length} of ${payable.length}…${waiting ? ` (${waiting} waiting for approval)` : ''}`,
      })
      .eq('id', shiftId);
    console.log('[pay-shift] start | shift', shiftId, '| to pay', todo.length, 'of', payable.length);

    // ── The work, carried on after this response is sent ─────────────────────
    const work = (async () => {
      const started = Date.now();
      const problems: string[] = [];
      let next = 0;

      const payOne = async (a: (typeof todo)[number]) => {
        // deno-lint-ignore no-explicit-any
        const name = (a.staff_members as any)?.name ?? 'Someone';
        try {
          const res = await fetch(`${supabaseUrl}/functions/v1/process-eft-payout`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: authHeader,
              apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
            },
            body: JSON.stringify({ tip_allocation_id: a.id, staff_member_id: a.staff_id }),
          });
          const out = await res.json().catch(() => ({}));
          if (!res.ok || !out?.success) throw new Error(out?.error ?? `HTTP ${res.status}`);
          console.log('[pay-shift] paid', a.id, '|', out.eft_ref);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error('[pay-shift] FAILED', a.id, '|', msg.slice(0, 200));
          problems.push(`${name}: ${msg.slice(0, 160)}`);
        }
      };

      const worker = async () => {
        while (next < todo.length && Date.now() - started < TIME_BUDGET_MS) {
          const a = todo[next++];
          await payOne(a);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));

      // Where did we get to? Read it back from the database, not from memory.
      const { data: after } = await admin
        .from('tip_allocations')
        .select('calculated_amount, paid_at, approval_status')
        .eq('shift_id', shiftId);
      const pay = (after ?? []).filter((a) =>
        Math.round(Number(a.calculated_amount)) > EFT_FEE_CENTS && a.approval_status !== 'declined');
      const paid = pay.filter((a) => a.paid_at).length;
      const held = pay.filter((a) => !a.paid_at && a.approval_status === 'pending').length;

      if (paid === pay.length) {
        await admin.from('shifts').update({ status: 'paid', payout_note: null }).eq('id', shiftId);
        console.log('[pay-shift] DONE | shift', shiftId, '| paid', paid);
      } else {
        const left = pay.length - paid;
        const note = problems.length
          ? `${paid} of ${pay.length} sent. Needs attention: ${problems.join(' · ')}`
          : held === left
            ? `${paid} of ${pay.length} sent. ${held} waiting for the regional manager's approval; press Resume once approved.`
            : `${paid} of ${pay.length} sent. ${left} left: press Resume to finish.`;
        await admin.from('shifts').update({ status: 'paying', payout_note: note.slice(0, 1000) }).eq('id', shiftId);
        console.log('[pay-shift] STOPPED | shift', shiftId, '| paid', paid, 'of', pay.length);
      }
    })();

    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) {
      EdgeRuntime.waitUntil(work);
    } else {
      await work;
    }

    return respond({ status: 'paying', to_pay: todo.length, payable: payable.length });
  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[pay-shift] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
