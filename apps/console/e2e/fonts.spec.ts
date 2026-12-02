// T-685 REQ-SEC-014 — the console's typefaces ship with it, per locale project: every font the dashboard loads comes
// from the console's own origin, nothing is fetched from Google's font hosts, and the faces the design names render
// (Inter for the body and Sora for headings in en; IBM Plex Sans Arabic in ar).
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { isLocale } from '@openmap/i18n';
import { signIn } from './auth';

const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const LOAD_MS = 60_000;
const GOOGLE_FONTS = /fonts\.(googleapis|gstatic)\.com/u;

test('the console serves its own fonts and fetches none from outside', async ({ page, baseURL }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  const fonts: string[] = [];
  const outside: string[] = [];
  page.on('request', (req) => {
    if (GOOGLE_FONTS.test(req.url())) outside.push(req.url());
    if (req.resourceType() === 'font') fonts.push(req.url());
  });

  await page.goto('/' + locale);
  await signIn(page, locale);
  // The sign-in page is Keycloak's (its own fonts, from the stack's Keycloak); judge the console's pages only.
  fonts.length = 0;
  outside.length = 0;
  await page.reload();
  await page.waitForLoadState('networkidle', { timeout: LOAD_MS });
  await page.evaluate(async () => document.fonts.ready);

  const origin = new URL(baseURL ?? page.url()).origin;
  expect(outside).toEqual([]);
  expect(fonts.length).toBeGreaterThan(0);
  for (const url of fonts) expect(new URL(url).origin, url).toBe(origin);

  const loaded = await page.evaluate(() => [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family));
  const families = loaded.join(' ');
  if (locale === 'ar') {
    expect(families).toMatch(/plexArabic/u);
  } else {
    expect(families).toMatch(/inter/u);
    expect(families).toMatch(/sora/u);
  }
  await page.screenshot({ path: screenshotsDir + 'fonts-' + locale + '.png' });
});
