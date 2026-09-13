// @ts-nocheck
/**
 * Regression: a zone-browse load must claim its loose unit in `plan.begin`, **before** the drive, so
 * a unit that decays mid-drive cancels the plan instead of the wheelbarrow arriving at an empty tile
 * and idling (`planGrabLoose: no matching loose goods`).
 *
 * Before the fix the claim was only taken in `loadOntoVehicleStep`, i.e. after travel: decay was
 * noticed on arrival, so the vehicle made a pointless trip and the planner re-issued it.
 */
import type { Tile } from 'ssh/board/tile'
import type { GamePatches } from 'ssh/game/game'
import { Game } from 'ssh/game/game'
import type { Vehicle } from 'ssh/population/vehicle/entity'
import { isVehicleLineService } from 'ssh/population/vehicle/vehicle'
import type { WorkPlan } from 'ssh/types/base'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { gatherFreightLine } from '../freight-fixtures'

describe('zone-browse load claims its loose good at plan begin', () => {
	let game: Game

	afterEach(() => {
		game.destroy()
	})

	async function makeFixture() {
		const patches = {
			tiles: [
				{ coord: [0, 0] as const, terrain: 'grass' as const },
				{ coord: [1, 0] as const, terrain: 'grass' as const },
			],
			freightLines: [
				gatherFreightLine({
					name: 'DecayGather',
					hiveName: 'Bay',
					coord: [0, 0],
					filters: ['wood'],
					radius: 2,
				}),
			],
		} satisfies GamePatches
		game = new Game({ terrainSeed: 1201, characterCount: 0 }, patches)
		await game.loaded
		game.ticker.stop()

		const line = [...game.freightLines][0]!
		const stop = line.stops[0]!
		const vehicle = game.vehicles.createVehicle('wheelbarrow', { q: 0, r: 0 }, [line])
		const character = game.population.createCharacter('DecayDriver', { q: 0, r: 0 })
		// `zoneBrowse` jobs require an active line service (`allocateVehicleServiceForJob`).
		vehicle.beginLineService(line, stop)
		character.operates = vehicle

		const loadTile = game.hex.getTile({ q: 1, r: 0 }) as Tile
		const good = game.hex.looseGoods.add(loadTile, 'wood', { position: loadTile.position })
		return { vehicle, character, loadTile, good }
	}

	/** Build the zone-load plan against the vehicle's own live line service. */
	function planFor(vehicle: Vehicle, loadTile: Tile): WorkPlan {
		const service = vehicle.service
		if (!isVehicleLineService(service)) throw new Error('fixture: vehicle needs a line service')
		return {
			type: 'work',
			job: 'zoneBrowse',
			vehicle,
			target: loadTile,
			path: [],
			line: service.line,
			stopIndex: service.line.stops.indexOf(service.stop),
			urgency: 1,
			fatigue: 0,
			zoneBrowseAction: 'load',
			goodType: 'wood',
			quantity: 1,
			targetCoord: { q: 1, r: 0 },
			adSource: 'vehicle-station',
			priorityTier: 'pureLine',
		} as WorkPlan
	}

	it('binds and claims the loose good during plan.begin, before any travel', async () => {
		const { vehicle, character, loadTile, good } = await makeFixture()

		const plan = planFor(vehicle, loadTile)
		character.scriptsContext.plan.begin(plan)

		// Claimed up front: the unit is reserved for this plan for the whole drive.
		expect(good.claimedBy).toBeDefined()
		expect(plan.zoneLoadPickupPlan).toBeDefined()
		expect(good.claimedBy).toBe(plan.zoneLoadPickupPlan.commitment)
	})

	it('cancels the plan when the claimed unit decays before arrival', async () => {
		const { vehicle, character, loadTile, good } = await makeFixture()

		const plan = planFor(vehicle, loadTile)
		character.scriptsContext.plan.begin(plan)
		const commitment = plan.zoneLoadPickupPlan.commitment

		// Decay the claimed unit (the hold is not skipped: decay cancels the claim then removes it).
		;(game as any).random = vi.fn(() => 0.5)
		game.hex.looseGoods.applyDecay(1e9)

		expect(good.isRemoved).toBe(true)
		// The claim ended for a disposal reason...
		expect(commitment.ended).toBe('loose-decayed')
		// ...which cancelled the owning plan (running scripts torn down) rather than letting the
		// vehicle drive on to an empty tile.
		expect(character.runningScripts).toHaveLength(0)
	})

	it('does not cancel the plan for a successful pickup', async () => {
		const { vehicle, character, loadTile, good } = await makeFixture()

		const plan = planFor(vehicle, loadTile)
		character.scriptsContext.plan.begin(plan)
		const commitment = plan.zoneLoadPickupPlan.commitment

		// A successful pickup fulfils (and so removes) the unit — this must NOT be read as disposal.
		commitment.fulfill()
		expect(good.isRemoved).toBe(true)
		expect(plan.zoneLoadPickupPlan).toBeDefined()
	})

	it('leaves the plan unbound (no throw) when the pick already went stale', async () => {
		const { vehicle, character, loadTile, good } = await makeFixture()
		good.remove()

		const plan = planFor(vehicle, loadTile)
		expect(() => character.scriptsContext.plan.begin(plan)).not.toThrow()
		expect(plan.zoneLoadPickupPlan).toBeUndefined()
	})

	it('releases the claim when the plan is cancelled without a pickup', async () => {
		const { vehicle, character, loadTile, good } = await makeFixture()

		const plan = planFor(vehicle, loadTile)
		character.scriptsContext.plan.begin(plan)
		expect(good.claimedBy).toBeDefined()

		character.scriptsContext.plan.cancel(plan)

		// The claim must not outlive the plan, or the unit (and its transport reservation) leaks.
		expect(good.claimedBy).toBeUndefined()
		expect(good.isRemoved).toBe(false)
	})
})
