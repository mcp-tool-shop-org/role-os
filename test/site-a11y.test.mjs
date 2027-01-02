import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STARLIGHT_CSS = readFileSync(join(ROOT, 'site/src/styles/starlight-custom.css'), 'utf8');
const PAGE_404 = readFileSync(join(ROOT, 'site/src/pages/404.astro'), 'utf8');
const SITE_PKG = JSON.parse(readFileSync(join(ROOT, 'site/package.json'), 'utf8'));
const CI_YML = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const DEPENDABOT_YML = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');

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

function parseTokens(block) {
  const tokens = {};
  for (const m of block.matchAll(/(--sl-color-[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,6})/g)) {
    tokens[m[1]] = m[2];
  }
  return tokens;
}

describe('Starlight site contrast & theme tokens (bd1f0a85, 80c6ea37)', () => {
  it('scopes dark tokens and meets >= 4.5:1 AA contrast in both dark and light modes', () => {
    const darkMatch = STARLIGHT_CSS.match(/:root:not\(\[data-theme='light'\]\)\s*\{([\s\S]*?)\}/);
    assert.ok(darkMatch, 'Dark tokens must be scoped to :root:not([data-theme=\'light\'])');
    const lightMatch = STARLIGHT_CSS.match(/:root\[data-theme='light'\]\s*\{([\s\S]*?)\}/);
    assert.ok(lightMatch, 'Light tokens must be defined in :root[data-theme=\'light\']');

    const dark = parseTokens(darkMatch[1]);
    const light = parseTokens(lightMatch[1]);

    for (const fg of ['--sl-color-white', '--sl-color-gray-1', '--sl-color-gray-2', '--sl-color-gray-3', '--sl-color-accent', '--sl-color-accent-high']) {
      for (const bg of ['--sl-color-bg', '--sl-color-bg-sidebar']) {
        const ratio = contrast(dark[fg], dark[bg]);
        assert.ok(ratio >= 4.5, `dark ${fg} (${dark[fg]}) on ${bg} (${dark[bg]}) = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
      }
    }

    for (const fg of ['--sl-color-white', '--sl-color-gray-1', '--sl-color-gray-2', '--sl-color-gray-3', '--sl-color-text', '--sl-color-accent', '--sl-color-accent-high', '--sl-color-text-accent']) {
      for (const bg of ['--sl-color-bg', '--sl-color-bg-sidebar', '--sl-color-black']) {
        const ratio = contrast(light[fg], light[bg]);
        assert.ok(ratio >= 4.5, `light ${fg} (${light[fg]}) on ${bg} (${light[bg]}) = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
      }
    }
  });

  it('enforces >= 3:1 border contrast and opacity: 1 on Expressive Code copy buttons', () => {
    const darkCopy = STARLIGHT_CSS.match(/:root\s+\.expressive-code\s+\.copy\s+button\s*\{([\s\S]*?)\}/);
    assert.ok(darkCopy, 'Expected dark Expressive Code copy button rule');
    assert.match(darkCopy[1], /opacity:\s*1\b/);
    const darkBorder = darkCopy[1].match(/border:\s*1px\s+solid\s+(#[0-9a-fA-F]{3,6})/);
    assert.ok(darkBorder, 'Expected dark copy button border color');
    assert.ok(contrast(darkBorder[1], '#27272a') >= 3.0, `dark copy button border on #27272a`);

    const lightCopy = STARLIGHT_CSS.match(/:root\[data-theme='light'\]\s+\.expressive-code\s+\.copy\s+button\s*\{([\s\S]*?)\}/);
    assert.ok(lightCopy, 'Expected light Expressive Code copy button rule');
    assert.match(lightCopy[1], /opacity:\s*1\b/);
    const lightBorder = lightCopy[1].match(/border:\s*1px\s+solid\s+(#[0-9a-fA-F]{3,6})/);
    assert.ok(lightBorder, 'Expected light copy button border color');
    assert.ok(contrast(lightBorder[1], '#fafafa') >= 3.0, `light copy button border on #fafafa`);
  });

  it('uses border-edge-interactive on 404 secondary CTA', () => {
    assert.match(PAGE_404, /border-edge-interactive[\s\S]{0,160}Read the handbook/);
    assert.doesNotMatch(PAGE_404, /border-edge\b(?!-interactive|-subtle)/);
  });
});

function parseSemver(spec) {
  const m = String(spec || '').trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function semverAtLeast(actual, minimum) {
  const a = parseSemver(actual);
  const b = parseSemver(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

describe('Site dependencies & CI governance (d09f884f, 460a1518, 09fec814)', () => {
  it('semverAtLeast accepts higher minor/patch bumps and rejects downgrades', () => {
    assert.equal(semverAtLeast('^0.42.1', '0.42.1'), true);
    assert.equal(semverAtLeast('^0.42.5', '0.42.1'), true);
    assert.equal(semverAtLeast('^0.43.0', '0.42.1'), true);
    assert.equal(semverAtLeast('^1.0.0', '0.42.1'), true);
    assert.equal(semverAtLeast('^0.42.0', '0.42.1'), false);
    assert.equal(semverAtLeast('^0.41.9', '0.42.1'), false);
    assert.equal(semverAtLeast('invalid', '0.42.1'), false);
  });

  it('enforces minimum semver floors for site dependencies and security overrides without locking minors', () => {
    const minDeps = {
      '@mcptoolshop/site-theme': '2.4.1',
      astro: '7.3.3',
      '@astrojs/starlight': '0.42.1',
      tailwindcss: '4.2.0',
      '@tailwindcss/vite': '4.2.0',
    };
    for (const [pkg, minVer] of Object.entries(minDeps)) {
      const actual = SITE_PKG.dependencies[pkg];
      assert.ok(
        semverAtLeast(actual, minVer),
        `Expected ${pkg} >= ${minVer}, got ${actual}`,
      );
    }
    assert.ok(SITE_PKG.engines?.node, 'Expected engines.node in site/package.json');
    assert.ok(SITE_PKG.overrides, 'Expected targeted overrides in site/package.json');
    const minOverrides = {
      'postcss-selector-parser': '7.2.1',
      'css-what': '8.1.0',
      domutils: '4.1.2',
      'js-yaml': '4.3.3',
      semver: '7.8.6',
    };
    for (const [pkg, minVer] of Object.entries(minOverrides)) {
      const actual = SITE_PKG.overrides[pkg];
      assert.ok(
        semverAtLeast(actual, minVer),
        `Expected override ${pkg} >= ${minVer}, got ${actual}`,
      );
    }
  });

  it('tests active Node LTS versions (20, 22), isolates npm audit, and avoids doubled verify test runs (72b18f55, 85683766)', () => {
    assert.match(CI_YML, /node-version:\s*\[.*20.*,\s*22\]/);
    assert.match(CI_YML, /^\s{2}audit:/m, 'Expected isolated audit job in ci.yml');
    const testJob = CI_YML.slice(CI_YML.indexOf('  test:'), CI_YML.indexOf('  site:'));
    assert.doesNotMatch(testJob, /npm audit/, 'test job must not run blocking inline npm audit');
    assert.doesNotMatch(testJob, /npm run verify/, 'test job must not re-run full test suite via npm run verify');
    const siteJob = CI_YML.slice(CI_YML.indexOf('  site:'), CI_YML.indexOf('  audit:'));
    assert.doesNotMatch(siteJob, /npm .*audit/, 'site job must not run blocking inline npm audit');
    assert.match(CI_YML, /npm audit --audit-level=moderate/);
    assert.match(CI_YML, /npm --prefix site audit --audit-level=moderate/);
  });

  it('enables Dependabot PRs, weekly grouped minor/patch updates, and coupled ecosystem groups', () => {
    assert.doesNotMatch(DEPENDABOT_YML, /open-pull-requests-limit:\s*0\b/);
    const limits = DEPENDABOT_YML.match(/open-pull-requests-limit:\s*5\b/g) || [];
    assert.equal(limits.length, 3, 'Expected open-pull-requests-limit: 5 for all 3 ecosystems');
    const groups = DEPENDABOT_YML.match(/minor-and-patch:/g) || [];
    assert.equal(groups.length, 3, 'Expected grouped minor-and-patch updates for all 3 ecosystems');
    assert.match(DEPENDABOT_YML, /\bastro:/);
    assert.match(DEPENDABOT_YML, /\btailwindcss:/);
    assert.match(DEPENDABOT_YML, /\beslint:/);
  });
});
