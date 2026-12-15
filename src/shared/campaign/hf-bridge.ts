/**
 * Campaign Maker bridge inlined into PREVIEW compositions (after the
 * HyperFrames runtime). It lives in `shared` because main inlines it into the
 * compiled HTML (`composition-html.ts`) and the renderer validates its
 * messages (`HtmlPlayer.tsx`, the WYSIWYG editor). Pure module: the bridge
 * itself is a plain string.
 *
 * Frame → parent (`{ source: 'cm-bridge', ... }`):
 *   { type: 'layout', width, height, layers: BridgeLayerRect[] }
 *        layer rects in composition px (the L- wrapper box, untouched by
 *        motion), whether the layer is visible at the current time, and for
 *        text layers the text + computed type style + overflow. Posted after
 *        fonts settle, on load, and on request.
 *   { type: 'fonts', loaded: string[], failed: string[] }   @font-face outcome
 *   { type: 'select', layerId }        click on a layer while in edit mode
 *   { type: 'text-commit', layerId, text }   inline text edit finished
 *   { type: 'text-cancel', layerId }         inline text edit abandoned
 *
 * Parent → frame (`{ source: 'cm-parent', ... }`), accepted ONLY from
 * window.parent, every field type-checked and clamped here:
 *   { type: 'request-layout' }             (answered after two frames, so a
 *                                           runtime seek has applied first)
 *   { type: 'edit-mode', on: boolean }
 *   { type: 'preview-box', layerId, box: {x,y,w,h} | null }   transient live
 *        drag preview in frame percent; null restores the compiled box
 *   { type: 'preview-style', layerId, style: {...} | null }    transient live
 *        type preview (color / fontSize % of min side / letterSpacing em /
 *        fontWeight / textAlign / textTransform / fontFamily); null restores
 *   { type: 'clear-previews' }
 *   { type: 'edit-text', layerId }        contenteditable (plain text) on the
 *        layer's C- element: Enter commits, Shift+Enter is a new line,
 *        Escape cancels, blur commits
 *   { type: 'end-text-edit', commit: boolean }
 *
 * Seeking / pausing stays with the HyperFrames runtime (`hf-parent` control).
 */
import { z } from 'zod'

export const CM_BRIDGE_SOURCE = 'cm-bridge' as const
export const CM_PARENT_SOURCE = 'cm-parent' as const

export interface BridgeTextStyle {
  fontFamily: string
  /** px in composition space. */
  fontSize: number
  fontWeight: string
  color: string
  textAlign: string
  lineHeight: string
  letterSpacing: string
}

export interface BridgeLayerRect {
  id: string
  role: string
  kind: string
  x: number
  y: number
  w: number
  h: number
  /** Shown at the current time (runtime clip visibility). Absent in old frames. */
  visible?: boolean
  text?: string
  /** Text taller / wider than its box. */
  overflow?: boolean
  style?: BridgeTextStyle
}

export type BridgeMessage =
  | { source: typeof CM_BRIDGE_SOURCE; type: 'layout'; width: number; height: number; layers: BridgeLayerRect[] }
  | { source: typeof CM_BRIDGE_SOURCE; type: 'fonts'; loaded: string[]; failed: string[] }
  | { source: typeof CM_BRIDGE_SOURCE; type: 'select'; layerId: string }
  | { source: typeof CM_BRIDGE_SOURCE; type: 'text-commit'; layerId: string; text: string }
  | { source: typeof CM_BRIDGE_SOURCE; type: 'text-cancel'; layerId: string }

const layerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
const finite = z.number().refine(Number.isFinite)

const bridgeLayerSchema = z.object({
  id: layerIdSchema,
  role: z.string().max(32),
  kind: z.string().max(16),
  x: finite,
  y: finite,
  w: finite,
  h: finite,
  visible: z.boolean().optional(),
  text: z.string().max(4000).optional(),
  overflow: z.boolean().optional(),
  style: z
    .object({
      fontFamily: z.string().max(200),
      fontSize: finite,
      fontWeight: z.string().max(16),
      color: z.string().max(64),
      textAlign: z.string().max(16),
      lineHeight: z.string().max(16),
      letterSpacing: z.string().max(16)
    })
    .optional()
})

