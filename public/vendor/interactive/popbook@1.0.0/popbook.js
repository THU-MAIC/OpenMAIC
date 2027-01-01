import * as THREE from 'three';

const PX = 72,
  CREAM = '#f7f0e2',
  CUT = 'rgba(70,45,25,.55)',
  BACK = '#eee3cb';
const SERIF = '"Songti SC","STSong","Noto Serif SC","Source Han Serif SC","SimSun",serif';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function rng(seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => (
    (s = Math.imul(s ^ (s >>> 15), 1 | s)),
    (s ^= s + Math.imul(s ^ (s >>> 7), 61 | s)),
    ((s ^ (s >>> 14)) >>> 0) / 4294967296
  );
}
function tone(hex, k) {
  // k<0 darker, k>0 lighter
  const n = parseInt(hex.slice(1), 16),
    c = [n >> 16, (n >> 8) & 255, n & 255].map((v) =>
      Math.round(k < 0 ? v * (1 + k) : v + (255 - v) * k),
    );
  return '#' + c.map((v) => clamp(v, 0, 255).toString(16).padStart(2, '0')).join('');
}

// ---------- pen: draws pieces and the ground (units = world units, y down) ----------
function pen(ctx) {
  const path = (pts) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  };
  const P = {
    ctx,
    tone,
    rect(x, y, w, h, fill, r = 0) {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
      ctx.fillStyle = fill;
      ctx.fill();
      return P;
    },
    circle(x, y, r, fill) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      return P;
    },
    ellipse(x, y, rx, ry, fill, rot = 0) {
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      return P;
    },
    poly(pts, fill) {
      path(pts);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      return P;
    },
    line(pts, stroke, width = 0.08, dash = null) {
      path(pts);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash(dash || []);
      ctx.stroke();
      ctx.setLineDash([]);
      return P;
    },
    curve(pts, stroke, width = 0.08) {
      ctx.beginPath();
      ctx.moveTo(...pts[0]);
      for (let i = 1; i < pts.length - 1; i++) {
        const [x, y] = pts[i],
          [nx, ny] = pts[i + 1];
        ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
      }
      ctx.lineTo(...pts[pts.length - 1]);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
      return P;
    },
    text(str, x, y, size, fill, { bold = true, align = 'center', font = SERIF } = {}) {
      ctx.font = `${bold ? 700 : 400} ${size}px ${font}`;
      ctx.fillStyle = fill;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      String(str)
        .split('\n')
        .forEach((ln, i, a) => ctx.fillText(ln, x, y + (i - (a.length - 1) / 2) * size * 1.2));
      return P;
    },
    label(str, x, y, size, fill = '#5a4632') {
      ctx.save();
      ctx.font = `700 ${size}px ${SERIF}`;
      ctx.lineWidth = size * 0.28;
      ctx.strokeStyle = 'rgba(250,244,230,.85)';
      ctx.lineJoin = 'round';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      String(str)
        .split('\n')
        .forEach((ln, i, a) => {
          const yy = y + (i - (a.length - 1) / 2) * size * 1.2;
          ctx.strokeText(ln, x, yy);
          ctx.fillStyle = fill;
          ctx.fillText(ln, x, yy);
        });
      ctx.restore();
      return P;
    },
    blob(x, y, rx, ry, fill, seed = 1, edge = CREAM) {
      // island, lawn, pond, cloud: irregular patch with a cream cut edge
      const r = rng(seed),
        n = 22,
        pts = [];
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2,
          k = 0.86 + r() * 0.22;
        pts.push([x + Math.cos(a) * rx * k, y + Math.sin(a) * ry * k]);
      }
      const p = () => {
        ctx.beginPath();
        pts.forEach(([px, py], i) => {
          const [qx, qy] = pts[(i + 1) % n];
          const mx = (px + qx) / 2,
            my = (py + qy) / 2;
          if (i) ctx.quadraticCurveTo(px, py, mx, my);
          else ctx.moveTo(mx, my);
        });
        ctx.closePath();
      };
      if (edge) {
        p();
        ctx.strokeStyle = edge;
        ctx.lineWidth = Math.min(rx, ry) * 0.12;
        ctx.stroke();
      }
      p();
      ctx.fillStyle = fill;
      ctx.fill();
      return P;
    },
    river(pts, w = 3, c = '#8fc4d4') {
      P.curve(pts, CREAM, w * 1.35)
        .curve(pts, tone(c, -0.12), w * 1.08)
        .curve(pts, c, w);
      ctx.save();
      ctx.setLineDash([w * 0.5, w * 0.9]);
      P.curve(
        pts.map(([x, y]) => [x, y - w * 0.15]),
        'rgba(255,255,255,.45)',
        w * 0.08,
      );
      ctx.restore();
      return P;
    },
    road(pts, w = 2, c = '#eadcbc') {
      P.curve(pts, tone(c, -0.18), w * 1.2).curve(pts, c, w);
      ctx.save();
      ctx.setLineDash([w * 0.35, w * 0.6]);
      P.curve(pts, 'rgba(140,110,70,.35)', w * 0.06);
      ctx.restore();
      return P;
    },
    pond(x, y, rx, ry, c = '#8fc4d4', seed = 5) {
      P.blob(x, y, rx, ry, c, seed);
      for (let i = 1; i <= 2; i++)
        P.line(
          [
            [x - rx * 0.3 * i, y - ry * 0.2 * i],
            [x + rx * 0.1 * i, y - ry * 0.2 * i],
          ],
          'rgba(255,255,255,.5)',
          0.12,
        );
      return P;
    },
    field(x, y, w, h, c = '#c9b25a', rows = 6, rot = 0) {
      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate(rot);
      P.rect(-w / 2, -h / 2, w, h, c, 0.4);
      for (let i = 1; i < rows; i++)
        P.line(
          [
            [-w / 2 + 0.3, -h / 2 + (h * i) / rows],
            [w / 2 - 0.3, -h / 2 + (h * i) / rows],
          ],
          tone(c, -0.2),
          0.12,
        );
      ctx.restore();
      return P;
    },
    dots(x, y, w, h, n, c, seed = 9, r = 0.18) {
      const q = rng(seed);
      for (let i = 0; i < n; i++) P.circle(x + q() * w, y + q() * h, r * (0.6 + q() * 0.6), c);
      return P;
    },
  };
  return P;
}
function fibers(ctx, w, h, seed = 7, amt = 1) {
  const r = rng(seed);
  ctx.save();
  ctx.globalCompositeOperation = 'source-atop';
  for (let i = 0; i < ((w * h) / 900) * amt; i++) {
    const x = r() * w,
      y = r() * h,
      l = 3 + r() * 9,
      a = r() * Math.PI;
    ctx.strokeStyle = r() < 0.5 ? 'rgba(255,250,235,.10)' : 'rgba(80,50,20,.07)';
    ctx.lineWidth = 0.6 + r();
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l);
    ctx.stroke();
  }
  ctx.restore();
}

