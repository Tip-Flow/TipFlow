import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  Pressable,
  View,
  SafeAreaView,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useWebFocus } from '@/hooks/useWebFocus';
import { supabase } from '@/lib/supabase';
import { activeLocationMatch } from '@/lib/activeLocation';
import { useIsDesktop } from '@/hooks/use-is-desktop';
import {
  calculateShiftSummary,
  calculateBarPots,
  splitByHours,
  splitEqually,
  TipOutRule,
  ShiftSummaryResult,
  HousePoolAllocation,
  BarPotResult,
  CrewMember,
} from '@/lib/tipCalculator';
import { DEFAULT_TIP_RULES, describeTipRule, TipRule, TipReceiver } from '@/lib/tipRules';

// ─── Palette ──────────────────────────────────────────────────────────────────
const BG = '#09100e';
const CARD = '#162019';
const BLUE = '#4169E1';
const BLUE_DIM = 'rgba(65,105,225,0.15)';
const BLUE_BORDER = 'rgba(65,105,225,0.4)';
const AMBER = '#f59e0b';
const AMBER_DIM = 'rgba(245,158,11,0.15)';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';
const RED = '#ef4444';
const GREEN = '#22c55e';

// ─── Desktop table column widths ─────────────────────────────────────────────
const COL_SALES = 80;
const COL_TIPS  = 80;
const COL_HOURS = 70;
const COL_ON    = 56;

// ─── Tip-out rules ────────────────────────────────────────────────────────────
// Set per location by the owner or regional manager (Settings → Tip Out).
// The rules in force on the shift's date are loaded with the shift.
function serverTipOutRules(rules: TipRule[]): TipOutRule[] {
  return rules
    .filter((r) => r.giver === 'servers' && r.percent > 0)
    .map((r) => ({
      role: r.receiver === 'bar' ? 'bartender' : r.receiver,
      percentage: r.percent,
      distribution: r.receiver === 'house_pool' ? 'house_pool' : 'direct',
    }));
}

const ROLE_LABELS: Record<string, string> = {
  server:    'Server',
  bartender: 'Bartender',
  runner:    'Runner',
  host:      'Host',
  kitchen:   'Kitchen',
  manager:   'Manager',
  chef:      'Chef / kitchen manager',
  support:   'Support',
  house_pool: 'House pool',
};

const ROLE_EMOJIS: Record<string, string> = {
  server:    '🍽️',
  bartender: '🍸',
  runner:    '🏃',
  host:      '🚪',
  kitchen:   '👨‍🍳',
  manager:   '🧑‍💼',
  chef:      '🧑‍🍳',
  support:   '🤝',
};

const SERVER_ROLES = new Set(['server']);
const SUPPORT_ROLES = new Set(['bartender', 'runner', 'host', 'kitchen', 'support']);
// Managers share the house pool by hours. Front-of-house managers (GM, AGM,
// MOD) also appear with the servers: when they take tables, their sales and
// tips come from the report and they tip out like a server. Back-of-house
// managers (chef, sous chef, kitchen manager) never tip out.
const MANAGER_ROLES = new Set(['manager', 'chef']);
const FOH_MANAGER = 'manager';
const listedAsServer = (role: string | undefined) => {
  const r = role?.toLowerCase() ?? '';
  return SERVER_ROLES.has(r) || r === FOH_MANAGER;
};
const listedAsSupport = (role: string | undefined) => {
  const r = role?.toLowerCase() ?? '';
  return SUPPORT_ROLES.has(r) || MANAGER_ROLES.has(r);
};

// ─── Types ────────────────────────────────────────────────────────────────────
interface ServerEntry {
  id: string;
  name: string;
  role: string;
  sales: string;
  tipsEarned: string;
  hoursWorked: string;
  included: boolean;
}

interface SupportEntry {
  id: string;
  name: string;
  role: string;
  hoursWorked: string;
  included: boolean;
  // Tips this person earned on their own account in the confirmed
  // end-of-night report (e.g. a bar pot or a host who rang in sales).
  // Paid to them as-is, on top of any tip-out or pool share.
  reportTipsCents: number;
  /** Listed here for this night only: Push has them working this role tonight. */
  tonight?: boolean;
}

// The confirmed report's tips per matched staff member, kept so Calculate
// can refuse to run if any of those tips aren't assigned to someone.
interface ReportCheck {
  totalTipsCents: number;
  lines: Array<{ staffId: string; tipsCents: number }>;
}

// A shared bar account (AM BAR, PM BAR) from the confirmed report, with
// everyone the GM said worked it.
interface BarPot {
  name: string;
  /** The account's key on the report (to change who worked it). */
  key?: string;
  staffIds: string[];
  salesCents: number;
  tipsCents: number;
  /** Cash settled on the night (Squirrel "cash due"): − the house owes the bar, + the bar owes the house. */
  cashDueCents: number | null;
  /** Part of the bar's sales paid with comps/promos: no tip-out on it. */
  compsCents: number;
}

/** One person's figures from the confirmed end-of-night report. */
interface ReportValue {
  salesCents: number;
  tipsCents: number;
  /** Squirrel "cash due" for the night: − the house owes them, + they owe the house; null if not on the report. */
  cashDueCents: number | null;
  /** Part of their sales paid with comps/promos (the location's list): no tip-out on it. */
  compsCents: number;
}

/**
 * Cash a person (or a bar) already took home on the night: their tips plus
 * the Squirrel cash due. E.g. tips $573.47 with cash due −$341.45 means
 * $232.02 was kept in cash, so only $341.45 (less tip-outs) is still owed.
 * Zero when the report has no cash-due figure.
 */
function cashKeptCents(tipsCents: number, cashDueCents: number | null): number {
  if (cashDueCents === null || !Number.isFinite(cashDueCents)) return 0;
  // Never more than their tips: cash beyond that (a positive cash due) is the
  // restaurant's sales money in the till, settled at cashout, not owed later.
  const kept = Math.min(Math.max(0, tipsCents), Math.max(0, tipsCents + cashDueCents));
  // Under $1 is the cashout's own rounding, not cash anyone kept.
  return kept < 100 ? 0 : kept;
}

type PaidBarPot = BarPotResult & {
  cashKeptCents: number; // the bar's tips it already took home in cash
  owesCents: number;     // the bar's tip-out it still owes (it had no tips left to pay it from)
  debtShares: HousePoolAllocation[]; // that tip-out, split by hours among the bar's crew
};

interface BarResult {
  pots: PaidBarPot[];
  poolCents: number;                  // the whole house pool (servers + bars)
  kitchenCents: number;               // everything tipped out to the kitchen
  kitchenShares: HousePoolAllocation[];
  toHouseCents: number;               // all bars' tip-out to the house pool
  tipOutCents: number;                // servers' bartender tip-out
  tipOutShares: HousePoolAllocation[]; // that tip-out, split by hours
}

