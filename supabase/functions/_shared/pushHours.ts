// Pull one night's hours from Push for a location, match them to Mise staff,
// and keep them (push_hours, plus the older single-day cache on locations).
import { getEmployeeLabour } from './push.ts';

// Labour types that represent non-worked time — excluded from hour totals
const NON_WORKED_TYPES = new Set(['vac', 'vacation', 'pto', 'holiday', 'stat', 'sick', 'leave']);

export interface PushHoursEntry {
  employee_name: string;
  staff_member_id: string | null;
  hours: number;
  position_name: string;
}

export interface PushHoursResult {
  date: string;
  employees: PushHoursEntry[];
  totalHours: number;
  matchedCount: number;
  sharedNames: string[];
  syncedAt: string;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

// deno-lint-ignore no-explicit-any
export async function syncPushHours(admin: any, locationId: string, pushCompanyId: number, date: string): Promise<PushHoursResult> {
  // Staff for name matching. Shared names are never matched.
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

  const rawRows = await getEmployeeLabour(pushCompanyId, date, date);

  const hoursPerEmployee = new Map<string, { hours: number; positionName: string }>();
  for (const row of rawRows) {
    if (NON_WORKED_TYPES.has(String(row.labourType).toLowerCase())) continue;
    const existing = hoursPerEmployee.get(row.employeeName) ?? { hours: 0, positionName: row.positionName };
    hoursPerEmployee.set(row.employeeName, {
      hours: Math.round((existing.hours + row.hours) * 100) / 100,
      positionName: existing.positionName || row.positionName,
    });
  }

  const employees: PushHoursEntry[] = [];
  const sharedNames: string[] = [];
  for (const [employeeName, { hours, positionName }] of hoursPerEmployee) {
    const key = normalizeName(employeeName);
    let staffMemberId: string | null = null;
    if (ambiguousNames.has(key)) sharedNames.push(employeeName);
    else staffMemberId = nameToId.get(key) ?? null;
    employees.push({ employee_name: employeeName, staff_member_id: staffMemberId, hours, position_name: positionName });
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
