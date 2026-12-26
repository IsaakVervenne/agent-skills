# /// script
# requires-python = ">=3.11,<3.15"  # pymupdf 2.1 needs onnxruntime, which has no wheels for Python 3.15
# dependencies = ["pymupdf==2.1"]
# ///
"""Renders and measures one PDF for `shots doc` (doc.mjs runs this with `uv run --script`).

    doc_pdf.py <file.pdf> --source <deck.pptx> --shots-dir <dir> --prefix <slug> [--dpi 150] [--min-pt 9]
               [--chars '["·", "—"]'] [--hidden-included]

Writes one PNG per page into --shots-dir and prints one JSON object on stdout: the pages with their check results
(the CheckResult shape of types.mjs), the fonts, and for a .pptx the hidden slides. Text comes from PyMuPDF's
spans, so no one has to look at a page to find small text, text past the page edge, overlapping text or characters
from --chars.
"""

from __future__ import annotations

import argparse
import json
import posixpath
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile

import pymupdf

P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"

# Text outside the page counts from 1 pt past the edge: anti-aliasing and rounding stay below that.
EDGE_PT = 1.0
# Two lines overlap when they share this part of the smaller line in both directions.
OVERLAP = 0.3


def hidden_slides(path: str) -> list[bool] | None:
    """Per slide in show order, True when it is hidden (show="0" on p:sld). None when the file is not a .pptx."""
    if not path.lower().endswith(".pptx"):
        return None
    with zipfile.ZipFile(path) as z:
        pres = ET.fromstring(z.read("ppt/presentation.xml"))
        rels = ET.fromstring(z.read("ppt/_rels/presentation.xml.rels"))
        target = {r.get("Id"): r.get("Target") or "" for r in rels.iter(f"{REL}Relationship")}
        out = []
        for sid in pres.iter(f"{P}sldId"):
            t = target.get(sid.get(f"{R}id") or "", "")
            name = t.lstrip("/") if t.startswith("/") else posixpath.normpath(posixpath.join("ppt", t))
            # Only the root tag matters; iterparse stops reading after it.
            for _, el in ET.iterparse(z.open(name), events=("start",)):
                out.append(el.get("show") == "0")
                break
        return out


def snippet(text: str, n: int = 40) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= n else text[: n - 1] + "…"


def key(text: str) -> str:
    """A selector for report grouping: page numbers and counters differ per page, so digits become # (except in a
    [U+XXXX] marker)."""
    parts = re.split(r"(\[U\+[0-9A-F]+\])", snippet(text, 30))
    return '"' + "".join(p if p.startswith("[U+") else re.sub(r"\d+", "#", p) for p in parts) + '"'


def char_label(c: str) -> str:
    return f"U+{ord(c):04X} {unicodedata.name(c, '?').lower()}"


def visible(c: str) -> str:
    """The character as it shows in report.md; spaces that look like a space get their code."""
    return f"[U+{ord(c):04X}]" if c.isspace() or unicodedata.category(c) == "Zs" else f"[{c}]"


def page_lines(page: pymupdf.Page) -> list[dict]:
    """Every line with text: text, bbox, smallest and largest span size, fonts. Keeps text outside the page."""
    flags = (pymupdf.TEXTFLAGS_DICT | pymupdf.TEXT_PRESERVE_WHITESPACE) & ~pymupdf.TEXT_MEDIABOX_CLIP
    flags &= ~pymupdf.TEXT_PRESERVE_IMAGES
    lines = []
    for b, block in enumerate(page.get_text("dict", flags=flags)["blocks"]):
        if block.get("type") != 0:
            continue
        for line in block["lines"]:
            spans = [s for s in line["spans"] if s["text"].strip()]
            if not spans:
                continue
            text = "".join(s["text"] for s in line["spans"])
            x0 = min(s["bbox"][0] for s in spans)
            y0 = min(s["bbox"][1] for s in spans)
            x1 = max(s["bbox"][2] for s in spans)
            y1 = max(s["bbox"][3] for s in spans)
            lines.append({
                "text": text, "block": b, "bbox": (x0, y0, x1, y1),
                "min": min(s["size"] for s in spans), "max": max(s["size"] for s in spans),
                "fonts": sorted({s["font"] for s in spans}),
            })
    return lines


def box(b) -> dict:
    return {"x": round(b[0], 1), "y": round(b[1], 1), "width": round(b[2] - b[0], 1), "height": round(b[3] - b[1], 1)}


