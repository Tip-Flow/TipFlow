import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { supabase } from '../lib/supabase';

const CARD = '#162019';
const BLUE = '#4169E1';
const RED = '#ff4d4d';
const GREEN = '#4ade80';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';

type Debt = { allocation_id: string; staff_name: string; shift: string; owes_cents: number };

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

function confirmAction(text: string): boolean {
  if (Platform.OS === 'web') return window.confirm(text);
  return true;
}

/**
 * People who kept more cash on the night than they were owed (the cashout's
 * cash due). Mise paid them nothing for that night; the GM records how the
 * difference was settled: handed back in cash, or taken from their next
 * payout once they accept it in their app.
 */
export function HouseDebtsPanel({ locationId, refreshKey = 0 }: { locationId: string | null; refreshKey?: number }) {
  const [items, setItems] = useState<Debt[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    if (!locationId) return;
    const { data, error } = await supabase.functions.invoke('payout-corrections', {
      body: { action: 'house_debts', location_id: locationId },
    });
    if (error) { setItems([]); return; }
    setItems((data?.debts ?? []) as Debt[]);
  }, [locationId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  async function settle(d: Debt, choice: 'cash' | 'next_payout') {
    const ask = choice === 'cash'
      ? `Confirm ${d.staff_name} handed back ${money(d.owes_cents)} in cash?`
      : `Ask ${d.staff_name} to accept ${money(d.owes_cents)} coming off their next payout?`;
    if (!confirmAction(ask)) return;
    setBusy(d.allocation_id);
    setMessage('');
    try {
      const { error } = await supabase.functions.invoke('payout-corrections', {
        body: { action: 'house_debt', allocation_id: d.allocation_id, choice },
      });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not save that.'));
      setMessage(choice === 'cash'
        ? `Recorded: ${d.staff_name} handed back ${money(d.owes_cents)} in cash.`
        : `Sent to ${d.staff_name}: once they accept, ${money(d.owes_cents)} comes off their next payout.`);
      await load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!locationId || items === null) return null;
  if (items.length === 0) return message ? <Text style={s.msg}>{message}</Text> : null;

  return (
    <View style={s.wrap}>
      <Text style={s.heading}>Owed to the house</Text>
      <Text style={s.sub}>
        These people kept more cash on the night than they were owed, so Mise paid them nothing for that night.
        Record how the difference was settled.
      </Text>
      {!!message && <Text style={s.msg}>{message}</Text>}
      {items.map((d) => {
        const isBusy = busy === d.allocation_id;
        return (
          <View key={d.allocation_id} style={s.card}>
            <View style={s.row}>
              <Text style={s.name}>{d.staff_name}</Text>
              <Text style={[s.amount, { color: RED }]}>owes {money(d.owes_cents)}</Text>
            </View>
            <Text style={s.sub}>{d.shift}</Text>
            <View style={s.row}>
              <Pressable style={[s.secondary, isBusy && s.dim]} disabled={isBusy} onPress={() => settle(d, 'cash')}>
                <Text style={s.secondaryText}>Collected in cash</Text>
              </Pressable>
              <Pressable style={[s.primary, isBusy && s.dim]} disabled={isBusy} onPress={() => settle(d, 'next_payout')}>
                {isBusy ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Take from next payout</Text>}
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  heading: { fontSize: 20, fontWeight: '800', color: WHITE },
  sub: { fontSize: 13, color: MUTED, lineHeight: 18 },
  msg: { fontSize: 13, color: GREEN, fontWeight: '700' },
  card: { backgroundColor: CARD, borderWidth: 1, borderColor: RED, borderRadius: 12, padding: 14, gap: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  name: { fontSize: 16, fontWeight: '800', color: WHITE },
  amount: { fontSize: 16, fontWeight: '800' },
  dim: { opacity: 0.5 },
  secondary: { flex: 1, borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' },
  secondaryText: { color: BLUE, fontWeight: '700', textAlign: 'center' },
  primary: { flex: 1, backgroundColor: BLUE, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' },
  primaryText: { color: '#ffffff', fontWeight: '800', textAlign: 'center' },
});
