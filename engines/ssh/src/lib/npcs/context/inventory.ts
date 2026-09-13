/**
 * Scripted transfer steps (`grab` / `drop` plans, loose pickup) for the operated vehicle storage.
 * Most freight paths are still driving, but zone browse temporarily steps off while keeping control
 * of the same vehicle, so these helpers resolve {@link Character.transportStorage} rather than only
 * `carry`.
 */
import { goods as goodsCatalog } from 'engine-rules'
import type { TileBorder } from 'ssh/board/border/border'
import { UnBuiltLand } from 'ssh/board/content/unbuilt-land'
import type { LooseGood } from 'ssh/board/looseGoods'
import type { Tile } from 'ssh/board/tile'
import { Commitment } from 'ssh/commitment'
import { debugObjectId } from 'ssh/dev/debug-object-id'
import type { Character } from 'ssh/population/character'
import { contract, type Goods, type GoodType } from 'ssh/types'
import type { IdlePlan, PickupPlan, TransferPlan } from 'ssh/types/base'
import { axial, type Positioned, tileSize, toAxialCoord, toWorldCoord } from 'ssh/utils'
import { assert, traces } from '../../dev/debug.ts'

import { subject } from '../scripts'
import { type ASingleStep, DurationStep } from '../steps'

function pickupTracePayload(character: Character, goodType: GoodType, source: Positioned) {
	return {
		characterUid: debugObjectId(character) ?? '',
		characterName: character.name,
		goodType,
		source: toAxialCoord(source),
	}
}

function planSpecificLoosePickup(
	character: Character,
	looseGood: LooseGood,
	source: Positioned
): PickupPlan {
	const transport = character.requireTransportStorage()
	const canGrab = transport.hasRoom(looseGood.goodType)
	if (canGrab <= 0) {
		throw new Error(`No room in active transport storage for ${looseGood.goodType}`)
	}

	const tracePayload = pickupTracePayload(character, looseGood.goodType, source)
	const commitment = new Commitment('plan.pickup').addTraceInfo({
		kind: 'pickup-plan',
		...tracePayload,
	})
	commitment.trace('pickup.plan.created', tracePayload)
	traces.commitments?.log?.('pickup.plan.allocate.start', { commitment, ...tracePayload })

	try {
		const allocResult = transport.allocate({ [looseGood.goodType]: 1 }, commitment)
		if (allocResult !== undefined) throw new Error(allocResult)
		commitment.trace('pickup.plan.transportAllocated')

		const looseResult = looseGood.allocate(commitment)
		if (looseResult !== undefined) throw new Error(looseResult)
		commitment.trace('pickup.plan.looseAllocated')
	} catch (error) {
		commitment.cancel('pickup-plan-allocation-failed')
		throw error
	}

	return {
		type: 'pickup' as const,
		goodType: looseGood.goodType,
		target: source,
		commitment,
	}
}

type StorageTarget = {
	content: {
		storage?: {
			allocate(goods: Goods, commitment: Commitment): string | undefined
		}
	}
}

function hasStorageContent(target: Positioned): target is Positioned & StorageTarget {
	return (
		typeof target === 'object' &&
		target !== null &&
		'content' in target &&
		typeof target.content === 'object' &&
		target.content !== null &&
		'storage' in target.content
	)
}

function ensureDropPlanAllocations(action: TransferPlan, character: Character) {
	if (action.commitment) return
	assert(action.description === 'drop', 'drop allocations can only be created for drop plans')
	assert(action.target, 'drop target must be set')
	const transport = character.requireTransportStorage()
	const target = action.target
	assert(hasStorageContent(target), 'planDropStored only works with TileContent that has storage')
	const content = target.content
	assert(content, 'destination.content must be set')
	assert('storage' in content, 'planDropStored only works with TileContent that has storage')

	const commitment = new Commitment('plan.drop')

	try {
		const reserveResult = transport.reserve(action.goods, commitment)
		if (reserveResult !== undefined) throw new Error(reserveResult)
		const allocResult = content.storage!.allocate(action.goods, commitment)
		if (allocResult !== undefined) throw new Error(allocResult)
		action.resolvedGoods = action.goods
		action.commitment = commitment
		commitment.onFinal(() => {
			delete action.resolvedGoods
			delete action.commitment
		})
	} catch (error) {
		commitment.cancel('ensureDrop-error')
		throw error
	}
}

