import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { supabase } from '../lib/supabase';

const CARD = '#162019';
const BLUE = '#4169E1';
const AMBER = '#f59e0b';
const GREEN = '#4ade80';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';

type Alert = { id: number; created_at: string; kind: string; title: string; body: string | null };
type Change = {
  id: number; at: string; action: string; by: string; staff_name: string; shift: string;
  before: { amount?: number; hours?: number; sales?: number } | null;
  after: { amount?: number; hours?: number; sales?: number; note?: string } | null;
};

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

const money = (c?: number | null) => (c === null || c === undefined ? '—' : `$${(Number(c) / 100).toFixed(2)}`);
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const KIND_ICON: Record<string, string> = {
  needs_approval: '⏳', cash_paid: '💵', switched_off: '⛔', missing_shift: '🙋',
};
const ACTION_LABEL: Record<string, string> = {
  created: 'saved', changed: 'changed', removed: 'removed', held: 'held for approval',
  approved: 'approved', declined: 'declined', paid: 'paid by EFT', cash_paid: 'paid in cash',
};

function describe(c: Change): string {
  const b = c.before ?? {}, a = c.after ?? {};
  const parts: string[] = [];
  if (c.action === 'created') parts.push(money(a.amount));
  if (c.before && c.after) {
    if (b.amount !== a.amount) parts.push(`${money(b.amount)} → ${money(a.amount)}`);
    if (b.hours !== a.hours) parts.push(`${b.hours ?? 0}h → ${a.hours ?? 0}h`);
    if (b.sales !== a.sales) parts.push(`sales ${money(b.sales)} → ${money(a.sales)}`);
  }
  if (c.action === 'held' && a.note) parts.push(a.note);
  return parts.join(' · ');
}

/**
 * The owner's and regional managers' controls for one restaurant:
 * alerts, the approval limit, and the log of every payout change.
 * Shows nothing to anyone else (the server decides).
 */
