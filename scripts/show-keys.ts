/**
 * Development helper: prints the operator/admin keys the dev server is using, plus one-click sign-in links.
 * Reads the same sources the server does (.env, environment, data/.dev-secrets.json). Refuses in production.
 */
import { loadConfig, loadDotEnv } from '../server/config';

if (process.env.NODE_ENV === 'production') {
  console.error('npm run keys is a development helper and is disabled when NODE_ENV=production.');
  process.exit(1);
}
loadDotEnv();
const c = loadConfig();
const where = c.devSecretsFile ? `generated dev secrets (${c.devSecretsFile})` : 'your environment / .env';
console.log(`Keys source: ${where}\n`);
console.log(`operator key: ${c.operatorToken}`);
console.log(`admin key:    ${c.adminToken}\n`);
for (const origin of ['http://localhost:5173', `http://localhost:${c.port}`]) {
  console.log(`${origin}/#access=${c.operatorToken}   (operator)`);
}
console.log('\nThe key sits in the URL fragment, which browsers never send to a server; the app stores it for this tab only.');