/**
 * NPC-bound transfer helpers. Stock moves through {@link Character.carry} (vehicle storage when
 * driving). Offload-only helpers tolerate missing transport; freight paths assert it.
 */
export class InventoryFunctions {
	declare [subject]: Character

	@contract()
	canDropLooseHere(): boolean {
		const character = this[subject]
		const tile = character.tile
		const content = tile.content
		if (!(content instanceof UnBuiltLand)) return false
		if (content.site) return false
		if (tile.zone?.type === 'residential') return false
		if (!tile.isBurdened) return true
		// Maintenance unload still needs one legal state while the operator is actively driving the
		// wheelbarrow: the current tile may be marked burdened solely by that operated vehicle. Keep
		// deposit / loose-good / "another vehicle already here" cases blocked.
		const vehicle = character.operates
		if (!vehicle) return false
		if (!tile.isClear) return false
		const tileCoord = toAxialCoord(tile.position)
		const vehicleCoord = toAxialCoord(vehicle.effectivePosition)
		if (Math.round(vehicleCoord.q) !== tileCoord.q || Math.round(vehicleCoord.r) !== tileCoord.r) {
			return false
		}
		for (const other of character.game.vehicles) {
			if (other === vehicle) continue
			if (!other.position) continue
			const otherCoord = toAxialCoord(other.position)
			if (Math.round(otherCoord.q) === tileCoord.q && Math.round(otherCoord.r) === tileCoord.r) {
				return false
			}
		}
		return true
	}

	/**
	 * Good types with a positive available quantity in {@link Character.carry} (active transport).
	 * Used by `offloadDropBuffer` instead of `Object.keys(carry.availables)` — reactive getters may
	 * not enumerate reliably from NPC `keys()`.
	 */
	@contract()
	dropCandidateGoodTypes(): GoodType[] {
		const transport = this[subject].transportStorage
		if (!transport) return []
		const types: GoodType[] = []
		// Enumerate from the goods catalog — `Object.keys(transport.stock)` can miss reactive keys when
		// called from NPC scripts (`inventory.offloadDropBuffer` uses this list as the entry gate).
		for (const goodType of Object.keys(goodsCatalog) as GoodType[]) {
			const qty = transport.stock[goodType]
			if (!qty || qty <= 0) continue
			if ((transport.available(goodType) ?? 0) > 0) types.push(goodType)
		}
		return types
	}

	@contract('GoodType')
	carryAvailable(goodType: GoodType): number {
		return this[subject].carry?.available(goodType) ?? 0
	}

