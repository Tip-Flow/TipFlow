import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { supabase } from '../lib/supabase';

const CARD = '#162019';
const BLUE = '#4169E1';
const AMBER = '#f59e0b';
const RED = '#ef4444';
const GREEN = '#22c55e';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1e3028';

type Correction = {
  id: string;
  shift: string;
  kind: 'topup' | 'recovery';
  amount_cents: number;
  paid_before_cents: number;
  corrected_cents: number;
  reason: string;
  status: string;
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

function statusText(c: Correction): { text: string; color: string } {
  if (c.kind === 'topup') {
    return c.status === 'paid'
      ? { text: 'Paid to you', color: GREEN }
      : { text: 'Approved: on its way with your next payout run', color: BLUE };
  }
  switch (c.status) {
    case 'awaiting_staff': return { text: 'Waiting for your answer', color: AMBER };
    case 'accepted': return { text: c.recovered_cents > 0 ? `Accepted: ${money(c.recovered_cents)} repaid so far` : 'Accepted: comes off your next payout', color: BLUE };
    case 'disputed': return { text: 'You disputed this: your manager is reviewing it', color: AMBER };
    case 'recovered': return { text: 'Repaid', color: GREEN };
    case 'settled_offline': return { text: 'Settled with your manager', color: GREEN };
    default: return { text: c.status, color: MUTED };
  }
}

/**
 * The employee's corrections: top-ups paid to them, and repayment requests
 * they accept or dispute. Nothing is taken from their pay unless they accept.
 */
export type CorrectionTotals = { owedCents: number; repaidCents: number };

export function StaffCorrections({ refreshKey = 0, onChanged, onTotals }: {
  refreshKey?: number;
  onChanged?: () => void;
  /** What the employee still owes (accepted, not yet repaid) and has repaid. */
  onTotals?: (t: CorrectionTotals) => void;
}) {
  const [items, setItems] = useState<Correction[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [disputing, setDisputing] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    const { data, error } = await supabase.functions.invoke('payout-corrections', { body: { action: 'my' } });
    if (error) { setItems([]); return; }
    const rows = (data?.corrections ?? []) as Correction[];
    setItems(rows);
    const recoveries = rows.filter((c) => c.kind === 'recovery');
    onTotals?.({
      owedCents: recoveries
        .filter((c) => c.status === 'accepted')
        .reduce((t, c) => t + Math.max(0, c.amount_cents - (c.recovered_cents ?? 0)), 0),
      repaidCents: recoveries.reduce((t, c) => t + (c.recovered_cents ?? 0), 0),
    });
  }, [onTotals]);

  useEffect(() => { load(); }, [load, refreshKey]);

  async function answer(c: Correction, decision: 'accept' | 'dispute') {
    setBusy(c.id);
    setMessage('');
    try {
      const { error } = await supabase.functions.invoke('payout-corrections', {
        body: { action: 'respond', adjustment_id: c.id, decision, note: notes[c.id] ?? '' },
      });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not send your answer.'));
      setMessage(decision === 'accept'
        ? `Thanks. ${money(c.amount_cents)} will come off your next payout.`
        : 'Sent. Your manager will look at it with you.');
      setDisputing(null);
      await load();
      onChanged?.();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (items === null || items.length === 0) return message ? <Text style={s.msg}>{message}</Text> : null;

  const asks = items.filter((c) => c.kind === 'recovery' && c.status === 'awaiting_staff');
  const rest = items.filter((c) => !(c.kind === 'recovery' && c.status === 'awaiting_staff'));

  return (
    <View style={s.wrap}>
      {!!message && <Text style={s.msg}>{message}</Text>}

      {asks.map((c) => (
        <View key={c.id} style={[s.card, { borderColor: AMBER }]}>
          <Text style={s.title}>Repayment request · {money(c.amount_cents)}</Text>
          <Text style={s.body}>
            {c.corrected_cents < 0 && c.paid_before_cents === 0
              ? `On ${c.shift} you kept ${money(c.amount_cents)} more cash than you were owed (from the end-of-night cash due).`
              : `For ${c.shift} you were paid ${money(c.paid_before_cents)}, but it should have been ${money(c.corrected_cents)}.`}
          </Text>
          <Text style={s.body}>Reason: {c.reason}</Text>
          <Text style={s.sub}>
            If you accept, {money(c.amount_cents)} comes off your next tip payout(s) by EFT. Nothing is taken unless you accept.
            If you think it's wrong, dispute it and your manager will review it with you.
          </Text>
          {disputing === c.id && (
            <TextInput
              style={s.input}
              value={notes[c.id] ?? ''}
              onChangeText={(t) => setNotes((p) => ({ ...p, [c.id]: t }))}
              placeholder="Why do you disagree?"
              placeholderTextColor={MUTED}
              multiline
            />
          )}
          <View style={s.row}>
            {disputing === c.id ? (
              <>
                <Pressable style={s.secondary} onPress={() => setDisputing(null)} disabled={busy === c.id}>
                  <Text style={s.secondaryText}>Back</Text>
                </Pressable>
                <Pressable style={[s.dispute, busy === c.id && s.dim]} onPress={() => answer(c, 'dispute')} disabled={busy === c.id}>
                  {busy === c.id ? <ActivityIndicator color={RED} /> : <Text style={s.disputeText}>Send dispute</Text>}
                </Pressable>
              </>
            ) : (
              <>
                <Pressable style={s.dispute} onPress={() => setDisputing(c.id)} disabled={busy === c.id}>
                  <Text style={s.disputeText}>Dispute</Text>
                </Pressable>
                <Pressable style={[s.accept, busy === c.id && s.dim]} onPress={() => answer(c, 'accept')} disabled={busy === c.id}>
                  {busy === c.id ? <ActivityIndicator color="#fff" /> : <Text style={s.acceptText}>Accept</Text>}
                </Pressable>
              </>
            )}
          </View>
        </View>
      ))}

      {rest.length > 0 && (
        <View style={s.card}>
          <Text style={s.title}>Corrections</Text>
          {rest.slice(0, 8).map((c) => {
            const st = statusText(c);
            return (
              <View key={c.id} style={s.line}>
                <View style={s.row}>
                  <Text style={s.body}>{c.kind === 'topup' ? 'Top-up' : 'Repayment'} · {c.shift}</Text>
                  <Text style={[s.amount, { color: c.kind === 'topup' ? GREEN : RED }]}>
                    {c.kind === 'topup' ? '+' : '−'}{money(c.amount_cents)}
                  </Text>
                </View>
                <Text style={[s.sub, { color: st.color }]}>{st.text}</Text>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 10 },
  card: { backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 14, padding: 14, gap: 8 },
  title: { fontSize: 16, fontWeight: '800', color: WHITE },
  body: { fontSize: 14, color: WHITE, lineHeight: 20, flexShrink: 1 },
  sub: { fontSize: 13, color: MUTED, lineHeight: 18 },
  msg: { fontSize: 13, color: GREEN, fontWeight: '700' },
  amount: { fontSize: 15, fontWeight: '800' },
  line: { gap: 2, paddingVertical: 6, borderTopColor: BORDER, borderTopWidth: 1 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  input: { borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 8, color: WHITE, fontSize: 14, minHeight: 60 },
  dim: { opacity: 0.5 },
  dispute: { flex: 1, borderColor: RED, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  disputeText: { color: RED, fontWeight: '700' },
  accept: { flex: 1, backgroundColor: BLUE, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  acceptText: { color: '#ffffff', fontWeight: '800' },
  secondary: { flex: 1, borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  secondaryText: { color: BLUE, fontWeight: '700' },
});
