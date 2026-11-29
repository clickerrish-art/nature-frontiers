export function createMemoryInstagramStateStore(initial = { version: 1, reservations: {} }) {
  let state = structuredClone(initial);
  return {
    async read() { return structuredClone(state); },
    async write(next) { state = structuredClone(next); return structuredClone(state); }
  };
}

export function createGitHubInstagramStateStore({ token, repository, branch, fetchImpl = fetch }) {
  if (!token || !repository || !branch || branch === "main" || branch === "master") {
    throw new Error("Instagram state requires a token, repository and a non-default feature branch.");
  }
  const path = "data/instagram-publishing-state.json";
  const url = `https://api.github.com/repos/${repository}/contents/${path}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
  let lastSeenSha = null;
  async function readFile() {
    const response = await fetchImpl(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
    if (!response.ok) throw new Error(`Instagram durable state read failed (HTTP ${response.status}).`);
    const file = await response.json();
    const state = JSON.parse(Buffer.from(String(file.content).replace(/\s/g, ""), "base64").toString("utf8"));
    if (state?.version !== 1 || !state.reservations || typeof state.reservations !== "object") throw new Error("Instagram durable state schema is invalid.");
    return { sha: file.sha, state };
  }
  return {
    async read() {
      const current = await readFile();
      lastSeenSha = current.sha;
      return current.state;
    },
    async write(next) {
      const current = await readFile();
      if (!lastSeenSha || current.sha !== lastSeenSha) {
        throw new Error("Instagram durable state changed concurrently; reservation compare-and-swap failed. Stop before any platform call.");
      }
      const response = await fetchImpl(url, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Persist Instagram campaign reservation and recovery state",
          content: Buffer.from(JSON.stringify(next, null, 2) + "\n").toString("base64"),
          sha: current.sha,
          branch
        })
      });
      if (!response.ok) throw new Error(`Instagram state compare-and-swap failed (HTTP ${response.status}); stop and inspect before any publish retry.`);
      const saved = await response.json();
      lastSeenSha = saved.content?.sha ?? null;
      if (!lastSeenSha) {
        const refreshed = await readFile();
        lastSeenSha = refreshed.sha;
      }
      return saved;
    }
  };
}

/** D1-backed adapter for the Instagram container/publish state machine. */
export function createDurableInstagramStateStore({ campaignId, reservation, updateProgress }) {
  if (!campaignId || !reservation?.reservation_id || typeof updateProgress !== "function") throw new Error("A durable Instagram reservation and progress updater are required.");
  const initial = { version: 1, reservations: {} };
  if (reservation.provider_phase === "container_created") {
    if (typeof reservation.provider_container_id !== "string" || !reservation.provider_container_id) throw new Error("A persisted Instagram container ID is required to resume container_created progress.");
    initial.reservations[campaignId] = { campaign_id: campaignId, status: "container_created", container_id: reservation.provider_container_id, started_at: reservation.started_at ?? new Date().toISOString() };
  } else if (reservation.provider_phase !== "reserved") {
    throw new Error("Instagram provider progress is ambiguous and requires owner reconciliation.");
  }
  let current = structuredClone(initial);
  return {
    async read() { return structuredClone(current); },
    async write(next) {
      const previous = current.reservations[campaignId], updated = next?.reservations?.[campaignId];
      if (!updated || updated.campaign_id !== campaignId) throw new Error("Instagram progress must retain its durable campaign reservation.");
      if (updated.status === "container_creating" && previous?.status === "reserved") {
        await updateProgress({ expectedPhase: "reserved", phase: "container_creating" });
      } else if (updated.status === "container_created" && previous?.status === "container_creating") {
        if (typeof updated.container_id !== "string" || !updated.container_id) throw new Error("Provider container ID is required.");
        await updateProgress({ expectedPhase: "container_creating", phase: "container_created", providerContainerId: updated.container_id });
      } else if (updated.status === "publishing" && previous?.status === "container_created") {
        await updateProgress({ expectedPhase: "container_created", phase: "publishing" });
      } else if (updated.status === "reserved" && !previous) {
        // The reservation itself was atomically created by the D1 API.
      } else if (!["unknown", "published_unverified", "published"].includes(updated.status) && updated.status !== previous?.status) {
        throw new Error("Unsupported Instagram durable progress transition.");
      }
      current = structuredClone(next);
      return structuredClone(current);
    }
  };
}