def check_page(page: pymupdf.Page, lines: list[dict], min_pt: float, chars: set[str]) -> list[dict]:
    out: list[dict] = []
    W, H = page.rect.width, page.rect.height
    for ln in lines:
        x0, y0, x1, y1 = ln["bbox"]
        over = {"left": -x0, "top": -y0, "right": x1 - W, "bottom": y1 - H}
        side, amount = max(over.items(), key=lambda kv: kv[1])
        if amount > EDGE_PT:
            out.append({
                "check": "doc-outside", "level": "error", "selector": key(ln["text"]), "value": f"+{amount:.0f}pt",
                "message": f'text "{snippet(ln["text"])}" ends {amount:.0f} pt past the page ({side}) and is cut off',
                "box": box(ln["bbox"]),
            })
        if ln["min"] < min_pt - 0.05:
            size = f"{ln['min']:.1f}".rstrip("0").rstrip(".")
            out.append({
                "check": "min-font", "level": "error", "selector": key(ln["text"]), "value": f"{size}pt",
                "message": f'text "{snippet(ln["text"])}" is {size} pt (minimum {min_pt:g} pt)', "box": box(ln["bbox"]),
            })
        for i, c in enumerate(ln["text"]):
            if c not in chars:
                continue
            t = ln["text"]
            ctx = (t[max(0, i - 15):i] + visible(c) + t[i + 1:i + 16]).replace("\n", " ")
            out.append({
                "check": "char", "level": "error", "selector": key(ctx), "value": char_label(c),
                "message": f'{char_label(c)} in "{ctx.strip()}"', "box": box(ln["bbox"]),
            })
    for i, a in enumerate(lines):
        for b in lines[i + 1:]:
            ax0, ay0, ax1, ay1 = a["bbox"]
            bx0, by0, bx1, by1 = b["bbox"]
            iw = min(ax1, bx1) - max(ax0, bx0)
            ih = min(ay1, by1) - max(ay0, by0)
            if iw <= 0 or ih <= 0:
                continue
            if iw < OVERLAP * min(ax1 - ax0, bx1 - bx0) or ih < OVERLAP * min(ay1 - ay0, by1 - by0):
                continue
            # The same text a hair apart is a shadow or a fake bold, drawn twice on purpose.
            if a["text"].strip() == b["text"].strip() and abs(ax0 - bx0) < 0.25 * (ay1 - ay0) and abs(ay0 - by0) < 0.25 * (ay1 - ay0):
                continue
            out.append({
                "check": "text-overlap", "level": "warn", "selector": f'{key(a["text"])} + {key(b["text"])}',
                "value": f"{iw:.0f}x{ih:.0f}pt",
                "message": f'text "{snippet(a["text"], 30)}" and "{snippet(b["text"], 30)}" overlap by {iw:.0f} x {ih:.0f} pt (a guess from the text boxes)',
                "box": box((max(ax0, bx0), max(ay0, by0), min(ax1, bx1), min(ay1, by1))),
            })
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("pdf")
    ap.add_argument("--source", required=True, help="the file the PDF came from (the PDF itself for a .pdf)")
    ap.add_argument("--shots-dir", required=True)
    ap.add_argument("--prefix", required=True)
    ap.add_argument("--dpi", type=float, default=150)
    ap.add_argument("--min-pt", type=float, default=9)
    ap.add_argument("--chars", default="[]", help="JSON list of characters to flag")
    ap.add_argument("--hidden-included", action="store_true", help="the PDF holds the hidden slides too")
    a = ap.parse_args()
    chars = set(json.loads(a.chars))

    hidden = hidden_slides(a.source)
    doc = pymupdf.open(a.pdf)
    # Pages are named after the slide number in the deck, so `s07` is slide 7 in PowerPoint, also when hidden
    # slides before it are not in the PDF. When the counts do not match, pages keep their PDF number.
    slides = None
    if hidden is not None:
        numbers = [i + 1 for i, h in enumerate(hidden) if a.hidden_included or not h]
        if len(numbers) == doc.page_count:
            slides = numbers
    pages = []
    fonts: dict[str, int] = {}
    for i, page in enumerate(doc):
        n = slides[i] if slides else i + 1
        is_hidden = bool(slides and hidden and hidden[n - 1])
        name = f"{a.prefix}-{'s' if slides else 'p'}{n:02d}{'-hidden' if is_hidden else ''}"
        pix = page.get_pixmap(dpi=round(a.dpi))
        file = f"{a.shots_dir}/{name}.png"
        pix.save(file)
        lines = page_lines(page)
        for ln in lines:
            for f in ln["fonts"]:
                fonts[f] = fonts.get(f, 0) + 1
        results = check_page(page, lines, a.min_pt, chars)
        sizes = [ln["min"] for ln in lines]
        pages.append({
            "name": name, "file": file, "number": n, "hidden": is_hidden,
            "width": pix.width, "height": pix.height,
            "metrics": {
                "pageWidthPt": round(page.rect.width, 1), "pageHeightPt": round(page.rect.height, 1),
                "lines": len(lines), **({"minFontPt": round(min(sizes), 1)} if sizes else {}),
            },
            "results": results,
        })
    json.dump({
        "pdfPages": doc.page_count,
        "slides": None if hidden is None else {"count": len(hidden), "hidden": [i + 1 for i, h in enumerate(hidden) if h]},
        "namedBySlide": slides is not None,
        "fonts": fonts,
        "pages": pages,
    }, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
