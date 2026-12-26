// Adapted from bilalgursen/liquid-glass controls/glass/refractionMap.ts (MIT, see SOURCES.md).
// The only scenery behind the input is our ribbon. Bend its geometry directly rather
// than rasterizing the entire page into a texture. Coordinates are in CSS pixels.
function bend(px, py, hx, hy, radius) {
  const dx = Math.abs(px) - hx + radius;
  const dy = Math.abs(py) - hy + radius;
  const d = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
  const ratio = Math.max(1 - Math.abs(d) / Math.min(hx, hy), 0);
  const t = Math.min(Math.max((1.5 - d) / 2, 0), 1);
  const k = ratio ** 8 * t * t * (3 - 2 * t);
  // Forward displacement of the ribbon, opposite the shader's sample direction.
  const length = Math.max(Math.hypot(px, py), 0.0001);
  return [px + px / length * k * radius * .65, py + py / length * k * radius * .48];
}

export function mountGlass(card) {
  const ribbon = card.querySelector('.ribbon');
  const observer = new ResizeObserver(([entry]) => {
    const { inlineSize, blockSize } = entry.borderBoxSize[0];
    const hx = inlineSize / 2, hy = blockSize / 2;
    if (!hx || !hy) return;
    const radius = Math.min(parseFloat(getComputedStyle(card).borderTopLeftRadius), hx, hy);
    const lines = [];
    for (let band = 0; band < 3; band++) {
      const points = [];
      for (let x = -hx; x <= hx + 2; x += 2) {
        const y = hy * (.54 * Math.sin(3.8 * x / hx + band * .34) + .23 - band * .23);
        const [u, v] = bend(x, y, hx, hy, radius);
        points.push(`${(u + hx).toFixed(1)},${(v + hy).toFixed(1)}`);
      }
      lines.push('M' + points.join(' '));
    }
    ribbon.setAttribute('d', lines.join(''));
  });
  observer.observe(card, { box: 'border-box' });
  return () => observer.disconnect();
}
