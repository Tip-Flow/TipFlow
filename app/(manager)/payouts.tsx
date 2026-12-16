import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Platform,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  Pressable,
  View,
  SafeAreaView,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { supabase } from '../../lib/supabase';
import { activeLocationColumnMatch } from '@/lib/activeLocation';
import { useIsDesktop } from '@/hooks/use-is-desktop';
import { useWebFocus } from '@/hooks/useWebFocus';
import { PayoutStatement, EFT_FEE_CENTS, type Breakdown, type Statement } from '../../components/PayoutStatement';
import { CorrectionsPanel } from '../../components/CorrectionsPanel';
import { HouseDebtsPanel } from '../../components/HouseDebtsPanel';

const BG = '#09100e';
const CARD = '#162019';
const BLUE = '#4169E1';
const BLUE_DIM = 'rgba(65,105,225,0.15)';
const AMBER = '#f59e0b';
const AMBER_DIM = 'rgba(245,158,11,0.15)';
const AMBER_BORDER = 'rgba(245,158,11,0.4)';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';
const GREEN_DIM = 'rgba(34,197,94,0.15)';
const GREEN = '#22c55e';
const PURPLE = '#a78bfa';
const PURPLE_DIM = 'rgba(167,139,250,0.12)';
const PURPLE_BORDER = 'rgba(167,139,250,0.3)';

type StaffChip = {
  id: string;
  staff_id: string;
  staff_name: string;
  payout_method: string | null;
  calculated_amount: number;
  breakdown: Breakdown | null;
  paid: boolean;
  approval: string | null; // 'pending' (held for approval), 'approved', 'declined'
  bank_linked: boolean;
  eft_ref: string | null;  // 'CASH' once cash is handed over
};

const isCash = (method: string | null | undefined) => method === 'cash';

// Cash still to hand over: set to cash, not paid, not held or declined.
function cashToHandOver(c: StaffChip): boolean {
  return isCash(c.payout_method) && !c.paid && c.calculated_amount > 0 &&
    c.approval !== 'pending' && c.approval !== 'declined';
}

// Sent by EFT when Pay/Resume is pressed.
function sendsByEft(c: StaffChip): boolean {
  return !isCash(c.payout_method) && !c.paid && c.calculated_amount > EFT_FEE_CENTS &&
    c.approval !== 'pending' && c.approval !== 'declined';
}

function statusTag(c: StaffChip): string {
  if (c.paid) return c.eft_ref === 'CASH' ? ' ✓ cash handed over' : ' ✓ sent';
  if (c.approval === 'pending') return ' ⏳ waiting for approval';
  if (c.approval === 'declined') return ' ✕ declined';
  if (c.calculated_amount <= 0 && (c.breakdown?.owes_cents ?? 0) > 0) {
    return ` · owes ${formatCents(c.breakdown?.owes_cents ?? 0)} · nothing sent`;
  }
  if (isCash(c.payout_method)) return c.calculated_amount > 0 ? ' 💵 cash to hand over' : '';
  if (!c.bank_linked && c.calculated_amount > EFT_FEE_CENTS) return ' 🏦 bank not linked yet';
  if (c.approval === 'approved') return ' ✓ approved';
  return '';
}

function confirmAsk(title: string, message: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  return new Promise((resolve) => Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
    { text: 'Yes', onPress: () => resolve(true) },
  ]));
}

// What a history line really is: sent, paid in cash, declined, or not sent.
function historyStatus(item: { paid_at: string | null; approval_status: string | null; eft_ref?: string | null }) {
  if (item.paid_at && item.eft_ref === 'CASH') return { label: 'Paid cash', color: GREEN, bg: 'rgba(34,197,94,0.15)' };
  if (item.paid_at && item.eft_ref === 'RECOVERED') return { label: 'Repayment', color: GREEN, bg: 'rgba(34,197,94,0.15)' };
  if (item.paid_at) return { label: 'Sent', color: GREEN, bg: 'rgba(34,197,94,0.15)' };
  if (item.approval_status === 'declined') return { label: 'Declined', color: '#ef4444', bg: 'rgba(239,68,68,0.15)' };
  return { label: 'Not sent', color: AMBER, bg: 'rgba(245,158,11,0.15)' };
}

type PendingShift = {
  id: string;
  name: string;
  date: string;
  total_tips: number;
  location_id: string;
  location_name: string;
  allocations: StaffChip[];
  status: string;              // 'calculated', or 'paying' while the server pays it
  payout_note: string | null;  // progress, or what needs attention
  payout_started_at: string | null;
};

// A payout started in the last few minutes is still running on the server.
const PAYING_WINDOW_MS = 3 * 60 * 1000;
function isRunning(shift: PendingShift): boolean {
  return shift.status === 'paying' && !!shift.payout_started_at &&
    Date.now() - new Date(shift.payout_started_at).getTime() < PAYING_WINDOW_MS &&
    (shift.payout_note ?? '').startsWith('Paying');
}

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

type HistoryAllocation = {
  id: string;
  shift_name: string;
  shift_date: string;
  staff_name: string;
  payout_method: string | null;
  calculated_amount: number;
  paid_at: string | null;
  approval_status: string | null;
  eft_ref: string | null;
  breakdown: Breakdown | null;
};

type PayoutRequest = {
  id: string;
  staff_id: string;
  location_id: string;
  staff_name: string;
  amount: number;
  fee: number;
  net_amount: number;
  status: string;
  requested_at: string;
};

function formatDate(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}

