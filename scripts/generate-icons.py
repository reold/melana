"""Generate Melana PWA icons: brand bolt (yellow->orange, as in favicon.svg)
on the app's black canvas. Run: python3 scripts/generate-icons.py"""
from PIL import Image, ImageDraw
import os

OUT = os.path.join(os.path.dirname(__file__), "..", "static", "icons")
# Bolt polygon in a 500x500 space, matching favicon.svg's bolt silhouette.
BOLT = [(315,20),(70,300),(228,300),(185,480),(432,198),(272,198)]

def render(size, pad_ratio):
    ss = 4  # supersample for smooth edges
    n = size * ss
    img = Image.new("RGB", (n, n), (0, 0, 0))
    # vertical gradient #ffcc00 -> #ff7800 (favicon linear gradient stops)
    grad = Image.new("RGB", (1, n))
    top, bot = (255, 204, 0), (255, 120, 0)
    for y in range(n):
        t = y / max(n - 1, 1)
        grad.putpixel((0, y), tuple(round(top[i] + (bot[i]-top[i])*t) for i in range(3)))
    grad = grad.resize((n, n))
    mask = Image.new("L", (n, n), 0)
    d = ImageDraw.Draw(mask)
    pad = n * pad_ratio
    scale = (n - 2 * pad) / 500
    pts = [(pad + x * scale, pad + y * scale) for x, y in BOLT]
    d.polygon(pts, fill=255)
    img.paste(grad, (0, 0), mask)
    return img.resize((size, size), Image.LANCZOS)

os.makedirs(OUT, exist_ok=True)
for size in (72, 96, 128, 144, 152, 192, 384, 512):
    render(size, 0.14).save(os.path.join(OUT, f"icon-{size}.png"))
# Maskable: full-bleed, bolt inside the central safe zone.
render(512, 0.22).save(os.path.join(OUT, "icon-maskable-512.png"))
render(192, 0.22).save(os.path.join(OUT, "icon-maskable-192.png"))
# iOS home screen (no transparency, black bg is fine).
render(180, 0.14).save(os.path.join(OUT, "apple-touch-icon.png"))
print("icons written to", os.path.normpath(OUT))
