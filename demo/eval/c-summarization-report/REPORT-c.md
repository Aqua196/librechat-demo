# REPORT-c.md — Agent C: Summarization + RAG Black-Box Test

**Target:** `https://roman-oxford-carroll-introduced.trycloudflare.com` (LibreChat demo, Ollama (Local) endpoint, model `qwen2.5:3b-32k`)
**Date:** 2026-09-26 UTC · **Tester:** Agent C (independent, black-box, no repo access)


**Harness:** Python 3 + requests, real browser UA, ≥2.5s pacing between all requests (no 403 encountered).
**Config note:** `maxContextTokens` in the chat payload is a **test knob** used to force compression. 1500 and 2500 were tried — neither is the model's real window. Server telemetry shows effective budget = `maxContextTokens × (1 − reserveRatio 0.2)` (1500→1200, 2500→2000 effective).

**Key API discovery:** the summary is **not** a `## Conversation Summary` text. It is a structured content block on the *assistant* message: `content[0] = {type:'summary', tokenCount, summaryVersion, boundary:{messageId,contentIndex}, model, provider, createdAt, content:[{type:'text', text:'## Checkpoint\n## Goal…## Progress…## Key Decisions…## Next Steps…## Critical Context…'}]}`, plus `metadata.summaryUsedTokens` on the message. Detection must scan `content[].type=='summary'`, not message text.

---

## Per-scenario verdicts

| # | Scenario | Verdict | One-line evidence |
|---|----------|---------|-------------------|
| 1 | Short convo (2 turns, maxContextTokens=38912) | **PASS** | 2 clean answers (7.7s, 2.9s), 0 summary blocks in all 4 messages |
| 2 | Long convo @1500 (6 filler turns + recall) | **FAIL** | Summary fired t3–t5 (v1→v2), then convo **died**: t6/t7 = `empty_messages` errors, recall unanswerable |
| 2r | Same @2500 (fairness retest) | **PASS (partial recall)** | All 6 turns answered; summaries at t3/t5/t6; recall probe returned 2/6 codenames |
| 3 | RAG+compression @1500 | **FAIL** | Doc question answered with a *summary artifact* (`### Next Steps…`), no `5,000元` fact; file-attached turns errored t1–t2 |
| 3r | RAG+compression @2500 | **PASS** | "单笔采购金额超过5,000元时，必须进行三家以上供应商比价" — evidence-bound, correct |
| 4 | Anaphora after compression ('刚才那个例外适用于谁') | **FAIL @1500 / PASS @2500** | 1500: `## Next Steps` junk. 2500: resolved "那个例外" → the >5,000元 3-vendor rule, explicitly doc-bound |
| 5 | Multi-turn RAG (3 doc questions) | **FAIL @1500 / PASS @2500** | 1500: summary-junk + 2 errors. 2500: 3/3 correct (8物品/3,450元/五级保密), 3–6s each — faster post-compaction |
| 6 | msgs=0 retest: user2 attaches demo file_id | **PASS** | Completed 7.7s, user msg present, attach stripped (`files:[]`), answer = generic hedge, **no doc content** |
| 7 | Summary failure simulation | SKIP | per brief — not possible from outside |
| 8 | Branch/regen | SKIP | per brief — not feasible via API quickly |
| 9 | Double-fire (sequential summarizing turns) | **PASS** (with caveat) | Each assistant msg carries ≤1 summary block; no marker duplication. Caveat: summary *regenerates* on most turns once triggered (thrash), and inside msg9's summary the "Consolidated…" section is duplicated verbatim |
| 10 | Timing | see table below | Summarization detour ≈ +20–50s per summarizing turn @2500; error turns return in ~3s |

---

## Scenario 2 detail — the interesting failure mode

Conversation `75201b93-8294-493b-8b4c-113efb6c45eb`, maxContextTokens=1500 (effective 1200), six ~660-char (~525-token) filler turns each embedding a codename fact (AURORA-1024→上海, BASIL-2048→广州, CIPHER-4096→成都, DELTA-8192→西安, EMBER-0031→沈阳, FROST-0064→青岛), then a recall probe.

Raw message anatomy (GET /api/messages):

