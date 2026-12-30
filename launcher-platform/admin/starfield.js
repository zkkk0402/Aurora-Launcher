// Decorative, local canvas background. No external assets or timers while hidden.
(() => {
  const canvas = document.getElementById('starfield');
  const ctx = canvas?.getContext('2d', { alpha: false });
  if (!ctx) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let enabled = !reduced.matches;
  let width = 0, height = 0, stars = [], frame = 0, last = 0, elapsed = 0;
  let targetX = 0, targetY = 0, offsetX = 0, offsetY = 0;
  let nebula, shooting = [], nextShoot = 2.5;

  function makeNebula() {
    const layer = document.createElement('canvas');
    layer.width = Math.ceil(width / 2);
    layer.height = Math.ceil(height / 2);
    const paint = layer.getContext('2d');
    const w = layer.width, h = layer.height;
    paint.fillStyle = '#070916';
    paint.fillRect(0, 0, w, h);
    function glow(x, y, rx, ry, angle, color) {
      paint.save();
      paint.translate(x * w, y * h);
      paint.rotate(angle);
      paint.scale(rx * w, ry * h);
      const gradient = paint.createRadialGradient(0, 0, 0, 0, 0, 1);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, 'rgba(0,0,0,0)');
      paint.fillStyle = gradient;
      paint.fillRect(-1, -1, 2, 2);
      paint.restore();
    }
    glow(.78, .12, .65, .42, -.32, 'rgba(83,48,153,.53)');
    glow(.55, .33, .54, .17, -.48, 'rgba(51,63,142,.40)');
    glow(.88, .66, .48, .25, -.55, 'rgba(22,99,132,.34)');
    glow(.26, .85, .42, .22, -.35, 'rgba(60,37,110,.37)');
    glow(.93, .38, .32, .20, -.6, 'rgba(139,44,114,.40)');
    // Cache a turbulent, multicolour cloud texture at low resolution.
    const cloud = document.createElement('canvas');
    cloud.width = Math.min(420, w);
    cloud.height = Math.min(260, h);
    const cc = cloud.getContext('2d');
    const image = cc.createImageData(cloud.width, cloud.height);
    const hash = (x, y) => {
      let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
    };
    function noise(x, y) {
      const ix = Math.floor(x), iy = Math.floor(y);
      let a = x-ix, b = y-iy;
      a = a*a*(3-2*a); b = b*b*(3-2*b);
      return (hash(ix,iy)*(1-a)+hash(ix+1,iy)*a)*(1-b) +
        (hash(ix,iy+1)*(1-a)+hash(ix+1,iy+1)*a)*b;
    }
    for (let y=0; y<cloud.height; y++) for (let x=0; x<cloud.width; x++) {
      const u=x/cloud.width, v=y/cloud.height;
      const warp=noise(u*5+9,v*5+3);
      const n=noise(u*7+warp*2,v*7)*.53 + noise(u*17,v*17+warp)*.29 +
        noise(u*39,v*39)*.13 + noise(u*91,v*91)*.05;
      const band=Math.exp(-Math.pow((v-(.86-u*.68+Math.sin(u*7)*.075))/.19,2));
      const density=Math.max(0,n-.24)*band;
      const i=(y*cloud.width+x)*4;
      image.data[i]=95+100*warp;
      image.data[i+1]=65+95*(1-warp);
      image.data[i+2]=230;
      image.data[i+3]=Math.min(190,density*255);
    }
    cc.putImageData(image,0,0);
    paint.globalCompositeOperation = 'screen';
    paint.drawImage(cloud,0,0,w,h);
    paint.globalCompositeOperation = 'source-over';
    // Fine dust along the galactic plane is cached with the nebula.
    let seed = 19371;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 4200; i++) {
      const x = random();
      const scatter = (random() + random() + random() + random() - 2) * .14;
      const y = .86 - x * .68 + Math.sin(x * 8) * .055 + scatter;
      paint.fillStyle = 'rgba(181,183,255,' + (.025 + random() * .095) + ')';
      const size = .4 + random() * .9;
      paint.fillRect(x * w, y * h, size, size);
    }
    return layer;
  }
  function resize() {
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    nebula = makeNebula();
    const count = Math.min(650, Math.round(width * height / 2700));
    stars = Array.from({ length: count }, () => ({
      x: Math.random() * width, y: Math.random() * height,
      size: .35 + Math.random() ** 3 * 1.5,
      depth: .25 + Math.random() * .75,
      phase: Math.random() * Math.PI * 2,
      speed: .5 + Math.random() * 1.2,
      color: ['#c5d8ff', '#e4d4ff', '#81dfff', '#ffffff'][Math.floor(Math.random() * 4)],
    }));
    draw();
  }
  function draw() {
    // Overscan keeps the nebula visible at the edges during parallax.
    const drift = enabled ? Math.sin(elapsed * .24) * 24 : 0;
    const rise = enabled ? Math.sin(elapsed * .18) * 12 : 0;
    ctx.drawImage(nebula, -42 + drift + offsetX * .3, -30 + rise + offsetY * .3, width + 84, height + 60);
    for (const star of stars) {
      const x = ((star.x + (offsetX + elapsed * .85) * star.depth + width) % width);
      const y = ((star.y + (offsetY + elapsed * .24) * star.depth + height) % height);
      ctx.globalAlpha = .30 + .7 * (0.5 + 0.5 * Math.sin(star.phase + elapsed * star.speed));
      ctx.fillStyle = star.color;
      ctx.beginPath();
      ctx.arc(x, y, star.size, 0, Math.PI * 2);
      ctx.fill();
      if (star.size > 1.55) {
        ctx.globalAlpha *= .35;
        ctx.fillRect(x - 3, y - .5, 6, 1);
        ctx.fillRect(x - .5, y - 3, 1, 6);
      }
    }
    ctx.globalAlpha = 1;
    for (const meteor of shooting) {
      const t = (elapsed - meteor.start) / 1.05;
      if (t < 1) {
        const x = meteor.x + t * 440, y = meteor.y + t * 155;
        const tail = ctx.createLinearGradient(x - 150, y - 53, x, y);
        tail.addColorStop(0, 'rgba(143,170,255,0)');
        tail.addColorStop(1, 'rgba(210,225,255,' + Math.sin(t * Math.PI) + ')');
        ctx.strokeStyle = tail;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x - 150, y - 53); ctx.lineTo(x, y); ctx.stroke();
      }
    }
    shooting = shooting.filter((m) => elapsed - m.start < 1.05);
  }
  function tick(time) {
    frame = 0;
    if (!enabled || document.hidden) { last = 0; return; }
    if (!last || time - last >= 33) {
      const dt = last ? Math.min((time - last) / 1000, .1) : 0;
      last = time;
      elapsed += dt;
      offsetX += (targetX - offsetX) * .09;
      offsetY += (targetY - offsetY) * .09;
      if (elapsed >= nextShoot) {
        shooting.push({ x: Math.random() * width * .75, y: Math.random() * height * .55, start: elapsed });
        nextShoot = elapsed + 3.5 + Math.random() * 4;
      }
      draw();
    }
    frame = requestAnimationFrame(tick);
  }
  function syncMotion() {
    enabled = !reduced.matches && !document.documentElement.classList.contains('motion-off');
    if (frame) cancelAnimationFrame(frame);
    frame = 0; last = 0;
    if (enabled && !document.hidden) frame = requestAnimationFrame(tick);
    else {
      targetX = targetY = offsetX = offsetY = 0;
      shooting = [];
      draw();
    }
  }
  window.addEventListener('pointermove', (event) => {
    if (!enabled || event.pointerType !== 'mouse') return;
    targetX = (event.clientX / width - .5) * 20;
    targetY = (event.clientY / height - .5) * 14;
  }, { passive: true });
  document.addEventListener('pointerleave', () => { targetX = targetY = 0; });
  document.addEventListener('visibilitychange', syncMotion);
  reduced.addEventListener('change', syncMotion);
  new MutationObserver(syncMotion).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', resize, { passive: true });
  resize();
  syncMotion();
})();
