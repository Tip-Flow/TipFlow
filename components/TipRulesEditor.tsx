import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { supabase } from '../lib/supabase';
import {
  AVAILABLE_BASES,
  BASIS_LABELS,
  DEFAULT_TIP_RULES,
  GIVER_LABELS,
  RECEIVER_LABELS,
  SPLIT_LABELS,
  describeTipRule,
  type TipBasis,
  type TipGiver,
  type TipReceiver,
  type TipRule,
  type TipSplit,
} from '../lib/tipRules';

const CARD = '#162019';
const BLUE = '#4169E1';
const AMBER = '#f59e0b';
const RED = '#ff4d4d';
const GREEN = '#4ade80';
const MUTED = '#6b7a74';
const WHITE = '#e8f0ec';
const BORDER = '#1f3028';

type Draft = { key: number; giver: TipGiver; receiver: TipReceiver; percent: string; basis: TipBasis; split: TipSplit };
type History = { effective_from: string; rules: TipRule[]; created_at: string };

// Starting points. The percentages are placeholders: set your own before saving.
const TEMPLATES: Array<{ name: string; note: string; rules: TipRule[] }> = [
  {
    name: 'Bar + house pool',
    note: 'Servers tip out the bar and the support staff.',
    rules: [
      { giver: 'servers', receiver: 'bar', percent: 1.5, basis: 'sales', split: 'hours' },
      { giver: 'servers', receiver: 'house_pool', percent: 1.5, basis: 'sales', split: 'hours' },
      { giver: 'bar', receiver: 'house_pool', percent: 1, basis: 'sales', split: 'hours' },
    ],
  },
  {
    name: 'Bar + house pool + kitchen',
    note: 'Adds a kitchen share from servers and the bar.',
    rules: [
      { giver: 'servers', receiver: 'bar', percent: 1.5, basis: 'sales', split: 'hours' },
      { giver: 'servers', receiver: 'house_pool', percent: 1.5, basis: 'sales', split: 'hours' },
      { giver: 'servers', receiver: 'kitchen', percent: 1, basis: 'sales', split: 'hours' },
      { giver: 'bar', receiver: 'house_pool', percent: 1, basis: 'sales', split: 'hours' },
      { giver: 'bar', receiver: 'kitchen', percent: 0.5, basis: 'sales', split: 'hours' },
    ],
  },
  {
    name: 'House pool only',
    note: 'One tip-out from servers, shared by everyone in support.',
    rules: [
      { giver: 'servers', receiver: 'house_pool', percent: 3, basis: 'sales', split: 'hours' },
    ],
  },
];