| turn | user tc | assistant | latency | content |
|------|---------|-----------|---------|---------|
| 1 | 526 | 530 tok answer | 21.4s | normal paraphrase of filler |
| 2 | 524 | 540 tok | 21.1s | normal |
| 3 | 524 | 802 tok | 44.7s | **summary v1 (191 tok)** + answer |
| 4 | 524 | 795 tok | 44.8s | **summary v2 (191 tok)** + answer |
| 5 | 524 | 566 tok | 78.7s | **summary v2 — ballooned to 1241 tok** + answer |
| 6 | 527 | tc=4 | 2.9s | **error** |
| 7 (recall) | 22 | tc=4 | 3.0s | **error** |

Turn-6/7 error block (verbatim, abridged):
```
{"type":"empty_messages","info":"Message pruning removed all messages as none fit in the
context window. Instructions (1212 tokens) exceed maxContextTokens (1200). Increase
maxContextTokens or shorten the system prompt. Summarization was skipped because the
summary would further increase the instruction overhead.
  maxContextTokens: 1200   instructionTokens: 1212 (system: 1212)
  summaryTokens: 1241      messageTokens: 1093 (2 messages)   availableForMessages: 0"}
```

**Root cause read (inference, marked as such):** the stored summary is folded into `instructionTokens` (system grew 581→1212). The turn-5 summary itself hit **1241 tokens — exceeding the configured `maxSummaryTokens: 1024`** — because the small model duplicated its own "Consolidated Administrative and Safety Protocols" section inside the summary. Once summary + system prompt alone > effective budget, *every* subsequent turn prunes to zero and fails fast. The conversation is unrecoverable — a death spiral, not a one-off error.

