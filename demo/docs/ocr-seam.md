# OCR 接入缝（客户 OCR 到位后替换哪一层）

## 现状（已实现的边界）

文件链路唯一入口是 `packages/api/src/files/ingest.ts` 的 `resolveOcrDocument`：按顺序询问一组 `OcrDocumentSource`，第一个匹配的接管后续全部环节。

| 来源 | 匹配方式 | 用途 | 标识 |
|---|---|---|---|
| `fixtureOcrSource` (fixture.ts) | 上传内容 SHA-256 == fixture.json 声明值 | 只匹配示例 PDF，明确标注"示例数据" | `mode: fixture`，parser=`fixture` |
| `pairedOcrSource` (pairs.ts) | `demo/ocr-pairs/<sha256>.json` 存在 | 管理员把"原PDF+逐页OCR Markdown"配对放入目录后上传 | `mode: ocr`，parser=`ocr-pair` |
| `pdfjs` (extract.ts, A 实现) | PDF 有可提取文本层 | 普通文本 PDF 真实解析 | parser=`pdfjs` |
| 无匹配 | — | 扫描件/图片型 PDF | 走 rag_api 原生路径；提取为空 → 明确报错"需要 OCR"，不留空索引 |

## 规范化契约（客户 OCR 必须产出的形状）

`NormalizedOcrDocument`（packages/api/src/files/fixture.ts）：

```
{
  documentId: string            // 文档标识
  title?: string
  sourceSha256: string          // 原文件哈希（索引/版本溯源）
  processingMode: 'fixture'|'ocr'
  documentLevel?: boolean       // 无页映射时为 true → 引用降级到文档级，不编页码
  pages: [{
    pageIndex: number           // 物理页索引（0-based）
    printedPageLabel: string    // 印刷页码（与物理页分开）
    markdown: string            // 该页 OCR 文本
    blocks?: [{blockId?, kind?, bbox?}]  // 可选：块级坐标（有坐标才可做精确高亮）
  }]
}
```

## 客户 OCR 到位后只换这一层

在 `resolveOcrDocument` 的 sources 数组里加第三个 `OcrDocumentSource`：

```ts
const realOcrSource: OcrDocumentSource = {
  match: async ({ filePath, fileName, mimeType }) => {
    // 扫描件/无文本层 PDF → 调客户 OCR API → 映射为 NormalizedOcrDocument
    // 无页映射时 documentLevel: true；有 bbox 填 blocks
    return doc; // 或 null 走下一个来源
  },
};
```

下游全部复用：结构分块（prepareOcrChunks）、per-chunk embed、digest→页对齐、检索、引用卡片、`#page=N` 定位——OCR 之外的环节不需要再改。

## 现在没有坐标时的诚实边界

- 卡片只承诺页级定位（`#page=N` 跳到对应页），不画高亮框。
- `documentLevel` 资料不显示页码徽标。
- "相关度/相似度"只是片段相似度，不是答案正确率。
