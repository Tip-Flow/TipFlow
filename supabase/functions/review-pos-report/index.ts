import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { normalisePosName } from '../_shared/names.ts';
import { canActOnLocation } from '../_shared/access.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Review an uploaded end-of-night report:
//   get     -> the report, its accounts, and the location's staff for matching
//   match   -> link one POS account to a Mise staff member (remembered for next time)
//   confirm -> approve the report so Calculate can use it
//   reopen  -> undo a confirmation, e.g. to fix a match
//   list    -> the location's recent reports (needs location_id instead of report_id)
// ── Build the night from a confirmed report ─────────────────────────────────
// One shift per night: if the GM already made a shift for this date, Mise
// leaves it alone. Otherwise it makes one named after the night, with everyone
// on the report on it (servers with their sales; bartenders on each bar).
// Calculate fills in tips from the report and hours from Push when it opens.
// deno-lint-ignore no-explicit-any
async function buildNightFromReport(admin: any, locationId: string, reportId: string, date: string, userId: string) {
  const { data: existing } = await admin
    .from('shifts').select('id').eq('location_id', locationId).eq('date', date).limit(1);
  if ((existing ?? []).length > 0) return null;

  const { data: lines, error: linesErr } = await admin
    .from('pos_report_lines')
    .select('staff_member_id, account_kind, bar_staff_ids, net_sales_cents')
    .eq('report_id', reportId);
  if (linesErr) throw new Error(`report lines lookup failed: ${linesErr.message}`);

  const servers = new Map<string, number>();
  const bar = new Set<string>();
  for (const l of lines ?? []) {
    const kind = l.account_kind ?? 'staff';
    if (kind === 'staff' && l.staff_member_id) {
      servers.set(l.staff_member_id, (servers.get(l.staff_member_id) ?? 0) + (l.net_sales_cents ?? 0));
    } else if (kind === 'bar') {
      for (const id of (l.bar_staff_ids ?? []) as string[]) bar.add(id);
    }
  }
  for (const id of servers.keys()) bar.delete(id);

  const name = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-CA', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
  const { data: shift, error: shiftErr } = await admin
    .from('shifts')
    .insert({ location_id: locationId, date, name, total_tips: 0, total_sales: 0, status: 'active', pos_source: 'report' })
    .select('id')
    .single();
  if (shiftErr) throw new Error(`shift insert failed: ${shiftErr.message}`);

  const stubs = [
    ...[...servers].map(([staffId, sales]) => ({
      shift_id: shift.id, staff_id: staffId, hours_worked: 0, role_weight: 1.0, server_sales: sales, calculated_amount: 0,
    })),
    ...[...bar].map((staffId) => ({
      shift_id: shift.id, staff_id: staffId, hours_worked: 0, role_weight: 0, calculated_amount: 0,
    })),
  ];
  if (stubs.length) {
    const { error: stubErr } = await admin.from('tip_allocations').insert(stubs);
    if (stubErr) {
      await admin.from('shifts').delete().eq('id', shift.id);
      throw new Error(`people insert failed: ${stubErr.message}`);
    }
  }
  console.log('[review-pos-report] built night for', date, 'by', userId);
  return { shiftId: shift.id as string, people: stubs.length };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  try {
    let body: { action?: unknown; report_id?: unknown; location_id?: unknown; pos_employee_key?: unknown; staff_member_id?: unknown; staff_member_ids?: unknown; from_calculate?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const action = String(body.action ?? '');
    const reportId = typeof body.report_id === 'string' ? body.report_id : '';
    if (!['get', 'match', 'bar_staff', 'confirm', 'reopen', 'list', 'delete'].includes(action)) throw new HttpError(400, 'Unknown action');
    const listLocationId = typeof body.location_id === 'string' ? body.location_id : '';
    if (action === 'list') {
      if (!UUID_RE.test(listLocationId)) throw new HttpError(400, 'location_id is required');
    } else if (!UUID_RE.test(reportId)) {
      throw new HttpError(400, 'report_id is required');
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // ── Auth ─────────────────────────────────────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const isAdmin = ADMIN_EMAILS.includes(user.email ?? '');
    const managesLocation = async (locId: string) => isAdmin || canActOnLocation(admin, user, locId);

    // ── list ─────────────────────────────────────────────────────────────────
    if (action === 'list') {
      if (!(await managesLocation(listLocationId))) {
        throw new HttpError(403, 'This location does not belong to your account');
      }
      const { data: reports, error: listErr } = await admin
        .from('pos_reports')
        .select('id, business_date, status, file_type, report_totals, created_at')
        .eq('location_id', listLocationId)
        .order('business_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(30);
      if (listErr) throw new Error(`report list failed: ${listErr.message}`);
      return respond({ reports: reports ?? [] });
    }

    // ── The report, and permission for its location ──────────────────────────
    const { data: report, error: repErr } = await admin
      .from('pos_reports')
      .select('id, location_id, business_date, status, report_totals, review_notes, file_type, confirmed_at')
      .eq('id', reportId)
      .maybeSingle();
    if (repErr) throw new Error(`report lookup failed: ${repErr.message}`);
    if (!report) throw new HttpError(404, 'Report not found');
    const locationId = String(report.location_id);

    if (!(await managesLocation(locationId))) {
      throw new HttpError(403, 'This report does not belong to your location');
    }

    // ── match ────────────────────────────────────────────────────────────────
    if (action === 'match') {
      if (report.status === 'confirmed') throw new HttpError(409, 'Reopen this report before changing matches');
      const key = typeof body.pos_employee_key === 'string' ? body.pos_employee_key : '';
      const staffId = typeof body.staff_member_id === 'string' && body.staff_member_id ? body.staff_member_id : null;
      if (!key) throw new HttpError(400, 'pos_employee_key is required');

      const { data: line, error: lineErr } = await admin
        .from('pos_report_lines')
        .select('id, account_kind, pos_employee_name')
        .eq('report_id', reportId)
        .eq('pos_employee_key', key)
        .maybeSingle();
      if (lineErr) throw new Error(`line lookup failed: ${lineErr.message}`);
      if (!line) throw new HttpError(404, 'Account not found on this report');
      const posName = normalisePosName(String(line.pos_employee_name ?? ''));
      if (line.account_kind && line.account_kind !== 'staff') {
        throw new HttpError(400, line.account_kind === 'bar'
          ? 'Bar accounts take a list of bartenders, not one match'
          : 'Delivery and manager-override accounts are not matched to staff');
      }

      if (staffId) {
        if (!UUID_RE.test(staffId)) throw new HttpError(400, 'Invalid staff member');
        const { data: staff, error: staffErr } = await admin
          .from('staff_members')
          .select('id, location_id')
          .eq('id', staffId)
          .maybeSingle();
        if (staffErr) throw new Error(`staff lookup failed: ${staffErr.message}`);
        if (!staff || staff.location_id !== locationId) throw new HttpError(404, 'Staff member not found at this location');

        const { error: mapErr } = await admin
          .from('pos_employee_map')
          .upsert(
            { location_id: locationId, pos_employee_key: key, pos_employee_name: posName, staff_member_id: staffId, created_by: user.id },
            { onConflict: 'location_id,pos_employee_key,pos_employee_name' },
          );
        if (mapErr) throw new Error(`saving match failed: ${mapErr.message}`);
      } else {
        const { error: delErr } = await admin
          .from('pos_employee_map')
          .delete()
          .eq('location_id', locationId)
          .eq('pos_employee_key', key)
          .eq('pos_employee_name', posName);
        if (delErr) throw new Error(`clearing match failed: ${delErr.message}`);
      }

      const { error: updErr } = await admin
        .from('pos_report_lines')
        .update({ staff_member_id: staffId })
        .eq('id', line.id);
      if (updErr) throw new Error(`updating line failed: ${updErr.message}`);

      console.log('[review-pos-report] match | report', reportId, '| line', line.id, '| matched', !!staffId);
    }

    // ── bar_staff: everyone who worked a bar account (AM BAR, PM BAR) tonight ──
    if (action === 'bar_staff') {
      // Calculate may fix a confirmed night's bar crew (e.g. swap in who Push
      // says worked). Daily Report still has to reopen the report first.
      if (report.status === 'confirmed' && body.from_calculate !== true) {
        throw new HttpError(409, 'Reopen this report before changing bartenders');
      }
      const key = typeof body.pos_employee_key === 'string' ? body.pos_employee_key : '';
      if (!key) throw new HttpError(400, 'pos_employee_key is required');
      const rawIds = Array.isArray(body.staff_member_ids) ? body.staff_member_ids : null;
      if (!rawIds) throw new HttpError(400, 'staff_member_ids must be a list');
      const ids = [...new Set(rawIds.map((v) => String(v)))];
      if (ids.length > 30 || ids.some((id) => !UUID_RE.test(id))) throw new HttpError(400, 'Invalid staff list');

      const { data: line, error: lineErr } = await admin
        .from('pos_report_lines')
        .select('id, account_kind')
        .eq('report_id', reportId)
        .eq('pos_employee_key', key)
        .maybeSingle();
      if (lineErr) throw new Error(`line lookup failed: ${lineErr.message}`);
      if (!line) throw new HttpError(404, 'Account not found on this report');
      if (line.account_kind !== 'bar') throw new HttpError(400, 'Only bar accounts take a list of bartenders');

      if (ids.length) {
        const { data: found, error: staffErr } = await admin
          .from('staff_members')
          .select('id')
          .eq('location_id', locationId)
          .in('id', ids);
        if (staffErr) throw new Error(`staff lookup failed: ${staffErr.message}`);
        if ((found ?? []).length !== ids.length) throw new HttpError(404, 'Staff member not found at this location');
      }

      const { error: updErr } = await admin
        .from('pos_report_lines')
        .update({ bar_staff_ids: ids })
        .eq('id', line.id);
      if (updErr) throw new Error(`updating bartenders failed: ${updErr.message}`);
      console.log('[review-pos-report] bar_staff | report', reportId, '| line', line.id, '| count', ids.length);
    }

    // ── confirm ──────────────────────────────────────────────────────────────
    if (action === 'confirm') {
      if (report.status === 'confirmed') throw new HttpError(409, 'This report is already confirmed');
      if (report.status !== 'parsed') {
        throw new HttpError(409, "This report needs review (totals or date don't match), so it can't be confirmed. Re-upload the correct report.");
      }

      // Every person-account with sales or tips must be matched: an unmatched
      // one would silently drop out of Calculate (its tips unpaid, its sales
      // not tipped out). Manager-override and delivery accounts are exempt.
      const { data: openLines, error: openErr } = await admin
        .from('pos_report_lines')
        .select('pos_employee_name, account_kind, bar_staff_ids, net_sales_cents, card_tips_cents, cash_tips_cents')
        .eq('report_id', reportId)
        .is('staff_member_id', null);
      if (openErr) throw new Error(`unmatched check failed: ${openErr.message}`);
      const hasMoney = (l: { net_sales_cents: number | null; card_tips_cents: number | null; cash_tips_cents: number | null }) =>
        (l.net_sales_cents ?? 0) !== 0 || (l.card_tips_cents ?? 0) !== 0 || (l.cash_tips_cents ?? 0) !== 0;
      const mustMatch = (openLines ?? []).filter((l) =>
        (((l.account_kind ?? 'staff') === 'staff') ||
          (l.account_kind === 'bar' && (l.bar_staff_ids ?? []).length === 0)) &&
        hasMoney(l));
      if (mustMatch.length > 0) {
        throw new HttpError(
          409,
          `Match these accounts first (bars need at least one bartender). They have sales or tips: ${mustMatch.map((l) => l.pos_employee_name).join(', ')}.`,
        );
      }

      const { error: confErr } = await admin
        .from('pos_reports')
        .update({ status: 'confirmed', confirmed_by: user.id, confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', reportId)
        .eq('status', 'parsed');
      if (confErr) {
        if (confErr.code === '23505') {
          throw new HttpError(409, 'Another report is already confirmed for this date. Reopen that one first.');
        }
        throw new Error(`confirm failed: ${confErr.message}`);
      }
      console.log('[review-pos-report] confirmed', reportId, '| location', locationId, '| date', report.business_date);

      // Build the night for the GM: a shift ready to review in Calculate,
      // with everyone on the report switched on. Hours come from Push when it
      // is opened. Never fatal: the report is confirmed either way.
      try {
        const built = await buildNightFromReport(admin, locationId, reportId, String(report.business_date), user.id);
        if (built) console.log('[review-pos-report] night built', built.shiftId, '|', built.people, 'people');
      } catch (e) {
        console.warn('[review-pos-report] could not build the night:', e instanceof Error ? e.message : String(e));
      }
    }

    // ── delete: take a report out, e.g. to upload a corrected one ──────────────
    // Not once anyone on that night has been paid (or is being paid): the paid
    // figures came from this report. Shifts already saved keep their numbers.
    if (action === 'delete') {
      const { data: shifts } = await admin
        .from('shifts').select('id').eq('location_id', locationId).eq('date', report.business_date);
      const shiftIds = (shifts ?? []).map((x: { id: string }) => x.id);
      if (shiftIds.length) {
        const { count } = await admin
          .from('tip_allocations').select('id', { count: 'exact', head: true })
          .in('shift_id', shiftIds)
          .or('paid_at.not.is.null,eft_ref.not.is.null');
        if ((count ?? 0) > 0) {
          throw new HttpError(409, 'Someone on this night has already been paid, so this report can\'t be deleted.');
        }
      }
      // A night Mise built from this report and nobody has saved yet goes with it.
      const { data: autoShifts } = await admin
        .from('shifts').select('id')
        .eq('location_id', locationId).eq('date', report.business_date)
        .eq('status', 'active').eq('pos_source', 'report');
      for (const sh of autoShifts ?? []) {
        await admin.from('tip_allocations').delete().eq('shift_id', sh.id).is('paid_at', null).is('eft_ref', null);
        const { error: shDelErr } = await admin.from('shifts').delete().eq('id', sh.id).eq('status', 'active');
        if (shDelErr) console.warn('[review-pos-report] built night not removed:', shDelErr.message);
      }

      const { data: full } = await admin.from('pos_reports').select('storage_path').eq('id', reportId).maybeSingle();
      const { error: delErr } = await admin.from('pos_reports').delete().eq('id', reportId);
      if (delErr) throw new Error(`delete failed: ${delErr.message}`);
      if (full?.storage_path) {
        const { error: fileErr } = await admin.storage.from('pos-reports').remove([full.storage_path]);
        if (fileErr) console.warn('[review-pos-report] file not removed:', fileErr.message);
      }
      await admin.from('mise_alerts').insert({
        location_id: locationId,
        kind: 'report_deleted',
        title: `End-of-night report for ${report.business_date} deleted`,
        body: report.status === 'confirmed'
          ? 'It was confirmed. Any shift already saved for that night keeps its figures until it is recalculated.'
          : null,
        created_by: user.id,
      });
      console.log('[review-pos-report] deleted', reportId, '| location', locationId, '| date', report.business_date, '| by', user.id);
      return respond({ deleted: true });
    }

    // ── reopen ───────────────────────────────────────────────────────────────
    if (action === 'reopen') {
      if (report.status !== 'confirmed') throw new HttpError(409, 'Only a confirmed report can be reopened');
      const { error: reErr } = await admin
        .from('pos_reports')
        .update({ status: 'parsed', confirmed_by: null, confirmed_at: null, updated_at: new Date().toISOString() })
        .eq('id', reportId);
      if (reErr) throw new Error(`reopen failed: ${reErr.message}`);
      console.log('[review-pos-report] reopened', reportId);
    }

    // ── Return the current state (all actions) ───────────────────────────────
    const [{ data: fresh }, { data: lines, error: linesErr }, { data: staff, error: staffListErr }] = await Promise.all([
      admin.from('pos_reports')
        .select('id, business_date, status, report_totals, review_notes, file_type, confirmed_at')
        .eq('id', reportId).single(),
      admin.from('pos_report_lines')
        .select('pos_employee_key, pos_employee_name, account_kind, staff_member_id, bar_staff_ids, net_sales_cents, comps_cents, card_tips_cents, cash_tips_cents, cash_due_cents')
        .eq('report_id', reportId),
      admin.from('staff_members')
        .select('id, name, role')
        .eq('location_id', locationId)
        .order('name'),
    ]);
    if (linesErr) throw new Error(`lines lookup failed: ${linesErr.message}`);
    if (staffListErr) throw new Error(`staff list failed: ${staffListErr.message}`);

    return respond({ report: fresh, lines: lines ?? [], staff: staff ?? [] });

  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[review-pos-report] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
