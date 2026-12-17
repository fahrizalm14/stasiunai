// Light Markdown for user-written text (chat bubbles and composer preview): lists, paragraphs, fenced code,
// inline code and bold. Builds DOM nodes with textContent only, so raw text never becomes HTML.

const BULLET = /^(\s*)[-*•]\s+(.*)$/;
const NUMBER = /^(\s*)(\d+)[.)]\s+(.*)$/;
const FENCE = /^\s*```/;
const HAS_MARKDOWN = /(^|\n)\s*([-*•]|\d+[.)])\s|`|\*\*/;
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/;

/**
 * Append text with inline code and bold to a parent node.
 * @param {HTMLElement} parent @param {string} text
 */
function appendInline(parent, text) {
  for (const part of text.split(INLINE)) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      parent.append(code);
    } else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      parent.append(strong);
    } else {
      parent.append(document.createTextNode(part));
    }
  }
}

/**
 * Render user text into `target`, replacing its children. Plain text stays one text node.
 * @param {HTMLElement} target @param {string} text
 */
export function renderUserText(target, text) {
  if (!HAS_MARKDOWN.test(text)) {
    target.textContent = text;
    return;
  }
  /** @type {Node[]} */
  const blocks = [];
  /** @type {HTMLElement | null} */
  let list = null;
  let listTag = '';
  /** @type {string[]} */
  let paragraph = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = document.createElement('p');
    appendInline(p, paragraph.join('\n'));
    blocks.push(p);
    paragraph = [];
  };

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (FENCE.test(line)) {
      flushParagraph();
      list = null;
      const body = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = body.join('\n');
      pre.append(code);
      blocks.push(pre);
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = bullet ? null : NUMBER.exec(line);
    if (bullet || number) {
      flushParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (!list || listTag !== tag) {
        listTag = tag;
        list = document.createElement(tag);
        if (number && number[2] !== '1') list.setAttribute('start', number[2]);
        blocks.push(list);
      }
      const li = document.createElement('li');
      appendInline(li, bullet ? bullet[2] : /** @type {RegExpExecArray} */ (number)[3]);
      list.append(li);
      continue;
    }
    list = null;
    if (!line.trim()) flushParagraph();
    else paragraph.push(line);
  }
  flushParagraph();
  target.replaceChildren(...blocks);
}
