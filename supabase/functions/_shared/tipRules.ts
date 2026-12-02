// Tip-out rules: who gives → who receives → % → of what → split how.
// The same file lives in lib/ (the app) and supabase/functions/_shared/
// (the server). Keep the two copies identical.

export type TipGiver = 'servers' | 'bar';
export type TipReceiver = 'bar' | 'house_pool' | 'kitchen';
export type TipBasis = 'sales' | 'food_sales' | 'drink_sales';
export type TipSplit = 'hours' | 'equal';

export interface TipRule {
  giver: TipGiver;
  receiver: TipReceiver;
  percent: number; // e.g. 1.5 means 1.5%
  basis: TipBasis;
  split: TipSplit;
}

export const GIVER_LABELS: Record<TipGiver, string> = {
  servers: 'Servers',
  bar: 'Bar',
};
export const RECEIVER_LABELS: Record<TipReceiver, string> = {
  bar: 'Bar (bartenders)',
  house_pool: 'House pool (runners, hosts, support)',
  kitchen: 'Kitchen',
};
export const BASIS_LABELS: Record<TipBasis, string> = {
  sales: 'Total sales',
  food_sales: 'Food sales',
  drink_sales: 'Drink sales',
};
export const SPLIT_LABELS: Record<TipSplit, string> = {
  hours: 'By hours',
  equal: 'Equally',
};

// Food and drink need a sales-by-category report, which isn't read yet.
export const AVAILABLE_BASES: TipBasis[] = ['sales'];

// Used until an owner or regional manager saves rules for a location.
export const DEFAULT_TIP_RULES: TipRule[] = [
  { giver: 'servers', receiver: 'bar', percent: 1.5, basis: 'sales', split: 'hours' },
  { giver: 'servers', receiver: 'house_pool', percent: 1.5, basis: 'sales', split: 'hours' },
  { giver: 'bar', receiver: 'house_pool', percent: 0, basis: 'sales', split: 'hours' },
];

/** One rule in plain English. */
export function describeTipRule(r: TipRule): string {
  const giver = r.giver === 'servers' ? 'Each server gives' : 'Each bar gives';
  const basis = r.giver === 'servers'
    ? `their ${BASIS_LABELS[r.basis].toLowerCase()}`
    : `its ${BASIS_LABELS[r.basis].toLowerCase()}`;
  const receiver = r.receiver === 'house_pool' ? 'the house pool' : r.receiver === 'bar' ? 'the bar' : 'the kitchen';
  const split = r.split === 'hours' ? 'split by hours worked' : 'split equally';
  return `${giver} ${r.percent}% of ${basis} to ${receiver}, ${split}.`;
}

/** Checks a rule list. Returns the cleaned rules, or an error to show. */
export function validateTipRules(input: unknown): { rules: TipRule[]; error: string | null } {
  if (!Array.isArray(input)) return { rules: [], error: 'Rules must be a list' };
  if (input.length > 10) return { rules: [], error: 'At most 10 rules' };
  const rules: TipRule[] = [];
  const seen = new Set<string>();
  const splitByReceiver = new Map<string, TipSplit>();
  for (const raw of input) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const giver = r.giver as TipGiver;
    const receiver = r.receiver as TipReceiver;
    const basis = r.basis as TipBasis;
    const split = r.split as TipSplit;
    const percent = typeof r.percent === 'number' ? r.percent : Number(r.percent);
    if (!(giver in GIVER_LABELS)) return { rules: [], error: 'Each rule needs who gives (servers or bar)' };
    if (!(receiver in RECEIVER_LABELS)) return { rules: [], error: 'Each rule needs who receives' };
    if (giver === 'bar' && receiver === 'bar') return { rules: [], error: "The bar can't tip out to itself" };
    if (!(basis in BASIS_LABELS)) return { rules: [], error: 'Each rule needs what the % is of' };
    if (!AVAILABLE_BASES.includes(basis)) {
      return { rules: [], error: `${BASIS_LABELS[basis]} needs the food & drink sales report, which Mise can't read yet. Use total sales for now.` };
    }
    if (!(split in SPLIT_LABELS)) return { rules: [], error: 'Each rule needs how it is split' };
    if (!Number.isFinite(percent) || percent < 0 || percent > 20) {
      return { rules: [], error: 'Each % must be between 0 and 20' };
    }
    if (Math.abs(Math.round(percent * 100) - percent * 100) > 1e-6) return { rules: [], error: 'Use at most 2 decimals for a %' };
    const key = `${giver}>${receiver}`;
    if (seen.has(key)) {
      return { rules: [], error: `There are two rules for ${GIVER_LABELS[giver]} → ${RECEIVER_LABELS[receiver]}. Combine them into one.` };
    }
    seen.add(key);
    const prevSplit = splitByReceiver.get(receiver);
    if (prevSplit && prevSplit !== split) {
      return { rules: [], error: `Everything paid to ${RECEIVER_LABELS[receiver]} must be split the same way.` };
    }
    splitByReceiver.set(receiver, split);
    rules.push({ giver, receiver, percent, basis, split });
  }
  return { rules, error: null };
}
