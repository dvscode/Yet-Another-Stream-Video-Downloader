// Minimal XML parser. Service workers have no DOMParser, and MPD manifests are plain,
// well-formed XML, so a small tolerant parser is enough. Namespace prefixes are dropped
// ("cenc:pssh" → "pssh", "xlink:href" → "href").
//
// Element: { name, attrs: {k: v}, children: Element[], text: string }

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return m;
      }
    }
    return ENTITIES[e.toLowerCase()];
  });
}

const local = (name) => name.slice(name.indexOf(':') + 1);

const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTR = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseXml(text) {
  const src = String(text)
    .replace(/^﻿/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '');

  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  TOKEN.lastIndex = 0;

  let m;
  while ((m = TOKEN.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) {
      top.text += m[1]; // CDATA
    } else if (m[3] !== undefined) {
      const name = local(m[3]);
      if (m[2]) {
        // closing tag: pop up to the matching element (tolerates unclosed children)
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].name === name) {
            stack.length = i;
            break;
          }
        }
      } else {
        const attrs = {};
        let a;
        ATTR.lastIndex = 0;
        while ((a = ATTR.exec(m[4]))) attrs[local(a[1])] = decodeEntities(a[2] ?? a[3]);
        const el = { name, attrs, children: [], text: '' };
        top.children.push(el);
        if (!m[5]) stack.push(el);
      }
    } else if (m[6] !== undefined) {
      top.text += decodeEntities(m[6]);
    }
  }

  const el = root.children[0];
  if (!el) throw new Error('Not an XML document');
  return el;
}

export const children = (el, name) => el.children.filter((c) => c.name === name);
export const child = (el, name) => el.children.find((c) => c.name === name);
