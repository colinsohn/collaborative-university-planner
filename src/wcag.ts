export type RgbColor = { r: number; g: number; b: number };

export interface ContrastCheckResult {
  name: string;
  foreground: string;
  background: string;
  ratio: number;
  minRequired: number;
  passed: boolean;
}

export interface CssAccessibilityAudit {
  passed: boolean;
  contrastChecks: ContrastCheckResult[];
  hasFocusVisibleRule: boolean;
  hasReducedMotionRule: boolean;
  hasSkipLinkFocusRule: boolean;
}

export interface DomAccessibilityViolation {
  rule: string;
  detail: string;
}

export interface DomAccessibilityAudit {
  view: string;
  passed: boolean;
  checkedControls: number;
  checkedInputs: number;
  checkedButtons: number;
  hasSingleH1: boolean;
  hasMainLandmark: boolean;
  hasHeaderLandmark: boolean;
  hasLiveStatusRegion: boolean;
  violations: DomAccessibilityViolation[];
}

export function parseHexColor(hex: string): RgbColor {
  const normalized = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const full =
    normalized.length === 3
      ? normalized
          .split('')
          .map((c) => c + c)
          .join('')
      : normalized;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

function linearizeChannel(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 relative luminance formula (sRGB). */
export function relativeLuminance(rgb: RgbColor): number {
  return (
    0.2126 * linearizeChannel(rgb.r) +
    0.7152 * linearizeChannel(rgb.g) +
    0.0722 * linearizeChannel(rgb.b)
  );
}

/** WCAG 2.1 contrast ratio: (L1 + 0.05) / (L2 + 0.05) in [1, 21]. */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(parseHexColor(fgHex));
  const l2 = relativeLuminance(parseHexColor(bgHex));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

export function extractCssCustomProperties(cssText: string): Map<string, string> {
  const vars = new Map<string, string>();
  const re = /(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssText)) !== null) {
    vars.set(match[1], match[2].trim());
  }
  return vars;
}

