import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HTML = readFileSync(join(ROOT, 'dossier/dossier.html'), 'utf8');
const BUILD_SCRIPT = readFileSync(join(ROOT, 'dossier/build-gallery.mjs'), 'utf8');
const DATA_JS = readFileSync(join(ROOT, 'dossier/data.js'), 'utf8');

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

function loadDataJs() {
  const win = {};
  vm.runInNewContext(DATA_JS, { window: win });
  return win;
}

describe('Crew Dossier PALETTE_LIGHT & tokens (e6556718)', () => {
  it('defines PALETTE_LIGHT with all 11 crew colors meeting AA text & 3:1 pip contrast', () => {
    const data = loadDataJs();
    assert.ok(data.PALETTE && typeof data.PALETTE === 'object');
    assert.ok(data.PALETTE_LIGHT && typeof data.PALETTE_LIGHT === 'object');
    const darkKeys = Object.keys(data.PALETTE).sort();
    const lightKeys = Object.keys(data.PALETTE_LIGHT).sort();
    assert.equal(darkKeys.length, 11);
    assert.deepEqual(lightKeys, darkKeys);
    assert.match(BUILD_SCRIPT, /PALETTE_LIGHT/);

    for (const [crew, hex] of Object.entries(data.PALETTE_LIGHT)) {
      for (const bg of ['#fcfcfd', '#f8fbff', '#e6ecf3', '#ffffff']) {
        const ratio = contrast(hex, bg);
        assert.ok(ratio >= 4.5, `PALETTE_LIGHT.${crew} (${hex}) on ${bg} = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
      }
      assert.ok(contrast(hex, '#fcfcfd') >= 3.0, `pip contrast for ${crew}`);
    }
  });

  it('darkens light --andon, --cyan and strengthens --hair-strong borders >= 3:1', () => {
    const lightBlock = HTML.match(/\[data-theme="light"\]\{([\s\S]*?)\}/);
    assert.ok(lightBlock, 'Expected [data-theme="light"] CSS block');
    const lightCSS = lightBlock[1];
    const get = (src, name) => {
      const m = src.match(new RegExp(`${name}\\s*:\\s*([^;]+)`));
      assert.ok(m, `Missing token ${name}`);
      return m[1].trim();
    };
    const lightAndon = get(lightCSS, '--andon');
    const lightCyan = get(lightCSS, '--cyan');
    const lightInkFaint = get(lightCSS, '--ink-faint');
    for (const bg of ['#fcfcfd', '#f8fbff']) {
      assert.ok(contrast(lightAndon, bg) >= 4.5, `light --andon ${lightAndon} on ${bg}`);
      assert.ok(contrast(lightCyan, bg) >= 4.5, `light --cyan ${lightCyan} on ${bg}`);
      assert.ok(contrast(lightInkFaint, bg) >= 4.5, `light --ink-faint ${lightInkFaint} on ${bg}`);
    }

    // Borders >= 3:1 in both themes
    const lightHairAlpha = parseFloat(get(lightCSS, '--hair-strong').match(/,\s*([\d.]+)\)/)[1]);
    for (const bg of ['#fcfcfd', '#f8fbff', '#e6ecf3']) {
      const eff = blend('#0f1b2d', bg, lightHairAlpha);
      assert.ok(contrast(eff, bg) >= 3.0, `light --hair-strong (${eff}) on ${bg} = ${contrast(eff, bg).toFixed(2)}:1`);
    }

    const darkBlock = HTML.match(/:root\{([\s\S]*?)\}/);
    assert.ok(darkBlock, 'Expected :root CSS block');
    const darkHairAlpha = parseFloat(get(darkBlock[1], '--hair-strong').match(/,\s*([\d.]+)\)/)[1]);
    for (const bg of ['#111e32', '#0c1626', '#0a1422']) {
      const eff = blend('#96b4dc', bg, darkHairAlpha);
      assert.ok(contrast(eff, bg) >= 3.0, `dark --hair-strong (${eff}) on ${bg} = ${contrast(eff, bg).toFixed(2)}:1`);
    }

    assert.doesNotMatch(HTML, /opacity:\.55.*band unmeasured/);
    assert.match(HTML, /--crew-active:var\(--crew-dark/);
    assert.match(HTML, /--crew-active:var\(--crew-light/);
  });
});

describe('Crew Dossier landmarks, headings, focus & ARIA (e6556718)', () => {
  it('replaces layout divs with header/main/footer and adds skip link before header', () => {
    const skipIdx = HTML.indexOf('class="skip-link"');
    const headerIdx = HTML.indexOf('<header class="classbar">');
    assert.ok(skipIdx >= 0 && skipIdx < headerIdx, 'skip-link must precede <header>');
    assert.match(HTML, /<main id="app" tabindex="-1"><\/main>/);
    assert.match(HTML, /<footer class="foot">/);
    assert.doesNotMatch(HTML, /<div class="classbar">/);
    assert.doesNotMatch(HTML, /<div id="app">/);
  });

  it('uses proper h1/h2/h3 headings and ARIA attributes', () => {
    assert.match(HTML, /<h1 class="gallery-title">/);
    assert.match(HTML, /<h2 class="crew-h">/);
    assert.match(HTML, /<h1 class="role-name" id="detail-heading" tabindex="-1">/);
    assert.match(HTML, /<h2 class="section-h">/);
    assert.match(HTML, /<h3 class="mh">/);
    assert.match(HTML, /id="themeBtn"[^>]*aria-pressed="false"[^>]*aria-label="Switch to light theme"/);
    assert.match(HTML, /class="pips" role="img" aria-label="Grade /);
    assert.match(HTML, /class="radar"[^>]*role="img" aria-label="[^>]*><title>/);
    assert.match(HTML, /<span class="mark" aria-hidden="true"><\/span>/);
    assert.match(HTML, /<span class="mi" aria-hidden="true">◆<\/span>/);
    assert.match(HTML, /<span class="g" aria-hidden="true">▲<\/span>/);
  });

  it('executes gallery/detail/theme script cleanly and restores focus on return', () => {
    const startTag = '<script>';
    const endTag = '</script>';
    const startIdx = HTML.lastIndexOf(startTag);
    const endIdx = startIdx >= 0 ? HTML.indexOf(endTag, startIdx + startTag.length) : -1;
    assert.ok(startIdx >= 0 && endIdx > startIdx, 'Expected inline script');
    const script = HTML.slice(startIdx + startTag.length, endIdx);
    new vm.Script(script);

    const data = loadDataJs();
    let focused = null;
    const themeAttrs = new Map([['aria-pressed', 'false'], ['aria-label', 'Switch to light theme']]);
    const docAttrs = new Map([['data-theme', 'dark']]);
    let themeClick = null;
    const themeBtn = {
      addEventListener: (ev, fn) => { if (ev === 'click') themeClick = fn; },
      setAttribute: (k, v) => themeAttrs.set(k, String(v)),
      getAttribute: (k) => themeAttrs.get(k) ?? null,
      focus: () => { focused = 'themeBtn'; },
    };
    const app = {
      innerHTML: '',
      querySelector: (sel) => {
        if (sel.includes('data-role-id="judge"')) {
          return { focus: () => { focused = 'tile:judge'; } };
        }
        return null;
      },
    };
    const doc = {
      documentElement: {
        getAttribute: (k) => docAttrs.get(k) ?? null,
        setAttribute: (k, v) => docAttrs.set(k, String(v)),
      },
      getElementById: (id) => {
        if (id === 'app') return app;
        if (id === 'themeBtn') return themeBtn;
        if (id === 'detail-heading') return { focus: () => { focused = 'detail-heading'; } };
        return null;
      },
    };
    const win = {
      ROSTER: data.ROSTER,
      DOSSIERS: data.DOSSIERS,
      INJECTED: data.INJECTED,
      HOUSE: data.HOUSE,
      PALETTE: data.PALETTE,
      PALETTE_LIGHT: data.PALETTE_LIGHT,
      scrollTo: () => {},
    };

    vm.runInNewContext(script, { window: win, document: doc, console });
    assert.match(app.innerHTML, /<h1 class="gallery-title">Crew Dossier<\/h1>/);
    assert.match(app.innerHTML, /role="img" aria-label="Grade L5"/);
    assert.match(app.innerHTML, /--crew-light:#6d39a3/);

    win.showDetail('judge');
    assert.equal(focused, 'detail-heading');
    assert.match(app.innerHTML, /role="img" aria-label="Aptitude radar for Judge:/);
    assert.match(app.innerHTML, /<title>Aptitude radar for Judge:/);

    win.renderGallery(true);
    assert.equal(focused, 'tile:judge');

    themeClick();
    assert.equal(docAttrs.get('data-theme'), 'light');
    assert.equal(themeAttrs.get('aria-pressed'), 'true');
    assert.equal(themeAttrs.get('aria-label'), 'Switch to dark theme');
    assert.equal(focused, 'themeBtn');
  });

  it('scales radar chart responsively, wraps/stacks gauges, and adds sticky header scroll offsets (b76de64d)', () => {
    assert.match(HTML, /\.radar\{[^}]*width:100%;[^}]*max-width:300px;[^}]*height:auto;[^}]*aspect-ratio:1\/1/);
    assert.match(HTML, /viewBox="0 0 \$\{W\} \$\{H\}"/);
    assert.match(HTML, /\.gauges\{[^}]*flex-wrap:wrap/);
    assert.match(HTML, /\.gauge\{[^}]*min-width:0/);
    assert.match(HTML, /@media\s*\(max-width:680px\)\{[^\n]*\.gauges\{flex-direction:column\}/);
    assert.match(HTML, /html\{scroll-padding-top:64px\}/);
    assert.match(HTML, /#app,#detail-heading\{scroll-margin-top:64px\}/);
    assert.match(HTML, /\.tile\{[^}]*scroll-margin-top:64px/);
    assert.match(HTML, /\.back-btn\{[^}]*scroll-margin-top:64px/);
  });

  it('meets >= 4.5:1 AA contrast for .portrait .gstamp over pure white worst-case portrait background (e5bb3411)', () => {
    const gstampRule = HTML.match(/\.portrait\s+\.gstamp\{([^}]*)\}/);
    assert.ok(gstampRule, 'Expected .portrait .gstamp CSS rule');
    const bgRgba = gstampRule[1].match(/background\s*:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/);
    assert.ok(bgRgba, 'Expected rgba background on .portrait .gstamp');
    const hex = '#' + [bgRgba[1], bgRgba[2], bgRgba[3]]
      .map((n) => Number(n).toString(16).padStart(2, '0'))
      .join('');
    const alpha = parseFloat(bgRgba[4]);
    const effOnWhite = blend(hex, '#ffffff', alpha);
    const ratio = contrast('#ffffff', effOnWhite);
    assert.ok(
      ratio >= 4.5,
      `.gstamp white on rgba(${bgRgba[1]},${bgRgba[2]},${bgRgba[3]},${alpha}) over #ffffff (${effOnWhite}) = ${ratio.toFixed(2)}:1 (< 4.5:1)`,
    );
  });
});
