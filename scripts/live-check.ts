// One-minute check that the REAL weather service is reachable from this machine and the app can read it.
// Usage: npm run live:check
import { LIVE_SITES, decide, parseOpenMeteo } from '../server/liveData';

let bad = 0;
for (const site of LIVE_SITES) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${site.lat}&longitude=${site.lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m&wind_speed_unit=kmh`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = parseOpenMeteo(await res.json());
    const d = decide(r);
    console.log(`OK    ${site.name.padEnd(28)} ${r.tempC.toFixed(1)} °C  ${r.humidityPct.toFixed(0)} %  wind ${r.windKph.toFixed(0)} / gusts ${r.gustKph.toFixed(0)} km/h  -> ${d.scenario} (${d.reason})`);
  } catch (e) {
    bad++;
    console.log(`FAIL  ${site.name.padEnd(28)} ${e instanceof Error ? e.message : e}`);
  }
}
if (bad) console.log('\nThe app will still run: live mode falls back to the simulator when the service cannot be reached.');
process.exit(bad ? 1 : 0);
