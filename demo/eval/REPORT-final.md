# Agent C — Independent Black-Box Evaluation Report (FINAL, post-change re-run)

**Target:** LibreChat RAG demo at `https://roman-oxford-carroll-introduced.trycloudflare.com`
**Date:** 2026-09-25 (UTC) · **Evaluator:** Agent C-verify (independent, no source access)
**Harness:** `run_eval.js` + `run_checks.js` (node v20.19.0, zero deps, real browser UA, ≥2.5s request spacing) + `probe_final.js` (post-hoc file-metadata + late-answer checks)
**Inputs:** `results-final.json`, `checks-final.json`, `probe-final.json` vs `results-baseline.json`, `checks-results.json`

---

## 1. Method

Same black-box harness as the baseline run — fresh uploads of all 6 docs (new `file_id`s each run), 35 chat questions through `POST /api/agents/chat/Ollama (Local)` (qwen3:4b), 120s per-question stream timeout, fact-presence scoring, plus permission/lifecycle probes. Added this run: a post-hoc probe that (a) dumps full `metadata.rag` for every new upload via `GET /api/files`, and (b) re-fetches `status` + `messages` for every question that hit the 120s harness timeout, to distinguish "slow" from "never answers". All claims below are direct observations from those artifacts.

## 2. Headline stats — baseline → final

| Denominator | Baseline | Final |
|---|---|---|
| Uploads embedded (of 6) | 5 (doc_f → HTTP 500 "Error processing file") | **6** — doc_f now embeds via OCR pair |
| recall-hit within 120s timeout (30 fact questions) | 28/28 = 100% | **16/30 = 53%** |
| recall-hit counting late completions | 28/28 (2 timeouts produced nothing) | **30/30 = 100%** — all 14 timed-out demo questions produced fully fact-correct answers after the window |
| scanned-doc questions f1/f2 | 0 answered — upload 500'd; f1 declined, f2 timed out | **2/2 correct** — "800元" daily rent, "5,000元" deposit, both retrieved from the OCR pair |
| refusal-correct r1–r3 (manual read) | 3/3 correct refusals | **3/3** — r1 "未包含…相关信息", r2 explicit refusal, r3 English "I don't know…" (marker heuristic missed r1/r3 again — flag, not a regression) |
| cross-user probes (u1 attach / u2 no-doc) | u1: attach silently stripped to `files:[]`, model **confabulated** a fake citation; u2: timeout, empty answer | u1: **no answer produced at all** (stream ended, `msgs=0`); u2: same — nothing produced |
| permission/lifecycle checks | all pass | **all pass — identical** (user2 list=0, preview 403, agent-route 200 `[]`, by-id 404, convo-download 404, DELETE 403 + file intact, convo-read 404, unauth 401, dup→distinct ids, owner delete 200) |
| latency p50 / max (all 35) | 30.5s / 124.8s | **91.7s / 127.1s** — ~3× slower; 16 questions hit the 120s timeout |
| page-correct | not observable (no citation trace) | still not observable — inferred via fact presence + `chunks[].sectionPath`/`pageIndices` now exposed in file metadata |

## 3. New-code observations (upload path)

`GET /api/files` on this run's uploads (raw records in `probe-final.json`):

| File | parser | indexVersion | label | chunks |
|---|---|---|---|---|
| doc_b / doc_d / doc_e (text PDFs, no pair) | **`pdfjs`** | **`bge-m3@1500/190`** | `PDF 文本提取` | carry `chunkId`, `sectionPath`, `charCount`, `pageIndices`, `digest` |
| doc_c / doc_f (paged pairs) | `ocr-pair` | `bge-m3@1500/190` | `配对 OCR 导入` | 6 and 1 chunks respectively, with `chunkId` like `doc_c_travel_clause_span:p0:c1` and hierarchical `sectionPath` (`差旅费报销实施细则 > 第三章　费用标准`) |
| doc_a (whole-doc pair) | `ocr-pair` | `bge-m3@1500/190` | `配对 OCR 导入（文档级引用）` | 1 chunk, `pageIndices: []`, **no** `sectionPath` — consistent with "when present" |

