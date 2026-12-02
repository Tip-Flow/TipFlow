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

type Item = {
  id: string;
  staff_name: string;
  shift_name: string;
  shift_date: string;
  amount_cents: number;
  note: string;
};

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/**
 * Payouts a GM changed by hand, waiting for the owner or a regional manager.
 * Shows nothing to people who can't approve (the server decides).
 */
export function ApprovalsPanel({ locationId }: { locationId: string | null }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    if (!locationId) return;
    const { data, error } = await supabase.functions.invoke('approve-payout', {
      body: { action: 'list', location_id: locationId },
    });
    if (error) {
      const msg = await fnErrorMessage(error, '');
      if (/owner or a regional/i.test(msg)) { setAllowed(false); return; }
      setMessage(msg || 'Could not load approvals.');
      setItems([]);
      return;
    }
    setItems((data?.items ?? []) as Item[]);
  }, [locationId]);

  useEffect(() => { load(); }, [load]);

  async function decide(item: Item, decision: 'approve' | 'decline') {
    setBusy(item.id);
    setMessage('');
    try {
      const { error } = await supabase.functions.invoke('approve-payout', {
        body: { action: 'decide', allocation_id: item.id, decision, note: notes[item.id] ?? '' },
      });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not save that.'));
      setMessage(decision === 'approve'
        ? `Approved ${item.staff_name}. The GM can now press Resume payout in Payouts.`
        : `Declined ${item.staff_name}. This payout won't be paid.`);
      await load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!allowed || !locationId) return null;
  if (items === null) return <ActivityIndicator color={BLUE} style={{ marginVertical: 12 }} />;

  return (
    <View style={s.wrap}>
      <Text style={s.heading}>Waiting for approval</Text>
      {items.length === 0 ? (
        <Text style={s.sub}>Nothing waiting. Payouts the GM changes by hand show up here.</Text>
      ) : (
        <Text style={s.sub}>The GM changed these by hand, so they wait for you. Everyone else on the shift is paid as normal.</Text>
      )}
      {!!message && <Text style={s.msg}>{message}</Text>}
      {items.map((it) => (
        <View key={it.id} style={s.card}>
          <View style={s.row}>
            <Text style={s.name}>{it.staff_name}</Text>
            <Text style={s.amount}>{money(it.amount_cents)}</Text>
          </View>
          <Text style={s.sub}>{it.shift_name} · {it.shift_date}</Text>
          <Text style={s.note}>{it.note}</Text>
          <TextInput
            style={s.input}
            value={notes[it.id] ?? ''}
            onChangeText={(t) => setNotes((p) => ({ ...p, [it.id]: t }))}
            placeholder="Note for the GM (optional)"
            placeholderTextColor={MUTED}
          />
          <View style={s.row}>
            <Pressable style={[s.decline, busy === it.id && { opacity: 0.5 }]} disabled={busy === it.id} onPress={() => decide(it, 'decline')}>
              <Text style={s.declineText}>Decline</Text>
            </Pressable>
            <Pressable style={[s.approve, busy === it.id && { opacity: 0.5 }]} disabled={busy === it.id} onPress={() => decide(it, 'approve')}>
              {busy === it.id ? <ActivityIndicator color="#fff" /> : <Text style={s.approveText}>Approve</Text>}
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  heading: { fontSize: 20, fontWeight: '800', color: WHITE },
  sub: { fontSize: 13, color: MUTED },
  msg: { fontSize: 13, color: GREEN, fontWeight: '700' },
  card: { backgroundColor: CARD, borderColor: AMBER, borderWidth: 1, borderRadius: 12, padding: 14, gap: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  name: { fontSize: 16, fontWeight: '800', color: WHITE },
  amount: { fontSize: 16, fontWeight: '800', color: BLUE },
  note: { fontSize: 13, color: AMBER, lineHeight: 19 },
  input: { borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 8, color: WHITE, fontSize: 14 },
  decline: { flex: 1, borderColor: RED, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  declineText: { color: RED, fontWeight: '700' },
  approve: { flex: 1, backgroundColor: BLUE, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  approveText: { color: '#ffffff', fontWeight: '800' },
});
