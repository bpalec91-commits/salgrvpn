const key = 'salgrvpn-state-v2';

export const defaults = {
  view: 'simple', connected: false, selectedId: null, selectedSubscription: null,
  settings: { updateMinutes: 60, maxConcurrent: 8, autoFastTest: true, autoSlowTest: false, autoSwitchBest: true, deletionThreshold: 25, locationRecalcKm: 100 },
  subscriptions: [], configs: [], logs: [], testReports: []
};

export function loadState() {
  try { return { ...structuredClone(defaults), ...JSON.parse(localStorage.getItem(key)) }; } catch { return structuredClone(defaults); }
}
export function saveState(state) { localStorage.setItem(key, JSON.stringify(state)); }