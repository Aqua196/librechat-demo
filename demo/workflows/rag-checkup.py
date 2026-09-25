import asyncio

META = {
    "name": "rag-checkup-v2",
    "description": "PDF RAG special audit + fixes on separate VMs: A=parsing/chunk/index, B=retrieval/citation, C=independent black-box eval",
    "product": "LibreChat demo",
    "soft_time_limit_minutes": 55,
    "phases": [
        {
            "title": "implement",
            "detail": "A: parsing/chunking/index metadata; B: retrieval/citation/context; C: eval materials + baseline against live instance",
            "count": 3,
            "labels": ["agent-a-parsing", "agent-b-retrieval", "agent-c-eval-baseline"],
        },
    ],
}

SCHEMA = {
    "type": "object",
    "properties": {
        "status": {"type": "string", "enum": ["done", "partial", "blocked"]},
        "summary": {"type": "string"},
        "patch_url": {"type": "string"},
        "files_changed": {"type": "array", "items": {"type": "string"}},
        "tests_run": {"type": "array", "items": {"type": "string"}},
        "findings": {"type": "array", "items": {"type": "string"}},
        "blockers": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["status", "summary", "files_changed"],
}

C_SCHEMA = {
    "type": "object",
    "properties": {
        "status": {"type": "string", "enum": ["done", "partial", "blocked"]},
        "summary": {"type": "string"},
        "package_url": {"type": "string"},
        "files_changed": {"type": "array", "items": {"type": "string"}},
        "tests_run": {"type": "array", "items": {"type": "string"}},
        "findings": {"type": "array", "items": {"type": "string"}},
        "blockers": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["status", "summary", "files_changed"],
}

BUNDLE_URL = "https://app.devin.ai/attachments/e2e5785d-52e0-4794-9a1d-8e142e913cd9/lc-demo.bundle"

COMMON_CODE = f"""
You are working on LibreChat v0.8.7 (demo branch). Get the code by cloning the attached git bundle:
ATTACHMENT:"{BUNDLE_URL}"

git clone /path/to/lc-demo.bundle librechat && cd librechat && git checkout -b work demo
(bundle file path is given by the ATTACHMENT marker). The repo is a shallow clone — fine.

Code rules (mandatory): packages/api is TypeScript; /api is a thin JS layer — minimize changes; single-word file names; never-nesting/functional-first; NEVER `any` or `Record<string,unknown>`; imports in three groups (packages short→long, `import type` long→short, local long→short); user-visible text via useLocalize, ONLY edit client/src/locales/en/translation.json; jest per-workspace (cd packages/api && npx jest <file>).

Deliverable: commit your work (`git add -A && git commit`), then produce a patch series:
`git format-patch demo --stdout > ~/agent.patch`, upload it with upload_attachment, and put the returned URL in the `patch_url` field of your structured output. The orchestrator applies it onto the real repo — you do NOT have the live instance; pure-function/unit-test what you can (`npm install` may be needed for eslint/tsc — it's a large monorepo, ~5 min install; if it's too slow, still produce the patch and note untested).

Never: fake tests, edit test assertions to pass, claim unverified behavior, or commit secrets.
"""


AGENT_A = COMMON_CODE + """
ROLE A — parsing/chunking/index. File scope (yours exclusively): packages/api/src/files/** (chunks.ts, fixture.ts, ingest.ts, pairs.ts, NEW extract.ts, ingest.spec.ts). Do not touch files outside packages/api/src/files.

Ready contract (extend implementation, keep shapes):
- ingest.ts: RagChunkRef{digest,pageIndices,chunkId?,sectionPath?,charCount?}; RagFileMetadata{mode,label,documentId?,title?,sourceSha256?,pageCount?,parser?,embeddingModel?,indexVersion?,rawMarkdown?,rawMarkdownOmitted?,chunks[]}; resolveOcrDocument returns {doc,parser}; pairedOcrSource (pairs.ts) = controlled import via <dir>/<sha256>.json; documentLevel flag = document-level citations.
- chunks.ts: PreparedChunk{chunkId,text,pageIndex,sectionPath?}; prepareOcrChunks already does per-page structural blocks.

Tasks:
1) sectionPath: make splitMarkdownBlocks keep heading level (h1/h2/h3); prepareOcrChunks computes each chunk's heading trail ("A > B > C"), carries section context across pages within the document (a page starting without a heading inherits the previous page's last section); headings attach to following paragraph where reasonable. Put sectionPath on every PreparedChunk.
2) Real native-PDF parsing: create packages/api/src/files/extract.ts using pdfjs-dist (already a dependency — check its API surface in node_modules if installed, else target pdfjs-dist v5 legacy/node build). Extract per-page text preserving block order; heuristically mark heading lines (short line + larger font scale via transform) as markdown '#'; return pages[{pageIndex, markdown}] or null when no text layer (scanned). In embedNativeDocument: if isPdfFile — call extract; non-null → build a NormalizedOcrDocument-equivalent (processingMode 'ocr', parser='pdfjs', documentLevel=false, real page indices) → reuse the SAME per-chunk embed + readback-digest alignment path as fixture/pairs (factor shared helper from embedFixtureDocument). extract===null → current behavior (raw /embed + scanned-PDF error path stays). Non-PDF unchanged.
3) Fill metadata everywhere: parser, embeddingModel (process.env.EMBEDDINGS_MODEL ?? 'bge-m3'), indexVersion (`${model}@${CHUNK_SIZE ?? 1500}/${CHUNK_OVERLAP ?? 190}` style fingerprint, env-overridable), sourceSha256 (use computeFileSha256 for native path too), rawMarkdown (concatenated page markdown; if >200000 chars omit + rawMarkdownOmitted='size-limit').
4) ingest.spec.ts: add/adjust unit tests — pdfjs extraction on a real small PDF (demo/assets/starbridge-device-booking-demo.pdf exists in repo? verify; else construct minimal PDF buffer), pair import matching, documentLevel degradation, scanned→null path, sectionPath correctness. All jest green if you can install deps; otherwise note.
5) Report: patch_url, files_changed, tests_run, findings (bugs you found in current impl), blockers.
"""


AGENT_B = COMMON_CODE + """
ROLE B — retrieval/generation-context/citation integrity. File scope (yours exclusively):
- api/app/clients/tools/util/fileSearch.js
- api/app/clients/tools/util/handleTools.js (only if truly needed)
- api/test/app/clients/tools/util/fileSearch.test.js
- client/src/components/Chat/Messages/Content/RetrievalCall.tsx
- client/src/components/Chat/Messages/Content/FilePreviewDialog.tsx
- client/src/locales/en/translation.json (new keys only, com_ui_*)
Do not touch anything else.

Contract you consume (already on demo branch): file.metadata.rag.chunks[] items {digest,pageIndices,chunkId?,sectionPath?,charCount?}; file.metadata.rag {mode,label,parser?,embeddingModel?,indexVersion?}; digest = md5(chunk page_content utf8) matching rag_api metadata.digest.

Tasks in fileSearch.js:
1) Dedup: identical content arriving via multiple files or repeated hits — collapse to the highest-score occurrence so evidence isn't repeated.
2) Neighbor context: when a hit's owning file has metadata.rag.chunks (ordered), a neighbor chunk (index±1) shorter than ~600 chars may be appended to the same formatted evidence block, marked clearly as adjacent context — don't merge into top-N count.
3) Evidence budget: after dedup, if combined evidence text exceeds ~12000 chars, drop lowest-score chunks (whole chunks, never mid-sentence; never drop citation anchors produced for kept chunks inconsistently — anchors only matter when fileCitations enabled).
4) Section passthrough: attach owner chunk's sectionPath to the source item and, when present, prefix formatted evidence with `Section: <path>` line.
5) Evidence-binding instruction: when fileCitations is on, strengthen the tool description to require answering only from provided excerpts and explicitly admitting when they don't contain the answer (no invented clauses/amounts/pages). Keep \\ue202 anchor syntax untouched.
6) pageIndex=0 must surface as "Page 1" (verify, no truthiness drop).

RetrievalCall.tsx: the relevance badge tooltip currently says com_ui_relevance — ensure copy reads as "passage similarity", not answer confidence (adjust English string only). If source has sectionPath, render it small above the snippet. FilePreviewDialog.tsx: verify #page=N uses 1-based label→0-based index and no fake highlight without coords — fix only if wrong.

Tests: extend api/test/app/clients/tools/util/fileSearch.test.js — dedup, neighbor merge, budget truncation, sectionPath passthrough, pageIndex=0. Run `cd api && npx jest fileSearch` if installable; else note untested.

Report: patch_url, files_changed, tests_run, findings (incl. whether retrieval text actually reaches the model request vs only cards — read the tool output path carefully and state it), blockers.
"""


AGENT_C = """
You are Agent C — INDEPENDENT evaluator for a LibreChat RAG demo. You do NOT have the source code; treat the system as a black box. Live instance: https://roman-oxford-carroll-introduced.trycloudflare.com (Cloudflare tunnel → LibreChat backend). Login: demo@example.com / DemoPassw0rd!. Registration is OPEN: POST /api/auth/register {name,username,email,password,confirm_password} — create second user user2@example.com / 'User2Passw0rd!'.

Rules: every HTTP request needs a real browser User-Agent (e.g. 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0') — a bot UA gets IP-banned by uaParser middleware. Sleep ≥2s between requests. If banned (403 on everything), wait 60s and continue slower. Never fake results — anything untestable goes to blockers.

Work on your own VM (mkdir ~/eval). Deliverables = one zip uploaded via upload_attachment; put its URL in `package_url`:

1) eval-package/docs/: generate ≥6 synthetic Chinese PDFs (python3 + pip install reportlab): (a) multi-section policy doc, (b) table-heavy doc, (c) doc whose key clause spans two pages, (d)+(e) two docs on the SAME topic with DIFFERENT rules (e.g. two reimbursement policies with different caps), (f) scanned-PDF simulation = image-only PDF with no text layer (reportlab canvas drawing or img2pdf). All fictional, Chinese, no sensitive content.
2) eval-package/ocr-pairs/: ≥2 JSON pair docs — {sha256-of-one-PDF}.json shaped {documentId,title,sourceSha256,processingMode:'ocr',pages:[{pageIndex,printedPageLabel,markdown}]} (inject 1-2 realistic OCR typos), and one with only {documentId,markdown} whole-doc (document-level degradation case). Compute sha256 of the actual PDF bytes.
3) eval-package/questions.json: ~30 entries {id,question,doc,expected_facts[],expected_pages[],must_refuse?,cross_page?,user} covering literal keywords, colloquial rewrites, section/clause numbers, dates/amounts/counts, cross-page, near-duplicate docs, no-answer questions, and cross-user access attempts (user2 asking about demo's private doc).
4) eval-package/run_eval.js (node, no deps beyond node:https or install axios): given base URL + user creds, login → upload all docs (POST /api/files multipart, fields: file, file_id, endpoint='default', tool_resource='file_search' — confirm real field names by watching the site or trying; LibreChat may need POST /api/files with 'message' field — iterate until 200) → poll file status → for each question POST the agent/chat or message endpoint (LibreChat: POST /api/messages or /api/agents/chat — figure out real payload from responses; if conversation-level is impractical, do retrieval-level checks by another reachable endpoint and mark conversation-level as 'orchestrator to verify') → write results-baseline.json {per-question: retrieved content?, hit expected page?, latency}.
5) Permission/lifecycle checks (run_checks.js or same script): as user2 — (a) try to retrieve demo's file via any file API with demo's file_id; (b) try GET original file by guessed id; (c) try DELETE demo's file. Record HTTP codes. Upload scanned PDF → must error visibly, not silently succeed. Upload same PDF twice → check file list for duplicate handling.
6) eval-package/REPORT.md: method, what was reachable vs not, per-denominator stats (recall-hit / page-correct / refusal-correct / permission results / delete results / latency p50), raw evidence snippets. Honesty > completeness.

Then return structured output (status, summary, package_url, files_changed=paths inside zip, tests_run, findings, blockers). Do NOT claim conversation-level verification you didn't perform.
"""


async def main():
    await register_workflow(META)
    log("launching A(parsing) B(retrieval) C(eval) — separate-VM children, git-bundle handoff")
    a, b, c = await parallel(
        [
            lambda: agent(AGENT_A, phase="implement", label="agent-a-parsing", schema=SCHEMA),
            lambda: agent(AGENT_B, phase="implement", label="agent-b-retrieval", schema=SCHEMA),
            lambda: agent(AGENT_C, phase="implement", label="agent-c-eval-baseline", schema=C_SCHEMA),
        ]
    )
    log(f"A: {a['status']} files={len(a.get('files_changed', []))} patch={a.get('patch_url', 'NONE')}")
    log(f"B: {b['status']} files={len(b.get('files_changed', []))} patch={b.get('patch_url', 'NONE')}")
    log(f"C: {c['status']} package={c.get('package_url', 'NONE')}")
    return {"a": a, "b": b, "c": c}


asyncio.run(main())
