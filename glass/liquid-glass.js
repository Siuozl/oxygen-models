/* liquid-glass.js — Liquid Glass + gooey spring press for Oxygen's interface.
 * Drop-in: <script src="liquid-glass.js" defer></script>. No dependencies.
 * - Chromium/Electron: real refraction (SVG feDisplacementMap from a Snell's-law map) + specular rim.
 * - Safari/Firefox: blur + saturation + rim light fallback.
 * - Respects prefers-reduced-transparency (solid panels) and prefers-reduced-motion (no wobble).
 * - Opt out per element with data-no-glass; whole page with localStorage['lg-off']='1'.
 * API: window.LiquidGlass.{scan(root), off(), on()}
 */
(() => {
  'use strict';
  if (window.LiquidGlass) return;
  const D = document, W = window;
  const OFF = (() => { try { return localStorage.getItem('lg-off') === '1'; } catch (e) { return false; } })();
  const mq = q => W.matchMedia ? W.matchMedia(q) : { matches: false, addEventListener() {} };
  const RT = mq('(prefers-reduced-transparency: reduce)');
  const RM = mq('(prefers-reduced-motion: reduce)');
  const CHROMIUM = !!(navigator.userAgentData && navigator.userAgentData.brands &&
    navigator.userAgentData.brands.some(b => /Chromium/.test(b.brand))) ||
    (/Electron\//.test(navigator.userAgent));

  const CONTROLS = 'button,[role=button],[role=tab],[role=switch],[role=menuitem],input[type=button],input[type=submit],input[type=reset],summary,a.btn,a.button,.btn,.chip,.pill,.tab';
  const FIELDS = 'input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=password],input[type=number],textarea,select';
  const PANELS = 'header,nav,footer,aside,dialog,[role=dialog],[role=menu],[role=listbox],[role=toolbar],.panel,.card,.modal,.menu,.toolbar,.sidebar,.sheet,.popover,.toast';
  const SKIP = 'pre,code,svg,canvas,iframe,video,img,[data-no-glass],[contenteditable=true] *';
  const MAX_BACKDROP = 36;   // GPU passes per frame; beyond this, glass is drawn without a backdrop
  const MAX_REFRACT = 24;    // elements that get the full SVG refraction
  const MAX_MAP_PX = 1.6e6;  // skip refraction maps larger than this

  /* ---------- CSS ---------- */
  const css = `
.lg{--lg-frost:4px;--lg-bf:blur(var(--lg-frost)) saturate(1.6);--lg-press:0;--lg-px:50%;--lg-py:50%;--lg-rim:.45;
  background-color:transparent!important;isolation:isolate;box-shadow:none!important}
.lg.lg-p::before{content:"";position:absolute;inset:0;border-radius:inherit;z-index:-1;pointer-events:none;
  background:var(--lg-tint);-webkit-backdrop-filter:var(--lg-bf);backdrop-filter:var(--lg-bf);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,var(--lg-rim)),inset 0 1px 1px rgba(255,255,255,calc(var(--lg-rim)*.8))}
.lg.lg-p::after{content:"";position:absolute;inset:0;border-radius:inherit;z-index:-1;pointer-events:none;
  background:radial-gradient(circle at var(--lg-px) var(--lg-py),rgba(255,255,255,.35),rgba(255,255,255,0) 60%);
  opacity:var(--lg-press)}
.lg.lg-d{background:var(--lg-tint)!important;-webkit-backdrop-filter:var(--lg-bf);backdrop-filter:var(--lg-bf);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,var(--lg-rim)),inset 0 1px 1px rgba(255,255,255,calc(var(--lg-rim)*.8))!important}
html[data-lg-scheme=light] .lg{--lg-rim:.7}
html[data-lg-scheme=light] .lg.lg-p::before{box-shadow:inset 0 0 0 1px rgba(255,255,255,.75),inset 0 0 0 1.5px rgba(0,0,0,.06)}
.lg.lg-lite{--lg-bf:none}
.lg-ctl{-webkit-tap-highlight-color:transparent;touch-action:manipulation;will-change:scale,translate}
@media (prefers-reduced-transparency: reduce){
  .lg.lg-p::before,.lg.lg-d{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
}`;

  /* ---------- helpers ---------- */
  const parseRGBA = s => {
    const k = /color\(srgb ([^)]+)\)/.exec(s || '');
    if (k) { const p = k[1].split(/[ /]+/).filter(Boolean).map(Number); return { r: Math.round(p[0] * 255), g: Math.round(p[1] * 255), b: Math.round(p[2] * 255), a: p.length > 3 ? p[3] : 1 }; }
    const m = /rgba?\(([^)]+)\)/.exec(s || ''); if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = c => (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
  function detectScheme() {
    const c = parseRGBA(getComputedStyle(D.body).color);
    D.documentElement.dataset.lgScheme = c && lum(c) > 0.55 ? 'dark' : 'light';
    const bg = parseRGBA(getComputedStyle(D.body).backgroundColor) || parseRGBA(getComputedStyle(D.documentElement).backgroundColor);
    pageLum = bg && bg.a > 0.2 ? lum(bg) : (D.documentElement.dataset.lgScheme === 'dark' ? 0.05 : 0.97);
  }
  const pseudoFree = el => ['::before', '::after'].every(p => {
    const c = getComputedStyle(el, p).content; return !c || c === 'none' || c === 'normal';
  });
  const isReplaced = el => /^(INPUT|TEXTAREA|SELECT|IMG|VIDEO|CANVAS|IFRAME)$/.test(el.tagName);

  /* ---------- Snell's-law maps (per the article) ---------- */
  const profileCache = new Map();
  function profileFor(bezel, thickness, ior) {
    const k = bezel + ':' + thickness + ':' + ior;
    if (profileCache.has(k)) return profileCache.get(k);
    const surface = t => Math.pow(1 - Math.pow(1 - t, 4), 0.25);
    const N = 128, prof = new Float32Array(N); let maxD = 0;
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1), e = 1 / (N * 4);
      const t0 = Math.max(0, t - e), t1 = Math.min(1, t + e);
      const slope = (surface(t1) - surface(t0)) / (t1 - t0) * (thickness / bezel);
      const th1 = Math.atan(slope), th2 = Math.asin(Math.sin(th1) / ior);
      const d = surface(t) * thickness * Math.tan(th1 - th2);
      prof[i] = d; if (d > maxD) maxD = d;
    }
    const r = { prof, maxD: maxD || 1 }; profileCache.set(k, r); return r;
  }
  const mapCanvas = D.createElement('canvas');
  function buildMaps(w, h, radius, bezel, thickness, ior, lightAngle) {
    const { prof, maxD } = profileFor(bezel, thickness, ior), N = prof.length;
    const hw = w / 2, hh = h / 2, r = Math.min(radius, hw, hh);
    const sdf = (x, y) => {
      const qx = Math.abs(x - hw) - (hw - r), qy = Math.abs(y - hh) - (hh - r);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    };
    const disp = new ImageData(w, h), spec = new ImageData(w, h);
    const dd = disp.data, sd = spec.data;
    for (let i = 0; i < dd.length; i += 4) { dd[i] = dd[i + 1] = dd[i + 2] = 128; dd[i + 3] = 255; }
    const a = lightAngle * Math.PI / 180, lx = Math.cos(a), ly = Math.sin(a);
    const B = Math.ceil(Math.max(bezel, r)) + 1;
    const px = (x, y) => {
      const cx = x + 0.5, cy = y + 0.5, inside = -sdf(cx, cy);
      if (inside <= 0 || inside >= bezel) return;
      let nx = sdf(cx + 1, cy) - sdf(cx - 1, cy), ny = sdf(cx, cy + 1) - sdf(cx, cy - 1);
      const len = Math.hypot(nx, ny) || 1; nx /= len; ny /= len;
      const t = inside / bezel, mag = prof[Math.round(t * (N - 1))] / maxD, i = (y * w + x) * 4;
      dd[i] = Math.round(128 + nx * mag * 127); dd[i + 1] = Math.round(128 + ny * mag * 127);
      const facing = Math.abs(nx * lx + ny * ly), rim = Math.pow(1 - t, 3);
      sd[i] = sd[i + 1] = sd[i + 2] = 255; sd[i + 3] = Math.round(Math.min(1, facing * rim * 1.4) * 255);
    };
    for (let y = 0; y < h; y++) {
      if (y < B || y >= h - B) { for (let x = 0; x < w; x++) px(x, y); }
      else { for (let x = 0; x < Math.min(B, w); x++) px(x, y); for (let x = Math.max(B, w - B); x < w; x++) px(x, y); }
    }
    const url = img => { mapCanvas.width = w; mapCanvas.height = h; mapCanvas.getContext('2d').putImageData(img, 0, 0); return mapCanvas.toDataURL(); };
    return { disp: url(disp), spec: url(spec), scale: maxD * 2 };
  }

  /* ---------- per-element glass ---------- */
  const NS = 'http://www.w3.org/2000/svg';
  let defs;
  const S = new WeakMap();      // element -> state
  const live = new Set();
  let backdropCount = 0, refractCount = 0;

  function ensureDefs() {
    if (defs) return defs;
    const svg = D.createElementNS(NS, 'svg');
    svg.setAttribute('width', '0'); svg.setAttribute('height', '0'); svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;left:-9px';
    defs = D.createElementNS(NS, 'defs'); svg.appendChild(defs); D.body.appendChild(svg); return defs;
  }

  function buildFilter(el, st) {
    const r = el.getBoundingClientRect();
    const w = Math.round(r.width), h = Math.round(r.height);
    if (w < 8 || h < 8 || w * h > MAX_MAP_PX) { dropFilter(st); return; }
    if (st.w === w && st.h === h && st.filter) return;
    st.w = w; st.h = h;
    const cs = getComputedStyle(el);
    const radius = parseFloat(cs.borderTopLeftRadius) || 0;
    const short = Math.min(w, h);
    // controls: the whole pill is the lens (bezel ~ half the short side); panels: a wide soft rim
    const bezel = st.kind === 'panel' ? Math.max(12, Math.min(44, short * 0.22)) : Math.max(6, short * 0.5);
    const thickness = st.kind === 'panel' ? Math.min(34, bezel * 0.9) : Math.max(10, Math.min(30, short * 0.55));
    const m = buildMaps(w, h, radius, bezel, thickness, 1.5, -60);
    const id = 'lg-' + Math.random().toString(36).slice(2, 9);   // fresh id every rebuild (Safari caches by id)
    const blur = st.kind === 'panel' ? 0.8 : 0.3;
    const sat = st.kind === 'panel' ? 1.6 : 1.5;
    const specA = D.documentElement.dataset.lgScheme === 'dark' ? 0.4 : 0.6;
    const f = D.createElementNS(NS, 'filter');
    f.setAttribute('id', id); f.setAttribute('x', '0'); f.setAttribute('y', '0');
    f.setAttribute('width', '100%'); f.setAttribute('height', '100%');
    f.setAttribute('color-interpolation-filters', 'sRGB');
    f.innerHTML =
      `<feGaussianBlur in="SourceGraphic" stdDeviation="${blur}" edgeMode="duplicate" result="b"/>` +
      `<feImage href="${m.disp}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="m"/>` +
      `<feDisplacementMap in="b" in2="m" scale="${m.scale}" xChannelSelector="R" yChannelSelector="G" result="r"/>` +
      `<feColorMatrix in="r" type="saturate" values="${sat}" result="t"/>` +
      `<feImage href="${m.spec}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="s0"/>` +
      `<feColorMatrix in="s0" type="matrix" values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 ${specA} 0" result="s"/>` +
      `<feComposite in="s" in2="t" operator="over"/>`;
    ensureDefs().appendChild(f);
    if (st.filter) st.filter.remove();
    st.filter = f; st.dispNode = f.querySelector('feDisplacementMap'); st.baseScale = m.scale;
    el.style.setProperty('--lg-bf', `url(#${id})`);
  }
  function dropFilter(st) {
    if (st.filter) { st.filter.remove(); st.filter = null; st.dispNode = null; }
  }

  let pageLum = 1;
  function tintFor(el, cs, kind) {
    const c = parseRGBA(cs.backgroundColor);
    const dark = D.documentElement.dataset.lgScheme === 'dark';
    if (RT.matches) return c && c.a > 0.05 ? `rgba(${c.r},${c.g},${c.b},.96)` : (dark ? 'rgba(28,28,32,.96)' : 'rgba(250,250,250,.96)');
    if (!c || c.a < 0.05) return dark ? 'rgba(255,255,255,.04)' : 'rgba(255,255,255,.10)';
    // text colour vs. the page behind: if the text only reads because of this fill (e.g. white text
    // on a dark button over a light page), keep enough of the fill to stay readable.
    const tc = parseRGBA(cs.color), tl = tc ? lum(tc) : 0;
    const needsFill = Math.abs(tl - pageLum) < 0.45;
    const a = needsFill ? 0.72 : (kind === 'panel' ? 0.10 : kind === 'field' ? 0.08 : 0.14);
    return `rgba(${c.r},${c.g},${c.b},${(Math.min(c.a, 1) * a).toFixed(3)})`;
  }

  function classify(el) {
    if (el.matches(FIELDS)) return 'field';
    if (el.matches(CONTROLS)) return 'control';
    return 'panel';
  }

  function eligibleAuto(el) {
    // any visible box with its own background + rounding/shadow, not a page-sized backdrop
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const c = parseRGBA(cs.backgroundColor);
    const hasBg = c && c.a > 0.2;
    const rounded = parseFloat(cs.borderTopLeftRadius) >= 6;
    const shadow = cs.boxShadow && cs.boxShadow !== 'none';
    if (!hasBg || !(rounded || shadow)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 24) return false;
    if (r.width * r.height > 0.6 * W.innerWidth * W.innerHeight) return false;
    return true;
  }

  function attach(el, kind) {
    if (S.has(el) || el.closest(SKIP)) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return;
    const st = { kind, el };
    S.set(el, st); live.add(el);
    st.prev = { bg: el.style.getPropertyValue('background-color'), pos: el.style.position };
    const mode = !isReplaced(el) && pseudoFree(el) ? 'p' : 'd';
    st.mode = mode;
    if (mode === 'p' && cs.position === 'static') { el.style.position = 'relative'; st.setPos = true; }
    el.style.setProperty('--lg-tint', tintFor(el, cs, kind));
    el.style.setProperty('--lg-frost', kind === 'panel' ? '6px' : '2px');
    el.classList.add('lg', 'lg-' + mode);

    // scrolling message lists etc.: don't spend a GPU pass on every repeated item
    const sibs = el.parentElement ? el.parentElement.children.length : 0;
    const repeated = kind === 'panel' && sibs > 8;
    if (RT.matches || repeated || backdropCount >= MAX_BACKDROP) { el.classList.add('lg-lite'); st.lite = true; }
    else {
      backdropCount++;
      if (CHROMIUM && refractCount < MAX_REFRACT) { st.refract = true; refractCount++; buildFilter(el, st); ro.observe(el); }
    }
    if (kind !== 'panel') wirePress(el);
  }

  /* ---------- gooey spring press ---------- */
  // Two springs per axis-scale plus a translate spring; underdamped so release wobbles like jelly.
  const springs = new Set();
  let raf = 0;
  function tick(now) {
    raf = 0;
    for (const st of springs) {
      const dt = Math.min(0.032, (now - (st.t || now)) / 1000) || 0.016; st.t = now;
      const k = st.held ? 520 : 380, c = st.held ? 30 : 13;  // stiffness, damping
      for (const ax of ['sx', 'sy', 'tx', 'ty', 'p']) {
        const s = st.sp[ax], target = st.target[ax];
        const acc = -k * (s.v - target) - c * s.vel;
        s.vel += acc * dt; s.v += s.vel * dt;
      }
      const { sx, sy, tx, ty, p } = st.sp;
      const el = st.el;
      el.style.scale = `${sx.v.toFixed(4)} ${sy.v.toFixed(4)}`;
      el.style.translate = `${tx.v.toFixed(2)}px ${ty.v.toFixed(2)}px`;
      el.style.setProperty('--lg-press', Math.max(0, p.v).toFixed(3));
      if (st.dispNode) st.dispNode.setAttribute('scale', (st.baseScale * (1 + 0.5 * Math.max(0, p.v))).toFixed(2));
      const rest = ['sx', 'sy', 'tx', 'ty', 'p'].every(ax => Math.abs(st.sp[ax].v - st.target[ax]) < 0.0008 && Math.abs(st.sp[ax].vel) < 0.002);
      if (rest && !st.held) {
        el.style.scale = st.prevScale || ''; el.style.translate = st.prevTranslate || '';
        el.style.setProperty('--lg-press', '0');
        if (st.dispNode) st.dispNode.setAttribute('scale', st.baseScale);
        springs.delete(st);
      }
    }
    if (springs.size) raf = requestAnimationFrame(tick);
  }
  const kick = st => { if (!springs.has(st)) { st.t = 0; springs.add(st); } if (!raf) raf = requestAnimationFrame(tick); };
  function initSprings(st) {
    if (st.sp) return;
    st.sp = { sx: { v: 1, vel: 0 }, sy: { v: 1, vel: 0 }, tx: { v: 0, vel: 0 }, ty: { v: 0, vel: 0 }, p: { v: 0, vel: 0 } };
    st.target = { sx: 1, sy: 1, tx: 0, ty: 0, p: 0 };
  }
  function growFor(el) {
    const r = el.getBoundingClientRect(), s = Math.max(r.width, r.height);
    // small controls swell a lot (iOS 26 style), wide ones only a little
    return s < 56 ? 1.12 : s < 120 ? 1.07 : s < 260 ? 1.04 : 1.02;
  }
  function press(st, e) {
    if (RM.matches) { st.el.style.setProperty('--lg-press', '1'); return; }
    initSprings(st);
    if (!springs.has(st)) { st.prevScale = st.el.style.scale; st.prevTranslate = st.el.style.translate; }
    const r = st.el.getBoundingClientRect();
    st.rect = r; st.ox = e ? e.clientX : r.left + r.width / 2; st.oy = e ? e.clientY : r.top + r.height / 2;
    st.grow = growFor(st.el);
    st.held = true;
    st.target.sx = st.target.sy = st.grow; st.target.p = 1;
    setGlow(st, st.ox, st.oy);
    kick(st);
  }
  function setGlow(st, x, y) {
    const r = st.rect; if (!r) return;
    st.el.style.setProperty('--lg-px', ((x - r.left) / r.width * 100).toFixed(1) + '%');
    st.el.style.setProperty('--lg-py', ((y - r.top) / r.height * 100).toFixed(1) + '%');
  }
  function drag(st, e) {
    if (!st.held || RM.matches) return;
    // rubber-band toward the finger: follows a little, stretches along the pull, never far
    const dx = e.clientX - st.ox, dy = e.clientY - st.oy;
    const band = (d, lim) => lim * Math.tanh(d / (lim * 4));
    const lim = Math.min(14, Math.max(6, Math.min(st.rect.width, st.rect.height) * 0.25));
    st.target.tx = band(dx, lim); st.target.ty = band(dy, lim);
    const pull = Math.min(1, Math.hypot(dx, dy) / 120), ang = Math.atan2(Math.abs(dy), Math.abs(dx));
    const stretch = 0.10 * pull;
    st.target.sx = st.grow * (1 + stretch * Math.cos(ang) - stretch * 0.5 * Math.sin(ang));
    st.target.sy = st.grow * (1 + stretch * Math.sin(ang) - stretch * 0.5 * Math.cos(ang));
    setGlow(st, e.clientX, e.clientY);
    kick(st);
  }
  function release(st) {
    if (RM.matches) { st.el.style.setProperty('--lg-press', '0'); return; }
    if (!st.held || !st.sp) return;
    st.held = false;
    st.target = { sx: 1, sy: 1, tx: 0, ty: 0, p: 0 };
    // squash-and-stretch kick so it jiggles back like jelly
    st.sp.sx.vel += 2.2; st.sp.sy.vel -= 2.6;
    kick(st);
  }
  const wired = new WeakSet();
  function wirePress(el) {
    el.classList.add('lg-ctl');
    if (wired.has(el)) return;   // listeners survive off()/on(); state is looked up live
    wired.add(el);
    const g = () => { const st = S.get(el); return st && !el.disabled ? st : null; };
    const up = () => { const st = S.get(el); if (st) release(st); };
    el.addEventListener('pointerdown', e => { const st = g(); if (st && e.button === 0) press(st, e); }, { passive: true });
    el.addEventListener('pointermove', e => { const st = S.get(el); if (st) drag(st, e); }, { passive: true });
    ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture', 'blur'].forEach(t => el.addEventListener(t, up, { passive: true }));
    el.addEventListener('keydown', e => { const st = g(); if (st && st.kind === 'control' && (e.key === ' ' || e.key === 'Enter') && !e.repeat) press(st, null); });
    el.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') up(); });
  }

  /* ---------- lifecycle ---------- */
  let roTimer = 0; const roQueue = new Set();
  const ro = 'ResizeObserver' in W ? new ResizeObserver(ents => {
    ents.forEach(en => roQueue.add(en.target));
    clearTimeout(roTimer);
    roTimer = setTimeout(() => { roQueue.forEach(el => { const st = S.get(el); if (st && st.refract) buildFilter(el, st); }); roQueue.clear(); }, 90);
  }) : { observe() {}, unobserve() {} };

  function scan(root) {
    root = root || D.body; if (!root || !root.querySelectorAll) return;
    const pick = (sel, kind) => {
      if (root.matches && root.matches(sel)) attach(root, kind);
      root.querySelectorAll(sel).forEach(el => attach(el, kind));
    };
    pick(PANELS, 'panel');
    pick(FIELDS, 'field');
    pick(CONTROLS, 'control');
    // everything else that looks like a card/bubble/chip
    const all = root.querySelectorAll('div,section,article,li,span,label,a,form,ul,ol');
    let n = 0;
    for (const el of all) {
      if (S.has(el) || el.closest(SKIP)) continue;
      if (++n > 1500) break;
      if (eligibleAuto(el)) attach(el, el.matches('a,label,span') ? 'control' : 'panel');
    }
  }

  function off() {
    live.forEach(el => {
      const st = S.get(el); if (!st) return;
      dropFilter(st); ro.unobserve(el);
      el.classList.remove('lg', 'lg-p', 'lg-d', 'lg-lite', 'lg-shadow', 'lg-ctl');
      ['--lg-bf', '--lg-tint', '--lg-frost', '--lg-press', '--lg-px', '--lg-py'].forEach(p => el.style.removeProperty(p));
      if (st.setPos) el.style.position = st.prev.pos;
      el.style.scale = ''; el.style.translate = '';
      S.delete(el);
    });
    live.clear(); backdropCount = refractCount = 0;
    if (mo) mo.disconnect();
    if (amo) amo.disconnect();
    if (styleEl) styleEl.remove(), styleEl = null;
  }

  let styleEl = null, mo = null, amo = null, pending = new Set(), moTimer = 0;
  function on() {
    if (!styleEl) { styleEl = D.createElement('style'); styleEl.id = 'liquid-glass-css'; styleEl.textContent = css; D.head.appendChild(styleEl); }
    detectScheme();
    scan(D.body);
    mo = new MutationObserver(muts => {
      for (const m of muts) {
        m.addedNodes.forEach(n => n.nodeType === 1 && pending.add(n));
        m.removedNodes.forEach(n => {
          if (n.nodeType !== 1) return;
          const gone = [n, ...(n.querySelectorAll ? n.querySelectorAll('.lg') : [])];
          gone.forEach(el => {
            const st = S.get(el); if (!st || el.isConnected) return;
            if (st.filter) { dropFilter(st); refractCount--; }
            if (!st.lite) backdropCount--;
            ro.unobserve(el); live.delete(el); S.delete(el); springs.delete(st);
          });
        });
      }
      clearTimeout(moTimer);
      moTimer = setTimeout(() => { pending.forEach(n => n.isConnected && scan(n)); pending.clear(); }, 60);
    });
    mo.observe(D.body, { childList: true, subtree: true });
    amo = new MutationObserver(muts => {
      for (const m of muts) {
        const t = m.target;
        if (t.nodeType !== 1 || t.closest('svg')) continue;
        if (m.attributeName === 'style' && S.has(t)) continue;   // our own press/tint writes
        pending.add(t);
      }
      clearTimeout(moTimer);
      moTimer = setTimeout(() => { pending.forEach(n => n.isConnected && scan(n)); pending.clear(); }, 80);
    });
    amo.observe(D.body, { attributes: true, subtree: true, attributeFilter: ['class', 'hidden', 'open', 'style', 'aria-hidden'] });
  }

  W.LiquidGlass = { scan, off, on, version: '1.2.0' };
  if (OFF) return;
  // theme switch (class/attr on <html>) → re-tint
  new MutationObserver(() => {
    const was = D.documentElement.dataset.lgScheme; detectScheme();
    if (styleEl && was !== D.documentElement.dataset.lgScheme) { off(); on(); }
  }).observe(D.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', on); else on();
  RT.addEventListener && RT.addEventListener('change', () => { if (styleEl) { off(); on(); } });
})();
