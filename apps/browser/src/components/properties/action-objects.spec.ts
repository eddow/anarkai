import { resolveActionObjects } from './action-objects'
import { QueueStep } from 'ssh/npcs/steps'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@app/lib/css', () => ({
	css: () => '',
}))

describe('resolveActionObjects', () => {
	it('maps a queue step to target tile + blocker + assigned goal', () => {
		const targetTile = { title: 'Tile 4, -2' }
		const blocker = { title: 'Mara', game: {}, logs: [] }
		const goalTile = { title: 'Tile 1, 1' }
		const step = {
			actionObjects: [{ role: 'blocker', object: blocker }],
			target: { q: 4, r: -2 },
		}
		Object.setPrototypeOf(step, QueueStep.prototype)
		const character = {
			stepExecutor: step,
			assignedAlveolus: { tile: goalTile },
			game: { hex: { getTile: () => targetTile } },
		}

		const resolved = resolveActionObjects(character as never)
		expect(resolved.map((entry) => entry.role)).toEqual(['target', 'blocker', 'goal'])
		expect(resolved[0]?.object).toBe(targetTile)
		expect(resolved[1]?.object).toBe(blocker)
		expect(resolved[2]?.object).toBe(goalTile)
	})

	it('returns no goal when the step already exposes one', () => {
		const goal = { title: 'Goal', game: {}, logs: [] }
		const character = {
			stepExecutor: { actionObjects: [{ role: 'goal', object: goal }] },
			assignedAlveolus: { tile: { title: 'Other' } },
			game: {},
		}

		const resolved = resolveActionObjects(character as never)
		expect(resolved).toEqual([{ role: 'goal', object: goal }])
	})

	it('resolves a MoveToStep destination coord to a tile link', async () => {
		const { MoveToStep } = await import('ssh/npcs/steps')
		const destinationTile = { title: 'Tile 1, 0' }
		const step = {
			actionObjects: [],
			destinationCoord: { q: 1, r: 0 },
		}
		Object.setPrototypeOf(step, MoveToStep.prototype)
		const character = {
			stepExecutor: step,
			game: { hex: { getTile: () => destinationTile } },
		}

		const resolved = resolveActionObjects(character as never)
		expect(resolved).toEqual([{ role: 'destination', object: destinationTile }])
	})

	it('adds blocker activity and queue-depth detail on queue steps', async () => {
		const { QueueStep } = await import('ssh/npcs/steps')
		const blocker = {
			title: 'Mara',
			game: {},
			logs: [],
			stepExecutor: { description: 'harvest' },
		}
		const step = {
			actionObjects: [{ role: 'blocker', object: blocker }],
			target: { q: 0, r: 0 },
			queue: [{}, {}, {}, {}],
			waiter: {},
			get queuePosition() {
				return 3
			},
		}
		Object.setPrototypeOf(step, QueueStep.prototype)
		const character = {
			stepExecutor: step,
			game: { hex: { getTile: () => undefined } },
		}

		const resolved = resolveActionObjects(character as never)
		expect(resolved).toEqual([
			{ role: 'blocker', object: blocker, detail: '— harvest +2 behind' },
		])
	})

	it('returns empty when there is no step', () => {
		expect(resolveActionObjects(undefined)).toEqual([])
		expect(resolveActionObjects({} as never)).toEqual([])
	})
})
