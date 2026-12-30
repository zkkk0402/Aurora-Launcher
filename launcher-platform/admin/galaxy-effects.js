(() => {
  const toggle = document.getElementById('motion-toggle');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const fine = window.matchMedia('(pointer: fine)');
  const key = 'aurora.motion.v1';
  let enabled = !reduced.matches;
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null) enabled = saved === 'on' && !reduced.matches;
  } catch { /* Storage may be unavailable. */ }

  function applyMotion() {
    document.documentElement.classList.toggle('motion-off', !enabled);
    if (toggle) {
      toggle.disabled = reduced.matches;
      toggle.setAttribute('aria-pressed', String(enabled));
      toggle.title = reduced.matches ? '系统已启用减少动态效果' : enabled ? '关闭动态效果' : '开启动态效果';
      toggle.setAttribute('aria-label', toggle.title);
    }
  }
  applyMotion();
  toggle?.addEventListener('click', () => {
    enabled = !enabled;
    try { localStorage.setItem(key, enabled ? 'on' : 'off'); } catch { /* ignore */ }
    applyMotion();
  });
  reduced.addEventListener('change', () => {
    if (reduced.matches) {
      enabled = false;
    } else {
      try { enabled = localStorage.getItem(key) !== 'off'; } catch { enabled = true; }
    }
    applyMotion();
  });

  let lit = null;
  let frame = 0;
  let lastTrail = 0;
  let pointer = null;
  const selector = '.card, .ann-card, .upload-drop, .toolbar';
  const nav = document.querySelector('.nav-group');
  let indicator;
  if (nav) {
    indicator = document.createElement('span');
    indicator.className = 'nav-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    nav.appendChild(indicator);
  }
  function alignIndicator() {
    const active = nav?.querySelector('.nav-link.is-active');
    if (!active || !indicator || !active.offsetWidth) return;
    const a = active.getBoundingClientRect(), n = nav.getBoundingClientRect();
    indicator.style.width = a.width * .64 + 'px';
    indicator.style.transform = 'translateX(' + (a.left - n.left + a.width * .18) + 'px)';
  }
  window.addEventListener('aurora:navigate', () => requestAnimationFrame(alignIndicator));
  window.addEventListener('resize', alignIndicator, { passive: true });
  requestAnimationFrame(alignIndicator);
  function update() {
    frame = 0;
    if (!pointer || !enabled || !fine.matches) return;
    const { x, y, target } = pointer;
    const next = target?.closest?.(selector) || null;
    if (lit !== next) {
      lit?.classList.remove('pointer-lit');
      lit = next;
      lit?.classList.add('pointer-lit');
    }
    if (lit) {
      const rect = lit.getBoundingClientRect();
      lit.style.setProperty('--pointer-x', (x - rect.left) + 'px');
      lit.style.setProperty('--pointer-y', (y - rect.top) + 'px');
    }
    const now = performance.now();
    if (now - lastTrail > 34) {
      lastTrail = now;
      for (let i = 0; i < 2; i++) {
        const star = document.createElement('span');
        star.className = 'pointer-star' + (i ? ' pointer-star--cyan' : '');
        star.setAttribute('aria-hidden', 'true');
        star.style.left = x + (Math.random() - .5) * 7 + 'px';
        star.style.top = y + (Math.random() - .5) * 7 + 'px';
        document.body.appendChild(star);
        star.addEventListener('animationend', () => star.remove(), { once: true });
        window.setTimeout(() => star.remove(), 750);
      }
    }
  }
  document.addEventListener('pointermove', (event) => {
    if (!enabled || !fine.matches || event.pointerType !== 'mouse') return;
    pointer = { x: event.clientX, y: event.clientY, target: event.target };
    if (!frame) frame = requestAnimationFrame(update);
  }, { passive: true });
  document.addEventListener('pointerleave', () => {
    lit?.classList.remove('pointer-lit');
    lit = null;
    pointer = null;
  });
  document.addEventListener('pointerdown', (event) => {
    if (!enabled || event.pointerType !== 'mouse' ||
      !event.target?.closest?.('button, a, .upload-drop')) return;
    const ripple = document.createElement('span');
    ripple.className = 'click-pulse';
    ripple.setAttribute('aria-hidden', 'true');
    ripple.style.left = event.clientX + 'px';
    ripple.style.top = event.clientY + 'px';
    document.body.appendChild(ripple);
    ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
    window.setTimeout(() => ripple.remove(), 750);
  }, { passive: true });
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey ||
      event.target?.closest?.('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    const search = document.querySelector('#app-view:not([hidden]) .search-box input');
    if (search) {
      event.preventDefault();
      search.focus();
    }
  });
})();
