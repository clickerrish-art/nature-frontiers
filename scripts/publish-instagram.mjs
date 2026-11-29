import { readFile } from "node:fs/promises";
import { createInstagramApiClient } from "./instagram-runtime-api.mjs";
import { createPublicMediaHost } from "./instagram-media-host.mjs";
import { createGitHubInstagramStateStore } from "./instagram-state-store.mjs";
import { runInstagramCampaign } from "./instagram-publisher.mjs";
import { validateInstagramCampaign } from "./instagram-campaign-gate.mjs";
import { createDurablePublisherApi } from "./durable-publisher-api.mjs";
import { executeInstagramDurablePublication } from "./instagram-durable-publisher.mjs";
import { shouldOpenMetaCircuit, shouldOpenMetaCircuitFromUsage } from "./meta-error-policy.mjs";

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const campaigns = await readJson("../data/instagram-campaigns.json");
const products = await readJson("../data/products.json");
const policy = await readJson("../data/prepublish-policy.json");
const circuit = await readJson("../data/meta-circuit-breaker.json");

if (!Array.isArray(campaigns) || !Array.isArray(products)) throw new Error("Instagram campaigns and product catalogue must be JSON arrays.");
if (circuit.open === true) throw new Error("Meta circuit breaker is OPEN; human review and explicit reset are required.");
if (process.env.GITHUB_REF_NAME !== "main") {
  console.log("SAFE STOP: live Instagram publishing is permitted only from production main. No platform API request was sent.");
  process.exit(0);
}
const approved = campaigns.filter((campaign) => campaign?.network === "instagram" && campaign?.status === "approved");
if (approved.length !== 1) {
  console.log(`SAFE STOP: expected exactly one approved Instagram campaign; found ${approved.length}. No Instagram API request was sent.`);
  process.exit(0);
}
const stateBranch = "instagram-publishing-state";
const stateStore = createGitHubInstagramStateStore({
  token: process.env.GITHUB_TOKEN,
  repository: process.env.GITHUB_REPOSITORY,
  branch: stateBranch
});
const mediaHost = createPublicMediaHost({ baseUrl: process.env.INSTAGRAM_MEDIA_BASE_URL });
const api = createInstagramApiClient({
  apiVersion: process.env.META_GRAPH_API_VERSION,
  instagramUserId: process.env.INSTAGRAM_USER_ID,
  accessToken: process.env.INSTAGRAM_ACCESS_TOKEN
});
const campaign = approved[0];
const gate = validateInstagramCampaign(campaign, campaigns, policy);
const durableApi = createDurablePublisherApi({
  baseUrl: process.env.NATURE_FRONTIERS_PUBLISHER_API_URL,
  publisherSecret: process.env.PUBLISHER_DISPATCH_SECRET,
  publisherId: process.env.PUBLISHER_DISPATCH_ID,
  ownerSecret: process.env.PUBLISHER_OWNER_SECRET,
  ownerId: process.env.PUBLISHER_OWNER_ID
});
const contentId = process.env.NATURE_FRONTIERS_CONTENT_ID;
if (!contentId) throw new Error("NATURE_FRONTIERS_CONTENT_ID must identify the independently approved durable content record.");
const result = await executeInstagramDurablePublication({
  durableApi, contentId, accountId: process.env.INSTAGRAM_USER_ID, campaign, gate,
  shouldOpenCircuit: ({ status, code, message, headers }) =>
    shouldOpenMetaCircuit({ status, code, message }) || shouldOpenMetaCircuitFromUsage({
      app: headers?.app, page: headers?.page, businessUseCase: headers?.businessUseCase,
      retryAfter: headers?.retryAfter
    }),
  runCampaign: ({ onProviderError }) => runInstagramCampaign({
    campaign, history: campaigns, products, policy,
    env: process.env, stateStore, mediaHost, api, onProviderError
  })
});
if (!result.ok) {
  console.error(`SAFE STOP [${result.code}]: ${result.message}`);
  for (const item of result.issues ?? []) console.error(`[${item.code}] ${item.message}`);
  process.exit(1);
}
console.log(`Instagram campaign result: ${result.status}; media ID: ${result.mediaId ?? "none"}; permalink: ${result.permalink ?? "none"}`);
