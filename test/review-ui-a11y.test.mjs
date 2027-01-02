import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HTML = readFileSync(join(ROOT, 'tools/token-budget-dataset/review-ui/index.html'), 'utf8');

function luminance(hex) {
  let h = hex.replace('#', '').trim();
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blend(fg, bg, alpha) {
  const parse = (hex) => {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  };
  const [fr, fgC, fb] = parse(fg);
  const [br, bgC, bb] = parse(bg);
  const c = [fr, fgC, fb].map((v, i) => Math.round(v * alpha + [br, bgC, bb][i] * (1 - alpha)));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

function extractVar(name) {
  const m = HTML.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{3,6})`));
  assert.ok(m, `Expected CSS custom property ${name}`);
  return m[1];
}

describe('review-ui WCAG 2.2 contrast (731f0c68)', () => {
  it('meets >= 4.5:1 for --ink-mut on all surfaces including chosen verdict tints', () => {
    const inkMut = extractVar('--ink-mut');
    const bg = extractVar('--bg');
    const bg2 = extractVar('--bg-2');
    const panel = extractVar('--panel');
    const panel2 = extractVar('--panel-2');
    const surfaces = [
      ['--bg', bg],
      ['--bg-2', bg2],
      ['--panel', panel],
      ['--panel-2', panel2],
      ['chosen success', blend(extractVar('--success'), panel2, 0.08)],
      ['chosen starved', blend(extractVar('--starved'), panel2, 0.08)],
      ['chosen wasteful', blend(extractVar('--wasteful'), panel2, 0.08)],
      ['chosen failed', blend(extractVar('--failed'), panel2, 0.08)],
      ['chosen unknown', blend(extractVar('--unknown'), panel2, 0.10)],
    ];
    for (const [label, surface] of surfaces) {
      const ratio = contrast(inkMut, surface);
      assert.ok(ratio >= 4.5, `--ink-mut (${inkMut}) on ${label} (${surface}) = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
    }
  });

  it('meets >= 4.5:1 for .stack .seg.input .seg-in white text', () => {
    const segInput = extractVar('--seg-input');
    assert.match(HTML, /\.stack\s+\.seg\.input\s+\.seg-in\s*\{\s*color\s*:\s*#fff(?:fff)?\s*;?\s*\}/i);
    const ratio = contrast('#ffffff', segInput);
    assert.ok(ratio >= 4.5, `white on --seg-input (${segInput}) = ${ratio.toFixed(2)}:1`);
  });

  it('meets >= 3.0:1 for interactive control borders and progress bar fill', () => {
    const borderCtrl = extractVar('--border-ctrl');
    for (const [name, bg] of [
      ['--bg', extractVar('--bg')],
      ['--panel', extractVar('--panel')],
      ['--panel-2', extractVar('--panel-2')],
    ]) {
      const ratio = contrast(borderCtrl, bg);
      assert.ok(ratio >= 3.0, `--border-ctrl (${borderCtrl}) on ${name} (${bg}) = ${ratio.toFixed(2)}:1`);
    }
    for (const sel of ['.reviewer-field', '.btn', '.verdict', '.note-field', '.icon-btn']) {
      const re = new RegExp(`${sel.replace('.', '\\.')}\\s*\\{[^}]*var\\(--border-ctrl\\)`);
      assert.match(HTML, re, `${sel} must use var(--border-ctrl)`);
    }
    const progMatch = HTML.match(/\.progressbar>div\{[^}]*linear-gradient\(90deg,(#[0-9a-fA-F]{3,6})/);
    assert.ok(progMatch, 'Expected .progressbar>div linear-gradient start color');
    const progRatio = contrast(progMatch[1], '#1a2029');
    assert.ok(progRatio >= 3.0, `progress gradient start ${progMatch[1]} on #1a2029 = ${progRatio.toFixed(2)}:1`);
  });
});

describe('review-ui semantics, live regions & reflow (731f0c68)', () => {
  it('labels #note-input, uses h2/h3 hierarchy, and fixes invalid span>div in summary', () => {
    assert.match(HTML, /<label\s+class="nk"\s+for="note-input">Note<\/label>/);
    assert.doesNotMatch(HTML, /<span\s+class="nk">Note<\/span>/);
    assert.match(HTML, /<h2\s+class="card-title"[^>]*>Cost-weighted spend/);
    assert.match(HTML, /<h2\s+class="card-title">Facts<\/h2>/);
    assert.match(HTML, /<h2\s+class="card-title"[^>]*>task_text<\/h2>/);
    assert.match(HTML, /<div\s+class="dist"><h3>human_outcome distribution<\/h3>/);
    assert.doesNotMatch(HTML, /<div\s+class="dist"><h4>/);
    assert.match(HTML, /<div\s+class="db"><div\s+style="width:/);
    assert.doesNotMatch(HTML, /<span\s+class="db"><div/);
  });

  it('deduplicates competing live regions and marks #empty-skip-note role="alert"', () => {
    assert.doesNotMatch(HTML, /class="progress-wrap"[^>]*aria-live=/);
    assert.doesNotMatch(HTML, /id="record-view"[^>]*aria-live=/);
    assert.doesNotMatch(HTML, /id="toast"[^>]*role="status"/);
    assert.match(HTML, /id="empty-skip-note"\s+role="alert"><\/div>/);
    assert.match(HTML, /id="aria-live"\s+aria-live="assertive"/);
  });

  it('keeps .reviewer-field visible and allows header wrapping at narrow viewports', () => {
    const mqMatch = HTML.match(/@media\s*\(max-width:760px\)\{([\s\S]*?)\n\s*\}/);
    assert.ok(mqMatch, 'Expected @media (max-width:760px) block');
    assert.doesNotMatch(mqMatch[1], /\.reviewer-field\{[^}]*display:\s*none/);
    assert.match(mqMatch[1], /header\.topbar\{[^}]*flex-wrap:\s*wrap/);
    assert.match(mqMatch[1], /\.topbar-actions\{[^}]*flex-wrap:\s*wrap/);
  });
});

describe('review-ui keyboard, focus & dialogs (cffb007e)', () => {
  it('restores #note-input focus outline and adds .note-field:focus-within', () => {
    const noteRule = HTML.match(/\.note-field\s+input\{[^}]*\}/);
    assert.ok(noteRule, 'Expected .note-field input rule');
    assert.doesNotMatch(noteRule[0], /outline\s*:\s*none/i);
    assert.match(HTML, /\.note-field:focus-within\{/);
  });

  it('adds dialog ARIA attributes, legend close/toggle, and inert/focus trap hooks', () => {
    assert.match(HTML, /id="empty-overlay"\s+role="dialog"\s+aria-modal="true"\s+aria-labelledby="empty-title"/);
    assert.match(HTML, /<h2\s+id="empty-title">/);
    assert.match(HTML, /id="summary-overlay"[\s\S]*?role="dialog"\s+aria-labelledby="summary-title"\s+aria-modal="true"/);
    assert.match(HTML, /id="legend-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="legend"/);
    assert.match(HTML, /id="legend-close"/);
    assert.match(HTML, /id="chk-shortcuts"/);
    assert.match(HTML, /LS_SHORTCUTS/);
    assert.match(HTML, /aria-pressed="false"/);
    assert.match(HTML, /harvester guess/);
    assert.match(HTML, /setBackgroundInert/);
    assert.match(HTML, /trapTabKey/);
  });

  it('inline script parses cleanly and guards modifier keys, Enter on controls, and shortcut toggle', () => {
    const startTag = '<script>';
    const endTag = '</script>';
    const startIdx = HTML.indexOf(startTag);
    const endIdx = startIdx >= 0 ? HTML.indexOf(endTag, startIdx + startTag.length) : -1;
    assert.ok(startIdx >= 0 && endIdx > startIdx, 'Expected inline script');
    const script = HTML.slice(startIdx + startTag.length, endIdx);

    // Syntax check via vm.Script
    new vm.Script(script);

    // Key behavioral guards via direct code contract check
    assert.match(script, /if\(e\.ctrlKey\s*\|\|\s*e\.metaKey\s*\|\|\s*e\.altKey\)\s*return;/);
    assert.match(script, /e\.target\.closest\("button, a, summary, select"\)/);
    assert.match(script, /if\(!shortcutsEnabled\)\s*return;/);
  });

  it('executes inline script keydown logic with DOM stub (Ctrl+C, Enter on button, shortcut toggle)', () => {
    const startTag = '<script>';
    const endTag = '</script>';
    const startIdx = HTML.indexOf(startTag);
    const endIdx = HTML.indexOf(endTag, startIdx + startTag.length);
    const inlineScript = HTML.slice(startIdx + startTag.length, endIdx);
    const elements = new Map();
    const listeners = {};
    const store = new Map();
    const makeEl = (id, tag = 'DIV') => {
      const attrs = new Map();
      const classes = new Set();
      let _innerHTML = '';
      const el = {
        id,
        tagName: tag,
        style: {},
        dataset: {},
        value: '',
        textContent: '',
        checked: true,
        isConnected: true,
        offsetParent: {},
        get innerHTML() { return _innerHTML; },
        set innerHTML(v) { _innerHTML = v; },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (c) => classes.has(c),
          toggle: (c, force) => {
            const on = force !== undefined ? !!force : !classes.has(c);
            if (on) classes.add(c); else classes.delete(c);
            return on;
          },
        },
        addEventListener: (ev, fn) => {
          listeners[`${id}:${ev}`] = fn;
        },
        querySelectorAll: () => [],
        querySelector: () => null,
        focus: () => { doc.activeElement = el; },
        blur: () => {},
        closest: (sel) => (sel.split(',').map((s) => s.trim().toUpperCase()).includes(tag) ? el : null),
      };
      elements.set(id, el);
      return el;
    };

    const bySelector = (sel) => {
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        if (!elements.has(id)) makeEl(id);
        return elements.get(id);
      }
      if (sel === '.app') {
        if (!elements.has('__app')) makeEl('__app');
        return elements.get('__app');
      }
      if (sel === '.progressbar') {
        if (!elements.has('__pb')) makeEl('__pb');
        return elements.get('__pb');
      }
      return makeEl(sel);
    };

    const doc = {
      activeElement: null,
      documentElement: {
        style: {
          props: new Map(),
          setProperty(k, v) { this.props.set(k, String(v)); },
          getPropertyValue(k) { return this.props.get(k) || ''; },
        },
      },
      querySelector: bySelector,
      addEventListener: (ev, fn) => { listeners[`doc:${ev}`] = fn; },
    };

    makeEl('summary-overlay').setAttribute('hidden', '');
    makeEl('empty-overlay');
    makeEl('verdicts');
    makeEl('note-input', 'INPUT');
    makeEl('legend');
    makeEl('legend-toggle', 'BUTTON');
    makeEl('legend-close', 'BUTTON');
    makeEl('chk-shortcuts', 'INPUT');
    makeEl('btn-demo', 'BUTTON');
    makeEl('btn-load-2', 'BUTTON');
    makeEl('reviewer', 'INPUT');
    makeEl('file-input', 'INPUT');
    makeEl('toast');
    makeEl('aria-live');

    vm.runInNewContext(inlineScript, {
      document: doc,
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      },
      JSON, Date, Math, Number, String, Array, Object, setTimeout, clearTimeout,
      FileReader: function () {},
      Blob: function () {},
      URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
    });

    // Load demo queue (closes #empty-overlay)
    elements.get('btn-demo').onclick();
    assert.ok(elements.get('empty-overlay').hasAttribute('hidden'));

    const fireKey = (opts) => {
      let prevented = false;
      const ev = {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: makeEl('__body', 'BODY'),
        preventDefault: () => { prevented = true; },
        ...opts,
      };
      listeners['doc:keydown'](ev);
      return prevented;
    };

    // Ctrl+C / Cmd+C must NOT call preventDefault or trigger verdict
    assert.equal(fireKey({ key: 'c', ctrlKey: true }), false);
    assert.equal(fireKey({ key: 'c', metaKey: true }), false);
    assert.equal(store.get('review-ui:verdicts:v1'), undefined);

    // Enter on focused <button> must NOT be intercepted
    const btnTarget = makeEl('btn-summary', 'BUTTON');
    assert.equal(fireKey({ key: 'Enter', target: btnTarget }), false);
    assert.equal(store.get('review-ui:verdicts:v1'), undefined);

    // Disable single-key shortcuts via checkbox -> persisted & blocks 'c'/'1'/'n'/'?'
    elements.get('chk-shortcuts').checked = false;
    listeners['chk-shortcuts:change']({ target: elements.get('chk-shortcuts') });
    assert.equal(store.get('review-ui:shortcuts:v1'), '0');
    assert.equal(elements.get('legend-toggle').dataset.shortcuts, 'off');
    assert.equal(fireKey({ key: 'c' }), false);
    assert.equal(fireKey({ key: '1' }), false);
    assert.equal(fireKey({ key: 'n' }), false);
    assert.equal(fireKey({ key: '?' }), false);
    assert.equal(store.get('review-ui:verdicts:v1'), undefined);

    // Re-enable single-key shortcuts -> '?' toggles legend and Escape closes it returning focus
    elements.get('chk-shortcuts').checked = true;
    listeners['chk-shortcuts:change']({ target: elements.get('chk-shortcuts') });
    assert.equal(store.get('review-ui:shortcuts:v1'), '1');
    fireKey({ key: '?' });
    assert.equal(elements.get('legend').classList.contains('show'), true);
    assert.equal(elements.get('legend-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(fireKey({ key: 'Escape' }), true);
    assert.equal(elements.get('legend').classList.contains('show'), false);
    assert.equal(elements.get('legend-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, elements.get('legend-toggle'));

    // Completing both demo records hides verdict dock, sets --dock-h: 0px, and focuses #done-export (SC 2.4.3)
    fireKey({ key: '1' });
    fireKey({ key: '1' });
    assert.equal(elements.get('verdict-dock').style.display, 'none');
    assert.equal(doc.documentElement.style.getPropertyValue('--dock-h'), '0px');
    assert.equal(doc.activeElement, elements.get('done-export'));
  });

  it('enforces dynamic scroll-padding, dock clearance, topbar legend toggle, and >=24px close target (effeee95)', () => {
    assert.match(HTML, /--topbar-h\s*:/);
    assert.match(HTML, /--dock-h\s*:/);
    assert.match(HTML, /html\{[^}]*scroll-padding-top:calc\(var\(--topbar-h\)/);
    assert.match(HTML, /html\{[^}]*scroll-padding-bottom:calc\(var\(--dock-h\)/);
    assert.match(HTML, /main\{[^}]*calc\(var\(--dock-h\)\s*\+\s*24px\)/);
    assert.match(HTML, /class="topbar-actions"[\s\S]{0,600}id="legend-toggle"/);
    assert.doesNotMatch(HTML, /\.legend-toggle\{[^}]*bottom:\s*84px/);
    assert.match(HTML, /#legend-close\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px/);
    assert.doesNotMatch(HTML, /id="legend-close"[^>]*style="padding:2px 8px/);
    assert.match(HTML, /id="done-title"\s+tabindex="-1"/);
  });

  it('unsticks bars at 400% zoom, matches shortcuts label-in-name, announces toasts, reflows 320px modal/done bar, and fixes primary hover contrast (47dc7ba2, ce2bdccd)', () => {
    // 47dc7ba2: unstick topbar and verdict-dock on narrow/short viewports (e.g. 320x256 at 400% zoom)
    const unstickMq = HTML.match(/@media\s*\(max-width:640px\),\s*\(max-height:480px\)\{([\s\S]*?)\n\s*\}/);
    assert.ok(unstickMq, 'Expected @media (max-width:640px), (max-height:480px) unstick rule');
    assert.match(unstickMq[1], /header\.topbar\{[^}]*position:\s*static/);
    assert.match(unstickMq[1], /\.verdict-dock\{[^}]*position:\s*static/);

    // ce2bdccd: hovered .btn.primary meets >= 4.5:1 contrast with white text
    const hoverMatch = HTML.match(/\.btn\.primary:hover\{[^}]*background:(#[0-9a-fA-F]{3,6})/);
    assert.ok(hoverMatch, 'Expected .btn.primary:hover hex background');
    const hoverRatio = contrast('#ffffff', hoverMatch[1]);
    assert.ok(hoverRatio >= 4.5, `.btn.primary:hover white on ${hoverMatch[1]} = ${hoverRatio.toFixed(2)}:1 (< 4.5:1)`);

    // ce2bdccd: shortcuts button aria-label includes visible "Keys" text (WCAG 2.5.3)
    assert.match(HTML, /id="legend-toggle"[^>]*aria-label="Keys\b/);
    assert.match(HTML, /tgl\.setAttribute\("aria-label",\s*label\s*\+\s*" — keyboard shortcuts/);

    // ce2bdccd: 320px modal stat grid & wrapping completion bar (WCAG 1.4.10)
    assert.match(HTML, /\.sum-row\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
    assert.match(HTML, /@media\s*\(max-width:480px\)\{[\s\S]*?\.sum-row\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
    assert.match(HTML, /class="all-done-actions"[^>]*flex-wrap:wrap/);

    // ce2bdccd: toast() forwards queue-boundary & export notices into #aria-live
    assert.match(HTML, /function toast\(msg,\s*opts\)\{[\s\S]*?if\(!\(opts && opts\.silent\)\)\{\s*announce\(msg\);\s*\}/);
  });
});
