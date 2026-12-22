// Pull one night's hours from Push for a location, match them to Mise staff,
// and keep them (push_hours, plus the older single-day cache on locations).
import { getEmployeeLabour, getScheduledShifts } from './push.ts';
import { namesLookAlike } from './names.ts';

// Push positions Mise can turn into a role on its own. Anything else (managers,
// chefs, unknown titles) is left for the GM to link or add by hand.
const NEW_HIRE_ROLES: Record<string, string> = {
  server: 'server', servers: 'server',
  bartender: 'bartender', bartenders: 'bartender', bar: 'bartender',
  runner: 'runner', runners: 'runner', busser: 'runner', bussers: 'runner', bus: 'runner',
  host: 'host', hosts: 'host', hostess: 'host', hostesses: 'host',
  kitchen: 'kitchen', cook: 'kitchen', 'line cook': 'kitchen', 'prep cook': 'kitchen', prep: 'kitchen', dishwasher: 'kitchen',
  // Managers: front of house (share the pool; tip out only when they take tables)
  'general manager': 'manager', 'assistant general manager': 'manager', 'agm': 'manager', 'gm': 'manager',
  'manager on duty': 'manager', 'mod': 'manager', 'floor manager': 'manager', 'manager': 'manager',
  // and back of house (share the pool; never tip out)
  'sous chef': 'chef', 'head chef': 'chef', 'chef': 'chef', 'executive chef': 'chef', 'chef de cuisine': 'chef',
  'kitchen manager': 'chef', 'head chef / kitchen manager': 'chef',
};
function newHireRole(positionName: string): string | null {
  return NEW_HIRE_ROLES[String(positionName ?? '').toLowerCase().trim()] ?? null;
}

// The role someone worked tonight: the position with the most worked hours,
// else the one they were scheduled for. null when Push's title isn't known.
function nightRole(parts: Array<{ hours: number; position: string; counted: boolean }>, fallback: string): string | null {
  const byPos = new Map<string, number>();
  for (const p of parts) if (p.counted && p.position) byPos.set(p.position, (byPos.get(p.position) ?? 0) + p.hours);
  const top = [...byPos].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  return newHireRole(top) ?? roleByKeyword(top);
}

// Looser match for tonight's role only (never for adding new hires): Push
// titles like "PM Bartender" or "Server - Patio".
function roleByKeyword(title: string): string | null {
  const t = String(title ?? '').toLowerCase();
  if (!t) return null;
  if (/kitchen manager|sous|chef/.test(t)) return 'chef';
  if (/\bmod\b|manager|\bgm\b|\bagm\b/.test(t)) return 'manager';
  if (/bartend|\bbar\b/.test(t)) return 'bartender';
  if (/server/.test(t)) return 'server';
  if (/host/.test(t)) return 'host';
  if (/runner|bus/.test(t)) return 'runner';
  if (/cook|dish|prep|kitchen|line/.test(t)) return 'kitchen';
  return null;
}

// Labour types that represent non-worked time — excluded from hour totals
const NON_WORKED_TYPES = new Set(['vac', 'vacation', 'pto', 'holiday', 'stat', 'sick', 'leave']);

export interface PushHoursEntry {
  employee_name: string;
  staff_member_id: string | null;
  hours: number;
  position_name: string;
  // 'id:<Push employee id>' or 'name:<normalised name>' — how links are remembered.
  push_key?: string;
  // Each block of hours as Push sent it (position, labour type), so a person
  // who worked several positions in a night can be paid by position.
  parts?: Array<{ hours: number; position: string; labour_type: string; cost_center: string; counted: boolean }>;
  // 'schedule': a salaried person's scheduled shift. 'no_punch': scheduled but
  // no punch in Push, so the scheduled hours are used and need approval.
  hours_source?: 'punches' | 'schedule' | 'no_punch';
  // What they worked tonight by Push's position (most hours), as a Mise role:
  // e.g. a server who punched in as bartender, or worked the night as manager.
  night_role?: string | null;
  // No punch: the position id on their scheduled shift, as Push sent it.
  scheduled_position_id?: string;
}

