// SPDX-License-Identifier: MIT
// Renders public/og.png (1200×630), the image link previews show. Run it again after changing
// the tagline: node scripts/og-image.mjs
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const out = fileURLToPath(new URL('../public/og.png', import.meta.url));
const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const mono = "Menlo, 'DejaVu Sans Mono', monospace";

// Grid lines and a T-account mark, drawn in the page's colours.
const grid = Array.from({ length: 22 }, (_, i) => i * 56)
  .map((x) => `<path d="M${x} 0V630M0 ${x}H1200" stroke="#fff" stroke-opacity="0.04"/>`)
  .join('');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="glow" cx="0.2" cy="0" r="0.9">
      <stop offset="0" stop-color="#3ee6a0" stop-opacity="0.22"/>
      <stop offset="0.6" stop-color="#3ee6a0" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="accent" x1="0" x2="1">
      <stop offset="0" stop-color="#3ee6a0"/><stop offset="0.55" stop-color="#8ff5cb"/><stop offset="1" stop-color="#7aa7ff"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="#07090b"/>
  ${grid}
  <rect width="1200" height="630" fill="url(#glow)"/>

  <g transform="translate(80 80)">
    <rect x="0.5" y="0.5" width="55" height="55" rx="15" fill="#0f1418" stroke="#2a3238"/>
    <path d="M12 18.5h32M28 18.5V44" stroke="#3ee6a0" stroke-width="3.8" stroke-linecap="round"/>
    <path d="M15 29h8M15 37h8M33 29h8M33 37h8" stroke="#e9eef1" stroke-width="3.2" stroke-linecap="round"/>
    <text x="76" y="38" font-family="${sans}" font-size="30" font-weight="600" fill="#e9eef1" letter-spacing="-0.5">Counter Book</text>
  </g>

  <text font-family="${sans}" font-weight="700" font-size="82" letter-spacing="-3" fill="#e9eef1">
    <tspan x="76" y="300">The business core</tspan>
    <tspan x="76" y="392" fill="url(#accent)">your app is missing.</tspan>
  </text>
  <text x="80" y="460" font-family="${sans}" font-size="28" fill="#b4c0c8">Ledger, accounting, inventory and procurement as TypeScript plugins.</text>

  <g transform="translate(80 508)">
    <rect width="390" height="56" rx="12" fill="#000" fill-opacity="0.4" stroke="#ffffff" stroke-opacity="0.14"/>
    <text x="22" y="36" font-family="${mono}" font-size="22" fill="#3ee6a0">$</text>
    <text x="48" y="36" font-family="${mono}" font-size="22" fill="#e9eef1">pnpm add counterbook</text>
  </g>
  <text x="1120" y="545" text-anchor="end" font-family="${mono}" font-size="20" fill="#7d8b95">MIT · Node.js · PostgreSQL</text>
</svg>`;

await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(out);
console.log(`wrote ${out}`);
