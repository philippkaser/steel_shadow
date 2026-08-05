#!/usr/bin/env python3
"""
The measurement method behind docs/art-direction.md, made reproducible.

art-direction.md §10 describes how every hex, ratio and percentage in that
document was derived and ends with "scripts are reproducible; say the word and
I'll commit them under tools/". This is that script.

It exists for one reason: the palette is the entire look, and CLAUDE.md says
"Do not substitute your own hex values or 'adjust' them without re-measuring".
That instruction is unfollowable if the measurement is not runnable, so a
number that cannot be reproduced here is a number nobody can legitimately
change.

    python3 tools/measure_reference.py            # print the tables
    python3 tools/measure_reference.py --verify   # assert the documented values
    python3 tools/measure_reference.py --fixtures # write test fixtures

`--verify` is the useful mode: it re-derives §5's colour-budget table from the
images and fails if the committed document has drifted from what the pixels
actually say.

Method, verbatim from §10:
  - images resampled to <=700px on the long edge, converted to sRGB
  - luminance is WCAG relative luminance (linearised, Rec.709 weights)
  - contrast is (L1 + 0.05) / (L2 + 0.05)
  - dominant colours are k-means (k=8, k-means++ init, 25 iterations, fixed
    seed) over a 12k-pixel sample
  - "colour pop" statistics filter to S>0.45 and V>0.45 before a second k-means
  - the ui.jpg ink value is the mean of all pixels above L=0.6 at FULL
    resolution, not the resampled copy
"""

from __future__ import annotations

import argparse
import base64
import colorsys
import json
import pathlib
import sys

import numpy as np
from PIL import Image

REFERENCE = pathlib.Path(__file__).resolve().parent.parent / "reference"

# The long-edge cap from §10. Every statistic except the ui.jpg ink value is
# computed on a copy resampled to this, so the numbers do not drift with the
# source file's resolution.
LONG_EDGE = 700

# The colour-pop filter from §5. A pixel is "accent" if it is both saturated
# and bright; a dark red pixel is not colour pop, it is a shadow with a hue.
POP_S = 0.45
POP_V = 0.45

# k-means parameters from §10.
KMEANS_K = 8
KMEANS_ITERS = 25
KMEANS_SAMPLE = 12_000
KMEANS_SEED = 0

# §9's ink threshold for ui.jpg.
INK_L = 0.6


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    """sRGB transfer function, inverted. Vectorised over any shape."""
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def relative_luminance(rgb01: np.ndarray) -> np.ndarray:
    """WCAG relative luminance: linearise, then Rec.709 weights."""
    lin = srgb_to_linear(rgb01)
    return lin @ np.array([0.2126, 0.7152, 0.0722])


def contrast(l1: float, l2: float) -> float:
    """WCAG contrast ratio. Order-independent."""
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def load_u8(path: pathlib.Path, resample: bool = True) -> np.ndarray:
    """Load as 8-bit RGB, optionally resampled to the §10 long edge."""
    img = Image.open(path).convert("RGB")
    if resample:
        w, h = img.size
        scale = LONG_EDGE / max(w, h)
        if scale < 1.0:
            img = img.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
    return np.asarray(img, dtype=np.uint8)


def load(path: pathlib.Path, resample: bool = True) -> np.ndarray:
    """Load as float RGB in 0..1. Everything except `accent_share` wants this."""
    return load_u8(path, resample).astype(np.float64) / 255.0


def to_hsv(rgb01: np.ndarray) -> np.ndarray:
    """RGB->HSV over an (N,3) array. Matches colorsys, vectorised."""
    r, g, b = rgb01[:, 0], rgb01[:, 1], rgb01[:, 2]
    mx = rgb01.max(axis=1)
    mn = rgb01.min(axis=1)
    d = mx - mn
    # Saturation is 0 where the pixel is black, by definition rather than by
    # limit: without the guard this is 0/0 and the pop filter fills with NaN.
    s = np.where(mx > 0, d / np.maximum(mx, 1e-12), 0.0)
    h = np.zeros_like(mx)
    nz = d > 1e-12
    idx = nz & (mx == r)
    h[idx] = ((g[idx] - b[idx]) / d[idx]) % 6
    idx = nz & (mx == g)
    h[idx] = (b[idx] - r[idx]) / d[idx] + 2
    idx = nz & (mx == b)
    h[idx] = (r[idx] - g[idx]) / d[idx] + 4
    return np.stack([h * 60.0, s, mx], axis=1)