// ---------- art library: each returns {w, h, draw(p)}; (0,0) is top-left, the bottom edge is the fold ----------
const stick = (p, x, y0, y1) => p.rect(x - 0.04, y0, 0.08, y1 - y0, '#b9a27a');
const ART = {
  custom: (w, h, draw) => ({ w, h, draw }),
  tree: (c = '#6f9a55', trunk = '#7a4a2a', fruit = '#e9a23b') => ({
    w: 2.4,
    h: 3.4,
    draw: (p) => {
      p.rect(1.03, 2.3, 0.34, 1.1, trunk, 0.05);
      p.line(
        [
          [1.2, 2.6],
          [0.8, 2.2],
        ],
        trunk,
        0.12,
      );
      p.ellipse(1.2, 1.55, 1.1, 1.0, tone(c, -0.18));
      p.ellipse(0.75, 1.25, 0.7, 0.65, c)
        .ellipse(1.6, 1.3, 0.72, 0.66, c)
        .ellipse(1.2, 0.8, 0.75, 0.68, c);
      p.ellipse(0.95, 0.65, 0.3, 0.18, tone(c, 0.25), -0.5).ellipse(
        0.55,
        1.05,
        0.2,
        0.12,
        tone(c, 0.25),
        -0.6,
      );
      if (fruit)
        p.circle(0.6, 1.5, 0.13, fruit)
          .circle(1.6, 1.6, 0.13, fruit)
          .circle(1.35, 0.95, 0.13, fruit);
    },
  }),
  pine: (c = '#3f6e45') => ({
    w: 2,
    h: 3.8,
    draw: (p) => {
      p.rect(0.85, 3.1, 0.3, 0.7, '#6b4226');
      for (let i = 0; i < 3; i++) {
        const y = 0.15 + i * 0.85,
          w2 = 0.55 + i * 0.25;
        p.poly(
          [
            [1, y],
            [1 + w2 + 0.2, y + 1.3],
            [1 - w2 - 0.2, y + 1.3],
          ],
          tone(c, -0.15),
        );
        p.poly(
          [
            [1, y],
            [1 + w2, y + 1.15],
            [1 - w2, y + 1.15],
          ],
          c,
        );
        p.poly(
          [
            [1, y],
            [1 - w2 * 0.5, y + 0.6],
            [1 - w2 * 0.2, y + 0.6],
          ],
          tone(c, 0.2),
        );
      }
    },
  }),
  bamboo: (c = '#7fa35a') => ({
    w: 1.8,
    h: 4,
    draw: (p) => {
      [
        [0.4, 0],
        [1.0, 0.4],
        [1.4, 0.8],
      ].forEach(([x, y]) => {
        p.rect(x, y, 0.16, 4 - y, c, 0.05);
        for (let k = y + 0.7; k < 3.9; k += 0.8) p.rect(x - 0.03, k, 0.22, 0.07, tone(c, -0.25));
        p.ellipse(x + 0.35, y + 0.4, 0.35, 0.09, tone(c, 0.1), -0.5).ellipse(
          x - 0.2,
          y + 0.9,
          0.32,
          0.08,
          tone(c, 0.1),
          0.5,
        );
      });
    },
  }),
  bush: (c = '#7aa05a', dot = '#c9443a') => ({
    w: 2.4,
    h: 1.3,
    draw: (p) => {
      p.ellipse(1.2, 0.85, 1.15, 0.45, tone(c, -0.15));
      p.ellipse(0.7, 0.75, 0.65, 0.45, c)
        .ellipse(1.6, 0.7, 0.75, 0.5, c)
        .ellipse(1.15, 0.5, 0.6, 0.45, c);
      if (dot)
        p.circle(0.6, 0.6, 0.08, dot).circle(1.4, 0.45, 0.08, dot).circle(1.9, 0.7, 0.08, dot);
    },
  }),
  flower: (c = '#e7787a') => ({
    w: 0.9,
    h: 1.4,
    draw: (p) => {
      p.line(
        [
          [0.45, 0.5],
          [0.45, 1.4],
        ],
        '#5f8f4e',
        0.07,
      );
      p.ellipse(0.3, 1.0, 0.16, 0.07, '#6f9a55', -0.6);
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        p.circle(0.45 + Math.cos(a) * 0.17, 0.42 + Math.sin(a) * 0.17, 0.14, c);
      }
      p.circle(0.45, 0.42, 0.1, '#f3d27a');
    },
  }),
  grass: (c = '#7aa05a') => ({
    w: 1.2,
    h: 0.8,
    draw: (p) => {
      for (let i = 0; i < 5; i++)
        p.poly(
          [
            [0.1 + i * 0.22, 0.8],
            [0.2 + i * 0.22 + (i % 2 ? 0.1 : -0.1), 0.05 + (i % 2) * 0.2],
            [0.32 + i * 0.22, 0.8],
          ],
          i % 2 ? c : tone(c, -0.15),
        );
    },
  }),
  mushroom: (c = '#c9443a') => ({
    w: 1,
    h: 1,
    draw: (p) => {
      p.rect(0.38, 0.45, 0.24, 0.55, '#f3e7cc', 0.06);
      p.poly(
        [
          [0, 0.5],
          [0.2, 0.1],
          [0.5, 0],
          [0.8, 0.1],
          [1, 0.5],
        ],
        c,
      );
      p.circle(0.3, 0.28, 0.07, '#fff')
        .circle(0.62, 0.2, 0.06, '#fff')
        .circle(0.75, 0.38, 0.05, '#fff');
    },
  }),
  hill: (c = '#7d9a5c', w = 6, h = 2.6) => ({
    w,
    h,
    draw: (p) => {
      p.poly(
        [
          [0, h],
          [w * 0.2, h * 0.25],
          [w * 0.5, 0],
          [w * 0.8, h * 0.3],
          [w, h],
        ],
        c,
      );
      p.poly(
        [
          [w * 0.5, 0],
          [w * 0.8, h * 0.3],
          [w, h],
          [w * 0.55, h],
        ],
        tone(c, -0.12),
      );
      for (let i = 0; i < 5; i++)
        p.poly(
          [
            [w * (0.2 + i * 0.14), h * 0.6],
            [w * (0.24 + i * 0.14), h * 0.4],
            [w * (0.28 + i * 0.14), h * 0.6],
          ],
          tone(c, -0.3),
        );
    },
  }),
  mountain: (c = '#8a9bb0', w = 7, h = 4.2, snow = '#fbf6ea') => ({
    w,
    h,
    draw: (p) => {
      p.poly(
        [
          [0, h],
          [w * 0.3, h * 0.25],
          [w * 0.45, h * 0.4],
          [w * 0.62, 0],
          [w, h],
        ],
        c,
      );
      p.poly(
        [
          [w * 0.62, 0],
          [w, h],
          [w * 0.7, h],
        ],
        tone(c, -0.15),
      );
      if (snow) {
        p.poly(
          [
            [w * 0.62, 0],
            [w * 0.7, h * 0.18],
            [w * 0.64, h * 0.15],
            [w * 0.58, h * 0.22],
            [w * 0.55, h * 0.12],
          ],
          snow,
        );
        p.poly(
          [
            [w * 0.3, h * 0.25],
            [w * 0.35, h * 0.35],
            [w * 0.28, h * 0.33],
          ],
          snow,
        );
      }
    },
  }),
  rock: (c = '#a39a8a') => ({
    w: 1.8,
    h: 1.1,
    draw: (p) => {
      p.poly(
        [
          [0, 1.1],
          [0.3, 0.3],
          [0.9, 0],
          [1.5, 0.35],
          [1.8, 1.1],
        ],
        c,
      );
      p.poly(
        [
          [0.9, 0],
          [1.5, 0.35],
          [1.8, 1.1],
          [1, 1.1],
        ],
        tone(c, -0.15),
      );
    },
  }),
  cloud: (c = '#ffffff', post = 2.2) => ({
    w: 3,
    h: 1.4 + post,
    draw: (p) => {
      if (post) stick(p, 1.5, 1.2, 1.4 + post);
      p.ellipse(0.9, 0.9, 0.8, 0.5, c)
        .ellipse(1.6, 0.65, 0.85, 0.6, c)
        .ellipse(2.3, 0.95, 0.65, 0.45, c);
      p.ellipse(1.6, 1.15, 1.2, 0.18, tone(c, -0.08));
    },
  }),
  sun: (c = '#f3b33d', post = 2.5) => ({
    w: 2.4,
    h: 2.4 + post,
    draw: (p) => {
      if (post) stick(p, 1.2, 2, 2.4 + post);
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        p.poly(
          [
            [1.2 + Math.cos(a - 0.12) * 0.8, 1.2 + Math.sin(a - 0.12) * 0.8],
            [1.2 + Math.cos(a) * 1.18, 1.2 + Math.sin(a) * 1.18],
            [1.2 + Math.cos(a + 0.12) * 0.8, 1.2 + Math.sin(a + 0.12) * 0.8],
          ],
          tone(c, 0.15),
        );
      }
      p.circle(1.2, 1.2, 0.8, c);
      p.circle(0.95, 0.95, 0.22, tone(c, 0.35));
    },
  }),
  moon: (c = '#f3e2a0', post = 2.5) => ({
    w: 1.8,
    h: 1.8 + post,
    draw: (p) => {
      if (post) stick(p, 0.9, 1.5, 1.8 + post);
      p.circle(0.9, 0.9, 0.8, c);
      p.ctx.globalCompositeOperation = 'destination-out';
      p.circle(1.25, 0.7, 0.7, '#000');
      p.ctx.globalCompositeOperation = 'source-over';
    },
  }),
  star: (c = '#f3d27a', post = 2) => ({
    w: 1,
    h: 1 + post,
    draw: (p) => {
      if (post) stick(p, 0.5, 0.8, 1 + post);
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5,
          r = i % 2 ? 0.2 : 0.5;
        pts.push([0.5 + Math.cos(a) * r, 0.5 + Math.sin(a) * r]);
      }
      p.poly(pts, c);
    },
  }),
  bird: (c = '#5a6f8c', post = 1.8) => ({
    w: 1.4,
    h: 0.8 + post,
    draw: (p) => {
      if (post) stick(p, 0.7, 0.6, 0.8 + post);
      p.ellipse(0.7, 0.5, 0.45, 0.22, c);
      p.circle(1.1, 0.38, 0.16, c);
      p.poly(
        [
          [1.24, 0.38],
          [1.4, 0.42],
          [1.24, 0.46],
        ],
        '#e9a23b',
      );
      p.poly(
        [
          [0.5, 0.45],
          [0.9, 0.45],
          [0.55, 0],
        ],
        tone(c, 0.2),
      );
      p.circle(1.14, 0.35, 0.03, '#fff');
    },
  }),
  house: ({
    wall = '#f1e4c8',
    roof = '#5b6b7a',
    door = '#b5432d',
    w = 4,
    label = '',
    win = '#3d7c8c',
  } = {}) => ({
    w,
    h: 3.6,
    draw: (p) => {
      p.rect(0.3, 1.5, w - 0.6, 2.1, wall);
      p.rect(0.3, 3.3, w - 0.6, 0.3, tone(wall, -0.12));
      p.poly(
        [
          [0, 1.6],
          [0.5, 0.4],
          [w - 0.5, 0.4],
          [w, 1.6],
        ],
        roof,
      );
      p.poly(
        [
          [0, 1.6],
          [w, 1.6],
          [w, 1.75],
          [0, 1.75],
        ],
        tone(roof, -0.25),
      );
      for (let i = 0; i < 4; i++)
        p.line(
          [
            [0.4, 0.7 + i * 0.25],
            [w - 0.4, 0.7 + i * 0.25],
          ],
          'rgba(255,255,255,.22)',
          0.05,
        );
      p.rect(w / 2 - 0.4, 2.5, 0.8, 1.1, door, 0.06);
      p.rect(0.7, 2.1, 0.7, 0.6, win, 0.05).rect(w - 1.4, 2.1, 0.7, 0.6, win, 0.05);
      p.line(
        [
          [1.05, 2.1],
          [1.05, 2.7],
        ],
        wall,
        0.05,
      ).line(
        [
          [w - 1.05, 2.1],
          [w - 1.05, 2.7],
        ],
        wall,
        0.05,
      );
      if (label) {
        p.rect(w / 2 - 0.9, 1.85, 1.8, 0.55, '#2d2a26', 0.08);
        p.text(label, w / 2, 2.13, 0.34, '#f3d27a');
      }
    },
  }),
  tower: ({ c = '#b5432d', roof = '#4a5a6a', levels = 3, label = '' } = {}) => ({
    w: 2.8,
    h: 1 + levels * 1.25,
    draw: (p) => {
      for (let i = 0; i < levels; i++) {
        const y = 0.4 + i * 1.25,
          k = 1 - (levels - 1 - i) * 0.12;
        p.rect(1.4 - 0.75 * k, y + 0.35, 1.5 * k, 0.9, c);
        p.rect(1.4 - 0.25, y + 0.55, 0.5, 0.6, '#f3d27a', 0.04);
        p.poly(
          [
            [1.4 - 1.35 * k, y + 0.45],
            [1.4 - 0.8 * k, y],
            [1.4 + 0.8 * k, y],
            [1.4 + 1.35 * k, y + 0.45],
          ],
          roof,
        );
      }
      p.rect(1.33, 0, 0.14, 0.45, roof);
      if (label) p.label(label, 1.4, levels * 1.25 + 0.65, 0.34);
    },
  }),
  gate: ({ color = '#b5432d', label = '', w = 4 } = {}) => ({
    w,
    h: 3.4,
    draw: (p) => {
      p.rect(0.4, 0.9, 0.45, 2.5, color).rect(w - 0.85, 0.9, 0.45, 2.5, color);
      p.poly(
        [
          [0, 0.9],
          [0.3, 0.3],
          [w - 0.3, 0.3],
          [w, 0.9],
        ],
        '#e1b04a',
      );
      p.rect(0.2, 0.9, w - 0.4, 0.35, color);
      if (label) {
        p.rect(w / 2 - 0.8, 1.3, 1.6, 0.55, '#1f4e79', 0.06);
        p.text(label, w / 2, 1.58, 0.36, '#f3d27a');
      }
    },
  }),
  castle: ({ c = '#d9cdb4', roof = '#5b6b7a', label = '' } = {}) => ({
    w: 4.4,
    h: 4,
    draw: (p) => {
      const crenel = (x, y, w2) => {
        for (let k = 0; k < w2 / 0.4; k += 2) p.rect(x + k * 0.4, y - 0.3, 0.4, 0.3, c);
      };
      p.rect(0.9, 1.6, 2.6, 2.4, c);
      crenel(0.9, 1.6, 2.6);
      p.rect(0.2, 1, 1, 3, tone(c, -0.08));
      p.rect(3.2, 1, 1, 3, tone(c, -0.08));
      p.poly(
        [
          [0.1, 1],
          [0.7, 0],
          [1.3, 1],
        ],
        roof,
      ).poly(
        [
          [3.1, 1],
          [3.7, 0],
          [4.3, 1],
        ],
        roof,
      );
      p.rect(1.8, 2.8, 0.8, 1.2, '#5a4632', 0.4);
      p.rect(0.55, 1.6, 0.3, 0.45, '#3d4a5a', 0.15).rect(3.55, 1.6, 0.3, 0.45, '#3d4a5a', 0.15);
      if (label) p.label(label, 2.2, 2.2, 0.36);
    },
  }),
  bridge: ({ c = '#a8673a', w = 5 } = {}) => ({
    w,
    h: 1.6,
    draw: (p) => {
      p.ctx.beginPath();
      p.ctx.moveTo(0, 1.6);
      p.ctx.quadraticCurveTo(w / 2, -0.3, w, 1.6);
      p.ctx.lineTo(w, 1.2);
      p.ctx.quadraticCurveTo(w / 2, -0.7, 0, 1.2);
      p.ctx.closePath();
      p.ctx.fillStyle = c;
      p.ctx.fill();
      for (let i = 1; i < 8; i++) {
        const x = (w * i) / 8,
          y = 1.2 - Math.sin((Math.PI * i) / 8) * 0.95;
        p.rect(x - 0.05, y - 0.45, 0.1, 0.45, tone(c, -0.2));
      }
    },
  }),
  windmill: ({ c = '#f1e4c8', blade = '#b5432d' } = {}) => ({
    w: 3,
    h: 4,
    draw: (p) => {
      p.poly(
        [
          [0.9, 4],
          [1.15, 1.4],
          [1.85, 1.4],
          [2.1, 4],
        ],
        c,
      );
      p.poly(
        [
          [0.95, 1.5],
          [1.5, 0.9],
          [2.05, 1.5],
        ],
        '#5b6b7a',
      );
      p.rect(1.3, 3.2, 0.4, 0.8, '#7a4a2a', 0.15);
      for (let i = 0; i < 4; i++) {
        p.ctx.save();
        p.ctx.translate(1.5, 1.3);
        p.ctx.rotate((i * Math.PI) / 2 + 0.4);
        p.rect(-0.08, -1.3, 0.16, 1.3, tone(blade, -0.2));
        p.rect(0.08, -1.25, 0.32, 1.0, blade, 0.03);
        p.ctx.restore();
      }
      p.circle(1.5, 1.3, 0.13, '#33241a');
    },
  }),
  tent: ({ c = '#d9a441', stripe = '#b5432d' } = {}) => ({
    w: 3,
    h: 2.4,
    draw: (p) => {
      p.poly(
        [
          [0, 2.4],
          [1.5, 0.2],
          [3, 2.4],
        ],
        c,
      );
      p.poly(
        [
          [1.5, 0.2],
          [1.9, 2.4],
          [1.1, 2.4],
        ],
        stripe,
      );
      p.poly(
        [
          [1.5, 1.2],
          [1.8, 2.4],
          [1.2, 2.4],
        ],
        '#4a3a2a',
      );
      p.line(
        [
          [1.5, 0.2],
          [1.5, -0.1],
        ],
        '#5a4632',
        0.06,
      );
      p.poly(
        [
          [1.5, -0.1],
          [1.9, 0],
          [1.5, 0.1],
        ],
        stripe,
      );
    },
  }),
  lantern: ({ c = '#d9443a' } = {}) => ({
    w: 1,
    h: 2.6,
    draw: (p) => {
      p.rect(0.47, 1.3, 0.06, 1.3, '#5a4632');
      p.ellipse(0.5, 0.75, 0.42, 0.55, c);
      p.rect(0.3, 0.15, 0.4, 0.12, '#e1b04a').rect(0.3, 1.25, 0.4, 0.12, '#e1b04a');
      p.ellipse(0.38, 0.6, 0.08, 0.2, tone(c, 0.35));
    },
  }),
  well: () => ({
    w: 2,
    h: 2.4,
    draw: (p) => {
      p.rect(0.2, 1.5, 1.6, 0.9, '#a39a8a', 0.1);
      for (let i = 0; i < 3; i++)
        p.line(
          [
            [0.2, 1.75 + i * 0.25],
            [1.8, 1.75 + i * 0.25],
          ],
          'rgba(0,0,0,.15)',
          0.04,
        );
      p.rect(0.3, 0.4, 0.12, 1.1, '#7a4a2a').rect(1.58, 0.4, 0.12, 1.1, '#7a4a2a');
      p.poly(
        [
          [0, 0.5],
          [1, 0],
          [2, 0.5],
        ],
        '#7a4a2a',
      );
      p.line(
        [
          [1, 0.5],
          [1, 1.2],
        ],
        '#5a4632',
        0.03,
      );
      p.rect(0.85, 1.1, 0.3, 0.25, '#a8673a');
    },
  }),
  fence: (w = 4, c = '#f3e7cc') => ({
    w,
    h: 1,
    draw: (p) => {
      for (let x = 0.1; x < w; x += 0.6)
        p.poly(
          [
            [x, 1],
            [x, 0.2],
            [x + 0.09, 0.08],
            [x + 0.18, 0.2],
            [x + 0.18, 1],
          ],
          c,
        );
      p.rect(0, 0.35, w, 0.12, tone(c, -0.08)).rect(0, 0.7, w, 0.12, tone(c, -0.08));
    },
  }),
  stall: ({ c = '#b5432d' } = {}) => ({
    w: 3,
    h: 2.6,
    draw: (p) => {
      p.rect(0.2, 1.6, 2.6, 0.9, '#c9a46a');
      for (let i = 0; i < 6; i++) p.rect(i * 0.5, 0.3, 0.5, 0.6, i % 2 ? c : '#fbf3de');
      p.rect(0.25, 0.9, 0.12, 0.8, '#6b4226').rect(2.63, 0.9, 0.12, 0.8, '#6b4226');
      p.circle(0.9, 1.5, 0.18, '#7aa05a')
        .circle(1.6, 1.5, 0.18, '#e1b04a')
        .circle(2.2, 1.5, 0.18, '#d9443a');
    },
  }),
  boat: ({ c = '#8a5a32', sail = '#fbf3de' } = {}) => ({
    w: 3.4,
    h: 3.2,
    draw: (p) => {
      p.poly(
        [
          [0, 2.4],
          [3.4, 2.4],
          [2.9, 3.2],
          [0.5, 3.2],
        ],
        c,
      );
      p.rect(0, 2.35, 3.4, 0.15, tone(c, -0.25));
      p.rect(1.65, 0.2, 0.1, 2.2, '#5a4632');
      p.poly(
        [
          [1.8, 0.3],
          [3.0, 2.1],
          [1.8, 2.1],
        ],
        sail,
      );
      p.poly(
        [
          [1.6, 0.6],
          [0.6, 2.1],
          [1.6, 2.1],
        ],
        tone(sail, -0.06),
      );
    },
  }),
  car: ({ c = '#d9443a' } = {}) => ({
    w: 3,
    h: 1.7,
    draw: (p) => {
      p.rect(0.1, 0.7, 2.8, 0.7, c, 0.25);
      p.poly(
        [
          [0.7, 0.75],
          [1.0, 0.15],
          [2.0, 0.15],
          [2.35, 0.75],
        ],
        c,
      );
      p.poly(
        [
          [1.08, 0.7],
          [1.25, 0.3],
          [1.55, 0.3],
          [1.55, 0.7],
        ],
        '#cfe3ea',
      ).poly(
        [
          [1.65, 0.7],
          [1.65, 0.3],
          [1.95, 0.3],
          [2.15, 0.7],
        ],
        '#cfe3ea',
      );
      p.circle(0.8, 1.4, 0.3, '#33241a')
        .circle(2.2, 1.4, 0.3, '#33241a')
        .circle(0.8, 1.4, 0.12, '#c0c6cc')
        .circle(2.2, 1.4, 0.12, '#c0c6cc');
    },
  }),
  train: ({ c = '#2f6e8c', cars = 2 } = {}) => ({
    w: 2.6 + cars * 2.2,
    h: 2,
    draw: (p) => {
      p.rect(0.2, 0.6, 2.2, 1.0, c, 0.1);
      p.rect(1.4, 0.1, 1.0, 0.6, c);
      p.rect(0.4, 0.2, 0.3, 0.45, '#33241a');
      p.rect(1.55, 0.25, 0.7, 0.35, '#f3d27a');
      for (let i = 0; i < cars; i++) {
        const x = 2.6 + i * 2.2;
        p.rect(x, 0.5, 2, 1.1, tone(c, 0.15 + i * 0.1), 0.1);
        p.rect(x + 0.25, 0.7, 0.6, 0.4, '#f3d27a').rect(x + 1.15, 0.7, 0.6, 0.4, '#f3d27a');
        p.line(
          [
            [x - 0.2, 1.3],
            [x, 1.3],
          ],
          '#33241a',
          0.08,
        );
      }
      for (let x = 0.6; x < 2.6 + cars * 2.2; x += 1.1) p.circle(x, 1.65, 0.28, '#33241a');
    },
  }),
  rocket: ({ c = '#f1e4c8', fin = '#d9443a' } = {}) => ({
    w: 1.8,
    h: 4.2,
    draw: (p) => {
      p.poly(
        [
          [0.9, 0],
          [1.4, 1],
          [1.4, 3.2],
          [0.4, 3.2],
          [0.4, 1],
        ],
        c,
      );
      p.poly(
        [
          [0.9, 0],
          [1.4, 1],
          [0.4, 1],
        ],
        fin,
      );
      p.poly(
        [
          [0.4, 2.4],
          [0, 3.6],
          [0.4, 3.2],
        ],
        fin,
      ).poly(
        [
          [1.4, 2.4],
          [1.8, 3.6],
          [1.4, 3.2],
        ],
        fin,
      );
      p.circle(0.9, 1.7, 0.28, '#3d7c8c');
      p.circle(0.9, 1.7, 0.18, '#9fd3e0');
      p.poly(
        [
          [0.55, 3.2],
          [1.25, 3.2],
          [0.9, 4.2],
        ],
        '#f3b33d',
      );
      p.poly(
        [
          [0.7, 3.2],
          [1.1, 3.2],
          [0.9, 3.8],
        ],
        '#fbe3a0',
      );
    },
  }),
  planet: ({ c = '#d9a066', ring = '#f3d27a', post = 2 } = {}) => ({
    w: 2.8,
    h: 2 + post,
    draw: (p) => {
      if (post) stick(p, 1.4, 1.6, 2 + post);
      p.circle(1.4, 1, 0.75, c);
      p.ellipse(1.2, 0.8, 0.3, 0.15, tone(c, 0.25), -0.4);
      if (ring) {
        p.ctx.save();
        p.ctx.lineWidth = 0.14;
        p.ctx.strokeStyle = ring;
        p.ctx.beginPath();
        p.ctx.ellipse(1.4, 1, 1.35, 0.3, -0.25, 0.1, Math.PI - 0.1, false);
        p.ctx.stroke();
        p.ctx.restore();
      }
    },
  }),
  volcano: ({ c = '#7a6a5a', lava = '#e8693a' } = {}) => ({
    w: 5,
    h: 3.6,
    draw: (p) => {
      p.poly(
        [
          [0, 3.6],
          [1.9, 0.9],
          [3.1, 0.9],
          [5, 3.6],
        ],
        c,
      );
      p.poly(
        [
          [3.1, 0.9],
          [5, 3.6],
          [3.4, 3.6],
        ],
        tone(c, -0.15),
      );
      p.poly(
        [
          [1.9, 0.9],
          [2.2, 1.9],
          [2.5, 1.2],
          [2.8, 2.2],
          [3.1, 0.9],
        ],
        lava,
      );
      p.ellipse(2.5, 0.5, 0.5, 0.35, 'rgba(160,150,140,.8)').ellipse(
        2.9,
        0.15,
        0.4,
        0.28,
        'rgba(180,170,160,.7)',
      );
    },
  }),
  person: ({
    robe = '#3d6f8c',
    skin = '#f2cfa5',
    hat = null,
    hair = '#2b2420',
    prop = null,
  } = {}) => ({
    w: 1.3,
    h: 2.3,
    draw: (p) => {
      p.poly(
        [
          [0.25, 1.05],
          [0.95, 1.05],
          [1.05, 1.95],
          [0.15, 1.95],
        ],
        robe,
      );
      p.poly(
        [
          [0.6, 1.05],
          [0.95, 1.05],
          [1.05, 1.95],
          [0.6, 1.95],
        ],
        tone(robe, -0.12),
      );
      p.rect(0.32, 1.9, 0.18, 0.4, '#2b2420', 0.05).rect(0.7, 1.9, 0.18, 0.4, '#2b2420', 0.05);
      p.rect(0.05, 1.1, 0.22, 0.65, robe, 0.1).rect(0.93, 1.1, 0.22, 0.65, robe, 0.1);
      p.circle(0.16, 1.78, 0.09, skin).circle(1.04, 1.78, 0.09, skin);
      p.circle(0.6, 0.68, 0.34, skin);
      p.circle(0.48, 0.68, 0.04, '#2b2420').circle(0.72, 0.68, 0.04, '#2b2420');
      p.circle(0.42, 0.8, 0.06, 'rgba(230,120,100,.35)').circle(
        0.78,
        0.8,
        0.06,
        'rgba(230,120,100,.35)',
      );
      if (hat === 'straw')
        p.poly(
          [
            [0.0, 0.5],
            [0.6, 0.1],
            [1.2, 0.5],
          ],
          '#d9b36a',
        );
      else if (hat === 'crown')
        p.poly(
          [
            [0.3, 0.42],
            [0.38, 0.18],
            [0.5, 0.36],
            [0.6, 0.12],
            [0.7, 0.36],
            [0.82, 0.18],
            [0.9, 0.42],
          ],
          '#e1b04a',
        );
      else if (hat === 'helmet') p.ellipse(0.6, 0.42, 0.38, 0.2, '#c9a24a');
      else if (hat === 'cap') {
        p.ellipse(0.6, 0.42, 0.34, 0.18, '#d9443a');
        p.rect(0.6, 0.42, 0.45, 0.08, '#d9443a');
      } else if (hat === 'scholar') {
        p.rect(0.3, 0.24, 0.6, 0.22, '#2b2420', 0.04);
        p.rect(0.18, 0.3, 0.84, 0.07, '#2b2420');
      } else p.ellipse(0.6, 0.42, 0.33, 0.15, hair);
      p.rect(0.22, 1.38, 0.76, 0.09, 'rgba(0,0,0,.22)');
      if (prop === 'staff') p.rect(1.1, 0.2, 0.08, 2, '#b5432d');
      if (prop === 'spear') {
        p.rect(1.1, 0.3, 0.06, 1.9, '#6b4226');
        p.poly(
          [
            [1.13, 0],
            [1.23, 0.32],
            [1.03, 0.32],
          ],
          '#c0c6cc',
        );
      }
      if (prop === 'book') p.rect(0.35, 1.25, 0.5, 0.4, '#b5432d', 0.04);
      if (prop === 'flag') {
        p.rect(1.1, 0.1, 0.05, 1.9, '#6b4226');
        p.poly(
          [
            [1.15, 0.1],
            [1.3, 0.25],
            [1.15, 0.45],
          ],
          '#d9443a',
        );
      }
      if (prop === 'basket') p.ellipse(1.05, 1.6, 0.25, 0.16, '#c9a46a');
    },
  }),
  child: (o = {}) => {
    const a = ART.person(o);
    return {
      w: a.w * 0.75,
      h: a.h * 0.75,
      draw: (p) => {
        p.ctx.save();
        p.ctx.scale(0.75, 0.75);
        a.draw(p);
        p.ctx.restore();
      },
    };
  },
  monkey: ({ robe = '#c9443a' } = {}) => ({
    w: 1.3,
    h: 2.2,
    draw: (p) => {
      const fur = '#b0743c';
      p.rect(0.3, 1.0, 0.7, 0.95, robe, 0.12);
      p.rect(0.35, 1.9, 0.18, 0.3, fur).rect(0.77, 1.9, 0.18, 0.3, fur);
      p.circle(0.65, 0.66, 0.36, fur);
      p.ellipse(0.65, 0.74, 0.24, 0.2, '#f0c9a0');
      p.circle(0.27, 0.6, 0.11, fur).circle(1.03, 0.6, 0.11, fur);
      p.circle(0.56, 0.62, 0.04, '#2b2420').circle(0.74, 0.62, 0.04, '#2b2420');
      p.rect(1.1, 0.1, 0.09, 2, '#b5432d');
      p.rect(1.1, 0.1, 0.09, 0.2, '#e1b04a');
    },
  }),
  horse: (c = '#8a5a32') => ({
    w: 2.6,
    h: 1.8,
    draw: (p) => {
      p.rect(0.5, 0.6, 1.6, 0.7, c, 0.3);
      p.rect(0.6, 1.2, 0.18, 0.6, c)
        .rect(1.8, 1.2, 0.18, 0.6, c)
        .rect(0.85, 1.2, 0.16, 0.6, tone(c, -0.15))
        .rect(1.55, 1.2, 0.16, 0.6, tone(c, -0.15));
      p.poly(
        [
          [1.9, 0.7],
          [2.3, 0.1],
          [2.6, 0.3],
          [2.2, 0.9],
        ],
        c,
      );
      p.line(
        [
          [0.5, 0.7],
          [0.15, 1.2],
        ],
        '#3a2a1a',
        0.1,
      );
      p.line(
        [
          [2.0, 0.6],
          [2.25, 0.15],
        ],
        '#3a2a1a',
        0.08,
      );
    },
  }),
  tiger: () => ({
    w: 3,
    h: 1.4,
    draw: (p) => {
      const o = '#e8893a';
      p.rect(0.4, 0.35, 1.9, 0.7, o, 0.3);
      p.circle(2.45, 0.55, 0.42, o);
      p.rect(0.5, 0.9, 0.2, 0.5, o).rect(1.9, 0.9, 0.2, 0.5, o);
      for (let i = 0; i < 5; i++)
        p.line(
          [
            [0.7 + i * 0.32, 0.4],
            [0.62 + i * 0.32, 0.8],
          ],
          '#3a2a1a',
          0.07,
        );
      p.line(
        [
          [0.4, 0.5],
          [0.05, 0.15],
        ],
        o,
        0.12,
      );
      p.ellipse(2.55, 0.68, 0.22, 0.14, '#fbf3de');
      p.circle(2.38, 0.45, 0.05, '#2b2420').circle(2.62, 0.45, 0.05, '#2b2420');
    },
  }),
  cat: (c = '#e0a15a') => ({
    w: 1.4,
    h: 1.3,
    draw: (p) => {
      p.ellipse(0.6, 0.95, 0.45, 0.35, c);
      p.circle(1.0, 0.55, 0.3, c);
      p.poly(
        [
          [0.78, 0.38],
          [0.82, 0.1],
          [0.98, 0.3],
        ],
        c,
      ).poly(
        [
          [1.05, 0.3],
          [1.2, 0.1],
          [1.24, 0.4],
        ],
        c,
      );
      p.circle(0.93, 0.52, 0.035, '#2b2420').circle(1.1, 0.52, 0.035, '#2b2420');
      p.line(
        [
          [0.18, 1.0],
          [0.0, 0.55],
        ],
        c,
        0.12,
      );
      p.line(
        [
          [0.45, 0.8],
          [0.5, 1.1],
        ],
        tone(c, -0.2),
        0.05,
      ).line(
        [
          [0.65, 0.75],
          [0.7, 1.1],
        ],
        tone(c, -0.2),
        0.05,
      );
    },
  }),
  dog: (c = '#c99a6a') => ({
    w: 1.8,
    h: 1.4,
    draw: (p) => {
      p.rect(0.3, 0.6, 1.0, 0.5, c, 0.22);
      p.rect(0.35, 1.0, 0.16, 0.4, c).rect(1.1, 1.0, 0.16, 0.4, c);
      p.circle(1.4, 0.5, 0.3, c);
      p.ellipse(1.62, 0.6, 0.16, 0.11, tone(c, 0.2));
      p.circle(1.72, 0.56, 0.05, '#2b2420');
      p.ellipse(1.28, 0.48, 0.1, 0.22, tone(c, -0.3), 0.3);
      p.circle(1.45, 0.42, 0.035, '#2b2420');
      p.line(
        [
          [0.32, 0.7],
          [0.1, 0.45],
        ],
        c,
        0.1,
      );
    },
  }),
  deer: (c = '#b9824a') => ({
    w: 2.2,
    h: 2.4,
    draw: (p) => {
      p.rect(0.4, 1.1, 1.3, 0.55, c, 0.25);
      for (const x of [0.5, 0.75, 1.35, 1.55])
        p.rect(x, 1.55, 0.12, 0.85, x < 1 ? c : tone(c, -0.12));
      p.poly(
        [
          [1.5, 1.2],
          [1.75, 0.55],
          [1.95, 0.6],
          [1.75, 1.3],
        ],
        c,
      );
      p.ellipse(1.9, 0.55, 0.25, 0.15, c, 0.3);
      p.line(
        [
          [1.8, 0.45],
          [1.7, 0.05],
          [1.55, 0.0],
        ],
        '#7a4a2a',
        0.06,
      ).line(
        [
          [1.72, 0.2],
          [1.9, 0.02],
        ],
        '#7a4a2a',
        0.05,
      );
      for (let i = 0; i < 4; i++) p.circle(0.6 + i * 0.28, 1.25 + (i % 2) * 0.1, 0.05, '#fbf3de');
    },
  }),
  rabbit: (c = '#f4efe6') => ({
    w: 1.1,
    h: 1.3,
    draw: (p) => {
      p.ellipse(0.5, 1.0, 0.4, 0.3, c);
      p.circle(0.8, 0.7, 0.22, c);
      p.ellipse(0.72, 0.3, 0.07, 0.25, c).ellipse(0.9, 0.3, 0.07, 0.25, c);
      p.ellipse(0.72, 0.3, 0.03, 0.16, '#f2b8b0').ellipse(0.9, 0.3, 0.03, 0.16, '#f2b8b0');
      p.circle(0.86, 0.68, 0.03, '#2b2420');
      p.circle(0.12, 0.98, 0.09, '#fff');
    },
  }),
  sign: (
    text,
    { w = 2.6, board = '#fbf3de', ink = '#33241a', edge = '#a8673a', size = 0.42 } = {},
  ) => {
    const lines = String(text).split('\n').length,
      bh = 0.35 + lines * size * 1.25;
    return {
      w,
      h: bh + 1.2,
      draw: (p) => {
        p.rect(w / 2 - 0.07, bh, 0.14, 1.2, '#7a4a2a');
        p.rect(0, 0, w, bh, edge, 0.08).rect(0.08, 0.08, w - 0.16, bh - 0.16, board, 0.05);
        p.text(text, w / 2, bh / 2, size, ink);
      },
    };
  },
  banner: (text, { color = '#b5432d', ink = '#fbf3de', size = 0.42 } = {}) => {
    const w = Math.max(2.4, String(text).length * size * 1.1 + 0.8);
    return {
      w,
      h: 2.6,
      draw: (p) => {
        p.rect(0.15, 0, 0.1, 2.6, '#6b4226').rect(w - 0.25, 0, 0.1, 2.6, '#6b4226');
        p.poly(
          [
            [0.25, 0.2],
            [w - 0.25, 0.2],
            [w - 0.25, 1.0],
            [w / 2, 1.15],
            [0.25, 1.0],
          ],
          color,
        );
        p.text(text, w / 2, 0.62, size, ink);
      },
    };
  },
  flag: (text, { color = '#b5432d' } = {}) => ({
    w: 1.6,
    h: 4.2,
    draw: (p) => {
      p.rect(0.1, 0, 0.12, 4.2, '#6b4226');
      p.rect(0.22, 0.2, 1.3, 2.6, color);
      p.text(String(text).split('').join('\n'), 0.87, 1.5, 0.42, '#f3d27a');
    },
  }),
  coin: (text = '', { c = '#b8954a' } = {}) => ({
    w: 2.4,
    h: 2.9,
    draw: (p) => {
      p.rect(0.9, 2.3, 0.6, 0.6, '#7a6a4a');
      p.circle(1.2, 1.2, 1.15, c);
      p.circle(1.2, 1.2, 0.95, '#cfae62');
      p.rect(0.95, 0.95, 0.5, 0.5, '#5a4a32');
      const t = String(text);
      if (t.length === 4) {
        p.text(t[0], 1.2, 0.5, 0.34, '#5a4a32')
          .text(t[1], 1.2, 1.9, 0.34, '#5a4a32')
          .text(t[2], 1.9, 1.2, 0.34, '#5a4a32')
          .text(t[3], 0.5, 1.2, 0.34, '#5a4a32');
      }
    },
  }),
  chest: (c = '#a8452e') => ({
    w: 1.6,
    h: 1.1,
    draw: (p) => {
      p.rect(0, 0.15, 1.6, 0.95, c, 0.08);
      p.rect(0.7, 0.15, 0.2, 0.95, '#e1b04a');
      p.rect(0, 0.45, 1.6, 0.1, 'rgba(0,0,0,.2)');
    },
  }),
  bars: (c = '#e1b04a', n = 3) => ({
    w: 0.9 * n + 0.2,
    h: 1,
    draw: (p) => {
      for (let i = 0; i < n; i++)
        p.poly(
          [
            [0.1 + i * 0.9, 1],
            [0.25 + i * 0.9, 0.35],
            [0.85 + i * 0.9, 0.35],
            [1.0 + i * 0.9, 1],
          ],
          i % 2 ? '#d29a2e' : c,
        );
    },
  }),
  ingot: (label = '', c = '#d9dde2') => ({
    w: 1.6,
    h: 1.3,
    draw: (p) => {
      p.poly(
        [
          [0, 0.2],
          [0.4, 0.55],
          [1.2, 0.55],
          [1.6, 0.2],
          [1.4, 1.1],
          [0.2, 1.1],
        ],
        c,
      );
      if (label) p.text(label, 0.8, 0.85, 0.32, '#5a5f66');
    },
  }),
  jar: (c = '#8a4a2a') => ({
    w: 1,
    h: 1.3,
    draw: (p) => {
      p.ellipse(0.5, 0.8, 0.5, 0.5, c);
      p.rect(0.28, 0.1, 0.44, 0.35, c, 0.05);
      p.rect(0.22, 0.05, 0.56, 0.12, tone(c, -0.3));
      p.ellipse(0.35, 0.7, 0.08, 0.2, tone(c, 0.25));
    },
  }),
  furnace: () => ({
    w: 2.6,
    h: 2.8,
    draw: (p) => {
      p.ellipse(1.3, 1.5, 1.2, 1.1, '#8a9a6a');
      p.circle(1.3, 1.5, 0.45, '#e8893a');
      p.circle(1.3, 1.5, 0.25, '#f3d27a');
      p.poly(
        [
          [0.5, 0.6],
          [1.3, 0],
          [2.1, 0.6],
        ],
        '#c9a24a',
      );
      p.rect(0.4, 2.4, 0.25, 0.4, '#6b4226').rect(1.95, 2.4, 0.25, 0.4, '#6b4226');
    },
  }),
  palm: (c = '#e8a08a') => ({
    w: 3,
    h: 3.6,
    draw: (p) => {
      for (let i = 0; i < 4; i++)
        p.rect(0.2 + i * 0.62, 0.2 + Math.abs(1.5 - i) * 0.25, 0.5, 2.2, c, 0.25);
      p.rect(0.15, 2, 2.7, 1.6, c, 0.4);
      p.rect(2.5, 1.6, 0.5, 1.3, c, 0.25);
    },
  }),
  peak: (c = '#7d9a5c', label = '') => ({
    w: 2,
    h: 3,
    draw: (p) => {
      p.poly(
        [
          [0, 3],
          [1, 0],
          [2, 3],
        ],
        c,
      );
      p.poly(
        [
          [1, 0],
          [2, 3],
          [1.2, 3],
        ],
        'rgba(0,0,0,.15)',
      );
      if (label) {
        p.circle(1, 2.2, 0.32, '#fbf3de');
        p.text(label, 1, 2.2, 0.34, '#33241a');
      }
    },
  }),
};

