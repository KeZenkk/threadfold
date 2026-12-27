// 这些图元可直接增量落笔；需要 SVG 合成语义的图形交给隔离图片解码器。
const geometry = new Map([
    ['svg', ['width', 'height', 'viewBox', 'version', 'role', 'aria-label', 'aria-labelledby', 'aria-describedby']],
    ['g', []], ['text', ['x', 'y']],
    ['rect', ['x', 'y', 'width', 'height', 'rx', 'ry']], ['circle', ['cx', 'cy', 'r']],
    ['ellipse', ['cx', 'cy', 'rx', 'ry']], ['line', ['x1', 'x2', 'y1', 'y2']],
    ['polyline', ['points']], ['polygon', ['points']], ['path', ['d']],
]);
const definitions = new Map([
    ['title', ['id']], ['desc', ['id']],
    ['defs', []], ['stop', ['offset', 'stop-color', 'stop-opacity', 'style']],
    ['linearGradient', ['id', 'gradientUnits', 'x1', 'y1', 'x2', 'y2']],
    ['radialGradient', ['id', 'gradientUnits', 'cx', 'cy', 'r', 'fx', 'fy', 'fr']],
]);
const attributes = new Set([
    'transform', 'fill', 'stroke', 'fill-rule', 'stroke-width', 'stroke-linecap',
    'stroke-linejoin', 'opacity', 'fill-opacity', 'stroke-opacity', 'font-size', 'text-anchor',
]);
const numeric = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?/;
const number = new RegExp(`^${numeric.source}$`);
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function expect(ok) {
    if (!ok) throw new SyntaxError('不支持的 SVG 绘图');
}
function scalar(value) {
    expect(number.test(value) && Number.isFinite(+value));
    return +value;
}
function list(value) {
    return value.trim().split(/\s*,\s*|\s+/).map(scalar);
}
function color(value) {
    expect(value === 'none' || (/^(?:#[a-f\d]+|[a-z]+|(?:rgb|hsl)a?\([\d.,%+\s/-]+\))$/i.test(value) &&
        CSS.supports('color', value) && !/^(?:inherit|initial|unset|revert)$/i.test(value)));
    return value;
}

function viewport(canvas, a) {
    const box = a.viewBox ? list(a.viewBox) : null;
    if (box) expect(box.length === 4 && box[2] > 0 && box[3] > 0);
    const dimension = (value, span) => {
        if (value == null || value === 'auto') return null;
        return value.endsWith('%') ? length(value, span) : scalar(value.replace(/px$/, ''));
    };
    const widthAttr = dimension(a.width, box?.[2] ?? 300);
    const heightAttr = dimension(a.height, box?.[3] ?? 150);
    const w = widthAttr ?? (box ? (heightAttr ?? box[3]) * box[2] / box[3] : 300);
    const h = heightAttr ?? (box ? w * box[3] / box[2] : 150);
    expect(w > 0 && h > 0);
    // 像素缓冲按可见窗口分配，不按模型给出的任意大坐标分配。
    const win = canvas.ownerDocument.defaultView;
    const fit = Math.min(1, win.innerWidth / w, win.innerHeight / h);
    canvas.width = Math.max(1, Math.round(w * fit));
    canvas.height = Math.max(1, Math.round(h * fit));
    const ctx = canvas.getContext('2d');
    const [x, y, width, height] = box ?? [0, 0, w, h];
    const scale = Math.min(canvas.width / width, canvas.height / height);
    expect(Number.isFinite(scale));
    ctx.translate((canvas.width - width * scale) / 2, (canvas.height - height * scale) / 2);
    ctx.scale(scale, scale);
    ctx.translate(-x, -y);
    ctx.font = '16px sans-serif';
    return { ctx, width, height, w, h, gradients: new Map() };
}

function transform(ctx, source) {
    const fn = /\s*(translate|scale|rotate|matrix)\s*\(([^()]*)\)[\s,]*/y;
    let i = 0;
    while (i < source.length) {
        const match = fn.exec(source);
        expect(match);
        i = fn.lastIndex;
        const args = list(match[2]);
        const [x, y, z] = args;
        if (match[1] === 'rotate') {
            expect(args.length === 1 || args.length === 3);
            ctx.translate(y ?? 0, z ?? 0);
            ctx.rotate(x * Math.PI / 180);
            ctx.translate(-(y ?? 0), -(z ?? 0));
        } else if (match[1] === 'matrix') {
            expect(args.length === 6);
            ctx.transform(...args);
        } else {
            expect(args.length <= 2);
            if (match[1] === 'scale') ctx.scale(x, y ?? x);
            else ctx.translate(x, y ?? 0);
        }
    }
}

function length(value, span) {
    return value.endsWith('%') ? scalar(value.slice(0, -1)) / 100 * span : scalar(value.replace(/px$/, ''));
}

// Canvas 在落笔时应用当前变换。对象坐标的渐变只建一次，画图元时再映射单位方框。
function gradient({ ctx, gradients, width, height }, tag, a) {
    expect(a.id && !gradients.has(a.id));
    const box = (a.gradientUnits ?? 'objectBoundingBox') === 'objectBoundingBox';
    expect(box || a.gradientUnits === 'userSpaceOnUse');
    if (box) width = height = 1;
    const x = value => length(value, width), y = value => length(value, height);
    let brush, solid, horizontal, vertical;
    if (tag === 'linearGradient') {
        const x1 = x(a.x1 ?? '0'), y1 = y(a.y1 ?? '0'), x2 = x(a.x2 ?? '100%'), y2 = y(a.y2 ?? '0');
        horizontal = y1 === y2;
        vertical = x1 === x2;
        solid = horizontal && vertical;
        brush = ctx.createLinearGradient(x1, y1, x2, y2);
    } else {
        const span = box ? 1 : Math.hypot(width, height) / Math.SQRT2;
        const cx = x(a.cx ?? '50%'), cy = y(a.cy ?? '50%'), r = length(a.r ?? '50%', span);
        const fx = a.fx == null ? cx : x(a.fx), fy = a.fy == null ? cy : y(a.fy), fr = length(a.fr ?? '0', span);
        expect(r >= 0 && fr >= 0);
        solid = !r || (cx === fx && cy === fy && r === fr);
        brush = ctx.createRadialGradient(fx, fy, fr, cx, cy, r);
    }
    return { tag, id: a.id, box, brush, solid, horizontal, vertical, offset: 0 };
}

function fraction(value) {
    return Math.max(0, Math.min(1, value.endsWith('%') ? scalar(value.slice(0, -1)) / 100 : scalar(value)));
}

function addStop(ctx, parent, a) {
    let ink = 'black', opacity = 1;
    function property(name, value) {
        if (name === 'stop-color') {
            expect(value !== 'none');
            ink = color(value);
        } else {
            expect(name === 'stop-opacity');
            opacity = fraction(value);
        }
    }
    for (const name of ['stop-color', 'stop-opacity']) if (a[name] != null) property(name, a[name]);
    // 只提取两个标量属性；内联声明覆盖展示属性，原串不进入 CSS 解析器。
    if (a.style) for (const entry of a.style.split(';')) {
        if (!entry.trim()) continue;
        const i = entry.indexOf(':');
        expect(i > 0);
        property(entry.slice(0, i).trim().toLowerCase(), entry.slice(i + 1).trim());
    }
    if (opacity !== 1) {
        // Canvas 将支持的 sRGB 色序列化为 #rrggbb 或 rgba(...)，透明度与原 alpha 相乘。
        ctx.fillStyle = ink;
        const rgb = ctx.fillStyle;
        if (rgb.startsWith('#')) ink = rgb + Math.round(255 * opacity).toString(16).padStart(2, '0');
        else {
            const match = /^rgba\((.+),\s*([\d.]+)\)$/.exec(rgb);
            expect(match);
            ink = `rgba(${match[1]},${+match[2] * opacity})`;
        }
    }
    parent.offset = Math.max(parent.offset, fraction(a.offset ?? '0'));
    parent.brush.addColorStop(parent.offset, ink);
    parent.last = ink;
}

function style({ ctx, gradients, width, height }, a, parent) {
    if (a.transform) transform(ctx, a.transform);
    const paint = Object.create(parent);
    for (const key of ['fill', 'stroke']) if (a[key] != null) {
        const ref = /^url\(\s*(['"]?)#([^\s'"()]+)\1\s*\)$/i.exec(a[key]);
        if (ref && !gradients.has(ref[2])) return null; // 前向引用由完整图片解析。
        paint[key] = ref ? gradients.get(ref[2]) : color(a[key]);
    }
    for (const key of ['fill-opacity', 'stroke-opacity']) if (a[key] != null) paint[key] = fraction(a[key]);
    if (a.opacity != null) ctx.globalAlpha *= fraction(a.opacity);
    if (a['fill-rule']) {
        expect(['evenodd', 'nonzero'].includes(a['fill-rule']));
        paint.rule = a['fill-rule'];
    }
    if (a['stroke-width']) {
        paint.width = length(a['stroke-width'], Math.hypot(width, height) / Math.SQRT2);
        expect(paint.width >= 0);
    }
    if (a['stroke-linecap']) {
        expect(['butt', 'square', 'round'].includes(a['stroke-linecap']));
        ctx.lineCap = a['stroke-linecap'];
    }
    if (a['stroke-linejoin']) {
        expect(['round', 'miter', 'bevel'].includes(a['stroke-linejoin']));
        ctx.lineJoin = a['stroke-linejoin'];
    }
    if (a['font-size']) ctx.font = scalar(a['font-size'].replace(/px$/, '')) + 'px sans-serif';
    if (a['text-anchor']) {
        expect(['start', 'middle', 'end'].includes(a['text-anchor']));
        ctx.textAlign = a['text-anchor'] === 'middle' ? 'center' : a['text-anchor'];
    }
    return paint;
}

function paintBox(scene, ink, box, path, rule, lineWidth) {
    expect(box);
    const { ctx } = scene;
    const [left, top, w, h] = box;
    if (!w || !h) return; // SVG 忽略零面积对象框上的渐变。
    const sx = ink.vertical ? h : w, sy = ink.horizontal ? w : h;
    if (lineWidth && sx !== sy) {
        // 非等比缩放会连笔宽一起拉伸。仅此时在设备坐标铺色，再用原路径描边。
        const { width, height } = ctx.canvas;
        const layer = scene.layer ??= new OffscreenCanvas(width, height).getContext('2d');
        const matrix = ctx.getTransform();
        layer.resetTransform();
        layer.beginPath();
        layer.rect(0, 0, width, height);
        layer.setTransform(matrix);
        layer.translate(left, top);
        layer.scale(sx, sy);
        layer.globalCompositeOperation = 'copy';
        layer.fillStyle = ink.brush;
        layer.fill();
        const pattern = ctx.createPattern(layer.canvas, 'no-repeat');
        pattern.setTransform(matrix.inverse());
        ctx.strokeStyle = pattern;
        ctx.lineWidth = lineWidth;
        ctx.stroke(path);
        return;
    }
    const unit = new Path2D();
    unit.addPath(path, { a: 1 / sx, d: 1 / sy, e: -left / sx, f: -top / sy });
    ctx.save();
    ctx.translate(left, top);
    ctx.scale(sx, sy);
    if (lineWidth) {
        ctx.strokeStyle = ink.brush;
        ctx.lineWidth = lineWidth / sx;
        ctx.stroke(unit);
    } else {
        ctx.fillStyle = ink.brush;
        ctx.fill(unit, rule);
    }
    ctx.restore();
}

// Path2D 不暴露边界。仅对象渐变需要在图元自身坐标系求极值，不依赖 DOM 或像素采样。
function curveExtrema(p0, p1, p2, p3, include) {
    const c = p1 - p0, b = p2 - p1 - c;
    if (p3 == null) {
        const t = -c / b;
        if (t > 0 && t < 1) include(p0 + t * (2 * c + b * t));
        return;
    }
    // 三次贝塞尔的一阶导数为 3(at² + 2bt + c)。
    const a = p3 - p2 - (p2 - p1) - b;
    function at(t) {
        if (t > 0 && t < 1) include(p0 + t * (3 * c + t * (3 * b + t * a)));
    }
    if (!a) return at(-c / (2 * b));
    const disc = b * b - a * c;
    if (disc < 0) return;
    const root = -b - Math.sign(b || 1) * Math.sqrt(disc);
    at(root / a);
    at(c / root);
}

function arcExtrema(x, y, endX, endY, rx, ry, degrees, large, sweep, includeX, includeY) {
    if (!rx || !ry || (x === endX && y === endY)) return;
    // SVG 端点参数转中心参数：旋回椭圆主轴，将半弦归一到单位圆。
    const angle = degrees * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
    const dx = (x - endX) / 2, dy = (y - endY) / 2;
    const u = (cos * dx + sin * dy) / rx, v = (cos * dy - sin * dx) / ry;
    const half = Math.hypot(u, v), scale = Math.max(1, half);
    rx *= scale;
    ry *= scale;
    const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, 1 - half * half)) / half;
    const cx = k * v, cy = -k * u;
    const start = Math.atan2(v / scale - cy, u / scale - cx);
    const turn = 2 * Math.PI, minor = 2 * Math.asin(Math.min(1, half));
    const span = large ? turn - minor : minor;
    // 每个坐标都是 center + a cos(t) + b sin(t)，只纳入弧段扫过的极值。
    function axis(mid, a, b, include) {
        const center = mid + a * cx + b * cy, radius = Math.hypot(a, b);
        const peak = Math.atan2(b, a);
        const delta = (sweep ? peak - start : start - peak) + turn;
        if (delta % turn <= span) include(center + radius);
        if ((delta + Math.PI) % turn <= span) include(center - radius);
    }
    axis((x + endX) / 2, rx * cos, -ry * sin, includeX);
    axis((y + endY) / 2, rx * sin, ry * cos, includeY);
}

function pathBox(d) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    function includeX(v) { left = Math.min(left, v); right = Math.max(right, v); }
    function includeY(v) { top = Math.min(top, v); bottom = Math.max(bottom, v); }
    // d 已由浏览器验证。弧标志必须逐位读，合法的 01 可以紧贴后一个坐标。
    const value = new RegExp(numeric.source, 'y');
    let i = 0, command, previous, x = 0, y = 0, mx, my, cx, cy;
    function skip() { while (d[i] === ' ' || d[i] === ',') i++; }
    function read() {
        skip();
        value.lastIndex = i;
        const match = value.exec(d);
        expect(match);
        i = value.lastIndex;
        return +match[0];
    }
    function flag() { skip(); return +d[i++]; }
    while (i < d.length) {
        if (/[a-z]/i.test(d[i])) command = d[i++];
        else expect(previous !== 'Z');
        const op = command.toUpperCase(), relative = command !== op;
        const ox = relative ? x : 0, oy = relative ? y : 0;
        if (op === 'M') {
            mx = x = read() + ox;
            my = y = read() + oy;
            command = relative ? 'l' : 'L';
        } else if (op === 'Z') {
            x = mx;
            y = my;
        } else {
            includeX(x);
            includeY(y);
            let x1, y1, rx, ry, angle, large, sweep;
            const cubic = op === 'C' || op === 'S', quad = op === 'Q' || op === 'T';
            if (cubic || quad) {
                const explicit = op === 'C' || op === 'Q';
                const smooth = cubic ? previous === 'C' || previous === 'S' : previous === 'Q' || previous === 'T';
                x1 = explicit ? read() + ox : smooth ? 2 * x - cx : x;
                y1 = explicit ? read() + oy : smooth ? 2 * y - cy : y;
                cx = cubic ? read() + ox : x1;
                cy = cubic ? read() + oy : y1;
            } else if (op === 'A') {
                rx = Math.abs(read()); ry = Math.abs(read()); angle = read(); large = flag(); sweep = flag();
            }
            const endX = op === 'V' ? x : read() + ox, endY = op === 'H' ? y : read() + oy;
            if (cubic || quad) {
                curveExtrema(x, x1, cubic ? cx : endX, cubic ? endX : null, includeX);
                curveExtrema(y, y1, cubic ? cy : endY, cubic ? endY : null, includeY);
            } else if (op === 'A') arcExtrema(x, y, endX, endY, rx, ry, angle, large, sweep, includeX, includeY);
            includeX(x = endX);
            includeY(y = endY);
        }
        previous = op;
        skip();
    }
    if (left === Infinity) return [0, 0, 0, 0];
    const box = [left, top, right - left, bottom - top];
    expect(box.every(Number.isFinite));
    return box;
}

// Path2D 会静默保留非法路径的前半段，底图和动画关键帧都检查完整的 d。
function pathData(value) {
    const d = value?.trim().replace(/\s+/g, ' ');
    expect(/^[Mm][\d .,+EeLlHhVvCcSsQqTtAaMmZz-]+$/.test(d) && CSS.supports('d', `path("${d}")`));
    return d;
}

function draw(scene, { tag, a, paint, firstPath }, text) {
    const { ctx, width, height } = scene;
    const x = key => length(a[key] ?? '0', width), y = key => length(a[key] ?? '0', height);
    const bounded = paint.fill.box || paint.stroke.box;
    let path, box;
    if (tag === 'path') {
        const d = firstPath ?? pathData(a.d);
        path = new Path2D(d);
        if (bounded) box = pathBox(d);
    } else if (tag !== 'text') {
        path = new Path2D();
        if (tag === 'rect') {
            const w = x('width'), h = y('height');
            expect(w > 0 && h > 0);
            const rx = a.rx == null ? y('ry') : x('rx'), ry = a.ry == null ? rx : y('ry');
            expect(rx >= 0 && ry >= 0);
            const left = x('x'), top = y('y');
            path.roundRect(left, top, w, h, { x: rx, y: ry });
            if (bounded) box = [left, top, w, h];
        } else if (tag === 'circle' || tag === 'ellipse') {
            const rx = tag === 'circle' ? length(a.r ?? '0', Math.hypot(width, height) / Math.SQRT2) : x('rx');
            const ry = tag === 'circle' ? rx : y('ry');
            expect(rx > 0 && ry > 0);
            const cx = x('cx'), cy = y('cy');
            path.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
            if (bounded) box = [cx - rx, cy - ry, 2 * rx, 2 * ry];
        } else if (tag === 'line') {
            const x1 = x('x1'), y1 = y('y1'), x2 = x('x2'), y2 = y('y2');
            path.moveTo(x1, y1);
            path.lineTo(x2, y2);
            if (bounded) box = [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)];
        } else {
            expect(a.points);
            const points = list(a.points);
            expect(points.length >= 4 && points.length % 2 === 0);
            path.moveTo(points[0], points[1]);
            let left = points[0], right = left, top = points[1], bottom = top;
            for (let i = 2; i < points.length; i += 2) {
                const px = points[i], py = points[i + 1];
                path.lineTo(px, py);
                if (bounded) {
                    left = Math.min(left, px);
                    right = Math.max(right, px);
                    top = Math.min(top, py);
                    bottom = Math.max(bottom, py);
                }
            }
            if (bounded) box = [left, top, right - left, bottom - top];
            if (tag === 'polygon') path.closePath();
        }
    }
    const alpha = ctx.globalAlpha;
    if (paint.fill !== 'none') {
        ctx.globalAlpha = alpha * paint['fill-opacity'];
        if (paint.fill.box) paintBox(scene, paint.fill, box, path, paint.rule);
        else {
            ctx.fillStyle = paint.fill.brush ?? paint.fill;
            if (path) ctx.fill(path, paint.rule);
            else ctx.fillText(text, x('x'), y('y'));
        }
    }
    if (paint.stroke !== 'none' && paint.width) {
        ctx.globalAlpha = alpha * paint['stroke-opacity'];
        if (paint.stroke.box) paintBox(scene, paint.stroke, box, path, paint.rule, paint.width);
        else {
            ctx.strokeStyle = paint.stroke.brush ?? paint.stroke;
            ctx.lineWidth = paint.width;
            if (path) ctx.stroke(path);
            else ctx.strokeText(text, x('x'), y('y'));
        }
    }
}