	@contract('GoodType', 'number?')
	dropAsLooseGood(goodType: GoodType, maxAmount: number = 1) {
		const character = this[subject]
		const transport = character.requireTransportStorage()

		const available = transport.available(goodType) ?? 0
		let amount = Math.min(available, maxAmount)
		if (amount <= 0) throw new Error(`No ${goodType} to drop (available: ${available})`)

		const commitment = new Commitment(`drop.${goodType}`)
		const reserveResult = transport.reserve({ [goodType]: amount }, commitment)
		if (reserveResult !== undefined) throw new Error(reserveResult)

		const tileCenter = toWorldCoord(character.tile.position)
		return new DurationStep(
			amount * character.freightTransferTime,
			'convey',
			`drop.${goodType}`,
			undefined,
			character.tile
		)
			.onFulfilled(() => {
				try {
					// Use the tile as the bucket key but jitter the exact world position inside it so
					// repeated unloads do not perfectly overlap on the tile center.
					while (amount--) {
						const offset = axial.randomPositionInTile(character.game.random, tileSize)
						character.game.hex.looseGoods.add(character.tile, goodType, {
							position: {
								x: tileCenter.x + offset.x,
								y: tileCenter.y + offset.y,
							},
						})
					}
					commitment.fulfill()
				} catch (e) {
					traces.convey({ character }).error?.('Error in dropAsLooseGood finished:', e)
					throw e
				}
			})
			.onCancelled(() => {
				commitment.cancel('drop-cancelled')
			})
	}
	@contract('Goods', 'Tile | TileBorder')
	planDropStored(goods: Goods, destination: Tile | TileBorder): TransferPlan | IdlePlan {
		const character = this[subject]
		const content = destination.content
		const transport = character.requireTransportStorage()
		assert(content, 'destination.content must be set')
		assert('storage' in content, 'planDropStored only works with TileContent that has storage')

		// Calculate actual amounts for each good type
		const actualGoods: Goods = {}
		let totalAmount = 0

		for (const [goodType, requestedQuantity] of Object.entries(goods) as [GoodType, number][]) {
			if (!requestedQuantity || requestedQuantity <= 0) continue

			const available = transport.available(goodType) ?? 0
			const canStore = content.storage?.hasRoom(goodType) || 0
			const amount = Math.min(available, canStore, requestedQuantity)

			if (amount > 0) {
				actualGoods[goodType] = amount
				totalAmount += amount
			}
		}

		if (totalAmount <= 0) {
			// If we wanted to drop specific goods but couldn't (e.g. storage full or we don't have them).
			// Log a trace warning and return an idle plan so callers can recover gracefully instead of
			// crashing the script (e.g. zone-browse provide on a tile whose storage filled mid-route).

			const reasons: string[] = []
			for (const [goodType, requestedQuantity] of Object.entries(goods) as [GoodType, number][]) {
				if (!requestedQuantity || requestedQuantity <= 0) continue
				const available = transport.available(goodType) ?? 0
				if (available <= 0) reasons.push(`No ${goodType} in active transport storage`)

				const canStore = content.storage?.hasRoom(goodType) || 0
				if (canStore <= 0) reasons.push(`No room for ${goodType} in target`)
			}
			traces.vehicle(character.operates ?? character).warn?.('planDropStored: no transfer possible (returning idle)', {
				reasons: reasons.join(', ') || 'Unknown reason',
				requested: goods,
				availables: transport.availables,
				targetRoom: content.storage?.logInfo || 'no-storage',
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
			})
			return { type: 'idle' as const, duration: 0 }
		}

		// Return plan without allocations - they will be created when the drop is
		// actually effectuated so border slots only reserve space for real transfers.
		return {
			type: 'transfer' as const,
			description: 'drop' as const,
			goods: actualGoods,
			target: destination,
		}
	}
	@contract('Goods', 'Tile | TileBorder')
	planGrabStored(goods: Goods, source: Tile | TileBorder): TransferPlan | IdlePlan {
		const character = this[subject]
		const transport = character.requireTransportStorage()
		const content = source.content
		assert(content, 'source.content must be set')
		assert('storage' in content, 'planGrabStored only works with TileContent that has storage')

		// Calculate actual amounts for each good type
		const actualGoods: Goods = {}
		let totalAmount = 0

		for (const [goodType, requestedQuantity] of Object.entries(goods) as [GoodType, number][]) {
			if (!requestedQuantity || requestedQuantity <= 0) continue

			const canGrab = transport.hasRoom(goodType)
			if (canGrab <= 0) continue // Skip this good type if no room

			const available = content.storage?.available(goodType) ?? 0
			const amount = Math.min(canGrab, available, requestedQuantity)

			if (amount > 0) {
				actualGoods[goodType] = amount
				totalAmount += amount
			}
		}

		if (totalAmount <= 0) {
			traces.vehicle(character.operates ?? character).warn?.('planGrabStored: no transfer possible (returning idle)', {
				requested: goods,
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
				transportRoom: Object.fromEntries(
					(Object.keys(goods) as GoodType[]).map((g) => [g, transport.hasRoom(g)])
				),
				sourceAvailables: content.storage?.availables,
			})
			return { type: 'idle' as const, duration: 0 }
		}

		// Create allocations immediately using commitment
		const commitment = new Commitment('plan.grab')

		const allocResult = transport.allocate(actualGoods, commitment)
		if (allocResult !== undefined) throw new Error(allocResult)

		const reserveResult = content.storage!.reserve(actualGoods, commitment)
		if (reserveResult !== undefined) throw new Error(reserveResult)

		return {
			type: 'transfer' as const,
			description: 'grab' as const,
			goods: actualGoods,
			sourceTile: source,
			commitment,
		}
	}

