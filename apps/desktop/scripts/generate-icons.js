'use strict';

/**
 * Generates every app icon and the DMG background from inline SVG.
 * Run with: npm run icons
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Resvg } = require('@resvg/resvg-js');

const ROOT = path.resolve(__dirname, '..');
const BUILD = path.join(ROOT, 'build');

function bubbleDefs(prefix) {
  return `
    <linearGradient id="${prefix}bg" x1="140" y1="90" x2="890" y2="950" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#182834"/>
      <stop offset="0.5" stop-color="#0c141c"/>
      <stop offset="1" stop-color="#05090d"/>
    </linearGradient>
    <radialGradient id="${prefix}sheen" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(280 190) rotate(46) scale(700 560)">
      <stop offset="0" stop-color="#4ade80" stop-opacity="0.34"/>
      <stop offset="0.55" stop-color="#4ade80" stop-opacity="0.05"/>
      <stop offset="1" stop-color="#4ade80" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="${prefix}sheen2" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(800 850) rotate(-138) scale(560 500)">
      <stop offset="0" stop-color="#38bdf8" stop-opacity="0.2"/>
      <stop offset="1" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="${prefix}ring" x1="285" y1="275" x2="760" y2="790" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#d1fae5"/>
      <stop offset="0.34" stop-color="#86efac"/>
      <stop offset="0.68" stop-color="#4ade80"/>
      <stop offset="1" stop-color="#16a34a"/>
    </linearGradient>
    <linearGradient id="${prefix}dot" x1="462" y1="455" x2="562" y2="570" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#f0fdf4"/>
      <stop offset="0.45" stop-color="#a7f3d0"/>
      <stop offset="1" stop-color="#22c55e"/>
    </linearGradient>
  `;
}

function bubbleMark(prefix, glow = true) {
  // Speech-bubble ring + centre dot, built as a mask so the tail merges cleanly.
  return `
    ${glow ? `<g filter="url(#${prefix}glow)" opacity="0.62">
      <circle cx="512" cy="512" r="206" fill="none" stroke="#4ade80" stroke-width="84"/>
    </g>` : ''}
    <mask id="${prefix}bubble">
      <circle cx="512" cy="512" r="244" fill="#fff"/>
      <path d="M438 736 L296 770 L306 632 Z" fill="#fff" stroke="#fff" stroke-width="44" stroke-linejoin="round"/>
      <circle cx="512" cy="512" r="164" fill="#000"/>
    </mask>
    <rect x="220" y="220" width="584" height="600" fill="url(#${prefix}ring)" mask="url(#${prefix}bubble)"/>
    <circle cx="512" cy="512" r="214" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="7" stroke-linecap="round" stroke-dasharray="150 1400" transform="rotate(196 512 512)"/>
    <circle cx="512" cy="512" r="64" fill="url(#${prefix}dot)"/>
    <circle cx="494" cy="492" r="15" fill="#ffffff" fill-opacity="0.65"/>
  `;
}

function macIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    ${bubbleDefs('m')}
    <linearGradient id="mrim" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.22"/>
      <stop offset="0.45" stop-color="#ffffff" stop-opacity="0.03"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="mshadow" x="-25%" y="-25%" width="150%" height="160%">
      <feDropShadow dx="0" dy="24" stdDeviation="26" flood-color="#000000" flood-opacity="0.55"/>
      <feDropShadow dx="0" dy="4" stdDeviation="5" flood-color="#000000" flood-opacity="0.35"/>
    </filter>
    <filter id="mglow" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="26"/>
    </filter>
    <clipPath id="mtile"><rect x="100" y="100" width="824" height="824" rx="188"/></clipPath>
  </defs>
  <g filter="url(#mshadow)">
    <rect x="100" y="100" width="824" height="824" rx="188" fill="url(#mbg)"/>
  </g>
  <g clip-path="url(#mtile)">
    <rect x="100" y="100" width="824" height="824" fill="url(#msheen)"/>
    <rect x="100" y="100" width="824" height="824" fill="url(#msheen2)"/>
    <circle cx="512" cy="512" r="326" fill="none" stroke="#ffffff" stroke-opacity="0.05" stroke-width="2"/>
    <circle cx="512" cy="512" r="366" fill="none" stroke="#ffffff" stroke-opacity="0.035" stroke-width="2"/>
    <circle cx="512" cy="512" r="408" fill="none" stroke="#ffffff" stroke-opacity="0.022" stroke-width="2"/>
  </g>
  <rect x="101" y="101" width="822" height="822" rx="187" fill="none" stroke="url(#mrim)" stroke-width="2.5"/>
  <g transform="translate(512 512) scale(0.86) translate(-512 -512)">
    ${bubbleMark('m', true)}
  </g>
</svg>`;
}

function flatIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    ${bubbleDefs('f')}
    <linearGradient id="frim" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.24"/>
      <stop offset="0.5" stop-color="#ffffff" stop-opacity="0.02"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="fglow" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="26"/>
    </filter>
    <clipPath id="ftile"><rect x="0" y="0" width="1024" height="1024" rx="196"/></clipPath>
  </defs>
  <g clip-path="url(#ftile)">
    <rect x="0" y="0" width="1024" height="1024" fill="url(#fbg)"/>
    <rect x="0" y="0" width="1024" height="1024" fill="url(#fsheen)"/>
    <rect x="0" y="0" width="1024" height="1024" fill="url(#fsheen2)"/>
    <circle cx="512" cy="512" r="330" fill="none" stroke="#ffffff" stroke-opacity="0.05" stroke-width="3"/>
    <circle cx="512" cy="512" r="372" fill="none" stroke="#ffffff" stroke-opacity="0.035" stroke-width="3"/>
  </g>
  ${bubbleMark('f', true)}
  <rect x="2" y="2" width="1020" height="1020" rx="194" fill="none" stroke="url(#frim)" stroke-width="4"/>
</svg>`;
}

function dmgBackgroundSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="660" height="422" viewBox="0 0 660 422">
  <defs>
    <radialGradient id="a" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(90 20) rotate(40) scale(520 360)">
      <stop offset="0" stop-color="#4ade80" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#4ade80" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="b" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(610 400) rotate(-140) scale(480 340)">
      <stop offset="0" stop-color="#38bdf8" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="ring" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#bbf7d0"/>
      <stop offset="0.5" stop-color="#4ade80"/>
      <stop offset="1" stop-color="#16a34a"/>
    </linearGradient>
  </defs>
  <rect width="660" height="422" fill="#080d13"/>
  <rect width="660" height="422" fill="url(#a)"/>
  <rect width="660" height="422" fill="url(#b)"/>
  <g opacity="0.5">
    ${Array.from({ length: 24 }, (_, i) => `<line x1="${i * 30}" y1="0" x2="${i * 30}" y2="422" stroke="#ffffff" stroke-opacity="0.025" stroke-width="1"/>`).join('')}
    ${Array.from({ length: 16 }, (_, i) => `<line x1="0" y1="${i * 30}" x2="660" y2="${i * 30}" stroke="#ffffff" stroke-opacity="0.025" stroke-width="1"/>`).join('')}
  </g>
  <g transform="translate(330 52)">
    <circle cx="-58" cy="0" r="11" fill="none" stroke="url(#ring)" stroke-width="4.5"/>
    <circle cx="-58" cy="0" r="3.6" fill="#86efac"/>
    <text x="-40" y="6" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="21" font-weight="700" letter-spacing="-0.3" fill="#e8eef5">humanchat</text>
  </g>
  <text x="330" y="118" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="12" font-weight="600" letter-spacing="2.4" fill="#7f90a4">DRAG TO APPLICATIONS</text>
  <g stroke="#4ade80" stroke-opacity="0.55" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M262 214 H392"/>
    <path d="M380 204 L392 214 L380 224"/>
  </g>
  <g transform="translate(330 372)">
    <text x="0" y="0" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="13" font-weight="500" fill="#9fb0c3">Humans chat with humans. Every human here was vouched for.</text>
  </g>
</svg>`;
}

function renderPng(svg, width) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true, defaultFontFamily: 'Helvetica Neue' },
  });
  return resvg.render().asPng();
}

async function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(path.join(BUILD, 'icons'), { recursive: true });
  const svgDir = path.join(BUILD, 'svg');
  fs.mkdirSync(svgDir, { recursive: true });

  const macSvg = macIconSvg();
  const flatSvg = flatIconSvg();
  const dmgSvg = dmgBackgroundSvg();
  fs.writeFileSync(path.join(svgDir, 'icon-mac.svg'), macSvg);
  fs.writeFileSync(path.join(svgDir, 'icon-flat.svg'), flatSvg);
  fs.writeFileSync(path.join(svgDir, 'dmg-background.svg'), dmgSvg);

  // macOS .icns via iconset
  const iconset = path.join(BUILD, 'icon.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  const macSizes = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  for (const [name, size] of macSizes) {
    fs.writeFileSync(path.join(iconset, name), renderPng(macSvg, size));
  }
  if (process.platform === 'darwin') {
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(BUILD, 'icon.icns')], { stdio: 'inherit' });
  }
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.writeFileSync(path.join(BUILD, 'icon.png'), renderPng(macSvg, 1024));

  // Linux icons
  const linuxSizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
  for (const size of linuxSizes) {
    fs.writeFileSync(path.join(BUILD, 'icons', size + 'x' + size + '.png'), renderPng(flatSvg, size));
  }
  // Windows .ico (multi-size)
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const icoBuffers = icoSizes.map((size) => renderPng(flatSvg, size));
  const tmpIcoDir = path.join(BUILD, '.ico-tmp');
  fs.rmSync(tmpIcoDir, { recursive: true, force: true });
  fs.mkdirSync(tmpIcoDir, { recursive: true });
  const icoPaths = [];
  icoSizes.forEach((size, i) => {
    const p = path.join(tmpIcoDir, size + '.png');
    fs.writeFileSync(p, icoBuffers[i]);
    icoPaths.push(p);
  });
  const pngToIcoMod = await import('png-to-ico');
  const pngToIco = pngToIcoMod.default || pngToIcoMod;
  const ico = await pngToIco(icoPaths);
  fs.writeFileSync(path.join(BUILD, 'icon.ico'), ico);
  fs.rmSync(tmpIcoDir, { recursive: true, force: true });

  // DMG background (1x and 2x)
  fs.writeFileSync(path.join(BUILD, 'dmg-background.png'), renderPng(dmgSvg, 660));
  fs.writeFileSync(path.join(BUILD, 'dmg-background@2x.png'), renderPng(dmgSvg, 1320));

  console.log('icons written to', BUILD);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
