"""Crop/pad box geometry.

Pure integer math with no ComfyUI, torch or numpy dependency. web/geometry.js
is a line-for-line mirror of this file: the editor shows the same box the node
will cut, so every rounding rule here is integer-only (no float ratios, no
banker's rounding) and tests/test_geometry_parity.py checks the two agree.

A box is (x, y, w, h) in source-image pixels. It may extend past the image on
any side: whatever lies outside the image is padding.
"""

import json
import math
import re

MAX_TERM = 1_000_000    # largest numerator or denominator once reduced

# "W:H", "W/H", "WxH" or a bare width/height number; each number has at most
# 4 digits before and 4 after the point, so the exact-integer arithmetic below
# stays inside what JS doubles hold exactly.
_NUM = r"([0-9]{1,4})(?:\.([0-9]{1,4}))?"
_ASPECT = re.compile(_NUM + r"(?:[ ]*[:/x\u00d7][ ]*" + _NUM + ")?")
ASPECT_HELP = 'use W:H such as 16:9 or 2.39:1, a width/height number such as 1.5, or "free"'


def parse_aspect(text):
    """Aspect-ratio text -> (a, b) for "a:b" (width:height), or None for free.

    Decimals become exact fractions (1.78 -> 89:50), never floats. Raises
    ValueError for anything else, including a ratio that is zero or absurd.
    """
    s = (text or "").strip().lower()
    if s in ("", "free", "none"):
        return None
    m = _ASPECT.fullmatch(s)
    if not m:
        raise ValueError("Invalid aspect ratio %r: %s" % (text, ASPECT_HELP))

    def frac(whole, part):          # "1.25" -> (125, 100)
        part = part or ""
        return int(whole + part), 10 ** len(part)

    an, ad = frac(m[1], m[2])
    bn, bd = frac(m[3], m[4]) if m[3] else (1, 1)
    a, b = an * bd, ad * bn         # (an/ad) / (bn/bd)
    if a == 0 or b == 0:
        raise ValueError("Invalid aspect ratio %r: it cannot be zero" % text)
    g = math.gcd(a, b)
    a, b = a // g, b // g
    if a > MAX_TERM or b > MAX_TERM:
        raise ValueError("Invalid aspect ratio %r: too extreme or too precise" % text)
    return a, b


MAX_SIDE = 16384
MAX_PIXELS = 128 * 1024 * 1024


def _rnd(a, b):
    """a / b rounded half up (b > 0). Floor division, so negative a is right too."""
    return (2 * a + b) // (2 * b)


def snap_size(w, h, ratio, n):
    """Nearest valid (w, h) to the wanted size: multiples of n, and the aspect
    ratio when one is set.

    With a ratio the SHORTER side is rounded to a multiple of n and the longer
    one is derived from it. The rounding error of the derived side is then
    spread over the larger number, which keeps the ratio as close as the
    multiple allows. (16:9 at a multiple of 64 cannot be exact at every size;
    1920x1088 is as near as it gets there.)
    """
    if ratio is None:
        return max(1, _rnd(w, n)) * n, max(1, _rnd(h, n)) * n
    a, b = ratio
    if a >= b:
        q = max(1, _rnd(h, n))
        p = max(1, _rnd(q * a, b))
    else:
        p = max(1, _rnd(w, n))
        q = max(1, _rnd(p * b, a))
    return p * n, q * n