// ---------- one piece → printed card texture with a cream cut edge and paper fibres (+ plain back) ----------
function cardTexture(art, seed) {
  const pad = 0.14,
    W = Math.ceil((art.w + pad * 2) * PX),
    H = Math.ceil((art.h + pad * 2) * PX);
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    return c;
  };
  const a = mk(),
    ac = a.getContext('2d');
  ac.save();
  ac.scale(PX, PX);
  ac.translate(pad, pad);
  art.draw(pen(ac));
  ac.restore();
  const dil = (r, color) => {
    const t = mk(),
      tc = t.getContext('2d');
    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2;
      tc.drawImage(a, Math.cos(ang) * r, Math.sin(ang) * r);
    }
    tc.globalCompositeOperation = 'source-in';
    tc.fillStyle = color;
    tc.fillRect(0, 0, W, H);
    return t;
  };
  const out = mk(),
    oc = out.getContext('2d'),
    outer = dil(PX * 0.1, CUT);
  oc.drawImage(outer, 0, 0);
  oc.drawImage(dil(PX * 0.085, CREAM), 0, 0);
  oc.drawImage(a, 0, 0);
  fibers(oc, W, H, seed, 1.4);
  const back = mk(),
    bc = back.getContext('2d');
  bc.drawImage(outer, 0, 0);
  bc.globalCompositeOperation = 'source-in';
  bc.fillStyle = BACK;
  bc.fillRect(0, 0, W, H);
  bc.globalCompositeOperation = 'source-over';
  fibers(bc, W, H, seed + 1, 1.6);
  const tx = (c) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  return { tex: tx(out), back: tx(back), canvas: out, w: W / PX, h: H / PX, pad };
}

