"""Generates crisp Windows .ico and colored notification .png icons for EURUSD-Dashboard.exe."""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ASSETS_DIR = Path(__file__).resolve().parent / "assets"
ASSETS_DIR.mkdir(parents=True, exist_ok=True)


def make_app_icon() -> Image.Image:
    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Dark navy institutional rounded badge
    d.rounded_rectangle((10, 10, 246, 246), radius=52, fill=(13, 21, 38, 255), outline=(56, 189, 248, 255), width=8)

    # Subtle grid line
    d.line((38, 178, 218, 178), fill=(30, 58, 95, 255), width=4)
    d.line((38, 128, 218, 128), fill=(24, 46, 76, 255), width=3)

    # Upward bullish FX chart line (emerald green)
    pts = [(42, 182), (88, 146), (126, 162), (178, 94), (214, 72)]
    d.line(pts, fill=(16, 185, 129, 255), width=14, joint="curve")
    # Arrowhead
    d.polygon([(218, 66), (186, 68), (212, 98)], fill=(16, 185, 129, 255))

    # Crisp gold/white accent dot at breakout
    d.ellipse((166, 82, 190, 106), fill=(250, 204, 21, 255))

    # Bottom label bar "EUR/USD"
    try:
        font = ImageFont.truetype("arialbd.ttf", 36)
    except Exception:
        try:
            font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 34)
        except Exception:
            font = ImageFont.load_default()
    txt = "EUR/USD"
    bbox = d.textbbox((0, 0), txt, font=font)
    tw = bbox[2] - bbox[0]
    d.text(((size - tw) / 2, 190), txt, fill=(241, 245, 249, 255), font=font)
    return img


def make_notif_icon(bg_rgb: tuple[int, int, int], direction: str) -> Image.Image:
    size = 128
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((4, 4, 124, 124), radius=26, fill=(*bg_rgb, 255))

    if direction == "bull":
        # Upward arrow
        d.rectangle((54, 46, 74, 102), fill=(255, 255, 255, 255))
        d.polygon([(64, 20), (28, 58), (100, 58)], fill=(255, 255, 255, 255))
    elif direction == "bear":
        # Downward arrow
        d.rectangle((54, 26, 74, 82), fill=(255, 255, 255, 255))
        d.polygon([(64, 108), (28, 70), (100, 70)], fill=(255, 255, 255, 255))
    else:
        # Right arrow
        d.rectangle((26, 54, 82, 74), fill=(255, 255, 255, 255))
        d.polygon([(106, 64), (70, 32), (70, 96)], fill=(255, 255, 255, 255))
    return img


def main() -> None:
    app_img = make_app_icon()
    app_img.save(ASSETS_DIR / "app-icon.png")
    app_img.save(
        ASSETS_DIR / "app-icon.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    make_notif_icon((13, 138, 60), "bull").save(ASSETS_DIR / "notif-bull.png")
    make_notif_icon((225, 0, 0), "bear").save(ASSETS_DIR / "notif-bear.png")
    make_notif_icon((180, 83, 9), "neut").save(ASSETS_DIR / "notif-neut.png")
    print(f"Generated icons in {ASSETS_DIR}")


if __name__ == "__main__":
    main()
