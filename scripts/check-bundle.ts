/**
 * Fails the build if the browser bundle contains anything that must stay server-side:
 *  - the legacy hard-coded ledger signing secret,
 *  - any secret/token value currently configured (env or dev secrets file),
 *  - the SHA-256 round-constant table (proves the crypto/ledger module was not bundled),
 *  - references to the signing-secret environment variable names,
 *  - the offline terrain tooling: the `geotiff` library (tag names GDAL_NODATA / GeographicTypeGeoKey / ModelTiepoint)
 *    and the Copernicus tile bucket host, which belong to `npm run terrain:fetch` only.
 */
import fs from 'node:fs';
import path from 'node:path';

const dist = path.resolve(process.cwd(), 'dist');
if (!fs.existsSync(dist)) {
  console.error('dist/ not found; run `npm run build` first.');
  process.exit(1);
}

function* walk(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/\.(js|css|html|map|json)$/.test(e.name)) yield p;
  }
}

const forbidden: Array<[string, string]> = [
  ['ARRAKIS-PULSE-PROTOCOL-SIG-KEY', 'legacy hard-coded signing secret'],
  ['ARRAKIS_LEDGER_SECRET', 'signing-secret variable name'],
  ['ARRAKIS_OPERATOR_TOKEN', 'operator-token variable name'],
  ['ARRAKIS_ADMIN_TOKEN', 'admin-token variable name'],
  ['1116352408', 'SHA-256 constant table (crypto module leaked into the client bundle)'],
  ['createHmacSigner', 'HMAC signer factory'],
  ['GDAL_NODATA', 'geotiff library (offline terrain tooling leaked into the client bundle)'],
  ['GeographicTypeGeoKey', 'geotiff library (offline terrain tooling leaked into the client bundle)'],
  ['ModelTiepoint', 'geotiff library (offline terrain tooling leaked into the client bundle)'],
  ['copernicus-dem-30m', 'terrain tile bucket host (belongs to the offline fetch script only)'],
];

for (const file of [process.env.ARRAKIS_LEDGER_SECRET, process.env.ARRAKIS_OPERATOR_TOKEN, process.env.ARRAKIS_ADMIN_TOKEN]) void file;
try {
  const dev = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/.dev-secrets.json'), 'utf8')) as Record<string, string>;
  for (const [k, v] of Object.entries(dev)) forbidden.push([v, `development ${k}`]);
} catch { /* no dev secrets file */ }
for (const [name, v] of Object.entries({ ledger: process.env.ARRAKIS_LEDGER_SECRET, operator: process.env.ARRAKIS_OPERATOR_TOKEN, admin: process.env.ARRAKIS_ADMIN_TOKEN })) {
  if (v) forbidden.push([v, `configured ${name} secret`]);
}

let bad = 0;
let scanned = 0;
for (const f of walk(dist)) {
  const text = fs.readFileSync(f, 'utf8');
  scanned++;
  for (const [needle, why] of forbidden) {
    if (needle && text.includes(needle)) {
      console.error(`FAIL ${path.relative(process.cwd(), f)} contains ${why}`);
      bad++;
    }
  }
}
if (bad) process.exit(1);
console.log(`OK: scanned ${scanned} bundle files; no signing material or crypto module in the client bundle.`);
