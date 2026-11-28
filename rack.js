'use strict';
// Random rack generator + SVG drawing.
// Rows are listed from the apex (on the foot spot) toward the back of the rack.

const BALL_COLORS = { 1: '#f5c400', 2: '#1747c9', 3: '#d81f1f', 4: '#5b2a9e', 5: '#f2730d',
  6: '#0f8a3c', 7: '#7d1b1b', 8: '#111111' };

function ballColor(n) { return BALL_COLORS[n > 8 ? n - 8 : n]; }

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const j = buf[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function range(a, b) { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; }

// Returns an array of rows, each an array of ball numbers.
function generateRack(game) {
  game = Number(game);
  if (game === 9) {
    // Diamond 1-2-3-2-1. 1 on the spot (apex), 9 in the center.
    const rest = shuffle(range(2, 8));
    return [[1], [rest[0], rest[1]], [rest[2], 9, rest[3]], [rest[4], rest[5]], [rest[6]]];
  }
  if (game === 10) {
    // Triangle 1-2-3-4. 1 on the spot, 10 in the center of the third row.
    const rest = shuffle(range(2, 9));
    return [[1], [rest[0], rest[1]], [rest[2], 10, rest[3]], [rest[4], rest[5], rest[6], rest[7]]];
  }
  // 8-ball: 8 in the center, one solid and one stripe in the back corners.
  const solid = shuffle(range(1, 7))[0];
  const stripe = shuffle(range(9, 15))[0];
  const corners = Math.random() < 0.5 ? [solid, stripe] : [stripe, solid];
  const rest = shuffle(range(1, 15).filter(n => n !== 8 && n !== solid && n !== stripe));
  let k = 0;
  return [
    [rest[k++]],
    [rest[k++], rest[k++]],
    [rest[k++], 8, rest[k++]],
    [rest[k++], rest[k++], rest[k++], rest[k++]],
    [corners[0], rest[k++], rest[k++], rest[k++], corners[1]],
  ];
}

function drawRack(svg, rows) {
  const R = 19;
  const dy = Math.sqrt(3) * R;
  const n = rows.length;
  const W = 220, top = 40;
  const H = top + (n - 1) * dy + R + 28;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  let s = `<defs>
    <radialGradient id="shine" cx="35%" cy="30%" r="70%">
      <stop offset="0%" stop-color="#fff" stop-opacity="0.55"/>
      <stop offset="45%" stop-color="#fff" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000" stop-opacity="0.35"/>
    </radialGradient></defs>`;
  // cloth + foot spot label
  s += `<rect x="0" y="0" width="${W}" height="${H}" rx="12" fill="#0d5a3a"/>`;
  s += `<text x="${W / 2}" y="14" fill="#9fd8bd" font-size="10" text-anchor="middle">apex on the foot spot</text>`;
  s += `<text x="${W / 2}" y="${H - 6}" fill="#9fd8bd" font-size="10" text-anchor="middle">↓ foot rail</text>`;
  let id = 0;
  rows.forEach((row, i) => {
    const y = top + i * dy;
    row.forEach((num, j) => {
      const x = W / 2 + (j - (row.length - 1) / 2) * 2 * R;
      const col = ballColor(num);
      id++;
      if (num > 8) {
        s += `<clipPath id="band${id}"><rect x="${x - R}" y="${y - R * 0.58}" width="${2 * R}" height="${R * 1.16}"/></clipPath>`;
        s += `<circle cx="${x}" cy="${y}" r="${R - 0.6}" fill="#f4f1e8"/>`;
        s += `<circle cx="${x}" cy="${y}" r="${R - 0.6}" fill="${col}" clip-path="url(#band${id})"/>`;
      } else {
        s += `<circle cx="${x}" cy="${y}" r="${R - 0.6}" fill="${col}"/>`;
      }
      s += `<circle cx="${x}" cy="${y}" r="${R * 0.5}" fill="#fbfaf5"/>`;
      s += `<text x="${x}" y="${y + 4.2}" font-size="${num > 9 ? 11 : 12}" font-weight="700" text-anchor="middle" fill="#111">${num}</text>`;
      s += `<circle cx="${x}" cy="${y}" r="${R - 0.6}" fill="url(#shine)"/>`;
    });
  });
  // foot spot mark under apex
  svg.innerHTML = s;
}