function formatTimestamp(ts: string): string {
  const d = new Date(ts);
  return d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' });
}

// Whole dollars show as $7; anything with cents shows them ($1.50), so a
// payout is never shown rounded to an amount it isn't.
function formatCents(cents: number): string {
  const c = Math.round(cents);
  if (c % 100 === 0) return '$' + (c / 100).toLocaleString('en-CA');
  return '$' + (c / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatCentsExact(cents: number): string {
  return '$' + (cents / 100).toFixed(2);
}

// Everyone is paid by EFT unless the GM set them to cash on the Staff screen.
function payoutMethodLabel(method: string | null): string {
  return isCash(method) ? '💵 Cash' : '🏦 EFT';
}

function payoutMethodEmoji(method: string | null): string {
  return isCash(method) ? '💵' : '🏦';
}

// One button per person to be paid in cash, once the GM has handed it over.
function CashHandover({ shift, busyId, onMark }: {
  shift: PendingShift; busyId: string | null; onMark: (c: StaffChip) => void;
}) {
  const due = shift.allocations.filter(cashToHandOver);
  if (!due.length) return null;
  return (
    <View style={{ gap: 6, marginTop: 6 }}>
      {due.map((c) => (
        <Pressable key={c.id} disabled={busyId === c.id} onPress={() => onMark(c)}
          style={{ borderColor: GREEN, borderWidth: 1, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 10, alignItems: 'center' }}>
          {busyId === c.id
            ? <ActivityIndicator size="small" color={GREEN} />
            : <Text style={{ color: GREEN, fontWeight: '700', fontSize: 13, textAlign: 'center' }}>💵 {c.staff_name}: {formatCentsExact(c.calculated_amount)} cash handed over</Text>}
        </Pressable>
      ))}
    </View>
  );
}

// Pay via EFT, or the progress of a payout running on the server.
function PayButton({ shift, busy, onPay, onResume }: {
  shift: PendingShift; busy: boolean; onPay: () => void; onResume: () => void;
}) {
  const payable = shift.allocations.filter((c) => c.approval !== 'declined' &&
    (isCash(c.payout_method) ? c.calculated_amount > 0 : c.calculated_amount > EFT_FEE_CENTS));
  const sent = payable.filter((c) => c.paid).length;
  // Resume only does EFT; with only cash left there's nothing for it to do.
  const eftLeft = payable.some((c) => !c.paid && !isCash(c.payout_method));
  if (shift.status === 'paying') {
    const running = isRunning(shift);
    return (
      <View style={{ gap: 6 }}>
        <Text style={[styles.tableMoreStaff, { color: running ? BLUE : AMBER }]}>
          {running ? `Paying… ${sent} of ${payable.length} sent` : (shift.payout_note ?? `${sent} of ${payable.length} sent`)}
        </Text>
        {!running && eftLeft && (
          <Pressable style={[styles.payBtn, busy && styles.payBtnDisabled]} disabled={busy} onPress={onResume}>
            {busy ? <ActivityIndicator size="small" color={BG} /> : <Text style={styles.payBtnText}>Resume payout</Text>}
          </Pressable>
        )}
        {running && <ActivityIndicator size="small" color={BLUE} />}
      </View>
    );
  }
  return (
    <Pressable style={[styles.payBtn, busy && styles.payBtnDisabled]} disabled={busy} onPress={onPay}>
      {busy ? <ActivityIndicator size="small" color={BG} /> : <Text style={styles.payBtnText}>Pay via EFT</Text>}
    </Pressable>
  );
}

export default function PayoutsScreen() {
  const isDesktop = useIsDesktop();
  const router = useRouter();
  // Paid shifts that can be corrected, and the location they belong to.
  const [paidShifts, setPaidShifts] = useState<Array<{ id: string; name: string; date: string }>>([]);
  const [corrLocationId, setCorrLocationId] = useState<string | null>(null);
  const [corrRefresh, setCorrRefresh] = useState(0);
  const [pendingShifts, setPendingShifts] = useState<PendingShift[]>([]);
  const [history, setHistory] = useState<HistoryAllocation[]>([]);
  const [payoutRequests, setPayoutRequests] = useState<PayoutRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [payingShiftId, setPayingShiftId] = useState<string | null>(null);
  const [processingRequestId, setProcessingRequestId] = useState<string | null>(null);
  const [confirmShift, setConfirmShift] = useState<PendingShift | null>(null);
  // The statement pop-up: one person's payout and how it was worked out.
  const [statement, setStatement] = useState<Statement | null>(null);

  // ── Toast banner ──────────────────────────────────────────────────────────
  const bannerOpacity = useRef(new Animated.Value(0)).current;
  const [showBanner, setShowBanner] = useState(false);
  const [bannerMessage, setBannerMessage] = useState('');
  const [bannerSuccess, setBannerSuccess] = useState(true);

  function triggerBanner(message: string, success: boolean) {
    setBannerMessage(message);
    setBannerSuccess(success);
    setShowBanner(true);
    bannerOpacity.setValue(1);
    Animated.sequence([
      Animated.delay(2500),
      Animated.timing(bannerOpacity, { toValue: 0, duration: 500, useNativeDriver: true }),
    ]).start(() => setShowBanner(false));
  }

  const fetchData = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      // Diagnostic: confirm auth identity and manager row
      const { data: { user } } = await supabase.auth.getUser();
      console.log('[Payouts] auth email:', user?.email ?? 'null', '| uid:', user?.id ?? 'null');
      const { data: mgrRows, error: mgrErr } = await supabase
        .from('managers')
        .select('id, email, location_id, organisation_id, role');
      console.log('[Payouts] managers visible:', JSON.stringify(mgrRows), '| error:', mgrErr?.message ?? null);
      const { data: prRaw, error: prRawErr } = await supabase
        .from('payout_requests')
        .select('id, staff_id, location_id, status, amount')
        .limit(10);
      console.log('[Payouts] payout_requests (no filter):', JSON.stringify(prRaw), '| error:', prRawErr?.message ?? null);

      const [pendingRes, paidRes, requestsRes] = await Promise.all([
        supabase
          .from('shifts')
          .select(
            'id, name, date, total_tips, status, payout_note, payout_started_at, locations(id, name), tip_allocations(id, staff_id, calculated_amount, paid_at, eft_ref, breakdown, approval_status, staff_members(name, payout_method, bank_linked))'
          )
          .in('status', ['calculated', 'pending', 'paying'])
          .match(activeLocationColumnMatch())
          .order('date', { ascending: false }),
        supabase
          .from('shifts')
          .select(
            'id, name, date, corrects_shift_id, location_id, tip_allocations(id, staff_id, calculated_amount, paid_at, eft_ref, breakdown, approval_status, staff_members(name, payout_method))'
          )
          .eq('status', 'paid')
          .match(activeLocationColumnMatch())
          .order('date', { ascending: false })
          .limit(20),
        supabase
          .from('payout_requests')
          .select('id, staff_id, location_id, amount, fee, net_amount, status, requested_at, staff_members(name)')
          .match(activeLocationColumnMatch())
          .eq('status', 'pending')
          .order('requested_at', { ascending: false }),
      ]);

      if (pendingRes.error) throw pendingRes.error;
      if (paidRes.error) throw paidRes.error;
      if (requestsRes.error) throw requestsRes.error;

      console.log('[Payouts] payout_requests query — count:', requestsRes.data?.length ?? 0, '| rows:', JSON.stringify(requestsRes.data));

      const pending: PendingShift[] = (pendingRes.data ?? []).map((shift: any) => ({
        id: shift.id,
        name: shift.name,
        date: shift.date,
        // Declined payouts are never sent, so they don't count in the total.
        total_tips: shift.total_tips - (shift.tip_allocations ?? [])
          .filter((a: any) => a.approval_status === 'declined')
          .reduce((t: number, a: any) => t + Number(a.calculated_amount ?? 0), 0),
        location_id: shift.locations?.id ?? '',
        location_name: shift.locations?.name ?? '',
        status: shift.status ?? 'calculated',
        payout_note: shift.payout_note ?? null,
        payout_started_at: shift.payout_started_at ?? null,
        allocations: (shift.tip_allocations ?? []).map((a: any) => ({
          id: a.id,
          staff_id: a.staff_id ?? '',
          staff_name: a.staff_members?.name ?? 'Unknown',
          payout_method: a.staff_members?.payout_method ?? null,
          calculated_amount: a.calculated_amount,
          breakdown: (a.breakdown ?? null) as Breakdown | null,
          paid: !!a.paid_at,
          approval: a.approval_status ?? null,
          bank_linked: !!a.staff_members?.bank_linked,
          eft_ref: a.eft_ref ?? null,
        })).sort((x: StaffChip, y: StaffChip) => x.staff_name.localeCompare(y.staff_name, undefined, { sensitivity: 'base' })),
      }));

      const historyRows: HistoryAllocation[] = [];
      for (const shift of (paidRes.data ?? []) as any[]) {
        for (const a of (shift.tip_allocations ?? []) as any[]) {
          historyRows.push({
            id: a.id,
            shift_name: (shift as any).name,
            shift_date: (shift as any).date,
            staff_name: a.staff_members?.name ?? 'Unknown',
            payout_method: a.staff_members?.payout_method ?? null,
            calculated_amount: a.calculated_amount,
            paid_at: a.paid_at,
            approval_status: a.approval_status ?? null,
            eft_ref: a.eft_ref ?? null,
            breakdown: (a.breakdown ?? null) as Breakdown | null,
          });
        }
      }

      const requests: PayoutRequest[] = (requestsRes.data ?? []).map((r: any) => ({
        id: r.id,
        staff_id: r.staff_id ?? '',
        location_id: r.location_id ?? '',
        staff_name: r.staff_members?.name ?? 'Unknown',
        amount: r.amount,
        fee: r.fee,
        net_amount: r.net_amount,
        status: r.status,
        requested_at: r.requested_at,
      }));

      setPendingShifts(pending);
      const paidList = (paidRes.data ?? []) as any[];
      setPaidShifts(paidList.filter((sh) => !sh.corrects_shift_id).map((sh) => ({ id: sh.id, name: sh.name, date: sh.date })));
      setCorrLocationId(paidList[0]?.location_id ?? pending[0]?.location_id ?? null);
      setCorrRefresh((n) => n + 1);
      // Newest shift first; within a shift, names A–Z.
      historyRows.sort((x, y) =>
        (y.shift_date ?? '').localeCompare(x.shift_date ?? '') ||
        x.shift_name.localeCompare(y.shift_name) ||
        x.staff_name.localeCompare(y.staff_name, undefined, { sensitivity: 'base' }));
      setHistory(historyRows);
      setPayoutRequests(requests);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : (err as any)?.message ? String((err as any).message) : 'Failed to load';
      triggerBanner(msg, false);
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      fetchData();
    }, [fetchData])
  );
  useWebFocus(fetchData);

  function handlePayout(shift: PendingShift) {
    setConfirmShift(shift);
  }

  // The whole shift is paid on the server (pay-shift), so leaving this page
  // doesn't stop it. Pressing it again (Resume) safely finishes what's left.
  async function startShiftPayout(shift: PendingShift) {
    setPayingShiftId(shift.id);
    try {
      const { data, error } = await supabase.functions.invoke('pay-shift', { body: { shift_id: shift.id } });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not start the payout.'));
      if (data?.status === 'paid') {
        triggerBanner('This shift is already paid.', true);
      } else {
        triggerBanner('Payout started. It carries on even if you leave this page.', true);
      }
      await fetchData(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String((err as any)?.message ?? 'Unknown error');
      triggerBanner(`Payout failed: ${msg}`, false);
    } finally {
      setPayingShiftId(null);
    }
  }

  // The GM confirms they handed someone their tips in cash.
  const [markingCashId, setMarkingCashId] = useState<string | null>(null);
  async function markCashHandedOver(c: StaffChip) {
    const ok = await confirmAsk(
      'Cash handed over?',
      `Confirm you've given ${c.staff_name} ${formatCentsExact(c.calculated_amount)} in cash. This records them as paid.`,
    );
    if (!ok) return;
    setMarkingCashId(c.id);
    try {
      const { data, error } = await supabase.functions.invoke('mark-cash-paid', { body: { allocation_id: c.id } });
      if (error) throw new Error(await fnErrorMessage(error, 'Could not record the cash.'));
      if (data?.error) throw new Error(data.error);
      triggerBanner(`${c.staff_name}: ${formatCentsExact(c.calculated_amount)} cash recorded`, true);
      await fetchData(true);
    } catch (err: unknown) {
      triggerBanner(err instanceof Error ? err.message : 'Could not record the cash.', false);
    } finally {
      setMarkingCashId(null);
    }
  }

  async function handleConfirmPayout() {
    const shift = confirmShift;
    if (!shift) return;
    setConfirmShift(null);
    await startShiftPayout(shift);
  }

  // While a shift is paying, refresh every 5 seconds to show progress.
  const anyPaying = pendingShifts.some((sh) => sh.status === 'paying');
  useEffect(() => {
    if (!anyPaying) return;
    const t = setInterval(() => { fetchData(true); }, 5000);
    return () => clearInterval(t);
  }, [anyPaying, fetchData]);

  async function handleProcessEFT(req: PayoutRequest) {
    setProcessingRequestId(req.id);
    setPayoutRequests((prev) => prev.filter((r) => r.id !== req.id));
    try {
      const { data, error } = await supabase.functions.invoke('process-eft-payout', {
        body: {
          staff_member_id: req.staff_id,
          amount_cents: req.amount,
          location_id: req.location_id,
          payout_request_id: req.id,
        },
      });

      if (error) {
        let msg = error.message ?? 'EFT processing failed';
        try {
          const body = await (error as any).context?.json?.();
          if (body?.error) msg = body.error;
        } catch {}
        console.error('[Payouts] handleProcessEFT error:', msg);
        throw new Error(msg);
      }

      // Explicit error field in a 2xx body means the function surfaced a failure
      if (data?.error) throw new Error(data.error);

      // Any 2xx without an error field = success
      const netCents: number = data?.net_amount_cents ?? req.net_amount;
      const netDollars = (netCents / 100).toFixed(2);
      console.log('[Payouts] handleProcessEFT success — transaction:', data?.zumrails_transaction_id, '| net:', netDollars);

      fetchData();
      triggerBanner(`EFT processed — $${netDollars} sent to ${req.staff_name}`, true);
    } catch (err: unknown) {
      setPayoutRequests((prev) => [req, ...prev]);
      const msg = err instanceof Error ? err.message : String((err as any)?.message ?? 'Unknown error');
      triggerBanner(`Processing failed — ${msg}`, false);
    } finally {
      setProcessingRequestId(null);
    }
  }

  const pendingSection = loading ? (
    <View style={styles.loadingContainer}>
      <ActivityIndicator size="large" color={BLUE} />
    </View>
  ) : pendingShifts.length === 0 ? (
    <View style={styles.emptyCard}>
      <Text style={styles.emptyText}>No pending payouts</Text>
      <Text style={styles.emptySubtext}>All shifts have been paid out.</Text>
    </View>
  ) : (
    <>
      <View style={styles.pendingSectionHeader}>
        <Text style={styles.readyText}>Ready to Pay Out</Text>
        <View style={styles.shiftBadge}>
          <Text style={styles.shiftBadgeText}>
            {pendingShifts.length} {pendingShifts.length === 1 ? 'shift' : 'shifts'}
          </Text>
        </View>
      </View>

      {isDesktop ? (
        <View style={styles.desktopTable}>
          <View style={styles.tableHead}>
            <Text style={[styles.tableHeadCell, { flex: 2 }]}>Shift</Text>
            <Text style={styles.tableHeadCell}>Date</Text>
            <Text style={[styles.tableHeadCell, { flex: 2 }]}>Staff</Text>
            <Text style={styles.tableHeadCell}>Total</Text>
            <Text style={[styles.tableHeadCell, { width: 160 }]}>Action</Text>
          </View>
          {pendingShifts.map((shift, index) => (
            <View
              key={shift.id}
              style={[styles.tableRow, index < pendingShifts.length - 1 && styles.tableRowBorder]}>
              <View style={{ flex: 2, gap: 2 }}>
                <Text style={styles.tableShiftName}>{shift.name}</Text>
                {shift.location_name ? (
                  <Text style={styles.tableShiftMeta}>{shift.location_name}</Text>
                ) : null}
              </View>
              <Text style={styles.tableCell}>{formatDate(shift.date)}</Text>
              <View style={{ flex: 2 }}>
                {shift.allocations.map((chip) => (
                  <Pressable
                    key={chip.id}
                    onPress={() => setStatement({
                      staffName: chip.staff_name, shiftName: shift.name, date: formatDate(shift.date),
                      amountCents: chip.calculated_amount, breakdown: chip.breakdown,
                      paid: chip.paid, cash: isCash(chip.payout_method) || chip.eft_ref === 'CASH',
                    })}
                  >
                    <Text style={styles.tableStaffRow}>
                      {payoutMethodEmoji(chip.payout_method)} {chip.staff_name} · {formatCents(chip.calculated_amount)}{statusTag(chip)} ›
                    </Text>
                  </Pressable>
                ))}
                <Text style={styles.tableMoreStaff}>Tap a name to see how it was worked out</Text>
              </View>
              <Text style={styles.tableTotalAmount}>{formatCents(shift.total_tips)}</Text>
              <View style={{ width: 148, gap: 6 }}>
                <PayButton shift={shift} busy={payingShiftId === shift.id} onPay={() => handlePayout(shift)} onResume={() => startShiftPayout(shift)} />
                <CashHandover shift={shift} busyId={markingCashId} onMark={markCashHandedOver} />
              </View>
            </View>
          ))}
        </View>
      ) : (
        pendingShifts.map((shift) => (
          <View key={shift.id} style={styles.pendingCard}>
            <View style={styles.shiftInfo}>
              <Text style={styles.shiftName}>{shift.name}</Text>
              <View style={styles.shiftMeta}>
                {shift.location_name ? (
                  <>
                    <Text style={styles.shiftMetaText}>{shift.location_name}</Text>
                    <Text style={styles.shiftMetaDot}>·</Text>
                  </>
                ) : null}
                <Text style={styles.shiftMetaText}>{formatDate(shift.date)}</Text>
              </View>
            </View>
            <Text style={styles.totalAmount}>{formatCents(shift.total_tips)} CAD</Text>
            {shift.allocations.length > 0 && (
              <View style={styles.staffChips}>
                {shift.allocations.map((chip) => (
                  <Pressable
                    key={chip.id}
                    style={styles.chip}
                    onPress={() => setStatement({
                      staffName: chip.staff_name, shiftName: shift.name, date: formatDate(shift.date),
                      amountCents: chip.calculated_amount, breakdown: chip.breakdown,
                      paid: chip.paid, cash: isCash(chip.payout_method) || chip.eft_ref === 'CASH',
                    })}
                  >
                    <Text style={styles.chipEmoji}>{payoutMethodEmoji(chip.payout_method)}</Text>
                    <Text style={styles.chipName}>{chip.staff_name}</Text>
                    <Text style={styles.chipAmount}>{formatCents(chip.calculated_amount)}{statusTag(chip)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
            <PayButton shift={shift} busy={payingShiftId === shift.id} onPay={() => handlePayout(shift)} onResume={() => startShiftPayout(shift)} />
            <CashHandover shift={shift} busyId={markingCashId} onMark={markCashHandedOver} />
          </View>
        ))
      )}
    </>
  );

  const eftRequestsSection = !loading && payoutRequests.length > 0 ? (
    <View style={styles.eftSection}>
      <View style={styles.eftSectionHeader}>
        <Text style={styles.eftSectionTitle}>Staff Payout Requests</Text>
        <View style={styles.eftBadge}>
          <Text style={styles.eftBadgeText}>
            {payoutRequests.length} pending
          </Text>
        </View>
      </View>

      {isDesktop ? (
        <View style={styles.desktopTable}>
          <View style={styles.tableHead}>
            <Text style={[styles.tableHeadCell, { flex: 2 }]}>Staff</Text>
            <Text style={styles.tableHeadCell}>Requested</Text>
            <Text style={styles.tableHeadCell}>Gross</Text>
            <Text style={styles.tableHeadCell}>Fee</Text>
            <Text style={styles.tableHeadCell}>Net</Text>
            <Text style={[styles.tableHeadCell, { width: 148 }]}>Action</Text>
          </View>
          {payoutRequests.map((req, index) => (
            <View
              key={req.id}
              style={[styles.tableRow, index < payoutRequests.length - 1 && styles.tableRowBorder]}>
              <Text style={[styles.tableShiftName, { flex: 2 }]}>{req.staff_name}</Text>
              <Text style={styles.tableCell}>{formatTimestamp(req.requested_at)}</Text>
              <Text style={styles.tableCell}>{formatCentsExact(req.amount)}</Text>
              <Text style={[styles.tableCell, { color: AMBER }]}>−{formatCentsExact(req.fee)}</Text>
              <Text style={[styles.tableTotalAmount, { color: GREEN }]}>{formatCentsExact(req.net_amount)}</Text>
              <Pressable
                style={[styles.eftProcessBtn, processingRequestId === req.id && styles.payBtnDisabled, { width: 136 }]}
                disabled={processingRequestId === req.id}
                onPress={() => handleProcessEFT(req)}>
                {processingRequestId === req.id ? (
                  <ActivityIndicator size="small" color={BG} />
                ) : (
                  <Text style={styles.eftProcessBtnText}>Process EFT</Text>
                )}
              </Pressable>
            </View>
          ))}
        </View>
      ) : (
        <View style={styles.eftCard}>
          {payoutRequests.map((req, index) => (
            <View
              key={req.id}
              style={[
                styles.eftRow,
                index < payoutRequests.length - 1 && styles.eftRowBorder,
              ]}>
              <View style={styles.eftRowTop}>
                <Text style={styles.eftStaffName}>{req.staff_name}</Text>
                <Text style={styles.eftTime}>{formatTimestamp(req.requested_at)}</Text>
              </View>
              <View style={styles.eftAmounts}>
                <View style={styles.eftAmountItem}>
                  <Text style={styles.eftAmountLabel}>Gross</Text>
                  <Text style={styles.eftAmountValue}>{formatCentsExact(req.amount)}</Text>
                </View>
                <Text style={styles.eftMinus}>−</Text>
                <View style={styles.eftAmountItem}>
                  <Text style={styles.eftAmountLabel}>Fee</Text>
                  <Text style={[styles.eftAmountValue, { color: AMBER }]}>{formatCentsExact(req.fee)}</Text>
                </View>
                <Text style={styles.eftEquals}>=</Text>
                <View style={styles.eftAmountItem}>
                  <Text style={styles.eftAmountLabel}>Net</Text>
                  <Text style={[styles.eftAmountValue, { color: GREEN }]}>{formatCentsExact(req.net_amount)}</Text>
                </View>
              </View>
              <Pressable
                style={[styles.eftProcessBtnMobile, processingRequestId === req.id && styles.payBtnDisabled]}
                disabled={processingRequestId === req.id}
                onPress={() => handleProcessEFT(req)}>
                {processingRequestId === req.id ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={styles.eftProcessBtnText}>Process EFT</Text>
                )}
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </View>
  ) : null;

  const historySection = !loading && history.length > 0 ? (
    <View style={styles.historySection}>
      <Text style={styles.sectionTitle}>Payout History</Text>
      {isDesktop ? (
        <View style={styles.desktopTable}>
          <View style={styles.tableHead}>
            <Text style={[styles.tableHeadCell, { flex: 2 }]}>Staff</Text>
            <Text style={[styles.tableHeadCell, { flex: 2 }]}>Shift</Text>
            <Text style={styles.tableHeadCell}>Date</Text>
            <Text style={styles.tableHeadCell}>Method</Text>
            <Text style={styles.tableHeadCell}>Amount</Text>
            <Text style={[styles.tableHeadCell, { width: 80 }]}>Status</Text>
          </View>
          {history.map((item, index) => (
            <Pressable
              key={item.id}
              onPress={() => setStatement({
                staffName: item.staff_name, shiftName: item.shift_name, date: formatDate(item.shift_date),
                amountCents: item.calculated_amount, breakdown: item.breakdown, paid: !!item.paid_at,
                cash: item.eft_ref === 'CASH' || (!item.paid_at && isCash(item.payout_method)),
              })}
              style={[styles.tableRow, index < history.length - 1 && styles.tableRowBorder]}>
              <Text style={[styles.tableShiftName, { flex: 2 }]}>{item.staff_name} ›</Text>
              <Text style={[styles.tableCell, { flex: 2 }]}>{item.shift_name}</Text>
              <Text style={styles.tableCell}>{formatDate(item.shift_date)}</Text>
              <Text style={styles.tableCell}>{item.paid_at ? (item.eft_ref === 'CASH' ? '💵 Cash' : '🏦 EFT') : payoutMethodLabel(item.payout_method)}</Text>
              <Text style={styles.tableTotalAmount}>{formatCents(item.calculated_amount)}</Text>
              <View style={[styles.sentBadge, { width: 78, backgroundColor: historyStatus(item).bg }]}>
                <Text style={[styles.sentText, { color: historyStatus(item).color }]}>{historyStatus(item).label}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      ) : (
        <View style={styles.historyCard}>
          {history.map((item, index) => (
            <Pressable
              key={item.id}
              onPress={() => setStatement({
                staffName: item.staff_name, shiftName: item.shift_name, date: formatDate(item.shift_date),
                amountCents: item.calculated_amount, breakdown: item.breakdown, paid: !!item.paid_at,
                cash: item.eft_ref === 'CASH' || (!item.paid_at && isCash(item.payout_method)),
              })}
              style={[
                styles.historyRow,
                index < history.length - 1 && styles.historyRowBorder,
              ]}>
              <View style={styles.historyLeft}>
                <Text style={styles.historyName}>{item.staff_name} ›</Text>
                <Text style={styles.historyShift}>
                  {item.shift_name} · {formatDate(item.shift_date)}
                </Text>
                <Text style={styles.historyMethod}>{item.paid_at ? (item.eft_ref === 'CASH' ? '💵 Cash' : '🏦 EFT') : payoutMethodLabel(item.payout_method)}</Text>
              </View>
              <View style={styles.historyRight}>
                <Text style={styles.historyAmount}>{formatCents(item.calculated_amount)}</Text>
                <View style={[styles.sentBadge, { backgroundColor: historyStatus(item).bg }]}>
                  <Text style={[styles.sentText, { color: historyStatus(item).color }]}>{historyStatus(item).label}</Text>
                </View>
              </View>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  ) : null;

  return (
    <SafeAreaView style={styles.safe}>
      {/* Toast banner */}
      {showBanner && (
        <Animated.View
          style={[styles.banner, { opacity: bannerOpacity, backgroundColor: bannerSuccess ? '#16a34a' : '#ef4444' }]}
          pointerEvents="none">
          <Text style={styles.bannerText}>{bannerMessage}</Text>
        </Animated.View>
      )}

      <PayoutStatement statement={statement} onClose={() => setStatement(null)} />

      {/* EFT confirmation modal */}
      <Modal
        visible={confirmShift !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setConfirmShift(null)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>Confirm EFT Payout</Text>
            <Text style={styles.modalShiftName}>{confirmShift?.name}</Text>
            <Text style={styles.modalShiftDate}>{confirmShift ? formatDate(confirmShift.date) : ''}</Text>

            <View style={styles.modalDivider} />

            {(confirmShift?.allocations ?? []).filter(sendsByEft).map((chip) => (
              <View key={chip.id} style={styles.modalStaffRow}>
                <Text style={styles.modalStaffName}>
                  {payoutMethodEmoji(chip.payout_method)} {chip.staff_name}
                </Text>
                <Text style={styles.modalStaffAmount}>{formatCents(chip.calculated_amount)}</Text>
              </View>
            ))}

            <View style={styles.modalDivider} />

            <View style={styles.modalTotalRow}>
              <Text style={styles.modalTotalLabel}>Total</Text>
              <Text style={styles.modalTotalAmount}>{formatCents((confirmShift?.allocations ?? []).filter(sendsByEft).reduce((t, c) => t + c.calculated_amount, 0))}</Text>
            </View>
            <Text style={styles.modalShiftDate}>
              {(confirmShift?.allocations ?? []).filter(sendsByEft).length} EFT payments. A ${(EFT_FEE_CENTS / 100).toFixed(2)} fee is taken from each one.
              {(confirmShift?.allocations ?? []).some(cashToHandOver) ? ` Cash people aren't sent anything: you hand them their cash and tap "Cash handed over".` : ''}
            </Text>

            <View style={styles.modalButtons}>
              <Pressable style={styles.modalCancelBtn} onPress={() => setConfirmShift(null)}>
                <Text style={styles.modalCancelText}>Cancel</Text>
              </Pressable>
              <Pressable style={styles.modalConfirmBtn} onPress={handleConfirmPayout}>
                <Text style={styles.modalConfirmText}>Confirm & Pay</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, isDesktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}>

        <View style={styles.header}>
          <Text style={styles.title}>Payouts</Text>
        </View>

        {pendingSection}
        {eftRequestsSection}

        {/* Corrections to paid shifts */}
        {!loading && corrLocationId && (
          <View style={styles.historySection}>
            <HouseDebtsPanel locationId={corrLocationId} refreshKey={corrRefresh} />
            <CorrectionsPanel locationId={corrLocationId} refreshKey={corrRefresh} />
            {paidShifts.length > 0 && (
              <View style={{ gap: 6 }}>
                <Text style={styles.sectionTitle}>Correct a paid shift</Text>
                <Text style={{ color: MUTED, fontSize: 13 }}>
                  Someone missed or paid the wrong amount? Open the shift, fix what was wrong and calculate. Mise works out who is owed or overpaid; nothing moves until the owner or a regional manager approves.
                </Text>
                {paidShifts.slice(0, 10).map((sh) => (
                  <Pressable
                    key={sh.id}
                    onPress={() => router.push({ pathname: '/(manager)/calculate', params: { correct: sh.id } })}
                    style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderColor: '#1f3028', borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 }}>
                    <Text style={{ color: WHITE, fontWeight: '600' }}>{sh.name} · {formatDate(sh.date)}</Text>
                    <Text style={{ color: '#4169E1', fontWeight: '700' }}>Correct ›</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        )}

        {historySection}

      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: BG,
  },

  // Toast banner
  banner: {
    position: 'absolute',
    top: 16,
    left: 20,
    right: 20,
    zIndex: 100,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
  },
  bannerText: { color: '#ffffff', fontSize: 15, fontWeight: '700' },

  // Confirmation modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  modalBox: {
    backgroundColor: CARD,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: BORDER,
    padding: 24,
    width: '100%',
    maxWidth: 400,
    gap: 4,
  },
  modalTitle: { fontSize: 13, fontWeight: '700', color: MUTED, textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 6 },
  modalShiftName: { fontSize: 22, fontWeight: '800', color: WHITE, letterSpacing: -0.3 },
  modalShiftDate: { fontSize: 13, color: MUTED, marginBottom: 4 },
  modalDivider: { height: 1, backgroundColor: BORDER, marginVertical: 12 },
  modalStaffRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 5 },
  modalStaffName: { fontSize: 14, fontWeight: '600', color: WHITE },
  modalStaffAmount: { fontSize: 14, fontWeight: '700', color: BLUE },
  modalTotalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  modalTotalLabel: { fontSize: 14, fontWeight: '700', color: MUTED },
  modalTotalAmount: { fontSize: 20, fontWeight: '800', color: BLUE },
  modalButtons: { flexDirection: 'row', gap: 12, marginTop: 20 },
  modalCancelBtn: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: BORDER,
    alignItems: 'center',
  },
  modalCancelText: { fontSize: 15, fontWeight: '700', color: MUTED },
  modalConfirmBtn: {
    flex: 2,
    paddingVertical: 14,
    borderRadius: 12,
    backgroundColor: BLUE,
    alignItems: 'center',
  },
  modalConfirmText: { fontSize: 15, fontWeight: '700', color: '#ffffff' },

  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 40,
    gap: 16,
  },
  contentDesktop: {
    paddingHorizontal: 32,
  },

  // Desktop table
  desktopTable: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: BORDER,
    overflow: 'hidden',
  },
  tableHead: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 10,
    backgroundColor: '#0e1a14',
    gap: 12,
  },
  tableHeadCell: {
    flex: 1,
    fontSize: 11,
    fontWeight: '700',
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 12,
  },
  tableRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: BORDER,
  },
  tableShiftName: {
    fontSize: 15,
    fontWeight: '700',
    color: WHITE,
  },
  tableShiftMeta: {
    fontSize: 11,
    color: MUTED,
  },
  tableCell: {
    flex: 1,
    fontSize: 13,
    color: MUTED,
  },
  tableStaffRow: {
    fontSize: 12,
    color: WHITE,
    marginBottom: 2,
  },
  tableMoreStaff: {
    fontSize: 11,
    color: MUTED,
    fontStyle: 'italic',
  },
  tableTotalAmount: {
    flex: 1,
    fontSize: 15,
    fontWeight: '800',
    color: BLUE,
  },
  tablePayBtn: {
    backgroundColor: BLUE,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },

  // Header
  header: {
    gap: 4,
  },
  title: {
    fontSize: 26,
    fontWeight: '800',
    color: WHITE,
    letterSpacing: -0.5,
  },

  // Loading
  loadingContainer: {
    paddingVertical: 60,
    alignItems: 'center',
  },

  // Empty
  emptyCard: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: BORDER,
    paddingVertical: 40,
    alignItems: 'center',
    gap: 6,
  },
  emptyText: {
    fontSize: 16,
    fontWeight: '700',
    color: WHITE,
  },
  emptySubtext: {
    fontSize: 13,
    color: MUTED,
  },

  // Pending section header
  pendingSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  readyText: {
    fontSize: 15,
    fontWeight: '700',
    color: AMBER,
  },
  shiftBadge: {
    backgroundColor: AMBER_DIM,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  shiftBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: AMBER,
  },

  // Pending Card
  pendingCard: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: AMBER_BORDER,
    padding: 18,
    gap: 16,
  },

  // Shift Info
  shiftInfo: {
    gap: 4,
  },
  shiftName: {
    fontSize: 20,
    fontWeight: '800',
    color: WHITE,
    letterSpacing: -0.3,
  },
  shiftMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  shiftMetaText: {
    fontSize: 13,
    color: MUTED,
  },
  shiftMetaDot: {
    fontSize: 13,
    color: MUTED,
  },

  // Total Amount
  totalAmount: {
    fontSize: 36,
    fontWeight: '800',
    color: BLUE,
    letterSpacing: -1,
  },

  // Staff Chips
  staffChips: {
    flexDirection: 'row',
    gap: 8,
    flexWrap: 'wrap',
  },
  chip: {
    maxWidth: '100%',
    flexWrap: 'wrap',
    backgroundColor: BLUE_DIM,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  chipEmoji: {
    fontSize: 14,
  },
  chipName: {
    fontSize: 13,
    fontWeight: '600',
    color: WHITE,
  },
  chipAmount: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '700',
    color: BLUE,
  },

  // Pay Button
  payBtn: {
    backgroundColor: BLUE,
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center',
  },
  payBtnDisabled: {
    opacity: 0.6,
  },
  payBtnText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: 0.1,
  },

  // EFT Requests Section
  eftSection: {
    gap: 12,
  },
  eftSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  eftSectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: PURPLE,
  },
  eftBadge: {
    backgroundColor: PURPLE_DIM,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: PURPLE_BORDER,
  },
  eftBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: PURPLE,
  },
  eftCard: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: PURPLE_BORDER,
    overflow: 'hidden',
  },
  eftRow: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 12,
  },
  eftRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: BORDER,
  },
  eftRowTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  eftStaffName: {
    fontSize: 16,
    fontWeight: '700',
    color: WHITE,
  },
  eftTime: {
    fontSize: 12,
    color: MUTED,
  },
  eftAmounts: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  eftAmountItem: {
    alignItems: 'center',
    gap: 2,
  },
  eftAmountLabel: {
    fontSize: 11,
    color: MUTED,
    textTransform: 'uppercase',
    fontWeight: '600',
  },
  eftAmountValue: {
    fontSize: 15,
    fontWeight: '700',
    color: WHITE,
  },
  eftMinus: {
    fontSize: 16,
    color: MUTED,
    marginTop: 14,
  },
  eftEquals: {
    fontSize: 16,
    color: MUTED,
    marginTop: 14,
  },
  eftProcessBtn: {
    backgroundColor: PURPLE,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  eftProcessBtnMobile: {
    backgroundColor: PURPLE,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  eftProcessBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#ffffff',
  },

  // History Section
  historySection: {
    gap: 12,
    marginTop: 8,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: WHITE,
    letterSpacing: -0.3,
  },
  historyCard: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: BORDER,
    overflow: 'hidden',
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
  },
  historyRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: BORDER,
  },
  historyLeft: {
    gap: 3,
    flex: 1,
  },
  historyName: {
    fontSize: 15,
    fontWeight: '700',
    color: WHITE,
  },
  historyShift: {
    fontSize: 12,
    color: MUTED,
  },
  historyMethod: {
    fontSize: 12,
    color: MUTED,
  },
  historyRight: {
    alignItems: 'flex-end',
    gap: 6,
  },
  historyAmount: {
    fontSize: 16,
    fontWeight: '700',
    color: BLUE,
  },
  sentBadge: {
    backgroundColor: GREEN_DIM,
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 20,
  },
  sentText: {
    fontSize: 11,
    fontWeight: '700',
    color: GREEN,
  },
});