const LIGHTS = {
  day: {
    hemi: ['#fff8ec', '#a8977a', 1.1],
    sun: ['#fff1dc', 2.4],
    at: [-0.35, 0.85, 0.7],
    desk: '#b9a88a',
    grade: [1.04, 1, 0.93],
  },
  dusk: {
    hemi: ['#ffd9b0', '#7a6a8a', 0.8],
    sun: ['#ffb070', 2.3],
    at: [-0.8, 0.5, 0.55],
    desk: '#8a6f5a',
    grade: [1.08, 0.98, 0.9],
  },
  night: {
    hemi: ['#8fa6d6', '#2a2a40', 0.55],
    sun: ['#c8d8ff', 1.1],
    at: [0.3, 0.9, 0.6],
    desk: '#2e3040',
    grade: [0.92, 0.96, 1.08],
  },
};
const VERT = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }';
const FRAG = `uniform sampler2D tDiffuse; uniform vec2 res; uniform vec3 grade; uniform float focusY, band, maxBlur; varying vec2 vUv;
void main(){ float d = abs(vUv.y - focusY); float b = smoothstep(band, band + .32, d) * maxBlur; vec4 c = texture2D(tDiffuse, vUv); float n = 1.;
  for (int i = 0; i < 24; i++) { float fi = float(i); float a = fi * 2.39996; float r = sqrt(fi + .5) / 4.9; c += texture2D(tDiffuse, vUv + vec2(cos(a), sin(a)) * r * b / res); n += 1.; }
  c /= n; vec2 q = vUv - .5; c.rgb *= 1. - dot(q, q) * .42; c.rgb = mix(c.rgb, c.rgb * grade, .6); gl_FragColor = vec4(c.rgb, 1.);
  #include <colorspace_fragment>
}`;

