/**
 * Draws the stamps. Change a scene here, then run
 *   NODE_PATH=$(npm root -g) node assets/stamps/draw.js      (needs Playwright)
 * Every scene fills a 100 x 126 picture. No gold: in PinGig that means money.
 */
const path = require('path');

const INK = '#1D2B53';
const range = (n) => Array.from({ length: n }, (_, i) => i);
const ray = (cx, cy, r, from, to, fill) => {
  const at = (a) => `${cx + r * Math.cos((a * Math.PI) / 180)},${cy + r * Math.sin((a * Math.PI) / 180)}`;
  return `<polygon points="${cx},${cy} ${at(from)} ${at(to)}" fill="${fill}"/>`;
};
const sky = (id, ...stops) =>
  `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops
    .map((c, i) => `<stop offset="${i / (stops.length - 1)}" stop-color="${c}"/>`)
    .join('')}</linearGradient></defs><rect width="100" height="126" fill="url(#${id})"/>`;
const cloud = (x, y, s, fill = '#fff', o = 1) =>
  `<g transform="translate(${x} ${y}) scale(${s})" fill="${fill}" opacity="${o}"><circle cx="8" cy="8" r="6"/><circle cx="17" cy="5" r="8"/><circle cx="26" cy="8" r="6"/><rect x="3" y="7" width="28" height="7" rx="3.5"/></g>`;
const burst = (x, y, r, colors, n = 12) =>
  range(n)
    .map((i) => {
      const a = (i / n) * 2 * Math.PI;
      const [c, s] = [Math.cos(a), Math.sin(a)];
      const color = colors[i % colors.length];
      return `<line x1="${x + c * r * 0.35}" y1="${y + s * r * 0.35}" x2="${x + c * r * 0.8}" y2="${y + s * r * 0.8}" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/><circle cx="${x + c * r}" cy="${y + s * r}" r="1.3" fill="${color}"/>`;
    })
    .join('');
const windows = (x, y, cols, rows, fill, dx = 6, dy = 8) =>
  range(cols * rows)
    .map((i) => `<rect x="${x + (i % cols) * dx}" y="${y + Math.floor(i / cols) * dy}" width="3" height="4.5" rx=".6" fill="${fill}"/>`)
    .join('');
const face = (x, y, skin, hair, shirt, top) => `
  <path d="M${x - 17} ${y + 34}q0-20 17-20t17 20v60h-34z" fill="${shirt}"/>
  <rect x="${x - 4}" y="${y + 6}" width="8" height="12" rx="4" fill="${skin}"/>
  ${top(x, y, hair)}
  <circle cx="${x}" cy="${y}" r="11" fill="${skin}"/>
  <circle cx="${x - 4}" cy="${y}" r="1.3" fill="${INK}"/><circle cx="${x + 4}" cy="${y}" r="1.3" fill="${INK}"/>
  <circle cx="${x - 6.6}" cy="${y + 3.4}" r="1.8" fill="#FF6B6B" opacity=".45"/><circle cx="${x + 6.6}" cy="${y + 3.4}" r="1.8" fill="#FF6B6B" opacity=".45"/>
  <path d="M${x - 3} ${y + 4}q3 3 6 0" stroke="${INK}" stroke-width="1.3" fill="none" stroke-linecap="round"/>`;

