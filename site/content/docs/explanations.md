Every ranked pull request gets reasons: which of its inputs pushed its rank
up or down, in plain words. An AI summary of those reasons is optional, off
by default, and written only when someone asks for it. Neither can change a
score (ADRs 0034, 0035 and 0038).

## Reasons, from the scorer

Once a ranked score is stored and published, the scorer explains it with the
model it already has in memory, on exactly the row it scored:

- **The top five reasons.** LightGBM's exact TreeSHAP values, averaged over
  the model's seeds, each turned into a sentence from a table of templates
  (about 70 common inputs have their own; the rest get a generic
  "input = value" line, and an unknown value says "unknown").
- **The attribution.** How the rank was built: a typical PR's rank, plus the
  20 largest inputs, plus the rest, plus the blend and calibration, adding up
  exactly to the stored score. The dashboard draws it as a waterfall on a 0 to 1
  rank axis, from a typical PR's rank through the 12 largest inputs and the
  rest to this PR's, with a table of the numbers.

This runs in a small pool after the score is out, and the scorer waits at most
two seconds for it. A failure is logged and counted; the score and its
acknowledgement do not change. Only `merge_first` scores get reasons today.

## The AI summary, on demand

For an installation whose admin turned on "Ask AI button on PR pages" (Settings, AI review),
the PR page shows an "Ask AI" button. A click asks the explainer for a three
to four sentence summary of how the rank was built and a short review
checklist. The answer is stored; asking again returns it, and "Regenerate"
replaces it.

What the LLM is sent: the reasons, the attribution, and the PR's title, file
list and patches up to 12,000 characters. Files that look like secrets
(`.env`, `.pem`, `.key`, anything named `secret`) are left out, and lines that
look like keys, tokens or passwords are redacted. If GitHub cannot be read,
only the reasons are sent.

The answer must be a rephrasing. Every number in it must appear in its
input, or nothing is stored. A timeout, a refusal or an answer cut off
stores nothing.

## Three switches

| Switch | Who sets it |
| --- | --- |
| The explainer running at all | The operator (its replica count) |
| `LLM_ENABLED=true`, with a provider and key | The operator |
| "Ask AI button on PR pages" for the installation (`tenants.ai_review`) | The installation's admin, on the Settings page (AI review) |

The explainer ships running (one replica). The two switches that allow
anything to be sent, `LLM_ENABLED` and the installation's opt-in, are off by
default. The "Ask AI" button shows once the installation opts in; if the
explainer or the LLM is off, a click says so and nothing is sent. Nothing is
sent per score either: only a click sends anything.

## Where explanations are shown

Only on the dashboard. The check run on GitHub, and the optional comment,
show the band and nothing else (ADR 0020).

## Providers

Claude through the Anthropic API, or any OpenAI-compatible chat completions
API, including a local server. See [LLM providers](/docs/integrations/llm-providers)
and `services/explainer/README.md`.
