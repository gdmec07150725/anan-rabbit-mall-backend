import { BadRequestException } from '@nestjs/common';
import { DomUtils, parseDocument } from 'htmlparser2';
import sanitizeHtml from 'sanitize-html';
import { textField } from './validation';

export const uploadedImagePattern = /^\/uploads\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i;

type LegacyBlock =
  | {type:'heading' | 'text'; text:string}
  | {type:'image'; url:string; alt?:string};

export function legacyDescriptionHtml(description: string, blocks: LegacyBlock[]): string {
  const escape = (text: string) => text.replace(/[&<>"']/g, c => (
    {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c] ?? c
  ));
  const text = (source: string) => escape(source).replace(/\r\n|\r|\n/g, '<br />');
  if (!blocks.length) return description ? '<p>' + text(description) + '</p>' : '';
  return blocks.map(block => {
    if (block.type === 'image') {
      return uploadedImagePattern.test(block.url)
        ? '<img src="' + escape(block.url) + '"' + (block.alt ? ' alt="' + escape(block.alt) + '"' : '') + ' />' + (block.alt ? '<p><em>' + text(block.alt) + '</em></p>' : '')
        : '';
    }
    const tag = block.type === 'heading' ? 'h2' : 'p';
    return '<' + tag + '>' + text(block.text) + '</' + tag + '>';
  }).join('');
}

export function normaliseDescription(value: unknown) {
  const raw = textField(value, '商品详情', 60000, true);
  const html = sanitizeHtml(raw, {
    allowedTags: ['p','br','h2','h3','strong','b','em','i','u','s','del','blockquote','ul','ol','li','img'],
    allowedAttributes: {img: ['src','alt'], ol: ['start']},
    allowedSchemes: [],
    allowProtocolRelative: false,
    nestingLimit: 18,
    exclusiveFilter: frame => frame.tag === 'img' && !uploadedImagePattern.test(frame.attribs.src || ''),
    transformTags: {
      img: (_tag, attrs) => ({ tagName: 'img', attribs: { src: attrs.src || '', ...(attrs.alt ? { alt: attrs.alt.slice(0,120) } : {}) } }),
      ol: (_tag, attrs) => {
        const attribs: Record<string,string> = {};
        if (/^[1-9][0-9]{0,3}$/.test(attrs.start || '')) attribs.start = attrs.start;
        return { tagName: 'ol', attribs };
      },
    },
  }).trim();
  const doc = parseDocument(html);
  const text = DomUtils.textContent(doc).trim();
  const images = DomUtils.findAll(node => node.name === 'img', doc.children);
  if (text.length > 10000) throw new BadRequestException('商品详情正文最多 10000 字');
  if (images.length > 30) throw new BadRequestException('商品详情最多上传 30 张图片');
  const paragraphs = DomUtils.findAll(node => node.name === 'p', doc.children);
  const firstParagraph = paragraphs.map(p => DomUtils.textContent(p).trim()).find(Boolean);
  return { html: text || images.length ? html : '', summary: (firstParagraph || text).replace(/\s+/g, ' ').slice(0, 240) };
}

type Node =
  | {type: 'text'; text: string}
  | {type: 'node'; name: string; attrs?: Record<string,string>; children?: Node[]};

export function descriptionNodes(html: string): Node[] {
  function fromDOM(nodes: ReturnType<typeof parseDocument>['children']): Node[] {
    return nodes.flatMap<Node>(node => {
      if (DomUtils.isText(node)) return node.data ? [{type:'text', text:node.data}] : [];
      if (!DomUtils.isTag(node)) return [];
      if (node.name === 'img') {
        const {src, alt} = node.attribs;
        return uploadedImagePattern.test(src || '') ? [{type:'node', name:'img', attrs:{src, ...(alt ? {alt} : {})}}] : [];
      }
      const start = node.name === 'ol' ? node.attribs.start : undefined;
      return [{type:'node', name:node.name, ...(start ? {attrs:{start}} : {}), children:fromDOM(node.children)}];
    });
  }
  return fromDOM(parseDocument(html).children);
}