const composition = new Set([
    'style', 'tspan', 'textPath', 'use', 'symbol', 'clipPath', 'mask', 'pattern', 'marker', 'filter',
    'feDropShadow', 'feGaussianBlur', 'feMerge', 'feMergeNode', 'feOffset', 'feFlood', 'feColorMatrix',
    'feComposite', 'feBlend', 'feTurbulence', 'feDisplacementMap', 'feMorphology', 'feComponentTransfer',
    'feFuncR', 'feFuncG', 'feFuncB', 'feFuncA', 'feDiffuseLighting', 'feSpecularLighting', 'feDistantLight',
    'fePointLight', 'feSpotLight', 'feConvolveMatrix', 'feTile',
]);
const resources = new Set(['defs', 'symbol', 'clipPath', 'mask', 'pattern', 'marker', 'filter']);
const namespace = 'http://www.w3.org/2000/svg', xlink = 'http://www.w3.org/1999/xlink';

function decode(value) {
    const plain = value.replace(/&(#x[\da-fA-F]+|#\d+|[a-z]+);|&/g, (_, key) => {
        if (key?.startsWith('#')) return String.fromCodePoint(Number(key.slice(1).replace(/^x/, '0x')));
        expect(Object.hasOwn(entities, key));
        return entities[key];
    });
    expect(!/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(plain));
    return plain;
}
function escapeXml(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// 先展开 XML 实体，再检查样式。拒绝转义、@ 规则、字符串型图片函数和非片内 URL。
// 检查后的值重新编码，不把原标签、声明、注释或未闭合的样式拼入图片。
function staticStyle(value, refs) {
    value = value.replace(/\/\*[\s\S]*?\*\//g, ' ');
    expect(!/[@\\]|\/\*/.test(value));
    const rest = value.replace(/url\([ \t\r\n]*(['"]?)#([^\s'"()]+)\1[ \t\r\n]*\)/gi, (_, quote, id) => {
        refs.add(id);
        return '';
    });
    expect(!/(?:url|src|image|image-set|paint|element|expression)\s*\(/i.test(rest));
    return value;
}

const motionAttrs = new Set(['attributeName', 'attributeType', 'type', 'from', 'to', 'values', 'dur', 'repeatCount']);

// 仅允许直接作用于父图元的几何与透明度动画；不接受链接、事件、同步触发器或任意 CSS 属性。
function validateMotion(tag, a, parent) {
    expect(geometry.has(parent) && parent !== 'svg');
    const path = tag === 'animate' && a.attributeName === 'd';
    const fade = tag === 'animate' && ['opacity', 'fill-opacity', 'stroke-opacity'].includes(a.attributeName);
    if (tag === 'animate') expect(a.type == null && (fade || (path && parent === 'path')));
    else expect(a.attributeName === 'transform' && ['rotate', 'translate', 'scale'].includes(a.type));
    expect(a.attributeType == null || a.attributeType === 'XML');
    const duration = /^(\d+(?:\.\d+)?|\.\d+)(?:ms|s)?$/.exec(a.dur);
    expect(duration && scalar(duration[1]) > 0);
    if (a.repeatCount != null && a.repeatCount !== 'indefinite') expect(scalar(a.repeatCount) > 0);
    const frames = a.values == null ? [a.from, a.to] : a.values.split(';');
    if (a.values != null) expect(a.from == null && a.to == null && frames.length >= 2);
    else expect(a.from && a.to);
    if (fade) {
        for (const frame of frames) {
            const value = scalar(frame.trim());
            expect(value >= 0 && value <= 1);
        }
        return;
    }
    if (path) {
        let first;
        for (const frame of frames) {
            const d = pathData(frame);
            first ??= d;
        }
        return first;
    }
    for (const frame of frames) {
        const count = list(frame).length;
        expect(count === 1 || count === (a.type === 'rotate' ? 3 : 2));
    }
}

function startTag(tag, a) {
    let xml = '<' + tag;
    for (const [name, value] of Object.entries(a)) xml += ' ' + name + '="' + escapeXml(value) + '"';
    return xml + '>';
}

// 流式快照不含动画。仅在整图通过校验后，把动画插回原父图元，交由隔离图片解码器播放。
function animatedImage(canvas, source, motions) {
    const parts = [];
    let start = 0;
    for (const { offset, xml } of motions) {
        parts.push(source.slice(start, offset), xml);
        start = offset;
    }
    parts.push(source.slice(start));
    const image = canvas.ownerDocument.createElement('img');
    image.alt = 'SVG 动画预览';
    image.width = canvas.width;
    image.height = canvas.height;
    const url = URL.createObjectURL(new Blob(parts, { type: 'image/svg+xml' }));
    image.onload = image.onerror = () => {
        image.onload = image.onerror = null;
        URL.revokeObjectURL(url);
    };
    image.src = url;
    return image;
}

// 逐标签校验、记录图片快照；遇到第一个合成特性才切换，同一画布不换节点。
export function svgDrawing(document) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'SVG 预览');
    const stack = [], motions = [], ids = new Set(), refs = new Set();
    let animation;
    const defaults = { fill: 'black', stroke: 'none', width: 1, rule: 'nonzero', 'fill-opacity': 1, 'stroke-opacity': 1 };
    let scene, visible = false, invalid = false, pending = '', text = '';
    let composite = false, source = '', revision = 0, decoding = false;

    // 最多保留一次在途解码。追加合并到下一个快照，后到的过期帧及非法追加均不得落笔。
    async function render() {
        decoding = true;
        const frame = revision;
        let xml = source;
        for (let i = stack.length - 1; i >= 0; i--) {
            if (!stack[i].motion) xml += '</' + stack[i].tag + '>';
        }
        const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            if (!invalid && !animation && frame === revision) {
                const { ctx } = scene;
                ctx.reset();
                ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            }
        } catch (error) {
            if (frame === revision && !invalid && !animation) throw error;
        } finally {
            URL.revokeObjectURL(url);
            decoding = false;
            if (!invalid && !animation && frame !== revision) render();
        }
    }

    function open(tag, attrs, parent) {
        const shape = geometry.get(tag), allowed = shape ?? definitions.get(tag);
        const motion = tag === 'animateTransform' || tag === 'animate';
        expect(!parent?.motion && (motion || allowed || composition.has(tag)));
        if (tag === 'svg') expect(!scene);
        else expect(parent);
        if (!motion && (!allowed || (shape && parent && !['svg', 'g'].includes(parent.tag)))) composite = true;
        const a = Object.create(null);
        const pair = /\s+(xmlns:xlink|xlink:href|xml:space|xml:lang|[a-zA-Z_][\w.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
        const end = attrs.trimEnd().length;
        while (pair.lastIndex < end) {
            const attr = pair.exec(attrs);
            expect(attr);
            const name = attr[1];
            let value = decode(attr[2] ?? attr[3]).trim();
            expect(a[name] == null && !/^(?:on|src$)/i.test(name));
            if (motion) expect(motionAttrs.has(name));
            else if (name === 'xmlns' || name === 'xmlns:xlink') {
                expect(value === (name === 'xmlns' ? namespace : xlink));
            } else {
                if (name === 'href' || name === 'xlink:href') {
                    expect(/^#\S+$/.test(value));
                    refs.add(value.slice(1));
                } else if (name === 'id') {
                    expect(value && !document.getElementById(value));
                    ids.add(value);
                } else if (!name.startsWith('aria-')) {
                    expect(!/^[+-]?(?:NaN|Infinity)$/i.test(value));
                    value = staticStyle(value, refs);
                }
                if (!composite && !(allowed.includes(name) || (shape && attributes.has(name)))) composite = true;
                if (name === 'transform' && /skew/i.test(value)) composite = true;
            }
            a[name] = value;
        }
        if (motion) {
            const first = validateMotion(tag, a, parent.tag);
            if (first && parent.a.d == null) parent.firstPath = first;
            if (parent.tag === 'text') composite = true;
            motions.push({ offset: source.length, xml: startTag(tag, a) + '</' + tag + '>' });
            stack.push({ tag, motion });
            return;
        }
        if (tag === 'svg') {
            scene = viewport(canvas, a);
            a.xmlns = namespace;
            a['xmlns:xlink'] = xlink;
            a.width = String(scene.w);
            a.height = String(scene.h);
        }
        source += startTag(tag, a);
        const node = { tag, a, hidden: parent?.hidden || resources.has(tag) };
        if (!composite) {
            if (shape) {
                scene.ctx.save();
                node.paint = style(scene, a, parent?.paint ?? defaults);
                if (!node.paint || (tag === 'text' && (node.paint.fill.box || node.paint.stroke.box))) composite = true;
            } else if (tag === 'stop') {
                expect(parent?.brush);
                addStop(scene.ctx, parent, a);
            } else if (tag === 'linearGradient' || tag === 'radialGradient') {
                scene.ctx.save();
                Object.assign(node, gradient(scene, tag, a));
            }
        }
        stack.push(node);
    }

    function consume(token) {
        if (!scene && /^<\?xml\s+version\s*=\s*['"]1\.0['"][^<>]*\?>$/.test(token)) return;
        const match = /^<(\/?)([A-Za-z]+)(?=[\s/>])([^<]*?)(\/?)>$/.exec(token);
        expect(match);
        const [, closing, tag, attrs, empty] = match;
        const parent = stack.at(-1);
        if (parent?.tag === 'style') expect(closing && tag === 'style');
        if (text) {
            if (['text', 'tspan', 'textPath', 'title', 'desc', 'style'].includes(parent?.tag)) {
                text = decode(text);
                if (parent.tag === 'style') text = staticStyle(text, refs);
                source += escapeXml(text);
            } else expect(!text.trim());
        }
        if (!closing) {
            open(tag, attrs, parent);
            if (!empty) return;
        } else expect(!empty && !attrs.trim() && parent?.tag === tag);
        const node = stack.pop();
        if (node.motion) return;
        source += '</' + tag + '>';
        const drawable = (geometry.has(tag) && tag !== 'svg' && tag !== 'g') || tag === 'use';
        if (!composite) {
            if (node.brush) {
                expect(node.last);
                scene.gradients.set(node.id, node.solid ? node.last : node);
            } else if (drawable) draw(scene, node, text);
            if (node.paint || node.brush) scene.ctx.restore();
        }
        if (drawable && !node.hidden) visible = true;
    }

    return (chunk, final = false) => {
        if (invalid) return null;
        try {
            let start = 0;
            const before = source.length;
            while (start < chunk.length) {
                if (!pending) {
                    const open = chunk.indexOf('<', start);
                    if (open < 0) { text += chunk.slice(start); break; }
                    text += chunk.slice(start, open);
                    start = open;
                }
                const end = chunk.indexOf('>', start);
                if (end < 0) { pending += chunk.slice(start); break; }
                pending += chunk.slice(start, end + 1);
                start = end + 1;
                if (pending.startsWith('<!--')) {
                    if (!pending.endsWith('-->')) continue;
                } else if (pending.startsWith('<![CDATA[')) {
                    if (!pending.endsWith(']]>')) continue;
                    text += escapeXml(pending.slice(9, -3));
                } else {
                    consume(pending);
                    text = '';
                }
                pending = '';
            }
            if (final) {
                expect(!stack.length && !pending && !text.trim());
                for (const id of refs) expect(ids.has(id));
                if (visible && motions.length && !document.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    return animation ??= animatedImage(canvas, source, motions);
                }
            }
            if (composite && visible && before !== source.length) {
                revision++;
                if (!decoding) render();
            }
            return visible ? canvas : null;
        } catch (error) {
            if (!(error instanceof SyntaxError || error instanceof RangeError || error instanceof DOMException)) throw error;
            invalid = true;
            return null;
        }
    };
}
