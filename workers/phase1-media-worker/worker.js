import { handlePrivateMediaStream, handlePrivateMediaManifest } from "./private-media-stream.js";
export default {
 async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/internal/media-manifest/")) {
   return (await handlePrivateMediaManifest(request, env)) ?? new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname.startsWith("/internal/media-stream/")) {
   return (await handlePrivateMediaStream(request, env)) ?? new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
 }
};