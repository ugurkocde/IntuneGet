'use client';

import { CheckSquare, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BATCH_COMPLETED } from '@/lib/msp/webhook-events';

interface EventTypeSelectorProps {
  selectedTypes: string[];
  onChange: (types: string[]) => void;
  disabled?: boolean;
}

export function EventTypeSelector({
  selectedTypes,
  onChange,
  disabled = false,
}: EventTypeSelectorProps) {
  const selected = selectedTypes.includes(BATCH_COMPLETED);
  const Icon = selected ? CheckSquare : Square;

  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onChange(selected ? [] : [BATCH_COMPLETED])}
      disabled={disabled}
      className={cn(
        'flex items-center gap-2 p-2 rounded-lg text-left transition-colors border',
        selected ? 'border-accent-cyan/50 bg-accent-cyan/5' : 'border-overlay/10 hover:border-black/20',
        disabled && 'opacity-50 cursor-not-allowed'
      )}
    >
      <Icon className={cn('w-4 h-4 flex-shrink-0', selected ? 'text-accent-cyan' : 'text-text-muted')} />
      <span className="text-sm text-text-primary">Batch Completed</span>
    </button>
  );
}
