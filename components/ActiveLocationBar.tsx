import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { getActiveLocation, onActiveLocationChange, setActiveLocation } from '../lib/activeLocation';

// Shown across the GM screens while an owner or regional manager has
// "opened" one of their restaurants, with a way back to their own view.
export function ActiveLocationBar() {
  const router = useRouter();
  const [active, setActive] = useState(getActiveLocation());
  useEffect(() => onActiveLocationChange(setActive), []);
  if (!active) return null;
  return (
    <View style={s.bar}>
      <Text style={s.text} numberOfLines={1}>Viewing {active.name} as manager</Text>
      <Pressable
        onPress={() => {
          setActiveLocation(null);
          router.replace('/(regional)/locations');
        }}
        style={s.btn}
      >
        <Text style={s.btnText}>← Back to all locations</Text>
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  bar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12,
    backgroundColor: '#1e2a55', borderBottomColor: '#4169E1', borderBottomWidth: 1,
    paddingHorizontal: 16, paddingVertical: 10,
  },
  text: { flex: 1, color: '#e8f0ec', fontSize: 14, fontWeight: '700' },
  btn: { borderColor: '#4169E1', borderWidth: 1, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10 },
  btnText: { color: '#93a8f4', fontSize: 13, fontWeight: '700' },
});
