// "Open as manager": an owner or regional manager chooses one of their
// restaurants and uses the GM screens for it. The choice is remembered for
// this browser (web) or this app session (iPhone) until they go back.
// GMs never set it; the database rules decide what anyone can actually see.
import { Platform } from 'react-native';

const KEY = 'mise.activeLocation';

type Active = { id: string; name: string } | null;
let current: Active = null;
let loaded = false;
const listeners = new Set<(a: Active) => void>();

function load(): Active {
  if (!loaded) {
    loaded = true;
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      try {
        const raw = window.localStorage.getItem(KEY);
        current = raw ? (JSON.parse(raw) as Active) : null;
      } catch { current = null; }
    }
  }
  return current;
}

export function getActiveLocation(): Active {
  return load();
}

export function setActiveLocation(a: Active): void {
  current = a;
  loaded = true;
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    try {
      if (a) window.localStorage.setItem(KEY, JSON.stringify(a));
      else window.localStorage.removeItem(KEY);
    } catch { /* private mode: keep it in memory only */ }
  }
  listeners.forEach((fn) => fn(a));
}

export function onActiveLocationChange(fn: (a: Active) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

// For queries on the locations table: { id } while a restaurant is open, else {}.
export function activeLocationMatch(): Record<string, string> {
  const a = load();
  return a ? { id: a.id } : {};
}

// For queries on tables with a location_id column.
export function activeLocationColumnMatch(): Record<string, string> {
  const a = load();
  return a ? { location_id: a.id } : {};
}