const bridgeMessageSchema = z.discriminatedUnion('type', [
  z.object({
    source: z.literal(CM_BRIDGE_SOURCE),
    type: z.literal('layout'),
    width: finite,
    height: finite,
    layers: z.array(bridgeLayerSchema).max(128)
  }),
  z.object({
    source: z.literal(CM_BRIDGE_SOURCE),
    type: z.literal('fonts'),
    loaded: z.array(z.string().max(200)).max(64),
    failed: z.array(z.string().max(200)).max(64)
  }),
  z.object({ source: z.literal(CM_BRIDGE_SOURCE), type: z.literal('select'), layerId: layerIdSchema }),
  z.object({
    source: z.literal(CM_BRIDGE_SOURCE),
    type: z.literal('text-commit'),
    layerId: layerIdSchema,
    text: z.string().max(2000)
  }),
  z.object({ source: z.literal(CM_BRIDGE_SOURCE), type: z.literal('text-cancel'), layerId: layerIdSchema })
])

/** Validate a frame message (the frame is untrusted content). Null when it is not a well-formed bridge message. */
export function parseBridgeMessage(raw: unknown): BridgeMessage | null {
  const parsed = bridgeMessageSchema.safeParse(raw)
  return parsed.success ? (parsed.data as BridgeMessage) : null
}

export interface PreviewStyle {
  color?: string
  fontSize?: number
  letterSpacing?: number
  fontWeight?: number
  textAlign?: 'left' | 'center' | 'right'
  textTransform?: 'none' | 'uppercase' | 'lowercase' | 'capitalize'
  fontFamily?: string
}

export type ParentMessage =
  | { source: typeof CM_PARENT_SOURCE; type: 'request-layout' }
  | { source: typeof CM_PARENT_SOURCE; type: 'edit-mode'; on: boolean }
  | { source: typeof CM_PARENT_SOURCE; type: 'preview-box'; layerId: string; box: { x: number; y: number; w: number; h: number } | null }
  | { source: typeof CM_PARENT_SOURCE; type: 'preview-style'; layerId: string; style: PreviewStyle | null }
  | { source: typeof CM_PARENT_SOURCE; type: 'clear-previews' }
  | { source: typeof CM_PARENT_SOURCE; type: 'edit-text'; layerId: string }
  | { source: typeof CM_PARENT_SOURCE; type: 'end-text-edit'; commit: boolean }

export const parentMsg = {
  requestLayout: (): ParentMessage => ({ source: CM_PARENT_SOURCE, type: 'request-layout' }),
  editMode: (on: boolean): ParentMessage => ({ source: CM_PARENT_SOURCE, type: 'edit-mode', on }),
  previewBox: (layerId: string, box: { x: number; y: number; w: number; h: number } | null): ParentMessage => ({
    source: CM_PARENT_SOURCE,
    type: 'preview-box',
    layerId,
    box
  }),
  previewStyle: (layerId: string, style: PreviewStyle | null): ParentMessage => ({
    source: CM_PARENT_SOURCE,
    type: 'preview-style',
    layerId,
    style
  }),
  clearPreviews: (): ParentMessage => ({ source: CM_PARENT_SOURCE, type: 'clear-previews' }),
  editText: (layerId: string): ParentMessage => ({ source: CM_PARENT_SOURCE, type: 'edit-text', layerId }),
  endTextEdit: (commit: boolean): ParentMessage => ({ source: CM_PARENT_SOURCE, type: 'end-text-edit', commit })
}

