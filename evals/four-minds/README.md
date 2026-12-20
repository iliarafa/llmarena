# Four Minds eval suite

Zero-dependency 10-case evaluation for the Four Minds models (Grok 4.7, Claude Fable 5.2, Gemini 4 Carbon, GPT-6.3 Astra). Code checks are deterministic. Cases with a rubric also go through a binary LLM judge. A case passes only when every applicable check passes.

## Required environment

Set the provider keys for the models you want to run, plus an Anthropic key for the default judge:

| Variable | Used for |
|---|---|
| `OPENROUTER_API_KEY` | Grok (`x-ai/grok-4.7`) |
| `ANTHROPIC_API_KEY` | Claude (`claude-fable-5-2`) and the default judge (`claude-opus-5-5`) |
| `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` | Gemini (`gemini-4-carbon`) |
| `OPENAI_API_KEY` | GPT (`gpt-6.3-astra`) |

The runner also loads `.env.local` and `.env` from the repo root when those files exist. Model IDs and prices are read from `lib/v2models.ts`.

## Run

```bash
npm run eval:four-minds
```

Validate `cases.json` and the code-check helpers without calling any API:

```bash
node evals/four-minds/run-eval.mjs --dry-run
```

Results are written to `evals/four-minds/results/` as `<timestamp>.json` and `<timestamp>.md`. That directory is gitignored. The Markdown scorecard is also printed to stdout.

## Single case or model

```bash
node evals/four-minds/run-eval.mjs --models=claude --cases=3
node evals/four-minds/run-eval.mjs --models=grok,gpt --cases=zero-flattery-rewrite,hallucination-trap
node evals/four-minds/run-eval.mjs --concurrency=2 --judge=claude-opus-5-5 --out=evals/four-minds/results
```

`--cases` accepts case numbers (`1,2,10`) or case ids. `--judge` accepts a provider model slug.

## Add a failure case

1. Append an object to `cases.json` with the next `n`, a stable `id`, a `prompt`, and at least one of `codeChecks` or `judgeRubric`.
2. If the case has `codeChecks`, add `fixtures.pass` and `fixtures.fail` so `--dry-run` can prove the checker.
3. Supported `codeChecks`:
   - `maxWords` and `exactSentences`
   - `answerRegex` plus `expectedNumber`
   - `jsonExact` with the expected object
   - `payback` with `PAYBACK_4`, `PAYBACK_7`, and `tolerance`
   - `markdownBullets` with `count`, `maxWordsExclusive`, and `bullet1ForbiddenLetters`
4. Re-run `--dry-run`, then run the new case against the four models and keep it only if it catches a real miss.
