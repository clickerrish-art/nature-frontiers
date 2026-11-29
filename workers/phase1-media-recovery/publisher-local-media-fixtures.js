/**
 * Deterministic, synthetic media fixtures for the disposable local D1 publisher
 * HTTP integration harness. These bytes never leave the local Worker process.
 */
const u32 = value => Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
const ascii = value => new TextEncoder().encode(value);
const join = (...parts) => {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};
const box = (type, payload) => join(u32(payload.length + 8), ascii(type), payload);
const fullBox = (type, payload) => box(type, join(Uint8Array.of(0, 0, 0, 0), payload));

function pngFixture() {
  return new Uint8Array(BufferlessBase64.decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAD0lEQVR4nGNgYPgHRmAKABfeA/n0AEaqAAAAAElFTkSuQmCC"));
}
function jpegFixture() {
  const frame = join(Uint8Array.of(8), Uint8Array.of(1, 64), Uint8Array.of(1, 64), Uint8Array.of(3),
    Uint8Array.of(1, 0x11, 0), Uint8Array.of(2, 0x11, 0), Uint8Array.of(3, 0x11, 0));
  const sof = join(Uint8Array.of(0xff, 0xc0), Uint8Array.of(0, 17), frame);
  const sos = Uint8Array.of(0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0);
  return join(Uint8Array.of(0xff, 0xd8), sof, sos, Uint8Array.of(0x11, 0x22, 0x33), Uint8Array.of(0xff, 0xd9));
}
function mp4Fixture(sampleByte) {
  const ftyp = box("ftyp", join(ascii("isom"), u32(0x200), ascii("isomiso2avc1mp41")));
  const tkhdPayload = new Uint8Array(84);
  tkhdPayload.set(u32(540 << 16), tkhdPayload.length - 8);
  tkhdPayload.set(u32(960 << 16), tkhdPayload.length - 4);
  const tkhd = fullBox("tkhd", tkhdPayload);
  const hdlrPayload = new Uint8Array(20);
  hdlrPayload.set(ascii("vide"), 4);
  const hdlr = fullBox("hdlr", hdlrPayload);
  const mdhdPayload = new Uint8Array(20);
  mdhdPayload.set(u32(24), 8);
  mdhdPayload.set(u32(96), 12);
  const mdhd = fullBox("mdhd", mdhdPayload);
  const sttsPayload = join(u32(1), u32(96), u32(1));
  const stts = fullBox("stts", sttsPayload);
  const stsz = fullBox("stsz", join(u32(4), u32(96)));
  const avc1 = box("avc1", new Uint8Array(78));
  const stsd = fullBox("stsd", join(u32(1), avc1));
  const stbl = box("stbl", join(stts, stsz, stsd));
  const minf = box("minf", stbl);
  const mdia = box("mdia", join(hdlr, mdhd, minf));
  const trak = box("trak", join(tkhd, mdia));
  const moov = box("moov", trak);
  const mdat = box("mdat", new Uint8Array(384).fill(sampleByte));
  return join(ftyp, moov, mdat);
}
const BufferlessBase64 = {
  decode(value) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const output = [];
    let buffer = 0, bits = 0;
    for (const char of value.replace(/=+$/, "")) {
      buffer = (buffer << 6) | alphabet.indexOf(char);
      bits += 6;
      if (bits >= 8) { bits -= 8; output.push((buffer >> bits) & 255); }
    }
    return Uint8Array.from(output);
  }
};
export function createLocalPublisherMediaFixtures() {
  return Object.freeze([
    Object.freeze({ key: "private-media/local-publisher-fixtures/facebook-feed.png", platform: "facebook", contentType: "feed_post", mimeType: "image/png", bytes: pngFixture(), width: 2, height: 2 }),
    Object.freeze({ key: "private-media/local-publisher-fixtures/facebook-reel.mp4", platform: "facebook", contentType: "reel", mimeType: "video/mp4", bytes: mp4Fixture(0x5a), width: 540, height: 960 }),
    Object.freeze({ key: "private-media/local-publisher-fixtures/instagram-feed.jpg", platform: "instagram", contentType: "feed_post", mimeType: "image/jpeg", bytes: jpegFixture(), width: 320, height: 320 }),
    Object.freeze({ key: "private-media/local-publisher-fixtures/instagram-reel.mp4", platform: "instagram", contentType: "reel", mimeType: "video/mp4", bytes: mp4Fixture(0x6b), width: 540, height: 960 })
  ]);
}
