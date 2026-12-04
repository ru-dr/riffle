// A small Pub/Sub pull client over the REST API, so the worker bundles to one file with no gRPC
// dependency. Credentials come from the GKE metadata server (Workload Identity: the pod runs as
// riffle-staging-app-github, shared with the check-run service); PUBSUB_EMULATOR_HOST points it at the emulator without credentials.

export interface Received {
  ackId: string;
  message: { data?: string; messageId: string; orderingKey?: string; attributes?: Record<string, string> };
}

type Fetch = typeof fetch;

const METADATA_TOKEN =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

export class Subscription {
  private token?: { value: string; until: number };
  private readonly base: string;
  private readonly emulator: boolean;

  constructor(
    project: string,
    subscription: string,
    private readonly f: Fetch = fetch,
    emulator = process.env.PUBSUB_EMULATOR_HOST,
  ) {
    const root = emulator ? `http://${emulator}` : "https://pubsub.googleapis.com";
    this.base = `${root}/v1/projects/${project}/subscriptions/${subscription}`;
    this.emulator = Boolean(emulator);
  }

  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.emulator) return h;
    if (!this.token || this.token.until < Date.now()) {
      const r = await this.f(METADATA_TOKEN, { headers: { "Metadata-Flavor": "Google" } });
      if (!r.ok) throw new Error(`metadata token: ${r.status}`);
      const t = (await r.json()) as { access_token: string; expires_in: number };
      this.token = { value: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };
    }
    return { ...h, Authorization: `Bearer ${this.token.value}` };
  }

  private async call(verb: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const r = await this.f(`${this.base}:${verb}`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!r.ok) throw new Error(`pubsub ${verb}: ${r.status} ${await r.text().catch(() => "")}`);
    return r.json();
  }

  async pull(max: number, signal?: AbortSignal): Promise<Received[]> {
    const r = (await this.call("pull", { maxMessages: max }, signal)) as { receivedMessages?: Received[] };
    return r.receivedMessages ?? [];
  }

  async ack(ackIds: string[]): Promise<void> {
    if (ackIds.length) await this.call("acknowledge", { ackIds });
  }

  /** Hand the messages back now (deadline 0), so Pub/Sub redelivers them with its backoff. */
  async nack(ackIds: string[]): Promise<void> {
    if (ackIds.length) await this.call("modifyAckDeadline", { ackIds, ackDeadlineSeconds: 0 });
  }
}

/**
 * Handle a pulled batch in order. Messages share an ordering key per installation: once one fails,
 * the later ones with the same key are handed back too, so an installation's events never apply
 * out of order. Returns the ack ids to acknowledge and to hand back.
 */
export async function handleBatch(
  batch: Received[],
  handle: (body: string, m: Received["message"]) => Promise<void>,
): Promise<{ ack: string[]; nack: string[] }> {
  const ack: string[] = [];
  const nack: string[] = [];
  const failedKeys = new Set<string>();
  for (const r of batch) {
    const key = r.message.orderingKey ?? "";
    if (key && failedKeys.has(key)) {
      nack.push(r.ackId);
      continue;
    }
    try {
      await handle(Buffer.from(r.message.data ?? "", "base64").toString("utf8"), r.message);
      ack.push(r.ackId);
    } catch {
      nack.push(r.ackId);
      if (key) failedKeys.add(key);
    }
  }
  return { ack, nack };
}
