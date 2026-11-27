"""Generates simple synthetic sample garments (flat, front view) for testing.
These are placeholder shapes, not real product photos. Requires Pillow."""
import os
from PIL import Image, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "samples")
os.makedirs(OUT, exist_ok=True)
S = 3  # supersample for smooth edges

def tshirt(color=(52, 120, 200), W=600, H=640):
    w, h = W * S, H * S
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    p = lambda x, y: (x * S, y * S)
    # body + sleeves silhouette (flat front view)
    poly = [p(190, 40), p(410, 40), p(520, 95), p(585, 230), p(500, 262), p(470, 205),
            p(465, 600), p(135, 600), p(130, 205), p(100, 262), p(15, 230), p(80, 95)]
    d.polygon(poly, fill=color + (255,))
    # collar cut-out (transparent) + rib
    d.pieslice([p(235, -40)[0], p(235, -40)[1], p(365, 120)[0], p(365, 120)[1]], 0, 180, fill=(0, 0, 0, 0))
    d.arc([p(235, -40)[0], p(235, -40)[1], p(365, 120)[0], p(365, 120)[1]], 0, 180, fill=(30, 80, 150, 255), width=8 * S)
    # a simple chest print so alignment is visible
    d.ellipse([p(255, 240)[0], p(255, 240)[1], p(345, 330)[0], p(345, 330)[1]], fill=(255, 210, 60, 255))
    d.line([p(300, 200), p(300, 590)], fill=(40, 105, 180, 255), width=2 * S)  # opaque: alpha lines would punch holes in the garment
    return im.resize((W, H), Image.LANCZOS)

def hoodie(color=(80, 80, 90), W=640, H=720):
    w, h = W * S, H * S
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    p = lambda x, y: (x * S, y * S)
    # hood behind the neck
    d.ellipse([p(225, 5)[0], p(225, 5)[1], p(415, 150)[0], p(415, 150)[1]], fill=tuple(max(0, c - 20) for c in color) + (255,))
    # body + long sleeves
    poly = [p(215, 90), p(425, 90), p(540, 130), p(620, 400), p(545, 420), p(480, 260),
            p(478, 690), p(162, 690), p(160, 260), p(95, 420), p(20, 400), p(100, 130)]
    d.polygon(poly, fill=color + (255,))
    # neckline opening
    d.pieslice([p(255, 40)[0], p(255, 40)[1], p(385, 190)[0], p(385, 190)[1]], 0, 180, fill=tuple(max(0, c - 35) for c in color) + (255,))
    # kangaroo pocket + drawstrings
    d.rounded_rectangle([p(215, 480)[0], p(215, 480)[1], p(425, 600)[0], p(425, 600)[1]], radius=18 * S, outline=(40, 40, 48, 255), width=4 * S)
    d.line([p(290, 170), p(285, 290)], fill=(230, 230, 230, 255), width=5 * S)
    d.line([p(350, 170), p(355, 290)], fill=(230, 230, 230, 255), width=5 * S)
    return im.resize((W, H), Image.LANCZOS)

t = tshirt(); t.save(os.path.join(OUT, "tshirt.png"))
hoodie().save(os.path.join(OUT, "hoodie.png"))
# opaque JPG on a light-grey backdrop with slight noise-free gradient-free fill
bg = Image.new("RGB", t.size, (236, 236, 238))
bg.paste(t, mask=t.split()[3])
bg.save(os.path.join(OUT, "tshirt-opaque.jpg"), quality=92)
print("wrote samples to", os.path.abspath(OUT))
