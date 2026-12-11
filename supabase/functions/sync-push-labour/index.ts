import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';
import { applyLinks, linkPushEmployee, loadPushLinks, syncPushHours, type PushHoursEntry } from '../_shared/pushHours.ts';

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
//   mode 'link': remember that one Push employee (push_key) is a Mise staff
//                member (staff_member_id, or null to unlink), for good.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  try {
    let body: {
      location_id?: unknown; date?: unknown; mode?: unknown;
      push_key?: unknown; employee_name?: unknown; staff_member_id?: unknown;
    };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const locationId = typeof body.location_id === 'string' ? body.location_id : '';
    if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');
    const mode = body.mode === 'read' ? 'read' : body.mode === 'link' ? 'link' : 'refresh';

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

    if (!(await canActOnLocation(admin, user, locationId))) {
      throw new HttpError(403, 'This location does not belong to your account');
    }

    // ── link: remember which Push employee is which staff member ────────────
    if (mode === 'link') {
      const pushKey = typeof body.push_key === 'string' ? body.push_key.trim() : '';
      if (!/^(id|name):.+/.test(pushKey) || pushKey.length > 200) throw new HttpError(400, 'push_key is required');
      const employeeName = typeof body.employee_name === 'string' ? body.employee_name.slice(0, 200) : '';
      const staffMemberId = body.staff_member_id === null ? null
        : typeof body.staff_member_id === 'string' && UUID_RE.test(body.staff_member_id) ? body.staff_member_id
        : undefined;
      if (staffMemberId === undefined) throw new HttpError(400, 'staff_member_id must be a staff id or null');
      if (staffMemberId) {
        const { data: staff, error: staffErr } = await admin
          .from('staff_members')
          .select('id')
          .eq('id', staffMemberId)
          .eq('location_id', locationId)
          .maybeSingle();
        if (staffErr) throw new Error(`staff lookup failed: ${staffErr.message}`);
        if (!staff) throw new HttpError(400, 'That staff member is not at this location');
      }
      const { updatedDays } = await linkPushEmployee(admin, locationId, pushKey, employeeName, staffMemberId, user.id);
      console.log('[sync-push-labour] link | location', locationId, '| key', pushKey, '| staff', staffMemberId, '| days updated', updatedDays);
      return respond({ success: true, linked: !!staffMemberId, updated_days: updatedDays });
    }

    // ── a night that hasn't happened yet: nothing has been worked ────────────
    // Push can return planned or salaried hours for future dates; they aren't
    // hours worked, so Mise never uses them.
    if (date > restaurantToday()) {
      return respond({ success: true, stored: false, date, employees: [], future: true });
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
      // Links made after these hours were kept still apply.
      const employees = applyLinks((row.employees ?? []) as PushHoursEntry[], await loadPushLinks(admin, locationId));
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
