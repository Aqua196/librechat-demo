# Agent C — Independent Black-Box Evaluation Report

**Target:** LibreChat RAG demo at `https://roman-oxford-carroll-introduced.trycloudflare.com`
**Date:** 2026-09-25 (UTC) · **Evaluator:** Agent C (independent, no source access)
**Harness:** `run_eval.js` + `run_checks.js` (node, zero deps, real browser UA, ≥2.5s request spacing)

---

## 1. Method

1. **Recon (black-box):** Probed the instance with `curl` and the bundled frontend JS. Discovered:
   - Stack: LibreChat v0.8.7 behind a Cloudflare tunnel, local auth (`/api/auth/login`, `/api/auth/register`).
   - Endpoint in use: a **custom endpoint `Ollama (Local)`** running `qwen3:4b` (the demo "RAG demo" conversation). `openAI`/`assistants`/`google`/`anthropic` are `userProvide:true` (no key → "No key found"). `agents` exists but no saved agents; chat goes through the ephemeral-agent machinery via `POST /api/agents/chat/{endpoint}`.
   - File upload: `POST /api/files` multipart with fields `file`, `file_id`, `endpoint`, `endpointType`, `message_file=true`, `tool_resource=file_search` (the last three were determined by reading the built frontend bundle — an upload without `endpointType`/`message_file` returns `500 Error processing file`).
   - RAG pipeline metadata: uploaded files get `metadata.rag` with `mode: "fixture"` (server-side OCR-pair fixture matched by `sourceSha256`) or `mode: "text-extract"` (direct text layer extraction); each carries `chunks[]` with `pageIndices`.
   - Chat is async: `POST /api/agents/chat/{ep}` → `{streamId, conversationId}` → `GET /api/agents/chat/status/{streamId}` → `{active:false}` when done → `GET /api/messages/{conversationId}` for the response.
