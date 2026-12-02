// Who may act for a location — the same answer the database rules use
// (my_location_ids): Mise admin; GM for their own location; regional manager
// for their assigned locations (all of the organisation's until assigned);
// owner for every location in their organisation.

export const ADMIN_EMAILS = ['sukhi.muker@gmail.com', 'sukhi@drsukhi.com'];

type User = { id: string; email?: string | null };

export function isMiseAdmin(user: User): boolean {
  return ADMIN_EMAILS.includes((user.email ?? '').toLowerCase());
}

// deno-lint-ignore no-explicit-any
export async function locationIdsFor(admin: any, user: User): Promise<string[]> {
  const { data, error } = await admin.rpc('location_ids_for', { p_email: user.email ?? '', p_uid: user.id });
  if (error) {
    console.error('[access] location_ids_for failed:', error.message);
    return [];
  }
  // deno-lint-ignore no-explicit-any
  return (data ?? []).map((r: any) => (typeof r === 'string' ? r : String(Object.values(r)[0])));
}

// deno-lint-ignore no-explicit-any
export async function canActOnLocation(admin: any, user: User, locationId: string): Promise<boolean> {
  if (isMiseAdmin(user)) return true;
  if (!locationId) return false;
  return (await locationIdsFor(admin, user)).includes(locationId);
}

// Owners and regional managers set tip-out rules; GMs only view them.
// deno-lint-ignore no-explicit-any
export async function canEditRules(admin: any, user: User, locationId: string): Promise<boolean> {
  if (isMiseAdmin(user)) return true;
  if (!(await canActOnLocation(admin, user, locationId))) return false;
  const { data } = await admin
    .from('managers')
    .select('role')
    .or(`auth_user_id.eq.${user.id},email.ilike.${(user.email ?? '').replace(/[,()]/g, '')}`);
  // deno-lint-ignore no-explicit-any
  return (data ?? []).some((m: any) => m.role === 'owner' || m.role === 'regional_manager');
}