// ---------- paper sounds (Web Audio, synthesised; only after the learner has touched the page) ----------
function makeSound() {
  let ac = null,
    on = true,
    noise = null;
  const wake = () => {
    if (!ac) {
      try {
        ac = new AudioContext();
        const b = ac.createBuffer(1, ac.sampleRate, ac.sampleRate),
          d = b.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
        noise = b;
      } catch {
        /* Optional browser APIs may be unavailable. */
      }
    } else if (ac.state === 'suspended') ac.resume();
  };
  addEventListener('pointerdown', wake, { capture: true });
  const play = (dur, f, q, gain, delay = 0) => {
    if (!ac || !on || ac.state !== 'running') return;
    const t = ac.currentTime + delay,
      s = ac.createBufferSource(),
      bp = ac.createBiquadFilter(),
      g = ac.createGain();
    s.buffer = noise;
    s.playbackRate.value = 0.7 + Math.random() * 0.6;
    bp.type = 'bandpass';
    bp.frequency.value = f;
    bp.Q.value = q;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    s.connect(bp).connect(g).connect(ac.destination);
    s.start(t, Math.random() * 0.5);
    s.stop(t + dur + 0.05);
  };
  return {
    rise: (n = 4) => {
      for (let i = 0; i < Math.min(n, 6); i++)
        play(0.16, 2200 + Math.random() * 1500, 0.9, 0.07, 0.15 + i * 0.09);
    },
    tap: () => play(0.08, 3200, 1.4, 0.12),
    flip: () => {
      play(0.28, 1600, 0.7, 0.12);
      play(0.12, 3800, 1.2, 0.06, 0.2);
    },
    set: (v) => (on = v),
    get on() {
      return on;
    },
  };
}

