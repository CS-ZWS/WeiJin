'use strict';

const padInk = (() => {
  function mix(a, b, t) {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, r: a.r + (b.r - a.r) * t };
  }

  function distanceToSegment(point, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
    return Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy);
  }

  function bounds(paths) {
    const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const path of paths) for (const { x, y, r = 0 } of path) {
      box.left = Math.min(box.left, x - r);
      box.top = Math.min(box.top, y - r);
      box.right = Math.max(box.right, x + r);
      box.bottom = Math.max(box.bottom, y + r);
    }
    return box;
  }

  function overlaps(a, b) {
    return a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
  }

  function stroke(color, paths) {
    return { color, paths, bounds: bounds(paths) };
  }

  function translate(item, dx, dy) {
    return stroke(item.color, item.paths.map((path) => path.map(({ x, y, r }) => ({ x: x + dx, y: y + dy, r }))));
  }

  function draw(context, color, paths) {
    context.beginPath();
    context.fillStyle = color;
    for (const path of paths) {
      for (let i = 0; i < path.length; i++) {
        const b = path[i];
        context.moveTo(b.x + b.r, b.y);
        context.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        const a = path[i - 1];
        if (!a) continue;
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        if (!length) continue;
        const nx = (a.y - b.y) / length, ny = (b.x - a.x) / length;
        context.moveTo(a.x - nx * a.r, a.y - ny * a.r);
        context.lineTo(b.x - nx * b.r, b.y - ny * b.r);
        context.lineTo(b.x + nx * b.r, b.y + ny * b.r);
        context.lineTo(a.x + nx * a.r, a.y + ny * a.r);
        context.closePath();
      }
    }
    context.fill();
  }

  function appendCurve(path, a, center, b) {
    const count = Math.max(1, Math.ceil((Math.hypot(center.x - a.x, center.y - a.y)
      + Math.hypot(b.x - center.x, b.y - center.y)) / 3));
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      path.push(mix(mix(a, center, t), mix(center, b, t), t));
    }
  }

  function erase(items, trace, whole) {
    const area = bounds([trace]);
    const segments = trace.map((end, i) => {
      const start = trace[i - 1] ?? end;
      return { start, end, area: bounds([[start, end]]) };
    });
    const output = [];
    let changed = false;
    for (const ink of items) {
      const nearby = overlaps(ink.bounds, area) ? segments.filter((segment) => overlaps(ink.bounds, segment.area)) : [];
      if (!nearby.length) { output.push(ink); continue; }
      const paths = [];
      let touched = false;
      for (const path of ink.paths) {
        let fragment = [];
        for (const point of path) {
          const hit = nearby.some(({ start, end, area: swept }) =>
            point.x + point.r >= swept.left && point.x - point.r <= swept.right
            && point.y + point.r >= swept.top && point.y - point.r <= swept.bottom
            && distanceToSegment(point, start, end) <= end.r + point.r);
          if (hit) {
            touched = true;
            if (whole) break;
            if (fragment.length) paths.push(fragment);
            fragment = [];
          } else fragment.push(point);
        }
        if (fragment.length) paths.push(fragment);
        if (whole && touched) break;
      }
      changed ||= touched;
      if (!touched) output.push(ink);
      else if (!whole && paths.length) output.push(stroke(ink.color, paths));
    }
    return changed ? output : items;
  }

  function inside(point, polygon) {
    let hit = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[i], b = polygon[j];
      if ((a.y > point.y) !== (b.y > point.y) && point.x < a.x + (b.x - a.x) * (point.y - a.y) / (b.y - a.y)) hit = !hit;
    }
    return hit;
  }

  function lasso(items, polygon) {
    const area = bounds([polygon]);
    return new Set(items.filter((ink) => overlaps(ink.bounds, area)
      && ink.paths.some((path) => path.some((point) => inside(point, polygon)))));
  }

  return { appendCurve, bounds, draw, erase, lasso, mix, stroke, translate };
})();