export function auditCssContrast(cssText: string): CssAccessibilityAudit {
  const vars = extractCssCustomProperties(cssText);
  const resolveColor = (tokenOrHex: string): string => {
    if (tokenOrHex.startsWith('--')) {
      const value = vars.get(tokenOrHex);
      if (!value) {
        throw new Error(`Missing CSS custom property ${tokenOrHex}`);
      }
      return value;
    }
    return tokenOrHex;
  };

  const pairs: Array<{ name: string; fg: string; bg: string; minRequired: number }> = [
    { name: 'Primary text on page background', fg: '--text-primary', bg: '--bg-page', minRequired: 4.5 },
    { name: 'Primary text on surface', fg: '--text-primary', bg: '--bg-surface', minRequired: 4.5 },
    { name: 'Secondary text on surface', fg: '--text-secondary', bg: '--bg-surface', minRequired: 4.5 },
    { name: 'Secondary text on subtle surface', fg: '--text-secondary', bg: '--bg-subtle', minRequired: 4.5 },
    { name: 'White text on primary accent button', fg: '#ffffff', bg: '--accent', minRequired: 4.5 },
    { name: 'White text on primary accent hover', fg: '#ffffff', bg: '--accent-hover', minRequired: 4.5 },
    { name: 'White text on danger button', fg: '#ffffff', bg: '--danger', minRequired: 4.5 },
    { name: 'Danger alert text on danger background', fg: '--danger', bg: '--danger-bg', minRequired: 4.5 },
    { name: 'Warning text on warning background', fg: '--warn', bg: '--warn-bg', minRequired: 4.5 },
    { name: 'OK badge text on OK background', fg: '--ok', bg: '--ok-bg', minRequired: 4.5 },
    { name: 'Session chip text on accent soft bg', fg: '#1e3a8a', bg: '--bg-accent-soft', minRequired: 4.5 },
    { name: 'Status banner text on status bg', fg: '#1e3a8a', bg: '#eff6ff', minRequired: 4.5 },
    { name: 'Focus ring on surface (non-text 3:1)', fg: '--focus-ring', bg: '--bg-surface', minRequired: 3.0 },
    { name: 'Strong input border on surface (non-text 3:1)', fg: '--border-strong', bg: '--bg-surface', minRequired: 3.0 },
  ];

  const contrastChecks: ContrastCheckResult[] = pairs.map((p) => {
    const fg = resolveColor(p.fg);
    const bg = resolveColor(p.bg);
    const ratio = contrastRatio(fg, bg);
    return {
      name: p.name,
      foreground: fg,
      background: bg,
      ratio,
      minRequired: p.minRequired,
      passed: ratio >= p.minRequired,
    };
  });

  const hasFocusVisibleRule = /:focus-visible\s*\{[^}]*outline\s*:/s.test(cssText);
  const hasReducedMotionRule = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/s.test(cssText);
  const hasSkipLinkFocusRule = /\.skip-link:focus\s*\{/s.test(cssText);

  const passed =
    contrastChecks.every((c) => c.passed) &&
    hasFocusVisibleRule &&
    hasReducedMotionRule &&
    hasSkipLinkFocusRule;

  return {
    passed,
    contrastChecks,
    hasFocusVisibleRule,
    hasReducedMotionRule,
    hasSkipLinkFocusRule,
  };
}

/**
 * Audits a rendered DOM document (browser or Happy DOM) against structural WCAG 2.1 AA rules:
 * landmarks, single H1, explicit form control labels, accessible button names, live region,
 * and modal dialog / calendar grid semantics when present.
 */
export function auditDomAccessibility(doc: Document, view: string): DomAccessibilityAudit {
  const violations: DomAccessibilityViolation[] = [];

  const h1Count = doc.querySelectorAll('h1').length;
  const hasSingleH1 = h1Count === 1;
  if (!hasSingleH1) {
    violations.push({ rule: 'wcag-1.3.1-heading', detail: `Expected 1 <h1>, found ${h1Count}` });
  }

  const hasMainLandmark = doc.querySelector('main#main-content') !== null;
  if (!hasMainLandmark) {
    violations.push({ rule: 'wcag-2.4.1-main-landmark', detail: 'Missing <main id="main-content">' });
  }

  const hasHeaderLandmark = doc.querySelector('header') !== null;
  if (!hasHeaderLandmark) {
    violations.push({ rule: 'wcag-1.3.1-header-landmark', detail: 'Missing <header> landmark' });
  }

  const liveRegion = doc.querySelector('[role="status"][aria-live="polite"]');
  const hasLiveStatusRegion = liveRegion !== null;
  if (!hasLiveStatusRegion) {
    violations.push({
      rule: 'wcag-4.1.3-status-messages',
      detail: 'Missing role="status" aria-live="polite" region',
    });
  }

  const inputs = [...doc.querySelectorAll('input, select, textarea')];
  for (const el of inputs) {
    const id = el.getAttribute('id');
    const ariaLabel = el.getAttribute('aria-label')?.trim();
    const ariaLabelledBy = el.getAttribute('aria-labelledby')?.trim();
    const explicitLabel = id ? doc.querySelector(`label[for="${id}"]`) : null;
    const wrappingLabel = el.closest('label');
    if (!ariaLabel && !ariaLabelledBy && !explicitLabel && !wrappingLabel) {
      violations.push({
        rule: 'wcag-3.3.2-label',
        detail: `Form control <${el.tagName.toLowerCase()}> missing accessible label`,
      });
    }
  }

  const buttons = [...doc.querySelectorAll('button')];
  for (const btn of buttons) {
    const text = btn.textContent?.trim() ?? '';
    const ariaLabel = btn.getAttribute('aria-label')?.trim() ?? '';
    const ariaLabelledBy = btn.getAttribute('aria-labelledby')?.trim() ?? '';
    if (!text && !ariaLabel && !ariaLabelledBy) {
      violations.push({
        rule: 'wcag-4.1.2-button-name',
        detail: 'Button element has no accessible name',
      });
    }
  }

  // Verify WAI-ARIA dialog semantics if any modal dialog is open.
  const dialogs = [...doc.querySelectorAll('[role="dialog"]')];
  for (const dlg of dialogs) {
    if (dlg.getAttribute('aria-modal') !== 'true') {
      violations.push({
        rule: 'wcag-aria-dialog',
        detail: 'Dialog missing aria-modal="true"',
      });
    }
    const labelledBy = dlg.getAttribute('aria-labelledby');
    if (!labelledBy || !doc.getElementById(labelledBy)) {
      violations.push({
        rule: 'wcag-aria-dialog-label',
        detail: 'Dialog missing valid aria-labelledby target',
      });
    }
  }

  // Verify weekly calendar grid roving tabindex if grid is rendered.
  const grid = doc.querySelector('[role="grid"]');
  if (grid) {
    const gridCells = [...grid.querySelectorAll('[role="gridcell"]')];
    const focusableCells = gridCells.filter((c) => c.getAttribute('tabindex') === '0');
    if (gridCells.length === 0 || focusableCells.length !== 1) {
      violations.push({
        rule: 'wcag-2.1.1-roving-tabindex',
        detail: `Expected exactly 1 tabindex="0" gridcell, found ${focusableCells.length} of ${gridCells.length}`,
      });
    }
  }

  return {
    view,
    passed: violations.length === 0,
    checkedControls: inputs.length + buttons.length,
    checkedInputs: inputs.length,
    checkedButtons: buttons.length,
    hasSingleH1,
    hasMainLandmark,
    hasHeaderLandmark,
    hasLiveStatusRegion,
    violations,
  };
}
