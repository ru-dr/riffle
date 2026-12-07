"use client";
// The Settings page's AI enrichment section: off by default; on, each in-scope PR's diff goes to an LLM and its
// dependency changes to OSV.dev. Saved on its own (its own Server Action), never with the page's form, but built
// from the same rows, controls and Saved / Fix the errors pattern as every other section.
import { useState, useTransition } from "react";
import type { EnrichmentState } from "@/app/i/[installation]/settings/enrichment-action";
import { ENRICHMENT_BOUNDS, type Enrichment, type EnrichmentInput, type Provider } from "@/lib/enrichment";
import { BlockRow, Row, Section, Stepper, Switch, type SectionStatus } from "@/components/form";
import { button, FIELD, SEGMENT, SEGMENTED, Tag } from "@/components/ui";

export interface ExternalEnrichmentProps {
  initial: Enrichment;
  keySet: boolean;
  canStoreKeys: boolean;
  canEdit: boolean;
  action: (input: EnrichmentInput) => Promise<EnrichmentState>;
}

export const ENRICHMENT_SECTION = { id: "ai-enrichment", title: "AI enrichment" } as const;

const PROVIDER: Record<Provider, { label: string; line: string }> = {
  hosted: { label: "Riffle's LLM (Gonka)", line: "Hosted on Gonka's decentralised network. Nothing to set up." },
  own: {
    label: "Your own endpoint",
    line: "Any OpenAI-compatible API, with your key. Only your provider sees the diffs.",
  },
};

/** Full-width text field inside a row; the value column is for steppers and switches. */
const TEXT = `${FIELD} w-full`;

