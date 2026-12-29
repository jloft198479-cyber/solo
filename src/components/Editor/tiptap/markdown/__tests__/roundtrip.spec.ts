/**
 * Markdown ↔ PM Doc round-trip 测试
 *
 * 验证：md → parseMarkdown → serializeMarkdown → md'，md' === md
 * 这些测试不依赖 DOM/Editor（纯 schema + parser + serializer）。
 */
import { describe, it, expect } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import type { Node as PMNode } from '@tiptap/pm/model';
import { parseMarkdown, MarkdownParseState } from '../parser';
import { serializeMarkdown, serializeMarkdownForClipboard } from '../serializer';
import { createTestSchema, roundTrip, normalize } from './test-utils';

// ── 基础 round-trip 测试 ─────────────────────────────────────

describe('Round-trip: parse → serialize', () => {
  describe('Phase A: bold / italic / strike', () => {
    it('bold', () => {
      expect(roundTrip('**hello**\n')).toBe(normalize('**hello**\n'));
    });

    it('italic', () => {
      expect(roundTrip('*hello*\n')).toBe(normalize('*hello*\n'));
    });

    it('strike', () => {
      expect(roundTrip('~~hello~~\n')).toBe(normalize('~~hello~~\n'));
    });

    it('nested bold + italic', () => {
      expect(roundTrip('**a *b* c**\n')).toBe(normalize('**a *b* c**\n'));
    });

    it('nested strike + bold (mark order normalized by PM schema)', () => {
      // PM 按 schema 定义顺序排列同范围 mark：bold 在 strike 外层
      expect(roundTrip('~~**hello**~~\n')).toBe(normalize('**~~hello~~**\n'));
    });

    it('multiple marks in sequence', () => {
      expect(roundTrip('**bold** then *italic* then ~~strike~~\n'))
        .toBe(normalize('**bold** then *italic* then ~~strike~~\n'));
    });

    describe('Phase A2: mark + trailing punctuation edge cases', () => {
      // 中文标点
      it('bold with trailing Chinese comma at paragraph end', () => {
        expect(roundTrip('**沉浸式体验，**\n')).toBe(normalize('**沉浸式体验，**\n'));
      });
      it('bold with trailing Chinese period at paragraph end', () => {
        expect(roundTrip('**沉浸式体验。**\n')).toBe(normalize('**沉浸式体验。**\n'));
      });
      it('bold with trailing Chinese question at paragraph end', () => {
        expect(roundTrip('**沉浸式体验？**\n')).toBe(normalize('**沉浸式体验？**\n'));
      });
      it('bold with trailing Chinese exclamation at paragraph end', () => {
        expect(roundTrip('**沉浸式体验！**\n')).toBe(normalize('**沉浸式体验！**\n'));
      });
      it('bold with trailing Chinese colon at paragraph end', () => {
        expect(roundTrip('**沉浸式体验：**\n')).toBe(normalize('**沉浸式体验：**\n'));
      });
      it('bold with trailing Chinese semicolon at paragraph end', () => {
        expect(roundTrip('**沉浸式体验；**\n')).toBe(normalize('**沉浸式体验；**\n'));
      });
      it('bold with trailing Chinese ellipsis at paragraph end', () => {
        expect(roundTrip('**沉浸式体验……**\n')).toBe(normalize('**沉浸式体验……**\n'));
      });

      // 英文标点
      it('bold with trailing period at paragraph end', () => {
        expect(roundTrip('**hello world.**\n')).toBe(normalize('**hello world.**\n'));
      });
      it('bold with trailing comma at paragraph end', () => {
        expect(roundTrip('**hello, world,**\n')).toBe(normalize('**hello, world,**\n'));
      });
      it('bold with trailing exclamation at paragraph end', () => {
        expect(roundTrip('**hello!**\n')).toBe(normalize('**hello!**\n'));
      });
      it('bold with trailing question at paragraph end', () => {
        expect(roundTrip('**hello?**\n')).toBe(normalize('**hello?**\n'));
      });

      // 非段落末尾（后接文本）——通过 preprocessor 插入 ZWNJ 使关闭符 + 内容正确
      // ZWNJ 在序列化时被剥离，roundtrip 输出干净
      it('bold with Chinese punctuation followed by more text', () => {
        expect(roundTrip('**沉浸式体验，**继续\n')).toBe(normalize('**沉浸式体验，**继续\n'));
      });
      // 显式 ZWNJ 也会被剥离
      it('bold with Chinese punctuation followed by more text (ZWNJ workaround)', () => {
        expect(roundTrip('**沉浸式体验，\u200C**继续\n')).toBe(normalize('**沉浸式体验，**继续\n'));
      });

      // italic 同理
      it('italic with Chinese punctuation followed by more text', () => {
        expect(roundTrip('*沉浸式体验，*继续\n')).toBe(normalize('*沉浸式体验，*继续\n'));
      });
      it('italic with Chinese punctuation followed by more text (ZWNJ workaround)', () => {
        expect(roundTrip('*沉浸式体验，\u200C*继续\n')).toBe(normalize('*沉浸式体验，*继续\n'));
      });
      // Unicode 符号标点也统一处理
      it('italic with Unicode symbol at boundary', () => {
        expect(roundTrip('*hello™*world\n')).toBe(normalize('*hello™*world\n'));
      });
      // bold + italic 混合标记
      it('bold-italic with Chinese punctuation followed by more text', () => {
        expect(roundTrip('***你好，***继续\n')).toBe(normalize('***你好，***继续\n'));
      });
      it('bold-italic with Chinese punctuation followed by more text (ZWNJ workaround)', () => {
        expect(roundTrip('***你好，\u200C***继续\n')).toBe(normalize('***你好，***继续\n'));
      });
      it('italic with Chinese punctuation at paragraph end', () => {
        expect(roundTrip('*沉浸式体验，*\n')).toBe(normalize('*沉浸式体验，*\n'));
      });
      it('strike with Chinese punctuation at paragraph end', () => {
        expect(roundTrip('~~沉浸式体验，~~\n')).toBe(normalize('~~沉浸式体验，~~\n'));
      });
      it('highlight with Chinese punctuation at paragraph end', () => {
        expect(roundTrip('==沉浸式体验，==\n')).toBe(normalize('==沉浸式体验，==\n'));
      });

      // 混合 mark + 标点
      it('bold italic mixed with Chinese punctuation', () => {
        expect(roundTrip('**粗体 *斜体* 混合，**\n')).toBe(normalize('**粗体 *斜体* 混合，**\n'));
      });
      it('bold with Chinese punctuation and closing parenthesis', () => {
        expect(roundTrip('**（沉浸式体验），**\n')).toBe(normalize('**（沉浸式体验），**\n'));
      });

      // 加粗内容包含引号
      it('bold with Chinese quotes inside', () => {
        expect(roundTrip('**他说“你好”**\n')).toBe(normalize('**他说“你好”**\n'));
      });

      // 多段落
      it('bold with Chinese punctuation across paragraphs', () => {
        const md = '**第一段，**\n\n**第二段。**\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });

      // ⭐ 强调里包行内代码 + 闭合符后接标点（台账 §一 #33）
      // 病灶：ZWNJ 预处理先于解析执行，而代码区此时已被 `protectCodeRegions` 换成
      // `\u0000N\u0000` 占位符；NUL 既非 `\p{P}\p{S}` 也非空白 ⇒ 闭合 `**` 被误判成
      // 「前面是字、可开启」，ZWNJ 被插到**闭合符之后**，整段加粗退化成字面 `**`
      // （渲染上从「加粗」变「星号」，静默）。修法见 `ASCII_SYNTAX_PUNCT` 注释。
      it('bold 里包 code + 闭合符后接破折号：加粗不丢', () => {
        const md = '**加粗 `代码`**——后文\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });
      it('bold 里包 code + 闭合符后接中文句号 / 逗号：加粗不丢', () => {
        for (const tail of ['。后文', '，后文']) {
          const md = `**加粗 \`代码\`**${tail}\n`;
          expect(roundTrip(md), tail).toBe(normalize(md));
        }
      });
      it('反向锁：闭合符后接空白时照常加粗（原有能力不退化）', () => {
        const md = '**加粗 `代码`** 后文\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });
      it('反向锁：闭合符后紧跟字母时仍不加粗（CommonMark 语义，不许多加）', () => {
        const doc = parseMarkdown(createTestSchema(), '**加粗 `代码`**后文\n');
        let hasBold = false;
        doc.descendants((node) => {
          if (node.marks.some((mark) => mark.type.name === 'bold')) hasBold = true;
        });
        expect(hasBold).toBe(false);
      });
      it('该形态解析后文档不含 ZWNJ（隐形字符不得残留在正文里）', () => {
        // 为什么断言 doc、而不是只比往返：序列化会剥 ZWNJ ⇒「往返字节相等」会**掩盖**误插。
        // 而 doc 里多出的 U+200C 是隐形字符，会连带影响字数统计 / 搜索 / 复制（详见敏感区 #23）。
        // 注意：正文 CJK 标点场景（如 `**沉浸式体验，**继续`）**必须**插 ZWNJ，故本条只锁本形态。
        for (const md of ['**加粗 `代码`**——后文\n', '**加粗 `代码`**，后文\n']) {
          expect(parseMarkdown(createTestSchema(), md).textContent.includes('\u200C'), md).toBe(false);
        }
      });
    });

    describe('Phase A3: ZWNJ 预处理不进入代码区', () => {
      const codeWithPunct = '```python\n# 说明：「**参数**」必填\nx = 1\n```\n';

      // 断言解析后的 doc 本身不含 ZWNJ：只测往返会被序列化侧的剥离兜底掩盖
      it('围栏代码块解析后不含零宽字符', () => {
        const doc = parseMarkdown(createTestSchema(), codeWithPunct);
        expect(doc.textContent.includes('\u200C')).toBe(false);
      });

      it('行内 code span 解析后不含零宽字符', () => {
        const doc = parseMarkdown(createTestSchema(), '写作时用 `「**加粗**」` 包裹。\n');
        expect(doc.textContent.includes('\u200C')).toBe(false);
      });

      it('代码区往返保真', () => {
        expect(roundTrip(codeWithPunct)).toBe(normalize(codeWithPunct));
      });

      it('代码内容里的存量 ZWNJ 在序列化时被清洗', () => {
        const dirty = '```\n「\u200C**参数**」\n```\n';
        expect(roundTrip(dirty)).toBe(normalize('```\n「**参数**」\n```\n'));
      });

      it('正文的 CJK 边界修正不受影响', () => {
        expect(roundTrip('嘿**「注意**\n')).toBe(normalize('嘿**「注意**\n'));
      });
    });

    // ── Phase A4: 属性通道 ZWNJ 不落盘（台账 §二 #32 / 敏感区 #23④）──────────
    //
    // 属性通道 = alt / title / label / target / alias / callout title：解析期插入的
    // ZWNJ 会固化进 attrs，序列化时**不经过** escapeInline（那只作用于文本节点）
    // ⇒ 必须在各写出点显式剥。
    // 上游「解析期能否把 ZWNJ 送进 attrs」受其它 bug 拦截（互链含闭合 ** 不建节点、
    // callout 闭合标题截断），会随修复漂移 ⇒ 属性侧一律**直接构造脏节点**（绕开上游），
    // 只锁「出口收口」这条不变量；「当下真实落点」另用真实 markdown 全链路各锁一条。
    describe('Phase A4: 属性通道 ZWNJ 不落盘', () => {
      const ZW = '\u200C';

      /** 直接构造含脏 attrs 的节点并序列化（绕开解析期拦截 bug） */
      function serializeWith(schema: Schema, build: (s: Schema) => PMNode[]): string {
        return serializeMarkdown(schema.topNodeType.create(null, build(schema)));
      }

      it('image：alt / title 脏节点落盘不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.paragraph.create(null, [
            s.nodes.image.create({ src: 'x.png', alt: `甲${ZW}**乙`, title: `他${ZW}**说` }),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toBe(normalize('![甲**乙](x.png "他**说")\n'));
      });

      it('link：title 脏 mark 落盘不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.paragraph.create(null, [
            s.text('文字', [s.marks.link.create({ href: 'u', title: `他${ZW}**说` })]),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toBe(normalize('[文字](u "他**说")\n'));
      });

      it('footnote：Ref 与 Def 两侧 label 脏节点落盘均不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.paragraph.create(null, [s.nodes.footnoteRef.create({ label: `甲${ZW}**乙` })]),
          s.nodes.footnoteDef.create({ label: `甲${ZW}**乙` }, [
            s.nodes.paragraph.create(null, [s.text('定义内容')]),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toContain('[^甲**乙]');
        expect(out).toContain('[^甲**乙]: 定义内容');
      });

      it('footnote：Def 侧多块分支（第二写出点）同样不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.footnoteDef.create({ label: `甲${ZW}**乙` }, [
            s.nodes.paragraph.create(null, [s.text('首段')]),
            s.nodes.paragraph.create(null, [s.text('续段')]),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toContain('[^甲**乙]: 首段');
      });

      it('wikilink：target / alias 脏节点落盘不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.paragraph.create(null, [
            s.nodes.wikilink.create({ target: `a${ZW}**b`, alias: `显${ZW}示` }),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toBe(normalize('[[a**b|显示]]\n'));
      });

      it('callout：title 脏节点落盘不含 ZWNJ', () => {
        const out = serializeWith(createTestSchema(), (s) => [
          s.nodes.callout.create({ calloutType: 'note', title: `甲${ZW}**乙` }, [
            s.nodes.paragraph.create(null, [s.text('内容')]),
          ]),
        ]);
        expect(out).not.toContain(ZW);
        expect(out).toBe(normalize('> [!NOTE] 甲**乙\n> 内容\n'));
      });

      // 「当下真实落点」全链路锁（2026-10-10 实测，未闭合 ** + 标点即可触发）：
      it('真实落点：未闭合 ** 互链 target 落盘不含 ZWNJ', () => {
        for (const md of ['[[a，**b]]\n', '[[a**，b]]\n']) {
          expect(roundTrip(md)).toBe(normalize(md));
        }
      });

      it('真实落点：未闭合 ** + 标点的 callout title 落盘不含 ZWNJ', () => {
        const out = roundTrip('> [!note] 甲，**乙\n> 内容\n');
        expect(out).not.toContain(ZW);
        expect(out).toBe(normalize('> [!NOTE] 甲，**乙\n> 内容\n'));
      });
    });
  });

  describe('headings', () => {
    it('parses heading as semantic inline content without marker nodes', () => {
      const schema = createTestSchema();
      const doc = parseMarkdown(schema, '## Hello\n');
      const heading = doc.firstChild;

      expect(heading?.type.name).toBe('heading');
      expect(heading?.attrs.level).toBe(2);
      expect(heading?.firstChild?.isText).toBe(true);
      expect(heading?.textContent).toBe('Hello');
    });

    it('heading', () => {
      expect(roundTrip('## Hello\n')).toBe(normalize('## Hello\n'));
    });

    it('heading with bold', () => {
      expect(roundTrip('## **Bold heading**\n')).toBe(normalize('## **Bold heading**\n'));
    });
  });

  describe('other marks', () => {
    it('inline code', () => {
      expect(roundTrip('`code`\n')).toBe(normalize('`code`\n'));
    });

    it('inline math', () => {
      expect(roundTrip('$E = mc^2$\n')).toBe(normalize('$E = mc^2$\n'));
    });

    it('highlight', () => {
      expect(roundTrip('==highlight==\n')).toBe(normalize('==highlight==\n'));
    });

    it('link', () => {
      expect(roundTrip('[text](https://example.com)\n'))
        .toBe(normalize('[text](https://example.com)\n'));
    });

    it('wikilink', () => {
      expect(roundTrip('See [[Roadmap]] and [[Project Alpha|Alpha]].\n'))
        .toBe(normalize('See [[Roadmap]] and [[Project Alpha|Alpha]].\n'));
    });

    it('superscript', () => {
      expect(roundTrip('^sup^\n')).toBe(normalize('^sup^\n'));
    });

    it('subscript', () => {
      expect(roundTrip('~sub~\n')).toBe(normalize('~sub~\n'));
    });

    it('dim', () => {
      expect(roundTrip('这是<span class="mk-dim">变浅文字</span>结尾\n')).toBe(
        normalize('这是<span class="mk-dim">变浅文字</span>结尾\n'),
      );
    });

    it('dim 内容含尖括号：文本语义保真且序列化幂等', () => {
      const schema = createTestSchema();
      // 解析后尖括号是 dim 内的普通字符，序列化为 \< \> 保真转义（不被当 HTML 结构）
      const doc1 = parseMarkdown(schema, 'a<span class="mk-dim">x < b 且 c > d</span>z\n');
      const first = serializeMarkdown(doc1);
      // 重 parse 后文档文本不变、mark 不丢
      const doc2 = parseMarkdown(schema, first);
      expect(serializeMarkdown(doc2)).toBe(first);
    });

    it('裸 </span> 文本不被误当 dim 闭合', () => {
      // 未配对的开 tag 不产生 dim，裸 </span> 作为普通文本被转义序列化
      const md = '文本 </span> 结尾\n';
      const doc = parseMarkdown(createTestSchema(), md);
      // 不产生 dim mark，保留为纯文本
      expect(JSON.stringify(doc)).not.toContain('mk-dim');
    });
  });

  describe('block contexts', () => {
    it('bold in list item', () => {
      expect(roundTrip('- **bold item**\n')).toBe(normalize('- **bold item**\n'));
    });

    it('block math', () => {
      const md = '$$\n\\begin{aligned}\nd_{i, j} &\\leftarrow d_{i, j} + 1 \\\\\nd_{i, y + 1} &\\leftarrow d_{i, y + 1} - 1 \\\\\nd_{x + 1, j} &\\leftarrow d_{x + 1, j} - 1 \\\\\nd_{x + 1, y + 1} &\\leftarrow d_{x + 1, y + 1} + 1\n\\end{aligned}\n$$\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('mermaid block', () => {
      const md = '```mermaid\ngraph TD\n  A --> B\n```\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('inline image', () => {
      const md = '![doocs](https://cdn-doocs.oss-cn-shenzhen.aliyuncs.com/gh/doocs/md/images/logo-2.png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('inline image with size syntax keeps width/height', () => {
      const md = '![封面|100x200](assets/a.png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('inline image with width-only size survives reopen', () => {
      const md = '![封面|320x](assets/a.png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('inline image with height-only size survives reopen', () => {
      const md = '![封面|x180](assets/a.png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('bold in blockquote', () => {
      expect(roundTrip('> **bold quote**\n')).toBe(normalize('> **bold quote**\n'));
    });

    it('plain paragraph', () => {
      expect(roundTrip('hello world\n')).toBe(normalize('hello world\n'));
    });

    it('horizontal rule', () => {
      expect(roundTrip('---\n')).toBe(normalize('---\n'));
    });

    it('table cell hard break as br', () => {
      const md = '| A | B |\n| --- | --- |\n| line1<br>line2 | ok |\n';
      // `<br>` 不是自动链接形态（无 `:` / `@`），html:false 下就是字面文本 ⇒ 不转义。
      // 表格列宽按显示宽度对齐（另有专项测试），故与源字节不同。
      expect(roundTrip(md)).toBe(
        normalize('| A              | B   |\n| -------------- | --- |\n| line1<br>line2 | ok  |\n'),
      );
    });
  });

  describe('Phase B: highlight / superscript / subscript nesting', () => {
    it('highlight with bold inside', () => {
      expect(roundTrip('==**bold highlight**==\n')).toBe(normalize('**==bold highlight==**\n'));
    });

    it('multiple superscripts', () => {
      expect(roundTrip('^2^+^3^\n')).toBe(normalize('^2^+^3^\n'));
    });

    it('subscript in list item', () => {
      expect(roundTrip('- H~2~O\n')).toBe(normalize('- H~2~O\n'));
    });

    it('highlight in blockquote', () => {
      expect(roundTrip('> ==important==\n')).toBe(normalize('> ==important==\n'));
    });

    it('dim 与 bold 嵌套：mark 不丢失且 roundtrip 幂等', () => {
      // mark 顺序会被 PM 规范化（同 highlight+bold），故不断言精确顺序，
      // 只验证 dim mark 未被丢弃 + 二次 roundtrip 稳定。
      const first = roundTrip('**<span class="mk-dim">变浅加粗</span>**\n');
      expect(first).toContain('mk-dim');
      expect(roundTrip(first)).toBe(first);
    });
  });

  describe('Phase C: inline code', () => {
    it('code in list item', () => {
      expect(roundTrip('- `code item`\n')).toBe(normalize('- `code item`\n'));
    });

    it('code in blockquote', () => {
      expect(roundTrip('> `code quote`\n')).toBe(normalize('> `code quote`\n'));
    });

    it('code does not nest with bold (excludes)', () => {
      expect(roundTrip('`code **not bold**`\n')).toBe(normalize('`code **not bold**`\n'));
    });
  });

  describe('Phase D: link tokens', () => {
    it('link with title', () => {
      expect(roundTrip('[text](https://example.com "title")\n'))
        .toBe(normalize('[text](https://example.com "title")\n'));
    });

    it('link with bold inside (mark 顺序由 PM schema 归一，不重排)', () => {
      // PM 的 marks 是**集合**（非嵌套），数组序 = schema 定义序（link 在 bold 前）。
      // 打开顺序即 link → bold，故输出保持 `[**bold link**](…)`；语义等价于
      // `**[bold link](…)**`，两者渲染一致，不视为差异。
      expect(roundTrip('[**bold link**](https://example.com)\n'))
        .toBe(normalize('[**bold link**](https://example.com)\n'));
    });

    it('link in list item', () => {
      expect(roundTrip('- [link](https://example.com)\n'))
        .toBe(normalize('- [link](https://example.com)\n'));
    });

    it('link in blockquote', () => {
      expect(roundTrip('> [link](https://example.com)\n'))
        .toBe(normalize('> [link](https://example.com)\n'));
    });
  });

  /**
   * Phase E: mark 嵌套边界 —— 「后开先关」契约
   *
   * 病灶（KNOWN-ISSUES §二 #11-A）：关闭定界符曾按 schema 的 marks **定义序**逆序，
   * 而定义序与真实打开层次无关 —— `link`(rank 0) 比 `italic`(rank 3) 先关，
   * 于是 `*foo [bar](/url)*` 输出成 `*foo [bar*](/url)`：斜体收尾 `*` 被写进链接
   * 收尾 `]` 之前，语法当场损坏（CommonMark spec Ex 404 / 422 / 433 实测命中）。
   *
   * 契约：**按实际打开顺序逆序关闭（后进先出）**。本组逐条钉死，防回退。
   */
  describe('Phase E: mark 嵌套边界（后开先关）', () => {
    it('italic 跨链接', () => {
      expect(roundTrip('*foo [bar](/url)*\n')).toBe(normalize('*foo [bar](/url)*\n'));
    });

    it('bold 跨链接', () => {
      expect(roundTrip('**foo [bar](/url)**\n')).toBe(normalize('**foo [bar](/url)**\n'));
    });

    it('bold 跨链接且链接内含 italic（三层：bold > link > italic）', () => {
      expect(roundTrip('**foo [*bar*](/url)**\n')).toBe(normalize('**foo [*bar*](/url)**\n'));
    });

    it('italic 跨 bold 与链接（三层：italic 最外）', () => {
      expect(roundTrip('*a **b** [c](/u) d*\n')).toBe(normalize('*a **b** [c](/u) d*\n'));
    });

    it('链接内 italic', () => {
      expect(roundTrip('[a *b*](u)\n')).toBe(normalize('[a *b*](u)\n'));
    });

    it('链接内 bold', () => {
      expect(roundTrip('[a **b**](u)\n')).toBe(normalize('[a **b**](u)\n'));
    });

    it('链接内 bold + italic', () => {
      expect(roundTrip('[a ***b***](u)\n')).toBe(normalize('[a ***b***](u)\n'));
    });

    it('同段多个独立嵌套互不串层', () => {
      expect(roundTrip('*a [b](u)* 与 *c [d](v)*\n'))
        .toBe(normalize('*a [b](u)* 与 *c [d](v)*\n'));
    });

    it('mark 断续重开（同 mark 前后两处）', () => {
      expect(roundTrip('*a* b *c*\n')).toBe(normalize('*a* b *c*\n'));
    });

    it('无 mark 的链接近邻强调', () => {
      expect(roundTrip('a **b** [c](/u) d\n')).toBe(normalize('a **b** [c](/u) d\n'));
    });

    it('列表项内 italic 跨链接', () => {
      expect(roundTrip('- *a [b](u)*\n')).toBe(normalize('- *a [b](u)*\n'));
    });

    it('strike 跨链接（PM 把 link 归一到外层，语义等价）', () => {
      expect(roundTrip('~~[a](u)~~\n')).toBe(normalize('[~~a~~](u)\n'));
    });
  });

  /**
   * Phase F: mark **开启序** / 块邻接 / 上下文转义（2026-10-10 保真链路复核）
   *
   * 病灶：`renderMarks` 的**开启**分支此前按 `node.marks`（＝schema 的 marks 定义序
   * rank）逐个写定界符，而 rank 序与「谁包着谁」无关 ⇒ 同一节点同时开启多个 mark 时，
   * 外层定界符被写到内层**之前**，定界符交叉，外层格式降级成字面字符。
   * 属**真静默**：编辑器里看着正常，存一次才坏（`**[a](b) c**` → `[**a](b) c**`，
   * 加粗直接消失且二次不收敛）。
   * Phase E 只锁了「关闭序（后开先关）」——本组锁「开启序」，两者互为镜像、缺一不可。
   */
  describe('Phase F: mark 开启序 / 块邻接 / 上下文转义（2026-10-10）', () => {
    /** 两轮必须收敛（这些形态此前首轮就漂移） */
    const stable = (md: string): string => {
      const first = roundTrip(md);
      expect(roundTrip(first), `两轮不收敛：${JSON.stringify(md)}`).toBe(first);
      return first;
    };

    // ── F1 开启序：同一节点同时开启时，范围更宽者（外层）先开 ──
    it('bold / italic / strike / highlight 同起点包链接且更长 —— 外层先开', () => {
      for (const md of ['**[a](u) c**\n', '*[a](u) c*\n', '~~[a](u) c~~\n', '==[a](u) c==\n']) {
        expect(roundTrip(md), md).toBe(normalize(md));
      }
    });

    it('strike 同起点包行内代码 / 包 bold 且更长', () => {
      expect(roundTrip('~~`a` c~~\n')).toBe(normalize('~~`a` c~~\n'));
      expect(roundTrip('~~**a** c~~\n')).toBe(normalize('~~**a** c~~\n'));
    });

    it('同范围时 code 恒最内层（否则外层 mark 被写成字面字符）', () => {
      expect(roundTrip('==`x`==\n')).toBe(normalize('==`x`==\n'));
      expect(roundTrip('~~`x`~~\n')).toBe(normalize('~~`x`~~\n'));
      expect(roundTrip('<span class="mk-dim">`x`</span>\n'))
        .toBe(normalize('<span class="mk-dim">`x`</span>\n'));
    });

    it('列表项 / 引用块内同款不丢', () => {
      expect(roundTrip('- **[a](u) c**\n')).toBe(normalize('- **[a](u) c**\n'));
      expect(roundTrip('> **[a](u) c**\n')).toBe(normalize('> **[a](u) c**\n'));
    });

    // ── F2 块级节点落进还开着的段落：整块（含正文）曾静默消失 ──
    it('正文紧接 $$：公式与正文都不丢（texmath 在此产出 math_inline_double）', () => {
      expect(stable('正文\n$$\nE=mc^2\n$$\n')).toBe('正文\n\n$$\nE=mc^2\n$$\n');
    });

    it('引用块 / callout / 列表项内紧接 $$ 不丢（缩进收敛另行修复，见 F8）', () => {
      // 同上：F2 治的是「整块消失」；容器内的**续行缩进逐轮加深**是 qoder 复核 #5
      // 的独立缺陷（写出侧外层 write() 又补一次 lineIndent，而块内容自带前导空格），
      // 归批次 2 的 F8。此处只锁「内容不丢」。
      // 空引用行输出干净的 `>`（2026-10-25 B-2 修复，与下方 callout 行为一致）
      expect(roundTrip('> 正文\n> $$b$$\n')).toBe('> 正文\n>\n> $$\n> b\n> $$\n');
      expect(roundTrip('> [!NOTE]\n> $$c$$\n')).toBe('> [!NOTE]\n>\n> $$\n> c\n> $$\n');
      expect(roundTrip('- 项\n$$a$$\n')).toBe('- 项\n\n  $$\n  a\n  $$\n');
    });

    it('公式后的正文不落空（addNode 收掉段落后，同一 inline 的后续文本须仍有 textblock 承接）', () => {
      // 野路径：`math_inline_double` 在段落中途把段落收掉后，同一 inline 的**后续文本**
      // 若直接 push 就会落进 block 容器 ⇒ 根节点内容非法 ⇒ buildDoc 兜底成**空文档**
      // （整篇凭空消失，2026-10-10 实测）。
      expect(stable('甲\n$$\nE\n$$\n乙\n')).toBe('甲\n\n$$\nE\n$$\n\n乙\n');    });

    it('根层混入裸文本 / 行内节点时整篇不消失（buildDoc 最后一道闸）', () => {
      const schema = createTestSchema();
      const state = new MarkdownParseState(schema);
      state.addText('裸文本'); // 栈顶是 doc（非 textblock）
      state.addNode(schema.nodes.mathBlock, {}, [schema.text('x')]);
      state.addText('尾文本');
      const doc = state.buildDoc();
      expect(doc.textContent).toContain('裸文本');
      expect(doc.textContent).toContain('尾文本');
      expect(doc.textContent).toContain('x');
    });

    // ── F3 表格单元格内行内代码的 `|`（GFM：code span 内也必须转义）──
    it('表格单元格内行内代码含 | 须转义，重开不切列、文字不丢', () => {
      const md = '| a | b |\n| --- | --- |\n| `WM_MOVE\\|WM_MOVING` 调它 | z |\n';
      const first = stable(md);
      expect(first).toContain('`WM_MOVE\\|WM_MOVING`');
      expect(first).toContain('调它');
    });

    // ── F4 href / src 属性通道不落 ZWNJ ──
    it('href / src 通道不落 ZWNJ（属性不过 escapeInline，须各自剥）', () => {
      for (const md of ['![图](assets/照片，**v2**.png)\n', '[标题](https://x.com/a，**b**.md)\n']) {
        expect(roundTrip(md), md).not.toContain('\u200C');
      }
    });

    // ── F5 图片 alt：写出转义 + 读取还原（成对，缺一就会层层加反斜杠）──
    it('图片 alt 含 [ ] ` 时图片不丢，且 alt 精确往返', () => {
      const schema = createTestSchema();
      for (const alt of ['甲[乙', '甲]乙', '甲`乙']) {
        const img = schema.nodes.image.create({ src: 'x.png', alt });
        const doc = schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, [img])]);
        const out = serializeMarkdown(doc);
        const back = parseMarkdown(schema, out);
        let got: string | null = null;
        back.descendants((n: PMNode) => {
          if (n.type.name === 'image') got = n.attrs.alt as string;
        });
        expect(got, `alt=${JSON.stringify(alt)} out=${JSON.stringify(out)}`).toBe(alt);
      }
    });

    it('表格单元格内带尺寸的图片：`|` 也要转义（否则切列、整表塌）', () => {
      const schema = createTestSchema();
      const hc = (t: string) =>
        schema.nodes.tableHeader.create(null, [schema.nodes.paragraph.create(null, [schema.text(t)])]);
      const tc = (child: PMNode) =>
        schema.nodes.tableCell.create(null, [schema.nodes.paragraph.create(null, [child])]);
      const img = schema.nodes.image.create({ src: 'x.png', alt: 'a', width: 400, height: 300 });
      const table = schema.nodes.table.create(null, [
        schema.nodes.tableRow.create(null, [hc('图'), hc('备注')]),
        schema.nodes.tableRow.create(null, [tc(schema.text('1')), tc(img)]),
      ]);
      const out = serializeMarkdown(schema.nodes.doc.create(null, [table]));
      expect(out).toContain('![a\\|400x300](x.png)');
      const back = parseMarkdown(schema, out);
      let tables = 0;
      let images = 0;
      back.descendants((n: PMNode) => {
        if (n.type.name === 'table') tables++;
        if (n.type.name === 'image') images++;
      });
      expect([tables, images]).toEqual([1, 1]);
    });
  });

  /**
   * Phase G: 容器与块边界（2026-10-10 保真链路复核 · 批次 2）
   *
   * 四条都在「容器 × 块」的接缝上，且都在**打开→保存**时就坏：
   *   F6 callout 与嵌套引用互吃（引用层静默塌成段落）
   *   F7 表格各行格数不等（分隔行与表头格数不一致 ⇒ 整表退化成纯文本）
   *   F8 列表项 / 引用块内 mathBlock 的缩进被加两遍（每存一次再加深一层，永不收敛）
   *   F9 脚注定义的后续段落被并回上一段（且首轮不收敛）
   */
  describe('Phase G: callout 嵌套引用 / 表格列数 / 数学缩进 / 脚注多段（批次 2）', () => {
    const stable = (md: string): string => {
      const first = roundTrip(md);
      expect(roundTrip(first), `两轮不收敛：${JSON.stringify(md)}`).toBe(first);
      return first;
    };

    // ── F6 callout 与嵌套引用 ──
    it('callout 内的二层引用不塌成段落', () => {
      expect(stable('> [!NOTE]\n> > 二层\n')).toBe('> [!NOTE]\n> > 二层\n');
    });

    it('二层引用里的 callout 不丢外层引用（标记须在**本层**首个段落）', () => {
      expect(stable('> > [!NOTE]\n> > 内容\n')).toBe('> > [!NOTE]\n> > 内容\n');
    });

    it('普通 callout 仍是 callout（不回退）', () => {
      expect(stable('> [!WARNING] 甲\n> 正文\n')).toBe('> [!WARNING] 甲\n> 正文\n');
    });

    // ── F7 表格列数不等 ──
    /** 造一张「各行格数不等」的表（schema 层直接建，对应 HTML 粘贴带 colspan/rowspan 的产物） */
    function buildRaggedTable(headerCols: number, bodyCols: number) {
      const schema = createTestSchema();
      const headerCell = (t: string) =>
        schema.nodes.tableHeader.create(null, [schema.nodes.paragraph.create(null, [schema.text(t)])]);
      const bodyCell = (t: string) =>
        schema.nodes.tableCell.create(null, [schema.nodes.paragraph.create(null, [schema.text(t)])]);
      const table = schema.nodes.table.create(null, [
        schema.nodes.tableRow.create(null, Array.from({ length: headerCols }, (_, i) => headerCell(`h${i}`))),
        schema.nodes.tableRow.create(null, Array.from({ length: bodyCols }, (_, i) => bodyCell(`b${i}`))),
      ]);
      return schema.nodes.doc.create(null, [table]);
    }

    it('表头 2 格 + 数据行 3 格：不退化、内容不丢', () => {
      const out = serializeMarkdown(buildRaggedTable(2, 3));
      expect(out).toBe('| h0  | h1  |     |\n| --- | --- | --- |\n| b0  | b1  | b2  |\n');
      const back = parseMarkdown(createTestSchema(), out);
      let tables = 0;
      const texts: string[] = [];
      back.descendants((n: PMNode) => {
        if (n.type.name === 'table') tables++;
        if (n.isText && n.text) texts.push(n.text);
      });
      expect(tables, '整张表退化成纯文本了').toBe(1);
      expect(texts).toEqual(['h0', 'h1', 'b0', 'b1', 'b2']);
    });

    it('数据行比表头少：补齐不丢、仍是一张表', () => {
      const out = serializeMarkdown(buildRaggedTable(3, 1));
      expect(out).toBe('| h0  | h1  | h2  |\n| --- | --- | --- |\n| b0  |     |     |\n');
      const back = parseMarkdown(createTestSchema(), out);
      let tables = 0;
      back.descendants((n: PMNode) => {
        if (n.type.name === 'table') tables++;
      });
      expect(tables).toBe(1);
    });

    // ── F8 容器内 mathBlock 的缩进 ──
    it('列表项 / 引用块内 mathBlock 首轮即收敛（缩进不逐轮加深）', () => {
      for (const md of [
        '- 项\n\n  $$\n  E=mc^2\n  $$\n',
        '> $$\n> E=mc^2\n> $$\n',
        '$$\nE=mc^2\n$$\n',
      ]) {
        expect(stable(md), md).toBe(md);
      }
    });

    // ── F9 脚注定义多段 ──
    it('脚注定义含多个段落：都保住（不被并段）且首轮收敛', () => {
      expect(stable('文字[^1]\n\n[^1]: 首段\n\n    续段\n'))
        .toBe('文字[^1]\n\n[^1]: 首段\n\n    续段\n');
      expect(stable('文字[^1]\n\n[^1]: 一\n\n    二\n\n    三\n'))
        .toBe('文字[^1]\n\n[^1]: 一\n\n    二\n\n    三\n');
    });
  });

  /**
   * Phase H: 空 YAML 头 / 围栏 info 大小写（2026-10-10 保真链路复核 · 批次 3）
   *
   * 两条都是「打开→保存就改文件」家族的**真损失/真改写**：
   *   F10 空 YAML 头 —— 前置处理已把两个 `---` 从正文切走，却因 raw 为空没建节点 ⇒ 整块消失
   *   F11 围栏语言名 —— info 串被无条件 toLowerCase ⇒ `JavaScript` 首次保存被压成 `javascript`
   */
  describe('Phase H: 空 YAML 头 / 围栏 info 大小写（批次 3）', () => {
    const stable = (md: string): string => {
      const first = roundTrip(md);
      expect(roundTrip(first), `两轮不收敛：${JSON.stringify(md)}`).toBe(first);
      return first;
    };

    it('空 YAML 头（两个 --- 之间为空）不丢分隔符', () => {
      expect(stable('---\n\n---\n正文\n')).toBe('---\n\n---\n\n正文\n');
    });

    it('正常 YAML 头照常往返（回归锁）', () => {
      expect(stable('---\ntitle: x\n---\n正文\n')).toBe('---\ntitle: x\n---\n\n正文\n');
    });

    it('围栏语言名大小写原样保留（不再压小写）', () => {
      expect(stable('```JavaScript\nx\n```\n')).toBe('```JavaScript\nx\n```\n');
      expect(stable('```JS\nx\n```\n')).toBe('```JS\nx\n```\n');
    });

    it('math / mermaid 围栏仍被识别（大小写不敏感回归锁）', () => {
      expect(roundTrip('```Math\nE\n```\n')).toBe('$$\nE\n$$\n');
      expect(roundTrip('```MERMAID\nA-->B\n```\n')).toBe('```mermaid\nA-->B\n```\n');
    });
  });

  describe('edge cases', () => {
    it('empty document', () => {
      const result = roundTrip('');
      expect(result.trim()).toBe('');
    });

    it('空列表项首轮即真收敛（旧写法漂移成 `- \\u00a0`，#29）', () => {
      expect(roundTrip('- \n- 甲\n')).toBe('- \n- 甲\n');
    });

    it('doc 尾空段落（TrailingNode 补段形态）零输出，不落 NBSP 行（#29）', () => {
      const schema = createTestSchema();
      const item = schema.nodes.listItem.create(null, [
        schema.nodes.paragraph.create(null, [schema.text('甲')]),
      ]);
      const list = schema.nodes.bulletList.create(null, [item]);
      // StarterKit 的 TrailingNode 在文档以列表结尾时必补一个空段落
      const doc = schema.nodes.doc.create(null, [list, schema.nodes.paragraph.create()]);
      expect(serializeMarkdown(doc)).toBe('- 甲\n');
    });

    it('doc 首块空段落是用户内容（顶部空行），落盘不丢（#29 症状①）', () => {
      const schema = createTestSchema();
      const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(),
        schema.nodes.paragraph.create(null, [schema.text('乙')]),
      ]);
      expect(serializeMarkdown(doc)).toBe('\n乙\n');
    });

    it('引用块内空段落写干净空行，不落 NBSP（#29）', () => {
      const schema = createTestSchema();
      const quote = schema.nodes.blockquote.create(null, [
        schema.nodes.paragraph.create(null, [schema.text('甲')]),
        schema.nodes.paragraph.create(),
        schema.nodes.paragraph.create(null, [schema.text('乙')]),
      ]);
      const doc = schema.nodes.doc.create(null, [quote]);
      // 空行输出干净的 `>` 不带尾随空格（2026-10-25 B-2：旧断言钉的就是那个尾随空格）
      expect(serializeMarkdown(doc)).toBe('> 甲\n>\n> 乙\n');
    });

    it('multiple paragraphs', () => {
      const md = 'first\n\nsecond\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('escapes literal markdown punctuation（按语境：只转义会改变解析的字符）', () => {
      const schema = createTestSchema();
      const text = 'literal [text] (paren) *star* ~tilde~ ^sup^ ==mark== !bang|pipe`tick`';
      const paragraph = schema.nodes.paragraph.create(null, [schema.text(text)]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      const out = serializeMarkdown(doc);
      // 需转义：`[`（参考式链接）、`*`（强调）、`~`（删除线）、`` ` ``（代码区间）、
      //         成对的 `^` `==`（上标 / 高亮）
      // 保持干净：`]` `(` `)` `|` 在正文里是字面量（2026-09-15 收敛）
      expect(out).toBe(
        normalize('literal \\[text] (paren) \\*star\\* \\~tilde\\~ \\^sup\\^ \\=\\=mark\\=\\= !bang|pipe\\`tick\\`\n'),
      );

      // 重开等价：解析回来仍是同一段字面文本，且没有任何 mark 被激活
      const doc2 = parseMarkdown(schema, out);
      expect(doc2.textContent).toBe(text);
      let marks = 0;
      doc2.descendants((n) => {
        if (n.isText) marks += n.marks.length;
        return true;
      });
      expect(marks, '字面标点被解析成了格式').toBe(0);
    });

    it('不转义无歧义的 `$` `{ }` `<tag>`（旧版无条件转义＝首次保存改文件）', () => {
      const schema = createTestSchema();
      const text = 'cost $5 {key} <tag> end';
      const paragraph = schema.nodes.paragraph.create(null, [schema.text(text)]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      expect(serializeMarkdown(doc)).toBe(normalize(text + '\n'));
      expect(parseMarkdown(schema, serializeMarkdown(doc)).textContent).toBe(text);
    });

    it('escapes line-start hash to prevent heading misparse', () => {
      const schema = createTestSchema();
      const paragraph = schema.nodes.paragraph.create(null, [
        schema.text('#hashtag not a heading'),
      ]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      expect(serializeMarkdown(doc))
        .toBe(normalize('\\#hashtag not a heading\n'));
    });

    it('escapes line-start dash to prevent list misparse', () => {
      const schema = createTestSchema();
      const paragraph = schema.nodes.paragraph.create(null, [
        schema.text('-5 degrees'),
      ]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      expect(serializeMarkdown(doc))
        .toBe(normalize('\\-5 degrees\n'));
    });

    it('escapes line-start plus to prevent list misparse', () => {
      const schema = createTestSchema();
      const paragraph = schema.nodes.paragraph.create(null, [
        schema.text('+5 offset'),
      ]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      expect(serializeMarkdown(doc))
        .toBe(normalize('\\+5 offset\n'));
    });

    it('does not escape dash in middle of text', () => {
      const schema = createTestSchema();
      const paragraph = schema.nodes.paragraph.create(null, [
        schema.text('mid-dash here'),
      ]);
      const doc = schema.nodes.doc.create(null, [paragraph]);

      expect(serializeMarkdown(doc))
        .toBe(normalize('mid-dash here\n'));
    });

    it('escapes quoted link titles', () => {
      const md = '[text](https://example.com "say \\"hi\\"")\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });
  });

  // 图片/链接地址保真（丢图 bug 回归锁）：
  // 含空格文件名必须用尖括号形式落盘；中文路径的百分号编码必须解码还原；
  // 字面 % 与成对括号不得被误改。
  describe('image/link destination fidelity', () => {
    function parseFirstImageSrc(md: string): string | null {
      const schema = createTestSchema();
      const doc = parseMarkdown(schema, md);
      let src: string | null = null;
      doc.descendants((node) => {
        if (node.type.name === 'image') src = node.attrs.src as string;
        return src === null;
      });
      return src;
    }

    function parseFirstLinkHref(md: string): string | null {
      const schema = createTestSchema();
      const doc = parseMarkdown(schema, md);
      let href: string | null = null;
      doc.descendants((node) => {
        if (node.type.name === 'text') {
          const link = node.marks.find((mark) => mark.type.name === 'link');
          if (link) href = link.attrs.href as string;
        }
        return href === null;
      });
      return href;
    }

    it('含空格文件名：序列化用尖括号，重开解析回原始 src（丢图回归锁）', () => {
      const schema = createTestSchema();
      const doc = parseMarkdown(
        schema,
        '![alt](assets/Pasted image 1757123456789.png)\n',
      );
      // 旧行为：解析不出 image 节点，整段退化成字面文本
      const src = parseFirstImageSrc('![alt](<assets/Pasted image 1757123456789.png>)\n');
      expect(src).toBe('assets/Pasted image 1757123456789.png');

      // 编辑器内直接拖入建的节点（src 带空格）序列化必须落盘为尖括号形式
      const image = schema.nodes.image.create({
        src: 'assets/Pasted image 1757123456789.png',
        alt: 'alt',
      });
      const doc2 = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [image]),
      ]);
      const serialized = serializeMarkdown(doc2);
      expect(serialized).toBe(
        normalize('![alt](<assets/Pasted image 1757123456789.png>)\n'),
      );
      // 落盘产物重新解析，src 不变 → 重开不丢图
      expect(parseFirstImageSrc(serialized)).toBe('assets/Pasted image 1757123456789.png');
      expect(doc.childCount).toBe(1);
    });

    it('中文路径：磁盘上的百分号编码解码还原，零编辑不再误标脏', () => {
      expect(parseFirstImageSrc('![a](assets/%E5%9B%BE%E7%89%87%E4%B8%80.png)\n')).toBe(
        'assets/图片一.png',
      );
    });

    it('中文路径原文往返保真（不再被改写成编码）', () => {
      const md = '![alt](assets/图片一.png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('成对括号文件名保持既有转义形式往返', () => {
      const md = '![alt](assets/cover\\(1\\).png)\n';
      expect(roundTrip(md)).toBe(normalize(md));
      expect(parseFirstImageSrc(md)).toBe('assets/cover(1).png');
    });

    it('文件名里的字面 % 不被误解（纯 ASCII 编码保持原样）', () => {
      expect(parseFirstImageSrc('![a](assets/100%25real.png)\n')).toBe('assets/100%25real.png');
      expect(roundTrip('![a](assets/100%25real.png)\n')).toBe(
        normalize('![a](assets/100%25real.png)\n'),
      );
    });

    it('空格与非 ASCII 编码仍解码，保留字符编码不被连带解开', () => {
      const md =
        '![a](<https://cdn.example.com/img%20b/%E5%9B%BE%23c%26d%2Fe%3Df%25g.png>)\n';
      expect(parseFirstImageSrc(md)).toBe(
        'https://cdn.example.com/img b/图%23c%26d%2Fe%3Df%25g.png',
      );
      const serialized = roundTrip(md);
      expect(serialized).toBe(
        normalize('![a](<https://cdn.example.com/img b/图%23c%26d%2Fe%3Df%25g.png>)\n'),
      );
      expect(roundTrip(serialized)).toBe(normalize(serialized));
    });

    it('链接地址只解码空格与非 ASCII，不把保留字符变成实际地址', () => {
      const md =
        '[目标](<https://example.com/a%20b/%E5%9B%BE%23c%26d%2Fe%3Df%25g>)\n';
      expect(parseFirstLinkHref(md)).toBe(
        'https://example.com/a b/图%23c%26d%2Fe%3Df%25g',
      );
      const serialized = roundTrip(md);
      expect(serialized).toBe(
        normalize('[目标](<https://example.com/a b/图%23c%26d%2Fe%3Df%25g>)\n'),
      );
      expect(roundTrip(serialized)).toBe(normalize(serialized));
    });

    it('Windows 路径的 %5C 仍还原为反斜杠', () => {
      const md = '[目标](<C:%5Cnotes%5Ca.md>)\n';
      expect(parseFirstLinkHref(md)).toBe('C:\\notes\\a.md');
      const serialized = roundTrip(md);
      expect(parseFirstLinkHref(serialized)).toBe('C:\\notes\\a.md');
      expect(roundTrip(serialized)).toBe(normalize(serialized));
    });

    it('远程 URL 的空格与非 ASCII 编码仍解码', () => {
      const md = '![a](https://cdn.example.com/img%20b/%E5%9B%BE.png)\n';
      // 含非 ASCII 解码产物 → 采用解码值；再次序列化时因含空格转尖括号，重解析仍保真
      const src = parseFirstImageSrc(md);
      expect(src).toBe('https://cdn.example.com/img b/图.png');
      expect(roundTrip('![a](<https://cdn.example.com/img b/图.png>)\n')).toBe(
        normalize('![a](<https://cdn.example.com/img b/图.png>)\n'),
      );
    });

    it('链接 href 含空格同样走尖括号形式', () => {
      const schema = createTestSchema();
      const link = schema.marks.link.create({ href: 'assets/my doc notes.md' });
      const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [schema.text('目标', [link])]),
      ]);
      const serialized = serializeMarkdown(doc);
      expect(serialized).toBe(normalize('[目标](<assets/my doc notes.md>)\n'));
      expect(roundTrip(serialized)).toBe(normalize(serialized));
    });
  });

  describe('callout', () => {
    it('callout with default type', () => {
      expect(roundTrip('> [!note]\n> hello\n')).toBe(normalize('> [!NOTE]\n> hello\n'));
    });

    it('callout with warning type', () => {
      expect(roundTrip('> [!warning]\n> be careful\n')).toBe(normalize('> [!WARNING]\n> be careful\n'));
    });

    it('callout with info type', () => {
      expect(roundTrip('> [!info]\n> some info\n')).toBe(normalize('> [!INFO]\n> some info\n'));
    });

    it('callout with nested bullet list', () => {
      const md = '> [!NOTE]\n> - item 1\n> - item 2\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('callout with nested code block', () => {
      const md = '> [!TIP]\n> ```js\n> console.log("hello");\n> ```\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('callout with nested table', () => {
      const md = '> [!WARNING]\n> | a   | b   |\n> | --- | --- |\n> | 1   | 2   |\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('callout with horizontal rule', () => {
      const md = '> [!TIP]\n> text before\n>\n> ---\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('callout with multi-paragraph content', () => {
      const md = '> [!NOTE]\n> first para\n>\n> second para\n';
      expect(roundTrip(md)).toBe(normalize(md));
    });

    it('callout double roundtrip is idempotent', () => {
      const md = '> [!NOTE]\n> - item 1\n> - item 2\n';
      const once = roundTrip(md);
      expect(roundTrip(once)).toBe(once);
    });
  });

  describe('frontmatter', () => {
    it('parses and serializes YAML frontmatter', () => {
      const md = '---\ntitle: Hello\ncreated: 2025-01-01\n---\n\nbody text\n';
      expect(roundTrip(md)).toBe(normalize('---\ntitle: Hello\ncreated: 2025-01-01\n---\n\nbody text\n'));
    });

    it('frontmatter preserves multiple lines', () => {
      const md = '---\ntitle: My Document\ntags: [a, b, c]\ndraft: true\n---\n\nContent here\n';
      expect(roundTrip(md)).toBe(normalize('---\ntitle: My Document\ntags: [a, b, c]\ndraft: true\n---\n\nContent here\n'));
    });
  });

  describe('math：落盘不得含 ZWNJ（字面内容入口清洗）', () => {
    // `$$…$$` / `$…$` **不在** protectCodeRegions 覆盖内 ⇒ ZWNJ 预处理会把 U+200C
    // 插进数学源，且**会被原样写进文件**（实测）。故在解析入口剥（见 plugins/math.ts
    // 顶部注释 / 敏感区 #23）。这两条是「写坏用户文件」的回归锁。
    it('mathBlock 内容含 * 与标点时，输出不含 ZWNJ', () => {
      expect(roundTrip('$$a**——b$$\n')).not.toContain('\u200C');
    });

    it('mathInline 的 latex 属性不含 ZWNJ', () => {
      const doc = parseMarkdown(createTestSchema(), '$a**——b$\n');
      let latex = '';
      doc.descendants((node) => {
        if (node.type.name === 'mathInline') latex = String(node.attrs.latex ?? '');
      });
      expect(latex).toBe('a**——b');
      expect(roundTrip('$a**——b$\n')).not.toContain('\u200C');
    });
  });

  describe('footnotes', () => {
    it('single footnote', () => {
      const md = 'Here is text[^1]\n\n[^1]: the footnote\n';
      expect(roundTrip(md)).toBe(normalize('Here is text[^1]\n\n[^1]: the footnote\n'));
    });

    it('multiple footnotes', () => {
      const md = 'First[^1] and second[^2]\n\n[^1]: First footnote\n\n[^2]: Second footnote\n';
      expect(roundTrip(md)).toBe(normalize('First[^1] and second[^2]\n\n[^1]: First footnote\n\n[^2]: Second footnote\n'));
    });

    it('footnote with rich text', () => {
      const md = 'Ref[^1]\n\n[^1]: **bold** and *italic* in footnote\n';
      expect(roundTrip(md)).toBe(normalize('Ref[^1]\n\n[^1]: **bold** and *italic* in footnote\n'));
    });
  });

  describe('table round-trip with inline marks', () => {
    it('bold in table cell', () => {
      const md = '| A | B |\n| --- | --- |\n| **bold** | plain |\n';
      expect(roundTrip(md)).toBe(
        normalize('| A        | B     |\n| -------- | ----- |\n| **bold** | plain |\n'),
      );
    });

    it('italic in table cell', () => {
      const md = '| A | B |\n| --- | --- |\n| *em* | plain |\n';
      expect(roundTrip(md)).toBe(
        normalize('| A    | B     |\n| ---- | ----- |\n| *em* | plain |\n'),
      );
    });

    it('inline code in table cell', () => {
      const md = '| A | B |\n| --- | --- |\n| `code` | plain |\n';
      expect(roundTrip(md)).toBe(
        normalize('| A      | B     |\n| ------ | ----- |\n| `code` | plain |\n'),
      );
    });

    it('mixed marks across cells', () => {
      const md = '| **a** | *b* | `c` |\n| --- | --- | --- |\n| x | y | z |\n';
      expect(roundTrip(md)).toBe(
        normalize('| **a** | *b* | `c` |\n| ----- | --- | --- |\n| x     | y   | z   |\n'),
      );
    });
  });

  // ── P2 格式兼容修复（B1/B2/B4/B6/B7/B8，2026-09-06） ─────────────
  describe('P2 format compatibility fixes', () => {
    function docHasItalic(schema: Schema, md: string): boolean {
      const doc = parseMarkdown(schema, md);
      let hasItalic = false;
      doc.descendants((n) => {
        if (n.marks.some((m) => m.type.name === 'italic')) hasItalic = true;
        return !hasItalic;
      });
      return hasItalic;
    }

    function codeSpanText(schema: Schema, md: string): string | null {
      const doc = parseMarkdown(schema, md);
      let text: string | null = null;
      doc.descendants((n) => {
        if (n.isText && n.marks.some((m) => m.type.name === 'code')) {
          text = n.text ?? '';
          return false;
        }
        return true;
      });
      return text;
    }

    // B1：文件模式字面 `_` 转义
    describe('B1: literal underscore escaping (file mode)', () => {
      it('字面 `snake \\_case\\_` 保存重开不变成斜体', () => {
        const schema = createTestSchema();
        const md = 'snake \\_case\\_ 词\n';
        expect(docHasItalic(schema, md)).toBe(false);
        const out = serializeMarkdown(parseMarkdown(schema, md));
        // 保存产物重新打开后仍是字面文本，不被解释为斜体
        expect(docHasItalic(schema, out)).toBe(false);
      });

      it('字面 `_word_`（空格包围）保存重开不变成斜体', () => {
        const schema = createTestSchema();
        const md = '前缀 \\_word\\_ 后缀\n';
        const out = serializeMarkdown(parseMarkdown(schema, md));
        expect(docHasItalic(schema, out)).toBe(false);
      });

      it('intraword snake_case_var 不被转义（文件字节干净）', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text('use snake_case_var here'),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        expect(serializeMarkdown(doc)).toBe('use snake_case_var here\n');
      });

      it('intraword 中文_下划线 不被转义', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text('中文_下划线_变量'),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        expect(serializeMarkdown(doc)).toBe('中文_下划线_变量\n');
      });
    });

    // B2：clipboard 模式转义补 `_ ~ [ ] < >`
    describe('B2: clipboard escaping covers _~[]<>', () => {
      it('字面 ~~text~~ / [见附录] / <tag> 出站被转义', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text('a ~~text~~ b [见附录] c <tag> d'),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        expect(serializeMarkdownForClipboard(doc)).toBe(
          'a \\~\\~text\\~\\~ b \\[见附录\\] c \\<tag\\> d\n',
        );
      });

      it('字面 _word_（空格包围）出站被转义，intraword 不转义', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text('a _word_ snake_case_var'),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        expect(serializeMarkdownForClipboard(doc)).toBe(
          'a \\_word\\_ snake_case_var\n',
        );
      });

      it('出站转义产物在 solo parser 下还原为字面文本', () => {
        const schema = createTestSchema();
        const out = serializeMarkdownForClipboard(
          schema.nodes.doc.create(null, [
            schema.nodes.paragraph.create(null, [
              schema.text('a ~~text~~ b [见附录] c <tag> d _word_'),
            ]),
          ]),
        );
        const doc = parseMarkdown(schema, out);
        const text = doc.textContent;
        expect(text).toBe('a ~~text~~ b [见附录] c <tag> d _word_');
      });
    });

    // B1b：文件模式「按语境转义」（2026-09-15 收敛）
    // 旧版无条件转义 `` ` [ ] ( ) * ~ ^ = | $ < > { } ``，后果是「首次保存即改文件」：
    // `List<String>` → `List\<String\>`、`foo(a, b)` → `foo\(a, b\)`、`x^2` → `x\^2`。
    // 新语义：只转义「不转义就会改变解析」的字符——恒需（`` ` [ * ~ ``）、成对才需
    // （`^` `$` `==`）、视位置才需（`]` 在链接文本内、`|` 在表格单元格内、`<` 仅自动链接形态）。
    describe('B1b: file-mode context-sensitive escaping', () => {
      const paraDoc = (schema: Schema, text: string) =>
        schema.nodes.doc.create(null, [
          schema.nodes.paragraph.create(null, [schema.text(text)]),
        ]);

      it('普通文本零噪音：`List<String>` / `foo(a, b)` / 单个 ^ $ == 都不转义', () => {
        const schema = createTestSchema();
        const text = 'Map<String, List<int>> 与 foo(a, b) 与 x^2 与 价格 $5 与 a == b';
        expect(serializeMarkdown(paraDoc(schema, text))).toBe(text + '\n');
      });

      it('整行 round-trip：上述文本存盘后再读，字节不变', () => {
        const src = 'Map<String, List<int>> 与 foo(a, b)，还有 x^2、价格 $5、a == b\n';
        expect(roundTrip(src)).toBe(normalize(src));
      });

      it('成对 ^ / $ / == 才转义（否则会被读成上标 / 公式 / 高亮）', () => {
        const schema = createTestSchema();
        expect(serializeMarkdown(paraDoc(schema, 'a^b^c 与 $x$ 与 ==高亮=='))).toBe(
          'a\\^b\\^c 与 \\$x\\$ 与 \\=\\=高亮\\=\\=\n',
        );
      });

      it('段首 `1. 文字` 转义：存盘后不变成有序列表（旧版漏判数字开头）', () => {
        const schema = createTestSchema();
        const out = serializeMarkdown(paraDoc(schema, '1. 不是列表'));
        expect(out).toBe('1\\. 不是列表\n');
        expect(roundTrip(out)).toBe(out);
      });

      it('列表项内容起点的 `>` 转义：`- >文字` 存盘后仍是文字，不变成引用块', () => {
        const schema = createTestSchema();
        const list = schema.nodes.bulletList.create(null, [
          schema.nodes.listItem.create(null, [
            schema.nodes.paragraph.create(null, [schema.text('>引用')]),
          ]),
        ]);
        const out = serializeMarkdown(schema.nodes.doc.create(null, [list]));
        expect(out).toBe('- \\>引用\n');
        const doc2 = parseMarkdown(schema, out);
        expect(doc2.childCount).toBe(1);
        expect(doc2.firstChild?.type.name).toBe('bulletList');
        expect(doc2.firstChild?.firstChild?.firstChild?.textContent).toBe('>引用');
      });

      it('`]` 仅链接文本内转义（否则会提前闭合链接文本）', () => {
        const schema = createTestSchema();
        const link = schema.marks.link.create({ href: 'https://x' });
        const out = serializeMarkdown(
          schema.nodes.doc.create(null, [
            schema.nodes.paragraph.create(null, [schema.text('a]b', [link])]),
          ]),
        );
        expect(out).toBe('[a\\]b](https://x)\n');
        expect(roundTrip(out)).toBe(out);
      });

      it('`|` 仅表格单元格内转义：正文竖线保持字面', () => {
        const schema = createTestSchema();
        expect(serializeMarkdown(paraDoc(schema, 'a | b'))).toBe('a | b\n');
      });

      it('表格单元格内竖线转义：不被切成两列，且二次收敛', () => {
        // 列宽按显示宽度对齐会规范化字节（另有专项测试），此处锁「转义正确 + 收敛」
        const src = '| a \\| b | c |\n| --- | --- |\n';
        const out = roundTrip(src);
        expect(out).toContain('a \\| b');
        const table = parseMarkdown(createTestSchema(), out).firstChild;
        expect(table?.type.name).toBe('table');
        expect(table?.firstChild?.childCount, '竖线把单元格切开了').toBe(2);
        expect(roundTrip(out)).toBe(out);
      });

      it('行首整行 `=` 转义：`bar\\n===` 存盘后不变成 setext 一级标题', () => {
        const schema = createTestSchema();
        const doc = schema.nodes.doc.create(null, [
          schema.nodes.paragraph.create(null, [schema.text('bar\n===')]),
        ]);
        const out = serializeMarkdown(doc);
        expect(out).toBe('bar\n\\===\n');
        const doc2 = parseMarkdown(schema, out);
        expect(doc2.childCount, '`===` 被读成了 setext 标题').toBe(1);
        expect(doc2.firstChild?.type.name).toBe('paragraph');
        expect(doc2.textContent).toBe('bar\n===');
      });

      it('`<` 仅自动链接形态转义：`<https://x>` 转义，`<String>` / `<u>` 保持字面', () => {
        const schema = createTestSchema();
        expect(serializeMarkdown(paraDoc(schema, 'see <https://x.com> now'))).toBe(
          'see \\<https://x.com> now\n',
        );
        expect(serializeMarkdown(paraDoc(schema, 'Map<String> 与 <u>字</u>'))).toBe(
          'Map<String> 与 <u>字</u>\n',
        );
      });
    });

    // A3：表格列对齐 `:--` / `:-:` / `--:` 读写保真
    // markdown-it 把对齐解析成单元格 token 的 `style="text-align:..."`；
    // 单元格 schema 自带 `align`（Tiptap Table 扩展，渲染 text-align）。
    // 旧版 parser / serializer 两头都不碰 ⇒ 对齐在「打开→保存」后静默丢失。
    describe('A3: table column alignment', () => {
      it('三种对齐混排：对齐标记按原样还原', () => {
        // 列宽会按最长内容规整（table.md 已登记的格式缺口），故只锁对齐标记本身
        const out = roundTrip('| 左 | 中 | 右 |\n| :-- | :-: | --: |\n| a | b | c |\n');
        expect(out).toContain('| :-- | :-: | --: |');
        expect(roundTrip(out)).toBe(out); // 二次收敛
      });

      it('解析后单元格带 align 属性（供渲染 text-align）', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(
          schema,
          '| a | b | c | d |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |\n',
        );
        const header = doc.firstChild?.firstChild;
        expect(header?.child(0).attrs.align).toBe('left');
        expect(header?.child(1).attrs.align).toBe('center');
        expect(header?.child(2).attrs.align).toBe('right');
        expect(header?.child(3).attrs.align).toBe(null);
      });

      it('列宽变大时对齐标记同步加宽（`:---------` 而非 `:--`）', () => {
        const out = roundTrip('| 很长的表头 | b |\n| :--------- | --- |\n| 1 | 2 |\n');
        expect(out).toContain('| :--------- |');
        expect(roundTrip(out)).toBe(out);
      });

      it('表头行无对齐、数据行有对齐：仍按列还原（取首个非空 align）', () => {
        const schema = createTestSchema();
        const head = schema.nodes.tableHeader.create(null, [
          schema.nodes.paragraph.create(null, [schema.text('A')]),
        ]);
        const cell = schema.nodes.tableCell.create({ align: 'center' }, [
          schema.nodes.paragraph.create(null, [schema.text('1')]),
        ]);
        const table = schema.nodes.table.create(null, [
          schema.nodes.tableRow.create(null, [head]),
          schema.nodes.tableRow.create(null, [cell]),
        ]);
        const out = serializeMarkdown(schema.nodes.doc.create(null, [table]));
        expect(out).toContain('| :-: |');
        // 重开仍是居中
        const doc2 = parseMarkdown(schema, out);
        expect(doc2.firstChild?.lastChild?.firstChild?.attrs.align).toBe('center');
      });
    });

    // A4：HTML 实体「层层剥皮」防护
    // parser 会把实体解码成字面字符，若原样写回，源文件 `&amp;lt;` 首次保存变 `&lt;`、
    // 再开再存变 `<` —— 每次保存都在变（不收敛）。实体形态的 `&` 必须转义。
    describe('A4: HTML entity double-decode guard', () => {
      it('`&amp;lt;` 存盘后不降级为 `&lt;`，且收敛', () => {
        const out = roundTrip('a &amp;lt; b\n');
        expect(out).toBe('a \\&lt; b\n');
        expect(roundTrip(out)).toBe(out);
        // 重开后仍是字面 `&lt;`，没有被再解码成 `<`
        expect(parseMarkdown(createTestSchema(), out).textContent).toBe('a &lt; b');
      });

      it('数字实体形态 `&#65;` 同样受保护', () => {
        const schema = createTestSchema();
        const doc = schema.nodes.doc.create(null, [
          schema.nodes.paragraph.create(null, [schema.text('&#65;')]),
        ]);
        expect(serializeMarkdown(doc)).toBe('\\&#65;\n');
      });

      it('普通 `&` 不受影响（`A&B` / `AT&T` 保持字面）', () => {
        expect(roundTrip('A&B 与 AT&T\n')).toBe(normalize('A&B 与 AT&T\n'));
      });

      it('单层实体为已知格式缺口：字节变化但渲染等价', () => {
        // parser 解码后 serializer 不重编码（commonmark SKIP 14 登记同一限制）
        expect(roundTrip('版权 &copy; 2026\n')).toBe(normalize('版权 © 2026\n'));
      });
    });

    // B4：有序列表第 10 项起子列表缩进
    describe('B4: ordered list item 10+ sublist indent', () => {
      it('第 10 项的子列表缩进按 marker 宽度（4）对齐，重开不脱离', () => {
        const schema = createTestSchema();
        const lines: string[] = [];
        for (let i = 1; i <= 10; i++) lines.push(`${i}. 项${i}`);
        const md = lines.join('\n') + '\n    - 子项\n';
        const doc = parseMarkdown(schema, md);
        const ol = doc.firstChild;
        expect(ol?.type.name).toBe('orderedList');
        // 第 10 项内含子列表
        const item10 = ol?.lastChild;
        expect(item10?.childCount).toBe(2);
        expect(item10?.lastChild?.type.name).toBe('bulletList');
        // 序列化后子列表缩进 4 空格（`10. ` marker 宽）
        const out = serializeMarkdown(doc);
        expect(out).toContain('\n    - 子项');
        // 落盘产物重新解析，子列表仍在第 10 项内
        const doc2 = parseMarkdown(schema, out);
        const ol2 = doc2.firstChild;
        expect(ol2?.lastChild?.lastChild?.type.name).toBe('bulletList');
        // 双向稳定
        expect(roundTrip(out)).toBe(normalize(out));
      });

      it('第 1-9 项的子列表缩进按 marker 宽度（3）对齐，项内紧凑不插空行', () => {
        // 2026-09-15：不再插空行。插空行会把列表读成 loose（外部渲染留白变化），
        // 且「每次保存都重写文件」——子列表缩进到项内容列即留在项内，空行并非必需。
        const src = '1. 项1\n   - 子项\n';
        const out = roundTrip(src);
        expect(out).toBe(normalize(src));
        // 落盘产物重新解析，子列表仍在父项内（结构断言，比字节断言更抗格式微调）
        const doc = parseMarkdown(createTestSchema(), out);
        const item = doc.firstChild?.firstChild;
        expect(item?.childCount).toBe(2);
        expect(item?.lastChild?.type.name).toBe('bulletList');
      });

      it('bullet / task 列表的子列表缩进按内容列（2）对齐，项内紧凑不插空行', () => {
        // task 项的勾选框属内容，marker 实际是 `- `（宽 2），故缩进同样为 2
        for (const src of ['- 项\n  - 子项\n', '- [x] 任务\n  - 子项\n']) {
          const out = roundTrip(src);
          expect(out).toBe(normalize(src));
          const doc = parseMarkdown(createTestSchema(), out);
          const item = doc.firstChild?.firstChild;
          expect(item?.childCount).toBe(2);
          expect(item?.lastChild?.type.name).toBe('bulletList');
        }
      });

      it('项首标题 `- # 标题`：读盘不补位（首块就是 heading）、落盘原样（#30）', () => {
        const src = '- # 标题\n- 正文项\n';
        expect(roundTrip(src)).toBe(normalize(src));

        // 结构断言：schema 放开 `block+` 后首块直接是 heading，无占位空段
        const doc = parseMarkdown(createTestSchema(), src);
        const item = doc.firstChild?.firstChild;
        expect(item?.childCount).toBe(1);
        expect(item?.child(0).type.name).toBe('heading');
      });

      it('任务项内 `# 文字`：字面文本保形、二次收敛（行首 # 按既有转义策略防误读）', () => {
        const src = '- [ ] # 任务项标题\n';
        const out = roundTrip(src);
        // 勾选框后的 `#` 是字面量而非标题标记；出站按既有行首转义策略写 `\#`（保守防误读）
        const doc = parseMarkdown(createTestSchema(), out);
        const para = doc.firstChild?.firstChild?.child(0);
        expect(para?.type.name).toBe('paragraph');
        expect(para?.textContent).toBe('# 任务项标题');
        // 二次收敛：转义产物重存不变
        expect(roundTrip(out)).toBe(normalize(out));
      });

      // 空待办项（`- [ ]` / `- [x]` 后没有正文）：上游 markdown-it-task-lists
      // 要求标记后跟空格而漏认，会让同组列表降级成普通列表、待办样式整组失效
      it('同组含空待办项时整组仍是 taskList，空项也是 taskItem', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '- [ ] 甲\n- [x] 乙\n- [ ]\n');
        const list = doc.firstChild;
        expect(list?.type.name).toBe('taskList');
        expect(list?.childCount).toBe(3);
        expect(list?.child(1).attrs.checked).toBe(true);
        expect(list?.child(2).type.name).toBe('taskItem');
        expect(list?.child(2).attrs.checked).toBe(false);
      });

      it('空已勾选 `- [x]` 同样识别为已勾任务项', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '- [x]\n');
        const item = doc.firstChild?.firstChild;
        expect(doc.firstChild?.type.name).toBe('taskList');
        expect(item?.type.name).toBe('taskItem');
        expect(item?.attrs.checked).toBe(true);
      });

      it('空待办项往返稳定（二次收敛，且标记行不写尾随空格）', () => {
        const out = roundTrip('- [ ] 甲\n- [ ]\n');
        expect(out).toBe('- [ ] 甲\n- [ ]\n');
        expect(roundTrip(out)).toBe(out);
      });

      it('Tab 分隔的待办（`- [ ]\\t甲`）识别为待办，不被转义', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '- [ ]\t甲\n');
        const list = doc.firstChild;
        expect(list?.type.name).toBe('taskList');
        expect(list?.firstChild?.type.name).toBe('taskItem');
        expect(list?.firstChild?.textContent).toBe('甲');
        // 分隔符规范化为单个空格（与其它编辑器一致）
        expect(serializeMarkdown(doc)).toBe('- [ ] 甲\n');
      });

      it('大写 `[X]` 原样往返，不被压成小写', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '- [X] 甲\n');
        expect(doc.firstChild?.firstChild?.attrs.checked).toBe(true);
        expect(serializeMarkdown(doc)).toBe('- [X] 甲\n');
        // 小写仍写小写
        expect(roundTrip('- [x] 甲\n')).toBe('- [x] 甲\n');
      });

      it('混排与有序列表里的待办项仍是 taskItem（样式按项命中，不依赖容器）', () => {
        const schema = createTestSchema();
        const mixed = parseMarkdown(schema, '- [ ] 甲\n- 普通\n');
        expect(mixed.firstChild?.type.name).toBe('bulletList');
        expect(mixed.firstChild?.child(0).type.name).toBe('taskItem');
        expect(mixed.firstChild?.child(1).type.name).toBe('listItem');
        const ordered = parseMarkdown(schema, '1. [ ] 甲\n');
        expect(ordered.firstChild?.type.name).toBe('orderedList');
        expect(ordered.firstChild?.firstChild?.type.name).toBe('taskItem');
        // 往返不丢勾选状态
        expect(serializeMarkdown(mixed)).toBe('- [ ] 甲\n- 普通\n');
        expect(serializeMarkdown(ordered)).toBe('1. [ ] 甲\n');
      });

      it('引用式链接 `- [x]`（文档里有 `[x]: url` 定义）不被误认成空待办，链接不丢', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '[x]: https://example.com\n\n- [x]\n');
        expect(doc.firstChild?.type.name).toBe('bulletList');
        expect(doc.firstChild?.firstChild?.type.name).toBe('listItem');
        expect(serializeMarkdown(doc)).toContain('https://example.com');
      });

      it('转义写法 `- \\[ \\]` 不被误认成空待办', () => {
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, '- \\[ \\]\n');
        expect(doc.firstChild?.type.name).toBe('bulletList');
        expect(doc.textContent).toBe('[ ]');
      });
    });

    // 列表项内嵌块（2026-09-15 修）：此前项内容不缩进 ⇒ 代码块/引用/表格/图片/分隔线
    // 缩进被拍平、脱出列表变成平级块，且**二次不收敛**（每次保存文件都在变）。
    // 首轮快照对比：修复前 10 个「项内嵌块」场景全部块结构漂移 + 不收敛，修复后全清零。
    describe('列表项内嵌块：留在项内 + 双向收敛', () => {
      const F = '```';
      const cases: Record<string, string[]> = {
        '代码块（紧贴）': ['- 项一', '  ' + F, '  代码', '  ' + F, '- 项二'],
        '代码块（空行分隔）': ['- 项一', '', '  ' + F, '  代码', '  ' + F, '', '- 项二'],
        '多行代码块（内部含空行）': [
          '- 项一',
          '',
          '  ' + F + 'js',
          '  const a = 1;',
          '',
          '  const b = 2;',
          '  ' + F,
          '',
          '- 项二',
        ],
        引用块: ['- 项一', '', '  > 引用内容', '', '- 项二'],
        项内两段落: ['- 第一段', '', '  第二段', '- 下一项'],
        分隔线: ['- 项一', '', '  ---', '', '- 项二'],
        图片: ['- 项一', '', '  ![alt](img.png)', '', '- 项二'],
        表格: ['- 项一', '', '  | a | b |', '  | --- | --- |', '  | 1 | 2 |', '', '- 项二'],
      };

      for (const [name, lines] of Object.entries(cases)) {
        it(`${name}：重开后仍包在同一个列表里，且二次收敛`, () => {
          const schema = createTestSchema();
          const md = lines.join('\n') + '\n';
          const out = roundTrip(md);

          // ① 块没脱出：整篇只有 1 个顶层块，且它就是这个列表
          const doc = parseMarkdown(schema, out);
          expect(doc.childCount, `块脱出列表：${JSON.stringify(out)}`).toBe(1);
          expect(doc.firstChild?.type.name).toBe('bulletList');
          expect(doc.firstChild?.childCount).toBe(2);
          // ② 第二项仍是列表项（未被拍平成平级块）
          expect(doc.firstChild?.lastChild?.type.name).toBe('listItem');
          // ③ 二次收敛：再保存一次不再变化
          expect(roundTrip(out)).toBe(out);
        });
      }
    });

    // B6：行内代码首尾空格
    describe('B6: code span leading/trailing space padding', () => {
      it('首尾各一空格：双空格 padding 保真', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text(' x ', [schema.marks.code.create()]),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        const out = serializeMarkdown(doc);
        expect(out).toBe('`  x  `\n');
        // 落盘产物重新解析，code 文本仍是 ' x '
        expect(codeSpanText(schema, out)).toBe(' x ');
      });

      it('单端空格：无需 padding 直接保真', () => {
        const schema = createTestSchema();
        const mk = (t: string) => schema.text(t, [schema.marks.code.create()]);
        const doc = (t: string) =>
          schema.nodes.doc.create(null, [
            schema.nodes.paragraph.create(null, [mk(t)]),
          ]);
        expect(serializeMarkdown(doc('x '))).toBe('`x `\n');
        expect(serializeMarkdown(doc(' x'))).toBe('` x`\n');
      });

      it('全空格内容：CommonMark 不剥，原样保真', () => {
        const schema = createTestSchema();
        const para = schema.nodes.paragraph.create(null, [
          schema.text(' ', [schema.marks.code.create()]),
        ]);
        const doc = schema.nodes.doc.create(null, [para]);
        expect(serializeMarkdown(doc)).toBe('` `\n');
        expect(codeSpanText(schema, '` `\n')).toBe(' ');
      });
    });

    // B7：mermaid / math 块围栏升级
    describe('B7: mermaid/math fence upgrade', () => {
      it('mermaid 内容含独立 ``` 行时围栏升级，重开不损坏', () => {
        const schema = createTestSchema();
        const content = 'graph TD\n  A --> B\n```\nB --> C';
        const node = schema.nodes.mermaidBlock.create(null, [schema.text(content)]);
        const doc = schema.nodes.doc.create(null, [node]);
        const out = serializeMarkdown(doc);
        expect(out).toBe('````mermaid\ngraph TD\n  A --> B\n```\nB --> C\n````\n');
        // 落盘产物重新解析，类型与内容保真
        const doc2 = parseMarkdown(schema, out);
        expect(doc2.firstChild?.type.name).toBe('mermaidBlock');
        expect(doc2.firstChild?.textContent).toBe(content);
      });

      it('mermaid 无围栏冲突时维持 3 反引号现状', () => {
        expect(roundTrip('```mermaid\ngraph TD\n  A --> B\n```\n')).toBe(
          normalize('```mermaid\ngraph TD\n  A --> B\n```\n'),
        );
      });

      it('math 块内容含 $$ 时改用 fence 形式落盘，重开保真', () => {
        const schema = createTestSchema();
        const latex = 'a = b\n$$\nc = d';
        const node = schema.nodes.mathBlock.create(null, [schema.text(latex)]);
        const doc = schema.nodes.doc.create(null, [node]);
        const out = serializeMarkdown(doc);
        expect(out).toBe('```math\na = b\n$$\nc = d\n```\n');
        const doc2 = parseMarkdown(schema, out);
        expect(doc2.firstChild?.type.name).toBe('mathBlock');
        expect(doc2.firstChild?.textContent).toBe(latex);
      });

      it('math 块无 $$ 时维持 Obsidian 兼容的 $$ 形式', () => {
        expect(roundTrip('$$\nE = mc^2\n$$\n')).toBe(normalize('$$\nE = mc^2\n$$\n'));
      });
    });

    // B8：含反斜杠的链接 destination
    describe('B8: backslash link destination fidelity', () => {
      it('Windows 路径 href 还原为原始反斜杠形式，roundtrip 保真', () => {
        const schema = createTestSchema();
        const md = '[笔记](C:\\notes\\a.md)\n';
        const doc = parseMarkdown(schema, md);
        let href = '';
        doc.descendants((n) => {
          for (const m of n.marks) {
            if (m.type.name === 'link') href = m.attrs.href as string;
          }
          return true;
        });
        expect(href).toBe('C:\\notes\\a.md');
        const out = serializeMarkdown(doc);
        expect(out).toBe('[笔记](C:\\notes\\a.md)\n');
        expect(roundTrip(out)).toBe(normalize(out));
      });

      it('含反斜杠的图片 src 同样保真', () => {
        const schema = createTestSchema();
        const md = '![图](assets\\sub\\图.png)\n';
        const doc = parseMarkdown(schema, md);
        let src = '';
        doc.descendants((n) => {
          if (n.type.name === 'image') src = n.attrs.src as string;
          return true;
        });
        expect(src).toBe('assets\\sub\\图.png');
        const out = serializeMarkdown(doc);
        expect(roundTrip(out)).toBe(normalize(out));
      });
    });

    // B5：表格列宽东亚对齐
    describe('B5: table column width East Asian alignment', () => {
      it('含中文单元格的列宽按显示宽度计算（宽字符记 2，非 UTF-16 长度）', () => {
        const md = '| 名称 | 说明 |\n| --- | --- |\n| 短 | 中文说明文字 |\n';
        const out = roundTrip(md);
        // col0: max('名称'=4, 3, '短'=2)=4；col1: max('说明'=4, 3, '中文说明文字'=12)=12
        expect(out).toBe(
          '| 名称 | 说明         |\n' +
          '| ---- | ------------ |\n' +
          '| 短   | 中文说明文字 |\n',
        );
      });

      it('纯 ASCII 表格字节不变（visualWidth 与 length 等价）', () => {
        const md = '| Name | Desc |\n| --- | --- |\n| a | longer cell |\n';
        const out = roundTrip(md);
        expect(out).toBe(
          '| Name | Desc        |\n' +
          '| ---- | ----------- |\n' +
          '| a    | longer cell |\n',
        );
      });
    });

    // B10：callout 标题/折叠标记建模
    describe('B10: callout title & fold marker fidelity', () => {
      it('> [!NOTE]+ 标题：折叠标记与标题 roundtrip 保真', () => {
        const md = '> [!NOTE]+ 快速备注\n> 内容段落\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });

      it('> [!WARNING]- 标题：默认折叠标记保真', () => {
        const md = '> [!WARNING]- 归档说明\n> 内容段落\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });

      it('> [!TIP] 纯标题（无折叠标记）保真，标题不再混入正文', () => {
        const md = '> [!TIP] 小技巧\n> 内容段落\n';
        expect(roundTrip(md)).toBe(normalize(md));
        const schema = createTestSchema();
        const doc = parseMarkdown(schema, md);
        const callout = doc.firstChild;
        expect(callout?.type.name).toBe('callout');
        expect(callout?.attrs.title).toBe('小技巧');
        expect(callout?.attrs.fold).toBeNull();
        expect(callout?.textContent).toBe('内容段落');
      });

      it('> [!NOTE]+ 仅折叠标记无标题保真', () => {
        const md = '> [!NOTE]+\n> 内容段落\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });

      it('无标题无标记维持现状字节（回归锁）', () => {
        const md = '> [!NOTE]\n> 内容段落\n';
        expect(roundTrip(md)).toBe(normalize(md));
      });

      it('callout 内空行序列化不带尾随空格（> 而非 > 空格）', () => {
        const md = '> [!NOTE]\n> 第一段\n>\n> 第二段\n';
        const out = roundTrip(md);
        expect(out).toBe('> [!NOTE]\n> 第一段\n>\n> 第二段\n');
        expect(out).not.toContain('> \n');
      });
    });

    describe('Phase I: $$ 的块 / 行内由位置决定（Trae N1 / N3 · 2026-10-11）', () => {
      // texmath 对 `$$…$$` 一律产**行内** token（`math_inline_double`），块/行内只能由
      // 位置判断。判错的代价：① 单行容器（单元格/标题）装不下块 ⇒ 单元格被 cellToText
      // 把换行换成 `<br>`、再看回来又当公式 ⇒ **每存一次多一层、永不收敛**（台账 §二 #46）；
      // ② 行中间的 `$$a$$` 当块处理 ⇒ 段落被切断 + 边缘空格 ⇒ 首轮漂移（#48）。

      it('独占一行的 $$ 仍是行间公式（不许改坏 F2 原形态）', () => {
        expect(roundTrip('正文\n$$\nE=mc^2\n$$\n')).toBe('正文\n\n$$\nE=mc^2\n$$\n');
      });

      it('列表项 / 引用内独占一行的 $$ 保持行间公式字节不动', () => {
        const inList = '- 项\n\n  $$\n  E=mc^2\n  $$\n';
        expect(roundTrip(inList)).toBe(inList);
        // 引用内每行带 `> ` 前缀，故断完整行而不是裸 `$$\n…`
        const inQuote = '> 正文\n> $$\n> E=mc^2\n> $$\n';
        const outQuote = roundTrip(inQuote);
        expect(outQuote).toContain('> $$\n> E=mc^2\n> $$');
        expect(roundTrip(outQuote), '必须收敛').toBe(outQuote);
      });

      it('表格单元格内的 $$ 降级为行内公式（不再产 <br>、不再每存一次变异）', () => {
        const out = roundTrip('| a | b |\n| --- | --- |\n| x $$b$$ y | z |\n');
        expect(out).toContain('| x $b$ y |');
        expect(out).not.toContain('<br>');
        expect(roundTrip(out), '必须一次收敛').toBe(out);
      });

      it('标题内的 $$ 降级为行内公式（标题不被从中切断）', () => {
        const out = roundTrip('## 标题 $$a$$\n');
        expect(out).toBe('## 标题 $a$\n');
        expect(roundTrip(out)).toBe(out);
      });

      it('行中间的 $$ 视为行内公式（段落不被切断、无边缘空格漂移）', () => {
        const out = roundTrip('正文 $$a$$ 续文\n');
        expect(out).toBe('正文 $a$ 续文\n');
        expect(roundTrip(out), '必须一次收敛').toBe(out);
      });
    });

    describe('Phase J: 脚注续块为多行块（Trae N2 / N4 · 2026-10-11）', () => {
      // 续块原来只在 renderNode 之前 write('    ') **一次** ⇒ 多行块的后续行没有前缀：
      // 缩进列表第二项逃到列 0（重开时整项迁出脚注节并换位）、缩进围栏被打散降级
      // （围栏 + 语言名一起丢 = 内容损失）。修法：先渲染到子 state、再**逐行**加前缀
      // （callout 序列化器 C2 同款）。
      // ⚠️ 判据不能用 `isTextblock` —— 实测 `codeBlock` / `heading` 的它都是 true，
      // 用 renderInline 会把围栏与语言名、标题标记一起吞掉；只有段落按裸文本行处理。

      it('续块为无序 / 有序列表：逐字节保真且收敛', () => {
        for (const md of [
          '文字[^1]\n\n[^1]: 首段\n\n    - x\n    - y\n',
          '文字[^1]\n\n[^1]: 首段\n\n    1. x\n    2. y\n',
        ]) {
          expect(roundTrip(md)).toBe(md);
          expect(roundTrip(roundTrip(md))).toBe(md);
        }
      });

      it('续块为围栏代码：围栏与语言名都保住', () => {
        const md = '文字[^1]\n\n[^1]: 首段\n\n    ```js\n    x\n    ```\n';
        expect(roundTrip(md)).toBe(md);
        expect(roundTrip(roundTrip(md))).toBe(md);
      });

      it('续块为引用；既有续段 / 多段 / 多脚注形态不许改坏', () => {
        for (const md of [
          '文字[^1]\n\n[^1]: 首段\n\n    > 引用\n',
          '文字[^1]\n\n[^1]: 只有一段\n',
          '文字[^1]\n\n[^1]: 首段\n\n    续段\n',
          '文字[^1]\n\n[^1]: 甲段\n\n    乙段\n\n    丙段\n',
          '甲[^1] 乙[^2]\n\n[^1]: 定义一\n\n[^2]: 定义二\n',
        ]) {
          expect(roundTrip(md), JSON.stringify(md)).toBe(md);
        }
      });
    });

    describe('Phase K: callout 内嵌 callout（Trae N5 · 2026-10-11）', () => {
      // 拦截器原来把嵌套 blockquote 直接下发给 handlers ⇒ 内层一律变普通引用、
      // marker 不剥、`[!TIP]` 退化成字面量 `\[!TIP]`（类型丢失）。
      // 修法：拦截器自递归 —— 嵌套 blockquote_open 先过一遍拦截器（它可能自己就是
      // callout），命中后整段跳到内层 blockquote_close。

      it('内层 callout 类型保住（含带标题 / 三层嵌套）', () => {
        for (const md of [
          '> [!NOTE]\n> > [!TIP]\n> > 内容\n',
          '> [!NOTE] 外层\n> > [!TIP] 内层\n> > 内容\n',
          '> [!NOTE]\n> > [!TIP]\n> > > [!WARNING]\n> > > 深\n',
        ]) {
          expect(roundTrip(md), JSON.stringify(md)).toBe(md);
          expect(roundTrip(roundTrip(md))).toBe(md);
        }
      });

      it('内层普通引用 / 外层普通引用内层 callout / 各 C1 形态不许改坏', () => {
        for (const md of [
          '> [!NOTE]\n> > 二层\n',
          '> > [!NOTE]\n> > 内容\n',
          '> [!NOTE]\n> 内容段落\n',
          '> [!NOTE]\n> - 甲\n> - 乙\n',
          '> [!NOTE]\n> ```js\n> x\n> ```\n',
          '> [!NOTE]\n> 甲\n>\n> ---\n',
          '> [!NOTE]\n> 第一段\n>\n> 第二段\n',
          '> [!NOTE] 标题\n> 正文\n',
          '> [!NOTE]+\n> 内容\n',
        ]) {
          expect(roundTrip(md), JSON.stringify(md)).toBe(md);
        }
        // 注：**普通**引用里嵌普通引用会补一个空行（blockquote 序列化器嵌套块之间的
        // 既有行为，与 callout 无关、不丢内容）⇒ 只断收敛，不断字节。
        const nested = '> 甲\n> > 乙\n';
        expect(roundTrip(roundTrip(nested))).toBe(roundTrip(nested));
      });
    });

    describe('Phase L: $$ 的独行判定必须「前后都看」（Trae 第三轮 R1 · 2026-10-11）', () => {
      // 只判「前一个兄弟是换行」会漏掉「前面是换行、但**同一行后面还有正文**」的形态
      // （`正文\n$$a$$ 续`）：那依旧是行内公式；判成块会把段落切成三段、且第二轮才稳定
      // ⇒ 首轮就改文件，且尾文的前导空格被吃（台账 §二 #50 的 R1 族）。
      // 反向校准（两半各管一半）：
      //   撤掉 `standsAloneOnLine` 的**向后**判定 ⇒ 第 1 条转红；
      //   撤掉**向前**判定 ⇒ 第 2 条的 `正文 $$a$$`（行中间、公式在行尾）转红。

      it('前有换行但同行仍有尾文 ⇒ 行内公式、段落不被切断、一次收敛', () => {
        for (const [src, want] of [
          ['正文\n$$a$$ 续\n', '正文\n$a$ 续\n'],
          ['> 正文\n> $$a$$ 续\n', '> 正文\n> $a$ 续\n'],
          ['> [!NOTE]\n> $$a$$ 续\n', '> [!NOTE]\n> $a$ 续\n'],
        ] as const) {
          const out = roundTrip(src);
          expect(out, JSON.stringify(src)).toBe(want);
          expect(roundTrip(out), `必须一次收敛：${JSON.stringify(src)}`).toBe(out);
        }
      });

      it('公式在行尾、前面还有正文 ⇒ 仍是行内公式（不能只看「后面」）', () => {
        const out = roundTrip('正文 $$a$$\n');
        expect(out).toBe('正文 $a$\n');
        expect(roundTrip(out), '必须一次收敛').toBe(out);
      });

      it('真正的独行 $$（前后都无正文）仍必须是行间公式', () => {
        for (const src of [
          '正文\n$$a$$\n',
          '$$\nE=mc^2\n$$\n',
          '- 项\n\n  $$\n  E=mc^2\n  $$\n',
        ]) {
          const out = roundTrip(src);
          expect(out, `应保持行间公式：${JSON.stringify(src)}`).toContain('$$');
          expect(roundTrip(out), `必须收敛：${JSON.stringify(src)}`).toBe(out);
        }
      });
    });
  });

  describe('Phase M: 单元格里的标题无 markdown 载体 ⇒ 降级为纯文本（2026-10-11，台账 §二 #56）', () => {
    // 单元格在 Markdown 里只能表达**行内文本**：`| # 标题b |` 重开只会得到字面量
    // `# 标题b`，且二次落盘还会多一层转义（R1≠R2）。新文档已由
    // `markdown-input.ts::canConvertHeadingInPlace` 挡住不再产生该形态；本组锁的是
    // **已存在的** doc —— 旧版本手打、或 HTML 粘贴 `<td><h1>`（实测可造，schema
    // `tableCell.content = block+` 收得下）都会留下它。
    // 反向校准：把 `cellToText` 的 heading 分支改回 `s.renderNode(child)` ⇒ 第 1 条转红。
    const schema = createTestSchema();

    function cellHeadingDoc(): PMNode {
      return schema.nodes.doc.create(null, [
        schema.nodes.table.create(null, [
          schema.nodes.tableRow.create(null, [
            schema.nodes.tableCell.create(null, [
              schema.nodes.heading.create({ level: 1 }, schema.text('标题b')),
            ]),
          ]),
        ]),
      ]);
    }

    it('单元格内 heading 落盘为纯文本：丢「是标题」、保住文字，且一次收敛', () => {
      const out1 = serializeMarkdown(cellHeadingDoc());
      expect(out1, '不该再有 ATX 标题语法').not.toContain('#');
      expect(out1, '文字一个字不少').toContain('标题b');
      const out2 = serializeMarkdown(parseMarkdown(schema, out1));
      expect(out2, '必须一次收敛（修复前 R1=`| # 标题b |`、R2 多一层 `\\#`）').toBe(out1);
    });

    it('旧文件里已存在的 `| # 标题b |` 不再被平白加反斜杠（#61 后逐字原样）', () => {
      // 修复前：`cellToText` 在子状态里渲染 ⇒ 格首被 `atBlockStart()` 判成块首 ⇒ 加一层 `\#`。
      // 而 GFM 单元格只按行内解析，`#` 本就是字面量 ⇒ 那层转义纯属落盘漂移（用户看不见）。
      const src = '| # 标题b |\n| --- |\n';
      const out1 = roundTrip(src);
      expect(out1, '文字没丢').toContain('标题b');
      expect(out1, '不该再加反斜杠').not.toContain('\\');
      // 只比**内容行**：分隔行宽度由 B5 列宽对齐决定（`| --- |` → `| ------- |`），属设计如此
      expect(out1, '内容行与磁盘原文逐字相同（消除「打开→保存即改写」）').toContain('| # 标题b |');
      expect(roundTrip(out1), '必须一次收敛').toBe(out1);
    });
  });

  describe('Phase N: 格首块标记不是「块起点」⇒ 不加反斜杠（2026-10-11，台账 §二 #61）', () => {
    // 病灶：`cellToText` 在**子状态**里渲染格内内容，子状态输出为空 ⇒ `atBlockStart()` 的
    // `prefix === ''` 分支判成「块首」⇒ 给格首的 `-` / `+` / `>` / `#` / `1.` 加反斜杠。
    // 但 GFM 单元格只按**行内**解析（markdown-it 实测：`| - 项 |` 读回来是**字面文本**、
    // 不是列表）⇒ 这层转义既无必要、又把「打开 → 保存」变成一次静默的文件改写。
    // 反向校准：删掉 `atBlockStart()` 首行的 `if (this.inTableCell) return false;`
    // ⇒ 前 5 条（格首五形态）全部转红。
    const schema = createTestSchema();

    // 格首块标记的五个形态（`escapeInline` 在块起点会转义的字符集：`^([#+\->])` 与 `^(\d+)([.)])`）
    for (const cellText of ['- 甲', '+ 乙', '> 丙', '# 丁', '1. 戊']) {
      it(`格首 \`${cellText}\`：原样保留、不加反斜杠、一次收敛`, () => {
        const src = `| ${cellText} |\n| --- |\n`;
        const out = roundTrip(src);
        // 反向校准：撤掉 inTableCell 守卫后这一条会因输出里出现 `\-` / `\>` / `\#` / `1\.` 而红
        expect(out, '格内不该出现任何反斜杠').not.toContain('\\');
        expect(out, '文字原样').toContain(cellText);
        expect(roundTrip(out), '一次收敛').toBe(out);
      });
    }

    it('边界：`*` 起头仍要转义（行内恒需，不是「块起点」规则）', () => {
      const out = roundTrip('| * 戊 |\n| --- |\n');
      expect(out, '`*` 属行内**恒需**转义，必须保留').toContain('\\*');
    });

    it('边界：格内 `|` 仍转义，否则重开时表格会被切列', () => {
      const out = roundTrip('| 甲 \\| 乙 |\n| --- |\n');
      expect(out, '`|` 必须写成 `\\|`').toContain('\\|');
      expect(roundTrip(out), '一次收敛').toBe(out);
    });

    it('边界：多行格子（行内 `<br>`）仍原样，不因换行触发块首转义', () => {
      const src = '| 甲<br>- 乙 |\n| --- |\n';
      const out = roundTrip(src);
      expect(out, '`<br>` 之后的 `-` 也不该被转义').not.toContain('\\');
      expect(roundTrip(out), '一次收敛').toBe(out);
    });

    it('对照：非格首的同一字符本就不转义（证明这条改动没有扩大或缩小范围）', () => {
      const out = roundTrip('| 甲 - 乙 |\n| --- |\n');
      expect(out).not.toContain('\\');
    });

    it('对照：普通段落里的行首 `-` 照旧转义（块语境丝毫未动）', () => {
      // 段落首的 `- 甲` 会被读成列表 ⇒ 必须转义；这条锁住「守卫只作用于表格单元格」
      const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [schema.text('- 甲')]),
      ]);
      expect(serializeMarkdown(doc), '块语境必须照旧转义').toContain('\\-');
    });
  });

  describe('Phase O: 单元格里的块级结构一律拍平为行内文本（2026-10-11，台账 §二 #60）', () => {
    // GFM 单元格只能表达**行内**内容 ⇒ 任何把块级语法写进去的写法都必然不收敛
    // （修复前逐块型 R1≠R2，见 docs/PROPOSAL-cell-fidelity.md §1.3）。
    // 处置＝拍平：保住**文字**、丢掉「它是块」（内容保真 > 排版保真）。
    // 反向校准：把 `cellToText` 改回 `s.renderNode(child)` ⇒ 本组逐条转红。
    const schema = createTestSchema();
    const P = (t: string) => schema.nodes.paragraph.create(null, t ? [schema.text(t)] : []);
    const cellDoc = (children: PMNode[]) =>
      schema.nodes.doc.create(null, [
        schema.nodes.table.create(null, [
          schema.nodes.tableRow.create(null, [schema.nodes.tableCell.create(null, children)]),
        ]),
      ]);

    const BLOCKS: Array<[string, PMNode, string, string]> = [
      ['bulletList', schema.nodes.bulletList.create(null, [schema.nodes.listItem.create(null, [P('项甲')])]), '项甲', '- 项甲'],
      ['orderedList', schema.nodes.orderedList.create(null, [schema.nodes.listItem.create(null, [P('项乙')])]), '项乙', '1. 项乙'],
      ['taskList', schema.nodes.taskList.create(null, [schema.nodes.taskItem.create(null, [P('项丙')])]), '项丙', '[ ] 项丙'],
      ['blockquote', schema.nodes.blockquote.create(null, [P('项丁')]), '项丁', '> 项丁'],
      ['codeBlock', schema.nodes.codeBlock.create({ language: 'js' }, schema.text('x=1')), 'x=1', '```'],
      ['mathBlock', schema.nodes.mathBlock.create(null, schema.text('a^2')), 'a^2', '$$'],
      ['mermaidBlock', schema.nodes.mermaidBlock.create(null, schema.text('graph TD')), 'graph TD', '```mermaid'],
    ];

    for (const [label, block, text, syntax] of BLOCKS) {
      it(`${label}：拍平成行内文本——文字不丢、块级语法不进单元格、一次收敛`, () => {
        const out1 = serializeMarkdown(cellDoc([block]));
        expect(out1, '文字一个字不少').toContain(text);
        expect(out1, `不该出现块级语法 \`${syntax}\``).not.toContain(syntax);
        const out2 = serializeMarkdown(parseMarkdown(schema, out1));
        expect(out2, '必须一次收敛（修复前逐块型 R1≠R2）').toBe(out1);
      });
    }

    it('codeBlock：语言名（`language` 属性）不进单元格正文', () => {
      // 修复前：围栏降级成行内码，语言名 `js` 被并进正文（实测 `js<br>x=1<br>`）
      const out = serializeMarkdown(cellDoc([schema.nodes.codeBlock.create({ language: 'js' }, schema.text('x=1'))]));
      expect(out, '语言名不该混进正文').not.toContain('js');
    });

    it('callout：标题存在 attrs 里 ⇒ 拍平时必须补写，否则丢字', () => {
      const callout = schema.nodes.callout.create({ calloutType: 'note', title: '标题T' }, [P('项戊')]);
      const out = serializeMarkdown(cellDoc([callout]));
      expect(out, '正文在').toContain('项戊');
      expect(out, '⚠️ attrs 里的标题也不能丢').toContain('标题T');
      expect(out, '`[!NOTE]` 标记不该进单元格').not.toContain('[!NOTE]');
      expect(roundTrip(out), '一次收敛').toBe(out);
    });

    it('多块格子：块与块之间用 `<br>` 分隔，不首尾黏连', () => {
      // 旧实现只对 paragraph 调 renderInline、块间不插分隔 ⇒ `- 甲` + `- 乙` 黏成 `- 甲- 乙`
      const out = serializeMarkdown(cellDoc([P('甲'), P('乙')]));
      expect(out, '两块之间必须有分隔').toContain('甲<br>乙');
    });
  });

  describe('Phase P: 格内换行双向对称 + 深一层不黏连（2026-10-12，台账 §二 #60/#61/#63）', () => {
    // 依据：`<br>` 是 **GFM 单元格里唯一被各家渲染器认可的换行写法**（尾随空格与反斜杠在
    // 格内普遍失效；Typora / GitHub / VS Code 预览一致）。写侧早就写 `<br>`，读侧此前是
    // **字面标签**（`html:false`）⇒ 单向约定、重开屏幕上就是一串 `<br>` 字符。
    // 本组锁三件事：读侧认回来、往返对称、深层兄弟块也补分隔。
    const schema = createTestSchema();
    const P = (t: string) => schema.nodes.paragraph.create(null, t ? [schema.text(t)] : []);
    const LI = (t: string) => schema.nodes.listItem.create(null, [P(t)]);
    const cellDoc = (children: PMNode[]) =>
      schema.nodes.doc.create(null, [
        schema.nodes.table.create(null, [
          schema.nodes.tableRow.create(null, [schema.nodes.tableCell.create(null, children)]),
        ]),
      ]);
    /** 格内文本块的节点链（用于断言「换行确实是一个 hardBreak」而不是字面标签） */
    const cellChain = (doc: PMNode): string[] => {
      const chains: string[] = [];
      doc.descendants((n) => {
        if (n.type.name === 'tableCell' || n.type.name === 'tableHeader') {
          n.forEach((c) => {
            const inner: string[] = [];
            c.forEach((x) => inner.push(x.isText ? `text(${x.text})` : x.type.name));
            chains.push(inner.join('+'));
          });
        }
        return true;
      });
      return chains;
    };

    it('读侧认 `<br>`：重开后是 hardBreak，不是字面标签', () => {
      // 反向校准：删掉 `parser.ts::addText` 里的 `inSingleLineContainer` 分支 ⇒ 本条转红
      const doc = parseMarkdown(schema, '| 甲<br>乙 |\n| --- |\n');
      expect(doc.textContent, '不该再有字面标签').not.toContain('<br>');
      expect(cellChain(doc), '格内应当是一个 hardBreak').toEqual(['text(甲)+hardBreak+text(乙)']);
    });

    it('Shift+Enter 的换行终于读得回来（doc → 文件 → doc 闭合）', () => {
      // 反向校准：同上，撤读侧分支 ⇒ 重开后变字面文本，本条转红
      const doc = cellDoc([
        schema.nodes.paragraph.create(null, [
          schema.text('第一行'),
          schema.nodes.hardBreak.create(null),
          schema.text('第二行'),
        ]),
      ]);
      const out1 = serializeMarkdown(doc);
      expect(out1, '落盘用 `<br>`（GFM 通用写法）').toContain('第一行<br>第二行');
      expect(cellChain(parseMarkdown(schema, out1)), '重开仍是换行').toEqual([
        'text(第一行)+hardBreak+text(第二行)',
      ]);
    });

    it('格内多行文本不再被加反斜杠（#61 的第二行）', () => {
      // 反向校准：把 `serializer.ts::escapeInline` 里 `if (!this.inTableCell)` 那道门控
      // 去掉 ⇒ 本条转红（`\n` 之后的行首块标记会被转义）
      const doc = cellDoc([schema.nodes.paragraph.create(null, [schema.text('a\n- 行二\n# 行三')])]);
      const out1 = serializeMarkdown(doc);
      expect(out1, '格内不该出现反斜杠').not.toContain('\\');
      expect(serializeMarkdown(parseMarkdown(schema, out1)), '一次收敛').toBe(out1);
    });

    it('深一层的兄弟块也补分隔（#60 的第二层）', () => {
      // 反向校准：把 `renderFlattenedInline` 递归里的 `join('<br>')` 去掉 ⇒ 本条转红
      const doc = cellDoc([
        schema.nodes.taskList.create(null, [
          schema.nodes.taskItem.create({ checked: true }, [P('买奶')]),
          schema.nodes.taskItem.create({ checked: false }, [P('写码')]),
        ]),
      ]);
      const out1 = serializeMarkdown(doc);
      expect(out1, '两项之间必须有分隔，不能黏成「买奶写码」').toContain('买奶<br>写码');
    });

    it('列表项内部的兄弟段落同样补分隔（第二层的另一种形状）', () => {
      const doc = cellDoc([
        schema.nodes.bulletList.create(null, [schema.nodes.listItem.create(null, [P('丙'), P('丁')])]),
      ]);
      expect(serializeMarkdown(doc), '不能在项内黏成「丙丁」').toContain('丙<br>丁');
    });

    it('对照：正文里的 `<br>` 保持字面（读侧改动只作用于单行容器）', () => {
      // 反向校准：把读侧分支的条件从 `inSingleLineContainer` 放宽成「无条件」⇒ 本条转红
      expect(roundTrip('正文<br>第二行\n')).toContain('<br>');
      expect(parseMarkdown(schema, '正文<br>第二行\n').textContent).toContain('<br>');
    });

    it('对照：非格子的普通段落里的行首块标记照旧转义（块语境丝毫未动）', () => {
      const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [schema.text('- 甲\n- 乙')]),
      ]);
      expect(serializeMarkdown(doc), '段落里的换行行首仍要转义').toContain('\\-');
    });
  });
});
