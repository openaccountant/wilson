import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  categoryBadgeModel,
  isSavedCell,
  savedAnnouncement,
  SAVED_NOTICE_MS,
  VERIFIED_BADGE_TOOLTIP,
  type SavedCell,
} from '../dashboard/ui/src/lib/transactionEditing.js';

/**
 * #204: after an inline category (account, entity) change the cell says "Saved" and a live region announces it,
 * and the "verified" badge explains itself through a real tooltip instead of a native title.
 */

// The components use the UI's '@/' alias and the UI's own React copy, neither of which the root tsconfig
// resolves; load them untyped through a computed path (as dashboard-info-tooltip.test.ts does).
const ui = '../dashboard/ui/';
const { createElement } = await import(ui + 'node_modules/react/index.js');
const { renderToStaticMarkup } = await import(ui + 'node_modules/react-dom/server.js');
const { BadgeSlot, ConfidenceBadge, PickerSaveStatus } = await import(ui + 'src/components/TransactionCellStatus.tsx');

const render = (component: unknown, props: Record<string, unknown>): string => renderToStaticMarkup(createElement(component, props));
const tabSource = readFileSync(new URL('../dashboard/ui/src/tabs/TransactionsTab.tsx', import.meta.url), 'utf8');

describe('saved cell (#204)', () => {
  const saved: SavedCell = { txId: 7, field: 'Category', choice: 'Groceries' };

  test('marks only the cell that saved', () => {
    expect(isSavedCell(saved, 7, 'Category')).toBe(true);
    expect(isSavedCell(saved, 7, 'Account')).toBe(false);
    expect(isSavedCell(saved, 8, 'Category')).toBe(false);
    expect(isSavedCell(null, 7, 'Category')).toBe(false);
  });

  test('the announcement names the field and the choice, and is empty when nothing was saved', () => {
    expect(savedAnnouncement(saved)).toBe('Category saved: Groceries');
    expect(savedAnnouncement({ txId: 7, field: 'Account', choice: '' })).toBe('Account saved');
    expect(savedAnnouncement(null)).toBe('');
    // Two saves in a row must change the live region's text, or the second is not read out.
    expect(savedAnnouncement({ ...saved, choice: 'Dining' })).not.toBe(savedAnnouncement(saved));
  });

  test('the notice stays long enough to read', () => {
    expect(SAVED_NOTICE_MS).toBeGreaterThanOrEqual(3000);
  });
});

describe('PickerSaveStatus (#204)', () => {
  test('says Saved once the edit saved, and nothing before', () => {
    const html = render(PickerSaveStatus, { saved: true, error: null });
    expect(html).toContain('data-testid="picker-saved"');
    expect(html).toContain('Saved');
    // The tick is decoration; the word carries the state.
    expect(html).toMatch(/aria-hidden="true">✓ <\/span>Saved/);
    expect(render(PickerSaveStatus, { saved: false, error: null })).toBe('');
  });

  test('a failed save never reads as saved', () => {
    for (const [error, text] of [['failed', 'Save failed'], ['requires-connection', 'change not saved']] as const) {
      const html = render(PickerSaveStatus, { saved: true, error });
      expect(html).toContain(text);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain('picker-saved');
    }
  });
});

describe('category badge (#204)', () => {
  test('verified wins over a confidence and says why the category sticks', () => {
    expect(categoryBadgeModel({ user_verified: 1, category_confidence: 0.4 })).toEqual({
      kind: 'verified',
      label: 'verified',
      tooltip: VERIFIED_BADGE_TOOLTIP,
    });
    expect(VERIFIED_BADGE_TOOLTIP).toContain('You picked this category');
  });

  test('an unverified row shows the model confidence, flagged below the review threshold', () => {
    expect(categoryBadgeModel({ user_verified: 0, category_confidence: 0.69 })).toMatchObject({ kind: 'low-confidence', label: '69%' });
    expect(categoryBadgeModel({ user_verified: 0, category_confidence: 0.7 })).toMatchObject({ kind: 'confidence', label: '70%' });
    expect(categoryBadgeModel({ user_verified: 0, category_confidence: null })).toBeNull();
  });

  test('the verified badge is a focusable trigger described by a real tooltip, with no native title', () => {
    const html = render(ConfidenceBadge, { tx: { user_verified: 1, category_confidence: null } });
    expect(html).not.toMatch(/\stitle=/);
    expect(html).toContain('data-testid="verified-badge"');
    expect(html).toContain('tabindex="0"');
    const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toMatch(new RegExp(`<span id="${describedBy}"[^>]*role="tooltip"[^>]*>You picked this category, so automatic categorization won’t change it\\.</span>`));
    // Closed until hovered, focused or tapped.
    expect(html).toMatch(/role="tooltip"[^>]*hidden|hidden=""[^>]*role="tooltip"/);
  });

  test('confidence badges get the same tooltip treatment; a row with neither renders an empty slot', () => {
    const low = render(ConfidenceBadge, { tx: { user_verified: 0, category_confidence: 0.42 } });
    expect(low).toContain('data-kind="low-confidence"');
    expect(low).toContain('42%');
    expect(low).toContain('role="tooltip"');
    expect(low).not.toMatch(/\stitle=/);
    expect(render(ConfidenceBadge, { tx: { user_verified: 0, category_confidence: null } })).toBe('');
    // The slot keeps its width with no badge, so the column does not shift (#186).
    expect(render(BadgeSlot, { tx: { user_verified: 0, category_confidence: null } })).toBe('<span class="inline-flex w-16 shrink-0" data-badge-slot="true"></span>');
  });
});

describe('TransactionsTab wiring (#204)', () => {
  test('every inline picker reports its save and is told when it saved', () => {
    expect(tabSource).toContain("onSaved({ txId, field: label, choice })");
    for (const field of ['Category', 'Account', 'Entity']) {
      expect(tabSource).toContain(`saved={isSavedCell(savedCell, tx.id, '${field}')}`);
    }
    expect(tabSource).toContain('<PickerSaveStatus saved={saved && !saving} error={saveError} />');
  });

  test('the announcement lives in one polite live region outside the table a save refetches', () => {
    const region = tabSource.indexOf('<div role="status" aria-live="polite" className="sr-only" data-testid="row-saved-status">');
    expect(region).toBeGreaterThan(-1);
    expect(tabSource.slice(region, region + 200)).toContain('{savedAnnouncement(savedCell)}');
    // Before the loading placeholder that replaces the table, and not inside a conditional of its own.
    expect(region).toBeLessThan(tabSource.indexOf('{loading && ('));
    expect(tabSource.slice(region - 120, region)).not.toMatch(/&&\s*\(\s*$/);
  });

  test('the notice clears itself, and no native title explains a badge', () => {
    expect(tabSource).toMatch(/setTimeout\(\(\) => setSavedCell\(\(cur\) => \(cur === savedCell \? null : cur\)\), SAVED_NOTICE_MS\)/);
    expect(tabSource).not.toContain('title="Verified by you"');
    expect(tabSource).not.toMatch(/Model confidence/);
  });

  test('the picker has a resting border, so it reads as a control', () => {
    const select = tabSource.slice(tabSource.indexOf('aria-label={label}'), tabSource.indexOf('aria-label={label}') + 700);
    expect(select).toContain('border border-border ');
    expect(select).not.toContain('border-transparent');
  });
});