	/**
	 * Plan to grab loose goods from a tile.
	 * @param goodType - Specific good to grab, or null/undefined to grab *any* available good that fits in active transport storage ("scavenge" mode).
	 * @param source - The location to grab from.
	 */
	planGrabSpecificLoose(looseGood: LooseGood, source: Positioned): PickupPlan {
		return planSpecificLoosePickup(this[subject], looseGood, source)
	}

	/**
	 * Claim a loose good for a zone-browse load **before** the vehicle travels, so the plan owns the
	 * unit for the whole drive.
	 *
	 * Returns `undefined` — never throws, never warns — when there is nothing to claim: no transport,
	 * no room for the requested good, or no unclaimed matching unit on the tile. That is the normal
	 * "the pick went stale between the planner scan and `plan.begin`" case, which callers treat as
	 * "leave it unbound and let {@link planGrabLoose} fall back at grab time".
	 *
	 * Holding the claim across the drive is what makes a mid-drive decay correct: the decay cancels
	 * this commitment, the owning plan is cancelled, and the vehicle never arrives at an empty tile.
	 */
	@contract('GoodType | null', 'Positioned')
	tryPlanLoosePickup(
		goodType: GoodType | null | undefined,
		source: Positioned
	): PickupPlan | undefined {
		const character = this[subject]
		const transport = character.transportStorage
		if (!transport) return undefined
		if (goodType && transport.hasRoom(goodType) <= 0) return undefined

		const looseGoods = character.game.hex.looseGoods.getGoodsAt(toAxialCoord(source))
		const chosenGood = looseGoods.find(
			(good) =>
				(goodType ? good.goodType === goodType : transport.hasRoom(good.goodType) > 0) &&
				good.claimedBy === undefined &&
				!good.isRemoved
		)
		if (!chosenGood) return undefined
		return planSpecificLoosePickup(character, chosenGood, source)
	}