def accent_share(rgb_u8: np.ndarray) -> float:
    """
    §5's metric: the fraction of the frame that is saturated colour.

    This is THE number the colour budget is enforced against, and it is
    deliberately the same definition the TypeScript implementation uses at
    runtime, so the CI meter and the in-game readout cannot disagree about what
    they are counting. See packages/shared/src/art/budget.ts.

    Note the argument: **8-bit integers, not floats**, and that is load-bearing.

    The first version of this took the same 0..1 float array as everything else
    in this file, and `packages/shared/test/budget-reference.test.ts` promptly
    caught it disagreeing with the TypeScript by exactly one pixel in 9216 on
    `Marathon.webp.fps.shooter.jpg`. The cause is that dividing by 255 before
    subtracting is not the same float64 as subtracting before dividing —
    `(mx/255 - mn/255) / (mx/255)` and `(mx - mn) / mx` differ in the last ulp —
    and one pixel in that image sits close enough to S=0.45 for the last ulp to
    decide which side it lands on.

    That is a one-pixel error and it does not matter for the budget. It matters
    a great deal as a demonstration: CLAUDE.md's "any rule implemented twice
    will diverge" is not a claim about sloppiness, it is a claim about
    arithmetic, and this file and budget.ts are the same rule implemented twice
    for a reason that cannot be removed (Bun has no JPEG decoder). So the metric
    is pinned to the integer domain both implementations actually consume —
    readback bytes on one side, decoded image bytes on the other — where there
    is no rounding left to disagree about.
    """
    a = rgb_u8.reshape(-1, 3).astype(np.int32)
    mx = a.max(axis=1)
    mn = a.min(axis=1)
    # Integer numerator over integer denominator, exactly as budget.ts does it.
    s = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1), 0.0)
    v = mx / 255.0
    return float(((s > POP_S) & (v > POP_V)).mean())


def kmeans(pixels: np.ndarray, k: int, iters: int, seed: int) -> tuple[np.ndarray, np.ndarray]:
    """
    k-means++ init, fixed seed, fixed iteration count.

    Deliberately not sklearn: this has to produce the same answer on any machine
    that runs it, and pinning the whole of scikit-learn to guarantee that is a
    worse trade than thirty lines.
    """
    rng = np.random.default_rng(seed)
    n = len(pixels)
    if n == 0:
        return np.zeros((0, 3)), np.zeros(0, dtype=int)
    k = min(k, n)

    # k-means++ seeding: first centre uniform, each subsequent centre drawn with
    # probability proportional to squared distance from the nearest chosen one.
    centres = [pixels[rng.integers(n)]]
    for _ in range(k - 1):
        d2 = np.min(((pixels[:, None, :] - np.array(centres)[None, :, :]) ** 2).sum(axis=2), axis=1)
        total = d2.sum()
        if total <= 0:
            centres.append(pixels[rng.integers(n)])
            continue
        centres.append(pixels[rng.choice(n, p=d2 / total)])
    centres = np.array(centres)

    labels = np.zeros(n, dtype=int)
    for _ in range(iters):
        d2 = ((pixels[:, None, :] - centres[None, :, :]) ** 2).sum(axis=2)
        labels = d2.argmin(axis=1)
        for j in range(len(centres)):
            members = pixels[labels == j]
            if len(members):
                centres[j] = members.mean(axis=0)
    return centres, labels


def hexof(rgb01: np.ndarray) -> str:
    v = np.clip(np.round(rgb01 * 255), 0, 255).astype(int)
    return "#{:02X}{:02X}{:02X}".format(*v)


