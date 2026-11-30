import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { CropEditor } from "./editor.js";
import { parseAspect } from "./geometry.js";

const NODES = { LoadImageHEICCropPad: false, LoadImageHEICCropThenPad: true };   // name -> has a crop box
const MIN_EDITOR_HEIGHT = 220;
const PAD_LIMITS = ["max_pad_left", "max_pad_top", "max_pad_right", "max_pad_bottom"];
const MAX_SIDE = 16384;      // geometry.js MAX_SIDE: no limit
const editors = new Set();   // every live node's editor, for the zoom hook in setup() below

function setup(node, cropFirst) {
    const widget = (name) => node.widgets.find((w) => w.name === name);
    const image = widget("image");
    const crop = widget("crop");
    const aspect = widget("aspect_ratio");
    const multiple = widget("multiple_of");
    const fill = widget("pad_fill");
    const limits = PAD_LIMITS.map(widget);   // absent on a node from before they existed

    // `crop` is the editor's storage, not a control. Hide it, and drop its
    // input socket (litegraph addresses links by slot index, so re-point them).
    crop.hidden = true;
    crop.options = { ...crop.options, hidden: true };
    const slot = (node.inputs ?? []).findIndex((s) => s.widget?.name === "crop" || s.name === "crop");
    if (slot >= 0 && node.inputs[slot].link == null) {
        node.removeInput(slot);
        const links = node.graph?.links;
        (node.inputs ?? []).forEach((s, i) => {
            if (!links || s.link == null) return;
            const link = typeof links.get === "function" ? links.get(s.link) : links[s.link];
            if (link) link.target_slot = i;
        });
    }

    // ---- editor ----------------------------------------------------------

    const container = document.createElement("div");
    Object.assign(container.style, {
        position: "relative", width: "100%", height: "100%",
        minHeight: `${MIN_EDITOR_HEIGHT}px`, overflow: "hidden",
    });
    const editor = new CropEditor(container, (state) => writeCrop(state));
    editors.add(editor);
    const editorWidget = node.addDOMWidget("crop_editor", "croppad_editor", container, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_EDITOR_HEIGHT,
    });
    editorWidget.serialize = false;   // the box lives in `crop`, not here

    let size = null;   // true pixel size of the loaded image {w, h}

    // `crop` holds {x, y, w, h, iw, ih} for the area, plus {crop: {x, y, w, h}}
    // for the part of the image kept (the crop-then-pad node). Either may be
    // missing. Like the node, scale both if the image was swapped for another size.
    function readCrop() {
        const none = { rect: null, crop: null };
        try {
            const d = crop.value ? JSON.parse(crop.value) : null;
            if (!d) return none;
            const sx = size && d.iw ? size.w / d.iw : 1;
            const sy = size && d.ih ? size.h / d.ih : 1;
            const scaled = (b) => b && b.w > 0 && b.h > 0
                ? { x: Math.round(b.x * sx), y: Math.round(b.y * sy),
                    w: Math.max(1, Math.round(b.w * sx)), h: Math.max(1, Math.round(b.h * sy)) }
                : null;
            return { rect: scaled(d), crop: scaled(d.crop) };
        } catch {
            return none;
        }
    }

    function writeCrop({ rect, crop: window } = {}) {
        const box = (b) => ({ x: b.x, y: b.y, w: b.w, h: b.h });
        crop.value = (rect || window) && size
            ? JSON.stringify({ ...(rect && box(rect)), iw: size.w, ih: size.h, ...(window && { crop: box(window) }) })
            : "";
        node.graph?.change?.();
        node.setDirtyCanvas(true, true);
    }

    // The ratio is free text. While it does not parse the editor keeps the
    // last good one; the node reports the error when the workflow is queued.
    let ratio = null;
    function applyConstraints() {
        try {
            ratio = parseAspect(aspect.value);
        } catch { /* keep the last good ratio */ }
        editor.setConstraints({
            ratio,
            n: Number(multiple.value) || 1,
            fill: fill.value,
            pads: limits.map((w) => {
                const v = Math.round(Number(w?.value));
                return Number.isFinite(v) ? Math.max(0, Math.min(MAX_SIDE, v)) : MAX_SIDE;
            }),
        });
    }

    // ---- preview ---------------------------------------------------------

    let loadId = 0;
    async function loadPreview() {
        const id = ++loadId;
        const name = image.value;
        if (!name) return editor.setMessage("no image");
        editor.setMessage("loading…");
        try {
            const res = await api.fetchApi(`/loadheic_croppad/preview?image=${encodeURIComponent(name)}`);
            if (!res.ok) throw new Error((await res.text()) || res.statusText);
            const w = Number(res.headers.get("X-Image-Width"));
            const h = Number(res.headers.get("X-Image-Height"));
            const bitmap = await createImageBitmap(await res.blob());
            if (id !== loadId) return;               // a newer pick superseded this one
            size = { w, h };
            applyConstraints();
            const saved = readCrop();
            editor.setTwoBox(cropFirst);
            editor.setRect(saved.rect);
            editor.setCrop(saved.crop);
            editor.setImage(bitmap, w, h);
        } catch (err) {
            if (id !== loadId) return;
            size = null;
            editor.setMessage(String(err?.message ?? err).slice(0, 120));
        }
    }

    // ---- widget hooks ----------------------------------------------------

    const wrap = (w, fn) => {
        const prev = w.callback;
        w.callback = function () {
            const r = prev?.apply(this, arguments);
            fn();
            return r;
        };
    };

    wrap(image, () => {
        writeCrop();
        editor.setRect(null);
        editor.setCrop(null);
        loadPreview();
    });
    const reshape = () => {
        applyConstraints();
        if (editor.reshape()) writeCrop(editor.state());
    };
    wrap(aspect, reshape);
    wrap(multiple, reshape);
    wrap(fill, applyConstraints);
    for (const w of limits) if (w) wrap(w, reshape);

    // Loading a workflow assigns widget values directly, without callbacks.
    const prevConfigure = node.onConfigure;
    node.onConfigure = function () {
        const r = prevConfigure?.apply(this, arguments);
        loadPreview();
        return r;
    };
    const prevRemoved = node.onRemoved;
    node.onRemoved = function () {
        editors.delete(editor);
        editor.destroy();
        return prevRemoved?.apply(this, arguments);
    };

    // ---- upload (button, and drops on the node) --------------------------

    async function upload(file) {
        const body = new FormData();
        body.append("image", file, file.name);
        const res = await api.fetchApi("/upload/image", { method: "POST", body });
        if (!res.ok) throw new Error(`Upload failed (${res.status})`);
        const { name, subfolder } = await res.json();
        const value = subfolder ? `${subfolder}/${name}` : name;
        const values = image.options.values;
        if (Array.isArray(values) && !values.includes(value)) values.push(value);
        image.value = value;
        image.callback?.(value);
    }

    const toast = (severity, detail) =>
        app.extensionManager?.toast?.add({ severity, summary: "Load Image (HEIC)", detail, life: 5000 });
    const uploadSafely = (file) => upload(file).catch((err) => toast("error", String(err?.message ?? err)));

    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = "image/*,.heic,.heif";
    picker.onchange = () => {
        const file = picker.files?.[0];
        picker.value = "";
        if (file) uploadSafely(file);
    };
    const button = node.addWidget("button", "upload image", null, () => picker.click());
    button.serialize = false;
    button.options.serialize = false;   // graphToPrompt reads this one
    // sit right under the image selector
    node.widgets.splice(node.widgets.indexOf(button), 1);
    node.widgets.splice(node.widgets.indexOf(image) + 1, 0, button);

    const hasFile = (e) => [...(e.dataTransfer?.items ?? [])].some((i) => i.kind === "file");
    node.onDragOver = (e) => hasFile(e);
    node.onDragDrop = async (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (!file) return false;
        await uploadSafely(file);
        return true;
    };

    // ---- first layout ----------------------------------------------------

    applyConstraints();
    const min = node.computeSize();
    node.setSize([Math.max(node.size[0], 340), Math.max(node.size[1], min[1] + 80)]);
    loadPreview();
}

app.registerExtension({
    name: "loadheic_croppad",
    async setup() {
        // Zooming the graph scales every editor with a CSS transform that
        // nothing announces to them. The graph canvas redraws on every zoom
        // and pan, in either renderer: that is the cue for each to look again.
        for (let waited = 0; !app.canvas && waited < 5000; waited += 30) {
            await new Promise((resolve) => setTimeout(resolve, 30));
        }
        if (!app.canvas) return;
        const previous = app.canvas.onDrawForeground;
        app.canvas.onDrawForeground = function () {
            for (const editor of editors) editor.nudge();
            return previous?.apply(this, arguments);
        };
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!(nodeData.name in NODES)) return;
        const cropFirst = NODES[nodeData.name];
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            setup(this, cropFirst);
            return r;
        };
    },
});
