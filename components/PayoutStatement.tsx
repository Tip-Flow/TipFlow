import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

const CARD = '#162019';
const BLUE = '#4169E1';
const AMBER = '#f59e0b';
const GREEN = '#22c55e';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';

// Taken from each EFT payment by process-eft-payout.
export const EFT_FEE_CENTS = 99;

export type StatementLine = { label: string; cents: number };
export type Breakdown = {
  role?: string;
  /** Kept more cash on the night than they were owed: what they owe the house. */
  owes_cents?: number;
  hours?: number;
  sales_cents?: number | null;
  lines?: StatementLine[];
  total_cents?: number;
  rules?: string;
  held_for_approval?: string[]; // changes made by hand
  reason?: string;              // the GM's reason
};

export type Statement = {
  staffName: string;
  shiftName: string;
  date: string;          // already formatted for display
  amountCents: number;   // the payout (calculated_amount)
  breakdown: Breakdown | null;
  paid?: boolean;
  cash?: boolean;        // paid in cash by the GM: no EFT, no fee
};

const ROLE_LABEL: Record<string, string> = {
  server: 'Server',
  bar: 'Bar',
  bartender: 'Bartender',
  runner: 'Runner',
  host: 'Host',
  kitchen: 'Kitchen',
  support: 'Support',
};

function money(cents: number): string {
  const sign = cents < 0 ? '−' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/** One person's payout for one shift: how it was worked out, the fee, the deposit. */
export function PayoutStatement({ statement, onClose }: { statement: Statement | null; onClose: () => void }) {
  const st = statement;
  const lines = st?.breakdown?.lines ?? [];
  const deposit = st ? st.amountCents - EFT_FEE_CENTS : 0;
  const meta = st?.breakdown
    ? [
        st.breakdown.role ? ROLE_LABEL[st.breakdown.role] ?? st.breakdown.role : null,
        st.breakdown.hours ? `${Math.round(st.breakdown.hours * 100) / 100}h` : null,
        st.breakdown.sales_cents ? `${money(st.breakdown.sales_cents)} sales` : null,
      ].filter(Boolean).join(' · ')
    : '';

  return (
    <Modal visible={!!st} transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.overlay}>
        <View style={s.box}>
          <ScrollView contentContainerStyle={{ gap: 6 }}>
            <Text style={s.name}>{st?.staffName}</Text>
            <Text style={s.sub}>{st?.shiftName} · {st?.date}</Text>
            {!!meta && <Text style={s.sub}>{meta}</Text>}
            <View style={s.divider} />

            {st && !st.breakdown && (
              <Text style={s.note}>
                This shift was saved before Mise kept a statement for each person, so only the total is known.
              </Text>
            )}

            {!!st?.breakdown?.held_for_approval?.length && (
              <View style={{ borderColor: AMBER, borderWidth: 1, borderRadius: 10, padding: 10, gap: 4 }}>
                <Text style={[s.note, { fontWeight: '800' }]}>Changed by hand, so it needs approval:</Text>
                {st.breakdown.held_for_approval.map((c, i) => <Text key={i} style={s.note}>• {c}</Text>)}
                {!!st.breakdown.reason && <Text style={s.note}>Reason: {st.breakdown.reason}</Text>}
              </View>
            )}

            {lines.map((l, i) => (
              <View key={i} style={s.row}>
                <Text style={s.label}>{l.label}</Text>
                <Text style={[s.amount, l.cents < 0 && { color: AMBER }]}>{l.cents < 0 ? money(l.cents) : `+${money(l.cents)}`}</Text>
              </View>
            ))}

            <View style={s.divider} />
            <View style={s.row}>
              <Text style={s.totalLabel}>{st && st.amountCents < 0 ? 'Owes the house' : 'Payout'}</Text>
              <Text style={s.total}>{money(st?.amountCents ?? 0)}</Text>
            </View>
            {st?.cash && st.amountCents > 0 && (
              <View style={s.row}>
                <Text style={s.totalLabel}>{st.paid ? 'Handed over in cash' : 'To hand over in cash'} (no fee)</Text>
                <Text style={[s.total, { color: GREEN }]}>{money(st.amountCents)}</Text>
              </View>
            )}
            {st && !st.cash && st.amountCents > EFT_FEE_CENTS && (
              <>
                <View style={s.row}>
                  <Text style={s.label}>EFT fee (taken from this payment)</Text>
                  <Text style={[s.amount, { color: AMBER }]}>{money(-EFT_FEE_CENTS)}</Text>
                </View>
                <View style={s.row}>
                  <Text style={s.totalLabel}>{st.paid ? 'Deposited' : 'Deposit'} to their bank</Text>
                  <Text style={[s.total, { color: GREEN }]}>{money(deposit)}</Text>
                </View>
              </>
            )}
            {!!st?.breakdown?.rules && <Text style={s.rules}>{st.breakdown.rules}</Text>}
          </ScrollView>
          <Pressable style={s.close} onPress={onClose}>
            <Text style={s.closeText}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  box: { backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 18, padding: 20, width: '100%', maxWidth: 520, maxHeight: '90%', gap: 12 },
  name: { fontSize: 20, fontWeight: '800', color: WHITE },
  sub: { fontSize: 13, color: MUTED },
  divider: { height: 1, backgroundColor: BORDER, marginVertical: 6 },
  note: { fontSize: 13, color: AMBER },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, paddingVertical: 3 },
  label: { flex: 1, fontSize: 14, color: WHITE },
  amount: { fontSize: 14, color: WHITE, fontVariant: ['tabular-nums'] },
  totalLabel: { flex: 1, fontSize: 15, fontWeight: '800', color: WHITE },
  total: { fontSize: 17, fontWeight: '800', color: BLUE, fontVariant: ['tabular-nums'] },
  rules: { fontSize: 12, color: MUTED, marginTop: 8 },
  close: { borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  closeText: { color: BLUE, fontWeight: '700', fontSize: 15 },
});
