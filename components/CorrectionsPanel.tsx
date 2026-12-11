import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { supabase } from '../lib/supabase';

const CARD = '#162019';
const BLUE = '#4169E1';
const AMBER = '#f59e0b';
const RED = '#ff4d4d';
const GREEN = '#4ade80';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';

type Correction = {
  id: string;
  staff_name: string;
  shift: string;
  kind: 'topup' | 'recovery';
  amount_cents: number;
  paid_before_cents: number;
  corrected_cents: number;
  reason: string;
  flags: string[];
  status: string;
  proposed_by: string;
  proposed_at: string;
  decision_note: string | null;
  staff_note: string | null;
  recovered_cents: number;
};

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

const STATUS: Record<string, { label: string; color: string }> = {
  pending_approval: { label: 'Waiting for approval', color: AMBER },
  declined: { label: 'Declined', color: MUTED },
  approved: { label: 'Approved: pay it in Payouts', color: BLUE },
  paid: { label: 'Paid', color: GREEN },
  awaiting_staff: { label: 'Waiting for the employee', color: AMBER },
  accepted: { label: 'Accepted: comes off their next payout', color: BLUE },
  disputed: { label: 'Disputed by the employee', color: RED },
  recovered: { label: 'Repaid', color: GREEN },
  settled_offline: { label: 'Settled outside Mise', color: GREEN },
  cancelled: { label: 'Cancelled', color: MUTED },
};

/**
 * Corrections to paid shifts. Everyone at the location sees where each one
 * stands; the owner or a regional manager also gets the buttons to decide.
 * The server decides who may do what.
 */
