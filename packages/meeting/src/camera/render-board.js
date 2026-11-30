// Nexus meeting canvas v2: an AI-native video feed rendered on a 1280x720 canvas.
// State kinds: points | table | bar | line | pie | gantt | grid | scene. Everything shown
// comes from the state; the renderer never invents data. Animations key off state.revision.
(() => {
  const W = 1280,
    H = 720;
  const STATUS_LABEL_SIZE = 56;
  const C = {
    bg: '#060912',
    ink: '#eef2ff',
    sub: '#9aa6c4',
    faint: '#5d6787',
    line: 'rgba(255,255,255,0.07)',
    card: 'rgba(255,255,255,0.045)',
    cardEdge: 'rgba(255,255,255,0.09)',
    violet: '#8b5cf6',
    cyan: '#22d3ee',
    teal: '#2dd4bf',
    amber: '#f5b54a',
    rose: '#f87171',
    emerald: '#34d399',
    slate: '#64748b',
  };
  const series = ['#8b5cf6', '#22d3ee', '#34d399', '#f5b54a', '#f472b6', '#60a5fa', '#a3e635', '#fb923c'];
  const FONT = '"Noto Sans CJK SC","Noto Sans SC","PingFang SC","WenQuanYi Micro Hei","Microsoft YaHei",sans-serif';
  const safe = (v) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ');
  const font = (ctx, size, weight = 400) => {
    ctx.font = `${weight} ${size}px ${FONT}`;
  };
  const num = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return safe(v);
    return Math.abs(n) >= 1e4
      ? n.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
      : Number(n.toPrecision(6)).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  };
  const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.pow(1 - t, 3));
  // Animations restart only when the visible content changes (not on every state revision),
  // and progressively added points animate individually: no flicker.
  let contentKey = null,
    revAt = 0,
    itemSeen = new Map();
  const since = (time) => Math.max(0, time - revAt);
  const appear = (time, delay = 0, dur = 420) => ease((since(time) - delay) / dur);
  const keyOf = (s) =>
    JSON.stringify([
      s.kind,
      s.title,
      s.columns,
      s.rows,
      s.data,
      s.tasks,
      s.panels,
      s.xs,
      s.values,
      (s.kind || 'points') === 'points' ? null : s.points,
    ]);
  const itemAppear = (text, time) => {
    if (!itemSeen.has(text)) itemSeen.set(text, time);
    return ease((time - itemSeen.get(text)) / 420);
  };

  function wrap(ctx, value, width) {
    const out = [];
    let line = '';
    for (const ch of safe(value)) {
      if (line && ctx.measureText(line + ch).width > width) {
        out.push(line);
        line = ch.trim() ? ch : '';
      } else line += ch;
    }
    if (line) out.push(line);
    return out;
  }
  function clampLines(ctx, value, width, max) {
    const lines = wrap(ctx, value, width);
    if (lines.length <= max) return lines;
    const kept = lines.slice(0, max);
    let last = kept[max - 1];
    while (last && ctx.measureText(last + '…').width > width) last = last.slice(0, -1);
    kept[max - 1] = last + '…';
    return kept;
  }
  function fitSize(ctx, value, width, size, min = 14, weight = 400) {
    while (size > min) {
      font(ctx, size, weight);
      if (ctx.measureText(safe(value)).width <= width) break;
      size--;
    }
    return size;
  }
  function label(ctx, value, x, y, width, size = 20, weight = 400, color = C.ink, align = 'left') {
    const s = fitSize(ctx, value, width, size, 12, weight);
    font(ctx, s, weight);
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(safe(value), x, y);
    ctx.textAlign = 'left';
  }
  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, Math.max(0, h), r);
  }
  function card(ctx, x, y, w, h, r = 20, alpha = 1) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    rr(ctx, x, y, w, h, r);
    ctx.fillStyle = C.card;
    ctx.fill();
    ctx.strokeStyle = C.cardEdge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  function grad(ctx, x0, y0, x1, y1, a = C.violet, b = C.cyan) {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, a);
    g.addColorStop(1, b);
    return g;
  }

  // Background is rendered once and never moves: the meeting encoder has a bitrate cap, and any
  // full-frame motion (drifting blobs, fine dot texture) makes it blur the whole picture, text included.
  let bgCanvas = null;
  function background(ctx) {
    if (!bgCanvas) {
      bgCanvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
      const b = bgCanvas.getContext('2d');
      b.fillStyle = C.bg;
      b.fillRect(0, 0, W, H);
      const t = 0;
      const blobs = [
        [220 + 60 * Math.sin(t * 0.13), 140 + 40 * Math.cos(t * 0.11), 520, 'rgba(139,92,246,0.20)'],
        [1080 + 50 * Math.cos(t * 0.09), 620 + 30 * Math.sin(t * 0.12), 560, 'rgba(34,211,238,0.13)'],
        [760 + 80 * Math.sin(t * 0.07), 260, 420, 'rgba(52,211,153,0.06)'],
      ];
      for (const [x, y, r, c] of blobs) {
        const g = b.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, c);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        b.fillStyle = g;
        b.fillRect(0, 0, W, H);
      }
    }
    ctx.drawImage(bgCanvas, 0, 0);
  }

  // Nexus orb, matching the M2 decoding app's 驻波弦 · 柔拨 (林知远 10-27): five fine strings across a deep-blue
  // glass sphere, each in its own standing wave and fading out at both ends; every 5 s they are plucked softly
  // (0.55 s up, 2.2 s down, one string after another). Phase shows only as a soft halo around it.
  const STRING = ['255,255,255', '140,220,255', '120,160,255', '190,160,255', '110,240,240'];
  const smooth = (p) => (p < 0 ? 0 : p > 1 ? 1 : p * p * (3 - 2 * p));
  const pluck = (T, k) => {
    const p = (((T - k * 0.12) % 5) + 5) % 5,
      rise = 0.55,
      fall = 2.2;
    return 0.9 * (p < rise ? smooth(p / rise) : p < rise + fall ? 1 - smooth((p - rise) / fall) : 0);
  };
  function stroke(ctx, pts, col, al, w) {
    const A = pts[0],
      B = pts[pts.length - 1],
      g = ctx.createLinearGradient(A[0], A[1], B[0], B[1]);
    g.addColorStop(0, `rgba(${col},0)`);
    g.addColorStop(0.25, `rgba(${col},${al})`);
    g.addColorStop(0.75, `rgba(${col},${al})`);
    g.addColorStop(1, `rgba(${col},0)`);
    ctx.strokeStyle = g;
    ctx.lineWidth = w;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.stroke();
  }
  function orb(ctx, x, y, r, phase, time) {
    const t = time / 1000,
      working = ['thinking', 'retrieving', 'reasoning', 'preparing'].includes(phase),
      D = r * 2,
      left = x - r,
      top = y - r;
    const halo =
      phase === 'error'
        ? 'rgba(248,113,113,'
        : working
          ? 'rgba(120,170,255,'
          : phase === 'speaking'
            ? 'rgba(140,200,255,'
            : 'rgba(60,110,255,';
    // A small, slow-breathing halo (~4 s cycle); speaking/thinking only brighten it slightly.
    const breath = 0.5 - 0.5 * Math.cos((t * Math.PI) / 2),
      haloBase = phase === 'speaking' ? 0.24 : working ? 0.2 : 0.12,
      pulse = haloBase + 0.08 * breath;
    const hg = ctx.createRadialGradient(x, y, r * 0.95, x, y, r * 1.35);
    hg.addColorStop(0, halo + pulse + ')');
    hg.addColorStop(1, halo + '0)');
    ctx.fillStyle = hg;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.clip();
    const base = ctx.createRadialGradient(left + r * 0.6, top + r * 0.42, 0, x, y, r);
    base.addColorStop(0, '#1c47d8');
    base.addColorStop(0.6, '#0a2a92');
    base.addColorStop(1, '#04154f');
    ctx.fillStyle = base;
    ctx.fillRect(left, top, D, D);
    ctx.globalCompositeOperation = 'lighter';
    const M = D > 40 ? 48 : 28,
      w = Math.max(0.5, D * 0.011);
    for (let k = 0; k < 5; k++) {
      const mode = (k % 3) + 1,
        tilt = (k - 2) * 0.16 + Math.sin(t * 0.3 + k) * 0.05,
        pl = pluck(t, k),
        amp = r * 0.18 * (1 + 0.35 * Math.sin(t * 0.7 + k)) * (1 + pl),
        pts = [];
      for (let i = 0; i <= M; i++) {
        const u = i / M,
          xx = -r * 1.1 + u * r * 2.2,
          env = Math.sin(u * Math.PI);
        const yy =
          ((Math.sin(u * Math.PI * mode) * Math.sin(t * (1.2 + k * 0.21) + k) +
            0.35 * Math.sin(u * Math.PI * (mode + 2)) * Math.sin(t * (2 + k * 0.13))) *
            amp +
            Math.sin(u * Math.PI * 3 - t * 3.2 + k) * r * 0.035 * pl) *
          env;
        pts.push([x + xx * Math.cos(tilt) - yy * Math.sin(tilt), y + xx * Math.sin(tilt) + yy * Math.cos(tilt)]);
      }
      const al = 0.9 + 0.1 * Math.min(1, pl);
      ctx.save();
      ctx.filter = `blur(${Math.max(0.8, D * 0.025)}px)`;
      stroke(ctx, pts, STRING[k], al * (0.4 + 0.25 * Math.min(1, pl)), w * 3.2);
      ctx.restore();
      stroke(ctx, pts, STRING[k], al, w);
    }
    ctx.globalCompositeOperation = 'source-over';
    // edge shadow, top-left highlight, thin rim
    const sh = ctx.createRadialGradient(x, y, r * 0.6, x, y, r);
    sh.addColorStop(0, 'rgba(0,0,0,0)');
    sh.addColorStop(1, 'rgba(2,10,45,.55)');
    ctx.fillStyle = sh;
    ctx.fillRect(left, top, D, D);
    const hl = ctx.createRadialGradient(left + r * 0.6, top + r * 0.34, 0, left + r * 0.6, top + r * 0.34, r * 0.5);
    hl.addColorStop(0, 'rgba(255,255,255,.3)');
    hl.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = hl;
    ctx.fillRect(left, top, D, D);
    ctx.strokeStyle = 'rgba(255,255,255,.22)';
    ctx.lineWidth = Math.max(0.5, D * 0.01);
    ctx.beginPath();
    ctx.arc(x, y, r - ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function titleBlock(ctx, title, x, y, w, time) {
    if (!title) return 0;
    const a = appear(time, 0, 360);
    ctx.save();
    ctx.globalAlpha = a;
    const size = fitSize(ctx, title, w, 44, 24, 700);
    font(ctx, size, 700);
    ctx.fillStyle = C.ink;
    ctx.fillText(safe(title), x, y + size);
    ctx.fillStyle = grad(ctx, x, 0, x + 120, 0);
    ctx.fillRect(x, y + size + 12, 72 * a, 3);
    ctx.restore();
    return size + 30;
  }

  function points(ctx, s, x, y, w, h, time) {
    const ps = (s.points || []).map((p) => (typeof p === 'string' ? { text: p } : p)).filter((p) => p && p.text);
    const ps3 = ps.slice(0, 3);
    ps.length = 0;
    ps.push(...ps3);
    if (!ps.length) return;
    more(ctx, s.more, x + w, y + h - 4);
    const gap = 16,
      ch = Math.min(150, (h - gap * (ps.length - 1)) / ps.length),
      size = 34;
    ps.forEach((p, i) => {
      const a = itemAppear(p.text, time),
        cy = y + i * (ch + gap) + (1 - a) * 18;
      ctx.save();
      ctx.globalAlpha = a;
      card(ctx, x, cy, w, ch, 18);
      ctx.fillStyle = grad(ctx, x + 24, cy + 18, x + 70, cy + 64);
      rr(ctx, x + 24, cy + ch / 2 - 24, 48, 48, 14);
      ctx.fill();
      font(ctx, 24, 700);
      ctx.fillStyle = '#0b1020';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), x + 48, cy + ch / 2 + 9);
      ctx.textAlign = 'left';
      let tx = x + 96,
        tw = w - 124;
      font(ctx, size, 500);
      const lh = size + 10,
        lines = clampLines(ctx, p.text, tw, Math.max(1, Math.floor((ch - (p.label ? 40 : 20)) / lh)));
      const block = (p.label ? 30 : 0) + lines.length * lh - 10,
        top = cy + (ch - block) / 2;
      if (p.label) {
        font(ctx, 20, 600);
        ctx.fillStyle = '#a5b4fc';
        ctx.fillText(safe(p.label).slice(0, 16), tx, top + 18);
      }
      font(ctx, size, 500);
      ctx.fillStyle = C.ink;
      lines.forEach((ln, j) => ctx.fillText(ln, tx, top + (p.label ? 30 : 0) + size - 4 + j * lh));
      ctx.restore();
    });
  }

  // One page per answer (10/22): no page flipping; what did not fit was posted to the chat.
  function more(ctx, n, x, y) {
    if (n > 0) label(ctx, `其余 ${n} 项见聊天框`, x, y, 260, 15, 400, C.faint, 'right');
  }
  function table(ctx, s, x, y, w, h, time, page) {
    const cols = s.columns || [],
      rows = s.rows || [];
    if (!cols.length || !rows.length) return { pages: 1 };
    const head = 58,
      rowH = Math.max(70, Math.min(84, Math.floor((h - head - 24) / Math.max(1, rows.length)))),
      per = Math.max(1, Math.min(5, Math.floor((h - head - 24) / rowH))),
      pages = Math.ceil(rows.length / per),
      p = ((page % pages) + pages) % pages,
      shown = rows.slice(p * per, p * per + per);
    const widths = cols.map((c, i) => {
      font(ctx, 26);
      const longest = Math.max(ctx.measureText(safe(c)).width, ...rows.map((r) => ctx.measureText(safe(r[i])).width));
      return Math.min(Math.max(longest, 110), 520);
    });
    const total = widths.reduce((a, b) => a + b, 0),
      scale = (w - 32) / total,
      cw = widths.map((v) => v * scale);
    card(ctx, x, y, w, Math.min(h, head + shown.length * rowH + 16), 18);
    let cx = x + 16;
    cols.forEach((c, i) => {
      label(ctx, c, cx + 12, y + 38, cw[i] - 24, 24, 600, '#c4b5fd');
      cx += cw[i];
    });
    ctx.fillStyle = grad(ctx, x + 16, 0, x + w - 16, 0, 'rgba(139,92,246,0.6)', 'rgba(34,211,238,0.6)');
    ctx.fillRect(x + 16, y + head - 2, w - 32, 1.5);
    shown.forEach((r, ri) => {
      const a = appear(time, 80 + ri * 60, 300),
        ry = y + head + ri * rowH;
      ctx.save();
      ctx.globalAlpha = a;
      if (ri % 2 === 1) {
        ctx.fillStyle = 'rgba(255,255,255,0.025)';
        ctx.fillRect(x + 16, ry, w - 32, rowH);
      }
      let cx2 = x + 16;
      r.forEach((cell, ci) => {
        if (ci >= cols.length) return;
        const n = Number(cell),
          isNum = cell !== '' && Number.isFinite(n);
        label(
          ctx,
          isNum ? num(n) : cell,
          isNum ? cx2 + cw[ci] - 10 : cx2 + 10,
          ry + rowH / 2 + 9,
          cw[ci] - 24,
          27,
          ci === 0 ? 600 : 400,
          ci === 0 ? C.ink : '#cfd6ea',
          isNum ? 'right' : 'left',
        );
        cx2 += cw[ci];
      });
      ctx.restore();
    });
    more(ctx, s.more, x + w, y + h - 4);
    return { pages };
  }

  function nice(v) {
    const e = Math.pow(10, Math.floor(Math.log10(v || 1))),
      f = v / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
  }
  function axes(ctx, x, y, w, h, min, max) {
    const step = nice((max - min || 1) / 4);
    min = Math.floor(min / step) * step;
    max = Math.ceil(max / step) * step;
    const n = Math.round((max - min) / step),
      span = max - min || 1,
      py = (v) => y + h - ((v - min) / span) * h;
    for (let i = 0; i <= n; i++) {
      const v = min + step * i,
        yy = py(v);
      ctx.strokeStyle = C.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yy);
      ctx.lineTo(x + w, yy);
      ctx.stroke();
      label(ctx, num(v), x - 12, yy + 6, 64, 18, 400, C.faint, 'right');
    }
    return py;
  }
  function bar(ctx, s, x, y, w, h, time) {
    const data = (s.data || []).filter((d) => Number.isFinite(Number(d.value)));
    if (!data.length) return;
    card(ctx, x, y, w, h, 18);
    const L = x + 84,
      T = y + 48,
      B = y + h - 56,
      Wd = w - 120,
      min = Math.min(0, ...data.map((d) => +d.value)),
      max = Math.max(0, ...data.map((d) => +d.value)) * 1.08,
      py = axes(ctx, L, T, Wd, B - T, min, max),
      step = Wd / data.length,
      bw = Math.min(72, step * 0.56);
    data.forEach((d, i) => {
      const g = appear(time, 100 + i * 90, 600),
        cx = L + step * (i + 0.5),
        top = py(+d.value * g),
        base = py(0);
      ctx.fillStyle = grad(ctx, 0, top, 0, base, series[i % 2 ? 1 : 0], 'rgba(34,211,238,0.35)');
      rr(ctx, cx - bw / 2, Math.min(top, base), bw, Math.abs(base - top), 10);
      ctx.fill();
      ctx.save();
      ctx.globalAlpha = g;
      label(ctx, num(d.value), cx, Math.min(top, base) - 14, step - 6, 28, 700, C.ink, 'center');
      ctx.restore();
      label(ctx, d.label, cx, B + 36, step - 8, 22, 500, C.sub, 'center');
    });
  }
  function line(ctx, s, x, y, w, h, time) {
    const data = (s.data || []).filter((d) => Number.isFinite(Number(d.value)));
    if (data.length < 2) return bar(ctx, s, x, y, w, h, time);
    card(ctx, x, y, w, h, 18);
    const L = x + 84,
      T = y + 40,
      B = y + h - 56,
      Wd = w - 120,
      vals = data.map((d) => +d.value),
      pad = (Math.max(...vals) - Math.min(...vals)) * 0.15 || 1,
      min = Math.min(...vals) - pad,
      max = Math.max(...vals) + pad,
      py = axes(ctx, L, T, Wd, B - T, min, max),
      step = Wd / (data.length - 1);
    const pts = data.map((d, i) => ({ x: L + step * i, y: py(+d.value), d })),
      prog = appear(time, 100, 900),
      upto = prog * (pts.length - 1);
    const area = ctx.createLinearGradient(0, T, 0, B);
    area.addColorStop(0, 'rgba(139,92,246,0.35)');
    area.addColorStop(1, 'rgba(34,211,238,0)');
    ctx.beginPath();
    ctx.moveTo(pts[0].x, B);
    pts.forEach((p, i) => {
      if (i <= upto) ctx.lineTo(p.x, p.y);
    });
    const li = Math.floor(upto),
      f = upto - li;
    if (li < pts.length - 1) {
      const a = pts[li],
        b = pts[li + 1];
      ctx.lineTo(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
      ctx.lineTo(a.x + (b.x - a.x) * f, B);
    } else ctx.lineTo(pts[pts.length - 1].x, B);
    ctx.closePath();
    ctx.fillStyle = area;
    ctx.fill();
    ctx.beginPath();
    pts.forEach((p, i) => {
      if (i <= upto) i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y);
    });
    if (li < pts.length - 1) {
      const a = pts[li],
        b = pts[li + 1];
      ctx.lineTo(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
    }
    ctx.strokeStyle = grad(ctx, L, 0, L + Wd, 0);
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.stroke();
    pts.forEach((p, i) => {
      if (i > upto + 0.01) return;
      ctx.fillStyle = C.bg;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = C.cyan;
      ctx.lineWidth = 3;
      ctx.stroke();
      label(ctx, num(p.d.value), p.x, p.y - 18, step || 120, 24, 600, C.ink, 'center');
      label(ctx, p.d.label, p.x, B + 36, Math.max(60, step - 6), 21, 500, C.sub, 'center');
    });
  }
  function pie(ctx, s, x, y, w, h, time) {
    const data = (s.data || []).filter((d) => +d.value > 0);
    if (!data.length) return;
    card(ctx, x, y, w, h, 18);
    const total = data.reduce((a, d) => a + +d.value, 0),
      r = Math.min(h * 0.38, w * 0.2),
      cx = x + 40 + r + 20,
      cy = y + h / 2,
      prog = appear(time, 80, 800);
    let a0 = -Math.PI / 2;
    data.forEach((d, i) => {
      const a1 = a0 + (+d.value / total) * Math.PI * 2 * prog;
      ctx.beginPath();
      ctx.arc(cx, cy, r, a0 + 0.012, Math.max(a0 + 0.012, a1 - 0.012));
      ctx.arc(cx, cy, r * 0.62, Math.max(a0 + 0.012, a1 - 0.012), a0 + 0.012, true);
      ctx.closePath();
      ctx.fillStyle = series[i % series.length];
      ctx.fill();
      a0 = a1;
    });
    label(ctx, num(total), cx, cy + 6, r * 1.1, 30, 700, C.ink, 'center');
    label(ctx, s.unit || '合计', cx, cy + 34, r, 15, 400, C.sub, 'center');
    const lx = cx + r + 70,
      lw = x + w - lx - 30,
      rowH = Math.min(66, (h - 60) / data.length);
    data.forEach((d, i) => {
      const a = appear(time, 200 + i * 100),
        ly = y + 40 + i * rowH + rowH / 2;
      ctx.save();
      ctx.globalAlpha = a;
      ctx.fillStyle = series[i % series.length];
      rr(ctx, lx, ly - 8, 14, 14, 4);
      ctx.fill();
      label(ctx, d.label, lx + 30, ly + 8, lw * 0.55, 26, 500, C.ink);
      label(
        ctx,
        `${num(d.value)} · ${((+d.value / total) * 100).toFixed(1)}%`,
        x + w - 30,
        ly + 8,
        lw * 0.42,
        24,
        400,
        C.sub,
        'right',
      );
      ctx.restore();
    });
  }

  // Gantt: tasks [{name, owner, start, end, progress(0-1), status: done|in_progress|at_risk|todo, milestone}]
  function gantt(ctx, s, x, y, w, h, time, page) {
    const parse = (v) => {
      const t = Date.parse(String(v || '').length === 10 ? v + 'T00:00:00+08:00' : v);
      return Number.isFinite(t) ? t : null;
    };
    const tasks = (s.tasks || [])
      .map((t) => ({ ...t, s: parse(t.start), e: parse(t.end) ?? parse(t.start) }))
      .filter((t) => t.s !== null);
    if (!tasks.length) return { pages: 1 };
    card(ctx, x, y, w, h, 18);
    const nameW = Math.min(400, w * 0.34),
      L = x + nameW + 24,
      R = x + w - 28,
      T = y + 70,
      rowH = Math.max(64, Math.min(84, Math.floor((h - 90) / Math.max(1, tasks.length)))),
      per = Math.max(1, Math.min(6, Math.floor((h - 90) / rowH))),
      pages = Math.ceil(tasks.length / per),
      p = ((page % pages) + pages) % pages,
      shown = tasks.slice(p * per, p * per + per);
    const day = 86400000;
    let min = Math.min(...tasks.map((t) => t.s)),
      max = Math.max(...tasks.map((t) => t.e));
    min -= day;
    max += day * 2;
    const span = max - min,
      px = (t) => L + ((t - min) / span) * (R - L);
    const days = span / day,
      stepDays = days <= 16 ? 1 : days <= 45 ? 7 : days <= 120 ? 14 : 30;
    for (let t = Math.ceil(min / day) * day; t <= max; t += day * stepDays) {
      const xx = px(t);
      ctx.strokeStyle = C.line;
      ctx.beginPath();
      ctx.moveTo(xx, T - 10);
      ctx.lineTo(xx, y + h - 18);
      ctx.stroke();
      const d = new Date(t + 8 * 3600000);
      label(ctx, `${d.getUTCMonth() + 1}/${d.getUTCDate()}`, xx, y + 44, 80, 20, 500, C.sub, 'center');
    }
    const color = (st) =>
      st === 'done'
        ? [C.emerald, '#6ee7b7']
        : st === 'at_risk'
          ? [C.amber, '#fcd34d']
          : st === 'todo'
            ? [C.slate, '#94a3b8']
            : [C.violet, C.cyan];
    shown.forEach((t, i) => {
      const a = appear(time, 100 + i * 80, 500),
        ry = T + i * rowH;
      if (i % 2 === 0) {
        ctx.fillStyle = 'rgba(255,255,255,0.02)';
        ctx.fillRect(x + 12, ry - 4, w - 24, rowH);
      }
      label(ctx, t.name, x + 24, ry + (t.owner ? rowH / 2 - 2 : rowH / 2 + 8), nameW - 10, 25, 600, C.ink);
      if (t.owner) label(ctx, t.owner, x + 24, ry + rowH / 2 + 24, nameW - 10, 19, 400, C.sub);
      const [c1, c2] = color(t.status),
        x0 = px(t.s),
        x1 = Math.max(px(t.e), x0 + 8),
        bw = (x1 - x0) * a;
      if (t.milestone) {
        ctx.save();
        ctx.translate(x0, ry + rowH / 2);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = c1;
        ctx.fillRect(-8, -8, 16, 16);
        ctx.restore();
        return;
      }
      const by = ry + rowH / 2 - 15;
      rr(ctx, x0, by, bw, 30, 9);
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.fill();
      const prog = Math.max(0, Math.min(1, Number(t.progress) || 0));
      if (prog > 0) {
        rr(ctx, x0, by, bw * prog, 30, 9);
        ctx.fillStyle = grad(ctx, x0, 0, x1, 0, c1, c2);
        ctx.fill();
      } else {
        rr(ctx, x0, by, bw, 30, 9);
        ctx.strokeStyle = c1;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (bw > 60)
        label(
          ctx,
          prog ? `${Math.round(prog * 100)}%` : t.status === 'todo' ? '未开始' : '',
          x0 + 12,
          by + 20,
          bw - 16,
          15,
          700,
          prog ? '#0b1020' : C.sub,
        );
    });
    const now = Date.now();
    if (now > min && now < max) {
      const nx = px(now);
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = C.rose;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(nx, T - 14);
      ctx.lineTo(nx, y + h - 18);
      ctx.stroke();
      ctx.setLineDash([]);
      rr(ctx, nx - 22, T - 34, 44, 20, 10);
      ctx.fillStyle = 'rgba(248,113,113,0.2)';
      ctx.fill();
      label(ctx, '今天', nx, T - 19, 40, 12, 600, '#fecaca', 'center');
    }
    more(ctx, s.more, x + w - 20, y + h - 6);
    return { pages };
  }

  function grid(ctx, s, x, y, w, h, time) {
    const xs = s.xs || [],
      ys = s.ys || [],
      vals = s.values || [];
    if (!xs.length || !ys.length) return;
    card(ctx, x, y, w, h, 18);
    const cw = (w - 32) / (xs.length + 1),
      rh = (h - 32) / (ys.length + 1),
      size = Math.min(22, Math.max(12, cw / 4.8)),
      ox = x + 16,
      oy = y + 16;
    xs.forEach((v, c) => label(ctx, v, ox + (c + 1.5) * cw, oy + rh * 0.62, cw - 8, size, 600, '#c4b5fd', 'center'));
    ys.forEach((v, r) => label(ctx, v, ox + cw * 0.5, oy + (r + 1.62) * rh, cw - 8, size, 600, '#c4b5fd', 'center'));
    vals.forEach((row, r) =>
      row.forEach((v, c) => {
        if (v === null || v === undefined) return;
        const a = appear(time, (r + c) * 25, 300);
        ctx.save();
        ctx.globalAlpha = a;
        const cx = ox + (c + 1) * cw,
          cy = oy + (r + 1) * rh;
        rr(ctx, cx + 2, cy + 2, cw - 4, rh - 4, 6);
        ctx.fillStyle = (r + c) % 2 ? 'rgba(139,92,246,0.10)' : 'rgba(34,211,238,0.08)';
        ctx.fill();
        const text = String(s.expression || '').replaceAll(' ', '') === 'x*y' ? `${xs[c]}×${ys[r]}=${num(v)}` : num(v);
        label(ctx, text, cx + cw / 2, cy + rh * 0.62, cw - 10, size, 500, C.ink, 'center');
        ctx.restore();
      }),
    );
  }

  function stats(ctx, s, x, y, w, h, time) {
    const data = (s.data || []).slice(0, 4);
    if (!data.length) return;
    const gap = 18,
      cw = (w - gap * (data.length - 1)) / data.length,
      ch = Math.min(h, 260);
    data.forEach((d, i) => {
      const a = appear(time, 100 + i * 120),
        cx = x + i * (cw + gap),
        cy = y + (1 - a) * 16;
      ctx.save();
      ctx.globalAlpha = a;
      card(ctx, cx, cy, cw, ch, 22);
      const vs = fitSize(ctx, d.value, cw - 48, ch > 200 ? 84 : 56, 28, 800);
      font(ctx, vs, 800);
      ctx.fillStyle = grad(ctx, cx + 24, 0, cx + cw - 24, 0, '#a78bfa', '#67e8f9');
      ctx.fillText(safe(d.value), cx + 28, cy + ch * 0.5 + vs * 0.32);
      label(ctx, d.label, cx + 28, cy + ch * 0.5 + vs * 0.32 + 42, cw - 56, 26, 600, C.ink);
      if (d.note) label(ctx, d.note, cx + 28, cy + ch * 0.5 + vs * 0.32 + 76, cw - 56, 19, 400, C.sub);
      ctx.restore();
    });
  }

  function idle(ctx, s, time) {
    // Orb and words together in the middle of the canvas (user 10-28).
    const t = time / 1000,
      cx = W / 2,
      cy = 280;
    for (let i = 0; i < 3; i++) {
      const r = 96 + i * 44 + 4 * Math.sin(t * 0.6 + i);
      ctx.strokeStyle = `rgba(139,92,246,${0.14 - i * 0.04})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    orb(ctx, cx, cy, 76, s.phase || 'listening', time);
    const main = s.label || '正在听会';
    label(ctx, main, cx, cy + 170, 1000, STATUS_LABEL_SIZE, 600, C.ink, 'center');
    if (s.question) {
      font(ctx, 28);
      const lines = clampLines(ctx, s.question, 1100, 3);
      ctx.fillStyle = '#AABBD6';
      ctx.textAlign = 'center';
      lines.forEach((line, index) => ctx.fillText(line, cx, cy + 222 + 36 * index));
      ctx.textAlign = 'left';
    }
  }

  function content(ctx, s, x, y, w, h, time, page) {
    const k = s.kind || 'points';
    if (k === 'table') return table(ctx, s, x, y, w, h, time, page);
    if (k === 'bar') {
      bar(ctx, s, x, y, w, h, time);
      return { pages: 1 };
    }
    if (k === 'line') {
      line(ctx, s, x, y, w, h, time);
      return { pages: 1 };
    }
    if (k === 'pie') {
      pie(ctx, s, x, y, w, h, time);
      return { pages: 1 };
    }
    if (k === 'gantt') return gantt(ctx, s, x, y, w, h, time, page);
    if (k === 'grid') {
      grid(ctx, s, x, y, w, h, time);
      return { pages: 1 };
    }
    if (k === 'stats') {
      stats(ctx, s, x, y, w, h, time);
      return { pages: 1 };
    }
    points(ctx, s, x, y, w, h, time);
    return { pages: 1 };
  }
  function hasContent(s) {
    const k = s.kind || 'points';
    return k === 'scene'
      ? (s.panels || []).length > 0
      : k === 'points'
        ? (s.points || []).length > 0
        : k === 'table'
          ? (s.rows || []).length > 0
          : k === 'gantt'
            ? (s.tasks || []).length > 0
            : k === 'grid'
              ? (s.values || []).length > 0
              : (s.data || []).length > 0;
  }

  function evidenceRegion(ctx, s) {
    const rows = Array.isArray(s.evidence) ? s.evidence.slice(0, 2) : [];
    if (!rows.length) return;
    ctx.save();
    ctx.strokeStyle = C.line;
    ctx.beginPath();
    ctx.moveTo(48, H - 88);
    ctx.lineTo(1232, H - 88);
    ctx.stroke();
    font(ctx, 24, 400);
    ctx.fillStyle = C.sub;
    ctx.textAlign = 'left';
    rows.forEach((r, i) => {
      const title = safe(r.title).slice(0, 12),
        version = r.version ? 'v' + safe(r.version) : safe(r.date).slice(0, 10),
        prefix = title + ' ' + version + ' ｜ ';
      let quote = safe(r.quote);
      while (quote && ctx.measureText(prefix + '「' + quote + '…」').width > 1184) quote = quote.slice(0, -1);
      ctx.fillText(
        prefix + '「' + quote + (quote.length < safe(r.quote).length ? '…' : '') + '」',
        48,
        H - 58 + i * 32,
      );
    });
    ctx.restore();
  }

  function draw(ctx, state = {}, time = 0, options = {}) {
    const s = state || {},
      k = keyOf(s);
    if (k !== contentKey) {
      contentKey = k;
      revAt = time;
      if (itemSeen.size > 40) itemSeen = new Map();
    }
    // No header (user 10-28): no small orb, name or "公司本体" pill; content starts at the top.
    background(ctx);
    const top = 56,
      page = options.page ?? 0;
    let pagination = { pages: 1 };
    if (s.phase === 'waiting') idle(ctx, s, time);
    else if (hasContent(s)) {
      const tb = titleBlock(ctx, s.title, 48, top, 1184, time),
        y = top + tb + (s.title ? 8 : 0),
        h = H - 120 - y;
      if (s.kind === 'scene') {
        const ps = s.panels.slice(0, 2),
          gap = 18,
          w = (1184 - gap) / ps.length;
        ps.forEach((p, i) => {
          label(ctx, p.title || '', 48 + i * (w + gap) + 4, y + 24, w - 8, 24, 600, C.sub);
          content(ctx, p, 48 + i * (w + gap), y + 40, w, h - 40, time, page);
        });
      } else pagination = content(ctx, s, 48, y, 1184, h, time, page);
      if (s.caption) label(ctx, s.caption, 48, H - 98, 1184, 18, 400, C.sub);
      evidenceRegion(ctx, s);
    } else idle(ctx, s, time);
    if (s.hand) hand(ctx, s.hand, time);
    return pagination;
  }
  // Raised hand (10-28: the corner badge was still not obvious): a large hand in the middle of the screen over a
  // dimmed board, until Nexus has spoken.
  function hand(ctx, h, time) {
    const pulse = 0.5 + 0.5 * Math.sin(time / 350),
      w = 640,
      hh = 330,
      x = (W - w) / 2,
      y = (H - hh) / 2;
    ctx.save();
    ctx.fillStyle = 'rgba(6,9,18,0.55)';
    ctx.fillRect(0, 0, W, H);
    rr(ctx, x, y, w, hh, 36);
    ctx.fillStyle = 'rgba(245,158,11,0.96)';
    ctx.fill();
    ctx.lineWidth = 6 + 6 * pulse;
    ctx.strokeStyle = 'rgba(255,214,120,' + (0.35 + 0.4 * pulse).toFixed(2) + ')';
    rr(ctx, x - 8, y - 8, w + 16, hh + 16, 42);
    ctx.stroke();
    // Draw the five fingers and palm directly: the meeting container has no
    // U+270B glyph, so a font-rendered hand was a missing-character square.
    ctx.save();
    ctx.translate(W / 2 - 61, y + 20);
    ctx.fillStyle = '#1f1300';
    ctx.beginPath();
    ctx.moveTo(43, 153);
    ctx.lineTo(43, 140);
    ctx.bezierCurveTo(25, 129, 20, 111, 7, 91);
    ctx.bezierCurveTo(1, 81, 11, 74, 19, 82);
    ctx.lineTo(36, 103);
    ctx.lineTo(36, 40);
    ctx.bezierCurveTo(36, 27, 52, 27, 52, 40);
    ctx.lineTo(52, 81);
    ctx.lineTo(57, 81);
    ctx.lineTo(57, 18);
    ctx.bezierCurveTo(57, 5, 73, 5, 73, 18);
    ctx.lineTo(73, 78);
    ctx.lineTo(78, 78);
    ctx.lineTo(78, 27);
    ctx.bezierCurveTo(78, 14, 94, 14, 94, 27);
    ctx.lineTo(94, 85);
    ctx.lineTo(99, 85);
    ctx.lineTo(99, 48);
    ctx.bezierCurveTo(99, 35, 115, 35, 115, 48);
    ctx.lineTo(115, 113);
    ctx.bezierCurveTo(115, 130, 103, 142, 96, 147);
    ctx.lineTo(96, 153);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    label(ctx, 'Nexus 有话要说', W / 2, y + 235, w - 60, 44, 800, '#1f1300', 'center');
    label(
      ctx,
      h.topic ? '关于「' + h.topic + '」· 叫「Nexus 你说」' : '叫「Nexus 你说」',
      W / 2,
      y + 288,
      w - 60,
      26,
      500,
      '#3a2600',
      'center',
    );
    ctx.restore();
  }
  window.NexusMeetingBoard = { draw };
})();
