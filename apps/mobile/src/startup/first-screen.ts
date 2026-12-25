/**
 * How far the first screen under the launch has come. `laid-out`: the app is on screen. `drawn`:
 * Agents shows its rows, its empty state or an error, not the skeleton. It only moves forward,
 * once per run of the app, as the launch shows only once. Kept outside React state, so only the
 * launch draws again when it changes, not the whole app.
 */
export type FirstScreen = 'mounting' | 'laid-out' | 'drawn';

let state: FirstScreen = 'mounting';
const listeners = new Set<() => void>();

function move(to: FirstScreen): void {
  state = to;
  listeners.forEach((listener) => listener());
}

export function markAppLaidOut(): void {
  if (state === 'mounting') move('laid-out');
}

export function markFirstScreenDrawn(): void {
  if (state !== 'drawn') move('drawn');
}

export function firstScreen(): FirstScreen {
  return state;
}

export function subscribeFirstScreen(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
