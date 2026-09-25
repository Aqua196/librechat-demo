---
name: testing-librechat-ui
description: How to drive and verify LibreChat UI end-to-end on this box — Playwright via CDP, CJK input/file upload, File Search attach flow, stale-build and font gotchas.
---

# Testing LibreChat UI on this machine

## Browser control
- Real Chrome for Testing runs with CDP at `http://localhost:29229` (user-data-dir `/home/ubuntu/.browser_data_dir`). Attach from a Node script inside the repo (Playwright resolves only from repo node_modules):
  `const { chromium } = createRequire('/home/ubuntu/repos/librechat/package.json')('playwright'); await chromium.connectOverCDP('http://localhost:29229')`
- Use `page.fill()`/`setInputFiles` — xdotool `type` cannot produce CJK. Close the CDP connection or the node process hangs.

## CJK rendering gotcha
- Chrome may render CJK as tofu boxes even though Noto Sans CJK is installed (`fc-match sans:lang=zh` → DejaVu). Fix: add `~/.config/fontconfig/fonts.conf` aliasing `sans*` → `Noto Sans CJK SC`, `fc-cache -f`, then RESTART Chrome (fontconfig is read at startup). If you don't, all Chinese UI/PDF text screenshots as boxes.

## Stale-build gotcha (IMPORTANT)
- `api/server/index.js` reads `client/dist/index.html` ONCE at startup. If the frontend was rebuilt after the backend started, the backend serves the OLD index.html referencing deleted hashed bundles → blank page once the browser/service-worker cache is cleared. After any `npm run build`/dist change, restart `npm run backend`.

## Login + endpoint
- App: `http://localhost:3080`. Demo login demo@example.com / DemoPassw0rd! works through the login form (fill, click submit).
- Custom endpoint "Ollama (Local)" (librechat.yaml): models qwen2.5:3b, qwen3:4b. CPU answers take ~30-90s; poll for stable text rather than fixed waits.

## File Search attach flow
- The attach (+) menu shows "Upload for File Search" ONLY after enabling the "File Search" badge in the 🎛 "Tools Options" dropdown. Then click attach → "Upload for File Search" → it fires a `filechooser` event (setFiles with the PDF path).
- Embed status: `docker exec chat-mongodb mongosh --quiet "mongodb://localhost:27017/LibreChat" --eval 'db.files.find({}, {filename:1, embedded:1}).forEach(printjson)'` — embedded:true with `metadata.rag` (fixture mode label 示例 OCR 输出) means done.

## How RAG actually surfaces on regular (non-agents) endpoints
- Files attached to a message are retrieved via `api/app/clients/prompts/createContextHandlers.js` (proactive rag_api /query, `<context>` XML injected) → correct answers but NO citation UI and the footer tells the model to hide that context was used.
- "Searched your files" tool-call cards (filename + similarity% + 示例 OCR 输出/配对 OCR 导入 badge + `Pages: N` + snippet) appear only when the MODEL calls file_search via function-calling on later turns. The block AUTO-COLLAPSES once the post-tool answer streams in (aria-expanded false) — you must click "Searched your files" to expand before clicking a card (a `<p>` covers the stale card coords otherwise → Playwright click timeout).
- Click a card filename → FilePreviewDialog opens the blob PDF at `#page=N` (N = the card's `Pages:` value) landing on that page. The PDF iframe is the SECOND `iframe` on the page (first is `assets/silence.mp3`). Each card carries ONE page value — there is no per-page badge; the filename is the only click target.
- Ollama small models may wrap tool args as `{"function":...,"args":{...}}` → schema error; retry usually succeeds.
- Getting a tool call at all is model-dependent and NOT guaranteed: on a small fully-in-context doc (e.g. 2 pages) the context injection already covers the answer, so the model may never call file_search even if asked explicitly. qwen3:4b failed to emit a call on an explicit "请用文件搜索工具检索" prompt; switching the model chip to qwen2.5:3b and re-asking produced a real tool call. To switch models: click the model chip (e.g. `qwen3:4b`) → hover "Ollama (Local)" → click `qwen2.5:3b` in the submenu.
- Post-tool-call answers on qwen2.5:3b can stream for several minutes when quoting long clauses — poll innerText for stability, don't use fixed waits.

## Autonomy slider （自主发挥）
- Open the left-rail "Parameters" button. The slider is `span[aria-label="自主发挥"][role="slider"][tabindex="0"]`; set by focusing + Home/End/Arrow keys (keyboard), or click. Value label in `input[aria-label="自主发挥"]`. Persists to the conversation document (`autonomyLevel` field in mongo `conversations`) when a message is sent; /c/new resets to default.
