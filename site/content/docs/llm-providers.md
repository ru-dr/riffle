The explainer's LLM writes only the optional AI summary on the PR page.
Riffle ranks every pull request with no LLM at all. Separately, an account may
opt in to external enrichment, where the pr-miner asks an LLM (Riffle's hosted
one on Gonka, or the account's own endpoint) for the miner's flags; see the
pr-miner page. A failed answer never blocks scoring.

## Supported providers

| `LLM_PROVIDER` | What it calls |
| --- | --- |
| `anthropic` (default) | Claude, through the Anthropic Messages API (`ANTHROPIC_API_KEY`, `LLM_MODEL`) |
| `openai_compatible` | Any OpenAI-compatible chat completions API at `LLM_BASE_URL`, with `LLM_MODEL` tried first and `LLM_FALLBACK_MODELS` after it |

The operator sets these in `infra/config.env` (`LLM_ENABLED=true` turns the
explainer on) and puts the provider's key in one Secret Manager secret,
`riffle-<env>-llm-api-key`, which the explainer receives as both
`ANTHROPIC_API_KEY` and `LLM_API_KEY`. The setup wizard asks whether to turn
the LLM on; with it off, the secret holds any placeholder text.

With `openai_compatible`, a rate limit, a server error, a timeout or an empty
answer moves on to the next model. All models go to the one `LLM_BASE_URL`.

## Self-hosted models

A local server that speaks the chat completions API (for example Ollama or
llama.cpp) works with `openai_compatible`: set `LLM_BASE_URL` to its address
and leave `LLM_API_KEY` empty. Then nothing is sent outside your
infrastructure.

## What is sent

Only when a person clicks "Ask AI", for an installation that opted in: the
score's reasons and attribution, and the PR's title, file list and patches up
to 12,000 characters, with secret-looking files left out and secret-looking
lines redacted. See [Explanations](/docs/concepts/explanations).

> **Free hosted models** may log or train on prompts, and the prompt holds the
> PR's title and diff. Use them only on repositories where that is
> acceptable.

## Turning it off

It is off by default. Any one of these keeps it off: the explainer not
running, `LLM_ENABLED` not `true`, or the installation's "Ask AI button on PR pages" setting off on
the Settings page. With it off, the PR page still shows the reasons and a
sentence built from the numbers.

Every setting is in `services/explainer/README.md`.
