// REQ-UI-003 REQ-UI-032 REQ-SEC-014 — typefaces: Sora (Horizon display face for headings and figures), Manrope (display
// fallback), Inter (body), JetBrains Mono (code) and IBM Plex Sans Arabic for the ar locale. Each exposes a CSS
// variable that globals.css maps onto the --om-font-* tokens.
// The fonts ship with the console: next/font/local reads them from the Fontsource packages (OFL-1.1) installed with the
// console, so neither the build nor the browser fetches anything from outside (no Google Fonts call; air-gap ready).
// Plex Sans Arabic comes as two families, its Arabic and its Latin subset, stacked in that order for the ar locale.
import localFont from 'next/font/local';

export const sora = localFont({ src: '../../node_modules/@fontsource-variable/sora/files/sora-latin-wght-normal.woff2', weight: '100 800', variable: '--font-sora', display: 'swap' });
export const manrope = localFont({ src: '../../node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2', weight: '200 800', variable: '--font-manrope', display: 'swap' });
export const inter = localFont({ src: '../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', weight: '100 900', variable: '--font-inter', display: 'swap' });
export const jetbrainsMono = localFont({
  src: '../../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
  weight: '100 800',
  variable: '--font-jetbrains-mono',
  display: 'swap',
});
export const plexArabic = localFont({
  src: [
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-600-normal.woff2', weight: '600', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-arabic',
  display: 'swap',
});
export const plexArabicLatin = localFont({
  src: [
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-latin-600-normal.woff2', weight: '600', style: 'normal' },
    { path: '../../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-latin-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-arabic-latin',
  display: 'swap',
});

/** Class list for <html>: every variable is present in both locales so switching locale never reflows for fonts. */
export const fontClassNames = [sora.variable, manrope.variable, inter.variable, jetbrainsMono.variable, plexArabic.variable, plexArabicLatin.variable].join(' ');
