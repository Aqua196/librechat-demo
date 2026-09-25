import {
  splitMarkdownBlocks,
  prepareOcrChunks,
  buildEmbedText,
  alignTextToPageIndices,
  digestChunkText,
} from './chunks';
import type { NormalizedOcrDocument } from './fixture';

const makeDoc = (pages: { pageIndex: number; markdown: string }[]): NormalizedOcrDocument => ({
  documentId: 'doc-1',
  sourceSha256: 'a'.repeat(64),
  processingMode: 'fixture',
  pages: pages.map((p, i) => ({
    pageIndex: p.pageIndex,
    printedPageLabel: `第 ${i + 1} 页`,
    markdown: p.markdown,
  })),
});

describe('splitMarkdownBlocks', () => {
  it('splits headings, paragraphs and tables', () => {
    const blocks = splitMarkdownBlocks(
      '# 标题\n\n第一段话。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n结尾。',
    );
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'table', 'paragraph']);
    expect(blocks[2].text).toContain('| A | B |');
    expect(blocks[2].text).toContain('| 1 | 2 |');
  });

  it('keeps multi-line tables as one block', () => {
    const table = '| H1 | H2 |\n| --- | --- |\n| r1 | r2 |\n| r3 | r4 |';
    const blocks = splitMarkdownBlocks(table);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('table');
    expect(blocks[0].text).toBe(table);
  });
});

describe('prepareOcrChunks', () => {
  it('attaches a heading to the paragraph that follows it on the same page', () => {
    const doc = makeDoc([{ pageIndex: 0, markdown: '## 章节\n\n章节正文。' }]);
    const chunks = prepareOcrChunks(doc);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe('## 章节\n\n章节正文。');
    expect(chunks[0].pageIndex).toBe(0);
  });

  it('never crosses page boundaries and keeps the pageIndex (including 0)', () => {
    const doc = makeDoc([
      { pageIndex: 0, markdown: '第一页内容。' },
      { pageIndex: 1, markdown: '第二页内容。' },
      { pageIndex: 2, markdown: '第三页内容。' },
    ]);
    const chunks = prepareOcrChunks(doc);
    expect(chunks.map((c) => c.pageIndex)).toEqual([0, 1, 2]);
    expect(chunks.every((c) => !c.text.includes('页内容。第一'))).toBe(true);
  });

  it('splits oversized paragraphs and keeps header-row relation for tables', () => {
    const longSentence = '这是一句很长的话，'.repeat(120);
    const doc = makeDoc([
      {
        pageIndex: 0,
        markdown: `${longSentence}\n\n| H |\n| --- |\n| row |`,
      },
    ]);
    const chunks = prepareOcrChunks(doc, 500);
    expect(chunks.length).toBeGreaterThan(1);
    const tableChunk = chunks.find((c) => c.text.includes('| H |'));
    expect(tableChunk?.text).toContain('| row |');
    expect(tableChunk?.text.indexOf('| H |')).toBeLessThan(
      tableChunk?.text.indexOf('| row |') ?? -1,
    );
    for (const chunk of chunks) {
      expect(chunk.pageIndex).toBe(0);
    }
  });

  it('emits a dangling heading on its own chunk at page end', () => {
    const doc = makeDoc([
      { pageIndex: 0, markdown: '正文。\n\n## 孤标题' },
      { pageIndex: 1, markdown: '次页。' },
    ]);
    const chunks = prepareOcrChunks(doc);
    const headingChunk = chunks.find((c) => c.text === '## 孤标题');
    expect(headingChunk?.pageIndex).toBe(0);
    expect(chunks.map((c) => c.pageIndex)).toEqual([0, 0, 1]);
  });
});

describe('buildEmbedText + alignTextToPageIndices', () => {
  it('aligns verbatim splitter chunks back to their pages, including page 0', () => {
    const doc = makeDoc([
      { pageIndex: 0, markdown: '零页内容' },
      { pageIndex: 1, markdown: '一页内容' },
    ]);
    const chunks = prepareOcrChunks(doc);
    const { text, spans } = buildEmbedText(chunks);
    expect(text).toBe('零页内容\n\n一页内容');

    // Simulate what RecursiveCharacterTextSplitter emits: verbatim substrings.
    expect(alignTextToPageIndices('零页内容', text, spans)).toEqual([0]);
    expect(alignTextToPageIndices('一页内容', text, spans)).toEqual([1]);
    // A chunk that spans the separator overlaps both pages.
    expect(alignTextToPageIndices('零页内容\n\n一页内容', text, spans)).toEqual([0, 1]);
    expect(alignTextToPageIndices('not present', text, spans)).toEqual([]);
  });
});

describe('digestChunkText', () => {
  it('matches rag_api generate_digest (md5 of page_content)', () => {
    expect(digestChunkText('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
  });
});
