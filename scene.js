'use strict';
// Small deterministic landscape generator: same inputs always give the same SVG.
(function () {
  function hash(str) { // cyrb128-style, returns a 32-bit seed
    let h1 = 1779033703, h2 = 3144134277;
    for (let i = 0; i < str.length; i++) {
      const k = str.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h1 ^ Math.imul(h2 ^ k, 2869860233);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 18), 597399067);
    return (h1 ^ h2) >>> 0;
  }
  function prng(seed) { // mulberry32
    let a = seed;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const SKY = {
    dawn: ['#5b6fa8', '#f6b48a'], day: ['#4a90d9', '#bfe3f7'],
    dusk: ['#3b2f6b', '#f08a5d'], night: ['#0b1230', '#2a3a6b'],
  };
  const LIGHT = { dawn: 0.8, day: 1, dusk: 0.7, night: 0.38 };
  const SEASON = { spring: [112, 45], summer: [130, 50], autumn: [28, 60], winter: [210, 22] };
  const W = 400, H = 200, HORIZON = 128;

  const seasonOf = (month) => (month === 12 || month <= 2 ? 'winter' : month <= 5 ? 'spring' : month <= 8 ? 'summer' : 'autumn');
  const f = (n) => Math.round(n * 10) / 10;

  function ridge(rnd, base, amp, jagged, fill) {
    const n = 9, pts = [];
    for (let i = 0; i <= n; i++) pts.push([(W / n) * i, base + (rnd() - 0.5) * 2 * amp]);
    let d = `M0 ${H} L${f(pts[0][0])} ${f(pts[0][1])}`;
    if (jagged) {
      for (let i = 1; i <= n; i++) d += ` L${f(pts[i][0])} ${f(pts[i][1] - rnd() * amp * 0.6)}`;
    } else {
      for (let i = 1; i <= n; i++) {
        const mx = (pts[i - 1][0] + pts[i][0]) / 2, my = (pts[i - 1][1] + pts[i][1]) / 2;
        d += ` Q${f(pts[i - 1][0])} ${f(pts[i - 1][1])} ${f(mx)} ${f(my)}`;
      }
      d += ` L${W} ${f(pts[n][1])}`;
    }
    return `<path d="${d} L${W} ${H} Z" fill="${fill}"/>`;
  }

  // opts: { month (1-12), hour (0-23 or null for all-day) }
  function svg(key, opts = {}) {
    const rnd = prng(hash(key));
    const season = seasonOf(opts.month || 6);
    const time = opts.hour == null
      ? ['day', 'day', 'dawn', 'dusk', 'night'][Math.floor(rnd() * 5)]
      : opts.hour >= 5 && opts.hour < 8 ? 'dawn' : opts.hour >= 8 && opts.hour < 17 ? 'day' : opts.hour >= 17 && opts.hour < 20 ? 'dusk' : 'night';
    rnd(); // keep later draws stable regardless of the branch above
    const theme = ['hills', 'mountains', 'dunes', 'sea'][Math.floor(rnd() * 4)];
    const wr = rnd();
    const weather = wr < 0.45 ? 'clear' : wr < 0.7 ? 'cloudy' : wr < 0.85 ? 'rain' : (season === 'winter' ? 'snow' : 'cloudy');

    const [top, bottom] = SKY[time];
    let out = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">`
      + `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs>`
      + `<rect width="${W}" height="${H}" fill="url(#s)"/>`;

    if (time === 'night') for (let i = 0; i < 45; i++) out += `<circle cx="${f(rnd() * W)}" cy="${f(rnd() * HORIZON)}" r="${f(0.4 + rnd() * 1.1)}" fill="#fff" opacity="${f(0.4 + rnd() * 0.6)}"/>`;

    const cx = 60 + rnd() * (W - 120);
    const cy = time === 'day' ? 38 + rnd() * 28 : time === 'night' ? 34 + rnd() * 30 : HORIZON - 14;
    const body = time === 'night' ? '#f5f3e0' : time === 'day' ? '#fff3b0' : '#ffd08a';
    out += `<circle cx="${f(cx)}" cy="${f(cy)}" r="30" fill="${body}" opacity="0.18"/><circle cx="${f(cx)}" cy="${f(cy)}" r="${time === 'night' ? 12 : 15}" fill="${body}"/>`;

    const clouds = weather === 'clear' ? 1 + Math.floor(rnd() * 2) : weather === 'cloudy' ? 5 : 6;
    const cloudColor = weather === 'rain' ? '#7a869a' : '#ffffff';
    for (let i = 0; i < clouds; i++) {
      const x = rnd() * W, y = 15 + rnd() * 60, s = 0.7 + rnd() * 0.8;
      out += `<g opacity="${time === 'night' ? 0.25 : 0.7}" fill="${cloudColor}"><ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(26 * s)}" ry="${f(9 * s)}"/><ellipse cx="${f(x + 14 * s)}" cy="${f(y - 6 * s)}" rx="${f(16 * s)}" ry="${f(9 * s)}"/><ellipse cx="${f(x - 12 * s)}" cy="${f(y - 3 * s)}" rx="${f(14 * s)}" ry="${f(8 * s)}"/></g>`;
    }

    let [hue, sat] = SEASON[season];
    if (theme === 'dunes') { hue = 38; sat = 55; }
    const L = LIGHT[time];
    const col = (l) => `hsl(${hue} ${sat}% ${f(l * L)}%)`;
    const amp = theme === 'mountains' ? 30 : theme === 'dunes' ? 12 : 16;
    if (theme === 'sea') {
      out += ridge(rnd, HORIZON, 6, false, col(60));
      out += `<rect y="${HORIZON + 10}" width="${W}" height="${H}" fill="hsl(205 55% ${f(48 * L)}%)"/>`;
      for (let i = 0; i < 14; i++) out += `<rect x="${f(rnd() * W)}" y="${f(HORIZON + 16 + rnd() * 50)}" width="${f(14 + rnd() * 30)}" height="1.4" fill="#fff" opacity="0.35"/>`;
    } else {
      out += ridge(rnd, HORIZON - 14, amp, theme === 'mountains', col(66));
      out += ridge(rnd, HORIZON + 2, amp * 0.8, theme === 'mountains', col(52));
      out += ridge(rnd, HORIZON + 30, amp * 0.6, false, col(38));
    }

    if (weather === 'rain') for (let i = 0; i < 50; i++) { const x = rnd() * W, y = rnd() * H; out += `<line x1="${f(x)}" y1="${f(y)}" x2="${f(x - 4)}" y2="${f(y + 12)}" stroke="#cfe3ff" stroke-width="1" opacity="0.5"/>`; }
    if (weather === 'snow') for (let i = 0; i < 50; i++) out += `<circle cx="${f(rnd() * W)}" cy="${f(rnd() * H)}" r="${f(1 + rnd() * 1.4)}" fill="#fff" opacity="0.8"/>`;

    return out + '</svg>';
  }

  const PATTERNS = {
    dots: '<circle cx="9" cy="9" r="3"/><circle cx="27" cy="27" r="3"/>',
    stripes: '<path d="M-4 36L36 -4M0 40L40 0M-8 32L32 -8" stroke-width="5" fill="none"/>',
    grid: '<path d="M0 0H36V36" stroke-width="2" fill="none"/>',
    diamonds: '<path d="M18 3L33 18L18 33L3 18Z" stroke-width="2" fill="none"/>',
    waves: '<path d="M0 18Q9 6 18 18T36 18" stroke-width="3" fill="none"/>',
    triangles: '<path d="M18 6L30 28H6Z"/>',
  };
  const BORDERS = ['solid', 'solid', 'dashed', 'double'];

  // Seeded card look: scene, pattern or gradient background plus accent and border traits.
  // opts: { month, hour, kind } where kind forces 'scene' | 'pattern' | 'gradient'.
  function look(key, opts = {}) {
    const r = prng(hash(key + '#look'));
    const kr = r();
    const kind = opts.kind || (kr < 0.4 ? 'scene' : kr < 0.7 ? 'pattern' : 'gradient');
    const h = Math.floor(r() * 360), h2 = (h + 30 + Math.floor(r() * 60)) % 360;
    const out = {
      kind, accent: `hsl(${h} 70% 62%)`, borderWidth: 3 + Math.floor(r() * 6),
      radius: 6 + Math.floor(r() * 12), edge: `hsl(${h} 45% 45%)`, edgeStyle: BORDERS[Math.floor(r() * BORDERS.length)],
      bgColor: `hsl(${h} 38% 20%)`, size: 'cover', repeat: 'no-repeat',
    };
    if (kind === 'scene') {
      out.image = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg(key, opts))}")`;
    } else if (kind === 'pattern') {
      const names = Object.keys(PATTERNS), name = names[Math.floor(r() * names.length)];
      const ink = `hsl(${h2} 45% 40% / .55)`;
      const tile = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><g fill="${ink}" stroke="${ink}">${PATTERNS[name]}</g></svg>`;
      out.image = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(tile)}")`;
      out.size = '36px 36px'; out.repeat = 'repeat';
    } else {
      out.image = `linear-gradient(${Math.floor(r() * 360)}deg, hsl(${h} 55% 32%), hsl(${h2} 60% 22%))`;
    }
    return out;
  }

  window.Scene = { svg, look, hash };
})();
