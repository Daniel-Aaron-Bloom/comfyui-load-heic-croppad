// On-node crop/pad editor. Plain DOM + canvas, no ComfyUI imports, so it
// behaves the same in the classic canvas and in Nodes 2.0, and can be tested
// on its own.
//
// The box is in SOURCE pixels and may extend past the image: that overhang is
// the padding. The view always shows the image, the box, and a margin around
// both, so there is room to pull the box outward.
//
// On the crop-then-pad node there is a second box, the crop: a free rectangle
// inside the image. Only what it holds is kept, and the first box (now the
// "pad" box) is placed against the crop instead of against the image: it
// overlaps it, and the padding limits are measured from its edges. A tab
// strip on the canvas picks which of the two the pointer edits.

import { snapSize, snapWithin, defaultBox, fitBox, clampWindow, fits, overlapsImage, padsOk, shiftIntoPads, NO_LIMIT } from "./geometry.js";

const HANDLE = 10;       // corner grab radius, CSS px
const MIN_DRAG = 6;      // a drag shorter than this is a click (clears the box)
const SLACK = 10;        // CSS px past an image edge that still counts as "at the edge"
const GUTTER = 0.2;      // margin around image+box, fraction of the longer side
const INFO_H = 18;       // info row under the picture
const SETTLE_FRAMES = 15;   // after the on-screen size last changed, keep looking this long (~250 ms)
const PAD_COLORS = { gray: "#808080", black: "#000000", white: "#ffffff", edge: "#808080" };
const CROP_COLOR = "#f93";
const TABS = [["crop", "Crop", 8, 44], ["pad", "Pad", 56, 40]];   // [target, label, x, width], CSS px
const TAB_Y = 7, TAB_H = 17;
const CURSORS = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize" };

