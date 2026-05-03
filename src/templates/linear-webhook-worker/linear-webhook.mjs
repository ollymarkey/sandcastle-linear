import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

export const verifyLinearSignature = (rawBody, signatureHeader, secret) => {
  if (!signatureHeader || !secret) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let actual;
  try {
    actual = Buffer.from(signatureHeader, "hex");
  } catch {
    return false;
  }

  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

export const isFreshWebhook = (webhookTimestamp, now = Date.now()) =>
  typeof webhookTimestamp === "number" &&
  Math.abs(now - webhookTimestamp) <= 60_000;

export const shouldHandleIssueEvent = (payload, headers, config) => {
  if (headers["linear-event"] !== "Issue") return false;
  if (payload.action !== "update") return false;
  if (payload.data?.team?.key !== config.teamKey) return false;
  if (payload.data?.state?.name !== config.inProgressStatus) return false;

  const previousStateName = payload.updatedFrom?.state?.name;
  return previousStateName !== config.inProgressStatus;
};

export class DeliveryStore {
  constructor(path) {
    this.path = path;
    this.deliveries = new Set();
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const content = await readFile(this.path, "utf-8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        this.deliveries = new Set(
          parsed.filter((value) => typeof value === "string"),
        );
      }
    } catch {
      this.deliveries = new Set();
    }
  }

  async has(deliveryId) {
    await this.load();
    return this.deliveries.has(deliveryId);
  }

  async add(deliveryId) {
    await this.load();
    this.deliveries.add(deliveryId);
    await writeFile(
      this.path,
      JSON.stringify([...this.deliveries].slice(-500), null, 2),
    );
  }
}
