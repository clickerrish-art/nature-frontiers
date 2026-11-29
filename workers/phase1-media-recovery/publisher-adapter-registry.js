/**
 * Safe mapping from durable publisher jobs to Worker-native preparation ports.
 *
 * The ports may verify and prepare exact approved bytes, but provider dispatch
 * remains deliberately unavailable. No Meta request is reachable from this registry.
 */
const ADAPTERS = Object.freeze({
  "facebook:feed_post": Object.freeze({
    adapterId: "meta-facebook-page-feed-worker-v1",
    modulePath: "worker/publisher-media-handoff.js",
    prepareExport: "prepareWorkerPublisherAdapter",
    dispatchExport: "dispatchWorkerPublisherAdapter",
    runtime: "cloudflare-workers",
    mediaContract: "private-r2-sha256-pinned-image-bytes"
  }),
  "facebook:reel": Object.freeze({
    adapterId: "meta-facebook-page-reel-worker-v1",
    modulePath: "worker/publisher-media-handoff.js",
    prepareExport: "prepareWorkerPublisherAdapter",
    dispatchExport: "dispatchWorkerPublisherAdapter",
    runtime: "cloudflare-workers",
    mediaContract: "private-r2-sha256-pinned-video-bytes"
  }),
  "instagram:feed_post": Object.freeze({
    adapterId: "meta-instagram-feed-image-worker-v1",
    modulePath: "worker/publisher-media-handoff.js",
    prepareExport: "prepareWorkerPublisherAdapter",
    dispatchExport: "dispatchWorkerPublisherAdapter",
    runtime: "cloudflare-workers",
    mediaContract: "private-r2-sha256-pinned-jpeg-bytes"
  }),
  "instagram:reel": Object.freeze({
    adapterId: "meta-instagram-reel-worker-v1",
    modulePath: "worker/publisher-media-handoff.js",
    prepareExport: "prepareWorkerPublisherAdapter",
    dispatchExport: "dispatchWorkerPublisherAdapter",
    runtime: "cloudflare-workers",
    mediaContract: "private-r2-sha256-pinned-video-bytes"
  })
});

export function resolvePublisherAdapter({ platform, contentType }) {
  if (typeof platform !== "string" || typeof contentType !== "string") {
    throw new TypeError("Publisher adapter selection requires a platform and content type");
  }
  const adapter = ADAPTERS[`${platform}:${contentType}`];
  if (!adapter) throw new Error("No approved publisher adapter exists for this platform/content type");
  return Object.freeze({
    ...adapter,
    platform,
    contentType,
    status: "WORKER_NATIVE_PREPARE_ONLY",
    runtimeCompatible: true,
    planOnly: true,
    dispatchEnabled: false,
    providerMutation: false
  });
}

export function publisherAdapterMatrix() {
  return Object.entries(ADAPTERS).map(([key]) => {
    const [platform, contentType] = key.split(":");
    return resolvePublisherAdapter({ platform, contentType });
  });
}