export class CropEditor {
    constructor(container, onChange) {
        this.onChange = onChange;
        this.img = null;
        this.iw = 0;
        this.ih = 0;
        this.rect = null;          // {x, y, w, h} or null = "whatever the constraints imply"
        this.ratio = null;         // [a, b] or null
        this.n = 1;
        this.fill = "gray";
        this.pads = NO_LIMIT;      // [left, top, right, bottom]: most the box may overhang each edge
        this.two = false;          // crop-then-pad node
        this.crop = null;          // {x, y, w, h} inside the image, or null = all of it (only used when `two`)
        this.target = "pad";       // which box the pointer edits when `two`
        this.message = "no image";
        this.drag = null;
        this.quiet = 0;            // frames since the on-screen size last changed (see nudge)
        this.watching = false;
        this.dead = false;

        this.canvas = document.createElement("canvas");
        Object.assign(this.canvas.style, {
            position: "absolute", inset: "0", width: "100%", height: "100%",
            touchAction: "none", display: "block",
        });
        container.appendChild(this.canvas);
        this.ctx = this.canvas.getContext("2d");

        this.canvas.addEventListener("pointerdown", (e) => this.#down(e));
        this.canvas.addEventListener("pointermove", (e) => this.#move(e));
        this.canvas.addEventListener("pointerup", (e) => this.#up(e));
        this.canvas.addEventListener("pointercancel", (e) => this.#up(e, true));
        this.resizer = new ResizeObserver(() => {
            this.draw();
            this.nudge();
        });
        this.resizer.observe(container);
    }

    destroy() {
        this.dead = true;
        this.resizer.disconnect();
        this.canvas.remove();
    }

    // ---- state in --------------------------------------------------------

    setImage(img, iw, ih) {
        this.img = img;
        this.iw = iw;
        this.ih = ih;
        if (this.crop) this.crop = clampWindow(this.crop, iw, ih);
        this.message = "";
        this.draw();
    }

    setMessage(text) {
        this.img = null;
        this.message = text;
        this.draw();
    }

    setRect(rect) {
        this.rect = rect ? { ...rect } : null;
        this.draw();
    }

    setCrop(crop) {
        this.crop = crop && this.iw ? clampWindow(crop, this.iw, this.ih) : crop ? { ...crop } : null;
        this.draw();
    }

    // Switch the crop box on or off (a node has it or not). The box is re-placed against the new
    // reference (crop or image); true if it had to move or was dropped.
    setTwoBox(on) {
        this.two = !!on;
        if (!this.two) this.target = "pad";
        const changed = this.#refit();
        this.draw();
        return changed;
    }

    setConstraints({ ratio, n, fill, pads }) {
        this.ratio = ratio ?? null;
        this.n = n || 1;
        this.fill = fill || "gray";
        this.pads = pads ?? NO_LIMIT;
        this.draw();
    }

    // Re-shape an existing box to the current ratio/multiple, keeping its
    // center (and, under a ratio, its area). A box that was inside the image
    // stays inside it: padding only ever comes from pulling outward. True if
    // the box changed.
    reshape() {
        if (!this.img || !this.rect) return false;
        const R = this.#ref();
        const r = this.#rel(this.rect, R);
        const inside = r.x >= 0 && r.y >= 0 && r.x + r.w <= R.w && r.y + r.h <= R.h;
        let w = r.w, h = r.h;
        if (this.ratio) {
            const [a, b] = this.ratio;
            w = Math.sqrt(r.w * r.h * a / b);
            h = w * b / a;
        }
        [w, h] = inside
            ? snapWithin(Math.round(w), Math.round(h), this.ratio, this.n, R.w, R.h)
            : snapSize(Math.round(w), Math.round(h), this.ratio, this.n);
        let x = Math.round(r.x + r.w / 2 - w / 2);
        let y = Math.round(r.y + r.h / 2 - h / 2);
        if (inside && w <= R.w && h <= R.h) {
            x = Math.max(0, Math.min(R.w - w, x));
            y = Math.max(0, Math.min(R.h - h, y));
        }
        const sized = { x, y, w, h };
        if (!fits(sized) || !overlapsImage(sized, R.w, R.h)) return false;
        // a box over the padding now allowed is shifted back; one too big for it is left alone
        const shifted = shiftIntoPads(sized, R.w, R.h, this.pads);
        if (!shifted) return false;
        const next = this.#abs(shifted, R);
        const was = this.rect;
        const changed = next.x !== was.x || next.y !== was.y || next.w !== was.w || next.h !== was.h;
        this.rect = next;
        this.draw();
        return changed;
    }

    // The reference the box is placed against: the crop, or the whole image.
    #ref() {
        return this.two ? clampWindow(this.crop, this.iw, this.ih) : { x: 0, y: 0, w: this.iw, h: this.ih };
    }

    #rel(b, R) { return { ...b, x: b.x - R.x, y: b.y - R.y }; }

    #abs(b, R) { return { ...b, x: b.x + R.x, y: b.y + R.y }; }

    // Put the drawn box back where it is legal against the current reference
    // (it moves the least; one that cannot be made to fit is dropped, which
    // leaves the implied box). True if it changed.
    #refit() {
        if (!this.img || !this.rect) return false;
        const R = this.#ref();
        const shifted = shiftIntoPads(this.#rel(this.rect, R), R.w, R.h, this.pads);
        const next = shifted && this.#abs(shifted, R);
        if (next && next.x === this.rect.x && next.y === this.rect.y) return false;
        this.rect = next;
        return true;
    }

    // The box that will be cut (drawn dashed when it is only implied).
    shown() {
        if (!this.img) return this.rect;
        return this.rect ?? (this.two ? fitBox(this.#ref(), this.ratio, this.n)
                                      : defaultBox(this.iw, this.ih, this.ratio, this.n));
    }

    // The crop box that will be kept: all of the image when none is drawn.
    #shownCrop() {
        return this.crop ?? { x: 0, y: 0, w: this.iw, h: this.ih };
    }

    // What is drawn, to store: the box and the crop, each or null.
    state() {
        return { rect: this.rect && { ...this.rect }, crop: this.crop && { ...this.crop } };
    }

    // ---- geometry --------------------------------------------------------

    #view() {
        const r = this.shown();
        const x0 = Math.min(0, r.x), y0 = Math.min(0, r.y);
        const x1 = Math.max(this.iw, r.x + r.w), y1 = Math.max(this.ih, r.y + r.h);
        const g = Math.max(x1 - x0, y1 - y0) * GUTTER;
        return { x: x0 - g, y: y0 - g, w: x1 - x0 + 2 * g, h: y1 - y0 + 2 * g };
    }

    // Source px -> canvas CSS px:  screen = origin + src * s
    #layout(view) {
        const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
        const ax = 6, ay = 6, aw = W - 12, ah = H - 12 - INFO_H;
        const s = Math.max(1e-6, Math.min(aw / view.w, ah / view.h));
        return {
            s,
            ox: ax + (aw - view.w * s) / 2 - view.x * s,
            oy: ay + (ah - view.h * s) / 2 - view.y * s,
        };
    }

    #local(e) {
        const b = this.canvas.getBoundingClientRect();
        const zoom = b.width / this.canvas.clientWidth || 1;   // canvas zoom / CSS transform
        return [(e.clientX - b.left) / zoom, (e.clientY - b.top) / zoom];
    }

