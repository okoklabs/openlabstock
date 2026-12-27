// A cookie is shared across tabs. Never send user or session data between them.
const logoutKey = 'ols.workbench.logout';

export function announceLogout() {
  try { localStorage.setItem(logoutKey, String(Date.now())); }
  catch { /* Storage can be disabled. The server still revokes the session. */ }
}

export function onOtherTabLogout(clear: () => void) {
  window.addEventListener('storage', event => {
    if (event.key === logoutKey && event.newValue !== null) clear();
  });
}
