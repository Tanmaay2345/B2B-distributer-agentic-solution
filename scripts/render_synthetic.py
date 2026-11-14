#!/usr/bin/env python3
"""Render synthetic salesperson slips from eval/synthetic/cases.json.

Offline only: builds an SVG per case, converts it with macOS Quick Look
(`qlmanage`, which shapes Devanagari correctly), then adds a slight rotation
and paper noise with Pillow. Output: eval/synthetic/images/<case-id>.png.

All names in the cases are fictional (DESIGN.md §I.1: no real retailer data).
Usage: python3 scripts/render_synthetic.py
"""
import json
import random
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from xml.sax.saxutils import escape

from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
CASES = ROOT / "eval" / "synthetic" / "cases.json"
OUT = ROOT / "eval" / "synthetic" / "images"

FONTS = {
    "noteworthy": "Noteworthy",
    "bradley": "Bradley Hand",
    "marker": "Marker Felt",
    "devanagari": "Kohinoor Devanagari",
}
INK = "#1b2a6b"
WIDTH = 1100
LINE = 46


def cell_text(value):
    """Returns (text, mode) for a cell spec: plain, unclear (overwritten) or blank."""
    if value is None:
        return "", "blank"
    if isinstance(value, dict) and "unclear" in value:
        return value["unclear"], "unclear"
    if isinstance(value, dict) and "na" in value:
        return value["na"], "plain"
    return str(value), "plain"


def text(x, y, s, font, size=30, extra=""):
    return f'<text x="{x}" y="{y}" font-family="{font}" font-size="{size}" fill="{INK}" {extra}>{escape(s)}</text>'


def unclear_digits(x, y, raw, font):
    """Draws a digit, then a different digit and a scribble on top, so it is genuinely illegible."""
    first = raw.replace("?", "")[:1] or "1"
    return (
        text(x, y, first + "7", font)
        + text(x + 4, y - 2, first + "1", font, extra='opacity="0.85"')
        + f'<path d="M{x-2},{y-12} q10,-14 22,0 t22,0" stroke="{INK}" stroke-width="3" fill="none"/>'
    )


def build_svg(case):
    font = FONTS[case["font"]]
    cols = {"product": 70, "qty": 560, "unit": 660, "rate": 780, "discount": 900}
    parts = []
    y = 80
    parts.append(text(60, y, "Order slip — Salesman: A. Kumar (test)", font, 28))
    parts.append(text(760, y, "Date: 17/10/2026", font, 28))
    y += LINE + 10
    n_rows = sum(len(r["rows"]) for r in case["retailers"])
    for i, retailer in enumerate(case["retailers"], start=1):
        y += 16
        parts.append(text(60, y, f"{i}) {retailer['name']}", font, 34))
        parts.append(f'<line x1="60" y1="{y+8}" x2="520" y2="{y+8}" stroke="{INK}" stroke-width="2"/>')
        y += LINE
        if retailer.get("instructions"):
            parts.append(text(90, y, f"Note: {retailer['instructions']}", font, 26))
            y += LINE
        parts.append(text(cols["product"], y, "Item", font, 22) + text(cols["qty"], y, "Qty", font, 22)
                     + text(cols["unit"], y, "Unit", font, 22) + text(cols["rate"], y, "Rate", font, 22)
                     + text(cols["discount"], y, "Sch", font, 22))
        y += LINE - 8
        for row in retailer["rows"]:
            for key in ("product", "qty", "unit", "rate", "discount"):
                s, mode = cell_text(row.get(key))
                if mode == "unclear":
                    parts.append(unclear_digits(cols[key], y, s, font))
                elif s:
                    parts.append(text(cols[key], y, s, font))
            y += LINE
    if case.get("unassigned"):
        # Rows the salesperson could not attribute to a store ("shop?"): the correct reading is "unassigned".
        y += 10
        parts.append(f'<line x1="60" y1="{y-30}" x2="1040" y2="{y-30}" stroke="{INK}" stroke-width="1" stroke-dasharray="8 6"/>')
        for row in case["unassigned"]:
            note = f"Extra (shop?): {row['product']}, {row['qty']} {row.get('unit') or ''}".strip()
            parts.append(text(90, y, note, font, 28, extra=f'transform="rotate(-2 90 {y})"'))
            y += LINE
    height = y + 60
    lines = "".join(
        f'<line x1="0" y1="{ly}" x2="{WIDTH}" y2="{ly}" stroke="#b9cbe8" stroke-width="1"/>'
        for ly in range(130, height, LINE)
    )
    side = max(WIDTH, height)
    # Square canvas with an explicit viewBox; the paper is the cream rectangle.
    # The renderer's scale is not relied upon: render() crops to the paper afterwards.
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{side}" height="{side}" viewBox="0 0 {side} {side}">'
        f'<rect x="0" y="0" width="{WIDTH}" height="{height}" fill="#fffdf4"/>{lines}'
        f'<line x1="50" y1="0" x2="50" y2="{height}" stroke="#e7a0a0" stroke-width="2"/>'
        + "".join(parts) + "</svg>"
    )
    return svg, height


def render(case, workdir):
    svg, height = build_svg(case)
    svg_path = workdir / f"{case['id']}.svg"
    svg_path.write_text(svg, encoding="utf-8")
    size = 2 * max(WIDTH, height)
    subprocess.run(["qlmanage", "-t", "-s", str(size), "-o", str(workdir), str(svg_path)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    img = Image.open(workdir / f"{case['id']}.svg.png").convert("RGB")
    # Crop to the paper (every non-white pixel) whatever scale Quick Look used, then normalise size.
    paper = img.point(lambda v: 0 if v == 255 else 255).convert("L").getbbox()
    if paper is None:
        raise RuntimeError(f"Rendering produced an empty image for {case['id']}")
    img = img.crop(paper).resize((WIDTH, height), Image.LANCZOS)
    rnd = random.Random(case["id"])  # deterministic per case
    img = img.rotate(rnd.uniform(-1.5, 1.5), resample=Image.BICUBIC, expand=True, fillcolor=(236, 233, 224))
    noise = Image.effect_noise(img.size, 18).convert("RGB")
    img = Image.blend(img, noise, 0.06).filter(ImageFilter.GaussianBlur(0.6))
    OUT.mkdir(parents=True, exist_ok=True)
    if "--jpeg" in sys.argv:  # D-136: a photo-sized file (a 120-line slip is ~8 MB as PNG, over the 4 MB upload limit)
        img.convert("RGB").save(OUT / f"{case['id']}.jpg", quality=85)
        return OUT / f"{case['id']}.jpg"
    img.save(OUT / f"{case['id']}.png", optimize=True)
    return OUT / f"{case['id']}.png"


def main():
    # D-136: --set <dir> renders another synthetic set (eval/synthetic-long) from <dir>/cases.json into <dir>/images.
    global CASES, OUT
    if "--set" in sys.argv:
        set_dir = (ROOT / sys.argv[sys.argv.index("--set") + 1]).resolve()
        CASES, OUT = set_dir / "cases.json", set_dir / "images"
    if not shutil.which("qlmanage"):
        sys.exit("qlmanage not found: this renderer needs macOS.")
    cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
    with tempfile.TemporaryDirectory() as tmp:
        for case in cases:
            path = render(case, Path(tmp))
            print(f"{path.relative_to(ROOT)}  ({path.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
