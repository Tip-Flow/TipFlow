import { findPayoutsByComment } from './zumrails.ts';

// When Zum Rails doesn't answer in time, a payout is left "claimed" (eft_ref
// 'claiming-…') so nobody pays it twice. This finds out what really happened:
//   recorded  – Zum Rails has the payment: mark it paid with its transaction id
//   released  – Zum Rails failed/cancelled it, or never got it (after 30 min):
//               unclaim it so it can be paid again
//   waiting   – not in Zum Rails yet and the claim is recent: check again later
//   unchecked – Zum Rails couldn't be asked, or its answer can't be trusted
//   not_stuck – nothing to do (already paid, or not claimed)

const RELEASE_AFTER_MS = 30 * 60 * 1000;
const DEAD = new Set(['failed', 'cancelled', 'canceled']);

export type ReconcileOutcome = 'recorded' | 'released' | 'waiting' | 'unchecked' | 'not_stuck';

// Claims carry the time they were made, so we know how old they are.
export function newClaimToken(): string {
  return `claiming-${Date.now()}-${crypto.randomUUID()}`;
}

function claimAgeMs(ref: string): number {
  const m = ref.match(/^claiming-(\d{13})-/);
  return m ? Date.now() - Number(m[1]) : Number.POSITIVE_INFINITY; // older format: from before this check
}

// deno-lint-ignore no-explicit-any
export async function reconcileAllocation(admin: any, id: string): Promise<{
  outcome: ReconcileOutcome;
  transactionId?: string;
  detail?: string;
}> {
  const { data: a } = await admin
    .from('tip_allocations')
    .select('id, shift_id, eft_ref, paid_at')
    .eq('id', id)
    .maybeSingle();
  const ref = String(a?.eft_ref ?? '');
  if (!a || a.paid_at || !ref.startsWith('claiming-')) return { outcome: 'not_stuck' };

  let found;
  try {
    found = await findPayoutsByComment(`Mise payout ${id}`);
  } catch (e) {
    return { outcome: 'unchecked', detail: e instanceof Error ? e.message.slice(0, 160) : String(e) };
  }

  const live = found.matches.find((m) => !DEAD.has(m.status.toLowerCase()));
  if (live) {
    const { data: saved } = await admin.from('tip_allocations')
      .update({ eft_ref: `ZR-${live.id}`, paid_at: new Date().toISOString() })
      .eq('id', id).eq('eft_ref', ref)
      .select('id').maybeSingle();
    console.log('[reconcile] allocation', id, '| found in Zum Rails', live.id, live.status, '| recorded:', !!saved);
    if (saved) await refreshShiftStatus(admin, a.shift_id);
    return saved ? { outcome: 'recorded', transactionId: live.id } : { outcome: 'not_stuck' };
  }

  const allDead = found.matches.length > 0;
  const neverArrived = found.trustworthy && claimAgeMs(ref) >= RELEASE_AFTER_MS;
  if (allDead || neverArrived) {
    await admin.from('tip_allocations').update({ eft_ref: null }).eq('id', id).eq('eft_ref', ref);
    console.log('[reconcile] allocation', id, '| released:', allDead ? 'failed in Zum Rails' : 'never reached Zum Rails');
    return { outcome: 'released', detail: allDead ? 'Zum Rails failed it' : 'Zum Rails never received it' };
  }

  return found.trustworthy ? { outcome: 'waiting' } : { outcome: 'unchecked', detail: 'Zum Rails search not reliable' };
}

// A shift is paid once everyone payable (over the fee, not declined) is paid.
// deno-lint-ignore no-explicit-any
export async function refreshShiftStatus(admin: any, shiftId: string): Promise<void> {
  const { data: shift } = await admin.from('shifts').select('status').eq('id', shiftId).maybeSingle();
  if (!shift || shift.status !== 'paying') return;
  const { data: allocs } = await admin
    .from('tip_allocations')
    .select('calculated_amount, paid_at, approval_status')
    .eq('shift_id', shiftId);
  const pay = (allocs ?? []).filter((x: { calculated_amount: number; approval_status: string | null }) =>
    Math.round(Number(x.calculated_amount)) > 99 && x.approval_status !== 'declined');
  if (pay.length && pay.every((x: { paid_at: string | null }) => x.paid_at)) {
    await admin.from('shifts').update({ status: 'paid', payout_note: null }).eq('id', shiftId).eq('status', 'paying');
    console.log('[reconcile] shift', shiftId, '| all paid');
  }
}