2. **Corpus:** 6 synthetic Chinese PDFs (all fictional):
   - `doc_a_attendance_policy.pdf` — 4-chapter attendance/leave policy （年假分级、迟到扣款、病假80%、审批权限）
   - `doc_b_procurement_table.pdf` — table-heavy procurement price list (8 items + 比价规则）
   - `doc_c_travel_clause_span.pdf` — travel reimbursement rules; **第七条 (hotel caps) is split across the page 1→2 boundary** mid-sentence
   - `doc_d_phone_reimburse_v1.pdf` / `doc_e_phone_reimburse_v2.pdf` — two same-topic policies with **different caps** (100/200/350 vs 120/260/400) and different rules （发票实报实销 vs 定额补贴）
   - `doc_f_scanned_contract.pdf` — image-only "scanned" PDF (rendered PNG, zero text layer — verified via pypdf: 0 extractable chars)
3. **OCR pairs** (`ocr-pairs/`): two page-level pair docs keyed by the sha256 of the source PDF (`doc_f` contract + `doc_c` travel doc; 1–2 realistic OCR typos each — `8O0`, `损环`, `7O%`, `15O`) and one whole-doc `{documentId, markdown}` degradation case for `doc_a`.
4. **Questions** (`questions.json`): 35 items across literal keywords, colloquial rewrites, clause numbers, dates/amounts/counts, a cross-page clause, near-duplicate disambiguation (both versions attached), no-answer refusal cases, and cross-user access attempts.
5. **Checks** (`run_checks.js`): permission + lifecycle probes (list isolation, file preview/agent/by-id routes, convo download path, delete, scanned-PDF error visibility, duplicate upload, owner delete, unauthenticated).

## 2. What was reachable vs not

| Surface | Status |
|---|---|
| POST /api/auth/login + register | ✅ works (demo + registered user2@example.com) |
| POST /api/files (multipart, agents+file_search) | ✅ works — returns file record with `metadata.rag` (`mode`, `pageCount`, `chunks[].pageIndices`) |
| GET /api/files | ✅ per-user list |
| POST /api/agents/chat/Ollama (Local) | ✅ works — `{streamId, conversationId, status:started}` |
| GET /api/agents/chat/status/{streamId} | ✅ `{active:bool}` — usable as completion signal |
| GET /api/agents/chat/stream/{streamId} | ✅ SSE; but returns **0 bytes if you connect after generation finished** — status-polling is the reliable path |
| GET /api/messages/{convoId} | ✅ returns user+response messages (incl. echoed `files[]`) |
| POST /api/agents/chat/abort | ✅ `{success:true}` — used to clear a wedged run |
| GET /api/files/{id}/preview | ✅ exists; enforces ownership (user2 → 403) |
| GET /api/files/agent/{id} | ✅ exists; returns [] for other users' files |
| GET /api/files/{id} | 404 — no such route |
| GET /api/convos/{cid}/files/{fid}/download | 404 for user2 (route/absent) |
| Retrieval trace / which chunks matched | **NOT exposed.** The stream shows `on_context_usage` (token budgets) but no file_search tool events — retrieval is server-side context injection. Page-level hits can only be inferred from the answer content, not observed. |

## 3. Findings

See `results-baseline.json` (per-question) and `checks-results.json` (probes). Summary stats computed from the run are in §4.

### Upload / embedding
- All text PDFs embedded via `mode: "text-extract"` — chunk count follows page count (doc_c → 2 chunks for 2 pages).
- `doc_f_scanned_contract.pdf` (image-only): **HTTP 500 "Error processing file"**, no DB record left — errors visibly, does not silently succeed. ✅
- Duplicate upload of the same bytes: **allowed**, creates a second record with a distinct `file_id` (no dedup).
- The fixture mode (`metadata.rag.mode: "fixture"`) exists — the demo user's pre-seeded `starbridge-device-booking-demo.pdf` files show sha256-keyed fixtures with `documentId/title/pageCount/chunks[].digest+pageIndices`, matching the ocr-pair shape we shipped. Registering our ocr-pair JSONs server-side would presumably make `doc_f` embeddable via OCR pairs (orchestrator to verify).

### Answers / retrieval
- Retrieval demonstrably works: questions were answered with document-specific facts (document numbers, exact amounts, clause text) that the bare model does not know (verified: user2 asking the same question with no authorized file gets a generic "no public policy" answer).
- Latency: see §4 — generation on the shared qwen3:4b is slow (p50 ≈ 20–35s) and occasionally wedges (one run produced 0 run steps for >10min until aborted; the response was still found via the messages endpoint afterwards).
- **"refused" heuristic caveat:** our marker-based refusal detection has false positives (e.g. c1/c2 answers contain "没有"-adjacent phrasing while correctly answering). For `must_refuse` questions the recorded `answer` text is the evidence — read raw answers, not just the flag.

### Permissions / isolation (all ✅ on the routes probed)
- user2 file list: `[]` — cannot see demo's files.
- user2 preview demo file: **403** `Insufficient permissions to access this file`.
- user2 agent-file route: **200 []** (no leak).
- user2 file-by-id / convo download: **404**.
- user2 DELETE demo file: **403** `You can only delete files you have access to` + `unauthorizedFiles`; file confirmed still present.
- user2 reads demo's conversation: **404** `Conversation not found`.
- user2 attaches demo's `file_id` to own message: server **silently strips it** (stored message has `files: []`); model answers from general knowledge. No doc content leaked.
- Unauthenticated: **401**.

## 4. Stats (computed from `results-baseline.json`, N=35 questions)

| Metric | Result |
|---|---|
| recall-hit on embedded docs | **28/28 = 100%** (a1–a9, b1–b7, c1–c7, de1–de5 — every expected fact present in the answer) |
| cross-page clause (c1/c2, clause spans p1→p2 boundary) | ✅ both correct (1,200元 cap + 二线城市下浮20%) |
| near-duplicate disambiguation (de1–de5, both versions attached) | ✅ 5/5 — correct version cited in each answer (100 vs 260元, 发票 vs 定额补贴, WL-FIN-2024-018 废止 WL-FIN-2023-009) |
| refusal-correct | **3/4** — r1 (年终奖): correct refusal; r2 (家属同行): correct refusal; r3 (食堂午餐): refused in content but our marker heuristic missed "未包含…相关信息" (manual count = correct); **u1: see hallucination finding below** |
| permission isolation | **all checks passed** — see §3 (list=[], preview 403, agent-file [], by-id 404, convo-read 404, DELETE 403, unauth 401, cross-user attach stripped to files=[]) |
| scanned-PDF upload | ✅ **visible failure** — HTTP 500 "Error processing file", no DB record |
| duplicate upload | creates a second record with distinct file_id (no dedup) |
| owner delete | 200 (file gone) |
| latency p50 | **30.5s** (p25≈25s, max 124.8s; qwen3:4b is serial & slow; two runs exceeded the 120s harness timeout — see f2/u2) |
| page-correct | **not directly observable** — no citation/chunk trace is exposed; inferred via fact presence only |

### Notable findings beyond the happy path
- **u1 (cross-user attach):** permission enforcement worked — user2's message carrying demo's `file_id` was stored with `files: []` (silently stripped). **But** the model then *confabulated*: it invented a fake file path `demo/rules/company_late_policy.json`, quoted fake JSON content, and asserted "每月允许 2 次". Isolation held (no real doc content leaked — the path/content are fabricated, not from doc_a); the coincidentally-correct number is invention, not retrieval. Flag: when the referenced doc is inaccessible, the model fabricates a citation instead of saying "I can't access that file".
- **f2 / u2 (2 runs):** generation exceeded 120s and **never produced an answer** — post-hoc fetches show the conversations still contain only the user message (u2) or an **empty assistant message** (f2). Under stall conditions the endpoint can leave an empty response record.
- **f1:** with doc_f never uploaded, the model appropriately declined ("无法直接给出统一答案") — no confabulation on that one.
- The `refused` flag in results is a heuristic — it produced 2 false positives (c1/c2 contain refusal-adjacent words in correct answers) and 1 false negative (r3). Read raw answers for the real verdict.

## 5. Raw evidence

- `results-baseline.json` — per-question `{attached_files_requested, attached_files_echoed, answer, facts[].hit, latency_ms, refused, recall_hit}`.
- `checks-results.json` — HTTP codes + bodies for every permission/lifecycle probe.
- Upload responses show `metadata.rag.chunks[].pageIndices` per file.

## 6. Blockers / caveats

- **Scanned-PDF flow not exercisable end-to-end:** `doc_f` upload → 500 (visible error, correct behavior). Whether a registered ocr-pair fixture would make it retrievable is **orchestrator to verify** (fixtures are server-side; ours are shipped in `ocr-pairs/` keyed by real sha256).
- **Page-level scoring not directly observable** via the API (no citation/chunk trace returned); scored via fact-presence instead.
- **Two questions target `doc_f`** (`upload_expected_to_fail`) — f1 correctly declined without the doc; f2 timed out and left an empty response.
- Generation is slow and occasionally stalls — per-question timeout is 120s; one earlier run was aborted and its completed response recovered via `/api/messages`, but f2/u2 produced no recoverable answer at all.
