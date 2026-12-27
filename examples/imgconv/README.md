# Image format converter

A program in our language, written to test the language on an ordinary task.
It reads PNG, QOI, BMP and PPM/PGM (it detects the format from the file contents) and writes
PNG, QOI, BMP or PPM.

```
build/compiler build examples/imgconv/main.yolo --root examples -o build/imgconv
build/imgconv photo.png photo.qoi
node examples/imgconv/test.js
```

The program reads and writes files itself (`std/fs`); it takes the output format from the
name's extension. `convert.js` is a test helper.

| File | What it does |
| --- | --- |
| `main.yolo` | arguments, reading and writing files |
| `bytes.yolo` | `Reader` and `Writer` of numbers in a byte sequence |
| `ppm.yolo`, `bmp.yolo`, `qoi.yolo` | formats |

The image in memory (pixels `0xRRGGBBAA`), PNG reading and writing and JPEG reading
come from `std/image` (until M170 PNG was a file of this example).
zlib and the checksums come from `std/compress` (until M127 they were files of this
example, with a compressor that used only fixed Huffman codes).

Scope:

- PNG, reading: all color types and depths (1–16 bits), palette with `tRNS`,
  five filters, Adam7 interlacing, CRC and Adler-32 checks. No
  transparency through a key color.
- JPEG, reading only: baseline and progressive.
- PNG, writing: 8-bit RGB or RGBA, a filter chosen for each row,
  compression with fixed Huffman codes (the file comes out ten-odd percent larger
  than with dynamic codes).
- BMP: reading 8 bits with a palette, 24 and 32 bits; writing 24 bits, or 32 bits
  with channel masks when the image has transparency.
- QOI: the whole format.
- PPM: `P6` and `P5` with depth 255; transparency is lost.

The tests (`test.js`) compare the result with separate JS implementations (PNG through
Node's zlib, QOI written independently) and, on macOS, with the `sips` program.
