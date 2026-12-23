"""Draws the moon app icon as PNG files (no extra libraries needed).

Usage: python make_icons.py <size>:<output.png> [...]
"""
import math
import struct
import sys
import zlib


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


TOP = (0x3a, 0x33, 0x73)
NIGHT = (0x16, 0x15, 0x2b)
LAMP = (0xf5, 0xb9, 0x71)
MOON = (0xec, 0xe7, 0xf6)


def pixel(x, y):
    """Colour at (x, y) in a 512 x 512 design, or None outside the rounded square."""
    r = 112
    cx = min(max(x, r), 512 - r)
    cy = min(max(y, r), 512 - r)
    if (x - cx) ** 2 + (y - cy) ** 2 > r * r:
        return None
    d = math.hypot(x - 256, y) / 512
    col = lerp(TOP, NIGHT, min(d / 0.7, 1))
    # Crescent: a disc with a second, shifted disc cut out of it.
    if (x - 240) ** 2 + (y - 262) ** 2 <= 128 ** 2 and (x - 300) ** 2 + (y - 205) ** 2 > 104 ** 2:
        col = LAMP
    if (x - 352) ** 2 + (y - 168) ** 2 <= 81 or (x - 398) ** 2 + (y - 226) ** 2 <= 36:
        col = MOON
    return col


def render(size, ss=3):
    rows = []
    n = size * ss
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (px * ss + sx + 0.5) * 512 / n
                    y = (py * ss + sy + 0.5) * 512 / n
                    c = pixel(x, y)
                    if c:
                        acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 1
            k = ss * ss
            if acc[3]:
                row += bytes([acc[0] // acc[3], acc[1] // acc[3], acc[2] // acc[3], 255 * acc[3] // k])
            else:
                row += bytes([0, 0, 0, 0])
        rows.append(bytes(row))
    return rows


def png(size, path):
    raw = b''.join(render(size))
    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
    data += chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(data)


if __name__ == '__main__':
    for arg in sys.argv[1:]:
        size, path = arg.split(':', 1)
        png(int(size), path)
        print('wrote', path)
