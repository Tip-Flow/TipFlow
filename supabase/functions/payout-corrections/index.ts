import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation, canEditRules, isMiseAdmin } from '../_shared/access.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW_DAYS = 60;          // GMs can correct shifts this recent; older needs the owner/regional
const NEW_STAFF_DAYS = 14;       // flag corrections for staff records this new
const MAX_CENTS = 1_000_000;     // no one person's corrected shift is ever more than $10,000
const OPEN = ['pending_approval', 'approved', 'awaiting_staff', 'disputed'];

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

// Corrections to shifts that are already paid (see migration 20261210000017).
//   propose   { shift_id, reason, people: [{ staff_id, corrected_cents, breakdown? }] }  GM and up
//   list      { location_id }                                                           GM and up
//   decide    { adjustment_id, decision: 'approve'|'decline', note? }                   owner/regional, not the proposer
//   cancel    { adjustment_id, note? }                                                  owner/regional (open or disputed ones)
//   resend    { adjustment_id, note? }                                                  owner/regional: a disputed repayment back to the employee
//   settled   { adjustment_id, note? }                                                  owner/regional: repayment settled outside Mise
//   my        {}                                                                        the signed-in employee
//   respond   { adjustment_id, decision: 'accept'|'dispute', note? }                    the employee it's for
//   house_debts { location_id }                                                         GM and up: people who kept more cash than they were owed
//   house_debt  { allocation_id, choice: 'cash'|'next_payout' }                         GM and up: collected in cash, or ask to take it from their next payout
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { throw new HttpError(400, 'Invalid request body'); }
    const action = String(body.action ?? '');

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const note = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 500) : '');

    // A top-up is 'paid' once its correction payout is recorded as paid.
    // deno-lint-ignore no-explicit-any
    const syncPaid = async (rows: any[]) => {
      for (const r of rows) {
        if (r.kind !== 'topup' || r.status !== 'approved' || !r.topup_allocation_id) continue;
        const { data: a } = await admin.from('tip_allocations').select('paid_at').eq('id', r.topup_allocation_id).maybeSingle();
        if (a?.paid_at) {
          await admin.from('payout_adjustments').update({ status: 'paid' }).eq('id', r.id).eq('status', 'approved');
          r.status = 'paid';
        }
      }
    };

    // deno-lint-ignore no-explicit-any
    const loadAdj = async (id: unknown): Promise<any> => {
      if (typeof id !== 'string' || !UUID_RE.test(id)) throw new HttpError(400, 'adjustment_id is required');
      const { data, error } = await admin.from('payout_adjustments').select('*').eq('id', id).maybeSingle();
      if (error) throw new Error(`adjustment lookup failed: ${error.message}`);
      if (!data) throw new HttpError(404, 'Correction not found');
      return data;
    };

    const mustReview = async (locationId: string) => {
      if (!(await canEditRules(admin, user, locationId))) {
        throw new HttpError(403, 'Only the owner or a regional manager can do this');
      }
    };

    const alert = async (locationId: string, title: string, text: string, staffId: string | null, shiftId: string | null) => {
      const { error } = await admin.from('mise_alerts').insert({
        location_id: locationId, kind: 'correction', title, body: text,
        staff_id: staffId, shift_id: shiftId, created_by: user.id,
      });
      if (error) console.warn('[payout-corrections] alert failed:', error.message);
    };

    // ── propose ────────────────────────────────────────────────────────────
    if (action === 'propose') {
      const shiftId = typeof body.shift_id === 'string' ? body.shift_id : '';
      if (!UUID_RE.test(shiftId)) throw new HttpError(400, 'shift_id is required');
      const reason = note(body.reason);
      if (reason.length < 10) throw new HttpError(400, 'Say what was wrong (at least a short sentence).');
      const people = Array.isArray(body.people) ? body.people : [];
      if (people.length === 0 || people.length > 200) throw new HttpError(400, 'No corrected payouts were sent');

      const { data: shift, error: shErr } = await admin.from('shifts')
        .select('id, name, date, location_id, status, corrects_shift_id').eq('id', shiftId).maybeSingle();
      if (shErr) throw new Error(`shift lookup failed: ${shErr.message}`);
      if (!shift) throw new HttpError(404, 'Shift not found');
      if (!(await canActOnLocation(admin, user, shift.location_id))) throw new HttpError(403, 'This shift is not at your location');
      if (shift.corrects_shift_id) throw new HttpError(400, 'Correct the original shift, not a correction');
      if (shift.status !== 'paid') throw new HttpError(409, 'Only a fully paid shift can be corrected. Finish paying it first.');

      const reviewer = await canEditRules(admin, user, shift.location_id);
      const ageDays = (Date.now() - Date.parse(`${shift.date}T12:00:00Z`)) / 86_400_000;
      if (ageDays > WINDOW_DAYS && !reviewer) {
        throw new HttpError(403, `Shifts older than ${WINDOW_DAYS} days can only be corrected by the owner or a regional manager`);
      }

      const { data: open } = await admin.from('payout_adjustments')
        .select('id').eq('shift_id', shiftId).in('status', OPEN).limit(1);
      if ((open ?? []).length) throw new HttpError(409, 'This shift already has a correction in progress. Finish that one first.');

      // What each person has had for this shift so far: paid payouts plus
      // corrections already settled.
      const { data: allocs, error: aErr } = await admin.from('tip_allocations')
        .select('staff_id, calculated_amount, paid_at').eq('shift_id', shiftId);
      if (aErr) throw new Error(`payouts lookup failed: ${aErr.message}`);
      const had = new Map<string, number>();
      for (const a of allocs ?? []) {
        if (!a.paid_at) continue;
        had.set(a.staff_id, (had.get(a.staff_id) ?? 0) + Math.round(Number(a.calculated_amount)));
      }
      const { data: prior } = await admin.from('payout_adjustments')
        .select('staff_id, kind, amount_cents, status').eq('shift_id', shiftId)
        .in('status', ['paid', 'approved', 'accepted', 'recovered', 'settled_offline']);
      for (const p of prior ?? []) {
        const sign = p.kind === 'topup' ? 1 : -1;
        had.set(p.staff_id, (had.get(p.staff_id) ?? 0) + sign * Number(p.amount_cents));
      }

      // The corrected shift, as Mise worked it out in Calculate.
      const corrected = new Map<string, { cents: number; breakdown: unknown }>();
      for (const raw of people) {
        // deno-lint-ignore no-explicit-any
        const p = raw as any;
        const sid = typeof p?.staff_id === 'string' ? p.staff_id : '';
        const cents = Math.round(Number(p?.corrected_cents));
        if (!UUID_RE.test(sid)) throw new HttpError(400, 'A corrected payout is missing its staff member');
        if (!Number.isFinite(cents) || cents < 0 || cents > MAX_CENTS) throw new HttpError(400, 'A corrected amount is out of range');
        corrected.set(sid, { cents, breakdown: p?.breakdown ?? null });
      }
      const missing = [...had.keys()].filter((sid) => !corrected.has(sid) && (had.get(sid) ?? 0) > 0);
      for (const sid of missing) corrected.set(sid, { cents: 0, breakdown: null });

      // Everyone must work at this location.
      const ids = [...corrected.keys()];
      const { data: staffRows } = await admin.from('staff_members')
        .select('id, name, location_id, created_at').in('id', ids);
      const staff = new Map<string, { name: string; created_at: string | null }>();
      for (const s of staffRows ?? []) {
        if (s.location_id !== shift.location_id) throw new HttpError(400, `${s.name} is not at this location`);
        staff.set(s.id, { name: s.name, created_at: s.created_at ?? null });
      }
      if (staff.size !== ids.length) throw new HttpError(400, 'A staff member on this correction was not found');

      // Mise's checks, shown to the approver.
      const { data: rep } = await admin.from('pos_reports').select('id')
        .eq('location_id', shift.location_id).eq('business_date', shift.date).eq('status', 'confirmed').maybeSingle();
      let reportTips: number | null = null;
      if (rep) {
        const { data: lines } = await admin.from('pos_report_lines').select('card_tips_cents, cash_tips_cents').eq('report_id', rep.id);
        reportTips = (lines ?? []).reduce((t: number, l: { card_tips_cents: number | null; cash_tips_cents: number | null }) =>
          t + Number(l.card_tips_cents ?? 0) + Number(l.cash_tips_cents ?? 0), 0);
      }
      const correctedTotal = [...corrected.values()].reduce((t, c) => t + c.cents, 0);
      const { data: ph } = await admin.from('push_hours').select('employees')
        .eq('location_id', shift.location_id).eq('business_date', shift.date).maybeSingle();
      const inPush = new Set<string>(
        // deno-lint-ignore no-explicit-any
        ((ph?.employees ?? []) as any[]).filter((e) => e.staff_member_id && Number(e.hours) > 0).map((e) => String(e.staff_member_id)),
      );

      const rows = [];
      for (const [sid, c] of corrected) {
        const before = had.get(sid) ?? 0;
        const diff = c.cents - before;
        if (Math.abs(diff) < 1) continue;
        const flags: string[] = [];
        if (reportTips === null) flags.push('No confirmed end-of-night report for this date');
        else if (correctedTotal > reportTips + corrected.size) {
          flags.push(`Corrected shift pays ${money(correctedTotal)}, more than the ${money(reportTips)} in tips on the report`);
        }
        const st = staff.get(sid)!;
        if (st.created_at && (Date.now() - Date.parse(st.created_at)) / 86_400_000 < NEW_STAFF_DAYS) {
          flags.push(`${st.name}'s staff record is less than ${NEW_STAFF_DAYS} days old`);
        }
        if (diff > 0 && ph && !inPush.has(sid)) flags.push(`${st.name} has no Push hours on this date`);
        if (missing.includes(sid)) flags.push(`${st.name} is not on the corrected shift at all`);
        rows.push({
          location_id: shift.location_id,
          shift_id: shiftId,
          staff_id: sid,
          kind: diff > 0 ? 'topup' : 'recovery',
          amount_cents: Math.abs(diff),
          paid_before_cents: before,
          corrected_cents: c.cents,
          reason,
          breakdown: c.breakdown,
          flags,
          proposed_by: user.id,
        });
      }
      if (rows.length === 0) return respond({ success: true, created: [], message: 'Nothing changes: everyone already has the right amount.' });

      const { data: made, error: insErr } = await admin.from('payout_adjustments').insert(rows).select('id, staff_id, kind, amount_cents');
      if (insErr) throw new Error(`saving the correction failed: ${insErr.message}`);

      const summary = rows.map((r) => `${staff.get(r.staff_id)!.name} ${r.kind === 'topup' ? '+' : '−'}${money(r.amount_cents)}`).join(', ');
      await alert(shift.location_id, `Correction proposed: ${shift.name} · ${shift.date}`,
        `${summary}. Reason: ${reason}. Waiting for your approval.`, null, shiftId);
      console.log('[payout-corrections] propose | shift', shiftId, '| by', user.id, '|', summary);
      return respond({
        success: true,
        // deno-lint-ignore no-explicit-any
        created: (made ?? []).map((m: any) => ({ ...m, staff_name: staff.get(m.staff_id)?.name ?? '' })),
      });
    }

    // ── owed to the house: kept more cash on the night than they were owed ──
    // Calculate saves these as breakdown.owes_cents on a $0 payout. The GM
    // either collected the cash, or asks the employee to accept it coming off
    // their next payout (a repayment, like any other: they accept or dispute).
    const HOUSE_DEBT_REASON = 'Kept more cash on the night than was owed';
    if (action === 'house_debts') {
      const locationId = typeof body.location_id === 'string' ? body.location_id : '';
      if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
      if (!(await canActOnLocation(admin, user, locationId))) throw new HttpError(403, 'This location does not belong to your account');
      const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
      const { data: shifts } = await admin.from('shifts').select('id, name, date')
        .eq('location_id', locationId).gte('date', since).in('status', ['calculated', 'paid']);
      const shiftMap = new Map<string, { name: string; date: string }>();
      for (const sh of shifts ?? []) shiftMap.set(sh.id, { name: sh.name, date: sh.date });
      if (shiftMap.size === 0) return respond({ debts: [] });
      const { data: allocs, error: aErr } = await admin.from('tip_allocations')
        .select('id, shift_id, staff_id, breakdown')
        .in('shift_id', [...shiftMap.keys()])
        .not('breakdown->owes_cents', 'is', null);
      if (aErr) throw new Error(`debts lookup failed: ${aErr.message}`);
      // deno-lint-ignore no-explicit-any
      const owing = (allocs ?? []).filter((a: any) => Number(a.breakdown?.owes_cents ?? 0) > 0);
      if (owing.length === 0) return respond({ debts: [] });
      const { data: done } = await admin.from('payout_adjustments')
        .select('shift_id, staff_id')
        .eq('location_id', locationId).eq('kind', 'recovery').eq('reason', HOUSE_DEBT_REASON);
      const handled = new Set((done ?? []).map((d: { shift_id: string; staff_id: string }) => `${d.shift_id}|${d.staff_id}`));
      const open = owing.filter((a: { shift_id: string; staff_id: string }) => !handled.has(`${a.shift_id}|${a.staff_id}`));
      const staffIds = [...new Set(open.map((a: { staff_id: string }) => a.staff_id))];
      const names = new Map<string, string>();
      if (staffIds.length) {
        const { data: st } = await admin.from('staff_members').select('id, name').in('id', staffIds);
        for (const x of st ?? []) names.set(x.id, x.name);
      }
      return respond({
        // deno-lint-ignore no-explicit-any
        debts: open.map((a: any) => ({
          allocation_id: a.id,
          staff_name: names.get(a.staff_id) ?? 'Unknown',
          shift: `${shiftMap.get(a.shift_id)?.name ?? ''} · ${shiftMap.get(a.shift_id)?.date ?? ''}`,
          owes_cents: Number(a.breakdown.owes_cents),
        })),
      });
    }

    if (action === 'house_debt') {
      const allocationId = typeof body.allocation_id === 'string' ? body.allocation_id : '';
      if (!UUID_RE.test(allocationId)) throw new HttpError(400, 'allocation_id is required');
      const choice = body.choice === 'cash' ? 'cash' : body.choice === 'next_payout' ? 'next_payout' : '';
      if (!choice) throw new HttpError(400, "choice must be 'cash' or 'next_payout'");
      const { data: a } = await admin.from('tip_allocations').select('id, shift_id, staff_id, breakdown').eq('id', allocationId).maybeSingle();
      if (!a) throw new HttpError(404, 'Payout not found');
      const owes = Math.round(Number(a.breakdown?.owes_cents ?? 0));
      if (!(owes > 0)) throw new HttpError(409, 'Nothing is owed on this payout');
      const { data: shift } = await admin.from('shifts').select('id, name, date, location_id').eq('id', a.shift_id).single();
      if (!(await canActOnLocation(admin, user, shift.location_id))) throw new HttpError(403, 'This shift is not at your location');
      const { data: existing } = await admin.from('payout_adjustments').select('id')
        .eq('shift_id', a.shift_id).eq('staff_id', a.staff_id).eq('kind', 'recovery').eq('reason', HOUSE_DEBT_REASON).limit(1);
      if ((existing ?? []).length) throw new HttpError(409, 'This has already been dealt with');
      const now = new Date().toISOString();
      const { error: insErr } = await admin.from('payout_adjustments').insert({
        location_id: shift.location_id, shift_id: a.shift_id, staff_id: a.staff_id, kind: 'recovery',
        amount_cents: owes, paid_before_cents: 0, corrected_cents: -owes, reason: HOUSE_DEBT_REASON,
        status: choice === 'cash' ? 'settled_offline' : 'awaiting_staff',
        proposed_by: user.id, decided_by: user.id, decided_at: now,
        decision_note: choice === 'cash' ? 'Collected in cash by the GM' : 'From the end-of-night cash due',
      });
      if (insErr) throw new Error(`saving failed: ${insErr.message}`);
      const { data: person } = await admin.from('staff_members').select('name').eq('id', a.staff_id).maybeSingle();
      await alert(shift.location_id,
        choice === 'cash' ? `Cash collected: ${person?.name ?? ''}` : `Repayment requested: ${person?.name ?? ''}`,
        choice === 'cash'
          ? `${person?.name} handed back ${money(owes)} in cash for ${shift.name} · ${shift.date}.`
          : `${person?.name} kept ${money(owes)} more cash than they were owed for ${shift.name} · ${shift.date}. They've been asked to accept it coming off their next payout.`,
        a.staff_id, a.shift_id);
      return respond({ success: true, status: choice === 'cash' ? 'settled_offline' : 'awaiting_staff' });
    }

    // ── list ───────────────────────────────────────────────────────────────
    if (action === 'list') {
      const locationId = typeof body.location_id === 'string' ? body.location_id : '';
      if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
      if (!(await canActOnLocation(admin, user, locationId))) throw new HttpError(403, 'This location does not belong to your account');
      const { data, error } = await admin.from('payout_adjustments')
        .select('id, shift_id, staff_id, kind, amount_cents, paid_before_cents, corrected_cents, reason, flags, status, proposed_by, proposed_at, decided_at, decision_note, staff_responded_at, staff_note, recovered_cents, topup_allocation_id')
        .eq('location_id', locationId).order('proposed_at', { ascending: false }).limit(200);
      if (error) throw new Error(`corrections lookup failed: ${error.message}`);
      // deno-lint-ignore no-explicit-any
      const rows = (data ?? []) as any[];
      await syncPaid(rows);
      const staffIds = [...new Set(rows.map((r) => r.staff_id))];
      const shiftIds = [...new Set(rows.map((r) => r.shift_id))];
      const names = new Map<string, string>();
      const shifts = new Map<string, string>();
      if (staffIds.length) {
        const { data: st } = await admin.from('staff_members').select('id, name').in('id', staffIds);
        for (const s of st ?? []) names.set(s.id, s.name);
      }
      if (shiftIds.length) {
        const { data: sh } = await admin.from('shifts').select('id, name, date').in('id', shiftIds);
        for (const s of sh ?? []) shifts.set(s.id, `${s.name} · ${s.date}`);
      }
      return respond({
        can_review: await canEditRules(admin, user, locationId),
        me: user.id,
        corrections: rows.map(({ topup_allocation_id: _t, ...r }) => ({ ...r, staff_name: names.get(r.staff_id) ?? 'Unknown', shift: shifts.get(r.shift_id) ?? '' })),
      });
    }

    // ── decide (owner/regional) ────────────────────────────────────────────
    if (action === 'decide') {
      const adj = await loadAdj(body.adjustment_id);
      await mustReview(adj.location_id);
      if (adj.proposed_by === user.id && !isMiseAdmin(user)) {
        throw new HttpError(403, "You proposed this correction, so someone else must approve it");
      }
      if (adj.status !== 'pending_approval') throw new HttpError(409, 'This correction is not waiting for approval');
      const decision = body.decision === 'approve' ? 'approve' : body.decision === 'decline' ? 'decline' : '';
      if (!decision) throw new HttpError(400, "decision must be 'approve' or 'decline'");
      const decisionNote = note(body.note);
      const now = new Date().toISOString();

      if (decision === 'decline') {
        await admin.from('payout_adjustments')
          .update({ status: 'declined', decided_by: user.id, decided_at: now, decision_note: decisionNote || null })
          .eq('id', adj.id).eq('status', 'pending_approval');
        return respond({ success: true, status: 'declined' });
      }

      if (adj.kind === 'recovery') {
        await admin.from('payout_adjustments')
          .update({ status: 'awaiting_staff', decided_by: user.id, decided_at: now, decision_note: decisionNote || null })
          .eq('id', adj.id).eq('status', 'pending_approval');
        return respond({ success: true, status: 'awaiting_staff' });
      }

      // Top-up: a small correction shift with one approved payout, paid from
      // Payouts like any other shift.
      const { data: orig } = await admin.from('shifts').select('name, date, location_id').eq('id', adj.shift_id).single();
      if (!orig) throw new Error('The corrected shift was not found');
      const { data: claim } = await admin.from('payout_adjustments')
        .update({ status: 'approved', decided_by: user.id, decided_at: now, decision_note: decisionNote || null })
        .eq('id', adj.id).eq('status', 'pending_approval').select('id').maybeSingle();
      if (!claim) throw new HttpError(409, 'This correction was just decided by someone else');
      const { data: cs, error: csErr } = await admin.from('shifts').insert({
        location_id: orig.location_id,
        date: orig.date,
        name: `Correction: ${orig.name}`.slice(0, 120),
        total_tips: adj.amount_cents,
        total_sales: 0,
        status: 'calculated',
        pos_source: 'manual',
        corrects_shift_id: adj.shift_id,
      }).select('id').single();
      if (csErr) throw new Error(`creating the correction shift failed: ${csErr.message}`);
      const { data: ca, error: caErr } = await admin.from('tip_allocations').insert({
        shift_id: cs.id,
        staff_id: adj.staff_id,
        hours_worked: 0,
        role_weight: 0,
        calculated_amount: adj.amount_cents,
        approval_status: 'approved',
        approval_note: `Correction approved. Reason: ${adj.reason}`,
        breakdown: {
          role: 'correction',
          lines: [{ label: `Correction for ${orig.name} · ${orig.date}: ${adj.reason}`, cents: adj.amount_cents }],
          total_cents: adj.amount_cents,
          corrects_shift_id: adj.shift_id,
          adjustment_id: adj.id,
        },
      }).select('id').single();
      if (caErr) throw new Error(`creating the correction payout failed: ${caErr.message}`);
      await admin.from('payout_adjustments')
        .update({ topup_shift_id: cs.id, topup_allocation_id: ca.id }).eq('id', adj.id);
      console.log('[payout-corrections] topup approved | adj', adj.id, '| shift', cs.id, '| by', user.id);
      return respond({ success: true, status: 'approved', correction_shift_id: cs.id });
    }

    // ── cancel / resend / settled (owner/regional) ─────────────────────────
    if (action === 'cancel' || action === 'resend' || action === 'settled') {
      const adj = await loadAdj(body.adjustment_id);
      await mustReview(adj.location_id);
      const n = note(body.note) || null;
      const now = new Date().toISOString();
      if (action === 'cancel') {
        if (!['pending_approval', 'awaiting_staff', 'disputed'].includes(adj.status) &&
            !(adj.kind === 'recovery' && adj.status === 'accepted' && Number(adj.recovered_cents) === 0)) {
          throw new HttpError(409, 'This correction can no longer be cancelled');
        }
        await admin.from('payout_adjustments')
          .update({ status: 'cancelled', decided_by: user.id, decided_at: now, decision_note: n })
          .eq('id', adj.id).eq('status', adj.status);
        return respond({ success: true, status: 'cancelled' });
      }
      if (action === 'resend') {
        if (adj.kind !== 'recovery' || adj.status !== 'disputed') throw new HttpError(409, 'Only a disputed repayment can be sent back to the employee');
        await admin.from('payout_adjustments')
          .update({ status: 'awaiting_staff', decision_note: n, staff_responded_at: null })
          .eq('id', adj.id).eq('status', 'disputed');
        return respond({ success: true, status: 'awaiting_staff' });
      }
      if (adj.kind !== 'recovery' || !['awaiting_staff', 'accepted', 'disputed'].includes(adj.status)) {
        throw new HttpError(409, 'Only an open repayment can be marked settled');
      }
      await admin.from('payout_adjustments')
        .update({ status: 'settled_offline', decided_by: user.id, decided_at: now, decision_note: n })
        .eq('id', adj.id).eq('status', adj.status);
      return respond({ success: true, status: 'settled_offline' });
    }

    // ── my / respond (the employee) ────────────────────────────────────────
    if (action === 'my' || action === 'respond') {
      const email = (user.email ?? '').trim();
      if (!email) throw new HttpError(403, 'No staff record for this login');
      const { data: me } = await admin.from('staff_members').select('id, name, location_id').eq('email', email).maybeSingle();
      if (!me) throw new HttpError(403, 'No staff record for this login');

      if (action === 'my') {
        const { data, error } = await admin.from('payout_adjustments')
          .select('id, shift_id, kind, amount_cents, paid_before_cents, corrected_cents, reason, status, proposed_at, staff_responded_at, recovered_cents, topup_allocation_id')
          .eq('staff_id', me.id)
          .in('status', ['approved', 'paid', 'awaiting_staff', 'accepted', 'disputed', 'recovered', 'settled_offline'])
          .order('proposed_at', { ascending: false }).limit(50);
        if (error) throw new Error(`corrections lookup failed: ${error.message}`);
        // deno-lint-ignore no-explicit-any
        const rows = (data ?? []) as any[];
        await syncPaid(rows);
        const shiftIds = [...new Set(rows.map((r) => r.shift_id))];
        const shifts = new Map<string, string>();
        if (shiftIds.length) {
          const { data: sh } = await admin.from('shifts').select('id, name, date').in('id', shiftIds);
          for (const s of sh ?? []) shifts.set(s.id, `${s.name} · ${s.date}`);
        }
        return respond({
          corrections: rows.map(({ topup_allocation_id: _t, ...r }) => ({ ...r, shift: shifts.get(r.shift_id) ?? '' })),
        });
      }

      const adj = await loadAdj(body.adjustment_id);
      if (adj.staff_id !== me.id) throw new HttpError(403, 'This is not yours to answer');
      if (adj.kind !== 'recovery' || adj.status !== 'awaiting_staff') throw new HttpError(409, 'This request is not waiting for your answer');
      const decision = body.decision === 'accept' ? 'accept' : body.decision === 'dispute' ? 'dispute' : '';
      if (!decision) throw new HttpError(400, "decision must be 'accept' or 'dispute'");
      const n = note(body.note);
      const now = new Date().toISOString();
      const { data: shift } = await admin.from('shifts').select('name, date').eq('id', adj.shift_id).single();
      if (decision === 'dispute') {
        if (n.length < 5) throw new HttpError(400, 'Say briefly why you disagree');
        await admin.from('payout_adjustments')
          .update({ status: 'disputed', staff_responded_at: now, staff_note: n })
          .eq('id', adj.id).eq('status', 'awaiting_staff');
        await alert(adj.location_id, `Repayment disputed: ${me.name}`,
          `${me.name} disputes repaying ${money(adj.amount_cents)} for ${shift?.name} · ${shift?.date}: "${n}"`, me.id, adj.shift_id);
        return respond({ success: true, status: 'disputed' });
      }
      const consent = (adj.reason === HOUSE_DEBT_REASON
        ? `I, ${me.name}, agree that I kept ${money(adj.amount_cents)} more cash than I was owed for ${shift?.name} on ${shift?.date} `
        : `I, ${me.name}, agree that I was overpaid ${money(adj.amount_cents)} for ${shift?.name} on ${shift?.date} `) +
        `(reason: ${adj.reason}) and authorise Mise to deduct ${money(adj.amount_cents)} from my next tip payout(s) until it is repaid. ` +
        `Accepted ${now}.`;
      await admin.from('payout_adjustments')
        .update({ status: 'accepted', staff_responded_at: now, staff_note: n || null, staff_consent_text: consent })
        .eq('id', adj.id).eq('status', 'awaiting_staff');
      await alert(adj.location_id, `Repayment accepted: ${me.name}`,
        `${me.name} accepted repaying ${money(adj.amount_cents)} for ${shift?.name} · ${shift?.date}. It comes off their next EFT payout(s).`, me.id, adj.shift_id);
      return respond({ success: true, status: 'accepted' });
    }

    throw new HttpError(400, 'Unknown action');
  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[payout-corrections] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
