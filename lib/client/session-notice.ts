const key = 'lentaro:session-ended';

export function redirectUnauthorized() {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(key, String(Date.now()));
  } catch { /* Restricted storage must never prevent navigation. */ }
  window.location.assign('/login');
}

export function consumeSessionNotice() {
  try {
    const timestamp = window.sessionStorage.getItem(key);
    if (!timestamp) return false;
    window.sessionStorage.removeItem(key);
    const age = Date.now() - Number(timestamp);
    return age >= 0 && age < 60_000;
  } catch {
    return false;
  }
}