def default_size(iw, ih, ratio, n):
    """The largest valid size that fits inside the image.

    This is what an empty crop means: the full image where it already
    satisfies the constraints, otherwise the biggest cut that does. If the
    image is smaller than one multiple the result is one multiple, which
    overhangs the image (and is padded).
    """
    if ratio is None:
        return max(n, iw // n * n), max(n, ih // n * n)
    a, b = ratio
    if a >= b:
        # q (multiples of n on the short side) cannot exceed what fits in
        # either dimension; walk down from there until the long side fits.
        q = max(1, min(ih // n, iw * b // (a * n) + 1))
        while q > 1 and _rnd(q * a, b) * n > iw:
            q -= 1
        return max(1, _rnd(q * a, b)) * n, q * n
    p = max(1, min(iw // n, ih * a // (b * n) + 1))
    while p > 1 and _rnd(p * b, a) * n > ih:
        p -= 1
    return p * n, max(1, _rnd(p * b, a)) * n


def default_box(iw, ih, ratio, n):
    w, h = default_size(iw, ih, ratio, n)
    return (iw - w) // 2, (ih - h) // 2, w, h


def _ceil_div(a, b):
    return -(-a // b)


def fit_size(cw, ch, ratio, n):
    """The smallest valid (w, h) that holds a cw x ch area: multiples of n, and
    the aspect ratio when one is set. Where snap_size picks the NEAREST valid
    size, this never goes below the area, so nothing in it is cut off. It is a
    size snap_size leaves alone."""
    if ratio is None:
        return max(1, _ceil_div(cw, n)) * n, max(1, _ceil_div(ch, n)) * n
    a, b = ratio
    want_w, want_h = max(1, _ceil_div(cw, n)), max(1, _ceil_div(ch, n))
    if a >= b:
        # the short side q, in multiples; the long side is _rnd(q * a, b)
        q = max(1, want_h, _ceil_div(b * (2 * want_w - 1), 2 * a))
        while _rnd(q * a, b) < want_w:      # the bound above is exact; this is belt and braces
            q += 1
        return max(1, _rnd(q * a, b)) * n, q * n
    p = max(1, want_w, _ceil_div(a * (2 * want_h - 1), 2 * b))
    while _rnd(p * b, a) < want_h:
        p += 1
    return p * n, max(1, _rnd(p * b, a)) * n


def fit_box(win, ratio, n):
    """fit_size around the window (x, y, w, h), centered on it."""
    x, y, w, h = win
    fw, fh = fit_size(w, h, ratio, n)
    return x + (w - fw) // 2, y + (h - fh) // 2, fw, fh


def clamp_window(box, iw, ih):
    """A crop window (x, y, w, h) moved and shrunk to lie inside the image.
    None is the whole image."""
    if box is None:
        return 0, 0, iw, ih
    x, y, w, h = box
    w, h = max(1, min(iw, w)), max(1, min(ih, h))
    return max(0, min(iw - w, x)), max(0, min(ih - h, y)), w, h


def _axis(pos, size, img, before, after):
    """Start of a box of `size` along one axis of an `img`-long image, moved
    the least that keeps it legal: at least one pixel of the image inside, and
    at most `before` / `after` pixels hanging over the start / end. None if a
    box this long cannot fit within the image plus those allowances."""
    lo, hi = -before, img + after - size
    if lo > hi:
        return None
    lo, hi = max(lo, -(size - 1)), min(hi, img - 1)
    return max(lo, min(hi, pos))


def conform_box(box, iw, ih, ratio, n, pads=None):
    """Make an arbitrary box legal. Never raises for a merely odd box; only
    refuses one that would allocate an absurd amount of memory, or that cannot
    fit the padding allowed.

    pads = (left, top, right, bottom): the most the box may hang over each
    edge of the image. The default is no limit. A box over an allowance is
    shifted back inside it, the size is never changed to fit.
    """
    x, y, w, h = box
    w, h = snap_size(w, h, ratio, n)
    if w > MAX_SIDE or h > MAX_SIDE or w * h > MAX_PIXELS:
        raise ValueError(
            "Crop/pad area %dx%d is too large (limit %d px a side, %d MP)."
            % (w, h, MAX_SIDE, MAX_PIXELS >> 20))
    left, top, right, bottom = pads or (MAX_SIDE,) * 4
    x, y = _axis(x, w, iw, left, right), _axis(y, h, ih, top, bottom)
    if x is None or y is None:
        raise ValueError(
            "Crop/pad area %dx%d does not fit the %dx%d image plus the most padding "
            "allowed (left %d, top %d, right %d, bottom %d). Raise a max_pad input "
            "or choose a smaller area." % (w, h, iw, ih, left, top, right, bottom))
    return x, y, w, h


def conform_in(box, win, ratio, n, pads=None):
    """conform_box with the window (x, y, w, h) standing in for the image: the
    box must overlap it, and `pads` are measured from its edges."""
    wx, wy, ww, wh = win
    x, y, w, h = conform_box((box[0] - wx, box[1] - wy, box[2], box[3]), ww, wh, ratio, n, pads)
    return x + wx, y + wy, w, h


def _scaled(box, iw, ih, siw, sih):
    x, y, w, h = box
    if (siw, sih) != (iw, ih):
        x = _rnd(x * iw, siw)
        y = _rnd(y * ih, sih)
        w = max(1, _rnd(w * iw, siw))
        h = max(1, _rnd(h * ih, sih))
    return x, y, w, h


def _box_of(d):
    x, y, w, h = (int(d[k]) for k in ("x", "y", "w", "h"))
    if w < 1 or h < 1:
        raise ValueError
    return x, y, w, h


def parse_crops(text, iw, ih):
    """Stored crop JSON -> (box, window), each in this image's pixels or None.

    The JSON is {"x","y","w","h","iw","ih"} in source pixels, where iw/ih are
    the image size the box was drawn on, and optionally "crop": {"x","y","w",
    "h"}, the window of the image that is kept by the crop-then-pad node. If the
    file was since swapped for one of another size both are scaled to the new
    one rather than misplaced. The box may be absent when there is a window.
    """
    if not text or not text.strip():
        return None, None
    if len(text) > 4096:
        raise ValueError("Crop data is too long")
    try:
        d = json.loads(text)
        siw = int(d.get("iw", iw))
        sih = int(d.get("ih", ih))
        if siw < 1 or sih < 1:
            raise ValueError
        window = _box_of(d["crop"]) if d.get("crop") is not None else None
        box = None if window and not any(k in d for k in "xywh") else _box_of(d)
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ValueError("Crop data is not valid; clear the crop on the node.") from None
    return (box and _scaled(box, iw, ih, siw, sih)), (window and _scaled(window, iw, ih, siw, sih))


def parse_crop(text, iw, ih):
    """The box of parse_crops, or None if there is none."""
    return parse_crops(text, iw, ih)[0]


def resolve_box(text, iw, ih, ratio, n, pads=None):
    """The box the node will actually cut for these widget values."""
    box = parse_crop(text, iw, ih)
    if box is None:
        box = default_box(iw, ih, ratio, n)
    return conform_box(box, iw, ih, ratio, n, pads)


def resolve_boxes(text, iw, ih, ratio, n, pads=None):
    """Crop-then-pad node: -> (window, box).

    The window is the part of the image that is kept (the whole image when none
    is drawn). The box is the output area, which only it must snap to the ratio
    and multiple. It is placed against the window, not the image: it must
    overlap it, and `pads` are how far it may extend past the window's edges.
    With no box drawn it is the smallest valid area around the window.
    """
    box, window = parse_crops(text, iw, ih)
    window = clamp_window(window, iw, ih)
    if box is None:
        box = fit_box(window, ratio, n)
    return window, conform_in(box, window, ratio, n, pads)