type PreviewSide = {
  lines: Array<{ rule: string; giver: string; receiver: string; cents: number }>;
  by_receiver: Record<string, number>;
  servers_give: number;
  servers_keep: number;
  bar_gives: number;
};
type Preview = {
  date: string; servers: number; server_sales: number; server_tips: number; bar_sales: number; bar_tips: number;
  draft: PreviewSide; current: PreviewSide;
};
const money = (c: number) => `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;

let nextKey = 1;
const toDraft = (r: TipRule): Draft => ({ key: nextKey++, ...r, percent: String(r.percent) });
const today = () => new Date().toLocaleDateString('en-CA');

async function fnErrorMessage(err: unknown, fallback: string): Promise<string> {
  try {
    const ctx = await (err as { context?: Response }).context?.json();
    if (ctx?.error) return ctx.error;
  } catch { /* keep fallback */ }
  return fallback;
}

function Chips<T extends string>({
  options, value, labels, onChange, disabled, unavailable,
}: {
  options: T[]; value: T; labels: Record<T, string>; onChange: (v: T) => void;
  disabled?: boolean; unavailable?: T[];
}) {
  return (
    <View style={s.chips}>
      {options.map((o) => {
        const off = unavailable?.includes(o);
        return (
          <Pressable
            key={o}
            disabled={disabled || off}
            onPress={() => onChange(o)}
            style={[s.chip, value === o && s.chipOn, off && s.chipOff]}
          >
            <Text style={[s.chipText, value === o && s.chipTextOn]}>
              {labels[o]}{off ? ' (soon)' : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Tip-out rules for one location. Owners and regional managers can change
 * them (with a start date, so past nights keep their rules); GMs see them
 * read-only.
 */
export function TipRulesEditor({ locationId }: { locationId: string | null }) {
  const [loading, setLoading] = useState(true);
  const [canEdit, setCanEdit] = useState(false);
  const [isDefault, setIsDefault] = useState(true);
  const [effectiveFrom, setEffectiveFrom] = useState<string | null>(null);
  const [rules, setRules] = useState<TipRule[]>(DEFAULT_TIP_RULES);
  const [history, setHistory] = useState<History[]>([]);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [startDate, setStartDate] = useState(today());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewMsg, setPreviewMsg] = useState('');
  const [previewing, setPreviewing] = useState(false);

  const apply = (data: any) => {
    setCanEdit(!!data?.can_edit);
    setIsDefault(!!data?.is_default);
    setEffectiveFrom(data?.effective_from ?? null);
    setRules((data?.rules ?? DEFAULT_TIP_RULES) as TipRule[]);
    setHistory((data?.history ?? []) as History[]);
  };

  const load = useCallback(async () => {
    if (!locationId) return;
    setLoading(true);
    setError('');
    try {
      const { data, error: fnErr } = await supabase.functions.invoke('tip-rules', {
        body: { action: 'get', location_id: locationId },
      });
      if (fnErr) throw new Error(await fnErrorMessage(fnErr, 'Could not load the tip-out rules.'));
      apply(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [locationId]);

  useEffect(() => { load(); }, [load]);

  function startEditing() {
    setDrafts(rules.map(toDraft));
    setStartDate(today());
    setError('');
    setSaved('');
    setEditing(true);
  }

  function applyTemplate(t: (typeof TEMPLATES)[number]) {
    setDrafts(t.rules.map(toDraft));
    setPreview(null);
    setPreviewMsg(`Started from "${t.name}". Set your own percentages, then test them.`);
  }

  // What the draft rules would have done on the last confirmed night, next to the rules in force.
  async function testOnLastNight() {
    if (!locationId) return;
    setPreviewing(true);
    setPreviewMsg('');
    try {
      const payload = drafts.map((d) => ({
        giver: d.giver, receiver: d.receiver, percent: Number(d.percent), basis: d.basis, split: d.split,
      }));
      const { data, error: fnErr } = await supabase.functions.invoke('tip-rules', {
        body: { action: 'preview', location_id: locationId, rules: payload },
      });
      if (fnErr) throw new Error(await fnErrorMessage(fnErr, 'Could not test the rules.'));
      setPreview((data?.preview ?? null) as Preview | null);
      if (!data?.preview) setPreviewMsg(data?.message ?? 'Nothing to test on yet.');
    } catch (e) {
      setPreviewMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewing(false);
    }
  }

  function patch(key: number, p: Partial<Draft>) {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...p } : d)));
  }

  async function save() {
    if (!locationId) return;
    setSaving(true);
    setError('');
    try {
      const payload = drafts.map((d) => ({
        giver: d.giver, receiver: d.receiver, percent: Number(d.percent), basis: d.basis, split: d.split,
      }));
      const { data, error: fnErr } = await supabase.functions.invoke('tip-rules', {
        body: { action: 'save', location_id: locationId, effective_from: startDate, rules: payload },
      });
      if (fnErr) throw new Error(await fnErrorMessage(fnErr, 'Could not save the rules.'));
      apply(data);
      setEditing(false);
      setSaved(`Saved. These rules apply to shifts from ${startDate}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  if (!locationId || loading) return <ActivityIndicator color={BLUE} style={{ marginTop: 24 }} />;

  const shown = rules.filter((r) => r.percent > 0);

  return (
    <View style={s.wrap}>
      <Text style={s.heading}>Tip-Out Rules</Text>
      <Text style={s.sub}>
        {isDefault ? 'Default rules. Nothing has been saved for this location yet.' : `In force since ${effectiveFrom}.`}
      </Text>

      {!editing && (
        <View style={s.card}>
          {shown.length === 0 && <Text style={s.rule}>No tip-outs: servers keep all their tips.</Text>}
          {shown.map((r) => (
            <Text key={`${r.giver}-${r.receiver}`} style={s.rule}>• {describeTipRule(r)}</Text>
          ))}
        </View>
      )}

      {!editing && !canEdit && (
        <Text style={s.note}>If this needs to be adjusted, please reach out to your regional manager.</Text>
      )}
      {!editing && canEdit && (
        <Pressable style={s.primary} onPress={startEditing}>
          <Text style={s.primaryText}>Change rules</Text>
        </Pressable>
      )}
      {!!saved && <Text style={s.ok}>{saved}</Text>}

      {editing && (
        <>
          <Text style={s.label}>Start from a template (optional)</Text>
          <View style={s.chips}>
            {TEMPLATES.map((t) => (
              <Pressable key={t.name} style={s.chip} onPress={() => applyTemplate(t)}>
                <Text style={s.chipText}>{t.name}</Text>
              </Pressable>
            ))}
          </View>
          {drafts.map((d, i) => (
            <View key={d.key} style={s.card}>
              <View style={s.rowHead}>
                <Text style={s.label}>Rule {i + 1}</Text>
                <Pressable onPress={() => setDrafts((prev) => prev.filter((x) => x.key !== d.key))}>
                  <Text style={s.remove}>Remove</Text>
                </Pressable>
              </View>
              <Text style={s.label}>Who gives</Text>
              <Chips
                options={['servers', 'bar'] as TipGiver[]}
                value={d.giver}
                labels={GIVER_LABELS}
                onChange={(v) => patch(d.key, { giver: v, receiver: v === 'bar' && d.receiver === 'bar' ? 'house_pool' : d.receiver })}
              />
              <Text style={s.label}>Who receives</Text>
              <Chips
                options={(d.giver === 'bar' ? ['house_pool', 'kitchen'] : ['bar', 'house_pool', 'kitchen']) as TipReceiver[]}
                value={d.receiver}
                labels={RECEIVER_LABELS}
                onChange={(v) => patch(d.key, { receiver: v })}
              />
              <Text style={s.label}>Percent</Text>
              <View style={s.pctRow}>
                <TextInput
                  style={s.pct}
                  value={d.percent}
                  onChangeText={(t) => { if (/^\d{0,2}(\.\d{0,2})?$/.test(t)) patch(d.key, { percent: t }); }}
                  keyboardType="decimal-pad"
                  placeholder="0"
                  placeholderTextColor={MUTED}
                />
                <Text style={s.pctSign}>%</Text>
              </View>
              <Text style={s.label}>Of what</Text>
              <Chips
                options={['sales', 'food_sales', 'drink_sales'] as TipBasis[]}
                value={d.basis}
                labels={BASIS_LABELS}
                unavailable={(['food_sales', 'drink_sales'] as TipBasis[]).filter((b) => !AVAILABLE_BASES.includes(b))}
                onChange={(v) => patch(d.key, { basis: v })}
              />
              <Text style={s.label}>Split how</Text>
              <Chips
                options={['hours', 'equal'] as TipSplit[]}
                value={d.split}
                labels={SPLIT_LABELS}
                onChange={(v) => patch(d.key, { split: v })}
              />
              <Text style={s.preview}>
                {describeTipRule({ giver: d.giver, receiver: d.receiver, percent: Number(d.percent) || 0, basis: d.basis, split: d.split })}
              </Text>
            </View>
          ))}

          <Pressable
            style={s.secondary}
            onPress={() => setDrafts((prev) => [...prev, toDraft({ giver: 'servers', receiver: 'house_pool', percent: 0, basis: 'sales', split: 'hours' })])}
          >
            <Text style={s.secondaryText}>+ Add rule</Text>
          </Pressable>

          <Pressable style={[s.secondary, previewing && { opacity: 0.6 }]} onPress={testOnLastNight} disabled={previewing}>
            {previewing ? <ActivityIndicator color={BLUE} /> : <Text style={s.secondaryText}>Test on last night</Text>}
          </Pressable>
          {!!previewMsg && <Text style={s.note}>{previewMsg}</Text>}
          {preview && (
            <View style={s.card}>
              <Text style={s.rule}>
                On {preview.date}: {preview.servers} server{preview.servers === 1 ? '' : 's'} sold {money(preview.server_sales)} and made {money(preview.server_tips)} in tips; the bar sold {money(preview.bar_sales)}.
              </Text>
              <View style={s.pvRow}>
                <Text style={[s.pvCell, s.pvHead, { flex: 2 }]}></Text>
                <Text style={[s.pvCell, s.pvHead]}>Now</Text>
                <Text style={[s.pvCell, s.pvHead]}>New</Text>
              </View>
              {(['bar', 'house_pool', 'kitchen'] as TipReceiver[]).map((rc) => {
                const now = preview.current.by_receiver[rc] ?? 0;
                const neu = preview.draft.by_receiver[rc] ?? 0;
                if (!now && !neu) return null;
                return (
                  <View key={rc} style={s.pvRow}>
                    <Text style={[s.pvCell, { flex: 2 }]}>To {RECEIVER_LABELS[rc]}</Text>
                    <Text style={s.pvCell}>{money(now)}</Text>
                    <Text style={[s.pvCell, neu !== now && { color: BLUE, fontWeight: '700' }]}>{money(neu)}</Text>
                  </View>
                );
              })}
              <View style={s.pvRow}>
                <Text style={[s.pvCell, { flex: 2, fontWeight: '700' }]}>Servers keep</Text>
                <Text style={s.pvCell}>{money(preview.current.servers_keep)}</Text>
                <Text style={[s.pvCell, { fontWeight: '700' }, preview.draft.servers_keep !== preview.current.servers_keep && { color: BLUE }]}>{money(preview.draft.servers_keep)}</Text>
              </View>
              {preview.server_tips > 0 && (
                <Text style={s.sub}>
                  Servers would keep {Math.round((preview.draft.servers_keep / preview.server_tips) * 100)}% of their tips (now {Math.round((preview.current.servers_keep / preview.server_tips) * 100)}%).
                </Text>
              )}
              {preview.draft.servers_keep < 0 && (
                <Text style={s.error}>Servers would give out more than they made in tips that night.</Text>
              )}
            </View>
          )}

          <Text style={s.label}>These rules start on (YYYY-MM-DD)</Text>
          <TextInput
            style={s.date}
            value={startDate}
            onChangeText={setStartDate}
            placeholder="2026-12-01"
            placeholderTextColor={MUTED}
            autoCapitalize="none"
          />
          <Text style={s.note}>
            Shifts before this date keep the rules they had. Shifts already paid out are never changed.
          </Text>

          {!!error && <Text style={s.error}>{error}</Text>}
          <View style={s.btnRow}>
            <Pressable style={[s.secondary, { flex: 1 }]} onPress={() => { setEditing(false); setError(''); }} disabled={saving}>
              <Text style={s.secondaryText}>Cancel</Text>
            </Pressable>
            <Pressable style={[s.primary, { flex: 1 }, saving && { opacity: 0.6 }]} onPress={save} disabled={saving}>
              {saving ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Save rules</Text>}
            </Pressable>
          </View>
        </>
      )}

      {!editing && !!error && <Text style={s.error}>{error}</Text>}

      {!editing && history.length > 0 && (
        <View style={{ marginTop: 16 }}>
          <Text style={s.label}>History</Text>
          {history.map((h) => (
            <View key={h.effective_from} style={s.histRow}>
              <Text style={s.histDate}>From {h.effective_from}</Text>
              {h.rules.filter((r) => r.percent > 0).map((r) => (
                <Text key={`${r.giver}-${r.receiver}`} style={s.histRule}>{describeTipRule(r)}</Text>
              ))}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  heading: { fontSize: 20, fontWeight: '800', color: WHITE },
  sub: { fontSize: 13, color: MUTED },
  card: { backgroundColor: CARD, borderColor: BORDER, borderWidth: 1, borderRadius: 12, padding: 14, gap: 6 },
  rule: { fontSize: 14, color: WHITE, lineHeight: 20 },
  note: { fontSize: 13, color: AMBER },
  ok: { fontSize: 13, color: GREEN, fontWeight: '700' },
  error: { fontSize: 13, color: RED, fontWeight: '700' },
  label: { fontSize: 11, fontWeight: '700', color: MUTED, letterSpacing: 0.6, textTransform: 'uppercase', marginTop: 4 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  remove: { fontSize: 13, color: RED, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderColor: BORDER, borderWidth: 1, borderRadius: 999, paddingVertical: 6, paddingHorizontal: 12 },
  chipOn: { backgroundColor: BLUE, borderColor: BLUE },
  chipOff: { opacity: 0.4 },
  chipText: { fontSize: 13, color: WHITE },
  chipTextOn: { color: '#ffffff', fontWeight: '700' },
  pctRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pct: { width: 80, borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 8, color: WHITE, fontSize: 16 },
  pctSign: { fontSize: 16, color: WHITE },
  preview: { fontSize: 13, color: BLUE, fontWeight: '600', marginTop: 4 },
  date: { borderColor: BORDER, borderWidth: 1, borderRadius: 8, padding: 10, color: WHITE, fontSize: 15 },
  btnRow: { flexDirection: 'row', gap: 10, marginTop: 4 },
  primary: { backgroundColor: BLUE, borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  primaryText: { color: '#ffffff', fontWeight: '800', fontSize: 15 },
  secondary: { borderColor: BLUE, borderWidth: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  secondaryText: { color: BLUE, fontWeight: '700', fontSize: 15 },
  histRow: { borderBottomColor: BORDER, borderBottomWidth: 1, paddingVertical: 8, gap: 2 },
  histDate: { fontSize: 13, color: WHITE, fontWeight: '700' },
  histRule: { fontSize: 12, color: MUTED },
  pvRow: { flexDirection: 'row', alignItems: 'center', borderBottomColor: BORDER, borderBottomWidth: 1, paddingVertical: 4 },
  pvCell: { flex: 1, fontSize: 13, color: WHITE, fontVariant: ['tabular-nums'] },
  pvHead: { color: MUTED, fontWeight: '700', fontSize: 11 },
});
