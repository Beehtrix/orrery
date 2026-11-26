import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export type ElementKind = 'text' | 'field' | 'button' | 'link' | 'heading';

/** One visible element of a page, with a selector that finds exactly it. */
export interface PageElement {
  tag: string;
  kind: ElementKind;
  /** What the element shows. */
  text: string;
  /** Current value of a field. */
  value?: string;
  /** Label of a field, or the text next to a value ("Full name" for the value beside it). */
  label?: string;
  /** Nearest heading above it, e.g. the section it is in. */
  context?: string;
  selector: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  capturedAt: number;
  total: number;
  truncated: boolean;
  elements: PageElement[];
}

export const MAX_SNAPSHOT_ELEMENTS = 600;

// Runs in the page (the server has no DOM types, so it is a string): describes elements and finds selectors that match only them.
const DESCRIBE_LIB = String.raw`
  const TEXT_MAX = 200;
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '...' : s);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };
  const stable = (v) => !!v && v.length < 60 && !/\d{4,}|[0-9a-f]{8}-[0-9a-f]{4}|^:r|^ember|^react-|^mui-|^radix-|^headlessui/i.test(v);
  const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch (e) { return 0; } };
  const q = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const step = (cur) => {
    let part = cur.tagName.toLowerCase();
    const parent = cur.parentElement;
    if (parent) {
      const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === cur.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
    }
    return part;
  };
  // Shortest path under the nearest ancestor with a stable id (#contact-block address > span), so it survives changes elsewhere.
  const anchored = (el) => {
    const chain = [];
    let cur = el;
    for (let i = 0; cur && cur !== document.body && i < 12; i++) {
      const parent = cur.parentElement;
      chain.unshift(step(cur));
      if (parent && parent.id && stable(parent.id) && count('#' + CSS.escape(parent.id)) === 1) {
        const anchor = '#' + CSS.escape(parent.id);
        for (let k = chain.length - 1; k >= 0; k--) {
          const tail = chain.slice(k);
          for (const sel of [anchor + ' ' + tail.join(' > '), anchor + ' > ' + chain.join(' > ')]) {
            if (count(sel) === 1 && document.querySelector(sel) === el) return sel;
          }
        }
      }
      cur = parent;
    }
    return '';
  };
  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id && stable(cur.id) && count('#' + CSS.escape(cur.id)) === 1) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      parts.unshift(step(cur));
      const sel = parts.join(' > ');
      if (count(sel) === 1) return sel;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  };
  const own = (el) => clean(Array.prototype.filter.call(el.childNodes, (n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  // The short text just before a value (dt before dd, a cell before the next cell); never a whole block.
  const prevLabel = (el) => {
    const tag = el.tagName.toLowerCase();
    if (['dt', 'th', 'label', 'legend', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) return '';
    const prev = el.previousElementSibling;
    if (!prev || prev.children.length > 0) return '';
    if (!['dt', 'th', 'label', 'strong', 'b', 'span', 'div', 'p', 'td', 'li'].includes(prev.tagName.toLowerCase())) return '';
    const t = clean(prev.innerText);
    return t && t.length <= 60 ? t : '';
  };
  const labelOf = (el) => {
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (el.placeholder) return clean(el.placeholder);
    return prevLabel(el);
  };
  const contextOf = (el) => {
    let anc = el.parentElement;
    for (let i = 0; anc && i < 8; i++, anc = anc.parentElement) {
      const hs = anc.querySelectorAll('h1,h2,h3,h4,h5,h6,legend,caption,[role=heading]');
      let found = '';
      for (const h of hs) {
        if (h === el || h.contains(el)) continue;
        if (!(h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        if (visible(h)) found = clean(h.innerText);
      }
      if (found) return clip(found, 80);
    }
    return '';
  };
  const xpathCount = (xp, expected) => {
    try {
      const r = document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      return r.snapshotLength === 1 && r.snapshotItem(0) === expected;
    } catch (e) { return false; }
  };
  const selectorFor = (el, label, isField) => {
    for (const a of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      const v = el.getAttribute(a);
      if (v && count('[' + a + '="' + q(v) + '"]') === 1) return '[' + a + '="' + q(v) + '"]';
    }
    if (el.id && stable(el.id) && count('#' + CSS.escape(el.id)) === 1) return '#' + CSS.escape(el.id);
    if (isField) {
      const name = el.getAttribute('name');
      const sel = el.tagName.toLowerCase() + '[name="' + (name ? q(name) : '') + '"]';
      if (name && stable(name) && count(sel) === 1) return sel;
      const aria = el.getAttribute('aria-label');
      if (aria && count('[aria-label="' + q(aria) + '"]') === 1) return '[aria-label="' + q(aria) + '"]';
    }
    // The value next to its label survives layout changes better than a position.
    if (!isField && label && label.length <= 60 && label.indexOf('"') < 0) {
      const xp = '//*[normalize-space(.)="' + label + '"]/following-sibling::*[1]';
      if (xpathCount(xp, el)) return 'xpath=' + xp;
    }
    return anchored(el) || cssPath(el);
  };
  const kindOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const role = el.getAttribute('role');
    const isField = tag === 'input' ? !['hidden', 'button', 'submit', 'reset', 'image'].includes(type) : tag === 'select' || tag === 'textarea';
    const isButton = tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes(type)) || role === 'button' || role === 'tab' || role === 'menuitem';
    const isLink = tag === 'a' || role === 'link';
    return { tag, type, role, isField, isButton, isLink };
  };
  // Element -> what it shows, its label and section, and a selector that finds only it.
  const describe = (el) => {
    const { tag, type, role, isField, isButton, isLink } = kindOf(el);
    let kind = 'text';
    if (isField) kind = 'field';
    else if (isButton) kind = 'button';
    else if (isLink) kind = 'link';
    else if (/^h[1-6]$/.test(tag) || role === 'heading') kind = 'heading';
    const shown = isField || isButton || isLink ? clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '') : clean(el.innerText);
    let value;
    if (isField) {
      if (tag === 'select') value = clean(Array.prototype.map.call(el.selectedOptions, (o) => o.text).join(', '));
      else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
      else if (type !== 'password') value = el.value;
    }
    const label = isField ? labelOf(el) : !isButton && !isLink ? prevLabel(el) : '';
    const cleanLabel = label && label.length <= 80 ? label : '';
    const item = { tag, kind, text: clip(isField ? '' : shown, TEXT_MAX), selector: selectorFor(el, cleanLabel, isField) };
    if (value !== undefined && value !== '') item.value = clip(value, TEXT_MAX);
    if (cleanLabel) item.label = cleanLabel;
    const ctx = contextOf(el);
    if (ctx) item.context = ctx;
    if (type === 'password') item.secret = true;
    return item;
  };
`;