// Without WebGL the book keeps its steps and pieces but draws no 3D picture.
// mount() then lays the pieces of each page out flat.
function makeRenderer() {
  try {
    return new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch {
    const nothing = () => {};
    return {
      flat: true,
      domElement: document.createElement('div'),
      shadowMap: {},
      getPixelRatio: () => 1,
      setPixelRatio: nothing,
      setSize: nothing,
      setRenderTarget: nothing,
      render: nothing,
    };
  }
}

// ---------- build a book ----------
function create({
  el = document.body,
  size = [80, 56],
  paper = '#efe6d0',
  cover = '#7a3b2e',
  light = 'day',
  pitch = 50,
  fov = 26,
  pieceScale = 1.3,
  sound = true,
  life = true,
  spine = true,
  ground,
} = {}) {
  const [GW, GD] = size,
    L = LIGHTS[light] || LIGHTS.day;
  paper = ground || paper;
  const renderer = makeRenderer();
  renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.style.cssText =
    'position:fixed;inset:0;width:100%;height:100%;display:block;touch-action:none';
  el.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(L.desk);
  const camera = new THREE.PerspectiveCamera(fov, 16 / 9, 1, 900);
  scene.add(new THREE.HemisphereLight(...L.hemi));
  const sun = new THREE.DirectionalLight(...L.sun);
  sun.position.set(L.at[0] * 70, L.at[1] * 70, L.at[2] * 70);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, {
    left: -GW * 0.75,
    right: GW * 0.75,
    top: GD * 0.85,
    bottom: -GD * 0.85,
    near: 1,
    far: 260,
  });
  sun.shadow.radius = 5;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  // the open book: desk, hard cover, page block, printed spread
  const desk = new THREE.Mesh(
    new THREE.PlaneGeometry(GW * 8, GD * 8),
    new THREE.MeshStandardMaterial({ color: L.desk, roughness: 1 }),
  );
  desk.rotation.x = -Math.PI / 2;
  desk.position.y = -1.3;
  desk.receiveShadow = true;
  scene.add(desk);
  const box = (w, h, d, mat, y) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.y = y;
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  box(
    GW + 2.6,
    0.45,
    GD + 2.2,
    new THREE.MeshStandardMaterial({ color: cover, roughness: 0.85 }),
    -1.07,
  );
  {
    const c = document.createElement('canvas');
    c.width = 8;
    c.height = 64;
    const x = c.getContext('2d');
    for (let i = 0; i < 64; i++) {
      x.fillStyle = i % 2 ? '#e9dfc6' : '#f7f0e0';
      x.fillRect(0, i, 8, 1);
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    const side = new THREE.MeshStandardMaterial({ map: t, roughness: 1 }),
      top = new THREE.MeshStandardMaterial({ color: paper, roughness: 1 });
    const m = new THREE.Mesh(new THREE.BoxGeometry(GW + 0.6, 0.82, GD + 0.4), [
      side,
      side,
      top,
      top,
      side,
      side,
    ]);
    m.position.y = -0.43;
    m.receiveShadow = true;
    m.castShadow = true;
    scene.add(m);
  }
  const GPX = Math.min(28, 4096 / Math.max(GW, GD)),
    gc = document.createElement('canvas');
  gc.width = Math.round(GW * GPX);
  gc.height = Math.round(GD * GPX);
  const gx = gc.getContext('2d');
  gx.fillStyle = paper;
  gx.fillRect(0, 0, gc.width, gc.height);
  const gtex = new THREE.CanvasTexture(gc);
  gtex.colorSpace = THREE.SRGBColorSpace;
  gtex.anisotropy = 8;
  const gmesh = new THREE.Mesh(
    new THREE.PlaneGeometry(GW, GD),
    new THREE.MeshStandardMaterial({ map: gtex, roughness: 1 }),
  );
  gmesh.rotation.x = -Math.PI / 2;
  gmesh.receiveShadow = true;
  scene.add(gmesh);
  const rc = document.createElement('canvas');
  rc.width = gc.width;
  rc.height = gc.height;
  const rx = rc.getContext('2d');
  const rtex = new THREE.CanvasTexture(rc);
  rtex.colorSpace = THREE.SRGBColorSpace;
  const rmesh = new THREE.Mesh(
    new THREE.PlaneGeometry(GW, GD),
    new THREE.MeshStandardMaterial({
      map: rtex,
      transparent: true,
      roughness: 1,
      depthWrite: false,
    }),
  );
  rmesh.rotation.x = -Math.PI / 2;
  rmesh.position.y = 0.03;
  rmesh.receiveShadow = true;
  scene.add(rmesh);
  const toG = (ctx) => {
    ctx.setTransform(GPX, 0, 0, GPX, gc.width / 2, gc.height / 2);
    return pen(ctx);
  }; // ground coords: x right, z toward the camera
  const finishGround = () => {
    gx.setTransform(1, 0, 0, 1, 0, 0);
    if (spine) {
      const g = gx.createLinearGradient(gc.width / 2 - GPX * 5, 0, gc.width / 2 + GPX * 5, 0);
      g.addColorStop(0, 'rgba(90,60,30,0)');
      g.addColorStop(0.45, 'rgba(90,60,30,.16)');
      g.addColorStop(0.5, 'rgba(90,60,30,.26)');
      g.addColorStop(0.55, 'rgba(90,60,30,.16)');
      g.addColorStop(1, 'rgba(90,60,30,0)');
      gx.fillStyle = g;
      gx.fillRect(gc.width / 2 - GPX * 5, 0, GPX * 10, gc.height);
    }
    fibers(gx, gc.width, gc.height, 3, 0.25);
    gtex.needsUpdate = true;
    need = 3;
  };

  const snd = sound ? makeSound() : { rise() {}, tap() {}, flip() {}, set() {}, on: false };
  const groups = {},
    hinges = [],
    up = new Set(),
    byId = {},
    pickables = [];
  let want = new Set(['base']),
    closed = false,
    dirty = true,
    need = 3,
    routeData = null,
    hovered = null,
    clock = 0;
  const tabMat = new THREE.MeshStandardMaterial({ color: '#e7dcc2', roughness: 1 });
  const book = {
    THREE,
    scene,
    camera,
    renderer,
    ART,
    pen,
    paint(fn) {
      gx.save();
      fn(toG(gx));
      gx.restore();
      finishGround();
      return book;
    },
    // a standing piece: group = which page it belongs to ('base' always stands); x,z = fold midpoint; yaw = facing (deg)
    add(
      group,
      art,
      {
        x = 0,
        z = 0,
        yaw = 0,
        scale = 1,
        lean = 0.03,
        order = null,
        id = null,
        note = null,
        label = null,
        sway = 0,
        glow = null,
        tab = true,
      } = {},
    ) {
      scale *= pieceScale;
      const seed = (hinges.length + 1) * 97,
        t = cardTexture(art, seed);
      const geo = new THREE.PlaneGeometry(t.w * scale, t.h * scale);
      geo.translate(0, (t.h / 2 - t.pad) * scale, 0);
      const mat = new THREE.MeshStandardMaterial({
        map: t.tex,
        alphaTest: 0.5,
        side: THREE.FrontSide,
        roughness: 0.92,
      });
      if (glow) {
        mat.emissive = new THREE.Color(glow);
        mat.emissiveIntensity = 0.35;
        mat.emissiveMap = t.tex;
      }
      const mesh = new THREE.Mesh(geo, mat),
        backM = new THREE.Mesh(
          geo,
          new THREE.MeshStandardMaterial({
            map: t.back,
            alphaTest: 0.5,
            side: THREE.BackSide,
            roughness: 1,
          }),
        );
      const depth = new THREE.MeshDepthMaterial({
        depthPacking: THREE.RGBADepthPacking,
        map: t.tex,
        alphaTest: 0.5,
      });
      for (const m of [mesh, backM]) {
        m.castShadow = true;
        m.receiveShadow = true;
        m.customDepthMaterial = depth;
      }
      const pivot = new THREE.Group();
      pivot.position.set(x, 0.02, z);
      pivot.rotation.y = (yaw * Math.PI) / 180;
      const hinge = new THREE.Group();
      hinge.add(mesh, backM);
      pivot.add(hinge);
      scene.add(pivot);
      if (tab) {
        const tw = Math.min(t.w * scale * 0.55, 3),
          tb = new THREE.Mesh(new THREE.PlaneGeometry(tw, 0.32 * scale), tabMat);
        tb.rotation.x = -Math.PI / 2;
        tb.position.set(0, 0.012, 0.16 * scale);
        tb.receiveShadow = true;
        pivot.add(tb);
      }
      const h = {
        kind: 'piece',
        id,
        note,
        label,
        hinge,
        pivot,
        mesh,
        mat,
        canvas: t.canvas,
        tw: t.w,
        th: t.h,
        pad: t.pad,
        group,
        cur: -Math.PI / 2,
        vel: 0,
        target: -Math.PI / 2,
        lean,
        delay: 0,
        order: order ?? z,
        sway,
        phase: seed % 7,
        lift: 0,
        kick: 0,
      };
      hinge.rotation.x = h.cur;
      mesh.userData.h = h;
      hinges.push(h);
      (groups[group] ||= []).push(h);
      if (id) byId[id] = h;
      if (id || note) pickables.push(mesh);
      return book;
    },
    // a lift-the-flap: a card lying flat over a printed secret; click (or STEPS open:[id]) folds it back
    flap(
      group,
      {
        id,
        x = 0,
        z = 0,
        w = 6,
        d = 4,
        yaw = 0,
        front = null,
        under = null,
        color = '#f3e7cc',
        label = 'Lift',
        note = null,
        title = null,
      } = {},
    ) {
      book.paint((p) => {
        const c = p.ctx;
        c.save();
        c.translate(x, z);
        c.rotate((-yaw * Math.PI) / 180);
        p.rect(-w / 2 - 0.1, -d / 2 - 0.1, w + 0.2, d + 0.2, 'rgba(90,60,30,.18)', 0.2);
        p.rect(-w / 2, -d / 2, w, d, '#fbf6ea', 0.15);
        c.translate(-w / 2, -d / 2);
        if (under) under(p, w, d);
        c.restore();
      });
      const art = {
        w,
        h: d,
        draw: (p) => {
          p.rect(0, 0, w, d, color, 0.15);
          if (front) front(p, w, d);
          if (label) {
            p.rect(w / 2 - 1.3, d - 0.85, 2.6, 0.6, 'rgba(255,250,240,.85)', 0.3);
            p.text(label + ' ↑', w / 2, d - 0.55, 0.32, '#8a4a2a');
          }
        },
      };
      const t = cardTexture(art, 31 + hinges.length),
        geo = new THREE.PlaneGeometry(t.w, t.h);
      geo.translate(0, -t.h / 2 + t.pad, 0);
      const mat = new THREE.MeshStandardMaterial({
          map: t.tex,
          alphaTest: 0.5,
          side: THREE.FrontSide,
          roughness: 0.95,
        }),
        mesh = new THREE.Mesh(geo, mat),
        backM = new THREE.Mesh(
          geo,
          new THREE.MeshStandardMaterial({ map: t.back, alphaTest: 0.5, side: THREE.BackSide }),
        );
      for (const m of [mesh, backM]) {
        m.castShadow = true;
        m.receiveShadow = true;
      }
      const pivot = new THREE.Group();
      pivot.position.set(x, 0.05, z);
      pivot.rotation.y = (yaw * Math.PI) / 180;
      const hinge = new THREE.Group();
      hinge.position.z = -d / 2;
      const inner = new THREE.Group();
      inner.rotation.x = -Math.PI / 2;
      inner.add(mesh, backM);
      hinge.add(inner);
      pivot.add(hinge);
      scene.add(pivot);
      const h = {
        kind: 'flap',
        id,
        note,
        label: title,
        group,
        hinge,
        mesh,
        mat,
        canvas: t.canvas,
        // Laid out flat there is nothing to lift, so the secret shows at once.
        flatCanvas:
          renderer.flat && under
            ? cardTexture({ w, h: d, draw: (p) => under(p.rect(0, 0, w, d, '#fbf6ea'), w, d) }, 1)
                .canvas
            : t.canvas,
        tw: t.w,
        th: t.h,
        pad: t.pad,
        cur: 0,
        vel: 0,
        target: 0,
        open: false,
        delay: 0,
        order: z,
        flipAxis: true,
        lift: 0,
        kick: 0,
      };
      mesh.userData.h = h;
      backM.userData.h = h;
      hinges.push(h);
      if (id) byId[id] = h;
      pickables.push(mesh, backM);
      return book;
    },
    // a piece that slides along a groove printed on the page: drag it, or set(id, t)
    slider(group, art, { id, path, at = 0, note = null, groove = true, ...o } = {}) {
      if (groove)
        book.paint((p) => {
          p.ctx.save();
          p.ctx.setLineDash([0.5, 0.45]);
          p.curve(path, 'rgba(90,60,30,.32)', 0.22);
          p.ctx.restore();
          const [ax, az] = path[0],
            [bx, bz] = path[path.length - 1];
          p.circle(ax, az, 0.45, 'rgba(90,60,30,.3)').circle(bx, bz, 0.45, 'rgba(90,60,30,.3)');
        });
      book.add(group, art, { ...o, id, note: note || '', x: path[0][0], z: path[0][1] });
      const h = byId[id];
      h.kind = 'slider';
      h.path = path;
      h.t = at;
      h.goalT = at;
      place(h);
      return book;
    },
    set(id, t) {
      const h = byId[id];
      if (h && h.kind === 'slider') {
        h.goalT = clamp(t, 0, 1);
        need = 3;
      }
      return book;
    },
    open(id, v = true) {
      const h = byId[id];
      if (h && h.kind === 'flap' && h.open !== v) {
        h.open = v;
        h.target = v ? -Math.PI * 0.93 : 0;
        snd.flip();
        need = 3;
      }
      return book;
    },
    piece: (id) => byId[id],
    pieces: (names) => hinges.filter((h) => names.includes(h.group)),
    poke(id) {
      const h = byId[id];
      if (h) {
        h.kick = 1;
        snd.tap();
        need = 3;
      }
      return h;
    },
    route(points, { color = '#b5432d', width = 0.32, dash = [0.9, 0.7] } = {}) {
      routeData = { points, color, width, dash };
      return book;
    },
    stops: {},
    goal: { at: [0, 0], dist: 50 },
    cam: { x: 0, z: 0, dist: 60 },
    user: { x: 0, z: 0, zoom: 1 },
    stop(id, at, dist = 34) {
      book.stops[id] = { at, dist };
      return book;
    },
    go(id, snap = false) {
      const s = book.stops[id] || Object.values(book.stops)[0];
      if (!s) return;
      book.goal = s;
      book.user = { x: 0, z: 0, zoom: 1 };
      if (snap) Object.assign(book.cam, { x: s.at[0], z: s.at[1], dist: D(s) });
      need = 3;
    },
    page(list, routeIndex = -1) {
      want = new Set(['base', ...list]);
      closed = false;
      dirty = true;
      drawRoute(routeIndex);
      need = 3;
    },
    toggle() {
      closed = !closed;
      dirty = true;
      need = 3;
      return closed;
    },
    zoom(f) {
      book.user.zoom = clamp(book.user.zoom * f, 0.4, 2);
      need = 3;
    },
    reset() {
      book.user = { x: 0, z: 0, zoom: 1 };
      need = 3;
    },
    sound: (v) => snd.set(v),
    onPick: null,
    onFrame: null,
    start,
  };
  // Fit both dimensions at the near edge of the tilted spread.
  const D = (s) => {
    if (s.dist !== 'fit') return s.dist;
    const angle = (pitch * Math.PI) / 180;
    const halfWidth = GW / 2 + 3 + Math.abs(s.at[0]);
    const halfDepth = GD / 2 + 3 + Math.abs(s.at[1]);
    const extent = Math.max(halfWidth / camera.aspect, halfDepth * Math.sin(angle));
    return halfDepth * Math.cos(angle) + extent / Math.tan((fov * Math.PI) / 360);
  };
  function place(h) {
    const P = h.path,
      segs = [];
    let total = 0;
    for (let i = 1; i < P.length; i++) {
      const l = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
      segs.push(l);
      total += l;
    }
    let d = h.t * total,
      i = 0;
    while (i < segs.length - 1 && d > segs[i]) d -= segs[i++];
    const k = segs[i] ? d / segs[i] : 0;
    h.pivot.position.x = P[i][0] + (P[i + 1][0] - P[i][0]) * k;
    h.pivot.position.z = P[i][1] + (P[i + 1][1] - P[i][1]) * k;
  }
  function nearestT(h, x, z) {
    const P = h.path;
    let best = 0,
      bd = 1e9,
      acc = 0,
      total = 0;
    const L2 = [];
    for (let i = 1; i < P.length; i++) {
      L2.push(Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
      total += L2[i - 1];
    }
    for (let i = 1; i < P.length; i++) {
      const [ax, az] = P[i - 1],
        [bx, bz] = P[i],
        vx = bx - ax,
        vz = bz - az,
        l2 = vx * vx + vz * vz || 1,
        k = clamp(((x - ax) * vx + (z - az) * vz) / l2, 0, 1),
        px = ax + vx * k,
        pz = az + vz * k,
        dd = Math.hypot(x - px, z - pz);
      if (dd < bd) {
        bd = dd;
        best = (acc + L2[i - 1] * k) / total;
      }
      acc += L2[i - 1];
    }
    return best;
  }
  function drawRoute(n) {
    rx.setTransform(1, 0, 0, 1, 0, 0);
    rx.clearRect(0, 0, rc.width, rc.height);
    rtex.needsUpdate = true;
    if (!routeData || n < 1) return;
    const p = toG(rx),
      pts = routeData.points.slice(0, n + 1);
    p.line(pts, routeData.color, routeData.width, routeData.dash);
    const [ax, az] = pts[pts.length - 2],
      [bx, bz] = pts[pts.length - 1],
      ang = Math.atan2(bz - az, bx - ax),
      L0 = 0.9;
    p.poly(
      [
        [bx, bz],
        [bx - Math.cos(ang - 0.45) * L0, bz - Math.sin(ang - 0.45) * L0],
        [bx - Math.cos(ang + 0.45) * L0, bz - Math.sin(ang + 0.45) * L0],
      ],
      routeData.color,
    );
    rx.setTransform(1, 0, 0, 1, 0, 0);
  }
  function applyGroups() {
    dirty = false;
    const target = closed ? new Set() : want;
    let lowered = 0,
      raised = 0;
    for (const g of [...up])
      if (!target.has(g) && groups[g]) {
        up.delete(g);
        lowered = 1;
        groups[g]
          .slice()
          .sort((a, b) => b.order - a.order)
          .forEach((h, i) => {
            h.target = -Math.PI / 2;
            h.delay = i * 0.03;
          });
      }
    for (const g of target)
      if (!up.has(g) && groups[g]) {
        up.add(g);
        groups[g]
          .slice()
          .sort((a, b) => a.order - b.order)
          .forEach((h, i) => {
            h.target = -h.lean;
            h.delay = (lowered ? 0.6 : 0.15) + i * 0.07;
            raised++;
          });
      }
    for (const h of hinges)
      if (h.kind === 'flap' && h.open && (closed || !target.has(h.group))) {
        h.open = false;
        h.target = 0;
      }
    if (raised) snd.rise(raised);
  }
  // picking: ray → card, then check the printed pixel is not transparent
  const ray = new THREE.Raycaster(),
    ndc = new THREE.Vector2(),
    plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
    hit = new THREE.Vector3();
  function pickAt(cx, cy) {
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    for (const it of ray.intersectObjects(pickables, false)) {
      const h = it.object.userData.h;
      if (h.kind !== 'flap' && h.cur < -1.2) continue;
      const u = it.uv;
      if (!u) continue;
      const px = Math.floor(u.x * h.canvas.width),
        py = Math.floor((1 - u.y) * h.canvas.height);
      try {
        if (h.canvas.getContext('2d').getImageData(px, py, 1, 1).data[3] < 128) continue;
      } catch {
        /* Optional browser APIs may be unavailable. */
      }
      return h;
    }
    return null;
  }
  function groundAt(cx, cy) {
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    return ray.ray.intersectPlane(plane, hit) ? hit : null;
  }
  function setHover(h) {
    if (hovered === h) return;
    if (hovered && !hovered.mat.emissiveMap) {
      hovered.mat.emissive.set(0);
      hovered.mat.emissiveIntensity = 1;
    }
    hovered = h;
    if (h && !h.mat.emissiveMap) {
      h.mat.emissive.set('#3a2a12');
      h.mat.emissiveIntensity = 0.5;
    }
    renderer.domElement.style.cursor = h ? 'pointer' : 'grab';
    need = 3;
  }
  function fire(h, e) {
    if (h.kind === 'flap') book.open(h.id, !h.open);
    else {
      h.kick = 1;
      snd.tap();
    }
    const info = {
      id: h.id,
      note: h.note,
      kind: h.kind,
      open: h.open,
      t: h.t,
      x: e && e.clientX,
      y: e && e.clientY,
    };
    try {
      if (book.onPick) book.onPick(info);
    } catch (err) {
      console.error(err);
    }
    dispatchEvent(new CustomEvent('popbook-pick', { detail: info }));
    need = 3;
  }
  // pan by dragging the page, wheel / pinch to zoom, click a piece, drag a slider
  {
    const c = renderer.domElement,
      pts = new Map();
    let pinch = 0,
      down = null,
      slide = null;
    c.style.cursor = 'grab';
    c.addEventListener('pointerdown', (e) => {
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      c.setPointerCapture?.(e.pointerId);
      down = [e.clientX, e.clientY, performance.now()];
      const h = pickAt(e.clientX, e.clientY);
      slide = h && h.kind === 'slider' ? h : null;
      if (!slide) c.style.cursor = 'grabbing';
    });
    c.addEventListener('pointermove', (e) => {
      const p = pts.get(e.pointerId);
      if (!p) {
        setHover(pickAt(e.clientX, e.clientY));
        return;
      }
      if (slide) {
        const g = groundAt(e.clientX, e.clientY);
        if (g) {
          slide.goalT = nearestT(slide, g.x, g.z);
          need = 3;
        }
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        return;
      }
      if (pts.size === 1) {
        const k = book.cam.dist * 0.0009 * (720 / innerHeight);
        book.user.x -= (e.clientX - p[0]) * k;
        book.user.z -= (e.clientY - p[1]) * k * 1.3;
        need = 3;
      }
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size === 2) {
        const [a, b] = [...pts.values()],
          d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) book.zoom(pinch / d);
        pinch = d;
      }
    });
    const upf = (e) => {
      pts.delete(e.pointerId);
      pinch = 0;
      if (!pts.size) c.style.cursor = hovered ? 'pointer' : 'grab';
      if (
        down &&
        Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 6 &&
        performance.now() - down[2] < 600
      ) {
        const h = pickAt(e.clientX, e.clientY);
        if (h) fire(h, e);
      } else if (slide) fire(slide, e);
      down = null;
      slide = null;
    };
    c.addEventListener('pointerup', upf);
    c.addEventListener('pointercancel', upf);
    c.addEventListener('pointerleave', () => setHover(null));
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        book.zoom(Math.exp(clamp(e.deltaY, -120, 120) * 0.0022));
      },
      { passive: false },
    );
  }
  // tilt-shift post pass
  const rt = new THREE.WebGLRenderTarget(16, 16, { samples: 4, type: THREE.HalfFloatType });
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  const post = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: rt.texture },
      res: { value: new THREE.Vector2(16, 16) },
      grade: { value: new THREE.Vector3(...L.grade) },
      focusY: { value: 0.46 },
      band: { value: 0.12 },
      maxBlur: { value: 9 },
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), post),
    pscene = new THREE.Scene(),
    pcam = new THREE.Camera();
  pscene.add(quad);
  function resize() {
    const w = innerWidth,
      h = innerHeight,
      pr = renderer.getPixelRatio();
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.far = Math.max(900, 2 * D({ dist: 'fit', at: [0, 0] }) + GD);
    // Keep the spread above the bottom card in tall viewports. A camera
    // offset also keeps raycasting aligned with the visible paper pieces.
    const offset = h > w ? 0.2 : 0;
    post.uniforms.focusY.value = 0.46 + offset;
    if (offset) camera.setViewOffset(w, h, 0, h * offset, w, h);
    else camera.clearViewOffset();
    rt.setSize(w * pr, h * pr);
    post.uniforms.res.value.set(w * pr, h * pr);
    post.uniforms.maxBlur.value = 9 * pr;
    need = 3;
  }
  addEventListener('resize', resize);
  let last = 0,
    t0 = 0,
    lastDraw = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const real = Math.min(0.25, (now - (last || now)) / 1000),
      dt = Math.min(0.05, real);
    last = now;
    clock += dt;
    if (dirty && now - t0 > 300) applyGroups();
    let moving = false,
      alive = false;
    for (const h of hinges) {
      if (h.delay > 0) {
        h.delay -= real;
        moving = true;
        continue;
      }
      const acc = (h.target - h.cur) * 70 - h.vel * 10;
      h.vel += acc * dt;
      h.cur += h.vel * dt;
      if (Math.abs(h.target - h.cur) > 1e-3 || Math.abs(h.vel) > 1e-3) moving = true;
      else {
        h.cur = h.target;
        h.vel = 0;
      }
      let extra = 0;
      if (h.kick > 0.002) {
        h.kick *= Math.exp(-dt * 3.2);
        extra += Math.sin(clock * 22) * 0.12 * h.kick;
        moving = true;
      } else h.kick = 0;
      const lt = hovered === h ? 1 : 0;
      if (Math.abs(h.lift - lt) > 0.01) {
        h.lift += (lt - h.lift) * Math.min(1, dt * 10);
        moving = true;
      }
      if (life && h.sway && h.cur > -1.2) {
        extra += Math.sin(clock * 1.3 + h.phase) * 0.035 * h.sway;
        alive = true;
      }
      if (h.kind === 'flap') h.hinge.rotation.x = h.cur;
      else {
        h.hinge.rotation.x = h.cur + extra - h.lift * 0.08;
        h.pivot.position.y = 0.02 + h.lift * 0.12;
      }
      if (h.kind === 'slider' && Math.abs(h.goalT - h.t) > 1e-4) {
        h.t += (h.goalT - h.t) * Math.min(1, dt * 12);
        place(h);
        moving = true;
      }
    }
    const g = book.goal,
      u = book.user,
      c = book.cam,
      k = 1 - Math.exp(-dt * 2.6);
    const tx = clamp(g.at[0] + u.x, -GW / 2, GW / 2),
      tz = clamp(g.at[1] + u.z, -GD / 2, GD / 2),
      td = D(g) * u.zoom;
    c.x += (tx - c.x) * k;
    c.z += (tz - c.z) * k;
    c.dist += (td - c.dist) * k;
    if (Math.abs(tx - c.x) + Math.abs(tz - c.z) + Math.abs(td - c.dist) > 0.01) moving = true;
    if (!moving && !alive && need <= 0) return;
    if (!moving && !alive) need--;
    else need = 3;
    if (!moving && alive && now - lastDraw < 33) return;
    lastDraw = now;
    const pr = (pitch * Math.PI) / 180;
    camera.position.set(c.x, Math.sin(pr) * c.dist, c.z + Math.cos(pr) * c.dist);
    camera.lookAt(c.x, 0, c.z);
    post.uniforms.band.value = 0.1 + clamp((60 - c.dist) / 40, 0, 1) * 0.1;
    book.onFrame?.(dt);
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(pscene, pcam);
  }
  function start() {
    resize();
    const s = Object.values(book.stops)[0];
    if (s && !book._started) Object.assign(book.cam, { x: s.at[0], z: s.at[1], dist: D(s) * 1.25 });
    book._started = true;
    t0 = performance.now();
    finishGround();
    requestAnimationFrame(frame);
    return book;
  }
  return book;
}
export { create, ART };

