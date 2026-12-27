/**
 * 可打开文档后缀的行为锁 + 前后端同源锁。
 *
 * 行为部分（A 级）：模拟真实路径判定，锁「哪些后缀算文档、取显示名时去掉哪些后缀」。
 * 同源部分（B 级，只当警报器）：读 Rust 侧 document.rs 的 OPEN_EXTENSIONS 与前端清单比对，
 * 防一边加了后缀另一边没跟（漏跟的现象 = 对话框里选得到、后端却拒绝打开，或反之）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { DOCUMENT_EXTENSIONS, isDocumentPath, stripDocumentExtension } from '../documentPath';

/** 读 Rust 侧 document.rs 源码：让「前端常量 / 后端清单是否还在」有唯一可核的事实源。 */
function readRustDocumentSource(): string {
  let dir = process.cwd();
  while (!existsSync(resolve(dir, 'package.json'))) {
    const parent = resolve(dir, '..');
    if (parent === dir) {
      throw new Error('找不到仓库根目录（package.json）');
    }
    dir = parent;
  }
  return readFileSync(resolve(dir, 'src-tauri/src/commands/document.rs'), 'utf8');
}

describe('isDocumentPath', () => {
  it('识别可打开文档后缀（大小写不敏感）', () => {
    expect(isDocumentPath('C:\\d\\a.md')).toBe(true);
    expect(isDocumentPath('C:\\d\\a.MARKDOWN')).toBe(true);
    expect(isDocumentPath('C:\\d\\note.txt')).toBe(true);
  });

  it('图片等非文档为假', () => {
    expect(isDocumentPath('C:\\d\\p.png')).toBe(false);
  });

  it('后缀必须在结尾：中间出现的 .md 不算文档', () => {
    expect(isDocumentPath('C:\\d\\a.md.bak')).toBe(false);
    expect(isDocumentPath('C:\\d\\notes.mdx')).toBe(false);
    expect(isDocumentPath('C:\\d\\md')).toBe(false);
  });
});

describe('stripDocumentExtension', () => {
  it('去掉可打开的后缀，大小写不敏感', () => {
    expect(stripDocumentExtension('周报.md')).toBe('周报');
    expect(stripDocumentExtension('README.MD')).toBe('README');
    expect(stripDocumentExtension('a.markdown')).toBe('a');
    expect(stripDocumentExtension('b.txt')).toBe('b');
  });

  it('非可打开后缀与无后缀的名字原样返回', () => {
    expect(stripDocumentExtension('notes.mdx')).toBe('notes.mdx');
    expect(stripDocumentExtension('a.md.bak')).toBe('a.md.bak');
    expect(stripDocumentExtension('未命名')).toBe('未命名');
  });

  it('只去掉一层：a.md.md 得到 a.md（与 isDocumentPath 判定互不矛盾）', () => {
    expect(stripDocumentExtension('a.md.md')).toBe('a.md');
  });
});

describe('前后端「可打开文档后缀」同源', () => {
  it('DOCUMENT_EXTENSIONS 与 Rust OPEN_EXTENSIONS 逐项一致', () => {
    const rust = readRustDocumentSource();
    const match = /OPEN_EXTENSIONS:\s*\[&str;\s*\d+\]\s*=\s*\[([^\]]*)\]/.exec(rust);
    expect(match, 'Rust 侧找不到 OPEN_EXTENSIONS 定义').not.toBeNull();
    const rustExtensions = (match![1].match(/"([^"]+)"/g) ?? []).map((item) =>
      item.replace(/"/g, ''),
    );
    expect(rustExtensions.length).toBeGreaterThan(0);
    expect([...DOCUMENT_EXTENSIONS]).toEqual(rustExtensions);
  });
});