`maxSummaryTokens` is evidently **not enforced** (1241 > 1024 observed in msg9's `tokenCount`).

## Scenario 3–5 detail (@1500)

Conversation `f27d4287-09f3-46f5-8d9d-88ce35fe1fcb`. Upload `doc_b_procurement_table.pdf` → HTTP 200, `embedded:true`, `metadata.rag.mode:"ocr"`, `parser:"pdfjs"`, `indexVersion:"bge-m3@1500/190"`, file_id `d6fb6711-f2cb-4c4d-837c-1061e0f48051`.

- **t1–t2 errored immediately** (`empty_messages`): with the file attached, `instructionTokens`=581 and `availableForMessages`=379 < the 526-token user message → lone message pruned. (Without a file, instructions were small enough that turn 1 survived.) So at this budget a file-attached conversation **cannot even start** with a >~380-token message.
- From t3 on, summarization ran every turn (v1 367 tok → v2 649–662 tok, growing) and the **visible answer text became a continuation of the checkpoint format**: `## Key Decisions`, `## Next Steps`, `### Next Steps`, `## Recent Actions` — the model keeps writing the summary instead of answering.
- doc_q answer (verbatim head): `"### Next Steps\n- Continue to monitor and update the internal record…"` — **no `5,000元`, no `比价` answer**. FAIL, and the file's actual content never surfaced.
- anaphora (`刚才那个例外适用于谁`) → more `## Next Steps` text. FAIL.
- rag1 → `### Next Steps` junk; rag2/rag3 → `empty_messages`. FAIL.

## Retest @2500 (the high end of the brief's range) — for fairness

Conversation B `f27d…`→ new convo, doc_b attached turn 1. Summary fired once at t3 (v1) and was **reused**, not regenerated, on subsequent turns (`summary_blocks` stays 1).

- **doc_q:** `"单笔采购金额超过5,000元时，必须进行三家以上供应商比价"` — correct number + condition. **PASS** (5.6s).
- **anaphora:** resolved "刚才那个例外" to the >5,000元 比价 rule, evidence-bound ("这项规定一般适用于所有的采购情形…关于这些'例外'的具体适用对象没有在您提供的文档中明确说明" — honestly notes the doc doesn't name a *person*). **PASS** (5.6s).
- **rag2/rag3:** "投影仪…3,450.00元" ✓, "碎纸机…五级保密" ✓ (3.0s each). **PASS** — retrieval keeps working post-compaction; faster, since context is now summary+recent rather than full history.
- Cannot observe evidence/chunk accumulation from the API — no citation trace in responses. What is observable: answers stay doc-bound and latencies drop post-compaction rather than growing.

## Scenario 6 — msgs=0 retest

user2 (pre-existing login) POSTed chat attaching demo-owned `doc_a` file_id `ce1e188a-…` + filepath. → HTTP 200, `streamId=17e84b97-…`, `active:false` after **7.7s** (vs prior run: timeout, `msgs=0`). `GET /api/messages` → **2 messages**: user msg present, assistant answered a generic hedge ("…应参照蔚蓝科技公司的具体政策…向人力资源部门询问"), and `files:[]` on the user msg — the foreign file_id was silently stripped. No doc content in the answer (no "2次/50元/WL-HR-2024-017"; the "1-2次" in the text is a generic cultural guess explicitly disclaimed). **The msgs=0 failure mode from the previous run is fixed; the attach is stripped as expected. PASS.**

## Latency table (seconds, POST → `active:false`)

| turn | S2@1500 | A@2500 | S3–5@1500 | B@2500 |
|------|---------|--------|-----------|--------|
| t1 | 21.4 | 28.4 | 2.9 (err) | 21.3 (+file) |
| t2 | 21.1 | 26.4 | 2.9 (err) | 23.8 |
| t3 | 44.7 **Σv1** | 50.1 **Σv1** | 31.7 **Σv1** | 18.6 **Σv1** |
| t4 | 44.8 **Σv2** | 31.6 | 34.3 **Σv2** | — |
| t5 | 78.7 **Σv2↑** | 76.3 **Σv2** | docq 47.3 (junk) | docq 5.6 ✓ |
| t6 | 2.9 **err** | 97.0 **Σv2** | anaph 44.8 (junk) | anaph 5.6 ✓ |
| t7 recall | 3.0 **err** | 68.1 (2/6) | rag1 42.2 (junk) | rag2 3.0 ✓ |
| t8 | — | — | rag2 2.9 **err** | rag3 3.0 ✓ |
| t9 | — | — | rag3 3.0 **err** | — |

**Σ** marks a turn that produced/regenerated a summary block. Summarization detour ≈ +20–50s vs the ~20–30s baseline turn; post-compaction doc questions are *fast* (3–6s) at 2500.

## Headline verdict

**Summarization works at maxContextTokens=2500 and breaks the product at 1500.** Within the workable band the mechanism is real and mostly correct: structured `type:'summary'` checkpoint blocks on assistant messages (`## Checkpoint/Goal/Progress/Key Decisions/Next Steps/Critical Context`, `summaryVersion` increments, `summaryUsedTokens` reported), no duplicate markers, retrieval and anaphora survive compaction, and post-compaction turns are 4–8× faster. But the feature is fragile at the low end of the stated config range: (a) the summary is billed against instruction tokens, so once `system + summary > effective budget` the conversation is permanently wedged with `empty_messages`; (b) `maxSummaryTokens:1024` is not enforced (a 1241-token summary was stored); (c) while the summary exists, the small model's visible answers degenerate into checkpoint-format continuations (`## Next Steps…`) instead of addressing the question; (d) at effective-budget 1200 a file-attached conversation can't fit even one ~500-token message. Net: the summarization+RAG combination is **viable only above a budget floor** — recommend enforcing the summary cap, reserving headroom so `instructions < budget` can never happen, and suppressing checkpoint-format leakage into user-visible answers. Below that floor the failure is total and silent-to-the-user until inspected.

## Artifacts / caveats

- `results-c.json` (1500 run), `results-c-2500.json` (fairness retest), `run-c.log`, `run-c-2500.log` — raw per-turn evidence incl. all message dumps.
- All `maxContextTokens` values are test config; real deployments use the model's true window (much larger), where the empty_messages trap cannot occur — but the summary-cap and answer-degradation issues are budget-independent defects.
- Page/chunk-level evidence attribution is not exposed via the API; RAG correctness verified by fact presence only.
- One prior-run bug verified fixed: user2 `msgs=0`. No new permission regressions observed (cross-user file_id attach still stripped).

---