export function ExternalEnrichment(p: ExternalEnrichmentProps) {
  const [v, setV] = useState({
    enabled: p.initial.enabled,
    provider: p.initial.provider,
    endpoint: p.initial.endpoint ?? "",
    model: p.initial.model ?? "",
    timeoutSeconds: String(p.initial.timeoutSeconds),
    maxConcurrent: String(p.initial.maxConcurrent),
    apiKey: "",
    removeKey: false,
  });
  const [state, setState] = useState<EnrichmentState | null>(null);
  const [pending, start] = useTransition();
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => {
    setV((o) => ({ ...o, [k]: x }));
    setState((s) => (s?.ok ? null : s)); // a new edit clears "Saved"; errors stay until the next save
  };
  const e = state?.errors ?? {};
  const keyStored = p.keySet && !v.removeKey;
  const status: SectionStatus = !state ? null : state.ok ? "saved" : "error";
  const save = () =>
    start(async () => {
      const r = await p.action(v);
      setState(r);
      if (r.ok) setV((o) => ({ ...o, apiKey: "", removeKey: false }));
    });

  return (
    <Section
      id={ENRICHMENT_SECTION.id}
      title={ENRICHMENT_SECTION.title}
      status={status}
      description="Off by default: nothing leaves this installation, and PRs are scored by the model that reads only git."
    >
      <Row
        label="Send diffs and dependency changes out"
        htmlFor="enrich_enabled"
        help="On: each in-scope PR's diff goes to the LLM below (secrets redacted) and its dependency changes to OSV.dev. A failed call never holds a PR back."
      >
        <Switch
          id="enrich_enabled"
          name=""
          checked={v.enabled}
          onChange={(x) => set("enabled", x)}
          describedBy="enrich_enabled-hint"
        />
      </Row>
      <BlockRow
        id="enrich_provider"
        label="LLM"
        help={`${PROVIDER[v.provider].line} ${v.provider === "own" ? "Ask AI on PR pages uses it too." : "Ask AI on PR pages uses this installation's model."}`}
        error={e.provider}
      >
        <div
          role="radiogroup"
          aria-labelledby="enrich_provider-label"
          className={`${SEGMENTED} grid w-full grid-cols-2 sm:inline-grid sm:w-auto`}
        >
          {(["hosted", "own"] as Provider[]).map((x) => (
            <button
              key={x}
              type="button"
              role="radio"
              aria-checked={v.provider === x}
              aria-pressed={v.provider === x}
              onClick={() => set("provider", x)}
              className={SEGMENT}
            >
              {PROVIDER[x].label}
            </button>
          ))}
        </div>
      </BlockRow>
      {v.provider === "own" && (
        <>
          <BlockRow id="enrich_endpoint" label="Endpoint" help="The base URL, e.g. https://api.example.com/v1.">
            <input
              id="enrich_endpoint"
              type="url"
              value={v.endpoint}
              onChange={(x) => set("endpoint", x.target.value)}
              placeholder="https://"
              aria-labelledby="enrich_endpoint-label"
              aria-invalid={!!e.endpoint}
              aria-describedby={e.endpoint ? "enrich_endpoint-error" : undefined}
              className={`${TEXT} sm:max-w-md ${e.endpoint ? "border-alert" : ""}`}
            />
            {e.endpoint && <FieldNote id="enrich_endpoint-error">{e.endpoint}</FieldNote>}
          </BlockRow>
          <BlockRow id="enrich_model" label="Model" help="The model name your endpoint expects.">
            <input
              id="enrich_model"
              value={v.model}
              onChange={(x) => set("model", x.target.value)}
              aria-labelledby="enrich_model-label"
              aria-invalid={!!e.model}
              aria-describedby={e.model ? "enrich_model-error" : undefined}
              className={`${TEXT} sm:max-w-md ${e.model ? "border-alert" : ""}`}
            />
            {e.model && <FieldNote id="enrich_model-error">{e.model}</FieldNote>}
          </BlockRow>
          <BlockRow
            id="enrich_key"
            label="API key"
            help={
              !p.canStoreKeys
                ? "This installation has no KMS key, so keys cannot be stored."
                : keyStored
                  ? "Stored encrypted and never shown. Type a new one to replace it."
                  : "Stored encrypted and never shown again."
            }
          >
            <div className="flex flex-wrap items-center gap-2 sm:max-w-md">
              <input
                id="enrich_key"
                type="password"
                autoComplete="off"
                value={v.apiKey}
                onChange={(x) => set("apiKey", x.target.value)}
                placeholder={keyStored ? "Type a new key to replace it" : "sk-…"}
                disabled={!p.canStoreKeys}
                aria-labelledby="enrich_key-label"
                aria-invalid={!!e.api_key}
                aria-describedby={e.api_key ? "enrich_key-error" : undefined}
                className={`${TEXT} min-w-0 flex-1 ${e.api_key ? "border-alert" : ""}`}
              />
              {keyStored && (
                <>
                  <Tag tone="accent">Key stored</Tag>
                  <button type="button" onClick={() => set("removeKey", true)} className={button("ghost", "md")}>
                    Remove
                  </button>
                </>
              )}
              {p.keySet && v.removeKey && (
                <button type="button" onClick={() => set("removeKey", false)} className={button("ghost", "md")}>
                  Keep stored key
                </button>
              )}
            </div>
            {e.api_key && <FieldNote id="enrich_key-error">{e.api_key}</FieldNote>}
          </BlockRow>
        </>
      )}
      {v.enabled && (
        <>
          <Row
            label="Wait per answer"
            htmlFor="enrich_timeout"
            help="Then the PR is scored without it."
            error={e.timeout}
          >
            <Stepper
              id="enrich_timeout"
              value={v.timeoutSeconds}
              onChange={(x) => set("timeoutSeconds", x)}
              min={ENRICHMENT_BOUNDS.timeoutSeconds.min}
              max={ENRICHMENT_BOUNDS.timeoutSeconds.max}
              step={5}
              decimals={0}
              unit="s"
              error={e.timeout}
            />
          </Row>
          <Row
            label="Calls at once"
            htmlFor="enrich_concurrent"
            help="Most LLM calls in flight for this account."
            error={e.concurrent}
          >
            <Stepper
              id="enrich_concurrent"
              value={v.maxConcurrent}
              onChange={(x) => set("maxConcurrent", x)}
              min={ENRICHMENT_BOUNDS.maxConcurrent.min}
              max={ENRICHMENT_BOUNDS.maxConcurrent.max}
              step={1}
              decimals={0}
              unit="calls"
              error={e.concurrent}
            />
          </Row>
        </>
      )}
      {p.canEdit && (
        <div className="flex flex-wrap items-center justify-end gap-3 px-4 py-3 sm:px-5">
          {state && !state.ok && (
            <p role="alert" className="mr-auto text-ui text-alert">
              {state.message}
            </p>
          )}
          <button type="button" onClick={save} disabled={pending} className={button("primary")}>
            {pending ? "Saving…" : "Save AI enrichment"}
          </button>
        </div>
      )}
    </Section>
  );
}

/** An error under a full-width field, aligned with it (FieldError aligns right, under the value column). */
function FieldNote({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="mt-2 text-ui text-alert">
      {children}
    </p>
  );
}
