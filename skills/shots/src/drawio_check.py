# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Measures one .drawio file for `shots drawio` (drawio.mjs runs this with `uv run --script`), without a render.

    drawio_check.py <file.drawio> [--min-px 12] [--font Helvetica] [--palette '["#dae8fc"]'] [--chars '["·"]']

Prints one JSON object: the pages, the fonts with their cell counts, the smallest text, and check results in the
CheckResult shape of types.mjs:
- error: text smaller than --min-px; a font other than --font (when given); a character from --chars in a label;
- warn: a colour outside --palette (when given); two shapes or text boxes that partly overlap; an arrow with a label
  but without a source or target.
An overlap is a guess: the script knows the boxes, not where the text inside them ends.
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import re
import sys
import unicodedata
import urllib.parse
import xml.etree.ElementTree as ET
import zlib

# draw.io's defaults when the style says nothing.
DEFAULT_FONT = "Helvetica"
DEFAULT_PX = 12
COLOR_KEYS = ("fillColor", "strokeColor", "fontColor", "labelBackgroundColor", "gradientColor")
ALWAYS_OK = {"none", "default", "inherit", ""}


def load_pages(path: str) -> list[tuple[str, list[dict]]]:
    """(page name, cells) per diagram page. A cell is a dict of the mxCell attributes plus `value` and `geometry`;
    a cell wrapped in <object> or <UserObject> (custom properties) takes its id and label from the wrapper."""
    root = ET.parse(path).getroot()
    diagrams = list(root.iter("diagram")) if root.tag == "mxfile" else [root]
    pages = []
    for n, diagram in enumerate(diagrams):
        model = diagram if diagram.tag == "mxGraphModel" else diagram.find("mxGraphModel")
        if model is None and (diagram.text or "").strip():
            # Compressed: base64, raw deflate, URL-encoded.
            raw = zlib.decompress(base64.b64decode(diagram.text.strip()), -15)
            model = ET.fromstring(urllib.parse.unquote(raw.decode("utf-8")))
        cells = []
        holder = model.find("root") if model is not None else None
        for el in list(holder) if holder is not None else []:
            if el.tag == "mxCell":
                cell, value = el, el.get("value", "")
                cid = el.get("id")
            else:
                cell = el.find("mxCell")
                if cell is None:
                    continue
                value = el.get("label", "")
                cid = el.get("id") or cell.get("id")
            g = cell.find("mxGeometry")
            cells.append({**cell.attrib, "id": cid, "value": value, "geometry": dict(g.attrib) if g is not None else None})
        pages.append((diagram.get("name") or f"page {n + 1}", cells))
    return pages


def style_of(cell: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in (cell.get("style") or "").split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k] = v
        elif part:
            out[part] = ""
    return out


def visible_text(cell: dict, style: dict[str, str]) -> str:
    value = cell.get("value") or ""
    if style.get("html") == "1":
        value = re.sub(r"<br\s*/?>|</(div|p|li)>", "\n", value, flags=re.I)
        value = html.unescape(re.sub(r"<[^>]+>", "", value))
    return value.strip()


def html_sizes(value: str) -> list[float]:
    """Font sizes inside the HTML of a label (style="font-size: 20px")."""
    return [float(x) for x in re.findall(r"font-size:\s*([\d.]+)px", value or "")]


def html_fonts(value: str) -> list[str]:
    found = re.findall(r"font-family:\s*([^;\"]+)", value or "") + re.findall(r"<font[^>]*\bface=\"([^\"]+)\"", value or "")
    return [f.split(",")[0].strip().strip("'\"") for f in found]


def abs_rects(cells: list[dict]) -> dict[str, tuple[float, float, float, float]]:
    by_id = {c["id"]: c for c in cells}
    cache: dict[str, tuple[float, float, float, float]] = {}

    def rect(cid: str):
        if cid in cache:
            return cache[cid]
        c = by_id.get(cid)
        if c is None or c.get("vertex") != "1":
            return None
        g = c.get("geometry")
        if g is None or g.get("relative") == "1":
            return None
        x, y = float(g.get("x", 0)), float(g.get("y", 0))
        w, h = float(g.get("width", 0)), float(g.get("height", 0))
        p = rect(c.get("parent") or "")
        if p is not None:
            x, y = x + p[0], y + p[1]
        cache[cid] = (x, y, w, h)
        return cache[cid]

    for c in cells:
        rect(c["id"] or "")
    return cache


def ancestors(cell_id: str, by_id: dict[str, dict]) -> set[str]:
    out = set()
    c = by_id.get(cell_id)
    while c is not None and c.get("parent"):
        out.add(c["parent"])
        c = by_id.get(c["parent"])
    return out


def snippet(text: str, n: int = 40) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= n else text[: n - 1] + "…"


def char_label(c: str) -> str:
    return f"U+{ord(c):04X} {unicodedata.name(c, '?').lower()}"


def visible(c: str) -> str:
    return f"[U+{ord(c):04X}]" if c.isspace() or unicodedata.category(c) == "Zs" else f"[{c}]"


def num(v: float) -> str:
    return f"{v:g}"


