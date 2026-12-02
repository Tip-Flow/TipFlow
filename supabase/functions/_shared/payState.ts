// One rule, used everywhere, for where each person on a shift stands.
//   skip      – nothing to send: declined, $0, or EFT at or under the 99¢ fee
//   paid      – sent by EFT, or cash marked as handed over
//   approval  – waiting for the owner/regional manager
//   cash      – paid in cash: waiting for the GM to mark it handed over
//   no_bank   – EFT, but no bank linked yet (live Zum Rails only): held
//   eft       – ready to send by EFT
export const EFT_FEE_CENTS = 99;
const IS_SANDBOX = Deno.env.get('ZUMRAILS_ENV') === 'sandbox';

export type PayClass = 'skip' | 'paid' | 'approval' | 'cash' | 'no_bank' | 'eft';

export type AllocRow = {
  id: string;
  staff_id: string;
  calculated_amount: number;
  paid_at: string | null;
  eft_ref?: string | null;
  approval_status: string | null;
  staff_members?: { name?: string; payout_method?: string | null; zumrails_user_id?: string | null } | null;
};

export const ALLOC_SELECT =
  'id, staff_id, calculated_amount, paid_at, eft_ref, approval_status, staff_members(name, payout_method, zumrails_user_id)';

export function isCashMethod(method: string | null | undefined): boolean {
  return method === 'cash';
}

export function classify(a: AllocRow): PayClass {
  const cents = Math.round(Number(a.calculated_amount));
  const cash = isCashMethod(a.staff_members?.payout_method);
  if (a.paid_at) return 'paid';
  if (a.approval_status === 'declined' || cents <= 0) return 'skip';
  if (!cash && cents <= EFT_FEE_CENTS) return 'skip';
  if (a.approval_status === 'pending') return 'approval';
  if (cash) return 'cash';
  if (!IS_SANDBOX && !a.staff_members?.zumrails_user_id) return 'no_bank';
  return 'eft';
}

export function countClasses(rows: AllocRow[]): Record<PayClass, number> {
  const c: Record<PayClass, number> = { skip: 0, paid: 0, approval: 0, cash: 0, no_bank: 0, eft: 0 };
  for (const r of rows) c[classify(r)]++;
  return c;
}

// Sets the shift to paid once nobody is left, or writes a plain note of
// what's still outstanding. `problems` are failures from this run, if any.
// deno-lint-ignore no-explicit-any
export async function settleShift(admin: any, shiftId: string, problems: string[] = []): Promise<void> {
  const { data } = await admin.from('tip_allocations').select(ALLOC_SELECT).eq('shift_id', shiftId);
  const c = countClasses((data ?? []) as AllocRow[]);
  const total = c.paid + c.approval + c.cash + c.no_bank + c.eft;
  const left = total - c.paid;

  if (left === 0) {
    await admin.from('shifts').update({ status: 'paid', payout_note: null }).eq('id', shiftId);
    console.log('[settle] shift', shiftId, '| all paid', c.paid);
    return;
  }
  const parts = [`${c.paid} of ${total} paid.`];
  if (problems.length) parts.push(`Needs attention: ${problems.join(' · ')}`);
  if (c.cash) parts.push(`${c.cash} to pay in cash: tap "Cash handed over" once they have it.`);
  if (c.approval) parts.push(`${c.approval} waiting for the regional manager's approval; press Resume once approved.`);
  if (c.no_bank) parts.push(`${c.no_bank} held until they link a bank; press Resume after they do.`);
  if (c.eft && !problems.length) parts.push(`${c.eft} left to send: press Resume to finish.`);
  await admin.from('shifts')
    .update({ status: 'paying', payout_note: parts.join(' ').slice(0, 1000) })
    .eq('id', shiftId).neq('status', 'paid');
  console.log('[settle] shift', shiftId, '|', JSON.stringify(c));
}