	@contract('GoodType | null', 'Positioned')
	planGrabLoose(
		goodType: GoodType | null | undefined,
		source: Positioned
	): PickupPlan | TransferPlan | IdlePlan {
		const character = this[subject]
		const transport = character.transportStorage
		if (!transport) {
			traces.vehicle(character).warn?.('planGrabLoose: no transport storage (idle)', {
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
				goodType,
				source: toAxialCoord(source),
			})
			return { type: 'idle' as const, duration: 0.1 }
		}

		// If goodType is null (scavenge), we check strict room later per-item.
		// Here we bail softly if the carrier cannot hold the requested type (same as missing goods).
		const canGrab = goodType ? transport.hasRoom(goodType) : 1
		if (canGrab <= 0) {
			traces.vehicle(character.operates ?? character).warn?.('planGrabLoose: no room in transport (idle)', {
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
				goodType,
				transportRoom: goodType ? transport.hasRoom(goodType) : undefined,
				source: toAxialCoord(source),
			})
			return { type: 'idle' as const, duration: 0.1 }
		}

		// Check for LooseGoods on the tile - always grab exactly 1
		// Filter for available goods that haven't been removed (decayed)
		const coord = toAxialCoord(source)
		const looseGoods = character.game.hex.looseGoods.getGoodsAt(coord)
		const matchingLooseGoods = looseGoods.filter(
			(good) =>
				(goodType ? good.goodType === goodType : transport.hasRoom(good.goodType)) &&
				good.claimedBy === undefined &&
				!good.isRemoved
		)

		if (matchingLooseGoods.length === 0) {
			// Loose goods can disappear between the planner's pick and grab execution (another driver
			// claims first, decay removes the unit, construction consumes it). The pick→walk window
			// spans seconds, so with several drivers on one gather line plus finite half-lives (wood
			// 900s, mushrooms 600s) an occasional miss is normal contention, not a planner bug.
			//
			// Warn (not log): a zone-browse load claims its unit in `plan.begin` (`tryPlanLoosePickup`)
			// and a decay of that claim cancels the plan outright, so reaching here with a lost unit is
			// the expected contention path. Idle 0.1s and replan next tick; the payload is kept for
			// dead-loop debugging.
			traces.vehicle(character.operates ?? character).warn?.('planGrabLoose: no matching loose goods (idle)', {
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
				goodType,
				source: toAxialCoord(source),
				looseGoodCount: looseGoods.length,
				looseGoods: looseGoods.map((good) => ({
					goodType: good.goodType,
					available: good.available,
					claimed: good.claimedBy !== undefined,
					isRemoved: good.isRemoved,
				})),
			})
			return {
				type: 'idle',
				duration: 0.1,
			}
		}

		const chosenGood = matchingLooseGoods[0]
		return planSpecificLoosePickup(character, chosenGood, source)
	}
	@contract('TransferPlan | PickupPlan | IdlePlan')
	effectuate(action: TransferPlan | PickupPlan | IdlePlan) {
		const character = this[subject]
		const {
			tile: { content },
		} = character
		assert(content, 'tile.content must be set')

		if (action.type === 'idle') {
			return new DurationStep(action.duration, 'idle', 'waiting')
		}

		// Calculate total transfer time based on plan type
		let totalAmount: number
		let description: string

		if (action.type === 'transfer') {
			if (action.description === 'drop') ensureDropPlanAllocations(action, character)
			const goods = action.resolvedGoods ?? action.goods
			totalAmount = Object.values(goods).reduce((sum, qty) => sum + qty, 0)
			description = action.description
		} else if (action.type === 'pickup') {
			totalAmount = 1 // Always grab exactly 1 LooseGood
			description = 'pickup'
		} else {
			throw new Error('Unknown plan type')
		}
		const commitment = action.commitment
		assert(commitment, 'commitment must be set before effectuating transfer')
		if ('trace' in commitment && typeof commitment.trace === 'function') {
			commitment.trace('effectuate.step.created', {
				type: action.type,
				description,
				totalAmount,
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
			})
		}

		return new DurationStep(totalAmount * character.freightTransferTime, 'convey', description)
			.onFulfilled(() => {
				try {
					if (!commitment) {
						traces.convey({ character }).error?.('commitment is missing in effectuate callback!', action)
						throw new Error('commitment is missing in effectuate callback') // Prevent crash
					}
					if ('trace' in commitment && typeof commitment.trace === 'function') {
						commitment.trace('effectuate.step.fulfilled')
					}
					commitment.fulfill()
				} catch (e) {
					traces.convey({ character }).error?.('Error in effectuate finished:', e)
					throw e
				}
			})
			.onCancelled(() => {
				if ('trace' in commitment && typeof commitment.trace === 'function') {
					commitment.trace('effectuate.step.cancelled')
				}
				commitment!.cancel('effectuate-cancelled')
			})
	}

	/**
	 * Drops one unit of buffered active-transport stock as a loose good on the current tile.
	 * Caller must ensure {@link canDropLooseHere} before invoking (see `vehicle.npcs` offload prelude).
	 * Vehicle service completion is owned by the vehicle job script after this step resumes.
	 */
	@contract()
	offloadDropBuffer(): ASingleStep | false {
		return offloadDropBufferNative(this)
	}
}
// TODO: this is `scriptContext` indeed, not InventoryFunctions

/** Test hook for {@link InventoryFunctions.offloadDropBuffer} (same implementation as the method). */
export function offloadDropBufferNative(inv: InventoryFunctions): ASingleStep | false {
	const character = inv[subject]
	const types = character.scriptsContext.inventory.dropCandidateGoodTypes()
	if (types.length === 0) return false
	const goodType = types[0]!
	return character.scriptsContext.inventory.dropAsLooseGood(goodType, 1)
}
