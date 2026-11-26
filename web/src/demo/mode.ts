/**
 * Demo mode: the UI is served by an in-browser simulator (web/src/demo) instead of the server.
 * Stored per browser, so turning it on never changes the app's data, sign-ins or integrations.
 */
const STORAGE_KEY = 'orrery:demo-mode';

export function isDemoMode(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Switches mode and reloads, so no page keeps data from the other mode. */
export function setDemoMode(on: boolean, landing = on ? '/investigate' : '/settings/demo'): void {
  if (on) {
    localStorage.setItem(STORAGE_KEY, '1');
  } else {
    localStorage.removeItem(STORAGE_KEY);
  }
  window.location.hash = landing;
  window.location.reload();
}
