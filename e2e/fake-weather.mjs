// A local stand-in for the Open-Meteo "current" endpoint, used ONLY by browser tests and offline demos
// (point the server at it with ARRAKIS_WEATHER_URL). Mode is switched via GET /__mode?m=calm|storm|heat|fail.
import http from 'node:http';
export function startFakeWeather(port) {
  let mode = 'calm';
  const cur = {
    calm: { temperature_2m: 31.4, relative_humidity_2m: 38, wind_speed_10m: 14, wind_gusts_10m: 22 },
    storm: { temperature_2m: 29.0, relative_humidity_2m: 22, wind_speed_10m: 52, wind_gusts_10m: 71 },
    heat: { temperature_2m: 47.5, relative_humidity_2m: 8, wind_speed_10m: 9, wind_gusts_10m: 15 },
  };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/__mode') { mode = u.searchParams.get('m') ?? 'calm'; res.end('ok'); return; }
    if (mode === 'fail') { res.statusCode = 503; res.end('down'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ current: { time: '2026-12-17T09:00', ...cur[mode] } }));
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}
