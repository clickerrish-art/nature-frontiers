import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { shouldOpenMetaCircuit, shouldOpenMetaCircuitFromUsage } from "./meta-error-policy.mjs";
import { validatePrepublishCampaign } from "./prepublish-gate.mjs";
import { createDurablePublisherApi } from "./durable-publisher-api.mjs";
import { executeFacebookPublication } from "./facebook-durable-publisher.mjs";

const enabled = process.env.PUBLISH_ENABLED === "true";
const dryRun = process.env.PUBLISH_DRY_RUN !== "false";
const emergencyStop = process.env.PUBLISH_EMERGENCY_STOP !== "false";
const facebookPublishEnabled = process.env.FACEBOOK_PUBLISH_ENABLED === "YES";
const graphVersion = process.env.META_GRAPH_API_VERSION;
const pageId = process.env.META_PAGE_ID;
const accessToken = process.env.META_PAGE_ACCESS_TOKEN;

const products = JSON.parse(await readFile(new URL("../data/products.json", import.meta.url), "utf8"));
const campaigns = JSON.parse(await readFile(new URL("../data/campaigns.json", import.meta.url), "utf8"));
const prepublishPolicy = JSON.parse(await readFile(new URL("../data/prepublish-policy.json", import.meta.url), "utf8"));

function stop(message) {
  console.log(`SAFE STOP: ${message}`);
  process.exit(0);
}

if (!Array.isArray(products) || !Array.isArray(campaigns)) {
  throw new Error("Products and campaigns must be JSON arrays.");
}
if (process.env.GITHUB_REF_NAME !== "main") stop("Live Facebook publishing is restricted to the production main branch; feature branches cannot publish.");
if (emergencyStop) stop("PUBLISH_EMERGENCY_STOP is active; publishing is blocked.");
if (!facebookPublishEnabled) stop("FACEBOOK_PUBLISH_ENABLED is not YES; Facebook publishing is disabled.");
if (!enabled) stop("PUBLISH_ENABLED is not true; public publishing is disabled.");

const pending = campaigns.filter((c) => c?.network === "facebook" && c?.status === "approved");
if (pending.length === 0) stop("No explicitly approved Facebook campaigns exist.");

const seenCampaignIds = new Set();
for (const campaign of pending) {
  if (typeof campaign.id !== "string" || !campaign.id.trim()) {
    throw new Error("Every campaign requires a stable id.");
  }
  if (seenCampaignIds.has(campaign.id)) throw new Error(`Duplicate campaign id: ${campaign.id}`);
  seenCampaignIds.add(campaign.id);
  if (campaign.link_verified !== true) {
    throw new Error(`Campaign ${campaign.id} has not been marked link_verified by a human.`);
  }
  const product = products.find((p) => p.id === campaign.product_id);
  if (!product) throw new Error(`Campaign ${campaign.id} references an unknown product.`);
  if (product.status !== "approved") {
    throw new Error(`Product ${product.id} is not approved; current status: ${product.status}`);
  }
  if (!campaign.caption || typeof campaign.caption !== "string" || campaign.caption.length > 60000) {
    throw new Error(`Campaign ${campaign.id} needs a valid caption.`);
  }
  if (!campaign.caption.includes(product.url)) {
    throw new Error(`Campaign ${campaign.id} caption must contain the exact catalogue URL.`);
  }
  if (!campaign.caption.includes("Disclosure: This is a promotional post for a paid digital product.")) {
    throw new Error(`Campaign ${campaign.id} is missing the required paid-product promotional disclosure.`);
  }
  const parsedUrl = new URL(product.url);
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "selar.com" || product.url !== parsedUrl.href) {
    throw new Error(`Product ${product.id} has an invalid checkout URL.`);
  }
  const allWithUrl = products.filter((p) => p.url === product.url);
  if (allWithUrl.length > 1 && campaign.shared_url_confirmed !== true) {
    throw new Error(`Product ${product.id} shares its checkout URL with another product; human confirmation is required.`);
  }
}
if (pending.length !== 1) {
  throw new Error("This initial adapter permits one campaign per run to reduce duplicate-post risk.");
}

const campaign = pending[0];
const product = products.find((p) => p.id === campaign.product_id);
const contentGate = validatePrepublishCampaign(campaign, campaigns, prepublishPolicy);
if (!contentGate.ok) {
  console.error("SAFE STOP: pre-publish evidence gate failed.");
  for (const item of contentGate.issues) console.error(`[${item.code}] ${item.message}`);
  process.exit(1);
}
const trimmedCaption = campaign.caption.trim();
const message = trimmedCaption.includes(product.url)
  ? trimmedCaption
  : `${trimmedCaption}\n\n${product.url}`;

if (dryRun) {
  console.log(`DRY RUN: campaign ${campaign.id} passed local approval and link checks.`);
  console.log("No platform API request was sent.");
  process.exit(0);
}

if (!graphVersion || !/^v\d+\.\d+$/.test(graphVersion)) {
  throw new Error("META_GRAPH_API_VERSION must be set to a currently supported Meta Graph API version.");
}
if (!pageId || !accessToken) stop("Facebook Page ID or Page access token is missing.");
const api = createDurablePublisherApi({
  baseUrl: process.env.NATURE_FRONTIERS_PUBLISHER_API_URL,
  publisherSecret: process.env.PUBLISHER_DISPATCH_SECRET,
  publisherId: process.env.PUBLISHER_DISPATCH_ID,
  ownerSecret: process.env.PUBLISHER_OWNER_SECRET,
  ownerId: process.env.PUBLISHER_OWNER_ID
});
const contentId = process.env.NATURE_FRONTIERS_CONTENT_ID;
if (!contentId) throw new Error("NATURE_FRONTIERS_CONTENT_ID must identify the independently approved durable content record.");
const messageHash = createHash("sha256").update(message, "utf8").digest("hex");
const idempotencyKey = `facebook-${campaign.id}-${messageHash}`;
const result = await executeFacebookPublication({
  api, graphVersion, pageId, accessToken, contentId, message, idempotencyKey,
  shouldOpenCircuit: ({ status, code, message: errorMessage, headers }) =>
    shouldOpenMetaCircuit({ status, code, message: errorMessage }) || shouldOpenMetaCircuitFromUsage({
      app: headers?.get("x-app-usage"), page: headers?.get("x-page-usage"),
      businessUseCase: headers?.get("x-business-use-case-usage"), retryAfter: headers?.get("retry-after")
    })
});
console.log(`Facebook publication confirmed by durable reconciliation. Reservation: ${result.reservation_id}; provider id: ${result.platform_post_id}`);