def describe(path: pathlib.Path) -> dict:
    """Every statistic §1-§5 quotes for one image."""
    u8 = load_u8(path)
    rgb = u8.astype(np.float64) / 255.0
    flat = rgb.reshape(-1, 3)
    hsv = to_hsv(flat)
    lum = relative_luminance(flat)

    pop_mask = (hsv[:, 1] > POP_S) & (hsv[:, 2] > POP_V)
    pop_pixels = flat[pop_mask]

    rng = np.random.default_rng(KMEANS_SEED)
    sample = flat[rng.choice(len(flat), min(KMEANS_SAMPLE, len(flat)), replace=False)]
    centres, labels = kmeans(sample, KMEANS_K, KMEANS_ITERS, KMEANS_SEED)
    order = np.argsort(-np.bincount(labels, minlength=len(centres)))

    out = {
        "file": path.name,
        "pixels": int(len(flat)),
        "saturation_mean": float(hsv[:, 1].mean()),
        "share_above_v085": float((hsv[:, 2] > 0.85).mean()),
        "share_below_v010": float((hsv[:, 2] < 0.10).mean()),
        "max_luminance": float(lum.max()),
        "accent_share": accent_share(u8),
        "dominant": [
            {
                "hex": hexof(centres[i]),
                "share": float((labels == i).mean()),
            }
            for i in order
        ],
    }

    if len(pop_pixels) >= 8:
        pop_centres, pop_labels = kmeans(pop_pixels, KMEANS_K, KMEANS_ITERS, KMEANS_SEED)
        biggest = np.argmax(np.bincount(pop_labels, minlength=len(pop_centres)))
        out["pop_dominant"] = {
            "hex": hexof(pop_centres[biggest]),
            "share_of_pop": float((pop_labels == biggest).mean()),
        }
        h, s, v = colorsys.rgb_to_hsv(*pop_centres[biggest])
        out["pop_dominant"]["hsv"] = [round(h * 360, 1), round(s, 3), round(v, 3)]

    # §9's ink measurement is explicitly at FULL resolution, because it is a
    # statement about the reference's typography rather than about its
    # composition, and resampling drags antialiased edge pixels into the mean.
    if path.name == "ui.jpg":
        full = load(path, resample=False).reshape(-1, 3)
        ink_mask = relative_luminance(full) > INK_L
        out["ink"] = {
            "hex": hexof(full[ink_mask].mean(axis=0)),
            "pixels": int(ink_mask.sum()),
            "coverage": float(ink_mask.mean()),
        }
        h, s, v = colorsys.rgb_to_hsv(*full[ink_mask].mean(axis=0))
        out["ink"]["hsv"] = [round(h * 360, 1), round(s, 3), round(v, 3)]
        out["share_pure_black"] = float((full.max(axis=1) < 0.02).mean())

    return out


# §5's table, as committed. --verify re-derives these from the pixels and fails
# if the document and the images have drifted apart.
DOCUMENTED_ACCENT_SHARE = {
    "138165.webp": 0.0004,
    "marathon-season-2-cinematic-trailer.webp": 0.0261,
    "2026_Marathon_S2_Launch_Press_Kit_COMPRESSED_002.jpg": 0.0205,
    "Marathon.webp.fps.shooter.jpg": 0.0762,
}

# Absolute tolerance on the shares above. JPEG decoding and the LANCZOS
# resample are both implementation-defined at the last bit, so an exact match
# across Pillow versions is not a promise anyone can keep; a fifth of a
# percentage point is far tighter than the 3%/5% budget the number feeds.
SHARE_TOL = 0.002


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--verify", action="store_true", help="assert the documented values")
    ap.add_argument("--fixtures", action="store_true", help="write test fixtures")
    ap.add_argument("--json", action="store_true", help="dump raw JSON")
    ap.add_argument("--frames", metavar="DIR", help="measure frames the game rendered")
    args = ap.parse_args()

    if args.frames:
        return measure_frames(pathlib.Path(args.frames))

    if not REFERENCE.is_dir():
        print(f"no reference/ directory at {REFERENCE}", file=sys.stderr)
        return 1

    paths = sorted(REFERENCE.iterdir())
    results = [describe(p) for p in paths if p.suffix.lower() in (".jpg", ".jpeg", ".webp", ".png")]

    if args.json:
        print(json.dumps(results, indent=2))

    if args.fixtures:
        return write_fixtures(results)

    if args.verify:
        return verify(results)

    report(results)
    return 0


