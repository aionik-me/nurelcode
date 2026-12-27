import zlib from "node:zlib"

// A real 8-bit truecolor PNG, width × height pixels of one color or of color(x, y) ([r, g, b, a?]),
// for tests that need an image file the decoder, the image library and the viewers read.
export function solidPNG(width, height, color) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data])
    const framed = Buffer.alloc(body.length + 8)
    framed.writeUInt32BE(data.length, 0)
    body.copy(framed, 4)
    framed.writeUInt32BE(zlib.crc32(body), body.length + 4)
    return framed
  }
  const pixel = typeof color === "function" ? color : () => color
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, pixel(0, 0).length === 4 ? 6 : 2, 0, 0, 0], 8)
  const rows = Array.from({ length: height }, (_, y) => Buffer.from([0, ...Array.from({ length: width }, (_, x) => pixel(x, y)).flat()]))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))])
}