export const HF_BRIDGE_JS = `(function () {
  if (window.__cmBridge) return;
  window.__cmBridge = { version: 2 };
  var ID = /^[a-z][a-z0-9-]{0,47}$/;
  var COLOR = /^(#[0-9a-fA-F]{3,8}|(rgba?|hsla?)\\([0-9.,%\\s\\/-]{1,60}\\)|transparent|white|black)$/;
  var FAMILY = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
  var GENERIC = { 'sans-serif': 1, 'serif': 1, 'monospace': 1, 'system-ui': 1, 'cursive': 1 };
  var editing = null;
  var editMode = false;
  function post(msg) {
    msg.source = 'cm-bridge';
    try { window.parent.postMessage(msg, '*'); } catch (e) { /* detached */ }
  }
  function num(v, lo, hi) {
    return typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
  }
  function layerEl(id) {
    return typeof id === 'string' && ID.test(id) ? document.getElementById('L-' + id) : null;
  }
  function contentEl(id) {
    return typeof id === 'string' && ID.test(id) ? document.getElementById('C-' + id) : null;
  }
  function shown(el) {
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      var cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    }
    return true;
  }
  /** Laid-out text extends past its box (flex alignment hides top overflow from scrollHeight). */
  function overflows(c) {
    try {
      var range = document.createRange();
      range.selectNodeContents(c);
      var t = range.getBoundingClientRect();
      var b = c.getBoundingClientRect();
      if (!t.width && !t.height) return false;
      return t.top < b.top - 3 || t.bottom > b.bottom + 3 || t.left < b.left - 3 || t.right > b.right + 3;
    } catch (e) { return false; }
  }
  function layout() {
    var root = document.getElementById('root');
    if (!root) return;
    var r0 = root.getBoundingClientRect();
    var layers = [];
    var els = document.querySelectorAll('[data-layer-id]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var r = el.getBoundingClientRect();
      var id = el.getAttribute('data-layer-id');
      var kind = el.getAttribute('data-layer-kind') || '';
      var c = contentEl(id);
      var item = {
        id: id,
        role: el.getAttribute('data-layer-role') || '',
        kind: kind,
        x: r.left - r0.left, y: r.top - r0.top, w: r.width, h: r.height,
        visible: shown(el) && (!c || shown(c))
      };
      if (kind === 'text' && c) {
        var cs = getComputedStyle(c);
        item.text = c.textContent || '';
        item.overflow = overflows(c);
        item.style = {
          fontFamily: cs.fontFamily, fontSize: parseFloat(cs.fontSize) || 0, fontWeight: cs.fontWeight,
          color: cs.color, textAlign: cs.textAlign, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing
        };
      }
      layers.push(item);
    }
    post({ type: 'layout', width: r0.width, height: r0.height, layers: layers });
  }
  function layoutSoon() {
    var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    raf(function () { raf(layout); });
  }
  function fonts() {
    if (!document.fonts) return Promise.resolve();
    return document.fonts.ready.then(function () {
      var loaded = [], failed = [];
      document.fonts.forEach(function (f) {
        var name = String(f.family).replace(/^["']|["']$/g, '');
        if (f.status === 'loaded') loaded.push(name);
        else if (f.status === 'error') failed.push(name);
      });
      post({ type: 'fonts', loaded: loaded, failed: failed });
    });
  }
  function settle() { fonts().then(layout, layout); }

  function previewBox(id, box) {
    var el = layerEl(id);
    if (!el) return;
    if (box === null) {
      el.style.left = el.style.top = el.style.width = el.style.height = '';
      return;
    }
    if (!box || !num(box.x, -50, 150) || !num(box.y, -50, 150) || !num(box.w, 0.01, 200) || !num(box.h, 0.01, 200)) return;
    el.style.left = box.x + '%';
    el.style.top = box.y + '%';
    el.style.width = box.w + '%';
    el.style.height = box.h + '%';
  }
  var STYLE_KEYS = ['color', 'fontSize', 'letterSpacing', 'fontWeight', 'textAlign', 'textTransform', 'fontFamily'];
  function previewStyle(id, s) {
    var c = contentEl(id);
    if (!c) return;
    if (s === null) {
      for (var i = 0; i < STYLE_KEYS.length; i++) c.style[STYLE_KEYS[i]] = '';
      return;
    }
    if (!s || typeof s !== 'object') return;
    if (typeof s.color === 'string' && COLOR.test(s.color.trim())) c.style.color = s.color.trim();
    if (num(s.fontSize, 0.1, 60)) c.style.fontSize = s.fontSize + 'cqmin';
    if (num(s.letterSpacing, -0.5, 1)) c.style.letterSpacing = s.letterSpacing + 'em';
    if (num(s.fontWeight, 100, 900)) c.style.fontWeight = String(Math.round(s.fontWeight));
    if (s.textAlign === 'left' || s.textAlign === 'center' || s.textAlign === 'right') c.style.textAlign = s.textAlign;
    if (s.textTransform === 'none' || s.textTransform === 'uppercase' || s.textTransform === 'lowercase' || s.textTransform === 'capitalize') {
      c.style.textTransform = s.textTransform;
    }
    if (typeof s.fontFamily === 'string' && FAMILY.test(s.fontFamily)) {
      c.style.fontFamily = GENERIC[s.fontFamily] ? s.fontFamily : '"' + s.fontFamily + '", sans-serif';
    }
  }
  function clearPreviews() {
    var els = document.querySelectorAll('[data-layer-id]');
    for (var i = 0; i < els.length; i++) {
      var id = els[i].getAttribute('data-layer-id');
      previewBox(id, null);
      previewStyle(id, null);
    }
  }

  function endText(commit) {
    if (!editing) return;
    var e = editing;
    editing = null;
    e.el.removeEventListener('keydown', e.onKey, true);
    e.el.removeEventListener('blur', e.onBlur);
    e.el.removeEventListener('paste', e.onPaste);
    e.el.removeAttribute('contenteditable');
    e.el.removeAttribute('spellcheck');
    var text = plainText(e.el).replace(/\\r/g, '').replace(/\\n+$/, '');
    if (commit && text !== e.original) {
      post({ type: 'text-commit', layerId: e.id, text: text.slice(0, 2000) });
    } else {
      e.el.textContent = e.original;
      post({ type: 'text-cancel', layerId: e.id });
    }
    try { window.getSelection().removeAllRanges(); } catch (err) { /* none */ }
    layoutSoon();
  }
  /** Text with <br> / block breaks as newlines (contenteditable may add either). */
  function plainText(node) {
    var out = '';
    for (var n = node.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) out += n.data;
      else if (n.nodeName === 'BR') out += '\\n';
      else if (n.nodeType === 1) {
        var block = /^(DIV|P)$/.test(n.nodeName);
        if (block && out && out.charAt(out.length - 1) !== '\\n') out += '\\n';
        out += plainText(n);
      }
    }
    return out;
  }
  function insertPlain(text) {
    if (!document.execCommand || !document.execCommand('insertText', false, text)) {
      var sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      var range = sel.getRangeAt(0);
      range.deleteContents();
      var node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  function editText(id) {
    var c = contentEl(id);
    var l = layerEl(id);
    if (!c || !l || l.getAttribute('data-layer-kind') !== 'text') return;
    if (editing && editing.id === id) return;
    endText(true);
    var e = { id: id, el: c, original: c.textContent || '' };
    e.onKey = function (ev) {
      ev.stopPropagation();
      if (ev.key === 'Escape') { ev.preventDefault(); endText(false); }
      else if (ev.key === 'Enter' && ev.shiftKey) {
        ev.preventDefault();
        if (!document.execCommand || !document.execCommand('insertLineBreak')) insertPlain('\\n');
      }
      else if (ev.key === 'Enter') { ev.preventDefault(); endText(true); }
    };
    e.onBlur = function () { endText(true); };
    e.onPaste = function (ev) {
      ev.preventDefault();
      var t = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
      if (t) insertPlain(t.replace(/\\r\\n?/g, '\\n'));
    };
    editing = e;
    c.setAttribute('contenteditable', 'plaintext-only');
    if (c.contentEditable !== 'plaintext-only') c.setAttribute('contenteditable', 'true');
    c.setAttribute('spellcheck', 'false');
    c.addEventListener('keydown', e.onKey, true);
    c.addEventListener('blur', e.onBlur);
    c.addEventListener('paste', e.onPaste);
    try { window.focus(); } catch (err) { /* sandbox */ }
    c.focus();
    try {
      var range = document.createRange();
      range.selectNodeContents(c);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (err) { /* jsdom */ }
  }

  function setEditMode(on) {
    editMode = !!on;
    var root = document.getElementById('root');
    if (root) root.classList.toggle('cm-editing', editMode);
    if (!document.getElementById('cm-edit-style')) {
      var st = document.createElement('style');
      st.id = 'cm-edit-style';
      st.textContent = '#root.cm-editing [contenteditable]{outline:none;cursor:text;caret-color:currentColor}' +
        '#root.cm-editing [contenteditable]::selection{background:rgba(139,92,246,0.45)}';
      document.head.appendChild(st);
    }
    if (!editMode) { endText(true); clearPreviews(); }
  }

  document.addEventListener('mousedown', function (ev) {
    if (!editMode) return;
    var t = ev.target;
    var hit = t && t.closest ? t.closest('[data-layer-id]') : null;
    if (editing && hit && hit.getAttribute('data-layer-id') === editing.id) return;
    if (hit) post({ type: 'select', layerId: hit.getAttribute('data-layer-id') });
  }, true);

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'cm-parent') return;
    switch (data.type) {
      case 'request-layout': layoutSoon(); break;
      case 'edit-mode': setEditMode(data.on === true); break;
      case 'preview-box': previewBox(data.layerId, data.box); break;
      case 'preview-style': previewStyle(data.layerId, data.style); break;
      case 'clear-previews': clearPreviews(); break;
      case 'edit-text': editText(data.layerId); break;
      case 'end-text-edit': endText(data.commit === true); break;
    }
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', settle);
  else settle();
  window.addEventListener('load', settle);
})();`