    #hit(px, py, L, r) {
        const sx = L.ox + r.x * L.s, sy = L.oy + r.y * L.s;
        const sw = r.w * L.s, sh = r.h * L.s;
        const corners = { nw: [sx, sy], ne: [sx + sw, sy], sw: [sx, sy + sh], se: [sx + sw, sy + sh] };
        for (const [corner, [cx, cy]] of Object.entries(corners)) {
            if (Math.abs(px - cx) <= HANDLE && Math.abs(py - cy) <= HANDLE) return { mode: "resize", corner };
        }
        if (px >= sx && px <= sx + sw && py >= sy && py <= sy + sh) return { mode: "move" };
        return { mode: "new" };
    }

    // ---- pointer ---------------------------------------------------------

    #tabAt(px, py) {
        if (!this.two || py < TAB_Y || py > TAB_Y + TAB_H) return null;
        const tab = TABS.find(([, , x, w]) => px >= x && px <= x + w);
        return tab ? tab[0] : null;
    }

    #editingCrop() {
        return this.two && this.target === "crop";
    }

    #down(e) {
        if (!this.img || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const [px, py] = this.#local(e);
        const tab = this.#tabAt(px, py);
        if (tab) {
            this.target = tab;
            this.draw();
            return;
        }
        this.canvas.setPointerCapture(e.pointerId);
        const view = this.#view();           // frozen for the whole drag
        const L = this.#layout(view);
        const crop = this.#editingCrop();
        const start = crop ? this.#shownCrop() : this.shown();
        const hit = this.#hit(px, py, L, start);
        // Nothing drawn and the implied box is just the whole reference (the
        // image, or the crop): there is nothing to move, so pressing inside it
        // starts a new box instead.
        const R = this.#ref();
        const whole = crop ? { x: 0, y: 0, w: this.iw, h: this.ih } : R;
        if (!(crop ? this.crop : this.rect) && hit.mode === "move" && start.x === whole.x
            && start.y === whole.y && start.w === whole.w && start.h === whole.h) hit.mode = "new";
        this.drag = {
            ...hit, view, L, px, py, crop, start: { ...start }, was: this.state(),
            hadRect: !!(crop ? this.crop : this.rect), moved: false,
            src: [(px - L.ox) / L.s, (py - L.oy) / L.s],
        };
        if (hit.mode !== "new") this[crop ? "crop" : "rect"] = { ...start };   // grabbing the implied box makes it real
        this.draw();
    }

    #move(e) {
        const d = this.drag;
        if (!d) {
            if (!this.img) return;
            const L = this.#layout(this.#view());
            const [px, py] = this.#local(e);
            if (this.#tabAt(px, py)) {
                this.canvas.style.cursor = "pointer";
                return;
            }
            const crop = this.#editingCrop();
            const hit = this.#hit(px, py, L, crop ? this.#shownCrop() : this.shown());
            this.canvas.style.cursor = hit.mode === "resize" ? CURSORS[hit.corner]
                : hit.mode === "move" ? "grab" : (crop ? this.crop : this.rect) ? "not-allowed" : "crosshair";
            return;
        }
        const [px, py] = this.#local(e);
        if (Math.abs(px - d.px) + Math.abs(py - d.py) > MIN_DRAG) d.moved = true;
        if (!d.moved) return;

        const { view, L } = d;
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        const sx = clamp((px - L.ox) / L.s, view.x, view.x + view.w);
        const sy = clamp((py - L.oy) / L.s, view.y, view.y + view.h);
        if (d.crop) {
            this.crop = this.#dragCrop(d, sx, sy);
            this.draw();
            return;
        }
        const R = this.#ref();
        let next = null;

        if (d.mode === "move") {
            // Moving never creates padding on an axis where the box fits in
            // the reference (image or crop); padding comes from pulling a
            // corner outward.
            const s = d.start;
            // ...and never past the padding allowed (before/after: that axis's limits).
            const axis = (pos, size, r0, rSize, v0, vSize, delta, before, after) => {
                const free = size > rSize || pos < r0 || pos + size > r0 + rSize;
                if (!free) return Math.round(clamp(pos + delta, r0, r0 + rSize - size));
                const lo = Math.max(v0, r0 - before), hi = Math.min(v0 + vSize - size, r0 + rSize + after - size);
                return Math.round(lo > hi ? pos : clamp(pos + delta, lo, hi));
            };
            const [pl, pt, pr, pb] = this.pads;
            next = {
                ...s,
                x: axis(s.x, s.w, R.x, R.w, view.x, view.w, sx - d.src[0], pl, pr),
                y: axis(s.y, s.h, R.y, R.h, view.y, view.h, sy - d.src[1], pt, pb),
            };
        } else if (d.mode === "resize") {
            const s = d.start;
            const west = d.corner.includes("w"), north = d.corner.includes("n");
            const anchor = { x: west ? s.x + s.w : s.x, y: north ? s.y + s.h : s.y };
            // keep the grab offset so the corner does not jump to the pointer
            const grab = { x: d.src[0] - (west ? s.x : s.x + s.w), y: d.src[1] - (north ? s.y : s.y + s.h) };
            next = this.#boxFrom(anchor, { x: sx - grab.x, y: sy - grab.y }, SLACK / L.s);
        } else {
            next = this.#boxFrom({ x: Math.round(d.src[0]), y: Math.round(d.src[1]) }, { x: sx, y: sy }, SLACK / L.s);
        }
        if (next && fits(next) && overlapsImage(this.#rel(next, R), R.w, R.h)
            && padsOk(this.#rel(next, R), R.w, R.h, this.pads)) this.rect = next;
        this.draw();
    }

    // The crop box for a drag at (sx, sy): free-form, kept inside the image.
    #dragCrop(d, sx, sy) {
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        const inX = (v) => clamp(v, 0, this.iw), inY = (v) => clamp(v, 0, this.ih);
        const s = d.start;
        if (d.mode === "move") {
            return clampWindow({ ...s, x: Math.round(s.x + sx - d.src[0]), y: Math.round(s.y + sy - d.src[1]) },
                this.iw, this.ih);
        }
        let anchor, p;
        if (d.mode === "resize") {
            const west = d.corner.includes("w"), north = d.corner.includes("n");
            anchor = { x: west ? s.x + s.w : s.x, y: north ? s.y + s.h : s.y };
            const grab = { x: d.src[0] - (west ? s.x : s.x + s.w), y: d.src[1] - (north ? s.y : s.y + s.h) };
            p = { x: sx - grab.x, y: sy - grab.y };
        } else {
            anchor = { x: Math.round(inX(d.src[0])), y: Math.round(inY(d.src[1])) };
            p = { x: sx, y: sy };
        }
        const [x0, x1] = [anchor.x, Math.round(inX(p.x))].sort((a, b) => a - b);
        const [y0, y1] = [anchor.y, Math.round(inY(p.y))].sort((a, b) => a - b);
        return clampWindow({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, this.iw, this.ih);
    }

    #up(e, cancelled = false) {
        const d = this.drag;
        if (!d) return;
        this.drag = null;
        if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
        const key = d.crop ? "crop" : "rect";
        if (!d.moved || cancelled) {
            // a plain click clears the box; a click on the box leaves it as it was
            this[key] = d.mode === "new" ? null : (d.hadRect ? d.start : null);
        }
        if (d.crop) this.#refit();    // the pad box is placed against the crop
        this.draw();
        const was = d.was, now = this.state();
        const same = (a, b) => (!a && !b) || (a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
        if (!same(was.rect, now.rect) || !same(was.crop, now.crop)) this.onChange(now);
    }

    // Box with one corner at `anchor`, the other dragged to `p`, snapped to the
    // ratio and multiple. Under a ratio the box encloses the dragged area.
    // While both corners are inside the reference (the image, or the crop) the
    // box is kept inside it too, so snapping can't round up into a sliver of
    // padding; once the pointer crosses its edge the box is free to pad. "Inside"
    // includes a small dead zone (`slack`, source px) past the edge: aiming at
    // an edge and overshooting by a few pixels must not flip the drag into
    // padding. Padding stops where the allowed padding does.
    #boxFrom(anchor, p, slack = 0) {
        const R = this.#ref();
        const dx = p.x - anchor.x, dy = p.y - anchor.y;
        let w = Math.abs(dx), h = Math.abs(dy);
        if (this.ratio) {
            const [a, b] = this.ratio;
            w = Math.max(w, h * a / b);
            h = w * b / a;
        }
        const inImage = (q) => q.x >= R.x - slack && q.x <= R.x + R.w + slack
            && q.y >= R.y - slack && q.y <= R.y + R.h + slack;
        // how far the box may grow from the anchor: to the reference's edge
        // while inside it, otherwise to the edge of the padding allowed
        const [pl, pt, pr, pb] = this.pads;
        const [x0, y0, x1, y1] = inImage(anchor) && inImage(p)
            ? [R.x, R.y, R.x + R.w, R.y + R.h]
            : [R.x - pl, R.y - pt, R.x + R.w + pr, R.y + R.h + pb];
        [w, h] = snapWithin(Math.round(w), Math.round(h), this.ratio, this.n,
            dx < 0 ? anchor.x - x0 : x1 - anchor.x, dy < 0 ? anchor.y - y0 : y1 - anchor.y);
        return { x: dx < 0 ? anchor.x - w : anchor.x, y: dy < 0 ? anchor.y - h : anchor.y, w, h };
    }

    // ---- drawing ---------------------------------------------------------

    // Backing-store size for what is on screen right now: the graph zooms this
    // element with a CSS transform, so measure it instead of assuming 1:1.
    #backing() {
        const c = this.canvas;
        const W = c.clientWidth, H = c.clientHeight;
        if (!W || !H) return null;
        const zoom = c.getBoundingClientRect().width / W || 1;
        const k = Math.min(3, Math.max(1, (window.devicePixelRatio || 1) * zoom));
        return [W, H, Math.round(W * k), Math.round(H * k)];
    }

    // The graph's zoom is a CSS transform, which a ResizeObserver never hears
    // about, and the host applies it after its own draw hooks run. So the
    // owner calls this whenever the graph redraws; it looks again on the next
    // frames, redrawing if the backing size no longer fits, until the size has
    // held still for a moment. Costs nothing while idle.
    nudge() {
        this.quiet = 0;
        if (this.watching || this.dead) return;
        this.watching = true;
        const look = () => requestAnimationFrame(() => {
            if (this.dead) return;
            const b = this.#backing();
            const stale = b && (b[2] !== this.canvas.width || b[3] !== this.canvas.height);
            if (stale) this.draw();
            this.quiet = stale ? 0 : this.quiet + 1;
            if (this.quiet < SETTLE_FRAMES) look();
            else this.watching = false;
        });
        look();
    }

    draw() {
        const c = this.canvas, ctx = this.ctx;
        const b = this.#backing();
        if (!b) return;
        const [W, H, bw, bh] = b;
        if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
        ctx.setTransform(bw / W, 0, 0, bh / H, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.textBaseline = "alphabetic";

        if (!this.img) {
            ctx.fillStyle = "rgba(0,0,0,0.25)";
            ctx.fillRect(6, 6, W - 12, H - 12);
            ctx.fillStyle = "#999";
            ctx.font = "12px sans-serif";
            ctx.textAlign = "center";
            ctx.fillText(this.message || "no image", W / 2, H / 2);
            return;
        }

        const r = this.shown();
        const view = this.drag ? this.drag.view : this.#view();
        const L = this.#layout(view);
        const X = (v) => L.ox + v * L.s, Y = (v) => L.oy + v * L.s;
        const [vx, vy, vw, vh] = [X(view.x), Y(view.y), view.w * L.s, view.h * L.s];
        const [rx, ry, rw, rh] = [X(r.x), Y(r.y), r.w * L.s, r.h * L.s];
        const [ix, iy, iw, ih] = [X(0), Y(0), this.iw * L.s, this.ih * L.s];
        const R = this.#ref();
        const [cx, cy, cw, ch] = [X(R.x), Y(R.y), R.w * L.s, R.h * L.s];

        ctx.fillStyle = "rgba(0,0,0,0.25)";
        ctx.fillRect(vx, vy, vw, vh);

        // padding: the fill colour, hatched so it can't be mistaken for image
        ctx.save();
        ctx.beginPath();
        ctx.rect(rx, ry, rw, rh);
        ctx.clip();
        ctx.fillStyle = PAD_COLORS[this.fill] || PAD_COLORS.gray;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = this.fill === "white" ? "rgba(0,0,0,0.25)" : "rgba(255,255,255,0.3)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let t = -rh; t < rw; t += 9) {
            ctx.moveTo(rx + t, ry + rh);
            ctx.lineTo(rx + t + rh, ry);
        }
        ctx.stroke();
        ctx.restore();

        if (this.two) {
            // only the crop is kept: inside the box, whatever of the image
            // lies outside the crop is padding, not picture
            ctx.drawImage(this.img, ix, iy, iw, ih);
            ctx.save();
            ctx.beginPath();
            ctx.rect(rx, ry, rw, rh);
            ctx.clip();
            ctx.fillStyle = PAD_COLORS[this.fill] || PAD_COLORS.gray;
            ctx.fillRect(rx, ry, rw, rh);
            ctx.restore();
            ctx.save();
            ctx.beginPath();
            const [kx0, ky0] = [Math.max(rx, cx), Math.max(ry, cy)];
            const [kx1, ky1] = [Math.min(rx + rw, cx + cw), Math.min(ry + rh, cy + ch)];
            ctx.rect(kx0, ky0, Math.max(0, kx1 - kx0), Math.max(0, ky1 - ky0));
            ctx.clip();
            ctx.drawImage(this.img, ix, iy, iw, ih);
            ctx.restore();
        } else {
            ctx.drawImage(this.img, ix, iy, iw, ih);
        }

        // dim everything outside the box
        ctx.beginPath();
        ctx.rect(vx, vy, vw, vh);
        ctx.rect(rx, ry, rw, rh);
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fill("evenodd");

        ctx.strokeStyle = "rgba(255,255,255,0.35)";
        ctx.lineWidth = 1;
        ctx.strokeRect(ix + 0.5, iy + 0.5, iw - 1, ih - 1);

        const box = (bx, by, bw, bh, color, implied, handles) => {
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.setLineDash(implied ? [4, 3] : []);
            ctx.strokeRect(bx, by, bw, bh);
            ctx.setLineDash([]);
            if (!handles) return;
            for (const [hx, hy] of [[bx, by], [bx + bw, by], [bx, by + bh], [bx + bw, by + bh]]) {
                ctx.fillRect(hx - 3, hy - 3, 6, 6);
            }
        };
        const cropping = this.#editingCrop();
        if (this.two) box(cx, cy, cw, ch, CROP_COLOR, !this.crop, cropping);
        box(rx, ry, rw, rh, "#4af", !this.rect, !cropping);

        // output size, above the box (inside it if there is no room above)
        ctx.font = "11px sans-serif";
        ctx.textAlign = "left";
        const label = `${r.w} × ${r.h}`;
        const tw = ctx.measureText(label).width + 8;
        const lx = Math.max(vx, Math.min(rx + (rw - tw) / 2, vx + vw - tw));
        const ly = ry - 3 - 14 >= vy ? ry - 17 : ry + 3;
        ctx.fillStyle = "rgba(0,0,0,0.65)";
        ctx.fillRect(lx, ly, tw, 14);
        ctx.fillStyle = "#fff";
        ctx.fillText(label, lx + 4, ly + 11);

        // info row: source size, and how much padding the box adds
        const pad = [Math.max(0, R.x - r.x), Math.max(0, R.y - r.y),
                     Math.max(0, r.x + r.w - R.x - R.w), Math.max(0, r.y + r.h - R.y - R.h)];
        let info = `Image ${this.iw} × ${this.ih}`;
        if (this.two) info += `   Crop ${R.w} × ${R.h}`;
        if (pad.some((v) => v > 0)) info += `   Pad L${pad[0]} T${pad[1]} R${pad[2]} B${pad[3]}`;
        ctx.textAlign = "center";
        ctx.fillStyle = "#aaa";
        ctx.fillText(info, W / 2, H - 6);

        if (this.two) {     // which box the pointer edits
            ctx.textAlign = "center";
            for (const [target, label, tx, tw] of TABS) {
                const on = target === this.target;
                ctx.fillStyle = on ? (target === "crop" ? CROP_COLOR : "#4af") : "rgba(0,0,0,0.6)";
                ctx.fillRect(tx, TAB_Y, tw, TAB_H);
                ctx.fillStyle = on ? "#000" : "#ddd";
                ctx.fillText(label, tx + tw / 2, TAB_Y + 12);
            }
        }
    }
}