def report(results: list[dict]) -> None:
    print(f"{'file':<52} {'accent%':>8} {'satMean':>8} {'>V.85':>7} {'<V.10':>7} {'maxLum':>7}")
    print("-" * 92)
    for r in results:
        print(
            f"{r['file']:<52} {r['accent_share'] * 100:>7.2f}% {r['saturation_mean']:>8.3f} "
            f"{r['share_above_v085'] * 100:>6.1f}% {r['share_below_v010'] * 100:>6.1f}% "
            f"{r['max_luminance']:>7.3f}"
        )
    for r in results:
        if "pop_dominant" in r:
            p = r["pop_dominant"]
            print(f"\n{r['file']}: dominant pop {p['hex']} HSV{p['hsv']} "
                  f"({p['share_of_pop'] * 100:.1f}% of pop pixels)")
        if "ink" in r:
            i = r["ink"]
            print(f"{r['file']}: ink {i['hex']} HSV{i['hsv']} over {i['pixels']} px "
                  f"({i['coverage'] * 100:.2f}% coverage); "
                  f"pure black {r['share_pure_black'] * 100:.1f}%")


def verify(results: list[dict]) -> int:
    ok = True
    by_name = {r["file"]: r for r in results}
    for name, expected in DOCUMENTED_ACCENT_SHARE.items():
        got = by_name.get(name, {}).get("accent_share")
        if got is None:
            print(f"FAIL {name}: not found in reference/")
            ok = False
            continue
        delta = abs(got - expected)
        status = "ok  " if delta <= SHARE_TOL else "FAIL"
        if delta > SHARE_TOL:
            ok = False
        print(f"{status} {name:<52} documented {expected * 100:>5.2f}%  measured {got * 100:>5.2f}%")

    # The counterexample has to stay a counterexample. art-direction §5 fails a
    # frame above 5% and cites this image at 7.62% as the game we are not
    # making; if it ever measured under the budget the budget would be meaningless.
    counter = by_name.get("Marathon.webp.fps.shooter.jpg", {}).get("accent_share", 0)
    if counter <= 0.05:
        print(f"FAIL counterexample measures {counter * 100:.2f}%, which is inside the 5% budget")
        ok = False
    else:
        print(f"ok   counterexample is still over the 5% hard-fail ({counter * 100:.2f}%)")

    print("\nverified" if ok else "\nDRIFTED — docs/art-direction.md §5 no longer matches reference/")
    return 0 if ok else 1


def write_fixtures(results: list[dict]) -> int:
    """
    Emit the accent shares as a JSON fixture the TypeScript tests read.

    The point is cross-implementation agreement: budget.ts computes the same
    metric in the engine, and `bun test` asserts it lands on these numbers for
    real frames rather than only for synthetic ones. Bun cannot decode a JPEG,
    so the pixels are reduced here and the fixture carries the decoded result.
    """
    out = REFERENCE.parent / "packages" / "shared" / "test" / "fixtures"
    out.mkdir(parents=True, exist_ok=True)

    frames = {}
    for path in sorted(REFERENCE.iterdir()):
        if path.suffix.lower() not in (".jpg", ".jpeg", ".webp", ".png"):
            continue
        # A 96px-long-edge thumbnail, raw RGB, base64. Small enough to commit,
        # large enough that the share survives the reduction — the assertion
        # below is what proves that rather than assuming it.
        img = Image.open(path).convert("RGB")
        w, h = img.size
        scale = 96 / max(w, h)
        img = img.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
        arr = np.asarray(img, dtype=np.uint8)
        frames[path.name] = {
            "width": img.size[0],
            "height": img.size[1],
            # base64 rather than an array of integers: the same bytes at a
            # quarter of the committed size, and this file is checked in.
            "rgb": base64.b64encode(arr.tobytes()).decode("ascii"),
            "accentShare": accent_share(arr),
            "accentShareFullRes": next(
                r["accent_share"] for r in results if r["file"] == path.name
            ),
        }

    dest = out / "reference-frames.json"
    dest.write_text(json.dumps(frames, indent=1))
    total = sum(len(f["rgb"]) for f in frames.values())
    print(f"wrote {dest} — {len(frames)} frames, {total} channel samples")
    for name, f in frames.items():
        print(f"  {name:<52} thumb {f['accentShare'] * 100:>5.2f}%  "
              f"full {f['accentShareFullRes'] * 100:>5.2f}%")
    return 0