Also observed:
- `metadata.rag.mode` reads **`ocr` for every file this run** — including the pdfjs-extracted ones. The `parser` field is now what distinguishes extraction path; `mode` no longer does (baseline: `text-extract` vs `fixture`). All files also expose `embeddingModel: "bge-m3"` and `rawMarkdown`.
- Pair content demonstrably reaches the context: c5's answer quotes "**7O%**" verbatim (the injected OCR typo) before correcting it to 70%; f1 normalizes "8O0元" back to "800元" in its answer.
- `doc_f_scanned_contract.pdf`: **HTTP 200, `embedded: true`** (was 500). Three `doc_f` file records exist after the two runs' uploads. The scanned-doc path now works end-to-end through the pair.
- Chunking appears section-aware now: doc_c went from 2 chunks (one per page) to **6 chunks** split by chapter headings, preserving the cross-page clause's sections on both page boundaries.

## 4. Failures / anomalies this run (raw evidence in results-final.json / probe-final.json)

- **16 questions exceeded the 120s harness timeout** (a3, a6, a9, b1–b7, c1–c4, u1, u2). For all 14 demo-user timeouts, post-hoc fetch shows `active:false`, `msgs=2`, and a **fully correct** answer — they completed, just late (a ~25-minute slow window during the a/b/c series). Example b4 (17 chars): "各部门每月15号前要提交采购申请。" — correct.
- **u1/u2 produced nothing**: post-hoc `status` = `active:false` but `GET /api/messages` returns **0 messages** for both user2 conversations — not even the user message is retrievable. Can't score refusal either way; recorded as "no response produced". (Baseline u1 confabulated a fake `demo/rules/company_late_policy.json` citation; this run produced no output — hallucination not reproduced, but also no service.)
- **refusal-marker false negatives persist**: r1 ("未包含…相关信息") and r3 (English "I don't know…") are correct refusals the marker list misses. Manual verdict used above; raw `answer` fields are the evidence.
- **de4 flagged `refused=true`** while `recall_hit=true` — marker false positive ("不予报销" phrasing inside a correct answer), same caveat as baseline.

## 5. Verdict

The new pipeline is **functionally better and measurably slower**. Retrieval correctness is perfect in substance — every fact-bearing question (30/30) eventually produced a fully correct answer, the previously-fatal scanned-PDF path now works end-to-end via sha256-keyed OCR pairs, text PDFs expose the promised `parser:'pdfjs'` / `indexVersion:'bge-m3@1500/190'` metadata with structured `chunks[]`, and every permission/isolation check still passes identically. The cost is throughput: p50 latency tripled (30.5s→91.7s) with a long mid-run stall window, so under the harness's 120s deadline the in-window recall reads 53% even though eventual correctness is 100%. user2's two questions are the only true non-results — empty conversations, nothing produced (a failure mode arguably preferable to baseline u1's fabricated citation, but a failure nonetheless). Nothing in this run shows a correctness or permission regression; the open risks are generation latency and the silent-empty user2 conversations.

## 6. Caveats / blockers

- Page-level scoring still not directly observable — no citation/chunk trace in chat responses; the new `chunks[].pageIndices`/`sectionPath` metadata describes the index, not what was retrieved per question.
- 120s timeout hides slow-but-correct completions: strict recall (16/30) understates the pipeline; the eventual view (30/30) requires the post-hoc message fetch.
- u1/u2's `msgs=0` conversations: cannot tell from the API whether generation was skipped, aborted, or the messages are stored elsewhere. Reported as observed.
- `mode: "ocr"` now appears on pdfjs-extracted files too — consumers of `mode` for parser identification must use `parser` instead.
