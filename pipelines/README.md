# pipelines

Offline work: getting data in, turning it into models, and deciding whether a model may serve. Nothing here is on
the request path.

| Directory | What it holds |
| --- | --- |
| [`ingestion`](ingestion) | The repo miner (also the library behind `services/pr-miner`) and the corpus loader |
| [`training`](training) | Shared feature and lifecycle code, and the outcome model's training, gates, promotion and health |
| [`evaluation`](evaluation) | `eval_script.py`, the evaluation the training notebook runs on each split |