// Salaried staff come through Push's labour report as one 'reg' line of their
// weekly hours split evenly over 7 days (40h -> 5.71h), every day, worked or
// not. Spot that pattern so their scheduled shift can be used instead.
const SALARY_SPLITS = (() => {
  const out: number[] = [];
  for (let weekly = 30; weekly <= 60; weekly += 0.5) out.push(Math.round((weekly / 7) * 100) / 100);
  return out;
})();
function looksSalaried(parts: Array<{ hours: number; labour_type: string }>): boolean {
  const worked = parts.filter((p) => p.hours > 0);
  if (worked.length !== 1) return false;
  const only = worked[0];
  if (String(only.labour_type).toLowerCase() !== 'reg') return false;
  if (parts.some((p) => String(p.labour_type).toLowerCase() === 'ot')) return false;
  if (parts.some((p) => String(p.labour_type).toLowerCase() === 'vac')) return false; // hourly staff get a vac line
  return SALARY_SPLITS.some((h) => Math.abs(h - only.hours) < 0.006);
}
function shiftHours(s: { start: string; end: string; breakMinutes: number }): number {
  const a = Date.parse(s.start.replace(' ', 'T') + 'Z');
  const b = Date.parse(s.end.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.max(0, Math.round(((b - a) / 3600000 - s.breakMinutes / 60) * 100) / 100);
}

export interface PushHoursResult {
  date: string;
  employees: PushHoursEntry[];
  totalHours: number;
  matchedCount: number;
  sharedNames: string[];
  syncedAt: string;
}

export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

// How one Push employee is remembered: by Push's own id when it sends one.
export function pushKeyFor(employeeId: unknown, employeeName: string): string {
  const id = employeeId === null || employeeId === undefined ? '' : String(employeeId).trim();
  return id ? `id:${id}` : `name:${normalizeName(employeeName)}`;
}

// Older kept entries have no push_key: fall back to the name.
export function entryKey(e: { push_key?: string; employee_name?: string }): string {
  return e.push_key || `name:${normalizeName(String(e.employee_name ?? ''))}`;
}

// The location's saved Push links, as push_key -> staff_member_id.
// deno-lint-ignore no-explicit-any
export async function loadPushLinks(admin: any, locationId: string): Promise<Map<string, string>> {
  const { data, error } = await admin
    .from('push_employee_links')
    .select('push_key, staff_member_id')
    .eq('location_id', locationId);
  if (error) throw new Error(`push links lookup failed: ${error.message}`);
  const links = new Map<string, string>();
  for (const l of data ?? []) links.set(String(l.push_key), String(l.staff_member_id));
  return links;
}

// Fill in staff_member_id from saved links (also for hours kept before a link was made).
export function applyLinks(employees: PushHoursEntry[], links: Map<string, string>): PushHoursEntry[] {
  return employees.map((e) => {
    const linked = links.get(entryKey(e)) ?? links.get(`name:${normalizeName(e.employee_name)}`);
    return linked ? { ...e, staff_member_id: linked } : e;
  });
}

// deno-lint-ignore no-explicit-any
export async function syncPushHours(admin: any, locationId: string, pushCompanyId: number, date: string): Promise<PushHoursResult> {
  // Staff for name matching. Shared names are never matched by name.
  const { data: staffRows, error: staffErr } = await admin
    .from('staff_members')
    .select('id, name')
    .eq('location_id', locationId);
  if (staffErr) throw new Error(`staff lookup failed: ${staffErr.message}`);

  const nameToId = new Map<string, string>();
  const ambiguousNames = new Set<string>();
  for (const s of staffRows ?? []) {
    const key = normalizeName(String(s.name));
    if (nameToId.has(key)) ambiguousNames.add(key);
    else nameToId.set(key, s.id);
  }

  const links = await loadPushLinks(admin, locationId);
  const rawRows = await getEmployeeLabour(pushCompanyId, date, date);

  // Push position names by id. The schedule sends only the id, so names are
  // learned from punches (which send both) and kept for every night after.
  const { data: posLoc } = await admin.from('locations').select('push_positions').eq('id', locationId).maybeSingle();
  const positionNames: Record<string, string> = { ...((posLoc?.push_positions ?? {}) as Record<string, string>) };
  let learned = false;
  for (const row of rawRows) {
    if (row.positionId && row.positionName && positionNames[row.positionId] !== row.positionName) {
      positionNames[row.positionId] = row.positionName;
      learned = true;
    }
  }
  if (learned) {
    const { error: posErr } = await admin.from('locations').update({ push_positions: positionNames }).eq('id', locationId);
    if (posErr) console.warn('[pushHours] could not keep position names:', posErr.message);
  }

  // One entry per Push employee (by id when Push sends one), hours added up.
  type Part = { hours: number; position: string; labour_type: string; cost_center: string; counted: boolean };
  const salariedFromSchedule = new Set<string>();
  const partsPerEmployee = new Map<string, Part[]>();
  const hoursPerEmployee = new Map<string, { name: string; hours: number; positionName: string }>();
  for (const row of rawRows) {
    const key = pushKeyFor(row.employeeId, row.employeeName);
    const counted = !NON_WORKED_TYPES.has(String(row.labourType).toLowerCase());
    const parts = partsPerEmployee.get(key) ?? [];
    parts.push({
      hours: Math.round(row.hours * 100) / 100,
      position: row.positionName,
      labour_type: row.labourType,
      cost_center: row.costCenterName,
      counted,
    });
    partsPerEmployee.set(key, parts);
    if (!counted) continue;
    const existing = hoursPerEmployee.get(key) ?? { name: row.employeeName, hours: 0, positionName: row.positionName };
    hoursPerEmployee.set(key, {
      name: existing.name || row.employeeName,
      hours: Math.round((existing.hours + row.hours) * 100) / 100,
      positionName: existing.positionName || row.positionName,
    });
  }

  // Push's published schedule for this date: used for salaried people (their
  // labour line is an even salary split, not hours worked) and for anyone in
  // Mise who was scheduled but has no punch at all (the GM is asked to approve).
  let shifts: Awaited<ReturnType<typeof getScheduledShifts>> = [];
  let scheduleOk = false;
  try {
    shifts = (await getScheduledShifts(pushCompanyId, date, date)).filter((s) => s.published && s.start.startsWith(date));
    scheduleOk = true;
  } catch (e) {
    console.warn('[pushHours] schedule lookup failed; hours left as Push sent them:', e instanceof Error ? e.message : String(e));
  }
  // The position on their scheduled shift tonight (for people with no punch).
  const scheduledPosition = (id: string) =>
    shifts.filter((s) => s.employeeId === id)
      .map((s) => s.positionName || positionNames[s.positionId] || '').find((p) => !!p) ?? '';
  const scheduledHours = (id: string) =>
    Math.round(shifts.filter((s) => s.employeeId === id).reduce((t, s) => t + shiftHours(s), 0) * 100) / 100;

  // Salaried people: their scheduled shift (0 if they weren't scheduled).
  const salariedKeys = [...partsPerEmployee].filter(([key, parts]) => key.startsWith('id:') && looksSalaried(parts)).map(([key]) => key);
  if (scheduleOk) {
    for (const key of salariedKeys) {
      const cur = hoursPerEmployee.get(key);
      if (cur) hoursPerEmployee.set(key, { ...cur, hours: scheduledHours(key.slice(3)) });
      salariedFromSchedule.add(key);
    }
  }

  // Scheduled but no punch: someone linked to Mise with a shift on the
  // schedule and no worked hours from Push. Use the scheduled hours, marked so
  // Calculate holds their payout for approval.
  const noPunch = new Set<string>();
  if (scheduleOk) {
    const staffName = new Map<string, string>((staffRows ?? []).map((r: { id: string; name: string }) => [r.id, String(r.name)]));
    for (const id of new Set(shifts.map((s) => s.employeeId))) {
      const key = `id:${id}`;
      if (hoursPerEmployee.has(key)) continue;
      const staffId = links.get(key);
      if (!staffId) continue;
      const hours = scheduledHours(id);
      if (hours <= 0) continue;
      hoursPerEmployee.set(key, { name: staffName.get(staffId) ?? key, hours, positionName: scheduledPosition(id) });
      noPunch.add(key);
    }
  }

  const employees: PushHoursEntry[] = [];
  const sharedNames: string[] = [];
  const newLinks: Array<{ location_id: string; push_key: string; push_employee_name: string; staff_member_id: string }> = [];
  for (const [pushKey, { name: employeeName, hours, positionName }] of hoursPerEmployee) {
    const nameKey = normalizeName(employeeName);
    // 1. A saved link (by Push id, or by this exact Push name).
    let staffMemberId: string | null = links.get(pushKey) ?? links.get(`name:${nameKey}`) ?? null;
    // 2. Otherwise an exact, unshared name — and remember it from now on.
    if (!staffMemberId) {
      if (ambiguousNames.has(nameKey)) sharedNames.push(employeeName);
      else {
        staffMemberId = nameToId.get(nameKey) ?? null;
        if (staffMemberId) {
          newLinks.push({ location_id: locationId, push_key: pushKey, push_employee_name: employeeName, staff_member_id: staffMemberId });
        }
      }
    }
    employees.push({
      employee_name: employeeName, staff_member_id: staffMemberId, hours, position_name: positionName, push_key: pushKey,
      parts: partsPerEmployee.get(pushKey) ?? [],
      hours_source: noPunch.has(pushKey) ? 'no_punch' : salariedFromSchedule.has(pushKey) ? 'schedule' : 'punches',
      night_role: nightRole(partsPerEmployee.get(pushKey) ?? [], positionName),
      ...(noPunch.has(pushKey)
        ? { scheduled_position_id: shifts.filter((sh) => `id:${sh.employeeId}` === pushKey).map((sh) => sh.positionId).join(',') }
        : {}),
    });
  }

  // 3. New hires: someone who worked but isn't in Mise yet is added (no email,
  // no invite) and linked by their Push id, so their hours count tonight.
  // Only when the role is clear from Push and nobody in Mise has a name like
  // theirs (that could be the same person under a preferred name: the GM links
  // those). The GM is told in Alerts to check the name and role.
  const staffNames = (staffRows ?? []).map((s: { id: string; name: string }) => String(s.name));
  for (const e of employees) {
    if (e.staff_member_id || e.hours <= 0 || !e.push_key || !e.push_key.startsWith('id:')) continue;
    if (sharedNames.includes(e.employee_name)) continue;
    const role = newHireRole(e.position_name);
    if (!role) continue;
    if (staffNames.some((n: string) => namesLookAlike(e.employee_name, n))) continue;
    const { data: added, error: addErr } = await admin
      .from('staff_members')
      .insert({ location_id: locationId, name: e.employee_name, role, bank_linked: false, payout_method: 'eft' })
      .select('id')
      .single();
    if (addErr || !added) {
      console.warn('[pushHours] adding new hire failed:', e.employee_name, addErr?.message);
      continue;
    }
    e.staff_member_id = added.id;
    staffNames.push(e.employee_name);
    newLinks.push({ location_id: locationId, push_key: e.push_key, push_employee_name: e.employee_name, staff_member_id: added.id });
    await admin.from('mise_alerts').insert({
      location_id: locationId,
      kind: 'new_hire',
      title: `${e.employee_name} added from Push (${role})`,
      body: `Worked on ${date} and wasn't in Mise yet. Check their name and role in Staff, and send them an invite when ready.`,
      staff_id: added.id,
    });
    console.log('[pushHours] new hire added —', e.employee_name, '|', role, '| location', locationId);
  }

  if (newLinks.length) {
    const { error: linkErr } = await admin
      .from('push_employee_links')
      .upsert(newLinks, { onConflict: 'location_id,push_key', ignoreDuplicates: true });
    // Not fatal: the hours are matched this time either way.
    if (linkErr) console.warn('[pushHours] remembering links failed:', linkErr.message);
  }

  const syncedAt = new Date().toISOString();
  const { error: saveErr } = await admin
    .from('push_hours')
    .upsert({ location_id: locationId, business_date: date, employees, synced_at: syncedAt }, { onConflict: 'location_id,business_date' });
  if (saveErr) throw new Error(`saving hours failed: ${saveErr.message}`);

  // The older single-day cache (still read by the POS page).
  await admin.from('locations')
    .update({ push_labour_cache: employees, push_labour_cache_date: date })
    .eq('id', locationId);

  return {
    date,
    employees,
    totalHours: Math.round(employees.reduce((s, e) => s + e.hours, 0) * 100) / 100,
    matchedCount: employees.filter((e) => e.staff_member_id !== null).length,
    sharedNames,
    syncedAt,
  };
}

// Link (or unlink, staffMemberId = null) one Push employee to a Mise staff
// member, then update the hours already kept so Calculate and the server's
// payout checks both see the link straight away.
export async function linkPushEmployee(
  // deno-lint-ignore no-explicit-any
  admin: any,
  locationId: string,
  pushKey: string,
  employeeName: string,
  staffMemberId: string | null,
  userId: string,
): Promise<{ updatedDays: number }> {
  if (staffMemberId) {
    const { error } = await admin
      .from('push_employee_links')
      .upsert({
        location_id: locationId,
        push_key: pushKey,
        push_employee_name: employeeName,
        staff_member_id: staffMemberId,
        linked_by: userId,
      }, { onConflict: 'location_id,push_key' });
    if (error) throw new Error(`saving link failed: ${error.message}`);
  } else {
    const { error } = await admin
      .from('push_employee_links')
      .delete()
      .eq('location_id', locationId)
      .eq('push_key', pushKey);
    if (error) throw new Error(`removing link failed: ${error.message}`);
  }

  // Hours kept for the last 120 days.
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { data: rows, error: rowsErr } = await admin
    .from('push_hours')
    .select('business_date, employees')
    .eq('location_id', locationId)
    .gte('business_date', since);
  if (rowsErr) throw new Error(`hours lookup failed: ${rowsErr.message}`);

  let updatedDays = 0;
  for (const row of rows ?? []) {
    const employees = (row.employees ?? []) as PushHoursEntry[];
    let changed = false;
    const next = employees.map((e) => {
      const samePerson = entryKey(e) === pushKey ||
        (!e.push_key && normalizeName(String(e.employee_name ?? '')) === normalizeName(employeeName));
      if (!samePerson) return e;
      if ((e.staff_member_id ?? null) === staffMemberId) return e;
      changed = true;
      return { ...e, staff_member_id: staffMemberId, push_key: pushKey };
    });
    if (!changed) continue;
    const { error: upErr } = await admin
      .from('push_hours')
      .update({ employees: next })
      .eq('location_id', locationId)
      .eq('business_date', row.business_date);
    if (upErr) throw new Error(`updating kept hours failed: ${upErr.message}`);
    updatedDays++;
  }
  return { updatedDays };
}