// Controls and styling are shared by every standalone book iframe.
const styles = `
:root {
  --ink: #33241a;
  --paper: #f4ead2;
  --paper2: #eadfc2;
  --red: #b5432d;
  --ochre: #a8673a;
  --desk: #b9a88a;
  --serif: 'Songti SC', 'STSong', 'Noto Serif SC', 'Source Han Serif SC', 'SimSun', serif;
}
html,
body {
  margin: 0;
  height: 100%;
  overflow: hidden;
  background: var(--desk);
  color: var(--ink);
  font-family: var(--serif);
}
button {
  font: inherit;
  color: inherit;
  cursor: pointer;
}
.pp {
  position: fixed;
  z-index: 3;
  background: var(--paper);
  border-radius: 3px;
  box-shadow:
    0 1px 0 #fff8e6 inset,
    0 2px 0 #c9b98f,
    0 6px 14px rgba(60, 35, 15, 0.3);
}
#title {
  left: 18px;
  top: 16px;
  padding: 9px 14px 10px;
  transform: rotate(-1.2deg);
}
#title b {
  display: block;
  font-size: 20px;
  letter-spacing: 0.08em;
}
#title span {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: #6b5440;
  letter-spacing: 0.04em;
}
#loading {
  position: fixed;
  z-index: 2;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 16px;
  letter-spacing: 0.2em;
  color: #f4ead2;
  pointer-events: none;
  transition: opacity 0.6s;
}
#loading.done {
  opacity: 0;
}
#flat {
  position: fixed;
  z-index: 2;
  inset: 0;
  padding: 90px 24px 24px 472px;
  overflow-y: auto;
  background: var(--desk);
}
#flat p {
  margin: 0 0 16px;
  font-size: 14px;
}
#flat div {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 18px;
}
#flat button {
  padding: 0;
  color: var(--ink);
  background: none;
  border: 0;
  font-size: 14px;
}
#flat canvas {
  display: block;
  max-width: 150px;
  max-height: 150px;
  margin: 0 auto 6px;
}
#card {
  left: 18px;
  bottom: 18px;
  width: 430px;
  max-width: calc(100vw - 36px);
  max-height: calc(100vh - 110px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 14px 18px 14px 20px;
}
#card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 5px;
  background: var(--red);
  border-radius: 3px 0 0 3px;
}
#where {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  color: #6b5440;
  letter-spacing: 0.05em;
}
#min {
  margin-left: 10px;
  padding: 2px 9px 3px;
  background: var(--paper2);
  border: 0;
  border-radius: 3px;
  font-size: 12.5px;
  box-shadow: 0 2px 0 #c2b189;
  white-space: nowrap;
}
#card.min {
  width: 330px;
}
#card.min > :not(#where):not(#sum):not(#nav) {
  display: none;
}
#card.min #sum {
  font-size: 16px;
  margin: 4px 0 0;
}
#sum {
  margin: 5px 0 7px;
  font-size: 23px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--red);
  line-height: 1.3;
}
#body {
  margin: 0;
  font-size: 14.5px;
  line-height: 1.78;
}
#find {
  margin: 10px 0 0;
  padding: 8px 11px 9px;
  border: 1.5px dashed #c9b98f;
  border-radius: 3px;
  font-size: 13.5px;
  line-height: 1.6;
}
#find:empty {
  display: none;
}
#find i {
  display: inline-block;
  min-width: 1.2em;
  margin: 4px 6px 0 0;
  padding: 1px 8px;
  border-radius: 10px;
  background: #efe3c4;
  font-style: normal;
  color: #a08a66;
}
#find i.got {
  background: #dfe8cf;
  color: #3f5f2c;
}
#quiz {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 10px 0 0;
}
#quiz:empty {
  display: none;
}
#quiz button {
  padding: 6px 12px 7px;
  background: #fffaea;
  border: 1.5px solid #c9b98f;
  border-radius: 3px;
  font-size: 14px;
}
#quiz button.right {
  background: #dfe8cf;
  border-color: #6f8f5c;
}
#quiz button.wrong {
  background: #f1d9cf;
  border-color: var(--red);
}
#reveal {
  margin: 9px 0 0;
  font-size: 14px;
  line-height: 1.75;
}
#reveal:empty {
  display: none;
}
#keep {
  margin: 10px 0 0;
  padding: 8px 11px 9px;
  background: #efe3c4;
  border-radius: 3px;
  font-size: 13.5px;
  line-height: 1.65;
}
#keep:empty {
  display: none;
}
#keep::before {
  content: attr(data-label);
  font-weight: 700;
  color: var(--red);
  letter-spacing: 0.08em;
}
#hook {
  margin: 10px 0 0;
  font-size: 13.5px;
  line-height: 1.65;
  color: #6b5440;
}
#hook:empty {
  display: none;
}
#nav {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 12px 0 0;
}
#nav button {
  padding: 8px 14px 9px;
  border: 0;
  border-radius: 3px;
  font-size: 14.5px;
  letter-spacing: 0.05em;
  box-shadow:
    0 2px 0 #c2b189,
    0 4px 9px rgba(90, 50, 20, 0.2);
  background: var(--paper2);
  white-space: nowrap;
}
#nav button:disabled {
  opacity: 0.4;
  cursor: default;
}
#next {
  margin-left: auto;
  background: var(--red) !important;
  color: #fbf3de;
  box-shadow:
    0 2px 0 #7e2c1c,
    0 4px 9px rgba(90, 50, 20, 0.3) !important;
}
#dots {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}
#dots i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #d8c9a3;
}
#dots i.on {
  background: var(--red);
}
#dots i.past {
  background: var(--ochre);
}
#tools {
  right: 18px;
  bottom: 18px;
  display: flex;
  gap: 6px;
  padding: 6px;
}
#tools button {
  min-width: 38px;
  height: 38px;
  padding: 0 10px;
  background: var(--paper2);
  border: 0;
  border-radius: 3px;
  font-size: 15px;
  box-shadow: 0 2px 0 #c2b189;
}
#note {
  position: fixed;
  z-index: 4;
  max-width: 260px;
  padding: 9px 13px 10px;
  font-size: 14px;
  line-height: 1.65;
  pointer-events: none;
  opacity: 0;
  transform: translateY(6px) rotate(-1deg);
  transition:
    opacity 0.25s,
    transform 0.25s;
}
#note.on {
  opacity: 1;
  transform: translateY(0) rotate(-1deg);
}
#note b {
  display: block;
  color: var(--red);
  font-size: 15px;
}
#hint {
  right: 18px;
  top: 16px;
  padding: 7px 12px 8px;
  font-size: 13px;
  color: #6b5440;
  transform: rotate(1deg);
}
#quiz .selected {
  outline: 2px solid currentColor;
  font-weight: bold;
}
@media (max-width: 780px), (orientation: portrait) {
  #hint { display: none; }
  #flat { padding: 90px 14px calc(36vh + 90px); }
  #flat canvas { max-width: 96px; max-height: 96px; }
  #title { left: 12px; top: 12px; max-width: calc(100vw - 52px); }
  #tools { right: 12px; bottom: 10px; }
  #card { left: 12px; bottom: 72px; max-width: calc(100vw - 24px); max-height: min(36vh, calc(100vh - 155px)); }
  #card.min { max-height: calc(100vh - 155px); }
  #nav {
    position: sticky;
    bottom: -14px;
    padding: 8px 0 14px;
    margin-bottom: -14px;
    background: var(--paper);
    gap: 5px;
  }
  #nav button { padding: 7px 10px; }
}
@media (orientation: portrait) {
  #card { max-height: min(40vh, calc(100vh - 155px)); }
  #flat { padding-bottom: calc(40vh + 90px); }
}
`;
const controls = `
<div id="title" class="pp"><b></b><span></span></div>
<div id="hint" class="pp"></div>
<div id="loading"></div>
<div id="note" class="pp"></div>
<div id="tools" class="pp">
  <button id="fold">Close</button><button id="zin">＋</button><button id="zout">－</button
  ><button id="zreset">Reset</button><button id="snd" aria-label="Sound">♪</button>
</div>
<section id="card" class="pp" aria-live="polite">
  <div id="where">
    <span id="place"></span><span><span id="count"></span><button id="min">Hide</button></span>
  </div>
  <div id="sum"></div>
  <p id="body"></p>
  <div id="find"></div>
  <p id="hook"></p>
  <div id="quiz"></div>
  <p id="reveal"></p>
  <p id="keep"></p>
  <div id="nav">
    <button id="prev">Back</button><span id="dots"></span><button id="next">Next</button>
  </div>
</section>`;

