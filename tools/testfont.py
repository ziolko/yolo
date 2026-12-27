# Makes the small TrueType font that tests/run/std_font.yolo reads, and prints it
# as hex: 1000 units per em, six glyphs.
#   0 .notdef  a frame            1 space             2 'A' a triangle
#   3 'B' a square with a hole    4 'o' a ring of curves (off-curve points only)
#   5 U+00C5 and U+1F600: 'A' with a small 'o' above it (a composite)
# With "ttc" as its argument: a collection of two faces, the second without kerning.
import struct, sys

def simple(contours):
    """contours: lists of (x, y, onCurve)."""
    points = [p for c in contours for p in c]
    if not points:
        return b''
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    out = struct.pack('>hhhhh', len(contours), min(xs), min(ys), max(xs), max(ys))
    end = -1
    for c in contours:
        end += len(c)
        out += struct.pack('>H', end)
    out += struct.pack('>H', 0)                      # no instructions
    out += bytes(1 if p[2] else 0 for p in points)   # flags: every coordinate a word
    last = 0
    for x in xs:
        out += struct.pack('>h', x - last)
        last = x
    last = 0
    for y in ys:
        out += struct.pack('>h', y - last)
        last = y
    return out

def composite(parts, box):
    """parts: (glyph, dx, dy, scale or None)."""
    out = struct.pack('>hhhhh', -1, *box)
    for i, (glyph, dx, dy, scale) in enumerate(parts):
        flags = 0x0001 | 0x0002                      # words, offsets
        if scale is not None:
            flags |= 0x0008
        if i < len(parts) - 1:
            flags |= 0x0020
        out += struct.pack('>HHhh', flags, glyph, dx, dy)
        if scale is not None:
            out += struct.pack('>h', int(scale * 16384))
    return out

def pad(data):
    return data + b'\0' * (-len(data) % 4)

def font(kerning=True):
    on = lambda x, y: (x, y, True)
    off = lambda x, y: (x, y, False)
    glyphs = [
        simple([[on(50, 0), on(50, 700), on(450, 700), on(450, 0)],
                [on(100, 50), on(400, 50), on(400, 650), on(100, 650)]]),
        b'',
        simple([[on(0, 0), on(300, 700), on(600, 0)]]),
        simple([[on(100, 0), on(100, 600), on(500, 600), on(500, 0)],
                [on(200, 200), on(400, 200), on(400, 400), on(200, 400)]]),
        simple([[off(50, 250), off(50, 500), off(450, 500), off(450, 0), off(50, 0)]]),
        composite([(2, 0, 0, None), (4, 175, 650, 0.5)], (0, 0, 600, 900)),
    ]
    advances = [500, 250, 600, 600, 500, 600]
    bearings = [50, 0, 0, 100, 50, 0]

    glyf = b''
    offsets = [0]
    for g in glyphs:
        glyf += pad(g)
        offsets.append(len(glyf))
    loca = b''.join(struct.pack('>H', o // 2) for o in offsets)

    head = struct.pack('>IIIIHHQQhhhhHHhhh', 0x00010000, 0x00010000, 0, 0x5F0F3CF5, 0, 1000, 0, 0,
                       0, 0, 600, 900, 0, 8, 2, 0, 0)
    hhea = struct.pack('>IhhhHhhhhhhhhhhhH', 0x00010000, 800, -200, 100, 600, 0, 0, 600, 1, 0, 0, 0, 0, 0, 0, 0, len(glyphs))
    maxp = struct.pack('>IH', 0x00010000, len(glyphs)) + b'\0' * 26
    hmtx = b''.join(struct.pack('>Hh', a, b) for a, b in zip(advances, bearings))

    # cmap: format 4 for ' ', 'A', 'B', 'o', U+00C5; format 12 with U+1F600 as well.
    chars = [(0x20, 1), (0x41, 2), (0x42, 3), (0x6F, 4), (0xC5, 5)]
    segs = [(0x20, 0x20, 1), (0x41, 0x42, 2), (0x6F, 0x6F, 4), (0xC5, 0xC5, 5), (0xFFFF, 0xFFFF, 0)]
    n = len(segs)
    f4 = struct.pack('>HHHHHHH', 4, 16 + 8 * n, 0, n * 2, 8, 2, n * 2 - 8)
    f4 += b''.join(struct.pack('>H', e) for _, e, _ in segs) + struct.pack('>H', 0)
    f4 += b''.join(struct.pack('>H', s) for s, _, _ in segs)
    f4 += b''.join(struct.pack('>H', (g - s) & 0xFFFF if s != 0xFFFF else 1) for s, _, g in segs)
    f4 += struct.pack('>H', 0) * n
    groups = [(c, c, g) for c, g in chars] + [(0x1F600, 0x1F600, 5)]
    f12 = struct.pack('>HHIII', 12, 0, 16 + 12 * len(groups), 0, len(groups))
    f12 += b''.join(struct.pack('>III', *g) for g in groups)
    cmap = struct.pack('>HH', 0, 2) + struct.pack('>HHI', 3, 1, 20) + struct.pack('>HHI', 3, 10, 20 + len(f4)) + f4 + f12

    # kern: 'A' then 'B' closer by 80, 'B' then 'A' apart by 40.
    pairs = [(2, 3, -80), (3, 2, 40)]
    sub = struct.pack('>HHHH', len(pairs), 2, 1, 0) + b''.join(struct.pack('>HHh', *p) for p in pairs)
    kern = struct.pack('>HH', 0, 1) + struct.pack('>HHH', 0, 6 + len(sub), 1) + sub

    os2 = struct.pack('>HhHHH', 4, 480, 400, 5, 0) + b'\0' * 58 + struct.pack('>hhhHH', 750, -250, 50, 900, 300) + b'\0' * 8 + struct.pack('>h', 480) + b'\0' * 8

    def record(text, name):
        return name, text.encode('utf-16-be')
    names = [record('Test Sans', 1), record('Regular', 2), record('Test Sans', 4)]
    strings = b''
    records = b''
    for name, text in names:
        records += struct.pack('>HHHHHH', 3, 1, 0x409, name, len(text), len(strings))
        strings += text
    name = struct.pack('>HHH', 0, len(names), 6 + 12 * len(names)) + records + strings

    tables = {'OS/2': os2, 'cmap': cmap, 'glyf': glyf, 'head': head, 'hhea': hhea, 'hmtx': hmtx,
              'loca': loca, 'maxp': maxp, 'name': name}
    if kerning:
        tables['kern'] = kern
    return tables

def sfnt(tables, base=0):
    """One face; the tables' offsets count from the start of the file, `base` before it."""
    tags = sorted(tables)
    at = 12 + 16 * len(tags)
    directory = struct.pack('>IHHHH', 0x00010000, len(tags), 128, 3, len(tags) * 16 - 128)
    body = b''
    for tag in tags:
        data = tables[tag]
        directory += tag.encode() + struct.pack('>III', 0, base + at + len(body), len(data))
        body += pad(data)
    return directory + body

if sys.argv[1:] == ['ttc']:
    first = sfnt(font(), 20)
    second = sfnt(font(False), 20 + len(first))
    out = b'ttcf' + struct.pack('>III', 0x00010000, 2, 20) + struct.pack('>I', 20 + len(first)) + first + second
else:
    out = sfnt(font())
hexed = out.hex()
print('\n'.join(hexed[i:i + 96] for i in range(0, len(hexed), 96)))
