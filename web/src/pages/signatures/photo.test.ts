import { describe, expect, it } from "vitest";
import { imageKind } from "./photo";

const ascii = (value: string) => Array.from(value, (character) => character.charCodeAt(0));
const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());
const pngHeader = [137, ...ascii("PNG\r\n\x1a\n")];
const pngChunk = (name: string) => [0, 0, 0, 0, ...ascii(name), 0, 0, 0, 0];
const webpHeader = [...ascii("RIFF"), 8, 0, 0, 0, ...ascii("WEBP")];
const jpegHeader = [0xff, 0xd8];

describe("signature photo format", () => {
  it("rejects animated PNG and truncation", () => {
    expect(imageKind(bytes(pngHeader, pngChunk("IEND")))).toBe("png");
    expect(imageKind(bytes(pngHeader, pngChunk("acTL"), pngChunk("IEND")))).toBeNull();
    expect(imageKind(bytes(pngHeader, [255, 255, 255, 255], ascii("IDAT")))).toBeNull();
  });

  it("rejects animated WebP and multi-picture JPEG", () => {
    expect(imageKind(bytes(webpHeader, ascii("VP8 "), [0, 0, 0, 0]))).toBe("webp");
    expect(imageKind(bytes(webpHeader, ascii("ANIM"), [0, 0, 0, 0]))).toBeNull();
    expect(imageKind(bytes(webpHeader, ascii("VP8X"), [2, 0, 0, 0, 2, 0]))).toBeNull();
    expect(imageKind(bytes(jpegHeader, [0xff, 0xe0, 0, 6], ascii("JFIF"), [0xff, 0xd9]))).toBe("jpeg");
    expect(imageKind(bytes(jpegHeader, [0xff, 0xe2, 0, 6], ascii("MPF\0"), [0xff, 0xd9]))).toBeNull();
  });

  it("allows a HEIF still image for the browser to decode and rejects unsupported formats", () => {
    const heif = (brand: string) => bytes([0, 0, 0, 20], ascii("ftypheic"), [0, 0, 0, 0], ascii(brand));
    expect(imageKind(heif("mif1"))).toBe("heic");
    expect(imageKind(heif("msf1"))).toBeNull();
    expect(imageKind(bytes(ascii("%PDF-1.7")))).toBeNull();
    expect(imageKind(bytes(ascii("<svg>")))).toBeNull();
    expect(imageKind(bytes(ascii("GIF89a")))).toBeNull();
  });
});
