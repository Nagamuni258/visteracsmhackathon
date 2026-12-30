// The phone's Back button. Whatever is open registers how to close itself; the newest one
// goes first. MainActivity calls window.roadbumpBack() and leaves the app only on false.
import { useEffect, useRef } from 'react';

const layers = [];

// A layer returning false means "nothing to go back to here": the app goes to the background
export function goBack() {
  const layer = layers[layers.length - 1];
  return layer ? layer() !== false : false;
}

// `bottom` is for the tabs, which come after everything that lies on top of them
export function addLayer(layer, bottom = false) {
  if (bottom) layers.unshift(layer); else layers.push(layer);
  return () => { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
}

export function useBack(active, onBack, bottom = false) {
  const latest = useRef(onBack);
  useEffect(() => { latest.current = onBack; });
  useEffect(() => (active ? addLayer(() => latest.current(), bottom) : undefined), [active, bottom]);
}

// Tabs visited so far, the open one last. HUD is always the first, and no tab is in it twice,
// so Back passes each screen once and ends at the HUD.
export const openTab = (visited, tab) => (tab === 'hud' ? ['hud'] : [...visited.filter(t => t !== tab), tab]);

if (typeof window !== 'undefined') window.roadbumpBack = goBack;