export function OwnerControls({ locationId }: { locationId: string | null }) {
  const [allowed, setAllowed] = useState(true);
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [limit, setLimit] = useState('');
  const [savedLimit, setSavedLimit] = useState<number | null>(null);
  const [log, setLog] = useState<Change[] | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [comps, setComps] = useState('');
  const [compCount, setCompCount] = useState<number | null>(null);
  const [compMsg, setCompMsg] = useState('');

  const call = useCallback(async (body: object) => {
    const { data, error } = await supabase.functions.invoke('approve-payout', { body });
    if (error) {
      const msg = await fnErrorMessage(error, 'Something went wrong.');
      if (/owner or a regional/i.test(msg)) setAllowed(false);
      throw new Error(msg);
    }
    return data;
  }, []);

  const load = useCallback(async () => {
    if (!locationId) return;
    try {
      const [a, l, c] = await Promise.all([
        call({ action: 'alerts', location_id: locationId }),
        call({ action: 'get_limit', location_id: locationId }),
        call({ action: 'get_comps', location_id: locationId }).catch(() => null),
      ]);
      if (c) {
        const names = (c.names ?? []) as string[];
        setComps(names.join('\n'));
        setCompCount(names.length);
      }
      setAlerts((a?.alerts ?? []) as Alert[]);
      const cents = l?.cents ?? null;
      setSavedLimit(cents);
      setLimit(cents ? String(cents / 100) : '');
    } catch { /* not allowed, or shown below */ }
  }, [locationId, call]);

  useEffect(() => { load(); }, [load]);

  async function resolve(a: Alert) {
    setBusy(`a${a.id}`);
    try {
      await call({ action: 'resolve', alert_id: a.id });
      setAlerts((prev) => (prev ?? []).filter((x) => x.id !== a.id));
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function saveLimit() {
    setBusy('limit');
    setMessage('');
    try {
      const t = limit.trim();
      const cents = t === '' ? null : Math.round(parseFloat(t) * 100);
      if (cents !== null && (!Number.isFinite(cents) || cents <= 0)) throw new Error('Enter an amount over $0, or leave it empty for no limit.');
      const out = await call({ action: 'set_limit', location_id: locationId, cents });
      setSavedLimit(out?.cents ?? null);
      setMessage(out?.cents ? `Saved: any payout over ${money(out.cents)} now waits for approval.` : 'Saved: no limit.');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function saveComps() {
    setBusy('comps');
    setCompMsg('');
    try {
      const names = comps.split('\n').map((n) => n.trim()).filter((n) => n.length > 0);
      const out = await call({ action: 'set_comps', location_id: locationId, names });
      const saved = (out?.names ?? []) as string[];
      setComps(saved.join('\n'));
      setCompCount(saved.length);
      setCompMsg(`Saved: ${saved.length} comp/promo names. Nights reviewed from now on use this list.`);
    } catch (e) {
      setCompMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function openLog() {
    setShowLog((v) => !v);
    if (log !== null) return;
    try {
      const out = await call({ action: 'log', location_id: locationId });
      setLog((out?.changes ?? []) as Change[]);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
      setLog([]);
    }
  }

  if (!allowed || !locationId) return null;

  return (
    <View style={s.wrap}>
      {/* Alerts */}
      <Text style={s.heading}>Alerts</Text>
      {alerts === null ? (
        <ActivityIndicator color={BLUE} />
      ) : alerts.length === 0 ? (
        <Text style={s.sub}>Nothing new. Held payouts, cash payments, people switched off and staff saying they were missed show up here.</Text>
      ) : (
        alerts.map((a) => (
          <View key={a.id} style={s.card}>
            <Text style={s.title}>{KIND_ICON[a.kind] ?? '•'} {a.title}</Text>
            {!!a.body && <Text style={s.body}>{a.body}</Text>}
            <View style={s.row}>
              <Text style={s.sub}>{when(a.created_at)}</Text>
              <Pressable onPress={() => resolve(a)} disabled={busy === `a${a.id}`} style={s.smallBtn}>
                <Text style={s.smallBtnText}>{busy === `a${a.id}` ? '…' : 'Mark seen'}</Text>
              </Pressable>
            </View>
          </View>
        ))
      )}

      {/* Approval limit */}
      <Text style={[s.heading, { marginTop: 12 }]}>Approval limit</Text>
      <Text style={s.sub}>
        Any payout over this amount waits for you before it's paid, even when it matches the report. Leave empty for no limit.
      </Text>
      <View style={s.row}>
        <Text style={s.dollar}>$</Text>
        <TextInput
          style={s.input}
          value={limit}
          onChangeText={(t) => { if (/^\d{0,5}(\.\d{0,2})?$/.test(t)) setLimit(t); }}
          keyboardType="decimal-pad"
          placeholder="No limit"
          placeholderTextColor={MUTED}
        />
        <Pressable onPress={saveLimit} disabled={busy === 'limit'} style={s.saveBtn}>
          {busy === 'limit' ? <ActivityIndicator color="#fff" /> : <Text style={s.saveText}>Save</Text>}
        </Pressable>
      </View>
      <Text style={s.sub}>{savedLimit ? `Now: over ${money(savedLimit)} needs approval.` : 'Now: no limit.'}</Text>
      {!!message && <Text style={s.msg}>{message}</Text>}

      {/* Comps and promos */}
      <Text style={[s.heading, { marginTop: 12 }]}>Comps and promos</Text>
      <Text style={s.sub}>
        Payment names on this restaurant's cashout that nobody tips out on, one per line, as they appear on the cashout
        (e.g. Promo - Manager, Walk Out). Mise matches the start of each name, so cut-off names still count.
      </Text>
      <TextInput
        style={[s.input, { minHeight: 140, textAlignVertical: 'top', flex: 0 }]}
        value={comps}
        onChangeText={setComps}
        multiline
        placeholder={'Promo - Manager\nWalk Out\nMeal - Kitchen'}
        placeholderTextColor={MUTED}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <View style={s.row}>
        <Text style={s.sub}>{compCount === null ? '' : `Now: ${compCount} names.`}</Text>
        <Pressable onPress={saveComps} disabled={busy === 'comps'} style={s.saveBtn}>
          {busy === 'comps' ? <ActivityIndicator color="#fff" /> : <Text style={s.saveText}>Save</Text>}
        </Pressable>
      </View>
      {!!compMsg && <Text style={s.msg}>{compMsg}</Text>}

      {/* Change log */}
      <Pressable onPress={openLog} style={[s.smallBtn, { alignSelf: 'flex-start', marginTop: 12 }]}>
        <Text style={s.smallBtnText}>{showLog ? 'Hide change log' : 'Show change log'}</Text>
      </Pressable>
      {showLog && (log === null ? (
        <ActivityIndicator color={BLUE} />
      ) : log.length === 0 ? (
        <Text style={s.sub}>No changes recorded yet.</Text>
      ) : (
        <View style={{ gap: 6 }}>
          {log.map((c) => (
            <View key={c.id} style={s.logRow}>
              <Text style={s.logMain}>
                <Text style={{ fontWeight: '700' }}>{c.staff_name}</Text> {ACTION_LABEL[c.action] ?? c.action}
                {describe(c) ? ` · ${describe(c)}` : ''}
              </Text>
              <Text style={s.sub}>{when(c.at)} · by {c.by} · {c.shift}</Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 14, padding: 16, gap: 8 },
  heading: { fontSize: 16, fontWeight: '800', color: WHITE },
  sub: { fontSize: 12, color: MUTED },
  card: { borderColor: AMBER, borderWidth: 1, borderRadius: 10, padding: 10, gap: 4 },
  title: { fontSize: 14, fontWeight: '700', color: WHITE },
  body: { fontSize: 13, color: AMBER },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  smallBtn: { borderColor: BLUE, borderWidth: 1, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10 },
  smallBtnText: { color: BLUE, fontWeight: '700', fontSize: 12 },
  dollar: { color: WHITE, fontSize: 16, fontWeight: '700' },
  input: { flex: 1, borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 8, color: WHITE, fontSize: 15 },
  saveBtn: { backgroundColor: BLUE, borderRadius: 8, paddingVertical: 9, paddingHorizontal: 16 },
  saveText: { color: '#fff', fontWeight: '700' },
  msg: { fontSize: 13, color: GREEN },
  logRow: { borderBottomColor: BORDER, borderBottomWidth: 1, paddingVertical: 6 },
  logMain: { fontSize: 13, color: WHITE },
});
