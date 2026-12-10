// Dragons de Rouen intro: fire-ember canvas + sequencing. Plain script (no module)
// so it starts as early as possible and never blocks the app if it fails.
(function () {
  const splash = document.getElementById("dragons-splash");
  if (!splash) return;

  const body = document.body;
  const DURATION_MS = 3000;
  const IMPACT_MS = 1000;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  body.classList.add("splash-active");

  const canvas = splash.querySelector(".dragons-splash__embers");
  const ctx = canvas.getContext("2d");
  let w = 0;
  let h = 0;
  let dpr = 1;
  let particles = [];
  let raf = 0;
  let start = 0;
  let burst = false;
  let done = false;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  const PALETTE = ["252,181,63", "255,210,100", "199,85,0", "255,240,190"];

  function spawnRising() {
    particles.push({
      x: Math.random() * w,
      y: h + 10,
      vx: (Math.random() - 0.5) * 0.6,
      vy: -(0.8 + Math.random() * 2.2),
      r: 0.8 + Math.random() * 2.4,
      life: 0,
      max: 120 + Math.random() * 120,
      c: PALETTE[(Math.random() * PALETTE.length) | 0],
      wob: Math.random() * Math.PI * 2,
    });
  }

  function spawnBurst() {
    const cx = w / 2;
    const cy = h * 0.44;
    for (let i = 0; i < 220; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 2 + Math.random() * 9;
      particles.push({
        x: cx,
        y: cy,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s - 1,
        r: 0.8 + Math.random() * 2.8,
        life: 0,
        max: 60 + Math.random() * 70,
        c: PALETTE[(Math.random() * PALETTE.length) | 0],
        wob: 0,
        drag: 0.965,
      });
    }
  }

  function frame(t) {
    if (!start) start = t;
    const elapsed = t - start;

    if (!burst && elapsed >= IMPACT_MS) {
      burst = true;
      spawnBurst();
    }

    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";

    const rate = elapsed < IMPACT_MS ? 2 : 5;
    for (let i = 0; i < rate; i++) spawnRising();

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life++;
      if (p.drag) {
        p.vx *= p.drag;
        p.vy = p.vy * p.drag - 0.02;
      } else {
        p.wob += 0.05;
        p.vx += Math.sin(p.wob) * 0.03;
      }
      p.x += p.vx;
      p.y += p.vy;
      const k = 1 - p.life / p.max;
      if (k <= 0 || p.y < -20) {
        particles.splice(i, 1);
        continue;
      }
      const r = p.r * (0.5 + k);
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 4);
      g.addColorStop(0, `rgba(${p.c},${k})`);
      g.addColorStop(1, `rgba(${p.c},0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r * 4, 0, Math.PI * 2);
      ctx.fill();
    }

    if (!done) raf = requestAnimationFrame(frame);
  }

  function finish() {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    splash.classList.add("is-leaving");
    body.classList.remove("splash-active");
    body.classList.add("splash-revealing");
    const cleanup = () => {
      splash.remove();
      body.classList.remove("splash-revealing");
    };
    splash.addEventListener("animationend", (e) => {
      if (e.target === splash) cleanup();
    });
    setTimeout(cleanup, 1200);
  }

  if (reduced) {
    setTimeout(finish, 600);
  } else {
    resize();
    window.addEventListener("resize", resize);
    raf = requestAnimationFrame(frame);
    setTimeout(finish, DURATION_MS);
  }

  splash.addEventListener("click", finish);
  window.addEventListener("keydown", finish, { once: true });
})();