def check_page(cells: list[dict], prefix: str, a, fonts: dict[str, int], sizes: list[float]) -> list[dict]:
    out: list[dict] = []
    by_id = {c["id"]: c for c in cells}
    palette = {p.lower() for p in a.palette} if a.palette is not None else None
    chars = set(a.chars)
    # Labels of an arrow can sit on child cells (style edgeLabel, parent = the arrow).
    labelled_edges = {c.get("parent") for c in cells if "edgeLabel" in style_of(c) and visible_text(c, style_of(c))}
    shapes = []
    for c in cells:
        st = style_of(c)
        cid = f"{prefix}{c['id']}"
        text = visible_text(c, st)
        if palette is not None:
            for k in COLOR_KEYS:
                v = st.get(k, "").lower()
                if v not in ALWAYS_OK and v not in palette:
                    out.append({"check": "palette", "level": "warn", "selector": cid, "value": f"{k}={v}",
                                "message": f"{k}={v} is not in the palette"})
        if c.get("vertex") == "1" and "edgeLabel" not in st:
            # Shapes without text (legend swatches, dots) can cover text too.
            shapes.append(c["id"])
        if c.get("edge") == "1" and (text or c["id"] in labelled_edges) and (not c.get("source") or not c.get("target")):
            label = text or next(visible_text(x, style_of(x)) for x in cells if x.get("parent") == c["id"] and "edgeLabel" in style_of(x))
            end = "source" if not c.get("source") else "target"
            out.append({"check": "edge-unattached", "level": "warn", "selector": cid, "value": f"no {end}",
                        "message": f'arrow with label "{snippet(label, 30)}" has no {end} shape'})
        if not text:
            continue
        families = [st.get("fontFamily", DEFAULT_FONT)] + html_fonts(c.get("value", ""))
        for fam in families:
            fonts[fam] = fonts.get(fam, 0) + 1
        if a.font:
            for fam in sorted(set(families)):
                if fam != a.font:
                    out.append({"check": "font", "level": "error", "selector": cid, "value": fam,
                                "message": f'font {fam}, not {a.font} ("{snippet(text)}")'})
        size = min([float(st.get("fontSize", DEFAULT_PX))] + html_sizes(c.get("value", "")))
        sizes.append(size)
        if size < a.min_px:
            out.append({"check": "min-font", "level": "error", "selector": cid, "value": f"{num(size)}px",
                        "message": f'text "{snippet(text)}" is {num(size)} px (minimum {num(a.min_px)} px)'})
        for i, ch in enumerate(text):
            if ch in chars:
                ctx = (text[max(0, i - 15):i] + visible(ch) + text[i + 1:i + 16]).replace("\n", " ")
                out.append({"check": "char", "level": "error", "selector": cid, "value": char_label(ch),
                            "message": f'{char_label(ch)} in "{ctx.strip()}"'})
    rects = abs_rects(cells)
    leaf = [cid for cid in shapes if cid in rects]
    for i, a_id in enumerate(leaf):
        for b_id in leaf[i + 1:]:
            if a_id in ancestors(b_id, by_id) or b_id in ancestors(a_id, by_id):
                continue
            ax, ay, aw, ah = rects[a_id]
            bx, by, bw, bh = rects[b_id]
            ix = min(ax + aw, bx + bw) - max(ax, bx)
            iy = min(ay + ah, by + bh) - max(ay, by)
            if ix <= 2 or iy <= 2:
                continue
            inside = (ax <= bx and ay <= by and ax + aw >= bx + bw and ay + ah >= by + bh) or \
                     (bx <= ax and by <= ay and bx + bw >= ax + aw and by + bh >= ay + ah)
            # A large shape without text (a background, a legend frame) is a container: text that sticks out of it a
            # little is no error. A small shape without text (a swatch, a dot) over text is.
            empty = [x for x in (a_id, b_id) if not visible_text(by_id[x], style_of(by_id[x]))]
            if empty and any(rects[e][2] * rects[e][3] > min(aw * ah, bw * bh) for e in empty):
                continue
            if not inside:
                out.append({"check": "overlap", "level": "warn", "selector": f"{prefix}{a_id} + {prefix}{b_id}",
                            "value": f"{ix:.0f}x{iy:.0f}px",
                            "message": f"{a_id} and {b_id} overlap by {ix:.0f} x {iy:.0f} px (a guess from the boxes)",
                            "box": {"x": max(ax, bx), "y": max(ay, by), "width": ix, "height": iy}})
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("file")
    ap.add_argument("--min-px", type=float, default=DEFAULT_PX)
    ap.add_argument("--font", default=None, help="the only font family allowed")
    ap.add_argument("--palette", default=None, help="JSON list of allowed colours")
    ap.add_argument("--chars", default="[]", help="JSON list of characters to flag")
    a = ap.parse_args()
    a.palette = json.loads(a.palette) if a.palette else None
    a.chars = json.loads(a.chars)
    pages = load_pages(a.file)
    fonts: dict[str, int] = {}
    sizes: list[float] = []
    results = []
    for n, (_, cells) in enumerate(pages):
        # Ids are unique per page only, so cells on later pages carry the page number.
        results += check_page(cells, "" if n == 0 else f"p{n + 1}:", a, fonts, sizes)
    json.dump({
        "pages": [name for name, _ in pages],
        "cells": sum(len(c) for _, c in pages),
        "fonts": fonts,
        "minFontPx": min(sizes) if sizes else None,
        "results": results,
    }, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
