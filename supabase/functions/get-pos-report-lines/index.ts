import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Returns the CONFIRMED end-of-night report lines for one location and date,
// only for staff already matched to Mise. Unconfirmed reports are never used.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  try {
    let body: { location_id?: unknown; date?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const locationId = typeof body.location_id === 'string' ? body.location_id : '';
    const date = typeof body.date === 'string' ? body.date : '';
    if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
    if (!DATE_RE.test(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // ── Auth: admin, or a manager of THIS location ───────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const isAdmin = ADMIN_EMAILS.includes(user.email ?? '');
    if (!isAdmin) {
      if (!(await canActOnLocation(admin, user, locationId))) {
        throw new HttpError(403, 'This location does not belong to your account');
      }
    }

    // ── The confirmed report for that day (at most one exists) ───────────────
    const { data: report, error: repErr } = await admin
      .from('pos_reports')
      .select('id')
      .eq('location_id', locationId)
      .eq('business_date', date)
      .eq('status', 'confirmed')
      .maybeSingle();
    if (repErr) throw new Error(`report lookup failed: ${repErr.message}`);
    if (!report) {
      // Tell the GM why nothing loaded: nothing uploaded, or not confirmed yet.
      const { data: pending, error: pendErr } = await admin
        .from('pos_reports')
        .select('id, status')
        .eq('location_id', locationId)
        .eq('business_date', date)
        .in('status', ['uploaded', 'parsed', 'needs_review'])
        .limit(1);
      if (pendErr) throw new Error(`pending report lookup failed: ${pendErr.message}`);
      const waiting = (pending ?? []).length > 0;
      const waitingStatus = waiting ? String(pending![0].status) : null;
      console.log('[get-pos-report-lines] location', locationId, '| date', date, '| no confirmed report | waiting', waitingStatus);
      return respond({
        report_id: null,
        report_status: waiting ? 'waiting' : 'none',
        waiting_report_status: waitingStatus,
        lines: [],
        bar_pots: [],
        bar_to_house_pct: 0,
      });
    }

    const { data: rows, error: linesErr } = await admin
      .from('pos_report_lines')
      .select('pos_employee_key, pos_employee_name, account_kind, staff_member_id, bar_staff_ids, net_sales_cents, card_tips_cents, cash_tips_cents, cash_due_cents, comps_cents, tenders')
      .eq('report_id', report.id);
    if (linesErr) throw new Error(`lines lookup failed: ${linesErr.message}`);

    // Comps and promos nobody tips out on: the location's own list, matched on
    // the start of each name (the cashout cuts long names short). Without a
    // list, the comps Mise read from the report (PROMO / MEAL / QSA) are used.
    const { data: compLoc } = await admin.from('locations').select('comp_tenders').eq('id', locationId).maybeSingle();
    const norm = (t: string) => String(t ?? '').toUpperCase().replace(/[^A-Z0-9%]+/g, ' ').trim();
    const compNames = ((compLoc?.comp_tenders ?? []) as string[]).map(norm).filter((n) => n.length > 0);
    const isComp = (label: string) => {
      const l = norm(label);
      if (l.length < 3) return false;
      return compNames.some((n) => n === l || n.startsWith(l) || l.startsWith(n));
    };
    // deno-lint-ignore no-explicit-any
    const compsOf = (r: any): number => {
      if (compNames.length === 0) return Number(r.comps_cents ?? 0);
      const t = (r.tenders ?? {}) as Record<string, number>;
      return Object.entries(t).reduce((sum, [label, cents]) => sum + (isComp(label) ? Number(cents) || 0 : 0), 0);
    };

    // People: accounts matched to one staff member.
    const lines = (rows ?? [])
      .filter((r) => r.account_kind !== 'bar' && r.staff_member_id)
      .map((r) => ({
        staff_member_id: r.staff_member_id,
        net_sales_cents: r.net_sales_cents,
        card_tips_cents: r.card_tips_cents,
        cash_tips_cents: r.cash_tips_cents,
        // Cash the person settled on the night: − the house owes them, + they
        // owe the house. Null when the report has no cash-due figure.
        cash_due_cents: r.cash_due_cents ?? null,
        // Part of their sales paid with comps/promos: no tip-out on it.
        comps_cents: compsOf(r),
      }));

    // Bar pots: shared accounts, split in Calculate among that night's bartenders.
    const barPots = (rows ?? [])
      .filter((r) => r.account_kind === 'bar')
      .map((r) => ({
        name: r.pos_employee_name,
        // The account's key on the report, so Calculate can change who worked it.
        key: r.pos_employee_key,
        staff_ids: r.bar_staff_ids ?? [],
        net_sales_cents: r.net_sales_cents ?? 0,
        tips_cents: (r.card_tips_cents ?? 0) + (r.cash_tips_cents ?? 0),
        cash_due_cents: r.cash_due_cents ?? null,
        comps_cents: compsOf(r),
      }));

    // The location's bar tip-out to the house pool (% of the bar's own sales).
    const { data: loc } = await admin
      .from('locations')
      .select('bar_to_house_pct')
      .eq('id', locationId)
      .maybeSingle();

    console.log('[get-pos-report-lines] location', locationId, '| date', date, '| report', report.id, '| lines', lines.length, '| bar pots', barPots.length);
    return respond({
      report_id: report.id,
      report_status: 'loaded',
      lines,
      bar_pots: barPots,
      bar_to_house_pct: Number(loc?.bar_to_house_pct ?? 0),
    });

  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[get-pos-report-lines] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});