#!/usr/bin/env python3
import sys
from pathlib import Path

from PIL import Image

source, res = map(Path, sys.argv[1:3])
logo = Image.open(source).convert("RGBA")
foreground = logo.copy()
foreground.putdata([
    (255, 255, 255, 0) if r > 245 and g > 245 and b > 245 else (r, g, b, a)
    for r, g, b, a in foreground.getdata()
])

sizes = {
    "mdpi": (48, 108),
    "hdpi": (72, 162),
    "xhdpi": (96, 216),
    "xxhdpi": (144, 324),
    "xxxhdpi": (192, 432),
}
for density, (legacy_size, adaptive_size) in sizes.items():
    directory = res / f"mipmap-{density}"

    inner = int(legacy_size * 0.66)
    scaled = logo.resize((inner, inner), Image.Resampling.LANCZOS)
    legacy = Image.new("RGBA", (legacy_size, legacy_size), "white")
    offset = ((legacy_size - inner) // 2, (legacy_size - inner) // 2)
    legacy.alpha_composite(scaled, offset)
    for name in ("ic_launcher.png", "ic_launcher_round.png"):
        legacy.convert("RGB").save(directory / name, "PNG")

    # Keep the entire square inside the adaptive icon's 66dp circular safe zone.
    inner = int(adaptive_size * 0.42)
    scaled = foreground.resize((inner, inner), Image.Resampling.LANCZOS)
    adaptive = Image.new("RGBA", (adaptive_size, adaptive_size), (0, 0, 0, 0))
    offset = ((adaptive_size - inner) // 2, (adaptive_size - inner) // 2)
    adaptive.alpha_composite(scaled, offset)
    adaptive.save(directory / "ic_launcher_foreground.png", "PNG")

print("Wrote Android launcher icons")