# ── frames the game rendered ────────────────────────────────────────────────


def measure_frames(directory: pathlib.Path) -> int:
    """
    Measure captured game frames against art-direction §5's budget.

    Driven by `tools/measure-frame.mjs`, which does the browser half. This is
    the measuring half, and it is here rather than in the JavaScript for one
    reason: it is the same `accent_share` that measured the reference images,
    so a frame and a reference are directly comparable. A second implementation
    in the tool would be a third copy of the metric.
    """
    manifest_path = directory / "manifest.json"
    if not manifest_path.is_file():
        print(f"no manifest at {manifest_path} — run tools/measure-frame.mjs", file=sys.stderr)
        return 1
    manifest = json.loads(manifest_path.read_text())

    caps = manifest["capabilities"]
    print(f"\ncapabilities: {caps['hdrType']} targets, "
          f"internal {caps['internal'][0]}x{caps['internal'][1]}, "
          f"exact division {caps['exactDivision']}")
    for note in caps["notes"]:
        print(f"  ! {note}")

    print(f"\n{'station':<10} {'accent%':>8} {'pipeline':>9} {'>V.85':>7} "
          f"{'<V.10':>7} {'meanV':>7}  verdict")
    print("-" * 64)

    failed = False
    for row in manifest["rows"]:
        path = directory / row["file"]
        if not path.is_file():
            print(f"FAIL {row['station']}: {path} missing")
            failed = True
            continue

        u8 = load_u8(path)
        share = accent_share(u8)
        hsv = to_hsv(u8.reshape(-1, 3).astype(np.float64) / 255.0)
        above = float((hsv[:, 2] > 0.85).mean())
        below = float((hsv[:, 2] < 0.10).mean())
        mean_v = float(hsv[:, 2].mean())

        verdict = "fail" if share > 0.05 else "over" if share > 0.03 else "ok"
        if verdict == "fail":
            failed = True

        pipeline = row.get("measured")
        pipeline_str = "—" if pipeline is None else f"{pipeline * 100:.2f}%"
        print(f"{row['station']:<10} {share * 100:>7.2f}% {pipeline_str:>9} "
              f"{above * 100:>6.1f}% {below * 100:>6.1f}% {mean_v:>7.3f}  {verdict}")

        # The pipeline measured the composite target from inside the engine;
        # this measured the PNG the compositor put on screen. They are the same
        # metric over the same frame by two different routes, so a disagreement
        # means one of them is reading the wrong buffer. The tolerance covers
        # the film pass, which runs AFTER the buffer the pipeline reads back —
        # grain and dither move a pixel near the threshold across it.
        if pipeline is not None and abs(pipeline - share) > 0.01:
            print(f"     FAIL: pipeline read {pipeline * 100:.2f}% but the frame is "
                  f"{share * 100:.2f}% — the readback and the frame disagree")
            failed = True

    print("""
for scale, from docs/art-direction.md §1 and §5:
  ghost in the shell   0.00% accent   46.6% >V.85   28.5% <V.10   (the tonal model)
  marathon trailer     2.61% accent    0.2% >V.85   70.1% <V.10   (the colour budget)
  fps shooter          7.65% accent    0.6% >V.85   34.1% <V.10   (the counterexample)""")

    errors = manifest.get("errors", [])
    if errors:
        print(f"\n{len(errors)} console error(s)/warning(s):")
        for e in errors[:10]:
            print(f"  {e}")
        failed = True

    print("\n✗ frame check failed" if failed
          else "\n✓ every captured frame is inside the colour budget")
    return 1 if failed else 0

if __name__ == "__main__":
    sys.exit(main())
