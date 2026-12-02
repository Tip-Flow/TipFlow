import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { DEFAULT_TIP_RULES, validateTipRules, type TipRule } from '../_shared/tipRules.ts';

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

// Tip-out rules for one location.
//   get  { location_id, date? } → the rules in force on that date (today if
//        none given), the history of changes, and whether the caller may edit.
//   save { location_id, effective_from, rules } → owners/regional managers only.
// GMs (location managers) can read the rules but never change them.
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  try {
    let body: { action?: unknown; location_id?: unknown; date?: unknown; effective_from?: unknown; rules?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new HttpError(400, 'Invalid request body');
    }
    const action = String(body.action ?? '');
    if (!['get', 'save'].includes(action)) throw new HttpError(400, 'Unknown action');
    const locationId = typeof body.location_id === 'string' ? body.location_id : '';
    if (!UUID_RE.test(locationId)) throw new HttpError(400, 'location_id is required');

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
    const email = (user.email ?? '').toLowerCase();

    const { data: loc, error: locErr } = await admin
      .from('locations')
      .select('id, organisation_id')
      .eq('id', locationId)
      .maybeSingle();
    if (locErr) throw new Error(`location lookup failed: ${locErr.message}`);
    if (!loc) throw new HttpError(404, 'Location not found');

    const { data: mgrRows, error: mgrErr } = await admin
      .from('managers')
      .select('role, location_id, organisation_id')
      .ilike('email', email);
    if (mgrErr) throw new Error(`manager lookup failed: ${mgrErr.message}`);

    const isAdmin = ADMIN_EMAILS.includes(email);
    const isRegional = (mgrRows ?? []).some((m) =>
      m.role === 'regional_manager' && !!loc.organisation_id && m.organisation_id === loc.organisation_id);
    const isGm = (mgrRows ?? []).some((m) => m.role === 'location_manager' && m.location_id === locationId);
    const canEdit = isAdmin || isRegional;
    if (!canEdit && !isGm) throw new HttpError(403, 'This location does not belong to your account');

    // ── save ─────────────────────────────────────────────────────────────────
    if (action === 'save') {
      if (!canEdit) {
        throw new HttpError(403, 'Only owners and regional managers can change tip-out rules. Please reach out to your regional manager.');
      }
      const effectiveFrom = typeof body.effective_from === 'string' ? body.effective_from : '';
      if (!DATE_RE.test(effectiveFrom) || effectiveFrom < '2020-01-01') {
        throw new HttpError(400, 'Pick the date these rules start (YYYY-MM-DD)');
      }
      const { rules, error } = validateTipRules(body.rules);
      if (error) throw new HttpError(400, error);

      const { error: saveErr } = await admin
        .from('tip_rule_sets')
        .upsert(
          { location_id: locationId, effective_from: effectiveFrom, rules, created_by: user.id, created_at: new Date().toISOString() },
          { onConflict: 'location_id,effective_from' },
        );
      if (saveErr) throw new Error(`saving rules failed: ${saveErr.message}`);
      console.log('[tip-rules] saved | location', locationId, '| from', effectiveFrom, '| rules', rules.length, '| by', user.id);
    }

    // ── Return the rules in force on the date, plus history ──────────────────
    const date = typeof body.date === 'string' && DATE_RE.test(body.date)
      ? body.date
      : new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

    const { data: sets, error: setsErr } = await admin
      .from('tip_rule_sets')
      .select('effective_from, rules, created_at')
      .eq('location_id', locationId)
      .order('effective_from', { ascending: false })
      .limit(50);
    if (setsErr) throw new Error(`rules lookup failed: ${setsErr.message}`);

    const inForce = (sets ?? []).find((s) => String(s.effective_from) <= date) ?? null;
    return respond({
      can_edit: canEdit,
      date,
      is_default: !inForce,
      effective_from: inForce ? inForce.effective_from : null,
      rules: (inForce ? inForce.rules : DEFAULT_TIP_RULES) as TipRule[],
      history: (sets ?? []).map((s) => ({ effective_from: s.effective_from, rules: s.rules, created_at: s.created_at })),
    });

  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong. Please try again.';
    console.error('[tip-rules] error', status, '|', err instanceof Error ? err.message : String(err));
    return respond({ error: message }, status);
  }
});
