import { Game } from 'ssh/game/game'
import {
	DurationStep,
	EatStep,
	MoveToStep,
	MultiMoveStep,
	QueueStep,
	WaitForPredicateStep,
} from 'ssh/npcs/steps'
import { describe, expect, it } from 'vitest'

describe('QueueStep action objects', () => {
	it('exposes waiter, live blocker, queue position and blocker action object', async () => {
		const game = new Game(
			{ terrainSeed: 9401, characterCount: 0 },
			{
				tiles: [
					{ coord: [0, 0] as const, terrain: 'grass' as const },
					{ coord: [1, 0] as const, terrain: 'grass' as const },
					{ coord: [2, 0] as const, terrain: 'grass' as const },
				],
			}
		)
		await game.loaded
		game.ticker.stop()

		const blocker = game.population.createCharacter('Blocker', { q: 0, r: 0 })
		const waiter = game.population.createCharacter('Waiter', { q: 2, r: 0 })

		const step = game.hex.moveCharacter(waiter, { q: 0, r: 0 })
		expect(step).toBeInstanceOf(QueueStep)
		waiter.stepExecutor = step!

		expect(step!.waiter).toBe(waiter)
		expect(step!.blocker).toBe(blocker)
		expect(step!.queuePosition).toBe(1)
		expect(step!.actionObjects).toEqual([{ role: 'blocker', object: blocker }])

		// Front occupant leaves → waiter reaches the front, blocker clears.
		game.hex.moveCharacter(blocker, { q: 1, r: 0 }, { q: 0, r: 0 })
		expect(step!.passed).toBe(true)
		expect(step!.blocker).toBeUndefined()
		expect(step!.queuePosition).toBe(0)
		expect(step!.actionObjects).toEqual([])

		game.destroy()
	})

	it('exposes MoveToStep destination coord, DurationStep goal, EatStep source and predicate objects', async () => {
		const game = new Game(
			{ terrainSeed: 5150, characterCount: 0 },
			{
				tiles: [
					{ coord: [0, 0] as const, terrain: 'grass' as const },
					{ coord: [1, 0] as const, terrain: 'grass' as const },
				],
			}
		)
		await game.loaded
		game.ticker.stop()

		const character = game.population.createCharacter('Eater', { q: 0, r: 0 })
		const homeTile = game.hex.getTile({ q: 0, r: 0 })!
		const awayTile = game.hex.getTile({ q: 1, r: 0 })!

		// MoveToStep destination coord resolves to the away tile.
		const move = new MoveToStep(1, character, awayTile.position)
		expect(move.destinationCoord).toEqual(awayTile.position)
		expect(game.hex.getTile(move.destinationCoord)).toBe(awayTile)

		// DurationStep goal object.
		const wait = new DurationStep(1, 'work', 'test.wait', undefined, homeTile)
		expect(wait.actionObjects).toEqual([{ role: 'goal', object: homeTile }])
		const bare = new DurationStep(1, 'work', 'test.bare')
		expect(bare.actionObjects).toEqual([])

		// EatStep personal source has no board object; world sources link tiles.
		// (Personal eat consumes carry — give the character bread first so the
		// constructor's consumption succeeds without error traces.)
		character.addPersonalGood('bread', 1)
		const personal = new EatStep(character, 'bread', { kind: 'personal' })
		expect(personal.actionObjects).toEqual([])

		// MultiMoveStep convey parties.
		const convey = new MultiMoveStep(
			1,
			[{ who: character, to: awayTile.position }],
			'work',
			'convey.test',
			undefined,
			false,
			false,
			undefined,
			{ provider: homeTile, demander: awayTile, goodType: 'wood' }
		)
		expect(convey.actionObjects).toEqual([
			{ role: 'provider', object: homeTile },
			{ role: 'demander', object: awayTile },
		])
		const plain = new MultiMoveStep(1, [{ who: character, to: awayTile.position }])
		expect(plain.actionObjects).toEqual([])

		// WaitForPredicateStep explicit objects.
		const pred = new WaitForPredicateStep('wait-until-ready', () => true, undefined, [
			{ role: 'goal', object: homeTile },
		])
		expect(pred.actionObjects).toEqual([{ role: 'goal', object: homeTile }])
		const predBare = new WaitForPredicateStep('wait-until-ready', () => true)
		expect(predBare.actionObjects).toEqual([])

		game.destroy()
	})
})
