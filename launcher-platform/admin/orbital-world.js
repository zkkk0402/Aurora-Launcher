// Real-time illustration for the workspace headers.
(() => {
  const palettes = {
    '01': [[25, 16, 63], [86, 54, 166], [177, 115, 255], [255, 202, 244]],
    '02': [[5, 37, 61], [10, 105, 137], [42, 211, 207], [197, 255, 217]],
    '03': [[60, 23, 41], [164, 64, 65], [255, 151, 81], [255, 230, 169]],
  };
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const worlds = new Map();
  const N = 192, TW = 512, TH = 256;
  const samples = [];
  const textureCache = new Map();
  const sphere = document.createElement('canvas');
  sphere.width = sphere.height = N;
  const sphereCtx = sphere.getContext('2d');
  if (!sphereCtx) return;
  const pixels = sphereCtx.createImageData(N, N);
  const clamp = (x) => Math.max(0, Math.min(1, x));
  function hash(x, y) {
    const n = Math.sin(x * 127.1 + y * 311.7 + 41.3) * 43758.5453;
    return n - Math.floor(n);
  }
  function noise(x, y) {
    const ix = Math.floor(x), iy = Math.floor(y);
    let a = x - ix, b = y - iy;
    a = a * a * (3 - 2 * a); b = b * b * (3 - 2 * b);
    return (hash(ix, iy) * (1-a) + hash(ix+1, iy) * a) * (1-b) +
      (hash(ix, iy+1) * (1-a) + hash(ix+1, iy+1) * a) * b;
  }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const nx = (x + .5 - N/2) / (N/2), ny = (y + .5 - N/2) / (N/2);
    const d = nx*nx + ny*ny;
    if (d >= 1) continue;
    const nz = Math.sqrt(1-d);
    const light = clamp(-nx * .47 - ny * .50 + nz * .76);
    samples.push({
      i: (y*N+x)*4,
      u: Math.floor((Math.atan2(nx, nz) / (2*Math.PI) + .5) * TW),
      v: Math.min(TH-1, Math.floor((Math.asin(ny) / Math.PI + .5) * TH)),
      shade: .13 + .95 * light,
      rim: Math.pow(1-nz, 3) * (.28 + .72 * light),
    });
  }
  function texture(id) {
    if (textureCache.has(id)) return textureCache.get(id);
    const palette = palettes[id] || palettes['01'];
    const data = new Uint8ClampedArray(TW*TH*3);
    for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
      const warp = noise(x/54, y/32) * 13 + noise(x/19, y/14) * 4;
      const band = .5 + .5 * Math.sin(y*.19 + warp);
      const cloud = noise(x/23, (y+warp)/9) * .55 + noise(x/7, y/4) * .3 + noise(x/3, y/2) * .15;
      const t = clamp(.12 + band*.32 + cloud*.62) * 2.99;
      const p = Math.floor(t), f = t-p, i = (y*TW+x)*3;
      for (let c = 0; c < 3; c++) data[i+c] = palette[p][c]*(1-f) + palette[p+1][c]*f;
    }
    textureCache.set(id, data);
    return data;
  }
  function planet(id, time) {
    const tex = texture(id), out = pixels.data, tint = (palettes[id] || palettes['01'])[2];
    const shift = Math.floor(time * 20) % TW;
    for (const s of samples) {
      const t = (s.v*TW + (s.u+shift)%TW)*3;
      out[s.i] = tex[t]*s.shade + tint[0]*s.rim*.7;
      out[s.i+1] = tex[t+1]*s.shade + tint[1]*s.rim*.7;
      out[s.i+2] = tex[t+2]*s.shade + tint[2]*s.rim*.7;
      out[s.i+3] = 255;
    }
    sphereCtx.putImageData(pixels, 0, 0);
  }
  function paint(world, time) {
    const { ctx, width, height, id } = world;
    if (!width || !height) return;
    const color = id === '02' ? '67,237,226' : id === '03' ? '255,166,94' : '179,133,255';
    const scale = Math.min(width/480, height/285);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate((width-480*scale)/2, (height-285*scale)/2);
    ctx.scale(scale, scale);
    const cx = 254, cy = 137, r = 83;
    function glow(x,y,radius,alpha) {
      const g = ctx.createRadialGradient(x,y,0,x,y,radius);
      g.addColorStop(0, 'rgba('+color+','+alpha+')');
      g.addColorStop(1, 'rgba('+color+',0)');
      ctx.fillStyle = g; ctx.fillRect(x-radius,y-radius,radius*2,radius*2);
    }
    glow(cx,cy,147,.34);
    ctx.strokeStyle = 'rgba('+color+',.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([2,6]);
    for (const radius of [108,130,148]) {
      ctx.beginPath(); ctx.arc(cx,cy,radius,0,Math.PI*2); ctx.stroke();
    }
    ctx.setLineDash([]);
    // A rotating scan sector and calibration marks around the orbital field.
    const scan = time * .48;
    for (let i=0; i<36; i++) {
      const a=i*Math.PI/18;
      ctx.strokeStyle = 'rgba('+color+','+(i%3 === 0 ? .55 : .22)+')';
      ctx.lineWidth = i%3 === 0 ? 1.5 : .8;
      ctx.beginPath();
      ctx.moveTo(cx+Math.cos(a)*141,cy+Math.sin(a)*141);
      ctx.lineTo(cx+Math.cos(a)*(i%3 === 0 ? 148 : 145),cy+Math.sin(a)*(i%3 === 0 ? 148 : 145));
      ctx.stroke();
    }
    for (let i=0; i<12; i++) {
      ctx.strokeStyle='rgba('+color+','+(.06+i*.052)+')';
      ctx.lineWidth=2;
      ctx.beginPath(); ctx.arc(cx,cy,130,scan+i*.035,scan+(i+1)*.035); ctx.stroke();
    }
    function rings(front) {
      ctx.save(); ctx.translate(cx,cy); ctx.rotate(-.27);
      for (let i=0; i<19; i++) {
        const rx=103+i*3.1, ry=rx*.31;
        ctx.strokeStyle = 'rgba('+color+','+(i%4 === 0 ? .7 : .22)+')';
        ctx.lineWidth = i%4 === 0 ? 1.4 : .75;
        ctx.beginPath(); ctx.ellipse(0,0,rx,ry,0,front ? 0 : Math.PI,front ? Math.PI : Math.PI*2);
        ctx.stroke();
      }
      ctx.restore();
    }
    rings(false);
    glow(cx-r*.35,cy-r*.4,105,.24);
    planet(id,time);
    ctx.drawImage(sphere,cx-r,cy-r,r*2,r*2);
    ctx.strokeStyle = 'rgba('+color+',.85)';
    ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(cx,cy,r,Math.PI*1.03,Math.PI*1.84); ctx.stroke();
    const flareX=cx-r*.47, flareY=cy-r*.74;
    glow(flareX,flareY,22,.95);
    ctx.fillStyle='rgba(235,240,255,.9)';
    ctx.fillRect(flareX-8,flareY-.6,16,1.2);
    ctx.fillRect(flareX-.6,flareY-6,1.2,12);
    rings(true);
    for (let i=0; i<3; i++) {
      const a=time*(.48+i*.06)+i*2.15, rx=111+i*13, ry=rx*.31;
      const x=rx*Math.cos(a), y=ry*Math.sin(a);
      const px=cx+x*Math.cos(-.27)-y*Math.sin(-.27);
      const py=cy+x*Math.sin(-.27)+y*Math.cos(-.27);
      glow(px,py,12,.8);
      ctx.fillStyle='#fff'; ctx.beginPath(); ctx.arc(px,py,2.4,0,Math.PI*2); ctx.fill();
    }
    ctx.restore();
  }
  function scan() {
    for (const [canvas, world] of worlds) {
      if (!canvas.isConnected) { observer.unobserve(canvas); worlds.delete(canvas); }
    }
    document.querySelectorAll('.world-canvas').forEach((canvas) => {
      if (worlds.has(canvas)) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      worlds.set(canvas, { ctx, id: canvas.parentElement.dataset.world, width: 0, height: 0 });
      observer.observe(canvas);
    });
  }
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const canvas = entry.target, world = worlds.get(canvas);
      if (!world) continue;
      const { width, height } = entry.contentRect, dpr = Math.min(devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width*dpr); canvas.height = Math.round(height*dpr);
      world.width=width; world.height=height;
      world.ctx.setTransform(dpr,0,0,dpr,0,0);
      paint(world,0);
    }
  });
  new MutationObserver((records) => {
    const hasWorld = (node) => node.nodeType === 1 &&
      (node.matches?.('.world-canvas') || node.querySelector?.('.world-canvas'));
    if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some(hasWorld))) scan();
  }).observe(document.body, { childList: true, subtree: true });
  scan();
  let frame=0, last=0, time=0;
  function tick(now) {
    frame=0;
    if (document.hidden || motion.matches || document.documentElement.classList.contains('motion-off')) return;
    if (now-last >= 42) {
      time += last ? Math.min((now-last)/1000,.1) : 0;
      last=now;
      for (const world of worlds.values()) paint(world,time);
    }
    frame=requestAnimationFrame(tick);
  }
  function sync() {
    if (frame) cancelAnimationFrame(frame);
    frame=0; last=0;
    if (!document.hidden && !motion.matches && !document.documentElement.classList.contains('motion-off')) {
      frame=requestAnimationFrame(tick);
    }
  }
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange',sync);
  motion.addEventListener('change',sync);
  sync();
})();
