import { InfoTooltip } from '@/components/InfoTooltip';
import { categoryBadgeModel, type CategoryBadgeModel } from '@/lib/transactionEditing';
import type { WriteFailureKind } from '@/store/offline-writes';
import type { Transaction } from '@/types';

const BADGE_TONE: Record<CategoryBadgeModel['kind'], string> = {
  verified: 'border-green/40 bg-green/10 text-green',
  'low-confidence': 'border-yellow/40 bg-yellow/10 text-yellow font-mono',
  confidence: 'border-border bg-border-muted/60 text-text-muted font-mono',
};

/**
 * A row's category badge: "verified" once a person picked the category, else the model's confidence. Each explains
 * itself through a real tooltip (hover, keyboard focus, tap), not a native `title` (#204, as #208 did for the JEV chip).
 */
export function ConfidenceBadge({ tx }: { tx: Pick<Transaction, 'user_verified' | 'category_confidence'> }) {
  const badge = categoryBadgeModel(tx);
  if (!badge) return null;
  return (
    <InfoTooltip
      text={badge.tooltip}
      data-testid={badge.kind === 'verified' ? 'verified-badge' : 'confidence-badge'}
      data-kind={badge.kind}
      className={`inline-block whitespace-nowrap text-[10px] px-1.5 py-0.5 rounded border cursor-help ${BADGE_TONE[badge.kind]}`}
    >
      {badge.label}
    </InfoTooltip>
  );
}

/**
 * The badge's slot is always rendered at one width (wider than "verified", the widest badge), so the Category column
 * is the same width whether or not any row shows a badge, and rows line up at every width (#186).
 */
export function BadgeSlot({ tx }: { tx: Pick<Transaction, 'user_verified' | 'category_confidence'> }) {
  return (
    <span className="inline-flex w-16 shrink-0" data-badge-slot>
      <ConfidenceBadge tx={tx} />
    </span>
  );
}

/**
 * The line under an inline picker: "Saved" for a few seconds after its PATCH succeeded (#204), or why it did not.
 * Sighted feedback only; the tab's live region announces a save (`savedAnnouncement`), since this line mounts with
 * its text already in place and a live region is only read when its content changes.
 */
export function PickerSaveStatus({ saved, error }: { saved: boolean; error: WriteFailureKind | null }) {
  if (error === 'requires-connection') {
    return (
      <span role="alert" className="text-[10px] leading-tight text-amber-500">
        Requires connection — change not saved
      </span>
    );
  }
  if (error === 'failed') {
    return (
      <span role="alert" className="text-[10px] leading-tight text-red">
        Save failed
      </span>
    );
  }
  if (!saved) return null;
  return (
    <span data-testid="picker-saved" className="text-[10px] leading-tight text-green whitespace-nowrap">
      <span aria-hidden="true">{'✓'} </span>Saved
    </span>
  );
}
