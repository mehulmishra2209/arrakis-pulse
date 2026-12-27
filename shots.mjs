// Screenshot tool: node e2e/shots.mjs <scene> <hour> <ui|clean> <out.png> [module] [fx]
import { launchBrowser, openPage, sleep, stepToHour } from './lib.mjs';

const [, , scene, hour, mode, out, moduleName = 'overview', fx = 'full'] = process.argv;
const b = await launchBrowser();
const p = await openPage(b, { query: `?intro=0&fx=${fx}&scene=${scene}`, viewport: { width: 1600, height: 900 } });
await stepToHour(p, +hour);
await p.evaluate((m) => (location.hash = '/' + m), moduleName);
await sleep(2600);
if (mode === 'clean') await p.addStyleTag({ content: '.main-col,.rail,.scene-dock,.toasts,.banner{visibility:hidden!important}' });
await sleep(300);
await p.screenshot({ path: out });
console.log('saved', out);
await b.close();