const SCENES = {
  // A parcel with a heart, left at a neighbour's door
  'first-favor': `
    ${sky('a', '#FF9A8B', '#FFC3A0')}
    <circle cx="50" cy="50" r="40" fill="#FFE3D3" opacity=".7"/>
    <path d="M22 108V52a28 28 0 0 1 56 0v56z" fill="#fff"/>
    <path d="M28 108V53a22 22 0 0 1 44 0v55z" fill="#E4476B"/>
    <path d="M34 53a16 16 0 0 1 32 0z" fill="#FFD9E0"/><path d="M50 37v16M39 42l11 11 11-11" stroke="#E4476B" stroke-width="1.8" fill="none"/>
    <rect x="34" y="59" width="13" height="18" rx="2" fill="#C93559"/><rect x="53" y="59" width="13" height="18" rx="2" fill="#C93559"/>
    <circle cx="66" cy="82" r="2" fill="#FFE3D3"/>
    <rect y="108" width="100" height="18" fill="#7A3E65"/><rect x="14" y="104" width="72" height="8" rx="2" fill="#9C5580"/>
    <g><path d="M10 104l3-20h10l3 20z" fill="#2FA79B"/><path d="M18 86c-14-4-12-20-9-24 6 5 9 12 9 24zM18 86c-3-14 2-25 7-29 5 8 3 21-7 29zM18 86c3-9 9-14 15-14 0 9-6 14-15 14z" fill="#1F8A70"/></g>
    <g transform="translate(52 80)"><rect width="32" height="24" rx="2.5" fill="#F2B892"/><rect width="32" height="7" rx="2.5" fill="#E39C72"/><path d="M16 21c-9-6-8-13-3.6-13 2 0 3.1 1.3 3.6 2.5.5-1.2 1.6-2.5 3.6-2.5 4.4 0 5.4 7-3.6 13z" fill="#E4476B"/></g>`,

  // A paper plane leaves the one lit window
  'first-ask': `
    ${sky('b', '#3B2A8C', '#8E54C9', '#F58FB6')}
    ${[[12, 14], [30, 26], [58, 10], [88, 40], [74, 16], [8, 44], [44, 40]].map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${i % 2 ? 0.9 : 1.4}" fill="#fff"/>`).join('')}
    <path d="M22 46a12 12 0 1 0 11 17a11 11 0 0 1-11-17z" fill="#FFD9EC"/>
    <path d="M0 96h14V82h18v44H0zM86 88h14v38H82V96z" fill="#5B3AA6"/>
    <path d="M30 126V74l20-15 20 15v52z" fill="#2B1D66"/><path d="M26 76l24-19 24 19" stroke="#FF7BAC" stroke-width="4.5" fill="none" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="50" cy="84" r="8.5" fill="#FFB3A7"/><path d="M50 75.5v17M41.5 84h17" stroke="#2B1D66" stroke-width="1.7"/>
    ${windows(37, 101, 2, 2, '#5B3AA6', 22, 11)}<path d="M45 126v-14a5 5 0 0 1 10 0v14z" fill="#FF7BAC"/>
    <path d="M54 80c14-2 20-12 12-17s-13 5-4 7c8 2 14-6 15-17" stroke="#fff" stroke-width="1.5" stroke-dasharray="1 4" stroke-linecap="round" fill="none"/>
    <g transform="translate(62 22)"><path d="M0 14L32 0 22 28 14 19z" fill="#fff"/><path d="M32 0L14 19l-1 9 5.5-5z" fill="#BFD4FF"/><path d="M0 14L32 0 14 19z" fill="#EAF1FF"/></g>`,

  // A courier's bike, faster than its clouds
  'quick-start': `
    ${sky('c', '#12B5A6', '#7FE0C3')}
    <circle cx="70" cy="38" r="20" fill="#FFF3DC"/>
    ${cloud(4, 20, 1)}${cloud(58, 46, 0.9, '#fff', 0.9)}
    <path d="M0 86q22-20 46-8t54-10v58H0z" fill="#0E8F88"/><path d="M0 98q30-12 100-2v30H0z" fill="#0A6E73"/>
    <rect y="106" width="100" height="20" fill="#143D59"/><path d="M4 116h14M30 116h14M56 116h14M82 116h14" stroke="#7FE0C3" stroke-width="2" stroke-linecap="round"/>
    <path d="M2 74h15M-2 83h12M4 92h10" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>
    <g fill="none" stroke-linecap="round" stroke-linejoin="round">
      <g stroke="#fff" stroke-width=".7" opacity=".8"><path d="M35 81v26M22 94h26M26 85l18 18M44 85l-18 18M79 81v26M66 94h26M70 85l18 18M88 85l-18 18"/></g>
      <circle cx="35" cy="94" r="13" stroke="${INK}" stroke-width="3.2"/><circle cx="79" cy="94" r="13" stroke="${INK}" stroke-width="3.2"/>
      <path d="M35 94l11-20h24L56 94zM46 74l10 20M79 94L69 66" stroke="#FF5D5D" stroke-width="3.4"/>
      <path d="M69 66l7-3" stroke="${INK}" stroke-width="3"/><path d="M41 69h10" stroke="${INK}" stroke-width="4"/><path d="M46 74l-1.5-5" stroke="#FF5D5D" stroke-width="3"/>
    </g><circle cx="56" cy="94" r="3.5" fill="${INK}"/>
    <g><rect x="18" y="52" width="24" height="21" rx="3" fill="#FF8A3D"/><rect x="18" y="52" width="24" height="6" rx="3" fill="#FFB27A"/><path d="M32 60l-6 6h5l-2 6 7-7h-5z" fill="#fff"/><path d="M30 73l3 8" stroke="${INK}" stroke-width="2.5"/></g>`,

  // Two houses, one bridge
  'both-sides': `
    ${sky('d', '#6EC6FF', '#C9ECFF', '#FFE1EC')}
    <circle cx="50" cy="40" r="15" fill="#FF8FA3"/>${cloud(6, 14, 0.8)}${cloud(66, 22, 0.8)}
    <rect y="86" width="100" height="40" fill="#2F7DE1"/>
    <path d="M42 94h16M38 101h24M44 108h12" stroke="#FF8FA3" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M6 114h14M78 118h16M66 98h10M22 104h8" stroke="#8CC4FF" stroke-width="2" stroke-linecap="round"/>
    <path d="M0 80q18-10 30 8l-4 10q-12 4-26 2z" fill="#35B37E"/><path d="M100 80q-18-10-30 8l4 10q12 4 26 2z" fill="#8A5CD8"/>
    <path d="M22 86Q50 52 78 86" fill="none" stroke="#E4476B" stroke-width="6"/>
    <path d="M22 78Q50 42 78 78" fill="none" stroke="#fff" stroke-width="2.2"/>
    ${[30, 40, 50, 60, 70].map((x) => { const t = (x - 22) / 56; const q = (a, b) => (1 - t) ** 2 * a + 2 * t * (1 - t) * b + t * t * a; return `<path d="M${x} ${q(78, 42)}V${q(86, 52)}" stroke="#fff" stroke-width="1.8"/>`; }).join('')}
    <g><rect x="3" y="58" width="18" height="24" fill="#FFF4E8"/><path d="M0 60l12-13 12 13z" fill="#FF7A45"/><rect x="9" y="70" width="6" height="12" rx="3" fill="#35B37E"/><circle cx="12" cy="63" r="2.5" fill="#6EC6FF"/></g>
    <g><rect x="79" y="58" width="18" height="24" fill="#FFF4E8"/><path d="M76 60l12-13 12 13z" fill="#4C3BCF"/><rect x="85" y="70" width="6" height="12" rx="3" fill="#E4476B"/><circle cx="88" cy="63" r="2.5" fill="#6EC6FF"/></g>`,

  // A roller skate pulling a rainbow
  'on-a-roll': `
    ${sky('e', '#BFE8F5', '#FFE6DC')}
    ${['#E4476B', '#FF8A3D', '#FFB9A8', '#2FB5A5', '#4C6FE8'].map((c, i) => `<circle cx="50" cy="84" r="${45 - i * 7}" fill="none" stroke="${c}" stroke-width="7.2"/>`).join('')}
    ${cloud(4, 12, 0.7)}${cloud(74, 22, 0.6)}
    <rect y="104" width="100" height="22" fill="#4B2E83"/><path d="M8 116h12M34 116h12M60 116h12M86 116h12" stroke="#8A5CD8" stroke-width="2" stroke-linecap="round"/>
    <g transform="translate(-12 -4)">
      <path d="M34 48h26l1 20q18 3 27 11 4 4 3 12H34z" fill="#fff"/><path d="M34 48h26l.5 8H34z" fill="#8A5CD8"/>
      <path d="M34 80h20q6 0 8 4l3 7H34z" fill="#8A5CD8"/><path d="M88 79q4 4 3 12H78q0-9 10-12z" fill="#8A5CD8"/>
      <path d="M56 62l8 3M57 67l10 3M61 72l10 3" stroke="#E4476B" stroke-width="2" stroke-linecap="round"/>
      <path d="M44 62l1.7 3.5 3.8.5-2.8 2.7.7 3.8-3.4-1.8-3.4 1.8.7-3.8-2.8-2.7 3.8-.5z" fill="#E4476B"/>
      <rect x="32" y="91" width="61" height="5" rx="2.5" fill="${INK}"/>
      ${[42, 82].map((x) => `<circle cx="${x}" cy="102" r="8" fill="#FF5D5D"/><circle cx="${x}" cy="102" r="3.2" fill="#fff"/>`).join('')}
    </g>`,

  // Five fingers, up high
  'high-five': `
    <rect width="100" height="126" fill="#4C6FE8"/>
    ${range(16).map((i) => ray(50, 70, 110, i * 22.5, i * 22.5 + 11.25, ['#6D8BF5', '#FF8FB8', '#6D8BF5', '#5BD1C6'][i % 4])).join('')}
    <circle cx="50" cy="68" r="38" fill="#FFF3EA"/>
    <g fill="#FF8A5C"><g transform="rotate(-20 40 74)"><rect x="29" y="38" width="9.5" height="36" rx="4.7"/></g><g transform="rotate(-7 45 74)"><rect x="38" y="29" width="9.8" height="44" rx="4.9"/></g><g transform="rotate(5 52 74)"><rect x="48.5" y="28" width="9.8" height="44" rx="4.9"/></g><g transform="rotate(17 58 74)"><rect x="59" y="35" width="9.3" height="38" rx="4.6"/></g>
      <g transform="rotate(48 66 84)"><rect x="61" y="58" width="10" height="32" rx="5"/></g>
      <path d="M32 66h36v18q0 16-18 16T32 84z"/></g>
    <path d="M40 80q8 7 17 0" stroke="#E0653A" stroke-width="2" stroke-linecap="round" fill="none"/>
    <path d="M37 92h26v34H37z" fill="#FF8A5C"/><path d="M33 106h34v20H33z" fill="#E4476B"/><rect x="31" y="102" width="38" height="8" rx="4" fill="#FFB3C4"/>
    <path d="M14 34l3 6M86 30l-4 6M10 56h6M90 58h-6" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/>`,

  // Five neighbours, all different
  'new-faces': `
    ${sky('g', '#FFB6D3', '#FFE0C7')}
    <circle cx="50" cy="44" r="42" fill="#fff" opacity=".35"/>
    ${face(27, 38, '#F6C7A5', '#7A3E1D', '#2FB5A5', (x, y, h) => `<path d="M${x - 13} ${y + 14}V${y - 2}a13 13 0 0 1 26 0v16z" fill="${h}"/>`)}
    ${face(73, 38, '#8D5534', '#2B1D3A', '#FF8A3D', (x, y, h) => `<g fill="${h}"><circle cx="${x}" cy="${y - 8}" r="11"/><circle cx="${x - 10}" cy="${y - 3}" r="7"/><circle cx="${x + 10}" cy="${y - 3}" r="7"/></g>`)}
    ${face(50, 58, '#FFD9BD', '#E4476B', '#4C6FE8', (x, y, h) => `<circle cx="${x}" cy="${y - 14}" r="6" fill="${h}"/><circle cx="${x}" cy="${y - 2.5}" r="12.5" fill="${h}"/>`)}
    ${face(20, 82, '#C98A5E', '#1D2B53', '#8A5CD8', (x, y, h) => `<path d="M${x - 14} ${y + 1}a14 14 0 0 1 28 0z" fill="${h}"/><rect x="${x - 17}" y="${y - 2.5}" width="34" height="4" rx="2" fill="${h}"/>`)}
    ${face(80, 82, '#F1BD97', '#35B37E', '#E4476B', (x, y, h) => `<path d="M${x - 13} ${y}a13 14 0 0 1 26 0z" fill="${h}"/><circle cx="${x}" cy="${y - 15}" r="4" fill="#fff"/><rect x="${x - 14}" y="${y - 5}" width="28" height="5" rx="2.5" fill="#fff"/>`)}`,

  // The whole town celebrates
  'local-legend': `
    ${sky('h', '#141B52', '#43308F', '#C2529B')}
    ${burst(24, 26, 16, ['#FF8FB8', '#FFD9EC'])}${burst(76, 20, 13, ['#6FE3D6', '#fff'])}${burst(82, 54, 9, ['#FFB27A', '#FFE3D3'], 10)}${burst(16, 60, 8, ['#9DB4FF', '#fff'], 10)}
    <path d="M0 126V86h12V74h14v16h8v36zM100 126V80H88V68H74v20h-8v38z" fill="#2C2270"/>
    ${windows(15, 79, 2, 4, '#FF9FC0')}${windows(77, 74, 2, 5, '#6FE3D6')}${windows(3, 92, 1, 3, '#9DB4FF')}${windows(92, 87, 1, 3, '#FFB27A')}
    <path d="M36 126l3-18h22l3 18z" fill="#F4E9FF"/><rect x="34" y="102" width="32" height="7" rx="2" fill="#fff"/><path d="M50 112l1.5 3 3.3.5-2.4 2.3.6 3.3-3-1.6-3 1.6.6-3.3-2.4-2.3 3.3-.5z" fill="#E4476B"/>
    <path d="M45 66q-20 10-18 32 9-7 17-5z" fill="#E4476B"/>
    <path d="M44 102V84h5v18zM52 102V84h5v18z" fill="#2B3E9E"/><path d="M42 68q0-6 8.5-6t8.5 6v20H42z" fill="#35B5C9"/>
    <path d="M44 67l-6 12 7 5" stroke="#35B5C9" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M57 67l8-16" stroke="#35B5C9" stroke-width="5" stroke-linecap="round"/><circle cx="65.5" cy="49" r="3.2" fill="#F6C7A5"/>
    <g transform="rotate(12 67 40)"><rect x="59" y="33" width="16" height="13" rx="1.5" fill="#F2B892"/><path d="M67 33v13" stroke="#E4476B" stroke-width="2.5"/></g>
    <circle cx="50.5" cy="54" r="7.5" fill="#F6C7A5"/><path d="M42.5 54a8 8 0 0 1 16 0q-8-5-16 0z" fill="#5A2A4F"/><path d="M48 57.5q2.5 2 5 0" stroke="${INK}" stroke-width="1.2" fill="none" stroke-linecap="round"/>`,
};

/** White paper with a perforated edge around the picture, and its shadow. 132 x 158 in all. */
function stamp(id, locked) {
  const [w, h, r] = [120, 146, 3.4];
  const holes = [];
  for (let i = 0; i <= 12; i++) holes.push([i * (w / 12), 0], [i * (w / 12), h]);
  for (let i = 1; i < 15; i++) holes.push([0, i * (h / 15)], [w, i * (h / 15)]);
  const scene = locked
    ? `<g filter="url(#quiet)">${SCENES[id]}</g><rect width="100" height="126" fill="#E3ECF4" opacity=".62"/>`
    : SCENES[id];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="132" height="158" viewBox="-6 -4 132 158">
    <defs><mask id="edge"><rect width="${w}" height="${h}" fill="#fff"/>${holes.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#000"/>`).join('')}</mask>
    <clipPath id="picture"><rect width="100" height="126" rx="2"/></clipPath>
    <filter id="quiet"><feColorMatrix type="saturate" values="0"/></filter>
    <filter id="shadow" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="1.5" stdDeviation="1.8" flood-color="#012D50" flood-opacity="${locked ? 0.14 : 0.28}"/></filter></defs>
    <g filter="url(#shadow)"><g mask="url(#edge)"><rect width="${w}" height="${h}" fill="${locked ? '#F9FBFD' : '#fff'}"/>
    <g transform="translate(10 10)" clip-path="url(#picture)">${scene}</g></g></g></svg>`;
}

(async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  for (const locked of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 132, height: 158 }, deviceScaleFactor: locked ? 2 : 3 });
    for (const id of Object.keys(SCENES)) {
      await page.setContent(`<style>body{margin:0}svg{display:block}</style>${stamp(id, locked)}`);
      const file = path.join(process.env.OUT || __dirname, `${id}${locked ? '-locked' : ''}.png`);
      await page.screenshot({ path: file, omitBackground: true });
    }
  }
  await browser.close();
})();
