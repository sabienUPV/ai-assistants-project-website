"""Image normalization and fingerprinting shared by the indexer and the matcher.

Changing anything here invalidates stored fingerprints: bump SCHEMA_VERSION in db.py.
"""

import hashlib
import io
from dataclasses import dataclass

from PIL import Image

WHITE_THRESHOLD = 245
DHASH_SIZE = (9, 8)
THUMB_SIZE = (16, 16)


@dataclass(frozen=True)
class Fingerprint:
    sha256: str
    dhash: str
    thumb: bytes
    blank: bool


def normalize(image):
    """Flatten onto white, convert to grayscale, crop white margins and pad to a square.

    Returns (square "L" image, whether the image has no visible content).
    """
    rgba = image.convert("RGBA")
    background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    background.alpha_composite(rgba)
    gray = background.convert("L")

    content = gray.point(lambda value: 255 if value < WHITE_THRESHOLD else 0).getbbox()
    if content is None:
        return Image.new("L", (1, 1), 255), True
    cropped = gray.crop(content)

    side = max(cropped.size)
    square = Image.new("L", (side, side), 255)
    square.paste(cropped, ((side - cropped.width) // 2, (side - cropped.height) // 2))
    return square, False


def dhash_hex(image):
    """64-bit difference hash of a grayscale image as 16 lowercase hex characters.

    Text storage avoids overflowing SQLite's signed 64-bit integers.
    """
    width, height = DHASH_SIZE
    pixels = image.resize(DHASH_SIZE, Image.Resampling.LANCZOS).tobytes()
    value = 0
    for row in range(height):
        for column in range(width - 1):
            offset = row * width + column
            value = (value << 1) | (pixels[offset] > pixels[offset + 1])
    return f"{value:016x}"


def hamming(first, second):
    return (int(first, 16) ^ int(second, 16)).bit_count()


def thumb_mae(first, second):
    """Mean absolute error (0-255) between two thumbnails."""
    return sum(abs(a - b) for a, b in zip(first, second, strict=True)) / len(first)


def fingerprint(data):
    """Fingerprint encoded image bytes entirely in memory."""
    with Image.open(io.BytesIO(data)) as image:
        normalized, blank = normalize(image)
    return Fingerprint(
        sha256=hashlib.sha256(data).hexdigest(),
        dhash=dhash_hex(normalized),
        thumb=normalized.resize(THUMB_SIZE, Image.Resampling.LANCZOS).tobytes(),
        blank=blank,
    )
