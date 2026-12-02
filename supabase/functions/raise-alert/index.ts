import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { canActOnLocation } from '../_shared/access.ts';

// Alerts that come from people, for the owner/regional manager:
//   switched_off  { location_id, shift_name, shift_date, people: [{ staff_id, name, why_on }], reason }
//                 – a GM turned off someone Push or the report said worked
//   missing_shift { date, note }
//                 – a staff member says they worked but weren't included
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { autoRefreshToken: false, persistSession: false } },
  );

  try {
    const body = await req.json().catch(() => ({}));
    const authHeader = req.headers.get('Authorization') ?? '';
    const { data: { user } } = await admin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (!user) return respond({ error: 'Unauthorized' }, 401);

    if (body?.kind === 'switched_off') {
      const locationId = clip(body.location_id, 40);
      if (!UUID_RE.test(locationId)) return respond({ error: 'location_id is required' }, 400);
      if (!(await canActOnLocation(admin, user, locationId))) return respond({ error: 'Not a manager for this location' }, 403);
      const reason = clip(body.reason, 500);
      if (reason.length < 5) return respond({ error: 'A reason is required' }, 400);
      const people = (Array.isArray(body.people) ? body.people : []).slice(0, 40);
      if (!people.length) return respond({ error: 'Nobody to report' }, 400);
      const rows = people.map((p: { staff_id?: unknown; name?: unknown; why_on?: unknown }) => ({
        location_id: locationId,
        kind: 'switched_off',
        title: `${clip(p.name, 80) || 'Someone'} switched off for ${clip(body.shift_name, 80) || 'a shift'} (${clip(body.shift_date, 10)})`,
        body: `${clip(p.why_on, 120)}. GM's reason: ${reason}`,
        staff_id: UUID_RE.test(String(p.staff_id ?? '')) ? p.staff_id : null,
        created_by: user.id,
      }));
      const { error } = await admin.from('mise_alerts').insert(rows);
      if (error) throw new Error(error.message);
      return respond({ ok: true });
    }

    if (body?.kind === 'missing_shift') {
      const date = clip(body.date, 10);
      if (!DATE_RE.test(date)) return respond({ error: 'Pick the date you worked' }, 400);
      const note = clip(body.note, 500);
      const { data: me } = await admin.from('staff_members')
        .select('id, name, location_id').ilike('email', user.email ?? '').limit(1).maybeSingle();
      if (!me?.location_id) return respond({ error: 'No staff record found for your login' }, 404);
      const { error } = await admin.from('mise_alerts').insert({
        location_id: me.location_id,
        kind: 'missing_shift',
        title: `${me.name} says they worked on ${date} but weren't included`,
        body: note || null,
        staff_id: me.id,
        created_by: user.id,
      });
      if (error) throw new Error(error.message);
      console.log('[raise-alert] missing_shift', me.id, date);
      return respond({ ok: true });
    }

    return respond({ error: 'Unknown kind' }, 400);
  } catch (e) {
    console.error('[raise-alert] error', e instanceof Error ? e.message : String(e));
    return respond({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
