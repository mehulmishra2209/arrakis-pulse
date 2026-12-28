/**
 * Onboarding bypass, for development, automated tests and troubleshooting ONLY.
 *
 * Normal onboarding (a valid operator name) cannot be skipped. `?intro=0` skips it only where the bypass is
 * explicitly permitted: in the Vite dev server, or when the server was started with ARRAKIS_ONBOARDING_BYPASS=true
 * (it then adds a marker to index.html). A production server does not do that by default, so on a deployed
 * build `?intro=0` does nothing. While a bypass is in use the top bar says so ("Test mode"): it is never silent.
 * The bypass is not a security control: it only skips an onboarding screen and grants no access.
 */
export function bypassAllowed(): boolean {
  try {
    if (import.meta.env.DEV) return true;
    return document.querySelector('meta[name="arrakis-onboarding-bypass"]')?.getAttribute('content') === 'true';
  } catch { return false; }
}
export function bypassRequested(): boolean {
  try { return new URLSearchParams(window.location.search).get('intro') === '0'; } catch { return false; }
}
export const bypassActive = () => bypassAllowed() && bypassRequested();
