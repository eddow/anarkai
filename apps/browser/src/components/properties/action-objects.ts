import type { InspectorSelectableObject, InteractiveGameObject } from 'ssh/game/object'
import type { Character } from 'ssh/population/character'
import type { ASingleStep, StepActionObjectRole } from 'ssh/npcs/steps'
import { MoveToStep, QueueStep } from 'ssh/npcs/steps'

export interface ResolvedActionObject {
	readonly role: StepActionObjectRole
	readonly object: InspectorSelectableObject | InteractiveGameObject
	/** Inline detail shown after the link (e.g. blocker activity, "+2 behind"). */
	readonly detail?: string
}

function isLinkableObject(
	value: unknown
): value is InspectorSelectableObject | InteractiveGameObject {
	return (
		typeof value === 'object' &&
		value !== null &&
		'title' in value &&
		'game' in value &&
		'logs' in value
	)
}

/**
 * Resolve the linguistic objects of a character's current step into linkable
 * game objects: queue target tile + blocker character + script end-goal.
 *
 * Resolution is fresh on every call (no cached refs) so save/load rebuilds
 * and live queue evolution are always reflected.
 */
export function resolveActionObjects(character: Character | undefined): ResolvedActionObject[] {
	const step = character?.stepExecutor as ASingleStep | undefined
	if (!step || !character) return []
	const game = character.game
	const out: ResolvedActionObject[] = []

	// 1. Step-owned objects (engine `actionObjects` getter): blocker, goal, …
	for (const entry of step.actionObjects ?? []) {
		if (entry?.object && isLinkableObject(entry.object)) {
			out.push({ role: entry.role, object: entry.object })
		}
	}

	// 2. Queue target tile: `QueueStep.target` is a bare coord — resolve the Tile.
	if (step instanceof QueueStep) {
		const tile = game?.hex?.getTile(step.target)
		if (tile && !out.some((entry) => entry.object === tile)) {
			out.unshift({ role: 'target', object: tile })
		}
		// Inline detail: blocker activity one-liner + queue depth behind the waiter.
		// `queuePosition` is a getter on the live step — mock steps in specs may
		// not provide it, so read defensively.
		const blockerIndex = out.findIndex((entry) => entry.role === 'blocker')
		if (blockerIndex >= 0) {
			const blocker = out[blockerIndex]!.object as {
				stepExecutor?: { description?: string }
			}
			const activity = blocker.stepExecutor?.description
			// `queuePosition` reads the live queue array — mock steps in specs
			// may lack it, so only touch the getter when the backing field exists.
			const queue = (step as unknown as { queue?: unknown }).queue
			const position = Array.isArray(queue) ? step.queuePosition : -1
			const behind = typeof position === 'number' ? position : -1
			const detail = [
				activity ? `— ${activity}` : undefined,
				behind > 1 ? `+${behind - 1} behind` : undefined,
			]
				.filter(Boolean)
				.join(' ')
			if (detail) {
				out[blockerIndex] = { ...out[blockerIndex]!, detail }
			}
		}
	}

	// 2b. Move destination: `MoveToStep.to` is a bare coord — resolve the Tile.
	if (step instanceof MoveToStep) {
		const tile = game?.hex?.getTile(step.destinationCoord)
		if (tile && !out.some((entry) => entry.object === tile)) {
			out.unshift({ role: 'destination', object: tile })
		}
	}

	// 3. Script end-goal: the character's assigned alveolus (work target).
	// Shown only when the step itself doesn't already expose a goal object.
	// Link the alveolus tile so the widget opens the tile inspector.
	const assigned = character.assignedAlveolus
	if (assigned?.tile && !out.some((entry) => entry.role === 'goal')) {
		out.push({ role: 'goal', object: assigned.tile })
	}

	return out
}
