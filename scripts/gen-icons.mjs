import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';

const EXE = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const svg = readFileSync(new URL('../icons/icon.svg', import.meta.url), 'utf8');

const maskable = svg
  .replace('rx="112"', 'rx="0"')
  .replace(/<g stroke-width="26"/, '<g transform="translate(76.8 76.8) scale(0.7)" stroke-width="26"')
  .replace('cx="256" cy="256" r="118"', 'cx="256" cy="256" r="96"')
  .replace('font-size="176"', 'font-size="150"');

const targets = [
  { name: 'icon-192.png', size: 192, src: svg },
  { name: 'icon-512.png', size: 512, src: svg },
  { name: 'icon-180.png', size: 180, src: svg },
  { name: 'icon-maskable-512.png', size: 512, src: maskable },
];

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
for (const t of targets) {
  const page = await browser.newPage({ viewport: { width: t.size, height: t.size }, deviceScaleFactor: 1 });
  const dataUrl = 'data:image/svg+xml;base64,' + Buffer.from(t.src).toString('base64');
  await page.setContent(
    `<body style="margin:0"><img src="${dataUrl}" width="${t.size}" height="${t.size}"></body>`);
  await page.waitForTimeout(120);
  const buf = await page.screenshot({ omitBackground: true });
  writeFileSync(new URL('../icons/' + t.name, import.meta.url), buf);
  console.log('wrote', t.name);
  await page.close();
}
await browser.close();