export function CorrectionsPanel({ locationId, refreshKey = 0 }: { locationId: string | null; refreshKey?: number }) {
  const [items, setItems] = useState<Correction[] | null>(null);
  const [canReview, setCanReview] = useState(false);
  const [me, setMe] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    if (!locationId) return;
    const { data, error } = await supabase.functions.invoke('payout-corrections', {
      body: { action: 'list', location_id: locationId },
    });
    if (error) {
      setMessage(await fnErrorMessage(error, 'Could not load corrections.'));
      setItems([]);
      return;
    }
    setItems((data?.corrections ?? []) as Correction[]);
    setCanReview(!!data?.can_review);
    setMe(String(data?.me ?? ''));
  }, [locationId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  async function act(item: Correction, action: string, extra: Record<string, unknown> = {}, done = '') {
    setBusy(item.id);
    setMessage('');
    try {
      const { error } = await supabase.functions.invoke('payout-corrections', {
        body: { action, adjustment_id: item.id, note: notes[item.id] ?? '', ...extra },
      });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not save that.'));
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!locationId) return null;
  if (items === null) return <ActivityIndicator color={BLUE} style={{ marginVertical: 12 }} />;

  const open = ['pending_approval', 'approved', 'awaiting_staff', 'accepted', 'disputed'];
  const shown = showAll ? items : items.filter((i) => open.includes(i.status));

  return (
    <View style={s.wrap}>
      <Text style={s.heading}>Corrections</Text>
      <Text style={s.sub}>
        Fixes to shifts that are already paid. Paid payouts never change: an underpayment is topped up, an overpayment is
        a repayment the employee accepts or disputes in their app. The owner or a regional manager approves every correction.
      </Text>
      {!!message && <Text style={s.msg}>{message}</Text>}
      {shown.length === 0 && <Text style={s.sub}>{items.length ? 'No open corrections.' : 'No corrections yet.'}</Text>}
      {shown.map((it) => {
        const st = STATUS[it.status] ?? { label: it.status, color: MUTED };
        const mine = it.proposed_by === me;
        const isBusy = busy === it.id;
        return (
          <View key={it.id} style={[s.card, { borderColor: st.color }]}>
            <View style={s.row}>
              <Text style={s.name}>{it.staff_name}</Text>
              <Text style={[s.amount, { color: it.kind === 'topup' ? GREEN : RED }]}>
                {it.kind === 'topup' ? '+' : '−'}{money(it.amount_cents)}
              </Text>
            </View>
            <Text style={s.sub}>
              {it.corrected_cents < 0 && it.paid_before_cents === 0
                ? `${it.shift} · kept ${money(it.amount_cents)} more cash than they were owed`
                : `${it.shift} · had ${money(it.paid_before_cents)}, should be ${money(it.corrected_cents)}`}
            </Text>
            <Text style={s.body}>{it.kind === 'topup' ? 'Top-up' : 'Repayment'}: {it.reason}</Text>
            {it.flags?.map((f) => <Text key={f} style={s.flag}>⚠ {f}</Text>)}
            {it.kind === 'recovery' && it.recovered_cents > 0 && it.status !== 'recovered' && (
              <Text style={s.sub}>{money(it.recovered_cents)} repaid so far.</Text>
            )}
            {!!it.staff_note && <Text style={s.body}>Employee: “{it.staff_note}”</Text>}
            {!!it.decision_note && <Text style={s.sub}>Note: {it.decision_note}</Text>}
            <Text style={[s.status, { color: st.color }]}>{st.label}</Text>

            {canReview && ['pending_approval', 'disputed', 'awaiting_staff', 'accepted'].includes(it.status) && (
              <TextInput
                style={s.input}
                value={notes[it.id] ?? ''}
                onChangeText={(t) => setNotes((p) => ({ ...p, [it.id]: t }))}
                placeholder="Note (optional)"
                placeholderTextColor={MUTED}
              />
            )}

            {canReview && it.status === 'pending_approval' && (
              mine ? (
                <Text style={s.sub}>You proposed this, so another owner or regional manager must approve it.</Text>
              ) : (
                <View style={s.row}>
                  <Pressable style={[s.decline, isBusy && s.dim]} disabled={isBusy}
                    onPress={() => act(it, 'decide', { decision: 'decline' }, `Declined the correction for ${it.staff_name}.`)}>
                    <Text style={s.declineText}>Decline</Text>
                  </Pressable>
                  <Pressable style={[s.approve, isBusy && s.dim]} disabled={isBusy}
                    onPress={() => act(it, 'decide', { decision: 'approve' }, it.kind === 'topup'
                      ? `Approved. The top-up for ${it.staff_name} is now in Payouts, ready to pay.`
                      : `Approved. ${it.staff_name} gets the repayment request in their app to accept or dispute.`)}>
                    {isBusy ? <ActivityIndicator color="#fff" /> : <Text style={s.approveText}>Approve</Text>}
                  </Pressable>
                </View>
              )
            )}

            {canReview && it.status === 'disputed' && (
              <View style={s.row}>
                <Pressable style={[s.decline, isBusy && s.dim]} disabled={isBusy}
                  onPress={() => act(it, 'cancel', {}, `Cancelled the repayment for ${it.staff_name}.`)}>
                  <Text style={s.declineText}>Cancel repayment</Text>
                </Pressable>
                <Pressable style={[s.approve, isBusy && s.dim]} disabled={isBusy}
                  onPress={() => act(it, 'resend', {}, `Sent back to ${it.staff_name} with your note.`)}>
                  <Text style={s.approveText}>Send back with note</Text>
                </Pressable>
              </View>
            )}

            {canReview && (it.status === 'awaiting_staff' || it.status === 'accepted') && (
              <View style={s.row}>
                <Pressable style={[s.decline, isBusy && s.dim]} disabled={isBusy}
                  onPress={() => act(it, 'cancel', {}, `Cancelled the repayment for ${it.staff_name}.`)}>
                  <Text style={s.declineText}>Cancel</Text>
                </Pressable>
                <Pressable style={[s.secondary, isBusy && s.dim]} disabled={isBusy}
                  onPress={() => act(it, 'settled', {}, `Marked settled outside Mise for ${it.staff_name}.`)}>
                  <Text style={s.secondaryText}>Settled outside Mise</Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}
      {items.length > 0 && (
        <Pressable onPress={() => setShowAll((v) => !v)}>
          <Text style={s.link}>{showAll ? 'Show open only' : `Show all (${items.length})`}</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  heading: { fontSize: 20, fontWeight: '800', color: WHITE },
  sub: { fontSize: 13, color: MUTED, lineHeight: 18 },
  body: { fontSize: 13, color: WHITE, lineHeight: 19 },
  flag: { fontSize: 13, color: AMBER, lineHeight: 19 },
  msg: { fontSize: 13, color: GREEN, fontWeight: '700' },
  status: { fontSize: 13, fontWeight: '800' },
  link: { fontSize: 13, color: BLUE, fontWeight: '700', paddingVertical: 4 },
  card: { backgroundColor: CARD, borderWidth: 1, borderRadius: 12, padding: 14, gap: 6 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  name: { fontSize: 16, fontWeight: '800', color: WHITE },
  amount: { fontSize: 16, fontWeight: '800' },
  input: { borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 8, color: WHITE, fontSize: 14 },
  dim: { opacity: 0.5 },
  decline: { flex: 1, borderColor: RED, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  declineText: { color: RED, fontWeight: '700' },
  approve: { flex: 1, backgroundColor: BLUE, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  approveText: { color: '#ffffff', fontWeight: '800' },
  secondary: { flex: 1, borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  secondaryText: { color: BLUE, fontWeight: '700' },
});
