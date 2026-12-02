import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';
import { ALLOC_SELECT, classify, settleShift, type AllocRow } from '../_shared/payState.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

    // Mise's own check first: anything not backed by the confirmed report or
    // Push, and not already approved, is held for the regional manager.
    const { error: verifyErr } = await admin.rpc('verify_shift_payouts', { p_shift_id: shiftId, p_apply: true });
    if (verifyErr) throw new Error(`payout check failed: ${verifyErr.message}`);

    const { data: allocs, error: allocErr } = await admin
      .from('tip_allocations')
      .select(ALLOC_SELECT)
      .eq('shift_id', shiftId);
    if (allocErr) throw new Error(`payouts lookup failed: ${allocErr.message}`);

    // Only EFT people ready to send go out now. Cash is handed over by the GM;
    // approvals, and EFT people with no bank yet, wait (payState.ts).
    const rows = (allocs ?? []) as AllocRow[];
    const payable = rows.filter((a) => classify(a) !== 'skip');
    const todo = rows.filter((a) => classify(a) === 'eft');
    const waiting = rows.filter((a) => classify(a) !== 'eft' && classify(a) !== 'skip' && classify(a) !== 'paid').length;

    await admin.from('shifts')
      .update({
        status: 'paying',
        payout_started_at: new Date().toISOString(),
        payout_note: `Sending ${todo.length} of ${payable.length} by EFT…${waiting ? ` (${waiting} not by EFT now)` : ''}`,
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
      await settleShift(admin, shiftId, problems);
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
