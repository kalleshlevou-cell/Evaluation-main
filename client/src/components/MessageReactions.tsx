import { useEffect, useMemo, useRef } from 'react';
import type { MessageReaction } from '~/types';

export const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const;

interface ReactionGroup {
	emoji: string;
	count: number;
	mine: boolean;
}

const groupReactions = (reactions: MessageReaction[] = [], me?: string): ReactionGroup[] => {
	const map = new Map<string, ReactionGroup>();
	for (const r of reactions) {
		if (!r?.emoji) continue;
		const existing = map.get(r.emoji);
		const mine = !!me && r.user === me;
		if (existing) {
			existing.count += 1;
			if (mine) existing.mine = true;
		} else {
			map.set(r.emoji, { emoji: r.emoji, count: 1, mine });
		}
	}
	return [...map.values()];
};

export const ReactionPicker = ({
	activeEmoji,
	align,
	placeBelow,
	onSelect,
	onClose,
}: {
	activeEmoji?: string;
	align: 'start' | 'end';
	placeBelow?: boolean;
	onSelect: (emoji: string) => void;
	onClose: () => void;
}) => {
	const barRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (target && barRef.current && !barRef.current.contains(target)) {
				// Let the trigger button toggle itself without double-toggling
				if ((target as Element).closest?.('[data-reaction-trigger]')) return;
				onClose();
			}
		};
		document.addEventListener('keydown', onKey);
		document.addEventListener('pointerdown', onPointerDown);
		return () => {
			document.removeEventListener('keydown', onKey);
			document.removeEventListener('pointerdown', onPointerDown);
		};
	}, [onClose]);

	return (
		<div
			ref={barRef}
			role='group'
			aria-label='Choose a reaction'
			className={`absolute z-30 flex items-center gap-1 rounded-full border border-purple-200 bg-white px-2 py-1 shadow-lg ${
				placeBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
			} ${align === 'end' ? 'right-0' : 'left-0'}`}
		>
			{REACTION_EMOJIS.map((emoji) => {
				const selected = activeEmoji === emoji;
				return (
					<button
						key={emoji}
						type='button'
						aria-label={`React with ${emoji}`}
						aria-pressed={selected}
						onClick={() => {
							onSelect(emoji);
							onClose();
						}}
						className={`flex h-8 w-8 items-center justify-center rounded-full text-lg leading-none transition-transform hover:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#641368] ${
							selected ? 'bg-purple-100 ring-1 ring-[#641368]/40' : 'hover:bg-gray-100'
						}`}
					>
						{emoji}
					</button>
				);
			})}
		</div>
	);
};

export const ReactionPills = ({
	reactions,
	me,
	align,
	onToggle,
}: {
	reactions?: MessageReaction[];
	me?: string;
	align: 'start' | 'end';
	onToggle: (emoji: string) => void;
}) => {
	const groups = useMemo(() => groupReactions(reactions, me), [reactions, me]);
	if (groups.length === 0) return null;

	return (
		<div className={`mt-1 flex flex-wrap gap-1 ${align === 'end' ? 'justify-end' : 'justify-start'}`}>
			{groups.map((g) => (
				<button
					key={g.emoji}
					type='button'
					aria-label={`${g.emoji} ${g.count}${g.mine ? ' (your reaction, click to remove)' : ''}`}
					aria-pressed={g.mine}
					onClick={() => onToggle(g.emoji)}
					className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#641368] ${
						g.mine
							? 'border-[#641368]/40 bg-purple-100 font-semibold text-[#641368] hover:bg-purple-200/70'
							: 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
					}`}
				>
					<span className='leading-none'>{g.emoji}</span>
					<span className='tabular-nums leading-none'>{g.count}</span>
				</button>
			))}
		</div>
	);
};
