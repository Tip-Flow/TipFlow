import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { syncPushHours } from '../_shared/pushHours.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Canteen Ossington is in Toronto. Move this to a per-location setting
// before onboarding a restaurant in another time zone.
const RESTAURANT_TZ = 'America/Toronto';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Today's date in the restaurant's own time zone, as YYYY-MM-DD.
function restaurantToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: RESTAURANT_TZ }).format(new Date());
}

// Push hours for one location and date.
//   mode 'refresh' (default): ask Push now, keep the result, return it.
//   mode 'read': return the hours already kept for that date (no Push call);
//                { stored: false } if there are none yet.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  try {
    let body: { location_id?: unknown; date?: unknown; mode?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const locationId = typeof body.location_id === 'string' ? body.location_id : '';
    if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
    const mode = body.mode === 'read' ? 'read' : 'refresh';

    const date = typeof body.date === 'string' && body.date ? body.date : restaurantToday();
    if (!DATE_RE.test(date) || isNaN(Date.parse(date))) {
      throw new HttpError(400, 'date must be YYYY-MM-DD');
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // ── Auth: admin, or a manager of this location (or its organisation) ─────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError(401, 'Unauthorized');
    const { data: { user }, error: authErr } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authErr || !user) throw new HttpError(401, 'Unauthorized');

    const { data: loc, error: locErr } = await admin
      .from('locations')
      .select('id, push_company_id, organisation_id')
      .eq('id', locationId)
      .maybeSingle();
    if (locErr) throw new Error(`location lookup failed: ${locErr.message}`);
    if (!loc) throw new HttpError(404, 'Location not found');

    if (!ADMIN_EMAILS.includes(user.email ?? '')) {
      const { data: mgrRows, error: mgrErr } = await admin
        .from('managers')
        .select('location_id, organisation_id, role')
        .ilike('email', user.email ?? '');
      const ok = !mgrErr && (mgrRows ?? []).some((m) =>
        m.location_id === locationId ||
        (m.role === 'regional_manager' && !!m.organisation_id && m.organisation_id === loc.organisation_id));
      if (!ok) throw new HttpError(403, 'This location does not belong to your account');
    }

    // ── read: what's already kept for the date ───────────────────────────────
    if (mode === 'read') {
      const { data: row, error: rowErr } = await admin
        .from('push_hours')
        .select('employees, synced_at')
        .eq('location_id', locationId)
        .eq('business_date', date)
        .maybeSingle();
      if (rowErr) throw new Error(`hours lookup failed: ${rowErr.message}`);
      if (!row) return respond({ success: true, stored: false, date, employees: [] });
      // deno-lint-ignore no-explicit-any
      const employees = (row.employees ?? []) as any[];
      return respond({
        success: true,
        stored: true,
        date,
        employees,
        synced_at: row.synced_at,
        totalHours: Math.round(employees.reduce((s, e) => s + Number(e.hours ?? 0), 0) * 100) / 100,
        matchedCount: employees.filter((e) => e.staff_member_id).length,
        count: employees.length,
      });
    }

    // ── refresh: ask Push now ────────────────────────────────────────────────
    if (!loc.push_company_id) throw new HttpError(400, 'This location has no Push company configured');
    const result = await syncPushHours(admin, locationId, Number(loc.push_company_id), date);

    console.log('[sync-push-labour] location', locationId, '| date', date,
      '| employees', result.employees.length, '| matched', result.matchedCount,
      '| shared names', result.sharedNames.length);

    return respond({
      success: true,
      stored: true,
      date,
      employees: result.employees,
      synced_at: result.syncedAt,
      totalHours: result.totalHours,
      matchedCount: result.matchedCount,
      count: result.employees.length,
      shared_names: result.sharedNames,
    });

  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[sync-push-labour] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