/** Attach one book to its page. Only fixed markup is parsed as HTML. */
export function mount(book, STEPS, { title = document.title, subtitle = '', labels = {} } = {}) {
  const copy = {
    hint: 'Drag to explore · Tap a piece',
    loading: 'Cutting paper…',
    close: 'Close',
    open: 'Open',
    reset: 'Reset',
    sound: 'Sound',
    hide: 'Hide',
    show: 'Show',
    back: 'Back',
    next: 'Next',
    restart: 'Restart',
    saved: 'Saved.',
    note: 'Note',
    flat: 'This browser cannot show the 3D book. Its pieces are laid out flat here.',
    ...labels,
  };
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.appendChild(sheet);
  document.body.insertAdjacentHTML('beforeend', controls);
  const $ = (id) => document.getElementById(id);
  $('title').querySelector('b').textContent = title;
  $('title').querySelector('span').textContent = subtitle;
  $('hint').textContent = copy.hint;
  $('loading').textContent = copy.loading;
  $('fold').textContent = copy.close;
  $('zreset').textContent = copy.reset;
  $('snd').setAttribute('aria-label', copy.sound);
  $('min').textContent = copy.hide;
  $('prev').textContent = copy.back;
  $('keep').dataset.label = copy.note + ' ';

  let flat = null;
  if (book.renderer?.flat) {
    flat = document.createElement('div');
    const text = document.createElement('p');
    text.textContent = copy.flat;
    flat.id = 'flat';
    flat.append(text, document.createElement('div'));
    document.body.appendChild(flat);
    $('hint').remove();
    $('tools').style.display = 'none';
  }

  let at = 0,
    reached = 0,
    guess = null,
    noteT = 0;
  const solved = new Set(),
    answers = new Map(),
    found = new Set();
  $('dots').innerHTML = STEPS.map(() => '<i></i>').join('');
  function showNote(info) {
    const n = $('note');
    if (!info.note) {
      n.classList.remove('on');
      return;
    }
    n.innerHTML = '';
    if (info.label) {
      const b = document.createElement('b');
      b.textContent = info.label;
      n.appendChild(b);
    }
    n.appendChild(document.createTextNode(info.note));
    const x = info.x ?? innerWidth * 0.6,
      y = info.y ?? innerHeight * 0.4;
    n.style.left = Math.min(innerWidth - 280, Math.max(12, x + 14)) + 'px';
    n.style.top = Math.min(innerHeight - 140, Math.max(70, y - 90)) + 'px';
    n.classList.add('on');
    clearTimeout(noteT);
    noteT = setTimeout(() => n.classList.remove('on'), 5200);
  }
  function renderFind() {
    const s = STEPS[at],
      f = $('find');
    f.innerHTML = '';
    if (!s.find) return;
    const all = s.find.ids.every((id) => found.has(id)) || solved.has(at);
    f.appendChild(document.createTextNode(all && s.find.done ? s.find.done : s.find.q));
    const row = document.createElement('div');
    s.find.ids.forEach((id, i) => {
      const c = document.createElement('i');
      const got = found.has(id) || solved.has(at);
      c.textContent = got ? s.find.names?.[i] || '✓' : '?';
      if (got) c.className = 'got';
      row.appendChild(c);
    });
    f.appendChild(row);
  }
  function recap(s) {
    const prediction = s.answer && guess !== null ? s.answer[guess] : '';
    return (prediction || '') + (s.reveal || '');
  }
  function renderFlat(s) {
    const row = flat.lastElementChild;
    row.innerHTML = '';
    // Pieces that say something come first. Of those on every page, only they are shown.
    const tells = (p) => p.id || p.note;
    const own = book.pieces(s.show || []);
    for (const p of [
      ...own.filter(tells),
      ...book.pieces(['base']).filter(tells),
      ...own.filter((p) => !tells(p)),
    ]) {
      const card = document.createElement(tells(p) ? 'button' : 'span');
      card.append(p.flatCanvas || p.canvas, p.label || '');
      if (tells(p))
        card.addEventListener('click', (e) =>
          book.onPick({ id: p.id, note: p.note, x: e.clientX, y: e.clientY }),
        );
      row.appendChild(card);
    }
  }
  function render(turned = true) {
    const s = STEPS[at];
    if (flat) renderFlat(s);
    reached = Math.max(reached, at);
    $('place').textContent = s.place || '';
    $('count').textContent = `${at + 1} / ${STEPS.length}`;
    $('sum').textContent = s.sum || '';
    $('body').textContent = s.body || '';
    $('keep').textContent = s.keep || '';
    $('hook').textContent = s.hook || '';
    // A recap of an earlier prediction can accompany a new question.
    // A standalone quiz must not display its explanation before an answer.
    let reveal = !s.quiz || s.answer ? recap(s) : '';
    const q = $('quiz');
    q.innerHTML = '';
    if (s.quiz) {
      $('hook').textContent =
        s.quiz.q + (s.quiz.guess && guess !== null && s.hook ? ' ' + s.hook : '');
      s.quiz.opts.forEach((o, i) => {
        const b = document.createElement('button');
        b.textContent = o;
        b.addEventListener('click', () => pick(i));
        q.appendChild(b);
      });
      if (s.quiz.guess && guess !== null) q.children[guess].classList.add('selected');
      if (!s.quiz.guess && solved.has(at)) reveal = quizFeedback(s, q);
    }
    $('reveal').textContent = reveal;
    renderFind();
    [...$('dots').children].forEach((d, i) => {
      d.className = i === at ? 'on' : i <= reached ? 'past' : '';
    });
    $('prev').disabled = at === 0;
    $('next').textContent = at === STEPS.length - 1 ? copy.restart : copy.next;
    $('card').scrollTop = 0;
    book.page(s.show || [], s.route ?? at);
    book.go(s.stop);
    $('fold').textContent = copy.close;
    if (turned)
      setTimeout(() => {
        if (STEPS[at] !== s) return;
        (s.open || []).forEach((id) => book.open(id, true));
        Object.entries(s.set || {}).forEach(([id, t]) => book.set(id, t));
      }, 900);
  }
  function quizFeedback(s, q) {
    const choice = answers.get(at);
    const { right, yes, no } = s.quiz;
    [...q.children].forEach((button, index) => {
      button.classList.toggle('right', index === right);
      button.classList.toggle('wrong', index === choice && index !== right);
    });
    // A narrated reveal without a learner answer should not imply success.
    const feedback =
      choice === undefined
        ? (s.quiz.explanation ?? yes.replace(/^Correct[.!]\s*/i, ''))
        : choice === right
          ? yes
          : no;
    return [feedback + (s.after || ''), recap(s)].filter(Boolean).join(' ');
  }
  function pick(i) {
    const s = STEPS[at],
      q = $('quiz');
    if (s.quiz.guess) {
      guess = i;
      [...q.children].forEach((b, k) => b.classList.toggle('selected', k === i));
      $('hook').textContent = s.quiz.q + ' ' + copy.saved + ' ' + (s.hook || '');
      return;
    }
    solved.add(at);
    answers.set(at, i);
    $('reveal').textContent = quizFeedback(s, q);
  }
  book.onPick = (info) => {
    const p = book.piece(info.id) || {};
    showNote({ ...info, label: p.label });
    const s = STEPS[at];
    if (s.find && s.find.ids.includes(info.id) && !found.has(info.id)) {
      found.add(info.id);
      renderFind();
    }
  };
  const move = (d) => {
    at = d > 0 && at === STEPS.length - 1 ? 0 : Math.max(0, Math.min(STEPS.length - 1, at + d));
    $('note').classList.remove('on');
    render();
  };
  $('min').addEventListener('click', () => {
    const m = $('card').classList.toggle('min');
    $('min').textContent = m ? copy.show : copy.hide;
  });
  $('fold').addEventListener('click', () => {
    $('fold').textContent = book.toggle() ? copy.open : copy.close;
  });
  $('snd').addEventListener('click', () => {
    const on = $('snd').classList.toggle('off');
    book.sound(!on);
    $('snd').style.opacity = on ? 0.45 : 1;
  });
  $('zin').addEventListener('click', () => book.zoom(0.78));
  $('zout').addEventListener('click', () => book.zoom(1.28));
  $('zreset').addEventListener('click', () => book.reset());
  $('next').addEventListener('click', () => move(1));
  $('prev').addEventListener('click', () => move(-1));
  addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') move(1);
    else if (e.key === 'ArrowLeft') move(-1);
  });
  // narration drives the book: SET_WIDGET_STATE {page: k (from 0), solve: true, open: [flapId], pick: pieceId, set: {sliderId: 0..1}}
  addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const d = e.data || {};
    if (d.type === 'SET_WIDGET_STATE') {
      const st = d.state || {};
      let turned = false;
      if (Number.isInteger(st.page) && st.page !== at) {
        at = Math.max(0, Math.min(STEPS.length - 1, st.page));
        turned = true;
        $('note').classList.remove('on');
      }
      if (st.solve) solved.add(at);
      if ($('card').classList.contains('min')) $('min').click();
      render(turned);
      const page = at;
      setTimeout(
        () => {
          if (at !== page) return;
          (st.open || []).forEach((id) => book.open(id, true));
          Object.entries(st.set || {}).forEach(([id, t]) => book.set(id, t));
          if (st.pick) {
            const p = book.poke(st.pick);
            if (p) showNote({ id: st.pick, note: p.note, label: p.label });
          }
        },
        turned ? 1000 : 0,
      );
    }
    if (d.type === 'HIGHLIGHT_ELEMENT' && d.target) {
      const el = document.querySelector(d.target);
      if (el) {
        el.style.outline = '3px solid var(--red)';
        setTimeout(() => (el.style.outline = ''), 2400);
      }
    }
  });
  book.start();
  render();
  $('loading').classList.add('done');
}
