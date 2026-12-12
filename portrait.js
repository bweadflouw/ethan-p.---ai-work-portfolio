// Live pencil-sketch portrait that turns toward the cursor.
// Reads one transparent-background image, scatters short pencil strokes along its shading,
// and sorts them into depth layers (body, hair, face, features). Each layer is pre-drawn in a
// few slightly different "boil" frames. Moving the layers by different amounts (parallax)
// makes the head look like it turns, so no extra pose images are needed.
// Falls back to the static <img> if anything fails.
(function () {
  const canvas = document.querySelector("canvas.portrait-live");
  if (!canvas || !canvas.getContext) return;
  const wrap = canvas.parentElement;
  const SRC = canvas.dataset.src;
  // face ellipse in 0..1 image coords: cx, cy, rx, ry (measured from the avatar)
  const FACE = (canvas.dataset.face || "0.5,0.43,0.22,0.21").split(",").map(Number);
  const CHIN_Y = FACE[1] + FACE[3] * 1.0;
  // eye centres in 0..1 image coords: lx, ly, rx, ry (measured from the avatar)
  const EYES = (canvas.dataset.eyes || "0.383,0.383,0.615,0.383").split(",").map(Number);
  const EYE_RX = 0.055, EYE_RY = 0.032, IRIS_R = 0.026;
  const PIVOT = [0.5, CHIN_Y + 0.04];             // the head turns and tilts around the neck
  const INK = "#1b1b18";
  const ACCENT = "#5c6e34";        // used where the source is green (the shirt)
  const FRAMES = 3;                // boil frames
  const FPS = 7;                   // boil speed: hand-drawn feel, not smooth video
  // layers: 0 body, 1 hair and ears, 2 outer face, 3 inner face, 4 irises.
  // depth = how far a layer slides when the head turns (closer to the viewer slides more)
  const DEPTH = [0.1, 0.45, 0.8, 1, 1];
  const MAX_X = 0.03, MAX_Y = 0.02;                 // slide of the front layer, as a share of width
  const ROLL = 0.07;                                // head tilt in radians at a full turn (about 4 degrees)
  const IRIS_X = 0.016, IRIS_Y = 0.008;             // how far the irises travel inside the eyes
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canHover = window.matchMedia("(hover: hover)").matches;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function analyse(img) {
    const W = 240, H = 300;                       // analysis grid (4:5)
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(img, 0, 0, W, H);
    const d = x.getImageData(0, 0, W, H).data;    // throws if the image is cross-origin
    const n = W * H;
    const lum = new Float32Array(n), alpha = new Float32Array(n), green = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = d[4 * i], g = d[4 * i + 1], b = d[4 * i + 2];
      alpha[i] = d[4 * i + 3] / 255;
      lum[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      green[i] = g >= r * 0.9 && g > b * 1.3 ? 1 : 0;   // olive shirt; skin has much less green than red
    }
    // stretch contrast inside the figure
    const vals = [];
    for (let i = 0; i < n; i += 3) if (alpha[i] > 0.6) vals.push(lum[i]);
    vals.sort((a, b) => a - b);
    const lo = vals[Math.floor(vals.length * 0.02)] || 0, hi = vals[Math.floor(vals.length * 0.98)] || 1;
    const dark = new Float32Array(n);
    for (let i = 0; i < n; i++) dark[i] = Math.pow(clamp((hi - lum[i]) / (hi - lo || 1), 0, 1), 1.7) * alpha[i];
    // light blur, then gradient direction for stroke angles
    const blur = new Float32Array(n);
    for (let y = 1; y < H - 1; y++) for (let xx = 1; xx < W - 1; xx++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += dark[(y + dy) * W + xx + dx];
      blur[y * W + xx] = s / 9;
    }
    const ang = new Float32Array(n), edge = new Float32Array(n);
    let maxM = 1e-6;
    for (let y = 1; y < H - 1; y++) for (let xx = 1; xx < W - 1; xx++) {
      const i = y * W + xx;
      const gx = blur[i + 1] - blur[i - 1], gy = blur[i + W] - blur[i - W];
      ang[i] = Math.atan2(gy, gx) + Math.PI / 2;  // run along the contour, not across it
      edge[i] = Math.hypot(gx, gy);
      if (edge[i] > maxM) maxM = edge[i];
    }
    for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
      const i = y * W + xx;
      // the blur leaves a zero ring at the border; ignore gradients next to it so no false edge line appears
      edge[i] = (y < 3 || y > H - 4 || xx < 3 || xx > W - 4) ? 0 : clamp(edge[i] / (0.4 * maxM), 0, 1);
    }
    return { W, H, dark, alpha, green, ang, edge };
  }

  // which layer a point belongs to
  function layerOf(nx, ny) {
    for (let e = 0; e < 4; e += 2) {
      const dx = nx - EYES[e], dy = ny - EYES[e + 1];
      if (dx * dx + dy * dy < IRIS_R * IRIS_R) return 4;          // iris and pupil
    }
    const ex = (nx - FACE[0]) / FACE[2], ey = (ny - FACE[1]) / FACE[3];
    const r2 = ex * ex + ey * ey;
    if (r2 < 1) return r2 < 0.4 ? 3 : 2;            // inner face (eyes, nose, mouth) / outer face
    if (ny < CHIN_Y + 0.02) return 1;               // hair and ears
    return 0;                                       // neck, shoulders, shirt
  }

  function makeStrokes(m, count) {
    const out = [];
    let tries = 0;
    while (out.length < count && tries++ < count * 12) {
      const xx = Math.random() * m.W, y = Math.random() * m.H;
      const i = (y | 0) * m.W + (xx | 0);
      if (m.alpha[i] < 0.5) continue;
      const want = 0.015 + 0.9 * m.dark[i] + 0.45 * m.edge[i];
      if (Math.random() > want) continue;
      const hatch = m.dark[i] > 0.7 && Math.random() < 0.35;  // cross-hatch in the darkest areas
      const nx = xx / m.W, ny = y / m.H;
      out.push({
        x: nx, y: ny, layer: layerOf(nx, ny),
        a: m.ang[i] + (hatch ? Math.PI / 2.6 : 0) + (Math.random() - 0.5) * 0.3,
        len: (0.008 + 0.010 * Math.random()) * (1 + 0.5 * m.edge[i]),
        w: 0.5 + 0.6 * m.dark[i] + 0.25 * Math.random(),
        o: clamp(0.25 + 0.7 * m.dark[i] + 0.35 * m.edge[i], 0.2, 0.95),
        g: m.green[i] === 1,
      });
    }
    return out;
  }

  function drawFrame(strokes, size, dpr, seed) {
    const f = document.createElement("canvas");
    f.width = Math.round(size.w * dpr); f.height = Math.round(size.h * dpr);
    const x = f.getContext("2d");
    x.scale(dpr, dpr);
    x.lineCap = "round";
    const S = size.w;                               // stroke length scales with width
    let r = seed * 9301 + 49297;                    // small seeded jitter per frame
    const rnd = () => ((r = (r * 9301 + 49297) % 233280) / 233280) - 0.5;
    for (const s of strokes) {
      const jx = rnd() * 0.003 * S, jy = rnd() * 0.003 * S, ja = rnd() * 0.25;
      const cx = s.x * size.w + jx, cy = s.y * size.h + jy;
      const L = s.len * S / 2, a = s.a + ja;
      const dx = Math.cos(a) * L, dy = Math.sin(a) * L;
      x.strokeStyle = s.g ? ACCENT : INK;
      x.globalAlpha = s.o;
      x.lineWidth = s.w * (S / 320);
      x.beginPath();
      x.moveTo(cx - dx, cy - dy);
      x.quadraticCurveTo(cx + rnd() * L * 0.4, cy + rnd() * L * 0.4, cx + dx, cy + dy);
      x.stroke();
    }
    return f;
  }

  let layers = [], map = null, boil = 0, lastKey = "", size = null;

  // head follows a soft spring (slight overshoot feels natural); eyes are quicker and lead the head
  const head = { x: 0, y: 0, vx: 0, vy: 0 };
  const eyes = { x: 0, y: 0 };
  const body = { x: 0, vx: 0, sway: 0 };          // torso follows the head slowly
  const target = { x: 0, y: 0 };                  // where the viewer is, -1..1
  const glance = { x: 0, y: 0 };                  // small eye flicks so the gaze never freezes
  let blinkUntil = 0, nextBlink = 0, nextGlance = 0, lastMove = 0;

  function build() {
    const w = wrap.clientWidth;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const key = w + "@" + dpr;
    if (!w || !map || key === lastKey) return;      // phones fire resize on scroll; skip if nothing changed
    lastKey = key;
    size = { w, h: Math.round(w * 1.25), dpr };
    canvas.width = Math.round(size.w * dpr);
    canvas.height = Math.round(size.h * dpr);
    const count = Math.round(7000 * clamp((w / 300) ** 2, 0.6, 1.6));
    const strokes = makeStrokes(map, count);
    const nFrames = reduceMotion ? 1 : FRAMES;
    layers = DEPTH.map((depth, li) => {
      const own = strokes.filter((s) => s.layer === li);
      const frames = [];
      for (let k = 0; k < nFrames; k++) frames.push(drawFrame(own, size, dpr, k + 1 + li * 7));
      return { depth, frames };
    });
    paint(0);
    wrap.classList.add("live");                     // only hide the still image once a sketch is drawn
  }

  function eyePath(x, w, h) {
    x.beginPath();
    for (let e = 0; e < 4; e += 2) x.ellipse(EYES[e] * w, EYES[e + 1] * h, EYE_RX * w, EYE_RY * h, 0, 0, Math.PI * 2);
  }

  function paint(t) {
    const x = canvas.getContext("2d");
    const { w, h, dpr } = size;
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.clearRect(0, 0, canvas.width, canvas.height);
    x.setTransform(dpr, 0, 0, dpr, 0, 0);           // draw in CSS pixels from here
    const breath = reduceMotion ? 0 : (Math.sin(t / 1900) + 1) / 2;   // 0 = breathed out, 1 = in
    const frame = (L) => L.frames[boil % L.frames.length];
    const draw = (L, dx, dy) => x.drawImage(frame(L), 0, 0, canvas.width, canvas.height, dx, dy, w, h);

    // body: leans and twists a little toward where the head looks (lagging behind it),
    // shifts its weight side to side, and the shoulders rise on each breath.
    // Everything drawn after this rides on the body, so the head moves with the shoulders.
    x.save();
    const bx = w * 0.5, by = h;                     // pivot at the bottom centre, like the hips
    x.translate(bx + body.x * MAX_X * w * 0.35, by);
    x.rotate(body.x * 0.03 + body.sway * 0.012);
    x.scale(1 - 0.025 * Math.abs(body.x), 1 + 0.012 * breath);
    x.translate(-bx, -by);
    draw(layers[0], 0, 0);

    // head: tilt and slight squash around the neck, then each layer slides by its depth
    x.save();
    const px = PIVOT[0] * w, py = PIVOT[1] * h;
    const bob = window.epBob || 0, sway = window.epSway || 0;   // set by the Christmas music: nod on the beat
    x.translate(px, py + bob * h * 0.014);
    x.rotate(head.x * ROLL - head.y * head.x * 0.02 + sway * 0.045 + bob * 0.012);
    x.scale(1 - 0.03 * Math.abs(head.x), 1 - 0.02 * Math.abs(head.y));
    x.translate(-px, -py);
    for (let li = 1; li <= 3; li++) draw(layers[li], head.x * MAX_X * w * DEPTH[li], head.y * MAX_Y * w * DEPTH[li]);

    // eyes: irises move inside the eye shapes; during a blink they hide behind closed lids
    const fx = head.x * MAX_X * w, fy = head.y * MAX_Y * w;   // the eye sockets ride with the inner face
    if (t < blinkUntil) {
      x.strokeStyle = INK; x.globalAlpha = 0.85; x.lineCap = "round";
      x.lineWidth = Math.max(1, w / 170);
      for (let e = 0; e < 4; e += 2) {
        const cx = EYES[e] * w + fx, cy = EYES[e + 1] * h + fy;
        x.beginPath();
        x.moveTo(cx - EYE_RX * w, cy);
        x.quadraticCurveTo(cx, cy + EYE_RY * h * 0.7, cx + EYE_RX * w, cy);
        x.stroke();
      }
      x.globalAlpha = 1;
    } else {
      x.save();
      x.translate(fx, fy);
      eyePath(x, w, h);
      x.clip();
      draw(layers[4], eyes.x * IRIS_X * w, eyes.y * IRIS_Y * w);
      x.restore();
    }
    x.restore();
    x.restore();                                    // body
  }

  // --- motion -------------------------------------------------------------
  let onScreen = true;                              // pause everything when scrolled out of view
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((e) => { onScreen = e[0].isIntersecting; }).observe(wrap);
  }

  if (!reduceMotion && canHover) {
    window.addEventListener("pointermove", (e) => {
      const r = wrap.getBoundingClientRect();
      const cx = r.left + r.width * EYES[0] / 2 + r.width * EYES[2] / 2, cy = r.top + r.height * EYES[1];
      // full turn when the cursor is about one portrait-width away
      target.x = clamp((e.clientX - cx) / r.width, -1, 1);
      target.y = clamp((e.clientY - cy) / r.width, -1, 1);
      lastMove = performance.now();
    }, { passive: true });
    // cursor left the window: look straight ahead again
    document.addEventListener("mouseout", (e) => { if (!e.relatedTarget) { target.x = 0; target.y = 0; } });
  }

  let lastBoil = 0;
  function tick(t) {
    requestAnimationFrame(tick);
    if (document.hidden || !onScreen || !layers.length) return;

    // no cursor (phones) or cursor resting: let the gaze wander slowly
    const idle = !canHover || t - lastMove > 2500;
    const tx = idle ? Math.sin(t / 3100) * 0.45 + Math.sin(t / 1300) * 0.1 : target.x;
    const ty = idle ? Math.sin(t / 4300) * 0.25 : target.y;

    if (t > nextGlance) {                           // quick eye flick every 1-3 s
      glance.x = (Math.random() - 0.5) * 0.5; glance.y = (Math.random() - 0.5) * 0.3;
      nextGlance = t + 1000 + Math.random() * 2000;
    }
    if (t > nextBlink) {                            // blink every 2.5-6 s, sometimes twice
      blinkUntil = t + 130;
      nextBlink = t + (Math.random() < 0.2 ? 260 : 2500 + Math.random() * 3500);
    }

    // spring for the head (k = pull, d = damping)
    const k = 0.035, d = 0.8;
    head.vx = (head.vx + (tx - head.x) * k) * d; head.x += head.vx;
    head.vy = (head.vy + (ty - head.y) * k) * d; head.y += head.vy;
    // torso follows the head slowly and only part of the way; weight shifts on its own
    body.vx = (body.vx + (head.x * 0.6 - body.x) * 0.012) * 0.9; body.x += body.vx;
    body.sway = Math.sin(t / 5300) * 0.8 + Math.sin(t / 2300) * 0.2;
    // eyes reach the target first, plus the small flick
    eyes.x += (clamp(tx * 1.4 - head.x + glance.x, -1, 1) - eyes.x) * 0.25;
    eyes.y += (clamp(ty * 1.4 - head.y + glance.y, -1, 1) - eyes.y) * 0.25;

    if (t - lastBoil > 1000 / FPS) { boil++; lastBoil = t; }
    paint(t);
  }

  const img = new Image();
  img.onerror = () => console.warn("Live portrait source missing:", SRC);
  img.onload = () => {
    try {
      map = analyse(img);
      build();
      if (!reduceMotion) requestAnimationFrame(tick);
      let t;
      window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(build, 200); });
    } catch (e) {
      console.warn("Live portrait unavailable, showing the still image.", e);
    }
  };
  img.src = SRC;
})();