interface ActiveShift {
  id: string;
  name: string;
  date: string;
  staffCount: number;
  /** Mise built this night when the end-of-night report was confirmed. */
  fromReport?: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function today(): string {
  return new Date().toLocaleDateString('en-CA');
}

function centsToDisplay(cents: number): string {
  return (cents / 100).toFixed(2);
}

function dollarsToCents(dollars: string): number {
  const n = parseFloat(dollars);
  return isNaN(n) ? 0 : Math.round(n * 100);
}

function formatDate(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}

// A–Z by name, ignoring capitals and accents.
function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

// One person's hours from Push for a night. push_key is how a link to a Mise
// staff member is remembered ('id:<Push id>' or 'name:<name>').
type PushEntry = {
  staff_member_id: string | null; hours: number; employee_name?: string; push_key?: string;
  // Where the hours came from: punches, a salaried person's schedule, or the
  // schedule because there was no punch (held for approval).
  hours_source?: 'punches' | 'schedule' | 'no_punch';
  // The role they worked tonight by Push's position (e.g. 'bartender', 'manager').
  night_role?: string | null;
};

// Hours worth a second look before payout: a stray punch or a missed clock-out.
const ODD_HOURS_MIN = 0.5;
const ODD_HOURS_MAX = 12;
function isOddHours(h: number): boolean {
  return h > 0 && (h < ODD_HOURS_MIN || h > ODD_HOURS_MAX);
}

// Push people with hours this night who aren't linked to anyone in Mise.
function unlinkedPushEntries(
  cache: PushEntry[] | null,
  cacheDate: string | null,
  targetDate: string,
  staffList: Array<{ id: string; name: string }>,
): PushEntry[] {
  if (!cache || cacheDate !== targetDate) return [];
  const names = new Set(staffList.map((s) => normalizeName(s.name)));
  return cache.filter((e) =>
    e.hours > 0 && !e.staff_member_id && !(e.employee_name && names.has(normalizeName(e.employee_name))));
}

// Builds a staff_member_id → hours map from the Push labour cache, but only
// when the cache's date matches the target date (the date of the shift being
// worked on — not necessarily today, since managers can load past shifts).
function computePushHoursMap(
  cache: PushEntry[] | null,
  cacheDate: string | null,
  targetDate: string,
  staffList: Array<{ id: string; name: string }>,
): { hoursMap: Record<string, number>; totalHours: number } {
  const hoursMap: Record<string, number> = {};
  let totalHours = 0;
  if (cacheDate !== targetDate || !Array.isArray(cache) || cache.length === 0) {
    return { hoursMap, totalHours };
  }
  const nameToId = new Map<string, string>();
  for (const s of staffList) {
    nameToId.set(normalizeName(s.name), s.id);
  }
  for (const entry of cache) {
    let staffId = entry.staff_member_id ?? null;
    if (!staffId && entry.employee_name) {
      staffId = nameToId.get(normalizeName(entry.employee_name)) ?? null;
    }
    if (staffId && entry.hours > 0) {
      hoursMap[staffId] = entry.hours;
      totalHours += entry.hours;
    }
  }
  return { hoursMap, totalHours };
}

interface SquirrelSalesCacheEntry {
  serverName: string;
  staffMemberId: string | null;
  totalSales: number;
  checkCount: number;
}

// Builds a staff_member_id → sales (dollars) map from the Squirrel sales
// cache, gated on the cache's date matching the target date (the shift's own
// date). staff_member_id matching already happened server-side in
// sync-squirrel-sales, so no name re-matching is needed here.
function computeSquirrelSalesMap(
  cache: SquirrelSalesCacheEntry[] | null,
  cacheDate: string | null,
  targetDate: string,
): { salesMap: Record<string, number>; totalSales: number } {
  const salesMap: Record<string, number> = {};
  let totalSales = 0;
  if (cacheDate !== targetDate || !Array.isArray(cache) || cache.length === 0) {
    return { salesMap, totalSales };
  }
  for (const entry of cache) {
    if (entry.staffMemberId && entry.totalSales > 0) {
      salesMap[entry.staffMemberId] = entry.totalSales;
      totalSales += entry.totalSales;
    }
  }
  return { salesMap, totalSales };
}

// ─── Component ────────────────────────────────────────────────────────────────
type PopupButton = { text?: string; onPress?: () => void; style?: 'default' | 'cancel' | 'destructive' };

// Alert.alert is skipped by browsers, so on web use the browser's own pop-ups.
const showAlertFn = (title: string, message?: string, buttons?: PopupButton[]) => showAlert(title, message, buttons);
function showAlert(title: string, message?: string, buttons?: PopupButton[]) {
  if (Platform.OS !== 'web') {
    Alert.alert(title, message, buttons);
    return;
  }
  const text = message ? `${title}\n\n${message}` : title;
  if (!buttons || buttons.length <= 1) {
    window.alert(text);
    buttons?.[0]?.onPress?.();
    return;
  }
  const cancel = buttons.find((b) => b.style === 'cancel');
  const action = buttons.find((b) => b.style !== 'cancel') ?? buttons[buttons.length - 1];
  if (window.confirm(text)) action?.onPress?.();
  else cancel?.onPress?.();
}

export default function CalculateScreen() {
  const isDesktop = useIsDesktop();
  const scrollRef = useRef<ScrollView>(null);
  const successOpacity = useRef(new Animated.Value(0)).current;
  const [showBanner, setShowBanner] = useState(false);
  const pushBannerOpacity = useRef(new Animated.Value(0)).current;
  const [showPushBanner, setShowPushBanner] = useState(false);
  const [pushBannerMsg, setPushBannerMsg] = useState('');

  function triggerSuccessBanner() {
    setShowBanner(true);
    setAutoNote(null); // the night is saved; its "check the results" note no longer applies
    successOpacity.setValue(1);
    Animated.sequence([
      Animated.delay(2500),
      Animated.timing(successOpacity, { toValue: 0, duration: 500, useNativeDriver: true }),
    ]).start(() => setShowBanner(false));
  }

  function triggerPushBanner(msg: string) {
    setPushBannerMsg(msg);
    setShowPushBanner(true);
    pushBannerOpacity.setValue(1);
    Animated.sequence([
      Animated.delay(3000),
      Animated.timing(pushBannerOpacity, { toValue: 0, duration: 500, useNativeDriver: true }),
    ]).start(() => setShowPushBanner(false));
  }

  // ── Main form state ───────────────────────────────────────────────────────
  const [shiftName, setShiftName] = useState('');
  const [shiftDate, setShiftDate] = useState(today());
  const [servers, setServers] = useState<ServerEntry[]>([]);
  const [supportStaff, setSupportStaff] = useState<SupportEntry[]>([]);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [loadingStaff, setLoadingStaff] = useState(true);
  const [summary, setSummary] = useState<ShiftSummaryResult | null>(null);
  const [housePoolAllocations, setHousePoolAllocations] = useState<HousePoolAllocation[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [reportCheck, setReportCheck] = useState<ReportCheck | null>(null);
  // The confirmed report's figures per person, to spot anything typed over.
  const [reportValues, setReportValues] = useState<Record<string, ReportValue>>({});
  // Part of a server's sales paid with comps/promos: nobody tips out on it.
  const serverComps = (staffId: string): number => reportValues[staffId]?.compsCents ?? 0;
  // Cash a server already took home on the night (from the report's cash due).
  const serverCashKept = (staffId: string): number => {
    const rv = reportValues[staffId];
    return rv ? cashKeptCents(rv.tipsCents, rv.cashDueCents) : 0;
  };
  // Changes made by hand: held for the owner/regional manager's approval.
  const [approvalFlags, setApprovalFlags] = useState<Record<string, { name: string; changes: string[] }> | null>(null);
  const [approvalReason, setApprovalReason] = useState('');
  // People Push or the report says worked, but who were switched off.
  const [switchedOff, setSwitchedOff] = useState<Array<{ id: string; name: string; why: string }>>([]);
  // Every staff member at the location (any role), for bar crews.
  const [directory, setDirectory] = useState<Array<{ id: string; name: string; role: string }>>([]);
  const [barPots, setBarPots] = useState<BarPot[]>([]);
  const [tipRules, setTipRules] = useState<TipRule[]>(DEFAULT_TIP_RULES);
  const [rulesInfo, setRulesInfo] = useState('Default rules (not set yet)');
  const [barHours, setBarHours] = useState<Record<string, string>>({});
  // Which bartender's "Swap" list is open, and the loaded night's report id.
  const [swapFor, setSwapFor] = useState<{ pot: string; id: string } | null>(null);
  const [barBusy, setBarBusy] = useState(false);
  const [nightReportId, setNightReportId] = useState<string | null>(null);
  const [barResult, setBarResult] = useState<BarResult | null>(null);

  // Push labour hours cache: staff_member_id → hours (pre-filled from Push sync)
  const [pushHours, setPushHours] = useState<Record<string, number>>({});
  // Track which fields were pre-filled by Push (to show badge)
  const [pushFilledIds, setPushFilledIds] = useState<Set<string>>(new Set());
  // Raw Push cache + its date, kept around so we can re-match hours against
  // whatever shift date the manager loads (not just today's date)
  const [pushCache, setPushCache] = useState<PushEntry[] | null>(null);
  const [pushCacheDate, setPushCacheDate] = useState<string | null>(null);
  // Staff id -> where tonight's hours came from (see PushEntry.hours_source).
  const hoursSourceOf = (staffId: string): PushEntry['hours_source'] => {
    if (!pushCache || pushCacheDate !== shiftDate) return undefined;
    return pushCache.find((e) => e.staff_member_id === staffId)?.hours_source;
  };
  const hoursTag = (staffId: string): string => {
    const src = hoursSourceOf(staffId);
    return src === 'schedule' ? 'Schedule' : src === 'no_punch' ? 'Schedule · no punch' : 'Push';
  };
  // Push hours for the loaded shift's date (kept per night by the nightly sync).
  const [pushInfo, setPushInfo] = useState<{ date: string; count: number; totalHours: number; syncedAt: string | null } | null>(null);
  const [refreshingPush, setRefreshingPush] = useState(false);
  // Why sales & tips did or didn't load: no report, one waiting, or loaded.
  const [reportStatus, setReportStatus] = useState<'none' | 'waiting' | 'loaded' | 'error' | null>(null);
  // Linking a Push person to a Mise staff member.
  const [linkTarget, setLinkTarget] = useState<PushEntry | null>(null);
  const [linkSearch, setLinkSearch] = useState('');
  const [linking, setLinking] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const router = useRouter();
  // Correcting a shift that's already paid (opened from Payouts).
  const params = useLocalSearchParams<{ correct?: string }>();
  const [correction, setCorrection] = useState<{ id: string; name: string; date: string } | null>(null);
  const [correctionReason, setCorrectionReason] = useState('');
  const correctionLoadingRef = useRef<string | null>(null);
  const [loadingShift, setLoadingShift] = useState(false);
  const loadSeqRef = useRef(0);
  // After a night with a confirmed report loads, Mise calculates it straight
  // away so the GM only has to review. autoNote says what (if anything) needs a look.
  const autoCalcRef = useRef(false);
  // On the report with sales but $0 tips (e.g. a manager who rang in an
  // order): no tips, so no tip-out. Left switched off; the GM can switch on.
  const [zeroTipOff, setZeroTipOff] = useState<Array<{ id: string; name: string }>>([]);
  const [autoNote, setAutoNote] = useState<{ ok: boolean; text: string } | null>(null);
  // Finding people: search by name, and show only who worked this shift.
  const [staffSearch, setStaffSearch] = useState('');
  const [onlyWorked, setOnlyWorked] = useState(true);

  // Squirrel POS sales cache — same "raw cache + date" pattern as Push, so
  // handleLoadShift can re-match against whatever date a loaded shift is on.
  const [squirrelSalesCache, setSquirrelSalesCache] = useState<SquirrelSalesCacheEntry[] | null>(null);
  const [squirrelSalesCacheDate, setSquirrelSalesCacheDate] = useState<string | null>(null);
  // Track which server sales fields were auto-filled from Squirrel (to show badge)
  const [squirrelFilledIds, setSquirrelFilledIds] = useState<Set<string>>(new Set());

  // ── Active (pending) shifts ───────────────────────────────────────────────
  const [activeShifts, setActiveShifts] = useState<ActiveShift[]>([]);
  const [loadingActive, setLoadingActive] = useState(false);
  // When a pending shift is loaded into the form, this is its ID
  const [activeShiftId, setActiveShiftId] = useState<string | null>(null);

  // ── New Shift modal state ─────────────────────────────────────────────────
  const [modalVisible, setModalVisible] = useState(false);
  const [newShiftName, setNewShiftName] = useState('');
  const [newShiftDate, setNewShiftDate] = useState(today());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [modalSales, setModalSales] = useState<Record<string, string>>({});
  const [creatingShift, setCreatingShift] = useState(false);

  // ── All staff for the modal ───────────────────────────────────────────────
  const allStaff = [...servers, ...supportStaff];

  // ── Fetch staff + location on mount ──────────────────────────────────────
  useEffect(() => {
    async function fetchStaff() {
      setLoadingStaff(true);
      try {
        const { data: locData } = await supabase
          .from('locations')
          .select('id, push_labour_cache, push_labour_cache_date, squirrel_sales_cache, squirrel_sales_cache_date')
          .match(activeLocationMatch())
          .order('created_at', { ascending: true })
          .limit(1)
          .single();
        if (!locData) return;
        setLocationId(locData.id);
        setSquirrelSalesCache((locData.squirrel_sales_cache as SquirrelSalesCacheEntry[] | null) ?? null);
        setSquirrelSalesCacheDate(locData.squirrel_sales_cache_date ?? null);

        // Fetch staff first — needed for name-based cache matching
        const { data: staffData, error } = await supabase
          .from('staff_members')
          .select('id, name, role, location_id')
          .eq('location_id', locData.id)
          .order('name');
        if (error) throw error;

        const all = (staffData ?? []).slice().sort(byName);
        setDirectory(all.map((s) => ({ id: s.id, name: s.name, role: s.role?.toLowerCase() ?? '' })));

        // Process Push labour cache and build hoursMap keyed by staff_member_id.
        // Pre-fill against the currently loaded shift date (today, since no
        // pending shift has been loaded yet at mount) — not just "today" —
        // so a later shift load can re-match against its own date.
        const todayStr = today();
        const cacheDate = locData.push_labour_cache_date ?? null;
        const cache = locData.push_labour_cache as PushEntry[] | null;
        setPushCache(cache);
        setPushCacheDate(cacheDate);

        console.log('[Calculate] push_labour_cache_date:', cacheDate, '| todayStr:', todayStr);
        console.log('[Calculate] push_labour_cache full content:', JSON.stringify(cache));

        const { hoursMap, totalHours } = computePushHoursMap(cache, cacheDate, todayStr, all);
        const staffCount = Object.keys(hoursMap).length;
        console.log('[Calculate] hoursMap after matching:', JSON.stringify(hoursMap));
        setPushHours(hoursMap);
        if (staffCount > 0) {
          const roundedHours = Math.round(totalHours * 10) / 10;
          triggerPushBanner(`Labour loaded for ${formatDate(todayStr)} — ${staffCount} staff, ${roundedHours}h`);
        } else {
          console.log('[Calculate] no Push cache for today — cacheDate:', cacheDate, '| cache length:', Array.isArray(cache) ? cache.length : 'not array');
        }

        // Initialize servers and support staff — pre-fill hours inline so there
        // is no race between setPushHours and setServers across separate renders
        const filledIds = new Set<string>();

        setServers(
          all
            .filter((s) => listedAsServer(s.role))
            .map((s) => {
              const hrs = hoursMap[s.id];
              if (hrs !== undefined) filledIds.add(s.id);
              return {
                id: s.id,
                name: s.name,
                role: s.role?.toLowerCase() ?? 'server',
                sales: '',
                tipsEarned: '',
                hoursWorked: hrs !== undefined ? String(hrs) : '',
                // A manager is only on as a server when they took tables.
                included: s.role?.toLowerCase() !== FOH_MANAGER,
              };
            }),
        );
        setSupportStaff(
          all
            .filter((s) => listedAsSupport(s.role))
            .map((s) => {
              const hrs = hoursMap[s.id];
              if (hrs !== undefined) filledIds.add(s.id);
              return {
                id: s.id,
                name: s.name,
                role: s.role?.toLowerCase() ?? 'runner',
                hoursWorked: hrs !== undefined ? String(hrs) : '',
                included: true,
                reportTipsCents: 0,
              };
            }),
        );

        if (filledIds.size > 0) {
          setPushFilledIds(filledIds);
          console.log('[Calculate] pre-filled hours from Push for', filledIds.size, 'staff:', Array.from(filledIds).join(', '));
        }
      } catch (err) {
        console.error('Failed to load staff:', err);
      } finally {
        setLoadingStaff(false);
      }
    }
    fetchStaff();
  }, []);

  // ── Fetch active (pending) shifts when location is known ──────────────────
  const fetchActiveShifts = useCallback(async (locId: string) => {
    setLoadingActive(true);
    try {
      const { data } = await supabase
        .from('shifts')
        .select('id, name, date, pos_source, tip_allocations(id)')
        .eq('location_id', locId)
        .eq('status', 'active')
        .order('date', { ascending: false });

      setActiveShifts(
        (data ?? []).map((s: any) => ({
          id: s.id,
          name: s.name,
          date: s.date,
          staffCount: (s.tip_allocations ?? []).length,
          fromReport: s.pos_source === 'report',
        })),
      );
    } catch (err) {
      console.error('Failed to fetch active shifts:', err);
    } finally {
      setLoadingActive(false);
    }
  }, []);

  useEffect(() => {
    if (locationId) fetchActiveShifts(locationId);
  }, [locationId, fetchActiveShifts]);

  // Runs once the loaded night's figures are on the page (see handleLoadShift).
  useEffect(() => {
    if (loadingShift || !autoCalcRef.current) return;
    autoCalcRef.current = false;
    const leftOff = zeroTipOff.length
      ? ` Left off with $0 tips (no tip-out): ${zeroTipOff.map((z) => z.name).join(', ')}. Switch them on below if they should be included.`
      : '';
    setAutoNote({ ok: true, text: `Mise filled in this night from the end-of-night report and Push and calculated it. Check the results below, then Save & Pay Out.${leftOff}` });
    handleCalculate(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingShift, servers, supportStaff, barPots, barHours, reportCheck]);

  // Opened with ?correct=<shift id>: load that paid shift to correct it.
  useEffect(() => {
    const id = typeof params.correct === 'string' ? params.correct : '';
    if (!id || !locationId || loadingStaff) return;
    if (correction?.id === id || correctionLoadingRef.current === id) return;
    correctionLoadingRef.current = id;
    (async () => {
      const { data: sh, error } = await supabase
        .from('shifts')
        .select('id, name, date, status, location_id, corrects_shift_id')
        .eq('id', id)
        .maybeSingle();
      if (error || !sh || sh.location_id !== locationId) {
        showAlert('Shift not found', 'That shift is not at this location.');
        correctionLoadingRef.current = null;
        return;
      }
      if (sh.status !== 'paid' || sh.corrects_shift_id) {
        showAlert('Can\'t correct this shift', sh.corrects_shift_id ? 'This is already a correction. Correct the original shift instead.' : 'Only a fully paid shift can be corrected.');
        correctionLoadingRef.current = null;
        return;
      }
      setCorrection({ id: sh.id, name: sh.name, date: sh.date });
      setCorrectionReason('');
      await handleLoadShift({ id: sh.id, name: sh.name, date: sh.date, staffCount: 0 });
      correctionLoadingRef.current = null;
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.correct, locationId, loadingStaff]);

  // Leave correction mode and clear the form.
  function exitCorrection() {
    setCorrection(null);
    setCorrectionReason('');
    setShiftName('');
    setShiftDate(today());
    setActiveShiftId(null);
    setSummary(null);
    setHousePoolAllocations(null);
    setBarResult(null);
    setBarPots([]); setSwapFor(null);
    setBarHours({});
    setServers((prev) => prev.map((s) => ({ ...s, sales: '', tipsEarned: '', hoursWorked: '', included: true })));
    setSupportStaff((prev) => prev.map((s) => ({ ...s, hoursWorked: '', included: true, reportTipsCents: 0 })));
    setReportCheck(null);
    setReportValues({});
    router.replace('/(manager)/calculate');
  }

  // Refresh pending shifts whenever the tab regains focus (another device may have added/removed shifts)
  useFocusEffect(
    useCallback(() => {
      if (locationId) fetchActiveShifts(locationId);
    }, [locationId, fetchActiveShifts])
  );
  useWebFocus(useCallback(() => { if (locationId) fetchActiveShifts(locationId); }, [locationId, fetchActiveShifts]));

  // Back on Calculate (e.g. after confirming the report in Daily Report):
  // if tonight's sales & tips weren't loaded yet, check the report again.
  const autoReportRef = useRef<() => void>(() => {});
  autoReportRef.current = () => {
    if (activeShiftId && reportStatus !== 'loaded') void refreshReport({ quiet: true });
  };
  useFocusEffect(useCallback(() => { autoReportRef.current(); }, []));
  useWebFocus(useCallback(() => { autoReportRef.current(); }, []));

  // ── Update helpers ────────────────────────────────────────────────────────
  function updateServer(
    id: string,
    field: keyof Pick<ServerEntry, 'sales' | 'tipsEarned' | 'hoursWorked'>,
    value: string,
  ) {
    if (/^\d*(\.\d{0,2})?$/.test(value)) {
      setServers((prev) => prev.map((s) => (s.id === id ? { ...s, [field]: value } : s)));
      setSummary(null);
      // Clear Push badge if user manually edits the hours
      if (field === 'hoursWorked') {
        setPushFilledIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
      }
      // Clear Squirrel badge if user manually edits the sales
      if (field === 'sales') {
        setSquirrelFilledIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
      }
    }
  }

  function toggleServer(id: string) {
    setServers((prev) => prev.map((s) => (s.id === id ? { ...s, included: !s.included } : s)));
    setSummary(null);
  }

  function updateSupportHours(id: string, value: string) {
    if (/^\d{0,2}(\.\d{0,2})?$/.test(value)) {
      setSupportStaff((prev) =>
        prev.map((s) => (s.id === id ? { ...s, hoursWorked: value } : s)),
      );
      setSummary(null);
      setPushFilledIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }

  function toggleSupport(id: string) {
    setSupportStaff((prev) =>
      prev.map((s) => (s.id === id ? { ...s, included: !s.included } : s)),
    );
    setSummary(null);
  }

  function updateBarHours(id: string, value: string) {
    if (/^\d{0,2}(\.\d{0,2})?$/.test(value)) {
      setBarHours((prev) => ({ ...prev, [id]: value }));
      setSummary(null);
      setPushFilledIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }

  // ── Bar crew: everyone on a bar tonight, plus any bartender switched on ──
  const barCrewIds = new Set(barPots.flatMap((p) => p.staffIds));
  function barCrew(): CrewMember[] {
    const crew = new Map<string, CrewMember>();
    for (const id of barCrewIds) {
      const person = directory.find((d) => d.id === id);
      crew.set(id, { staffId: id, name: person?.name ?? 'Unknown', hours: parseFloat(barHours[id] ?? '') || 0 });
    }
    for (const s of supportStaff) {
      if (s.included && s.role === 'bartender' && !crew.has(s.id)) {
        crew.set(s.id, { staffId: s.id, name: s.name, hours: parseFloat(s.hoursWorked) || 0 });
      }
    }
    return [...crew.values()];
  }

  // ── Push's record of this night, for the "needs a look" flags ──────────────
  const pushLoadedForNight = !!pushCache && pushCacheDate === shiftDate;
  const inPushTonight = (id: string) =>
    pushLoadedForNight && (pushCache ?? []).some((e) => e.staff_member_id === id && e.hours > 0);
  // On a bar, but Push has no punch and no shift for them this night.
  const barNotInPush = pushLoadedForNight ? [...barCrewIds].filter((id) => !inPushTonight(id)) : [];
  // A manager who also took tables: Push has one block of hours for both jobs.
  const doubleDuty = servers.filter((s) => {
    const rv = reportValues[s.id];
    return s.included && s.role === FOH_MANAGER && !!rv && (rv.salesCents > 0 || rv.tipsCents > 0) && (pushHours[s.id] ?? 0) > 0;
  });
  const nameOf = (id: string) => directory.find((d) => d.id === id)?.name ?? 'Unknown';
  // Worked as bartender tonight in Push, but on no bar and not counted as one.
  const bartendersOffBar = pushLoadedForNight
    ? (pushCache ?? [])
      .filter((e) => e.night_role === 'bartender' && !!e.staff_member_id && e.hours > 0)
      .map((e) => ({ id: e.staff_member_id as string, hours: e.hours }))
      .filter(({ id }) => !barCrewIds.has(id)
        && !supportStaff.some((x) => x.id === id && x.included && x.role === 'bartender')
        && !servers.some((x) => x.id === id && x.included && (reportValues[id]?.tipsCents ?? 0) > 0))
    : [];
  // People Push has hours for tonight who could have worked the bar instead.
  const swapOptions = swapFor && pushLoadedForNight
    ? (pushCache ?? [])
      .filter((e) => !!e.staff_member_id && e.hours > 0 && !barCrewIds.has(e.staff_member_id)
        && !servers.some((s) => s.id === e.staff_member_id && s.included && (reportValues[s.id]?.tipsCents ?? 0) > 0))
      .map((e) => {
        const d = directory.find((x) => x.id === e.staff_member_id);
        return {
          id: e.staff_member_id as string, name: d?.name ?? e.employee_name ?? 'Unknown',
          role: e.night_role === 'bartender' ? 'bartender tonight' : (d?.role ?? ''), hours: e.hours,
        };
      })
      .sort((a, b) => Number(b.role.startsWith('bartender')) - Number(a.role.startsWith('bartender'))
        || Number(b.role === 'bartender tonight') - Number(a.role === 'bartender tonight') || a.name.localeCompare(b.name))
    : [];

  // Swap or remove someone on a bar. Saved to the night's report too, so the
  // change sticks when the night is loaded again.
  async function changeBarCrew(potName: string, removeId: string | null, addId: string | null) {
    const pot = barPots.find((p) => p.name === potName);
    if (!pot) return;
    const ids = pot.staffIds.filter((x) => x !== removeId).concat(addId && !pot.staffIds.includes(addId) ? [addId] : []);
    if (ids.length === 0) {
      showAlert('A bar needs someone', `Swap ${removeId ? nameOf(removeId) : 'them'} for whoever worked ${potName}, or type their hours.`);
      return;
    }
    if (nightReportId && pot.key) {
      setBarBusy(true);
      try {
        const { error } = await supabase.functions.invoke('review-pos-report', {
          body: { action: 'bar_staff', report_id: nightReportId, pos_employee_key: pot.key, staff_member_ids: ids, from_calculate: true },
        });
        if (error) throw error;
      } catch (e) {
        console.warn('[Calculate] bar crew change failed:', e instanceof Error ? e.message : String(e));
        showAlert('Could not change the bar', 'Try again in a minute.');
        return;
      } finally {
        setBarBusy(false);
      }
    }
    setBarPots((prev) => prev.map((p) => (p.name === potName ? { ...p, staffIds: ids } : p)));
    // Whoever came off the bar didn't work tonight: switch them off, or they'd
    // drop into Support Staff still counted as a bartender with no hours.
    if (removeId && !barPots.some((p) => p.name !== potName && p.staffIds.includes(removeId))) {
      setSupportStaff((prev) => prev.map((x) => (x.id === removeId ? { ...x, included: false } : x)));
    }
    if (addId) {
      const h = pushHours[addId];
      setBarHours((prev) => ({ ...prev, [addId]: h !== undefined ? String(h) : '' }));
      if (h !== undefined) setPushFilledIds((prev) => new Set(prev).add(addId));
    }
    setSwapFor(null);
    setSummary(null);
    setAutoNote(null);
  }

  // ── New Shift modal helpers ───────────────────────────────────────────────
  function openNewShiftModal() {
    setNewShiftName('');
    setNewShiftDate(today());
    setSelectedIds(new Set());
    setModalSales({});
    setModalVisible(true);
  }

  function toggleStaffSelection(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function updateModalSales(id: string, value: string) {
    if (/^\d*(\.\d{0,2})?$/.test(value)) {
      setModalSales((prev) => ({ ...prev, [id]: value }));
    }
  }

  async function handleCreateShift() {
    if (!newShiftName.trim()) {
      showAlert('Missing shift name', 'Give tonight\'s shift a name.');
      return;
    }
    if (selectedIds.size === 0) {
      showAlert('No staff selected', 'Select at least one staff member for this shift.');
      return;
    }
    if (!locationId) return;

    setSaving(true);
    try {
      const { data: shiftData, error: shiftError } = await supabase
        .from('shifts')
        .insert({
          location_id: locationId,
          date: newShiftDate,
          name: newShiftName.trim(),
          total_tips: 0,
          total_sales: 0,
          status: 'active',
          pos_source: 'manual',
        })
        .select('id')
        .single();
      if (shiftError) throw shiftError;

      const stubs = allStaff
        .filter((s) => selectedIds.has(s.id))
        .map((s) => ({
          shift_id: shiftData.id,
          staff_id: s.id,
          hours_worked: 0,
          role_weight: SERVER_ROLES.has(s.role) ? 1.0 : 0,
          server_sales: SERVER_ROLES.has(s.role)
            ? dollarsToCents(modalSales[s.id] ?? '0')
            : 0,
          calculated_amount: 0,
        }));

      const { error: allocError } = await supabase.from('tip_allocations').insert(stubs);
      if (allocError) throw allocError;

      setShiftName(newShiftName.trim());
      setShiftDate(newShiftDate);
      setActiveShiftId(shiftData.id);
      setSummary(null);
      setHousePoolAllocations(null);

      setServers((prev) =>
        prev.map((s) => ({
          ...s,
          included: selectedIds.has(s.id),
          sales: SERVER_ROLES.has(s.role) ? (modalSales[s.id] ?? '') : s.sales,
          tipsEarned: '',
          hoursWorked: '',
        })),
      );
      setSupportStaff((prev) =>
        prev.map((s) => ({
          ...s,
          included: selectedIds.has(s.id),
          hoursWorked: '',
          reportTipsCents: 0,
        })),
      );
      setReportCheck(null);
      setReportValues({});
      setBarPots([]); setSwapFor(null);
      setBarHours({});
      setBarResult(null);

      // Pre-fill hours from the Push labour cache if it matches this new shift's date
      console.log('[Calculate] new shift created — checking Push cache for date:', newShiftDate);
      const { hoursMap, totalHours } = computePushHoursMap(pushCache, pushCacheDate, newShiftDate, allStaff);
      const staffCount = Object.keys(hoursMap).length;
      if (staffCount > 0) {
        setPushHours(hoursMap);
        const filledIds = new Set<string>();
        setServers((prev) =>
          prev.map((s) => {
            const hrs = hoursMap[s.id];
            if (hrs === undefined) return s;
            filledIds.add(s.id);
            return { ...s, hoursWorked: String(hrs) };
          }),
        );
        setSupportStaff((prev) =>
          prev.map((s) => {
            const hrs = hoursMap[s.id];
            if (hrs === undefined) return s;
            filledIds.add(s.id);
            return { ...s, hoursWorked: String(hrs) };
          }),
        );
        setPushFilledIds(filledIds);
        const roundedHours = Math.round(totalHours * 10) / 10;
        triggerPushBanner(`Labour loaded for ${formatDate(newShiftDate)} — ${staffCount} staff, ${roundedHours}h`);
      }

      setModalVisible(false);
      fetchActiveShifts(locationId);

      // Load the new shift straight away, so the confirmed end-of-night
      // report (if there is one for this date) fills in without a second click.
      await handleLoadShift({
        id: shiftData.id,
        name: newShiftName.trim(),
        date: newShiftDate,
        staffCount: stubs.length,
      });
    } catch (err: unknown) {
      showAlert('Failed to create shift', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  // ── Push hours for a date: what's kept, or ask Push now (refresh) ─────────
  // Returns the employees, or null when nothing is kept for that date yet.
  async function fetchPushHours(date: string, mode: 'read' | 'refresh') {
    if (!locationId) return null;
    try {
      const { data, error } = await supabase.functions.invoke('sync-push-labour', {
        body: { location_id: locationId, date, mode },
      });
      if (error) throw error;
      if (!data?.stored) return null;
      const employees = (data.employees ?? []) as PushEntry[];
      setPushCache(employees);
      setPushCacheDate(date);
      setPushInfo({ date, count: employees.length, totalHours: Number(data.totalHours ?? 0), syncedAt: data.synced_at ?? null });
      return employees;
    } catch (err) {
      console.warn('[Calculate] Push hours', mode, 'failed:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  // Put Push hours into the form. Returns the night's total hours.
  function fillHoursFrom(employees: PushEntry[]): number {
    const { hoursMap, totalHours } = computePushHoursMap(employees, shiftDate, shiftDate, directory.length ? directory : allStaff);
    setPushHours(hoursMap);
    const hrs = (id: string) => (hoursMap[id] !== undefined ? String(hoursMap[id]) : '');
    setServers((prev) => prev.map((s) => ({ ...s, hoursWorked: hrs(s.id) })));
    setSupportStaff((prev) => prev.map((s) => ({ ...s, hoursWorked: hrs(s.id) })));
    setBarHours((prev) => {
      const next: Record<string, string> = {};
      for (const id of Object.keys(prev).concat(barPots.flatMap((p) => p.staffIds))) next[id] = hrs(id);
      return next;
    });
    setPushFilledIds(new Set(Object.keys(hoursMap)));
    setSummary(null);
    return totalHours;
  }

  // The confirmed end-of-night report for a date: sales & tips per matched
  // staff member, and the bar pots. Also sets the report status line.
  async function fetchReportFor(date: string): Promise<{ reportMap: Record<string, ReportValue>; pots: BarPot[]; ok: boolean }> {
    const reportMap: Record<string, ReportValue> = {};
    let pots: BarPot[] = [];
    if (!locationId) return { reportMap, pots, ok: false };
    try {
      const { data: rep, error: repInvokeErr } = await supabase.functions.invoke('get-pos-report-lines', {
        body: { location_id: locationId, date },
      });
      if (repInvokeErr) throw repInvokeErr;
      const st = rep?.report_status;
      setReportStatus(st === 'loaded' || st === 'waiting' || st === 'none' ? st : (rep?.report_id ? 'loaded' : 'none'));
      setNightReportId(typeof rep?.report_id === 'string' ? rep.report_id : null);
      const lines = (rep?.lines ?? []) as Array<{
        staff_member_id: string;
        net_sales_cents: number;
        card_tips_cents: number;
        cash_tips_cents: number;
        cash_due_cents?: number | null;
        comps_cents?: number | null;
      }>;
      for (const l of lines) {
        // A person can have more than one account on a report: add them up.
        const prev = reportMap[l.staff_member_id] ?? { salesCents: 0, tipsCents: 0, cashDueCents: null, compsCents: 0 };
        const due = typeof l.cash_due_cents === 'number' ? l.cash_due_cents : null;
        reportMap[l.staff_member_id] = {
          salesCents: prev.salesCents + (l.net_sales_cents ?? 0),
          tipsCents: prev.tipsCents + (l.card_tips_cents ?? 0) + (l.cash_tips_cents ?? 0),
          cashDueCents: due === null ? prev.cashDueCents : (prev.cashDueCents ?? 0) + due,
          compsCents: prev.compsCents + Math.max(0, Number(l.comps_cents ?? 0) || 0),
        };
      }
      pots = ((rep?.bar_pots ?? []) as Array<{
        name: string; key?: string; staff_ids: string[]; net_sales_cents: number; tips_cents: number; cash_due_cents?: number | null; comps_cents?: number | null;
      }>).map((p) => ({
        name: p.name,
        key: p.key,
        staffIds: p.staff_ids ?? [],
        salesCents: p.net_sales_cents ?? 0,
        tipsCents: p.tips_cents ?? 0,
        cashDueCents: typeof p.cash_due_cents === 'number' ? p.cash_due_cents : null,
        compsCents: Math.max(0, Number(p.comps_cents ?? 0) || 0),
      }));
      return { reportMap, pots, ok: true };
    } catch (repErr) {
      setReportStatus('error');
      console.warn('[Calculate] could not load end-of-night report:', repErr instanceof Error ? repErr.message : String(repErr));
      return { reportMap, pots, ok: false };
    }
  }

  // Refresh the report: reload the confirmed end-of-night report for this
  // shift's date (e.g. after the GM uploads or confirms it in Daily Report)
  // and fill sales & tips from it.
  async function refreshReport(opts: { quiet?: boolean } = {}): Promise<number> {
    if (!activeShiftId) return 0;
    const { reportMap, pots, ok } = await fetchReportFor(shiftDate);
    if (!ok) {
      if (!opts.quiet) showAlert('Report not loaded', 'Mise could not check the report for this date. Try again in a minute.');
      return 0;
    }
    setReportValues(reportMap);
    const reportLines = Object.entries(reportMap).map(([staffId, r]) => ({ staffId, tipsCents: r.tipsCents }));
    setReportCheck(
      reportLines.length > 0
        ? { totalTipsCents: reportLines.reduce((sum, l) => sum + l.tipsCents, 0), lines: reportLines }
        : null,
    );
    const crewIds = new Set(pots.flatMap((p) => p.staffIds));
    setBarPots(pots);
    setBarHours(() => {
      const next: Record<string, string> = {};
      for (const id of crewIds) if (pushHours[id] !== undefined) next[id] = String(pushHours[id]);
      return next;
    });
    setServers((prev) => prev.map((s) => {
      const row = reportMap[s.id];
      if (!row) return crewIds.has(s.id) ? { ...s, included: false } : s;
      const on = row.tipsCents > 0 || s.role !== FOH_MANAGER;
      return { ...s, included: on, sales: centsToDisplay(row.salesCents), tipsEarned: centsToDisplay(row.tipsCents) };
    }));
    setSupportStaff((prev) => prev.map((s) => {
      const row = reportMap[s.id];
      const isManager = MANAGER_ROLES.has(s.role);
      return {
        ...s,
        included: s.included || (!isManager && !!row && row.tipsCents > 0),
        reportTipsCents: row && !isManager ? row.tipsCents : 0,
      };
    }));
    setSummary(null);
    const count = Object.keys(reportMap).length;
    if (!opts.quiet || count > 0) {
      triggerPushBanner(count > 0
        ? `Report loaded for ${formatDate(shiftDate)}: sales & tips for ${count} staff${pots.length ? `, ${pots.length} bar${pots.length === 1 ? '' : 's'}` : ''}`
        : `No confirmed report yet for ${formatDate(shiftDate)}`);
    }
    return count;
  }

  // One tap: fresh hours from Push and the latest confirmed report.
  async function refreshEverything() {
    if (!activeShiftId) return;
    setRefreshingAll(true);
    try {
      await refreshFromPush();
      await refreshReport();
    } finally {
      setRefreshingAll(false);
    }
  }

  // Link a Push person to a Mise staff member, once. Their hours load from
  // then on, every night, however the name is spelled.
  async function linkPushPerson(entry: PushEntry, staff: { id: string; name: string }) {
    if (!locationId || !entry.employee_name) return;
    setLinking(true);
    try {
      const { data, error } = await supabase.functions.invoke('sync-push-labour', {
        body: {
          location_id: locationId,
          date: shiftDate,
          mode: 'link',
          push_key: entry.push_key || `name:${normalizeName(entry.employee_name)}`,
          employee_name: entry.employee_name,
          staff_member_id: staff.id,
        },
      });
      if (error || !data?.success) throw error ?? new Error('link failed');
      setLinkTarget(null);
      setLinkSearch('');
      const employees = await fetchPushHours(shiftDate, 'read');
      if (employees) fillHoursFrom(employees);
      // Switch them on if they're a server or support staff with hours now.
      setServers((prev) => prev.map((s) => (s.id === staff.id ? { ...s, included: true } : s)));
      setSupportStaff((prev) => prev.map((s) => (s.id === staff.id ? { ...s, included: true } : s)));
      triggerPushBanner(`${entry.employee_name} in Push is now linked to ${staff.name}`);
    } catch (err) {
      console.warn('[Calculate] link Push person failed:', err instanceof Error ? err.message : String(err));
      showAlert('Could not link', 'Mise could not save this link. Please try again.');
    } finally {
      setLinking(false);
    }
  }

  // Refresh from Push: ask Push again (after a GM fixes a punch) and refill hours.
  async function refreshFromPush() {
    if (!activeShiftId) return;
    setRefreshingPush(true);
    try {
      const employees = await fetchPushHours(shiftDate, 'refresh');
      if (!employees) {
        showAlert('Push hours not loaded', 'Mise could not get hours from Push for this date. Try again in a minute.');
        return;
      }
      const totalHours = fillHoursFrom(employees);
      triggerPushBanner(`Push hours refreshed for ${formatDate(shiftDate)}: ${employees.length} staff, ${Math.round(totalHours * 10) / 10}h`);
    } finally {
      setRefreshingPush(false);
    }
  }

   // ── Load a pending shift into the calculation form ────────────────────────
  async function handleLoadShift(shift: ActiveShift) {
    console.log('[Calculate] Load tapped for shift:', shift.id);
    // Loading asks Push and the report, which can take a few seconds. The form
    // is locked meanwhile, and only the latest load fills it in, so nothing
    // typed or calculated is wiped by a load finishing late.
    const seq = ++loadSeqRef.current;
    setLoadingShift(true);
    setAutoNote(null);
    autoCalcRef.current = false;
    try {
      const { data: allocs } = await supabase
        .from('tip_allocations')
        .select('staff_id, server_sales, hours_worked, tips_kept, total_tip_out')
        .eq('shift_id', shift.id);

      // What was saved for this shift before (sales, tips typed in, hours),
      // so reopening it, e.g. to correct it, shows the same figures.
      const allocMap: Record<string, { server_sales: number; hours_worked: number; tips_cents: number }> = {};
      for (const a of allocs ?? []) {
        allocMap[a.staff_id] = {
          server_sales: a.server_sales ?? 0,
          hours_worked: Number(a.hours_worked ?? 0),
          tips_cents: Math.round(Number(a.tips_kept ?? 0) + Number(a.total_tip_out ?? 0)),
        };
      }
      const savedHours = (id: string): string => {
        const h = allocMap[id]?.hours_worked ?? 0;
        return h > 0 ? String(h) : '';
      };

      // Push hours for this shift's own date: always ask Push fresh when a
      // shift is opened (a punch may have been fixed since the nightly sync),
      // and fall back to the kept copy if Push doesn't answer.
      setPushInfo(null);
      setReportStatus(null);
      let pushEmployees = await fetchPushHours(shift.date, 'refresh');
      if (!pushEmployees) pushEmployees = await fetchPushHours(shift.date, 'read');
      const { hoursMap, totalHours } = computePushHoursMap(
        pushEmployees ?? [], shift.date, shift.date, directory.length ? directory : allStaff,
      );
      setStaffSearch('');
      setOnlyWorked(true);
      const staffCount = Object.keys(hoursMap).length;
      setPushHours(hoursMap);

      // Same idea for Squirrel sales — match against this shift's own date.
      const { salesMap, totalSales } = computeSquirrelSalesMap(squirrelSalesCache, squirrelSalesCacheDate, shift.date);
      const squirrelStaffCount = Object.keys(salesMap).length;

      // Confirmed end-of-night report (PDF upload) for this shift's date.
      // Only confirmed reports are returned, and only staff matched to Mise.
      const reportMap: Record<string, ReportValue> = {};
      let pots: BarPot[] = [];
      if (locationId) {
        // The tip-out rules in force on this shift's date.
        try {
          const { data: tr, error: trErr } = await supabase.functions.invoke('tip-rules', {
            body: { action: 'get', location_id: locationId, date: shift.date },
          });
          if (trErr) throw trErr;
          setTipRules((tr?.rules ?? DEFAULT_TIP_RULES) as TipRule[]);
          setRulesInfo(tr?.is_default ? 'Default rules (not set yet)' : `Rules from ${formatDate(String(tr?.effective_from))}`);
        } catch (trErr) {
          console.warn('[Calculate] could not load tip rules:', trErr instanceof Error ? trErr.message : String(trErr));
          setTipRules(DEFAULT_TIP_RULES);
          setRulesInfo('Default rules (could not load the saved rules)');
        }
        const loaded = await fetchReportFor(shift.date);
        Object.assign(reportMap, loaded.reportMap);
        pots = loaded.pots;
      }
      if (seq !== loadSeqRef.current) return; // a newer load took over
      setReportValues(reportMap);
      const reportStaffCount = Object.keys(reportMap).length;
      const reportLines = Object.entries(reportMap).map(([staffId, r]) => ({ staffId, tipsCents: r.tipsCents }));
      setReportCheck(
        reportStaffCount > 0
          ? { totalTipsCents: reportLines.reduce((sum, l) => sum + l.tipsCents, 0), lines: reportLines }
          : null,
      );

      setShiftName(shift.name);
      setShiftDate(shift.date);
      setActiveShiftId(shift.id);
      setSummary(null);
      setHousePoolAllocations(null);
      setBarResult(null);

      // Bar crews: hours from Push. Anyone on a bar tonight works the bar
      // only (one role per shift), so they're switched off as a server
      // unless the report has their own server account.
      const crewIds = new Set(pots.flatMap((p) => p.staffIds));
      setBarPots(pots);
      const crewHours: Record<string, string> = {};
      for (const id of crewIds) {
        if (hoursMap[id] !== undefined) crewHours[id] = String(hoursMap[id]);
      }
      setBarHours(crewHours);

      const filledIds = new Set<string>();
      const salesFilledIds = new Set<string>();

      // Worked out here, not inside the state update below (that runs later).
      const zeroTips = new Map<string, string>();
      for (const sv of servers) {
        const rr = reportMap[sv.id];
        if (rr && rr.tipsCents <= 0 && !((allocMap[sv.id]?.tips_cents ?? 0) > 0)) zeroTips.set(sv.id, sv.name);
      }
      setServers((prev) =>
        prev.map((s) => {
          const hrs = hoursMap[s.id];
          if (hrs !== undefined) filledIds.add(s.id);
          const storedSales = allocMap[s.id]?.server_sales;
          const reportRow = reportMap[s.id];
          const squirrelSales = salesMap[s.id];
          // Sales priority: figures already saved for this shift, then the
          // confirmed report, then the older Squirrel sync.
          let sales = '';
          if (storedSales) {
            sales = centsToDisplay(storedSales);
          } else if (reportRow) {
            sales = centsToDisplay(reportRow.salesCents);
          } else if (squirrelSales !== undefined) {
            sales = squirrelSales.toFixed(2);
            salesFilledIds.add(s.id);
          }
          return {
            ...s,
            included: (() => {
              // $0 tips on the report and none typed in before: no tip-out, left off.
              if (reportRow && reportRow.tipsCents <= 0 && !((allocMap[s.id]?.tips_cents ?? 0) > 0)) return false;
              // A manager is on as a server only with tips of their own (took tables).
              if (s.role === FOH_MANAGER) return (!!reportRow && reportRow.tipsCents > 0) || (allocMap[s.id]?.server_sales ?? 0) > 0;
              return crewIds.has(s.id) && !reportRow ? false : (!!allocMap[s.id] || !!reportRow);
            })(),
            sales,
            tipsEarned: reportRow
              ? centsToDisplay(reportRow.tipsCents)
              : (allocMap[s.id]?.tips_cents ?? 0) > 0 ? centsToDisplay(allocMap[s.id].tips_cents) : '',
            hoursWorked: hrs !== undefined ? String(hrs) : savedHours(s.id),
          };
        }),
      );

      setZeroTipOff([...zeroTips].map(([id, name]) => ({ id, name })));
      setSupportStaff((prev) =>
        prev.map((s) => {
          const hrs = hoursMap[s.id];
          if (hrs !== undefined) filledIds.add(s.id);
          const reportRow = reportMap[s.id];
          return {
            ...s,
            // Anyone Push says worked is switched on (runners, hosts, kitchen,
            // bartenders), so nobody who worked misses their share.
            // A report line with sales but no tips (e.g. a bartender who rang in
            // one item) doesn't switch them on by itself.
            // A manager's own tips are paid through the server list (with tip-outs).
            // A bartender who isn't on a bar tonight, has no Push hours and no
            // hours saved before (e.g. swapped off the bar) didn't work: off.
            included: MANAGER_ROLES.has(s.role)
              ? (!!allocMap[s.id] && (allocMap[s.id].server_sales ?? 0) === 0) || (hrs !== undefined && hrs > 0)
              : s.role === 'bartender' && !crewIds.has(s.id) && !(hrs !== undefined && hrs > 0)
                && !((allocMap[s.id]?.hours_worked ?? 0) > 0) && !(reportRow && reportRow.tipsCents > 0)
                ? false
                : !!allocMap[s.id] || (!!reportRow && reportRow.tipsCents > 0) || (hrs !== undefined && hrs > 0),
            hoursWorked: hrs !== undefined ? String(hrs) : savedHours(s.id),
            reportTipsCents: reportRow && !MANAGER_ROLES.has(s.role) ? reportRow.tipsCents : 0,
          };
        }),
      );

      // Worked a house-pool role tonight by Push's position (e.g. a server who
      // ran the night as manager): listed under Support Staff for this night.
      const people = directory.length ? directory : allStaff;
      const tonightExtra: SupportEntry[] = [];
      for (const e of pushEmployees ?? []) {
        const id = e.staff_member_id;
        const role = e.night_role ?? '';
        if (!id || !role || role === 'bartender' || !listedAsSupport(role) || crewIds.has(id)) continue;
        if (supportStaff.some((x) => x.id === id && !x.tonight)) continue;
        const hrs = hoursMap[id];
        const person = people.find((d) => d.id === id);
        if (!person || !(hrs > 0)) continue;
        filledIds.add(id);
        tonightExtra.push({ id, name: person.name, role, hoursWorked: String(hrs), included: true, reportTipsCents: 0, tonight: true });
      }
      setSupportStaff((prev) => [...prev.filter((x) => !x.tonight), ...tonightExtra]);

      for (const id of crewIds) if (hoursMap[id] !== undefined) filledIds.add(id);
      setPushFilledIds(filledIds);
      setSquirrelFilledIds(salesFilledIds);

      const loaded: string[] = [];
      if (reportStaffCount > 0) loaded.push(`report sales & tips for ${reportStaffCount} staff`);
      if (pots.length > 0) loaded.push(`${pots.length} bar${pots.length === 1 ? '' : 's'}`);
      if (staffCount > 0) loaded.push(`hours for ${staffCount} staff (${Math.round(totalHours * 10) / 10}h)`);
      if (loaded.length > 0) {
        triggerPushBanner(`Loaded for ${formatDate(shift.date)} — ${loaded.join(', ')}`);
      }
      if (squirrelStaffCount > 0) {
        const roundedSales = Math.round(totalSales * 100) / 100;
        console.log('[Calculate] Squirrel sales pre-filled for', squirrelStaffCount, 'staff — total:', roundedSales);
      }
      // A night with a confirmed report: calculate it now, so the GM reviews
      // the results instead of pressing Calculate (not when correcting).
      if (reportStaffCount > 0 && !correctionLoadingRef.current) autoCalcRef.current = true;
    } catch (err) {
      showAlert('Failed to load shift', err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoadingShift(false);
    }
  }


  // ── Calculate ─────────────────────────────────────────────────────────────
  function handleCalculate(quiet = false) {
    console.log("Calculate tapped", quiet ? '(automatic)' : '');
    if (!quiet) setAutoNote(null);
    // Automatic run: nothing pops up; what needs a look is shown on the page.
    const showAlert: typeof showAlertFn = quiet
      ? (title: string, message?: string) => { setAutoNote({ ok: false, text: `${title}: ${message ?? ''}` }); }
      : showAlertFn;
    console.log('[Calculate] shiftName:', JSON.stringify(shiftName), '| servers:', servers.length, '| support:', supportStaff.length);
    console.log('[Calculate] server data:', JSON.stringify(servers.map(s => ({ name: s.name, included: s.included, sales: s.sales, tips: s.tipsEarned, hours: s.hoursWorked }))));
    if (!shiftName.trim()) {
      showAlert('Missing info', 'Please enter a shift name.');
      return;
    }

    const activeServers = servers.filter((s) => s.included);
    if (activeServers.length === 0) {
      showAlert('No servers', 'Include at least one server.');
      return;
    }

    // Servers' hours aren't used in the maths, so only sales and tips are required.
    const missingData = activeServers.filter(
      (s) =>
        dollarsToCents(s.sales) <= 0 ||
        dollarsToCents(s.tipsEarned) <= 0,
    );
    if (missingData.length > 0) {
      showAlert(
        'Missing data',
        `Enter sales and tips earned for: ${missingData.map((s) => s.name).join(', ')}`,
      );
      return;
    }

    // ── Bar checks: one role per shift, every bar staffed, hours known ─────
    const crew = barCrew();
    const emptyPots = barPots.filter((p) => p.tipsCents > 0 && p.staffIds.length === 0);
    if (emptyPots.length > 0) {
      showAlert(
        'Bar has no bartenders',
        `Add everyone who worked ${emptyPots.map((p) => p.name).join(' and ')} in Daily Report (Reopen the report), then load this shift again.`,
      );
      return;
    }
    const doubleRole = activeServers.filter((s) => crew.some((c) => c.staffId === s.id));
    if (doubleRole.length > 0) {
      showAlert(
        'One role per shift',
        `${doubleRole.map((s) => s.name).join(', ')} worked the bar tonight, so they can't also be paid as a server. ` +
          'Switch them off as a server, or take them off the bar in Daily Report.',
      );
      return;
    }
    const noHours = crew.filter((c) => c.hours <= 0);
    // The "Needs a look" box already explains bartenders Push has no record of.
    if (noHours.length > 0 && quiet && noHours.every((c) => barNotInPush.includes(c.staffId))) {
      setAutoNote(null);
      return;
    }
    if (noHours.length > 0) {
      showAlert(
        'Bartender hours missing',
        `Bar tips are split by hours. Push has no hours for: ${noHours.map((c) => c.name).join(', ')}. ` +
          'Under Bar, type their hours, swap them for whoever worked, or remove them.',
      );
      return;
    }
    if (crew.length === 0 && tipRules.some((r) => r.giver === 'servers' && r.receiver === 'bar' && r.percent > 0)) {
      showAlert(
        'No bartenders on this shift',
        "The servers' bar tip-out would go to nobody. Add the bartenders to the bar in Daily Report, or switch on a bartender below.",
      );
      return;
    }

    // ── Report safety check ───────────────────────────────────────────────
    // Every dollar of tips on the confirmed report must land with someone
    // who is switched on for this shift. Never let tips silently drop.
    if (reportCheck) {
      const includedIds = new Set<string>([
        ...servers.filter((s) => s.included).map((s) => s.id),
        ...supportStaff.filter((s) => s.included).map((s) => s.id),
      ]);
      const unassigned = reportCheck.lines.filter((l) => l.tipsCents > 0 && !includedIds.has(l.staffId));
      if (unassigned.length > 0) {
        const names = unassigned.map((l) => {
          const person = allStaff.find((s) => s.id === l.staffId);
          return `${person ? person.name : 'A matched staff member not listed here'} ($${centsToDisplay(l.tipsCents)})`;
        });
        const missingCents = unassigned.reduce((sum, l) => sum + l.tipsCents, 0);
        showAlert(
          'Tips not assigned',
          `$${centsToDisplay(missingCents)} in tips from the end-of-night report would not be paid out.\n\n` +
            `Switch these people on for this shift:\n${names.join('\n')}`,
        );
        return;
      }

      const assignedCents =
        activeServers.reduce((sum, s) => sum + dollarsToCents(s.tipsEarned), 0) +
        supportStaff.filter((s) => s.included).reduce((sum, s) => sum + s.reportTipsCents, 0);
      if (assignedCents !== reportCheck.totalTipsCents) {
        showAlert(
          'Tips differ from the report',
          `Tips entered: $${centsToDisplay(assignedCents)}\n` +
            `End-of-night report: $${centsToDisplay(reportCheck.totalTipsCents)}\n\n` +
            'Calculate anyway?',
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Calculate', onPress: () => checkLongShiftsThenRun() },
          ],
        );
        return;
      }
    }

    checkLongShiftsThenRun(quiet);
  }

  // A flag, not a block: under 30 minutes or over 12 hours is worth a look in Push.
  function checkLongShiftsThenRun(quiet = false) {
    const crew = barCrew();
    const long = [
      ...servers.filter((s) => s.included).map((s) => ({ name: s.name, h: parseFloat(s.hoursWorked) || 0 })),
      ...supportStaff.filter((s) => s.included && !barCrewIds.has(s.id)).map((s) => ({ name: s.name, h: parseFloat(s.hoursWorked) || 0 })),
      ...crew.map((c) => ({ name: c.name, h: c.hours })),
    ].filter((p) => isOddHours(p.h));
    if (long.length > 0 && quiet) {
      runCalculation(true);
      setAutoNote({ ok: false, text: `Check these hours in Push: ${long.map((p) => `${p.name} ${p.h}h`).join(', ')}` });
      return;
    }
    if (long.length > 0) {
      showAlert(
        'Check these hours',
        `${long.map((p) => `${p.name}: ${p.h}h${p.h < ODD_HOURS_MIN ? ' (under 30 min)' : ' (over 12h)'}`).join('\n')}\n\nCheck these punches in Push. Calculate anyway?`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Calculate anyway', onPress: () => runCalculation() },
        ],
      );
      return;
    }
    runCalculation(quiet);
  }

  function runCalculation(quiet = false) {
    const showAlert: typeof showAlertFn = quiet
      ? (title: string, message?: string) => { setAutoNote({ ok: false, text: `${title}: ${message ?? ''}` }); }
      : showAlertFn;
    const activeServers = servers.filter((s) => s.included);
    try {
      const serverInputs = activeServers.map((s) => ({
        id: s.id,
        name: s.name,
        // Tip-outs are on sales less comps/promos.
        sales: Math.max(0, dollarsToCents(s.sales) - serverComps(s.id)),
        tipsEarned: dollarsToCents(s.tipsEarned),
        hoursWorked: parseFloat(s.hoursWorked),
      }));

      const tippedSummary = calculateShiftSummary(serverInputs, serverTipOutRules(tipRules));
      // Everything else (statements, checks, what's saved) uses their full sales.
      const newSummary = {
        ...tippedSummary,
        perServerBreakdown: tippedSummary.perServerBreakdown.map((s) => ({ ...s, sales: s.sales + serverComps(s.id) })),
      };
      const splitOf = (receiver: TipReceiver) =>
        tipRules.find((r) => r.receiver === receiver)?.split ?? 'hours';
      const split = (receiver: TipReceiver, cents: number, people: CrewMember[]) =>
        splitOf(receiver) === 'equal' ? splitEqually(cents, people) : splitByHours(cents, people);

      // Bar: each pot tips out to the house, the rest split by hours among
      // that bar's crew; the servers' bartender tip-out is split by hours
      // among everyone on the bar. Bartenders never share the house pool.
      const crew = barCrew();
      const pots = calculateBarPots(
        barPots.map((p) => ({
          name: p.name,
          salesCents: Math.max(0, p.salesCents - (p.compsCents ?? 0)),
          tipsCents: p.tipsCents,
          crew: crew.filter((c) => p.staffIds.includes(c.staffId)),
        })),
        tipRules
          .filter((r) => r.giver === 'bar' && r.percent > 0)
          .map((r) => ({ receiver: r.receiver, percent: r.percent })),
      );
      // Cash the bar already took home comes off what Mise pays it; the rest is
      // split by hours as before. The bar's tip-out to the house is unchanged.
      const paidPots: PaidBarPot[] = pots.map((p, i) => {
        const src = barPots[i];
        const kept = src ? cashKeptCents(src.tipsCents, src.cashDueCents) : 0;
        if (kept <= 0) return { ...p, cashKeptCents: 0, owesCents: 0, debtShares: [] };
        const left = p.netCents - kept;
        const potCrew = crew.filter((c) => src.staffIds.includes(c.staffId));
        // The bar already walked with its tips in cash; its own tip-out (e.g. to
        // the house) is still owed and comes off its crew's share of the
        // servers' bar tip-out, by hours. Nothing carries to other nights.
        const owes = Math.max(0, -left);
        return {
          ...p,
          cashKeptCents: kept,
          owesCents: owes,
          netCents: Math.max(0, left),
          shares: splitByHours(Math.max(0, left), potCrew),
          debtShares: owes > 0 ? splitByHours(owes, potCrew) : [],
        };
      });
      const toHouseCents = pots.reduce((sum, p) => sum + p.toHouseCents, 0);
      const serverToKitchen = newSummary.perServerBreakdown.reduce(
        (sum, s) => sum + s.directTipOuts.filter((t) => t.role === 'kitchen').reduce((t, x) => t + x.amount, 0),
        0,
      );
      const barToKitchen = pots.reduce(
        (sum, p) => sum + p.outs.filter((o) => o.receiver === 'kitchen').reduce((t, o) => t + o.cents, 0),
        0,
      );
      const kitchenCents = serverToKitchen + barToKitchen;
      const hasKitchenRule = tipRules.some((r) => r.receiver === 'kitchen' && r.percent > 0);
      const tipOutCents = newSummary.perServerBreakdown.reduce(
        (sum, s) => sum + s.directTipOuts.filter((t) => t.role === 'bartender').reduce((t, x) => t + x.amount, 0),
        0,
      );
      const crewIds = new Set(crew.map((c) => c.staffId));

      // Kitchen staff get the kitchen's own share when a rule pays the
      // kitchen; otherwise they're part of the house pool as before.
      const kitchenCrew: CrewMember[] = hasKitchenRule
        ? supportStaff
            .filter((s) => s.included && parseFloat(s.hoursWorked) > 0 && s.role === 'kitchen' && !crewIds.has(s.id))
            .map((s) => ({ staffId: s.id, name: s.name, hours: parseFloat(s.hoursWorked) }))
        : [];
      if (kitchenCents > 0 && kitchenCrew.length === 0) {
        showAlert(
          'Nobody to receive the kitchen tip-out',
          `The kitchen tip-out is $${centsToDisplay(kitchenCents)}, but no kitchen staff are switched on with hours. Switch them on below.`,
        );
        return;
      }

      const activeSupport = supportStaff.filter(
        (s) => s.included && parseFloat(s.hoursWorked) > 0 && s.role !== 'bartender' && !crewIds.has(s.id) &&
          !(hasKitchenRule && s.role === 'kitchen'),
      );
      const poolPeople: CrewMember[] = activeSupport.map((s) => ({
        staffId: s.id,
        name: s.name,
        hours: parseFloat(s.hoursWorked),
      }));
      const poolTotal = newSummary.totalHousePool + toHouseCents;
      if (poolTotal > 0 && poolPeople.length === 0) {
        showAlert(
          'Nobody to receive the house pool',
          `The house pool is $${centsToDisplay(poolTotal)}, but no support staff (runners, hosts, kitchen) are switched on with hours. Switch them on below.`,
        );
        return;
      }
      const newPoolAllocations = split('house_pool', poolTotal, poolPeople);

      console.log('[Calculate] results summary:', JSON.stringify(newSummary));
      console.log('[Calculate] housePool allocations:', JSON.stringify(newPoolAllocations));

      setSummary(newSummary);
      setHousePoolAllocations(newPoolAllocations);
      setBarResult({
        pots: paidPots,
        poolCents: poolTotal,
        kitchenCents,
        kitchenShares: split('kitchen', kitchenCents, kitchenCrew),
        toHouseCents,
        tipOutCents,
        tipOutShares: split('bar', tipOutCents, crew),
      });
    } catch (err: unknown) {
      showAlert('Calculation error', err instanceof Error ? err.message : String(err));
    }
  }

  // ── Direct tip-out totals per role ────────────────────────────────────────
  function getDirectTipOutTotals(): Record<string, number> {
    if (!summary) return {};
    const totals: Record<string, number> = {};
    for (const server of summary.perServerBreakdown) {
      for (const tipOut of server.directTipOuts) {
        totals[tipOut.role] = (totals[tipOut.role] ?? 0) + tipOut.amount;
      }
    }
    return totals;
  }

  // ── Save ──────────────────────────────────────────────────────────────────
  // ── What was changed by hand? ────────────────────────────────────────────
  // Figures from the confirmed report and hours from Push are the official
  // numbers. Anything typed over or added by hand is held for approval.
  function computeApprovalFlags(): Record<string, { name: string; changes: string[] }> {
    const flags: Record<string, { name: string; changes: string[] }> = {};
    const add = (id: string, name: string, change: string) => {
      (flags[id] ??= { name, changes: [] }).changes.push(change);
    };
    const money = (c: number) => `$${centsToDisplay(c)}`;
    if (!summary || !barResult || !housePoolAllocations) return flags;

    for (const s of summary.perServerBreakdown) {
      const rv = reportValues[s.id];
      if (!reportCheck) {
        add(s.id, s.name, 'Sales and tips typed in (no confirmed end-of-night report)');
      } else if (!rv) {
        add(s.id, s.name, `Not on the end-of-night report; added by hand (sales ${money(s.sales)}, tips ${money(s.tipsEarned)})`);
      } else {
        if (rv.salesCents !== s.sales) add(s.id, s.name, `Sales changed from ${money(rv.salesCents)} to ${money(s.sales)}`);
        if (rv.tipsCents !== s.tipsEarned) add(s.id, s.name, `Tips changed from ${money(rv.tipsCents)} to ${money(s.tipsEarned)}`);
      }
    }
    // Anyone paid by hours whose hours didn't come from Push.
    const hourShares = [
      ...housePoolAllocations,
      ...barResult.tipOutShares,
      ...barResult.kitchenShares,
      ...barResult.pots.flatMap((p) => p.shares),
    ];
    const seen = new Set<string>();
    for (const a of hourShares) {
      if (seen.has(a.staffId) || a.calculatedAmount <= 0 || a.hoursWorked <= 0) continue;
      seen.add(a.staffId);
      if (!pushFilledIds.has(a.staffId)) {
        add(a.staffId, a.name, pushLoadedForNight && !inPushTonight(a.staffId)
          ? `No punch or shift in Push this night; hours typed in (${a.hoursWorked}h)`
          : `Hours typed in, not from Push (${a.hoursWorked}h)`);
      }
      else if (hoursSourceOf(a.staffId) === 'no_punch') add(a.staffId, a.name, `No punch in Push; scheduled hours used (${a.hoursWorked}h)`);
    }
    for (const m of doubleDuty) {
      add(m.id, m.name, `Managed and took tables; Push has ${pushHours[m.id]}h under one position`);
    }
    return flags;
  }

  // Anyone Push or the report says worked who has been switched off.
  function computeSwitchedOff(): Array<{ id: string; name: string; why: string }> {
    const out: Array<{ id: string; name: string; why: string }> = [];
    const zeroTipIds = new Set(zeroTipOff.map((z) => z.id));
    const onElsewhere = (id: string) =>
      barCrewIds.has(id) || servers.some((x) => x.id === id && x.included) || supportStaff.some((x) => x.id === id && x.included);
    for (const p of [...servers, ...supportStaff]) {
      if (p.included || zeroTipIds.has(p.id) || onElsewhere(p.id)) continue;
      const hrs = pushHours[p.id];
      const rv = reportValues[p.id];
      const managerAsServer = p.role === FOH_MANAGER && servers.includes(p as ServerEntry);
      if (!managerAsServer && hrs !== undefined && hrs > 0) {
        out.push({
          id: p.id,
          name: p.name,
          why: hoursSourceOf(p.id) === 'no_punch' ? `on the Push schedule for ${hrs}h, but never punched in` : `Push has ${hrs}h for them`,
        });
      }
      else if (rv && rv.tipsCents > 0) out.push({ id: p.id, name: p.name, why: `On the report with $${centsToDisplay(rv.tipsCents)} tips` });
    }
    return out;
  }

  // Save & Pay Out: if anything was changed by hand, or someone who worked
  // was switched off, ask why first.
  function handleSavePress() {
    if (correction) {
      handleSaveAndPayout(null);
      return;
    }
    const flags = computeApprovalFlags();
    const off = computeSwitchedOff();
    if (Object.keys(flags).length === 0 && off.length === 0) {
      handleSaveAndPayout(null);
      return;
    }
    setApprovalReason('');
    setSwitchedOff(off);
    setApprovalFlags(flags);
  }

  async function handleSaveAndPayout(
    held: { flags: Record<string, { name: string; changes: string[] }>; reason: string } | null,
    off: { people: Array<{ id: string; name: string; why: string }>; reason: string } | null = null,
  ) {
    if (!summary || !housePoolAllocations || !barResult || !locationId) {
      showAlert('Calculate again', 'The figures changed after the last calculation. Press Calculate Tips, check the results, then save.');
      return;
    }

    // Support staff who earned tips on their own report account (e.g. the bar
    // pot). They're paid those tips as-is, on top of any tip-out or pool share.
    const supportReportTips = supportStaff.filter((s) => s.included && s.reportTipsCents > 0);
    const supportReportTipsCents = supportReportTips.reduce((sum, s) => sum + s.reportTipsCents, 0);

    const barTipsCents = barResult.pots.reduce((sum, p) => sum + p.tipsCents, 0);
    const totalTipsCents =
      summary.perServerBreakdown.reduce((sum, s) => sum + s.tipsEarned, 0) + supportReportTipsCents + barTipsCents;
    const totalSalesCents = summary.perServerBreakdown.reduce((sum, s) => sum + s.sales, 0);

    // ── One payout line per person, with a statement of how it was worked out ──
    // Each line on the statement is + (money in) or − (a tip-out). The payout
    // is their total. Saved with the allocation so it can be shown any time
    // in Payouts and the staff app.
    type Line = { label: string; cents: number };
    type Person = { staffId: string; hours: number; role: string; lines: Line[]; server?: ShiftSummaryResult['perServerBreakdown'][number] };
    const money = (c: number) => `$${centsToDisplay(c)}`;
    const hrs = (h: number) => `${Math.round(h * 100) / 100}h`;
    const splitOf = (receiver: TipReceiver) => tipRules.find((r) => r.receiver === receiver)?.split ?? 'hours';
    const shareNote = (a: HousePoolAllocation, group: HousePoolAllocation[], receiver: TipReceiver) => {
      if (splitOf(receiver) === 'equal') return `equal share of ${group.length}`;
      const total = group.reduce((t, g) => t + g.hoursWorked, 0);
      return `${hrs(a.hoursWorked)} of ${hrs(total)}`;
    };
    const housePct = tipRules
      .filter((r) => r.giver === 'servers' && r.receiver === 'house_pool')
      .reduce((t, r) => t + r.percent, 0);
    const crewIds = new Set(barResult.tipOutShares.map((a) => a.staffId).concat(barResult.pots.flatMap((p) => p.shares.map((a) => a.staffId))));

    function buildPeople(): Person[] {
      const people = new Map<string, Person>();
      const get = (staffId: string, rawHours: number, role: string) => {
        const hours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 0; // a blank box is 0h
        let p = people.get(staffId);
        if (!p) {
          p = { staffId, hours, role, lines: [] };
          people.set(staffId, p);
        } else if (hours > p.hours) {
          p.hours = hours;
        }
        return p;
      };

      for (const s of summary!.perServerBreakdown) {
        const p = get(s.id, s.hoursWorked, 'server');
        p.server = s;
        p.lines.push({ label: 'Tips earned', cents: s.tipsEarned });
        const comps = serverComps(s.id);
        const salesNote = comps > 0
          ? `${money(s.sales - comps)} sales, after ${money(comps)} in comps/promos`
          : `${money(s.sales)} sales`;
        for (const t of s.directTipOuts) {
          const to = t.role === 'bartender' ? 'the bar' : t.role === 'kitchen' ? 'the kitchen' : t.role;
          p.lines.push({ label: `Tip-out to ${to} (${t.percentage}% of ${salesNote})`, cents: -t.amount });
        }
        if (s.housePoolContribution > 0) {
          p.lines.push({ label: `Tip-out to the house pool (${housePct}% of ${salesNote})`, cents: -s.housePoolContribution });
        }
        const kept = serverCashKept(s.id);
        if (kept > 0) {
          p.lines.push({ label: 'Cash you kept on the night (already in your hands)', cents: -kept });
        }
      }

      for (const pot of barResult!.pots) {
        const outs = pot.outs.filter((o) => o.cents > 0);
        const afterParts = outs.map((o) => `${o.percent}% of bar sales to the ${o.receiver === 'house_pool' ? 'house pool' : o.receiver}`);
        if (pot.cashKeptCents > 0) afterParts.push(`${money(pot.cashKeptCents)} the bar kept in cash`);
        const after = afterParts.length ? `, after ${afterParts.join(' and ')}` : '';
        for (const a of pot.shares) {
          if (a.calculatedAmount <= 0) continue;
          get(a.staffId, a.hoursWorked, 'bar').lines.push({
            label: `${pot.name} tips (${hrs(a.hoursWorked)} of ${hrs(pot.shares.reduce((t, g) => t + g.hoursWorked, 0))}${after})`,
            cents: a.calculatedAmount,
          });
        }
      }
      for (const a of barResult!.tipOutShares) {
        if (a.calculatedAmount <= 0) continue;
        get(a.staffId, a.hoursWorked, 'bar').lines.push({
          label: `Bar tip-out from servers (${shareNote(a, barResult!.tipOutShares, 'bar')})`,
          cents: a.calculatedAmount,
        });
      }
      for (const pot of barResult!.pots) {
        for (const d of pot.debtShares ?? []) {
          if (d.calculatedAmount <= 0) continue;
          get(d.staffId, d.hoursWorked, 'bar').lines.push({
            label: `${pot.name}'s tip-out (the bar already took its tips in cash)`,
            cents: -d.calculatedAmount,
          });
        }
      }
      for (const a of barResult!.kitchenShares) {
        if (a.calculatedAmount <= 0) continue;
        get(a.staffId, a.hoursWorked, 'kitchen').lines.push({
          label: `Kitchen tip-out (${shareNote(a, barResult!.kitchenShares, 'kitchen')})`,
          cents: a.calculatedAmount,
        });
      }
      for (const a of housePoolAllocations!) {
        if (a.calculatedAmount <= 0) continue;
        const role = supportStaff.find((x) => x.id === a.staffId)?.role ?? 'support';
        get(a.staffId, a.hoursWorked, role).lines.push({
          label: `House pool share (${shareNote(a, housePoolAllocations!, 'house_pool')})`,
          cents: a.calculatedAmount,
        });
      }
      for (const s of supportReportTips) {
        const role = crewIds.has(s.id) ? 'bar' : s.role;
        get(s.id, parseFloat(s.hoursWorked) || 0, role).lines.push({
          label: 'Own tips on the end-of-night report',
          cents: s.reportTipsCents,
        });
      }
      return [...people.values()];
    }

    function buildAllocations(shiftId: string): object[] {
      return buildPeople()
        .map((p) => {
          const total = p.lines.reduce((t, l) => t + l.cents, 0);
          const flag = held?.flags[p.staffId];
          const approval = flag
            ? { approval_status: 'pending', approval_note: `${flag.changes.join('; ')}. Reason: ${held!.reason}` }
            : {};
          // Kept more cash than they're owed: Mise pays nothing and records
          // what they owe the house (the GM collects it).
          const owes = total < 0 ? -total : 0;
          const breakdown = {
            role: p.role,
            hours: p.hours,
            sales_cents: p.server?.sales ?? null,
            lines: p.lines,
            total_cents: total,
            ...(owes > 0 ? { owes_cents: owes } : {}),
            rules: rulesInfo,
            ...(flag ? { held_for_approval: flag.changes, reason: held!.reason } : {}),
          };
          if (p.server) {
            const s = p.server;
            return {
              shift_id: shiftId,
              staff_id: p.staffId,
              hours_worked: p.hours,
              role_weight: 1.0,
              server_sales: s.sales,
              total_tip_out: s.totalTipOut,
              direct_tip_outs: s.directTipOuts.reduce((t, x) => t + x.amount, 0),
              house_pool_contribution: s.housePoolContribution,
              tips_kept: s.tipsKept,
              calculated_amount: Math.max(0, total),
              breakdown,
              ...approval,
            };
          }
          return {
            shift_id: shiftId,
            staff_id: p.staffId,
            hours_worked: p.hours,
            role_weight: 0,
            calculated_amount: Math.max(0, total),
            breakdown,
            ...approval,
          };
        })
        .filter((row: any) => row.role_weight === 1.0 || row.calculated_amount !== 0);
    }

    // The whole shift at a glance, kept with the shift.
    const shiftBreakdown = {
      rules: rulesInfo,
      tip_rules: tipRules,
      servers_keep_cents: summary.totalTipsKept,
      bar_tipout_cents: barResult.tipOutCents,
      bar_pots: barResult.pots.map((p) => ({ name: p.name, tips_cents: p.tipsCents, outs: p.outs, net_cents: p.netCents })),
      house_pool_cents: barResult.poolCents,
      kitchen_cents: barResult.kitchenCents,
      report_tips_cents: supportReportTipsCents,
    };

    // A paid shift being corrected: nothing is saved over it. Mise sends the
    // corrected payouts to the server, which works out who is owed or overpaid
    // and holds it all for the owner/regional manager.
    if (correction) {
      const reason = correctionReason.trim();
      if (reason.length < 10) {
        showAlert('Say what was wrong', 'Add a short reason for this correction (at least a sentence) at the top of the page.');
        return;
      }
      setSaving(true);
      try {
        const rows = buildAllocations(correction.id) as Array<{ staff_id: string; calculated_amount: number; breakdown: unknown }>;
        const people = rows.map((r) => ({
          staff_id: r.staff_id,
          corrected_cents: Math.max(0, Math.round(r.calculated_amount)),
          breakdown: r.breakdown,
        }));
        const { data, error } = await supabase.functions.invoke('payout-corrections', {
          body: { action: 'propose', shift_id: correction.id, reason, people },
        });
        if (error) {
          let msg = 'Could not send the correction.';
          try {
            const ctx = await (error as { context?: Response }).context?.json();
            if (ctx?.error) msg = ctx.error;
          } catch { /* keep the plain message */ }
          throw new Error(msg);
        }
        const created = (data?.created ?? []) as Array<{ staff_name: string; kind: string; amount_cents: number }>;
        if (created.length === 0) {
          showAlert('Nothing to correct', String(data?.message ?? 'Everyone already has the right amount for this shift.'));
        } else {
          showAlert(
            'Correction sent for approval',
            `${created.map((c) => `${c.staff_name}: ${c.kind === 'topup' ? '+' : '−'}$${centsToDisplay(c.amount_cents)}`).join('\n')}\n\n` +
            'The owner or a regional manager approves it. Top-ups then show in Payouts to pay; repayments go to the employee to accept or dispute.',
          );
        }
        exitCorrection();
      } catch (err) {
        showAlert('Correction not sent', err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      let shiftId: string;

      const allocations = buildAllocations('__placeholder__');
      console.log('[SaveAndPayout] locationId:', locationId);
      console.log('[SaveAndPayout] activeShiftId:', activeShiftId);
      console.log('[SaveAndPayout] totalTipsCents:', totalTipsCents, 'totalSalesCents:', totalSalesCents);
      console.log('[SaveAndPayout] allocations to insert:', JSON.stringify(allocations, null, 2));

      // Order matters: store the payouts first and only then mark the shift
      // calculated, so a failed save never leaves a shift without payouts.
      if (activeShiftId) {
        shiftId = activeShiftId;
        const { error: deleteError } = await supabase
          .from('tip_allocations')
          .delete()
          .eq('shift_id', shiftId);
        if (deleteError) {
          console.log('[SaveAndPayout] tip_allocations DELETE error:', JSON.stringify(deleteError));
          throw deleteError;
        }
      } else {
        // A brand-new shift starts as active until its payouts are stored.
        const { data: shiftData, error: shiftError } = await supabase
          .from('shifts')
          .insert({
            location_id: locationId,
            date: shiftDate,
            name: shiftName.trim(),
            total_tips: 0,
            total_sales: 0,
            status: 'active',
            pos_source: 'manual',
          })
          .select('id')
          .single();
        if (shiftError) {
          console.log('[SaveAndPayout] shifts INSERT error:', JSON.stringify(shiftError));
          throw shiftError;
        }
        shiftId = shiftData.id;
      }

      const finalAllocations = buildAllocations(shiftId);
      console.log('[SaveAndPayout] inserting', finalAllocations.length, 'allocations for shiftId:', shiftId);
      const { error: allocError } = await supabase
        .from('tip_allocations')
        .insert(finalAllocations);
      if (allocError) {
        console.log('[SaveAndPayout] tip_allocations INSERT error:', JSON.stringify(allocError));
        throw allocError;
      }

      const { error: updateError } = await supabase
        .from('shifts')
        .update({
          name: shiftName.trim(),
          date: shiftDate,
          total_tips: totalTipsCents,
          total_sales: totalSalesCents,
          status: 'calculated',
          breakdown: shiftBreakdown,
        })
        .eq('id', shiftId);
      if (updateError) {
        console.log('[SaveAndPayout] shifts UPDATE error:', JSON.stringify(updateError));
        throw updateError;
      }

      // The house pool is paid out to support staff with each shift, so no
      // balance is carried on the location any more.

      console.log('[SaveAndPayout] success — shiftId:', shiftId);

      // Tell the regional manager who was switched off, and why.
      if (off && off.people.length) {
        const { error: offErr } = await supabase.functions.invoke('raise-alert', {
          body: {
            kind: 'switched_off',
            location_id: locationId,
            shift_name: shiftName.trim(),
            shift_date: shiftDate,
            people: off.people.map((p) => ({ staff_id: p.id, name: p.name, why_on: p.why })),
            reason: off.reason,
          },
        });
        if (offErr) console.warn('[SaveAndPayout] switched-off alert failed:', offErr.message);
      }

      // Dismiss keyboard — native uses Keyboard.dismiss(), web blurs the active element
      Keyboard.dismiss();
      if (Platform.OS === 'web') {
        const el = (global as any)?.document?.activeElement;
        if (el && typeof el.blur === 'function') el.blur();
      }

      scrollRef.current?.scrollTo({ x: 0, y: 0, animated: true });

      // Reset form for next shift
      setShiftName('');
      setShiftDate(today());
      setActiveShiftId(null);
      setSummary(null);
      setHousePoolAllocations(null);
      setBarResult(null);
      setBarPots([]); setSwapFor(null);
      setBarHours({});
      setServers((prev) => prev.map((s) => ({ ...s, sales: '', tipsEarned: '', hoursWorked: '', included: true })));
      setSupportStaff((prev) => prev.map((s) => ({ ...s, hoursWorked: '', included: true, reportTipsCents: 0 })));
      setReportCheck(null);
      setReportValues({});
      if (locationId) fetchActiveShifts(locationId);

      // Banner works on both mobile and web; Alert.alert on web maps to
      // window.alert() which is a blocking browser dialog — use banner instead.
      triggerSuccessBanner();
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : (err as any)?.message
          ? String((err as any).message)
          : JSON.stringify(err);
      console.log('[SaveAndPayout] caught error:', JSON.stringify(err));
      showAlert('Save failed', msg);
    } finally {
      setSaving(false);
    }
  }

  const directTipOutTotals = getDirectTipOutTotals();

  // Hours are read-only once Push has hours for this shift's date: a wrong
  // punch is fixed in Push, then Refresh from Push. With no Push hours for
  // the date, the boxes stay open so the GM isn't stuck.
  const hoursLocked = !!activeShiftId && !!pushInfo && pushInfo.date === shiftDate && pushInfo.count > 0;
  // Push people with hours tonight who aren't linked to anyone in Mise.
  const linkStaffList = directory.length ? directory : allStaff;
  const unlinkedPush = activeShiftId ? unlinkedPushEntries(pushCache, pushCacheDate, shiftDate, linkStaffList) : [];
  // Hours worth a second look (a stray punch, a missed clock-out).
  const oddHours = activeShiftId
    ? [...servers, ...supportStaff]
        .map((s) => ({ id: s.id, name: s.name, h: parseFloat(s.hoursWorked) || 0 }))
        .filter((p) => isOddHours(p.h))
    : [];
  const reportStatusText =
    reportStatus === 'loaded' ? 'Loaded — sales and tips are filled in from the confirmed report.'
    : reportStatus === 'waiting' ? 'Report waiting to be confirmed — open Daily Report, match any accounts and confirm it. Sales and tips load after that.'
    : reportStatus === 'none' ? 'No report uploaded for this date — upload the end-of-night report in Daily Report.'
    : reportStatus === 'error' ? 'Could not check the report for this date. Try loading the shift again.'
    : '';
  const linkCandidates = linkStaffList
    .filter((s) => !linkSearch.trim() || normalizeName(s.name).includes(normalizeName(linkSearch)))
    .slice(0, 40);

  // Search by name, and (once a shift is loaded) only who worked it.
  const searchText = staffSearch.trim().toLowerCase();
  function shown(s: { id: string; name: string; included: boolean; hoursWorked: string }) {
    if (searchText && !s.name.toLowerCase().includes(searchText)) return false;
    if (activeShiftId && onlyWorked && !searchText) return s.included || (parseFloat(s.hoursWorked) || 0) > 0;
    return true;
  }

  // ── Render ────────────────────────────────────────────────────────────────

  // Servers table header for desktop
  const serversTableHeader = isDesktop ? (
    <View style={styles.tableHeader}>
      <Text style={[styles.tableHeaderCell, { flex: 1 }]}>Staff</Text>
      <Text style={[styles.tableHeaderCell, { width: COL_SALES, flexShrink: 0, textAlign: 'center' }]}>Sales ($)</Text>
      <Text style={[styles.tableHeaderCell, { width: COL_TIPS,  flexShrink: 0, textAlign: 'center' }]}>Tips ($)</Text>
      <Text style={[styles.tableHeaderCell, { width: COL_HOURS, flexShrink: 0, textAlign: 'center' }]}>Hours</Text>
      <Text style={[styles.tableHeaderCell, { width: COL_ON,   flexShrink: 0, textAlign: 'center' }]}>On</Text>
    </View>
  ) : null;

  const serversDesktopRows = isDesktop ? (
    servers.filter(shown).map((s, index) => (
      <View key={s.id}>
        {index > 0 && <View style={styles.divider} />}
        <View style={[styles.desktopServerRow, !s.included && styles.mutedBlock]}>
          <Text style={[styles.staffName, { flex: 1 }, !s.included && { color: MUTED }]}>
            {ROLE_EMOJIS.server} {s.name}
          </Text>
          <View style={{ width: COL_SALES, flexShrink: 0, alignItems: 'center' }}>
            <TextInput
              style={[styles.tableInput, { width: COL_SALES, flexShrink: 0 }, !s.included && { color: MUTED }, squirrelFilledIds.has(s.id) && styles.tableInputSquirrel]}
              placeholder="0.00"
              placeholderTextColor={MUTED}
              value={s.sales}
              onChangeText={(t) => updateServer(s.id, 'sales', t)}
              keyboardType="decimal-pad"
              editable={s.included}
            />
            {squirrelFilledIds.has(s.id) && (
              <Text style={styles.pushBadgeSmall}>SQ</Text>
            )}
          </View>
          <TextInput
            style={[styles.tableInput, { width: COL_TIPS, flexShrink: 0 }, !s.included && { color: MUTED }]}
            placeholder="0.00"
            placeholderTextColor={MUTED}
            value={s.tipsEarned}
            onChangeText={(t) => updateServer(s.id, 'tipsEarned', t)}
            keyboardType="decimal-pad"
            editable={s.included}
          />
          <View style={{ width: COL_HOURS, flexShrink: 0, alignItems: 'center' }}>
            <TextInput
              style={[styles.tableInput, { width: COL_HOURS, flexShrink: 0 }, !s.included && { color: MUTED }, pushFilledIds.has(s.id) && styles.tableInputPush]}
              placeholder="0"
              placeholderTextColor={MUTED}
              value={s.hoursWorked}
              onChangeText={(t) => updateServer(s.id, 'hoursWorked', t)}
              keyboardType="decimal-pad"
              editable={s.included && !(hoursLocked && pushFilledIds.has(s.id))}
            />
            {pushFilledIds.has(s.id) && (
              <Text style={[styles.pushBadgeSmall, hoursSourceOf(s.id) === 'no_punch' && { color: AMBER }]}>{hoursTag(s.id)}</Text>
            )}
          </View>
          <View style={{ width: COL_ON, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
            <Switch
              value={s.included}
              onValueChange={() => toggleServer(s.id)}
              trackColor={{ false: BORDER, true: BLUE_DIM }}
              thumbColor={s.included ? BLUE : MUTED}
            />
          </View>
        </View>
      </View>
    ))
  ) : null;

  const formPanel = (
    <>
      {/* ── Pending (active) shifts ──────────────────────────────────── */}
      {(loadingActive || activeShifts.length > 0) && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Pending Shifts</Text>
          {loadingActive ? (
            <ActivityIndicator color={BLUE} style={{ marginVertical: 16 }} />
          ) : (
            activeShifts.map((shift, index) => (
              <View key={shift.id}>
                {index > 0 && <View style={styles.divider} />}
                <View style={styles.pendingRow}>
                  <View style={styles.pendingInfo}>
                    <Text style={styles.pendingName}>{shift.name}</Text>
                    <Text style={styles.pendingMeta}>
                      {formatDate(shift.date)} · {shift.staffCount} staff
                    </Text>
                    {shift.fromReport && (
                      <Text style={[styles.pendingMeta, { color: GREEN }]}>
                        Built from the end-of-night report · ready to review
                      </Text>
                    )}
                  </View>
                  <Pressable
                    style={[
                      styles.loadBtn,
                      activeShiftId === shift.id && styles.loadBtnActive,
                    ]}
                    onPress={() => handleLoadShift(shift)}>
                    <Text style={[
                      styles.loadBtnText,
                      activeShiftId === shift.id && styles.loadBtnTextActive,
                    ]}>
                      {activeShiftId === shift.id ? '✓ Loaded' : shift.fromReport ? 'Review →' : 'Load →'}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ))
          )}
        </View>
      )}

      {/* Loaded shift indicator */}
      {activeShiftId && !correction && (
        <View style={styles.loadedBanner}>
          <Text style={styles.loadedBannerText}>
            ✓ Editing: {shiftName} — complete the fields below and calculate
          </Text>
        </View>
      )}
      {autoNote && !correction && (
        <View style={[styles.card, { paddingHorizontal: 16, paddingVertical: 12, borderWidth: 1, borderColor: autoNote.ok ? GREEN : AMBER }]}>
          <Text style={{ color: autoNote.ok ? GREEN : AMBER, fontWeight: '700', lineHeight: 20 }}>
            {autoNote.ok ? '✓ ' : '⚠ '}{autoNote.text}
          </Text>
          {!autoNote.ok && (
            <Text style={{ color: MUTED, marginTop: 6, lineHeight: 19 }}>
              Fix this below, then press Calculate Tips.
            </Text>
          )}
        </View>
      )}
      {!correction && activeShiftId && (barNotInPush.length > 0 || doubleDuty.length > 0 || bartendersOffBar.length > 0) && (
        <View style={[styles.card, { paddingHorizontal: 16, paddingVertical: 12, gap: 6, borderWidth: 1, borderColor: AMBER }]}>
          <Text style={{ color: AMBER, fontWeight: '700' }}>Needs a look before you pay</Text>
          {barNotInPush.map((id) => (
            <Text key={`bar-${id}`} style={{ color: MUTED, lineHeight: 19 }}>
              • {nameOf(id)} is on {barPots.find((p) => p.staffIds.includes(id))?.name ?? 'the bar'}, but Push has no punch or shift for them this night.
              Under Bar: type their hours, swap them for whoever worked, or remove them.
            </Text>
          ))}
          {bartendersOffBar.map((b) => (
            <View key={`off-${b.id}`} style={{ gap: 4 }}>
              <Text style={{ color: MUTED, lineHeight: 19 }}>
                • {nameOf(b.id)} worked as bartender tonight in Push ({b.hours}h) but isn't on a bar.
              </Text>
              {barPots.length > 0 && (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingLeft: 12 }}>
                  {barPots.map((p) => (
                    <Pressable key={p.name} disabled={barBusy} onPress={() => changeBarCrew(p.name, null, b.id)}>
                      <Text style={{ color: BLUE, fontWeight: '700' }}>Add to {p.name}</Text>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          ))}
          {doubleDuty.map((m) => (
            <Text key={`dd-${m.id}`} style={{ color: MUTED, lineHeight: 19 }}>
              • {m.name} managed and took tables tonight. Push has {pushHours[m.id]}h under one position. If part of that was serving,
              lower their hours under Support Staff to the managing hours. Their payout is held for approval either way.
            </Text>
          ))}
        </View>
      )}
      {correction && (
        <View style={[styles.card, { paddingHorizontal: 16, paddingVertical: 14, gap: 8, borderColor: AMBER, borderWidth: 1 }]}>
          <Text style={styles.cardTitle}>Correcting a paid shift</Text>
          <Text style={styles.staffRole}>
            {correction.name} · {formatDate(correction.date)}. Fix what was wrong (hours in Push, the report, who worked), then
            calculate and send. Mise works out who was underpaid or overpaid. Nothing is paid or taken back until the owner or a
            regional manager approves, and any repayment also needs the employee to accept it.
          </Text>
          <TextInput
            style={[styles.textInput, { textAlign: 'left', borderColor: BORDER, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }]}
            placeholder="What was wrong? e.g. Anna's hours were missing from Push"
            placeholderTextColor={MUTED}
            value={correctionReason}
            onChangeText={setCorrectionReason}
          />
          <Pressable onPress={exitCorrection} style={{ alignSelf: 'flex-start', paddingVertical: 4 }}>
            <Text style={{ color: BLUE, fontWeight: '700' }}>Cancel correction</Text>
          </Pressable>
        </View>
      )}

      {/* Tip-out rules (view only: set by the owner or regional manager) */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Tip-Out Rules</Text>
        <Text style={styles.cardSubtitle}>{rulesInfo}</Text>
        {tipRules.filter((r) => r.percent > 0).map((rule, i) => (
          <View key={`${rule.giver}-${rule.receiver}`}>
            {i > 0 && <View style={styles.divider} />}
            <Text style={[styles.staffRole, { paddingVertical: 8, paddingHorizontal: 16 }]}>{describeTipRule(rule)}</Text>
          </View>
        ))}
        <Text style={[styles.staffRole, { marginTop: 6, paddingHorizontal: 16, paddingBottom: 12, color: AMBER }]}>
          If this needs to be adjusted, please reach out to your regional manager.
        </Text>
      </View>

      {/* Shift Details */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Shift Details</Text>
        <View style={styles.field}>
          <Text style={styles.fieldLabel}>Shift Name</Text>
          <TextInput
            style={styles.textInput}
            placeholder="e.g. Friday Dinner"
            placeholderTextColor={MUTED}
            value={shiftName}
            onChangeText={(t) => { setShiftName(t); setSummary(null); }}
          />
        </View>
        <View style={styles.divider} />
        <View style={styles.field}>
          <Text style={styles.fieldLabel}>Date</Text>
          <TextInput
            style={styles.textInput}
            value={shiftDate}
            onChangeText={(t) => { setShiftDate(t); setSummary(null); }}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={MUTED}
          />
        </View>
        {activeShiftId && (
          <>
            <View style={styles.divider} />
            <View style={[styles.field, { alignItems: 'center' }]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.fieldLabel}>Hours from Push</Text>
                <Text style={[styles.staffRole, { color: hoursLocked ? MUTED : AMBER }]}>
                  {hoursLocked
                    ? `${pushInfo!.count} staff, ${Math.round(pushInfo!.totalHours * 10) / 10}h${pushInfo!.syncedAt ? ` · updated ${new Date(pushInfo!.syncedAt).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''} · Wrong punch? Fix it in Push, then refresh. Anyone not in Push can be typed in and goes to the regional manager for approval.`
                    : 'No Push hours for this date yet. Hours you type will be checked.'}
                </Text>
              </View>
              <Pressable onPress={refreshFromPush} disabled={refreshingPush} style={{ paddingHorizontal: 12, paddingVertical: 8, borderColor: BLUE, borderWidth: 1, borderRadius: 10 }}>
                {refreshingPush ? <ActivityIndicator size="small" color={BLUE} /> : <Text style={{ color: BLUE, fontWeight: '700' }}>Refresh from Push</Text>}
              </Pressable>
            </View>
          </>
        )}
      </View>

      {/* Sales & tips status, unlinked Push people, odd hours */}
      {activeShiftId && (
        <View style={[styles.card, { paddingHorizontal: 16, paddingVertical: 12, gap: 10 }]}>
          <View style={{ gap: 2 }}>
            <Text style={styles.fieldLabel}>Sales & tips from report</Text>
            <Text style={[styles.staffRole, { color: reportStatus === 'loaded' ? MUTED : AMBER }]}>
              {reportStatusText || 'Checking…'}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
            <Pressable
              onPress={refreshEverything}
              disabled={refreshingAll || refreshingPush}
              style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: BLUE, borderRadius: 10 }}>
              {refreshingAll ? <ActivityIndicator size="small" color={WHITE} /> : <Text style={{ color: WHITE, fontWeight: '700' }}>Refresh Push & report</Text>}
            </Pressable>
            <Pressable
              onPress={() => refreshReport()}
              disabled={refreshingAll}
              style={{ paddingHorizontal: 12, paddingVertical: 8, borderColor: BLUE, borderWidth: 1, borderRadius: 10 }}>
              <Text style={{ color: BLUE, fontWeight: '700' }}>Refresh report</Text>
            </Pressable>
            {reportStatus !== 'loaded' && (
              <Pressable
                onPress={() => router.push('/(manager)/reports')}
                style={{ paddingHorizontal: 12, paddingVertical: 8, borderColor: BLUE, borderWidth: 1, borderRadius: 10 }}>
                <Text style={{ color: BLUE, fontWeight: '700' }}>{reportStatus === 'waiting' ? 'Confirm in Daily Report' : 'Upload in Daily Report'}</Text>
              </Pressable>
            )}
          </View>

          {unlinkedPush.length > 0 && (
            <View style={{ gap: 8 }}>
              <View style={styles.divider} />
              <Text style={styles.fieldLabel}>Push hours not linked to anyone in Mise</Text>
              <Text style={styles.staffRole}>
                Link each person once and their hours load every night from then on.
              </Text>
              {unlinkedPush.map((e) => (
                <View key={e.push_key || e.employee_name} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Text style={[styles.staffRole, { flex: 1, color: AMBER }]}>
                    Push has {e.hours}h for {e.employee_name}, who isn't linked to anyone in Mise.
                  </Text>
                  <Pressable
                    onPress={() => { setLinkTarget(e); setLinkSearch(''); }}
                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderColor: BLUE, borderWidth: 1, borderRadius: 10 }}>
                    <Text style={{ color: BLUE, fontWeight: '700' }}>Link</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          )}

          {oddHours.length > 0 && (
            <View style={{ gap: 6 }}>
              <View style={styles.divider} />
              <Text style={styles.fieldLabel}>Check these hours</Text>
              {oddHours.map((p) => (
                <Text key={p.id} style={[styles.staffRole, { color: AMBER }]}>
                  {p.name}: {p.h}h — {p.h < ODD_HOURS_MIN ? 'under 30 minutes' : 'over 12 hours'}. Check the punch in Push, then refresh.
                </Text>
              ))}
            </View>
          )}
        </View>
      )}

      {/* Find people */}
      {!loadingStaff && (
        <View style={[styles.card, { paddingHorizontal: 16, paddingVertical: 12, gap: 10 }]}>
          <TextInput
            style={[styles.textInput, { textAlign: 'left', borderColor: BORDER, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }]}
            placeholder="Search staff by name"
            placeholderTextColor={MUTED}
            value={staffSearch}
            onChangeText={setStaffSearch}
            autoCapitalize="none"
          />
          {activeShiftId && (
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Text style={styles.staffRole}>Only show who worked this shift</Text>
              <Switch
                value={onlyWorked}
                onValueChange={setOnlyWorked}
                trackColor={{ false: BORDER, true: BLUE_DIM }}
                thumbColor={onlyWorked ? BLUE : MUTED}
              />
            </View>
          )}
        </View>
      )}

      {/* Servers */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Servers</Text>
        {loadingStaff ? (
          <ActivityIndicator color={BLUE} style={{ marginVertical: 20 }} />
        ) : servers.length === 0 ? (
          <Text style={styles.emptyText}>
            No servers found. Add server staff in the Staff tab.
          </Text>
        ) : isDesktop ? (
          <>
            {serversTableHeader}
            {serversDesktopRows}
          </>
        ) : (
          servers.filter(shown).map((s, index) => (
            <View key={s.id}>
              {index > 0 && <View style={styles.divider} />}
              <View style={[styles.serverBlock, !s.included && styles.mutedBlock]}>
                <View style={styles.serverHeader}>
                  <Text style={[styles.staffName, !s.included && { color: MUTED }]}>
                    {ROLE_EMOJIS.server} {s.name}
                  </Text>
                  <Switch
                    value={s.included}
                    onValueChange={() => toggleServer(s.id)}
                    trackColor={{ false: BORDER, true: BLUE_DIM }}
                    thumbColor={s.included ? BLUE : MUTED}
                  />
                </View>
                {s.included && (
                  <View style={styles.serverInputs}>
                    <View style={styles.inputGroup}>
                      <View style={styles.inputLabelRow}>
                        <Text style={styles.inputLabel}>Sales ($)</Text>
                        {squirrelFilledIds.has(s.id) && (
                          <Text style={styles.pushBadge}>SQ</Text>
                        )}
                      </View>
                      <TextInput
                        style={[styles.smallInput, squirrelFilledIds.has(s.id) && styles.smallInputSquirrel]}
                        placeholder="0.00"
                        placeholderTextColor={MUTED}
                        value={s.sales}
                        onChangeText={(t) => updateServer(s.id, 'sales', t)}
                        keyboardType="decimal-pad"
                      />
                    </View>
                    <View style={styles.inputGroup}>
                      <Text style={styles.inputLabel}>Tips ($)</Text>
                      <TextInput
                        style={styles.smallInput}
                        placeholder="0.00"
                        placeholderTextColor={MUTED}
                        value={s.tipsEarned}
                        onChangeText={(t) => updateServer(s.id, 'tipsEarned', t)}
                        keyboardType="decimal-pad"
                      />
                    </View>
                    <View style={styles.inputGroup}>
                      <View style={styles.inputLabelRow}>
                        <Text style={styles.inputLabel}>Hours</Text>
                        {pushFilledIds.has(s.id) && (
                          <Text style={[styles.pushBadge, hoursSourceOf(s.id) === 'no_punch' && { color: AMBER }]}>{hoursTag(s.id)}</Text>
                        )}
                      </View>
                      <TextInput
                        style={[styles.smallInput, pushFilledIds.has(s.id) && styles.smallInputPush]}
                        placeholder="0"
                        placeholderTextColor={MUTED}
                        value={s.hoursWorked}
                        onChangeText={(t) => updateServer(s.id, 'hoursWorked', t)}
                        keyboardType="decimal-pad"
                        editable={!(hoursLocked && pushFilledIds.has(s.id))}
                      />
                    </View>
                  </View>
                )}
              </View>
            </View>
          ))
        )}
      </View>

      {/* Bar: crews from the confirmed report, hours from Push */}
      {barPots.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Bar</Text>
          <Text style={styles.cardSubtitle}>
            Bar tips and the servers' bar tip-out are split by hours. Bartenders don't share the house pool.
            {tipRules.filter((r) => r.giver === 'bar' && r.percent > 0).map((r) => ` ${describeTipRule(r)}`).join('')}
          </Text>
          {barPots.map((p) => (
            <View key={p.name} style={{ marginTop: 10 }}>
              <View style={[styles.staffRoleRow, { paddingHorizontal: 16 }]}>
                <Text style={styles.staffName}>🍸 {p.name}</Text>
                <Text style={styles.reportTipsNote}>  ${centsToDisplay(p.tipsCents)} tips</Text>
              </View>
              {p.staffIds.length === 0 && (
                <Text style={[styles.staffRole, { color: AMBER, paddingHorizontal: 16 }]}>
                  No bartenders added. Reopen the report in Daily Report and add them.
                </Text>
              )}
              {[...p.staffIds]
                .sort((a, b) => byName(
                  { name: directory.find((d) => d.id === a)?.name ?? '' },
                  { name: directory.find((d) => d.id === b)?.name ?? '' },
                ))
                .map((id) => {
                const person = directory.find((d) => d.id === id);
                return (
                  <View key={id} style={styles.staffRow}>
                    <View style={styles.staffInfo}>
                      <Text style={styles.staffName}>{person?.name ?? 'Unknown'}</Text>
                      <View style={styles.staffRoleRow}>
                        <Text style={styles.staffRole}>On {p.name}</Text>
                        {pushFilledIds.has(id) && <Text style={[styles.pushBadge, hoursSourceOf(id) === 'no_punch' && { color: AMBER }]}>{hoursTag(id)}</Text>}
                      </View>
                      {barNotInPush.includes(id) && !correction && (
                        <View style={{ marginTop: 4 }}>
                          <Text style={[styles.staffRole, { color: AMBER }]}>
                            No punch or shift in Push this night. Type their hours (held for approval), swap them for whoever worked, or remove them.
                          </Text>
                          <View style={{ flexDirection: 'row', gap: 18, marginTop: 6 }}>
                            <Pressable
                              disabled={barBusy}
                              onPress={() => setSwapFor(swapFor?.id === id && swapFor.pot === p.name ? null : { pot: p.name, id })}
                            >
                              <Text style={{ color: BLUE, fontWeight: '700' }}>{swapFor?.id === id && swapFor.pot === p.name ? 'Close ▴' : 'Swap ▾'}</Text>
                            </Pressable>
                            <Pressable disabled={barBusy} onPress={() => changeBarCrew(p.name, id, null)}>
                              <Text style={{ color: BLUE, fontWeight: '700' }}>Remove</Text>
                            </Pressable>
                          </View>
                          {swapFor?.id === id && swapFor.pot === p.name && (
                            <View style={{ marginTop: 8, gap: 10 }}>
                              {swapOptions.length === 0 && (
                                <Text style={styles.staffRole}>Nobody else not already paid has Push hours this night. Type their hours instead.</Text>
                              )}
                              {swapOptions.map((o) => (
                                <Pressable key={o.id} disabled={barBusy} onPress={() => changeBarCrew(p.name, id, o.id)}>
                                  <Text style={styles.staffName}>
                                    {o.name}
                                    <Text style={styles.staffRole}>  {o.role ? `${o.role} · ` : ''}{o.hours}h in Push</Text>
                                  </Text>
                                </Pressable>
                              ))}
                            </View>
                          )}
                        </View>
                      )}
                    </View>
                    <TextInput
                      style={[styles.hoursInput, pushFilledIds.has(id) && styles.hoursInputPush]}
                      placeholder="hrs"
                      placeholderTextColor={MUTED}
                      value={barHours[id] ?? ''}
                      onChangeText={(t) => updateBarHours(id, t)}
                      keyboardType="decimal-pad"
                      editable={!(hoursLocked && pushFilledIds.has(id))}
                    />
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      )}

      {/* Support Staff (anyone on a bar tonight is listed under Bar instead) */}
      {!loadingStaff && supportStaff.some((s) => !barCrewIds.has(s.id)) && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Support Staff</Text>
          <Text style={styles.cardSubtitle}>Hours worked determines house pool share. Bartenders switched on here share the servers' bar tip-out instead.</Text>
          {supportStaff.filter((s) => !barCrewIds.has(s.id) && shown(s)).map((s, index) => (
            <View key={s.id}>
              {index > 0 && <View style={styles.divider} />}
              <View style={[styles.staffRow, !s.included && styles.mutedBlock]}>
                <View style={styles.staffInfo}>
                  <Text style={[styles.staffName, !s.included && { color: MUTED }]}>
                    {ROLE_EMOJIS[s.role] ?? ''} {s.name}
                  </Text>
                  <View style={styles.staffRoleRow}>
                    <Text style={styles.staffRole}>{ROLE_LABELS[s.role] ?? s.role}{s.tonight ? ' tonight (Push)' : ''}</Text>
                    {pushFilledIds.has(s.id) && (
                      <Text style={[styles.pushBadge, hoursSourceOf(s.id) === 'no_punch' && { color: AMBER }]}>{hoursTag(s.id)}</Text>
                    )}
                  </View>
                  {s.reportTipsCents > 0 && (
                    <Text style={styles.reportTipsNote}>
                      + ${centsToDisplay(s.reportTipsCents)} tips from report
                    </Text>
                  )}
                </View>
                <TextInput
                  style={[styles.hoursInput, !s.included && styles.hoursInputDisabled, pushFilledIds.has(s.id) && styles.hoursInputPush]}
                  placeholder="hrs"
                  placeholderTextColor={MUTED}
                  value={s.hoursWorked}
                  onChangeText={(t) => updateSupportHours(s.id, t)}
                  keyboardType="decimal-pad"
                  editable={s.included && !(hoursLocked && pushFilledIds.has(s.id))}
                />
                <Switch
                  value={s.included}
                  onValueChange={() => toggleSupport(s.id)}
                  trackColor={{ false: BORDER, true: BLUE_DIM }}
                  thumbColor={s.included ? BLUE : MUTED}
                />
              </View>
            </View>
          ))}
        </View>
      )}

      {/* Calculate Button */}
      <Pressable style={styles.calcBtn} onPress={() => handleCalculate()}>
        <Text style={styles.calcBtnText}>Calculate</Text>
      </Pressable>
    </>
  );

  const resultsPanel = summary && housePoolAllocations ? (
    <View style={styles.resultsSection}>
      <Text style={styles.resultsTitle}>Results</Text>

      {[...summary.perServerBreakdown].sort(byName).map((s, index) => (
        <View
          key={s.id}
          style={[
            styles.resultCard,
            index < summary.perServerBreakdown.length - 1 && styles.resultCardBorder,
          ]}>
          <View style={styles.resultHeaderRow}>
            <Text style={styles.resultName}>{s.name}</Text>
            <Text style={[styles.resultAmount, s.tipsKept - serverCashKept(s.id) < 0 && { color: RED }]}>
              {s.tipsKept - serverCashKept(s.id) < 0
                ? `Owes $${centsToDisplay(serverCashKept(s.id) - s.tipsKept)}`
                : `$${centsToDisplay(s.tipsKept - serverCashKept(s.id))}`}
            </Text>
          </View>
          <Text style={styles.resultMeta}>
            ${centsToDisplay(s.sales)} sales{serverComps(s.id) > 0 ? ` (${'$' + centsToDisplay(serverComps(s.id))} comps, no tip-out)` : ''} · ${centsToDisplay(s.tipsEarned)} earned
          </Text>
          {s.directTipOuts.map((t) => (
            <View key={t.role} style={styles.tipOutRow}>
              <Text style={styles.tipOutLabel}>
                → {ROLE_LABELS[t.role] ?? t.role} tip-out ({t.percentage}%)
              </Text>
              <Text style={styles.tipOutAmount}>−${centsToDisplay(t.amount)}</Text>
            </View>
          ))}
          {s.housePoolContribution > 0 && (
            <View style={styles.tipOutRow}>
              <Text style={styles.tipOutLabel}>→ Pool contribution</Text>
              <Text style={styles.tipOutAmount}>
                −${centsToDisplay(s.housePoolContribution)}
              </Text>
            </View>
          )}
          {serverCashKept(s.id) > 0 && (
            <View style={styles.tipOutRow}>
              <Text style={styles.tipOutLabel}>→ Cash kept on the night</Text>
              <Text style={styles.tipOutAmount}>−${centsToDisplay(serverCashKept(s.id))}</Text>
            </View>
          )}
          {s.tipsKept - serverCashKept(s.id) < 0 && (
            <Text style={[styles.tipOutLabel, { color: RED, marginTop: 4 }]}>
              Kept more cash than they're owed: collect ${centsToDisplay(serverCashKept(s.id) - s.tipsKept)} from them. Mise pays them nothing for this night.
            </Text>
          )}
        </View>
      ))}

      <View style={styles.totalRow}>
        <View>
          <Text style={styles.totalLabel}>Mise pays servers</Text>
          <Text style={styles.totalSub}>After all tip-outs and cash kept on the night</Text>
        </View>
        <Text style={styles.totalAmount}>
          ${centsToDisplay(summary.perServerBreakdown.reduce((t, s) => t + Math.max(0, s.tipsKept - serverCashKept(s.id)), 0))}
        </Text>
      </View>

      {supportStaff.some((s) => s.included && s.reportTipsCents > 0) && (
        <View style={styles.poolCard}>
          <Text style={styles.poolCardTitle}>Tips From the Report</Text>
          {supportStaff
            .filter((s) => s.included && s.reportTipsCents > 0)
            .map((s, i) => (
              <View key={s.id}>
                {i > 0 && <View style={styles.divider} />}
                <View style={styles.poolRow}>
                  <View>
                    <Text style={styles.poolName}>{ROLE_EMOJIS[s.role] ?? ''} {s.name}</Text>
                    <Text style={styles.poolMeta}>Own tips on the end-of-night report</Text>
                  </View>
                  <Text style={styles.poolAmount}>${centsToDisplay(s.reportTipsCents)}</Text>
                </View>
              </View>
            ))}
        </View>
      )}

      {barResult && (barResult.tipOutCents > 0 || barResult.pots.length > 0) && (
        <View style={styles.poolCard}>
          <Text style={styles.poolCardTitle}>Bar</Text>
          {barResult.pots.map((p) => (
            <View key={p.name} style={{ marginBottom: 8 }}>
              <View style={styles.poolRow}>
                <Text style={styles.poolName}>🍸 {p.name} tips</Text>
                <Text style={styles.poolAmount}>${centsToDisplay(p.tipsCents)}</Text>
              </View>
              {p.outs.filter((o) => o.cents > 0).map((o) => (
                <View key={o.receiver} style={styles.tipOutRow}>
                  <Text style={styles.tipOutLabel}>
                    → To the {o.receiver === 'house_pool' ? 'house pool' : o.receiver} ({o.percent}% of bar sales)
                  </Text>
                  <Text style={styles.tipOutAmount}>−${centsToDisplay(o.cents)}</Text>
                </View>
              ))}
              {p.cashKeptCents > 0 && (
                <View style={styles.tipOutRow}>
                  <Text style={styles.tipOutLabel}>→ Tips the bar already took in cash</Text>
                  <Text style={styles.tipOutAmount}>−${centsToDisplay(p.cashKeptCents)}</Text>
                </View>
              )}
              {p.owesCents > 0 && (
                <Text style={[styles.tipOutLabel, { color: AMBER, marginTop: 4 }]}>
                  The bar already took its tips in cash, so its ${centsToDisplay(p.owesCents)} tip-out comes off the bartenders' share of the servers' tip-out.
                </Text>
              )}
              {[...p.shares].sort(byName).map((a) => (
                <View key={a.staffId} style={styles.poolRow}>
                  <Text style={styles.poolMeta}>   {a.name} · {a.hoursWorked}h</Text>
                  <Text style={styles.poolMeta}>${centsToDisplay(a.calculatedAmount)}</Text>
                </View>
              ))}
            </View>
          ))}
          {barResult.tipOutCents > 0 && (
            <View>
              <View style={styles.divider} />
              <View style={styles.poolRow}>
                <Text style={styles.poolName}>Bar tip-out from servers</Text>
                <Text style={styles.poolAmount}>${centsToDisplay(barResult.tipOutCents)}</Text>
              </View>
              {[...barResult.tipOutShares].sort(byName).map((a) => (
                <View key={a.staffId} style={styles.poolRow}>
                  <Text style={styles.poolMeta}>   {a.name} · {a.hoursWorked}h</Text>
                  <Text style={styles.poolMeta}>${centsToDisplay(a.calculatedAmount)}</Text>
                </View>
              ))}
            </View>
          )}
        </View>
      )}

      {Object.keys(directTipOutTotals).some((role) => role !== 'bartender' && role !== 'kitchen') && (
        <View style={styles.poolCard}>
          <Text style={styles.poolCardTitle}>Direct Tip-Outs</Text>
          {Object.entries(directTipOutTotals).filter(([role]) => role !== 'bartender' && role !== 'kitchen').map(([role, amount], i) => (
            <View key={role}>
              {i > 0 && <View style={styles.divider} />}
              <View style={styles.poolRow}>
                <Text style={styles.poolName}>
                  {ROLE_EMOJIS[role] ?? ''} {ROLE_LABELS[role] ?? role}s (split equally)
                </Text>
                <Text style={styles.poolAmount}>${centsToDisplay(amount)}</Text>
              </View>
            </View>
          ))}
        </View>
      )}

      {barResult && barResult.kitchenCents > 0 && (
        <View style={styles.poolCard}>
          <View style={styles.poolCardHeader}>
            <Text style={styles.poolCardTitle}>Kitchen</Text>
            <Text style={styles.poolCardTotal}>${centsToDisplay(barResult.kitchenCents)}</Text>
          </View>
          {[...barResult.kitchenShares].sort(byName).map((a, i) => (
            <View key={a.staffId}>
              {i > 0 && <View style={styles.divider} />}
              <View style={styles.poolRow}>
                <View>
                  <Text style={styles.poolName}>{a.name}</Text>
                  <Text style={styles.poolMeta}>{a.hoursWorked}h</Text>
                </View>
                <Text style={styles.poolAmount}>${centsToDisplay(a.calculatedAmount)}</Text>
              </View>
            </View>
          ))}
        </View>
      )}

      {(barResult?.poolCents ?? 0) > 0 && (
        <View style={styles.poolCard}>
          <View style={styles.poolCardHeader}>
            <Text style={styles.poolCardTitle}>House Pool</Text>
            <Text style={styles.poolCardTotal}>
              ${centsToDisplay(barResult?.poolCents ?? 0)}
            </Text>
          </View>
          {housePoolAllocations.length === 0 ? (
            <Text style={styles.emptyText}>
              No support staff on shift — pool unallocated.
            </Text>
          ) : (
            [...housePoolAllocations].sort(byName).map((a, i) => (
              <View key={a.staffId}>
                {i > 0 && <View style={styles.divider} />}
                <View style={styles.poolRow}>
                  <View>
                    <Text style={styles.poolName}>{a.name}</Text>
                    <Text style={styles.poolMeta}>
                      {a.hoursWorked}h
                      {tipRules.find((r) => r.receiver === 'house_pool')?.split === 'equal' ? ' · equal share' : ' · by hours'}
                    </Text>
                  </View>
                  <Text style={styles.poolAmount}>
                    ${centsToDisplay(a.calculatedAmount)}
                  </Text>
                </View>
              </View>
            ))
          )}
        </View>
      )}

      <Pressable
        style={[styles.payoutBtn, saving && styles.payoutBtnDisabled]}
        onPress={handleSavePress}
        disabled={saving}>
        {saving ? (
          <ActivityIndicator color="#09100e" />
        ) : (
          <Text style={styles.payoutBtnText}>{correction ? 'Send correction for approval' : 'Save & Pay Out'}</Text>
        )}
      </Pressable>
    </View>
  ) : null;

  return (
    <SafeAreaView style={styles.safe}>
      {showBanner && (
        <Animated.View style={[styles.successBanner, { opacity: successOpacity }]} pointerEvents="none">
          <Text style={styles.successBannerText}>✓ Shift saved and paid out!</Text>
        </Animated.View>
      )}
      {showPushBanner && (
        <Animated.View style={[styles.pushLabourBanner, { opacity: pushBannerOpacity }]} pointerEvents="none">
          <Text style={styles.pushLabourBannerText}>{pushBannerMsg}</Text>
        </Animated.View>
      )}
      {/* KeyboardAvoidingView: only apply padding behavior on iOS — on web/Android
          the 'height' behavior can add a blocking div layer over content */}
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={[styles.content, isDesktop && styles.contentDesktop]}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}>

          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerRow}>
              <Text style={styles.title}>Calculate Tips</Text>
              <Pressable
                style={styles.newShiftBtn}
                onPress={openNewShiftModal}>
                <Text style={styles.newShiftBtnText}>+ New Shift</Text>
              </Pressable>
            </View>
            <Text style={styles.subtitle}>Enter each server's sales and tips earned</Text>
          </View>

          {loadingShift && (
            <View style={[styles.loadedBanner, { flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
              <ActivityIndicator color={BLUE} />
              <Text style={styles.loadedBannerText}>Loading this shift: hours from Push and the end-of-night report…</Text>
            </View>
          )}
          <View pointerEvents={loadingShift ? 'none' : 'auto'} style={{ gap: 20, opacity: loadingShift ? 0.45 : 1 }}>
            {formPanel}
            {resultsPanel}
          </View>

        </ScrollView>
      </KeyboardAvoidingView>

      {/* ── Link a Push person to a Mise staff member ───────────────────────── */}
      <Modal
        visible={!!linkTarget}
        transparent
        animationType="fade"
        onRequestClose={() => setLinkTarget(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <View style={{ backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 18, padding: 20, width: '100%', maxWidth: 480, maxHeight: '85%', gap: 12 }}>
            <Text style={styles.cardTitle}>Link {linkTarget?.employee_name}</Text>
            <Text style={styles.staffRole}>
              Who is {linkTarget?.employee_name} in Mise? Push has {linkTarget?.hours}h for them on this date. Mise remembers this link for every night after.
            </Text>
            <TextInput
              style={[styles.textInput, { textAlign: 'left', borderColor: BORDER, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }]}
              placeholder="Search staff by name"
              placeholderTextColor={MUTED}
              value={linkSearch}
              onChangeText={setLinkSearch}
            />
            <ScrollView style={{ maxHeight: 360 }}>
              {linkCandidates.map((s) => (
                <Pressable
                  key={s.id}
                  disabled={linking}
                  onPress={() => linkTarget && linkPushPerson(linkTarget, s)}
                  style={{ paddingVertical: 10, borderBottomColor: BORDER, borderBottomWidth: 1 }}>
                  <Text style={{ color: WHITE, fontWeight: '600' }}>{s.name}</Text>
                </Pressable>
              ))}
              {linkCandidates.length === 0 && (
                <Text style={styles.staffRole}>No staff match that search. Add them in Staff first.</Text>
              )}
            </ScrollView>
            <Pressable
              onPress={() => setLinkTarget(null)}
              disabled={linking}
              style={{ borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center' }}>
              {linking ? <ActivityIndicator size="small" color={BLUE} /> : <Text style={{ color: BLUE, fontWeight: '700' }}>Cancel</Text>}
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* ── New Shift Modal ─────────────────────────────────────────────────── */}
      {/* Changes made by hand: say why; those payouts wait for approval */}
      <Modal
        visible={!!approvalFlags}
        transparent
        animationType="fade"
        onRequestClose={() => setApprovalFlags(null)}
      >
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center', padding: 20 }}>
          <View style={{ backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 18, padding: 20, width: '100%', maxWidth: 560, maxHeight: '90%', gap: 12 }}>
            <Text style={styles.modalTitle}>{Object.keys(approvalFlags ?? {}).length ? 'Changes need approval' : 'Someone who worked is switched off'}</Text>
            {Object.keys(approvalFlags ?? {}).length > 0 && (
              <Text style={[styles.staffRole, { lineHeight: 19 }]}>
                These were changed or added by hand, so their payouts wait for your regional manager's approval.
                Everyone else is paid as normal.
              </Text>
            )}
            <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ gap: 10 }}>
              {switchedOff.length > 0 && (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.staffRole, { lineHeight: 19 }]}>
                    Switched off, but Push or the report says they worked. They won't be paid for this shift, and your regional manager is told why.
                  </Text>
                  {switchedOff.map((p) => (
                    <Text key={p.id} style={[styles.staffRole, { color: AMBER }]}>• {p.name}: {p.why}</Text>
                  ))}
                </View>
              )}
              {Object.entries(approvalFlags ?? {}).map(([id, f]) => (
                <View key={id} style={{ gap: 2 }}>
                  <Text style={styles.staffName}>{f.name}</Text>
                  {f.changes.map((c, i) => (
                    <Text key={i} style={[styles.staffRole, { color: AMBER }]}>• {c}</Text>
                  ))}
                </View>
              ))}
            </ScrollView>
            <Text style={styles.fieldLabel}>Why? (your regional manager sees this)</Text>
            <TextInput
              style={[styles.textInput, { textAlign: 'left', borderColor: BORDER, borderWidth: 1, borderRadius: 10, padding: 10, minHeight: 70 }]}
              value={approvalReason}
              onChangeText={setApprovalReason}
              placeholder="e.g. Ainsley's sales were rung in on Aine's account"
              placeholderTextColor={MUTED}
              multiline
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable
                style={{ flex: 1, borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center' }}
                onPress={() => setApprovalFlags(null)}
              >
                <Text style={{ color: BLUE, fontWeight: '700' }}>Go back</Text>
              </Pressable>
              <Pressable
                style={{ flex: 1, backgroundColor: approvalReason.trim().length >= 5 ? BLUE : BORDER, borderRadius: 10, paddingVertical: 12, alignItems: 'center' }}
                disabled={approvalReason.trim().length < 5}
                onPress={() => {
                  const flags = approvalFlags ?? {};
                  const reason = approvalReason.trim();
                  setApprovalFlags(null);
                  handleSaveAndPayout(
                    Object.keys(flags).length ? { flags, reason } : null,
                    switchedOff.length ? { people: switchedOff, reason } : null,
                  );
                }}
              >
                <Text style={{ color: '#ffffff', fontWeight: '800' }}>
                  {Object.keys(approvalFlags ?? {}).length ? 'Save, hold these for approval' : 'Save'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={modalVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setModalVisible(false)}>
        <SafeAreaView style={styles.modalSafe}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
            <ScrollView
              style={styles.modalScroll}
              contentContainerStyle={styles.modalContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}>

              {/* Modal header */}
              <View style={styles.modalHeader}>
                <Text style={styles.modalTitle}>New Shift</Text>
                <Pressable
                  style={styles.closeBtn}
                  onPress={() => setModalVisible(false)}>
                  <Text style={styles.closeBtnText}>✕</Text>
                </Pressable>
              </View>
              <Text style={styles.modalSubtitle}>
                Set up tonight's shift and pre-load sales before calculating tips
              </Text>

              {/* Shift name */}
              <View style={styles.modalCard}>
                <Text style={styles.modalCardTitle}>Shift Details</Text>
                <View style={styles.modalField}>
                  <Text style={styles.modalFieldLabel}>Shift Name</Text>
                  <TextInput
                    style={styles.modalTextInput}
                    placeholder="e.g. Saturday Dinner"
                    placeholderTextColor={MUTED}
                    value={newShiftName}
                    onChangeText={setNewShiftName}
                  />
                </View>
                <View style={styles.modalDivider} />
                <View style={styles.modalField}>
                  <Text style={styles.modalFieldLabel}>Date</Text>
                  <TextInput
                    style={styles.modalTextInput}
                    value={newShiftDate}
                    onChangeText={setNewShiftDate}
                    placeholder="YYYY-MM-DD"
                    placeholderTextColor={MUTED}
                  />
                </View>
              </View>

              {/* Staff multi-select */}
              <View style={styles.modalCard}>
                <Text style={styles.modalCardTitle}>
                  Staff on Tonight's Shift
                  {selectedIds.size > 0 && (
                    <Text style={styles.modalCardCount}>  {selectedIds.size} selected</Text>
                  )}
                </Text>

                {loadingStaff ? (
                  <ActivityIndicator color={BLUE} style={{ marginVertical: 16 }} />
                ) : allStaff.length === 0 ? (
                  <Text style={styles.emptyText}>No staff found for this location.</Text>
                ) : (
                  [...allStaff].sort(byName).map((s, index) => {
                    const isSelected = selectedIds.has(s.id);
                    const isServer = SERVER_ROLES.has(s.role);
                    return (
                      <View key={s.id}>
                        {index > 0 && <View style={styles.modalDivider} />}
                        <Pressable
                          style={[styles.staffSelectRow, isSelected && styles.staffSelectRowActive]}
                          onPress={() => toggleStaffSelection(s.id)}>
                          {/* Checkbox */}
                          <View style={[styles.checkbox, isSelected && styles.checkboxActive]}>
                            {isSelected && <Text style={styles.checkmark}>✓</Text>}
                          </View>
                          <View style={styles.staffSelectInfo}>
                            <Text style={[styles.staffSelectName, isSelected && { color: WHITE }]}>
                              {ROLE_EMOJIS[s.role] ?? ''} {s.name}
                            </Text>
                            <Text style={styles.staffSelectRole}>
                              {ROLE_LABELS[s.role] ?? s.role}
                            </Text>
                          </View>
                        </Pressable>

                        {/* Sales input for servers when selected */}
                        {isServer && isSelected && (
                          <View style={styles.salesInputRow}>
                            <Text style={styles.salesInputLabel}>Sales ($)</Text>
                            <TextInput
                              style={styles.salesInput}
                              placeholder="0.00"
                              placeholderTextColor={MUTED}
                              value={modalSales[s.id] ?? ''}
                              onChangeText={(v) => updateModalSales(s.id, v)}
                              keyboardType="decimal-pad"
                            />
                          </View>
                        )}
                      </View>
                    );
                  })
                )}
              </View>

              {/* Save */}
              <Pressable
                style={[styles.modalSaveBtn, creatingShift && styles.payoutBtnDisabled]}
                onPress={handleCreateShift}
                disabled={creatingShift}>
                {creatingShift ? (
                  <ActivityIndicator color={BG} />
                ) : (
                  <Text style={styles.modalSaveBtnText}>Create Shift</Text>
                )}
              </Pressable>

            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: BG },
  successBanner: {
    position: 'absolute',
    top: 16,
    left: 20,
    right: 20,
    zIndex: 100,
    backgroundColor: '#16a34a',
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
  },
  successBannerText: { color: '#ffffff', fontSize: 15, fontWeight: '700' },
  pushLabourBanner: {
    position: 'absolute',
    top: 16,
    left: 20,
    right: 20,
    zIndex: 100,
    backgroundColor: '#0f1f2e',
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: BLUE_BORDER,
  },
  pushLabourBannerText: { color: BLUE, fontSize: 14, fontWeight: '700' },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 48, gap: 20 },
  contentDesktop: { paddingHorizontal: 32 },

  // Desktop two-pane layout
  desktopPanes: {
    flexDirection: 'row',
    gap: 24,
    alignItems: 'flex-start',
  },
  desktopFormPane: {
    flex: 1,
    gap: 20,
  },
  desktopResultsPane: {
    width: 380,
    flexShrink: 0,
  },

  // Desktop server table
  tableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: '#0e1a14',
    gap: 8,
  },
  tableHeaderCell: {
    fontSize: 11,
    fontWeight: '700',
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  desktopServerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  tableInput: {
    fontSize: 14,
    fontWeight: '700',
    color: BLUE,
    backgroundColor: '#0e1a14',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 8,
    paddingVertical: 6,
    textAlign: 'center',
  },

  // Header
  header: { gap: 4 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  title: { fontSize: 26, fontWeight: '800', color: WHITE, letterSpacing: -0.5 },
  subtitle: { fontSize: 14, color: MUTED },

  // New Shift button
  newShiftBtn: {
    backgroundColor: BLUE,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  newShiftBtnText: { fontSize: 13, fontWeight: '700', color: '#ffffff', letterSpacing: 0.1 },

  // Pending shifts
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  pendingInfo: { flex: 1, gap: 3 },
  pendingName: { fontSize: 15, fontWeight: '700', color: WHITE },
  pendingMeta: { fontSize: 12, color: MUTED },
  loadBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: '#0e1a14',
  },
  loadBtnActive: {
    backgroundColor: BLUE_DIM,
    borderColor: BLUE_BORDER,
  },
  loadBtnText: { fontSize: 13, fontWeight: '700', color: MUTED },
  loadBtnTextActive: { color: BLUE },

  // Loaded banner
  loadedBanner: {
    backgroundColor: BLUE_DIM,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: BLUE_BORDER,
  },
  loadedBannerText: { fontSize: 13, fontWeight: '600', color: BLUE, lineHeight: 18 },

  // Card
  card: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: BORDER,
    overflow: 'hidden',
    paddingVertical: 4,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: MUTED,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  cardSubtitle: {
    fontSize: 12,
    color: MUTED,
    paddingHorizontal: 16,
    paddingBottom: 10,
    marginTop: -8,
  },
  divider: { height: 1, backgroundColor: BORDER, marginHorizontal: 16 },

  // Tip-out rule row
  ruleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
    gap: 8,
  },
  ruleRole: { fontSize: 14, fontWeight: '600', color: WHITE, flex: 1 },
  rulePct: { fontSize: 13, color: MUTED },
  ruleBadge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  badgeTeal: { backgroundColor: 'rgba(65, 105, 225, 0.12)' },
  badgeAmber: { backgroundColor: 'rgba(245,158,11,0.12)' },
  ruleBadgeText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
  badgeTealText: { color: BLUE },
  badgeAmberText: { color: AMBER },

  // Field row (shift details)
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  fieldLabel: { fontSize: 15, fontWeight: '600', color: WHITE, flex: 1 },
  textInput: {
    fontSize: 15,
    fontWeight: '600',
    color: BLUE,
    textAlign: 'right',
    minWidth: 100,
    padding: 0,
  },

  // Server block
  serverBlock: { paddingHorizontal: 16, paddingVertical: 12 },
  mutedBlock: { opacity: 0.45 },
  serverHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  serverInputs: { flexDirection: 'row', gap: 10 },
  inputGroup: { flex: 1, gap: 5 },
  inputLabel: { fontSize: 11, fontWeight: '600', color: MUTED, textTransform: 'uppercase', letterSpacing: 0.4 },
  smallInput: {
    fontSize: 14,
    fontWeight: '700',
    color: BLUE,
    backgroundColor: '#0e1a14',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 8,
    paddingVertical: 7,
    textAlign: 'center',
  },

  // Support staff row
  staffRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  staffInfo: { flex: 1, gap: 2 },
  staffName: { fontSize: 15, fontWeight: '700', color: WHITE },
  staffRole: { fontSize: 12, color: MUTED, fontWeight: '500' },
  reportTipsNote: { fontSize: 12, color: BLUE, fontWeight: '700', marginTop: 3 },
  hoursInput: {
    fontSize: 15,
    fontWeight: '700',
    color: BLUE,
    backgroundColor: '#0e1a14',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 10,
    paddingVertical: 6,
    width: 56,
    textAlign: 'center',
  },
  hoursInputDisabled: { color: MUTED },
  emptyText: { fontSize: 14, color: MUTED, paddingHorizontal: 16, paddingVertical: 20, textAlign: 'center', lineHeight: 20 },

  // Push labour badge
  inputLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  staffRoleRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 },
  pushBadge: {
    fontSize: 9,
    fontWeight: '800',
    color: BLUE,
    backgroundColor: BLUE_DIM,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    overflow: 'hidden',
  },
  pushBadgeSmall: {
    fontSize: 8,
    fontWeight: '800',
    color: BLUE,
    textAlign: 'center',
    marginTop: 2,
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },
  smallInputPush: { borderColor: BLUE_BORDER },
  hoursInputPush: { borderColor: BLUE_BORDER },
  tableInputPush: { borderColor: BLUE_BORDER },

  // Squirrel sales badge — same blue treatment as the Push badge, applied to
  // the sales field instead of hours
  smallInputSquirrel: { borderColor: BLUE_BORDER },
  tableInputSquirrel: { borderColor: BLUE_BORDER },

  // Calculate button
  calcBtn: { backgroundColor: BLUE, borderRadius: 14, paddingVertical: 16, alignItems: 'center' },
  calcBtnText: { fontSize: 17, fontWeight: '800', color: '#ffffff', letterSpacing: 0.2 },

  // Results
  resultsSection: { gap: 2 },
  resultsTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: MUTED,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  resultCard: {
    backgroundColor: CARD,
    borderWidth: 1,
    borderColor: BORDER,
    borderBottomWidth: 0,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  resultCardBorder: { borderBottomWidth: 1, borderBottomColor: BORDER },
  resultHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 3,
  },
  resultName: { fontSize: 16, fontWeight: '700', color: WHITE },
  resultAmount: { fontSize: 22, fontWeight: '800', color: BLUE, letterSpacing: -0.5 },
  resultMeta: { fontSize: 12, color: MUTED, marginBottom: 6 },
  tipOutRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 4,
  },
  tipOutLabel: { fontSize: 12, color: MUTED },
  tipOutAmount: { fontSize: 12, fontWeight: '600', color: AMBER },

  // Totals row
  totalRow: {
    backgroundColor: BLUE_DIM,
    borderWidth: 1,
    borderColor: 'rgba(65, 105, 225, 0.25)',
    borderTopWidth: 0,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
    borderBottomLeftRadius: 14,
    borderBottomRightRadius: 14,
  },
  totalLabel: { fontSize: 14, fontWeight: '700', color: BLUE },
  totalSub: { fontSize: 11, color: MUTED, marginTop: 2 },
  totalAmount: { fontSize: 18, fontWeight: '800', color: BLUE },

  // Pool card
  poolCard: {
    backgroundColor: CARD,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: BORDER,
    overflow: 'hidden',
    marginBottom: 14,
    paddingVertical: 4,
  },
  poolCardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  poolCardTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: MUTED,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  poolCardTotal: { fontSize: 15, fontWeight: '800', color: AMBER },
  poolRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  poolName: { fontSize: 14, fontWeight: '600', color: WHITE },
  poolMeta: { fontSize: 11, color: MUTED, marginTop: 2 },
  poolAmount: { fontSize: 16, fontWeight: '800', color: BLUE },

  // Save button
  payoutBtn: {
    backgroundColor: BLUE,
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
  },
  payoutBtnDisabled: { opacity: 0.6 },
  payoutBtnText: { fontSize: 17, fontWeight: '800', color: '#ffffff', letterSpacing: 0.2 },

  // ── New Shift Modal ────────────────────────────────────────────────────────
  modalSafe: { flex: 1, backgroundColor: BG },
  modalScroll: { flex: 1 },
  modalContent: { paddingHorizontal: 20, paddingTop: 20, paddingBottom: 48, gap: 20 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitle: { fontSize: 24, fontWeight: '800', color: WHITE, letterSpacing: -0.5 },
  modalSubtitle: { fontSize: 13, color: MUTED, marginTop: -12, lineHeight: 18 },
  closeBtn: {
    width: 34, height: 34, borderRadius: 17,
    backgroundColor: CARD, borderWidth: 1, borderColor: BORDER,
    alignItems: 'center', justifyContent: 'center',
  },
  closeBtnText: { fontSize: 14, color: MUTED, fontWeight: '700' },

  modalCard: {
    backgroundColor: CARD,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: BORDER,
    overflow: 'hidden',
    paddingVertical: 4,
  },
  modalCardTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: MUTED,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  modalCardCount: {
    fontSize: 13,
    fontWeight: '700',
    color: BLUE,
    letterSpacing: 0,
    textTransform: 'none',
  },
  modalDivider: { height: 1, backgroundColor: BORDER, marginHorizontal: 16 },
  modalField: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  modalFieldLabel: { fontSize: 15, fontWeight: '600', color: WHITE, flex: 1 },
  modalTextInput: {
    fontSize: 15,
    fontWeight: '600',
    color: BLUE,
    textAlign: 'right',
    minWidth: 100,
    padding: 0,
  },

  // Staff select rows in modal
  staffSelectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  staffSelectRowActive: {
    backgroundColor: 'rgba(65, 105, 225, 0.05)',
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: BORDER,
    backgroundColor: '#0e1a14',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxActive: {
    backgroundColor: BLUE,
    borderColor: BLUE,
  },
  checkmark: { fontSize: 12, fontWeight: '800', color: '#ffffff' },
  staffSelectInfo: { flex: 1, gap: 2 },
  staffSelectName: { fontSize: 15, fontWeight: '600', color: MUTED },
  staffSelectRole: { fontSize: 12, color: MUTED },

  // Sales input within modal
  salesInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    paddingTop: 0,
    marginTop: -6,
  },
  salesInputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    paddingLeft: 34,
  },
  salesInput: {
    fontSize: 15,
    fontWeight: '700',
    color: BLUE,
    backgroundColor: '#0e1a14',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 12,
    paddingVertical: 7,
    minWidth: 90,
    textAlign: 'right',
  },

  modalSaveBtn: {
    backgroundColor: BLUE,
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
  },
  modalSaveBtnText: { fontSize: 17, fontWeight: '800', color: '#ffffff', letterSpacing: 0.2 },
});