// Everything is read, nothing is changed.
export const SNAPSHOT_SCRIPT = String.raw`(() => {
  const MAX = ${MAX_SNAPSHOT_ELEMENTS};
  ${DESCRIBE_LIB}
  const out = [];
  const seen = new Set();
  let total = 0;
  const all = document.body ? document.body.querySelectorAll('*') : [];
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'template', 'svg', 'path', 'head', 'option'].includes(tag)) continue;
    const { isField, isButton, isLink } = kindOf(el);
    const text = tag === 'input' || tag === 'select' || tag === 'textarea' ? '' : own(el);
    if (!isField && !isButton && !isLink && !text) continue;
    if (!visible(el)) continue;
    total++;
    if (out.length >= MAX) continue;
    const item = describe(el);
    delete item.secret;
    const key = item.selector + '|' + item.text + '|' + (item.value || '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return { url: location.href, title: document.title, total, truncated: total > out.length, elements: out };
})()`;

/** Recorded action from the page: what the person did and on which element. */
export interface RecordedEvent {
  kind: 'click' | 'fill' | 'select' | 'check' | 'uncheck' | 'press';
  el: PageElement & { secret?: boolean };
  value?: string;
  key?: string;
  url: string;
}

// Installed in every page while recording: reports clicks, typed values, selections and Enter to the recorder.
export const RECORDER_SCRIPT = String.raw`(() => {
  if (window.__daRecorder) return;
  window.__daRecorder = true;
  ${DESCRIBE_LIB}
  const send = (ev) => { try { window.__daRecord(Object.assign({ url: location.href }, ev)); } catch (e) {} };
  const textLike = (el) => {
    const { tag, type } = kindOf(el);
    return tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'file', 'range', 'color', 'hidden'].includes(type)) || el.isContentEditable;
  };
  const interactive = (el) => el.closest('a,button,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch],input,select,textarea,label,summary') || el;
  window.__daDescribeAt = (x, y) => { const el = document.elementFromPoint(x, y); return el ? describe(el) : null; };
  document.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    let el = interactive(e.target);
    if (el.tagName === 'LABEL' && el.control) return; // The click on the label reaches its field, which is recorded.
    const { tag, type } = kindOf(el);
    if (tag === 'select' || textLike(el)) return;
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) { send({ kind: el.checked ? 'check' : 'uncheck', el: describe(el) }); return; }
    send({ kind: 'click', el: describe(el) });
  }, true);
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof Element)) return;
    const { tag } = kindOf(el);
    if (tag === 'select') send({ kind: 'select', el: describe(el), value: Array.prototype.map.call(el.selectedOptions, (o) => o.text).join(', ') });
    else if (textLike(el)) send({ kind: 'fill', el: describe(el), value: el.value });
  }, true);
  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (e.key !== 'Enter' || !(el instanceof Element) || !textLike(el)) return;
    send({ kind: 'fill', el: describe(el), value: el.value });
    send({ kind: 'press', el: describe(el), key: 'Enter' });
  }, true);
})()`;

const file = (dir: string, stepId: string): string => path.join(dir, `page-${stepId}.json.gz`);

export function writePageSnapshot(dir: string, stepId: string, snapshot: PageSnapshot): void {
  writeFileSync(file(dir, stepId), gzipSync(JSON.stringify(snapshot)));
}

export function readPageSnapshot(dir: string, stepId: string): PageSnapshot | undefined {
  const f = file(dir, stepId);

  return existsSync(f) ? (JSON.parse(gunzipSync(readFileSync(f)).toString('utf8')) as PageSnapshot) : undefined;
}
