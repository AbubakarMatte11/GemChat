/**
 * Minimal, XSS-safe DOM construction helpers.
 *
 * `h()` never touches innerHTML: strings become text nodes and attributes are set with
 * setAttribute, so user-supplied data can be passed anywhere without escaping.
 */

const BOOLEAN_ATTRS = new Set(['hidden', 'disabled', 'checked', 'selected', 'readonly', 'inert']);

/**
 * Create an element.
 * @param {string} tag
 * @param {Record<string, unknown> | null} [attrs]
 *   - `class`: string or array (falsy entries ignored)
 *   - `on<Event>`: function → addEventListener
 *   - `text`: textContent
 *   - booleans for boolean attributes, null/undefined/false skipped
 * @param {...(Node | string | number | null | undefined | false | Array<any>)} children
 * @returns {HTMLElement}
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

/** @param {Element} el @param {Record<string, unknown> | null | undefined} attrs */
export function setAttrs(el, attrs) {
  if (!attrs) return el;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) {
      if (BOOLEAN_ATTRS.has(key)) el.removeAttribute(key);
      continue;
    }
    if (key === 'class') {
      el.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value);
    } else if (key === 'text') {
      el.textContent = String(value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), /** @type {EventListener} */ (value));
    } else if (value === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(value));
    }
  }
  return el;
}

/** Append children (strings → text nodes; arrays flattened; falsy skipped). */
export function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) append(parent, child);
    else if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(document.createTextNode(String(child)));
    } else parent.appendChild(child);
  }
  return parent;
}

/** Remove all children of a node. */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Replace all children of `node`. */
export function replaceChildren(node, ...children) {
  clear(node);
  append(node, children);
  return node;
}

/** Query a required element by data-testid inside `root`. */
export function byTestId(root, id) {
  const el = root.querySelector(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing element [data-testid="${id}"]`);
  return /** @type {HTMLElement} */ (el);
}

/** Toggle the `hidden` attribute. */
export function setHidden(el, hidden) {
  if (el.hidden !== hidden) el.hidden = hidden;
}

/** Set textContent only when it changed (avoids needless layout and screen reader churn). */
export function setText(el, text) {
  const value = String(text ?? '');
  if (el.textContent !== value) el.textContent = value;
}

export const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
