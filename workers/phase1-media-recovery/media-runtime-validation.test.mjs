import assert from "node:assert/strict";
import test from "node:test";
import { decodeApprovedMedia } from "./media-runtime-validation.js";

test("image validation fails closed when the Worker runtime has no full image decoder", async () => {
  await assert.rejects(
    decodeApprovedMedia({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      mimeType: "image/jpeg",
      inspection: { validated: true, width: 1, height: 1 },
      imageDecoder: null,
      createImageBitmapImpl: null
    }),
    error => error.code === "MEDIA_IMAGE_DECODER_UNAVAILABLE"
  );
});

test("video validation fails closed when no Cloudflare Media binding is supplied", async () => {
  await assert.rejects(
    decodeApprovedMedia({
      bytes: new Uint8Array(24),
      mimeType: "video/mp4",
      inspection: { validated: true, durationSeconds: 1 },
      mediaBinding: null
    }),
    error => error.code === "MEDIA_VIDEO_DECODER_UNAVAILABLE"
  );
});

test("media decoder rejects unvalidated bytes before decoding", async () => {
  await assert.rejects(
    decodeApprovedMedia({
      bytes: new Uint8Array([1]),
      mimeType: "image/jpeg",
      inspection: { validated: false, width: 1, height: 1 },
      imageDecoder: null,
      createImageBitmapImpl: null
    }),
    error => error.code === "MEDIA_DECODE_INPUT_INVALID"
  );
});

test("media decoder rejects unsupported formats rather than treating inspection as decode", async () => {
  await assert.rejects(
    decodeApprovedMedia({
      bytes: new Uint8Array([1]),
      mimeType: "image/gif",
      inspection: { validated: true, width: 1, height: 1 }
    }),
    error => error.code === "MEDIA_DECODE_TYPE_UNSUPPORTED"
  );
});
