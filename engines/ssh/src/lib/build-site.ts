import { effect } from 'mutts'
import type { Tile } from 'ssh/board/tile'
import {
	type ConstructionSiteState,
	normalizeConstructionSiteState,
	setConstructionDeliveredGoods,
} from 'ssh/construction-state'
import { debugObjectId } from 'ssh/dev/debug-object-id'
import type { Vehicle } from 'ssh/population/vehicle/entity'
import type { Storage } from 'ssh/storage/storage'
import type { GoodType } from 'ssh/types/base'
import type { ExchangePriority, GoodsRelations } from 'ssh/utils/advertisement'
import { traces } from './dev/debug.ts'

/**
 * Shared construction-shell helpers for in-progress sites (`BuildAlveolus`, `BuildDwelling`).
 * Keeps material math and phase sync identical across hive and residential shells (roadmap:
 * one workflow, multiple consumers).
 */

// ---------------------------------------------------------------------------
// In-transit reservation model for fixed-quantity consumers
// ---------------------------------------------------------------------------

/**
 * Records goods that a vehicle has committed to deliver to this construction site.
 *
 * Kept in a module-level WeakMap so that {@link BuildAlveolus} and {@link BuildDwelling}
 * constructors stay untouched; all reservation logic lives here.
 */
export interface InTransitReservation {
	readonly vehicle: Vehicle
	readonly goodType: GoodType
	readonly quantity: number
	/** Game tick after which this reservation is considered stale (algorithm bug). */
	readonly expiresAtTick: number
}

type GoodReservationMap = Map<GoodType, InTransitReservation>
type VehicleReservationMap = Map<Vehicle, GoodReservationMap>
type ReservationRegistry = WeakMap<ConstructionSiteShell, VehicleReservationMap>

const inTransitRegistry: ReservationRegistry = new WeakMap()

/**
 * Reverse index: vehicle → shells holding its reservations. `inTransitRegistry`
 * is keyed shell-first, so cancelling one vehicle's reservations would otherwise
 * scan every shell on the board (O(board) per `Vehicle.endService`). Maintained
 * alongside the registry in `reserveInTransit` / cancel / cleanup paths.
 */
const inTransitShellsByVehicle = new Map<Vehicle, Set<ConstructionSiteShell>>()

function trackInTransitShell(vehicle: Vehicle, shell: ConstructionSiteShell): void {
	let shells = inTransitShellsByVehicle.get(vehicle)
	if (!shells) {
		shells = new Set()
		inTransitShellsByVehicle.set(vehicle, shells)
	}
	shells.add(shell)
}

function untrackInTransitShell(vehicle: Vehicle, shell: ConstructionSiteShell): void {
	const vehicleMap = inTransitRegistry.get(shell)
	if (vehicleMap?.has(vehicle)) return
	const shells = inTransitShellsByVehicle.get(vehicle)
	if (!shells) return
	shells.delete(shell)
	if (shells.size === 0) inTransitShellsByVehicle.delete(vehicle)
}

function ensureVehicleReservations(
	registry: VehicleReservationMap,
	vehicle: Vehicle
): GoodReservationMap {
	let goodMap = registry.get(vehicle)
	if (!goodMap) {
		goodMap = new Map()
		registry.set(vehicle, goodMap)
	}
	return goodMap
}

function ensureRegistry(shell: ConstructionSiteShell): VehicleReservationMap {
	let vehicleMap = inTransitRegistry.get(shell)
	if (!vehicleMap) {
		vehicleMap = new Map()
		inTransitRegistry.set(shell, vehicleMap)
	}
	return vehicleMap
}

/** Sum of in-transit quantities for one good type across all reserving vehicles. */
function inTransitQuantity(shell: ConstructionSiteShell, goodType: GoodType): number {
	const vehicleMap = inTransitRegistry.get(shell)
	if (!vehicleMap) return 0
	let total = 0
	for (const goodMap of vehicleMap.values()) {
		const res = goodMap.get(goodType)
		if (res) total += res.quantity
	}
	return total
}

/**
 * Per-good remaining needs with in-transit vehicle reservations subtracted.
 *
 * All callers that measure need for **load-decision** purposes must use this instead of raw
 * {@link ConstructionSiteShell.remainingNeeds} so two vehicles cannot double-load for the
 * same fixed-quantity need.
 */
export function effectiveRemainingNeeds(shell: ConstructionSiteShell): Record<string, number> {
	const raw = shell.remainingNeeds
	const map = inTransitRegistry.get(shell)
	if (!map || map.size === 0) return raw
	const result: Record<string, number> = {}
	for (const [good, need] of Object.entries(raw)) {
		const inTransit = inTransitQuantity(shell, good as GoodType)
		const effective = Math.max(0, need - inTransit)
		if (effective > 0) result[good] = effective
	}
	return result
}

/** Reserve in-transit delivery for `vehicle` of `quantity` units of `goodType`. */
export function reserveInTransit(
	shell: ConstructionSiteShell,
	vehicle: Vehicle,
	goodType: GoodType,
	quantity: number,
	expiresAtTick: number
): void {
	if (quantity <= 0) return
	const vehicleMap = ensureRegistry(shell)
	const goodMap = ensureVehicleReservations(vehicleMap, vehicle)
	const existing = goodMap.get(goodType)
	if (existing) {
		// Vehicle is re-reserving the same good: update quantity and expiry.
		goodMap.set(goodType, {
			vehicle,
			goodType,
			quantity: existing.quantity + quantity,
			expiresAtTick: Math.max(existing.expiresAtTick, expiresAtTick),
		})
	} else {
		goodMap.set(goodType, { vehicle, goodType, quantity, expiresAtTick })
	}
	trackInTransitShell(vehicle, shell)
	// `effectiveRemainingNeeds` (which feeds the memoized freight stop measures) changes
	// here, so the work-planning cache must refresh or zone-browse and dock candidates
	// diverge on the same site (stale route need vs live effective need).
	shell.tile.game.invalidateWorkPlanning('in-transit.reservation')
}

/** Cancel all in-transit reservations from `vehicle` on this shell. */
export function cancelVehicleInTransitReservations(
	shell: ConstructionSiteShell,
	vehicle: Vehicle
): number {
	const vehicleMap = inTransitRegistry.get(shell)
	if (!vehicleMap) return 0
	const goodMap = vehicleMap.get(vehicle)
	if (!goodMap) return 0
	const count = goodMap.size
	vehicleMap.delete(vehicle)
	untrackInTransitShell(vehicle, shell)
	shell.tile.game.invalidateWorkPlanning('in-transit.cancel-vehicle')
	return count
}

/** Cancel **all** in-transit reservations on this shell (e.g. construction site demolished). */
export function cancelAllInTransitReservations(shell: ConstructionSiteShell): number {
	const map = inTransitRegistry.get(shell)
	if (!map) return 0
	const count = map.size
	for (const vehicle of map.keys()) {
		map.delete(vehicle)
		untrackInTransitShell(vehicle, shell)
	}
	shell.tile.game.invalidateWorkPlanning('in-transit.cancel-all')
	return count
}

/**
 * Returns reservations whose `expiresAtTick` has passed — stale reservations indicate an
 * algorithm bug (vehicle never delivered what it reserved).
 */
export function staleInTransitReservations(
	shell: ConstructionSiteShell,
	nowTick: number
): InTransitReservation[] {
	const vehicleMap = inTransitRegistry.get(shell)
	if (!vehicleMap) return []
	const stale: InTransitReservation[] = []
	for (const goodMap of vehicleMap.values()) {
		for (const res of goodMap.values()) {
			if (res.expiresAtTick < nowTick) stale.push(res)
		}
	}
	return stale
}

/**
 * Clean up stale reservations, logging a warning trace for each.
 * Returns the number of reservations cleaned up.
 */
export function cleanupStaleInTransitReservations(
	shell: ConstructionSiteShell,
	nowTick: number
): number {
	const stale = staleInTransitReservations(shell, nowTick)
	if (stale.length === 0) return 0
	const vehicleMap = inTransitRegistry.get(shell)
	if (!vehicleMap) return 0
	for (const res of stale) {
		const goodMap = vehicleMap.get(res.vehicle)
		if (goodMap) {
			goodMap.delete(res.goodType)
			if (goodMap.size === 0) {
				vehicleMap.delete(res.vehicle)
				untrackInTransitShell(res.vehicle, shell)
			}
		}
		traces.vehicle(res.vehicle).warn?.('inTransit.stale', {
			siteUid: debugObjectId(shell) ?? '',
			vehicleUid: debugObjectId(res.vehicle) ?? '',
			goodType: res.goodType,
			quantity: res.quantity,
			expiredAtTick: res.expiresAtTick,
			nowTick,
		})
	}
	shell.tile.game.invalidateWorkPlanning('in-transit.stale-cleanup')
	return stale.length
}

/**
 * Cancel all in-transit reservations associated with `vehicle` across all known
 * {@link ConstructionSiteShell} instances reachable from `tiles`.
 *
 * Uses the `inTransitShellsByVehicle` reverse index — O(reservations), not
 * O(board). The `tiles` walk is kept as a fallback for shells the index missed
 * (e.g. deserialized state), and prunes the index as it goes.
 */
export function cancelVehicleReservationsOnSites(
	tiles: Iterable<{ content: unknown }>,
	vehicle: Vehicle
): number {
	let total = 0
	const indexed = inTransitShellsByVehicle.get(vehicle)
	if (indexed) {
		for (const shell of [...indexed]) {
			total += cancelVehicleInTransitReservations(shell, vehicle)
		}
		if (inTransitShellsByVehicle.get(vehicle)?.size) {
			// Index claims leftovers the per-shell cancel did not clear — fall through to the scan.
		} else {
			return total
		}
	}
	for (const tile of tiles) {
		if (isStandaloneConstructionSiteShell(tile.content)) {
			total += cancelVehicleInTransitReservations(tile.content, vehicle)
		}
	}
	return total
}

/**
 * Run stale-reservation cleanup across all construction sites reachable from `tiles`.
 * Returns total stale reservations cleaned up.
 */
export function cleanupStaleReservationsOnAllSites(
	tiles: Iterable<{ content: unknown }>,
	nowTick: number
): number {
	let total = 0
	for (const tile of tiles) {
		if (isStandaloneConstructionSiteShell(tile.content)) {
			total += cleanupStaleInTransitReservations(tile.content, nowTick)
		}
	}
	return total
}

/**
 * Estimate route cycle ticks for a line: sum of straight-line distances between
 * consecutive stops × a conservative hex cost per distance unit.
 */
export function estimateRouteCycleTicks(
	stopPositions: readonly (readonly [number, number])[]
): number {
	const HEX_TICK_COST = 10 // conservative ticks per hex traversed
	let total = 0
	for (let i = 0; i < stopPositions.length; i++) {
		const [q1, r1] = stopPositions[i]
		const [q2, r2] = stopPositions[(i + 1) % stopPositions.length]
		const dist = Math.abs(q2 - q1) + Math.abs(r2 - r1)
		total += dist * HEX_TICK_COST
	}
	// Add dock/unload overhead per stop
	total += stopPositions.length * 20
	return total
}

export interface ConstructionMaterialShell {
	readonly constructionSite: ConstructionSiteState
	readonly storage: Storage
	readonly destroyed: boolean
}

/**
 * Shared structural contract for any in-progress construction shell on a tile.
 *
 * Runtime classes differ by target, but construction-facing semantics should stay identical.
 */
export interface ConstructionSiteShell extends ConstructionMaterialShell {
	readonly tile: Tile
	readonly working: boolean
	constructionWorkSecondsApplied: number
	canTake(goodType: GoodType, priority: ExchangePriority): boolean
	canGive(goodType: GoodType, priority: ExchangePriority): boolean
	readonly requiredGoods: Record<GoodType, number>
	readonly remainingNeeds: Record<string, number>
	readonly advertisedNeeds: Record<string, number>
	readonly isReady: boolean
	readonly workingGoodsRelations: GoodsRelations
}

/** Compatibility alias while callers migrate to `ConstructionSiteShell`. */
export type BuildSite = ConstructionSiteShell

export function isConstructionSiteShell(value: unknown): value is ConstructionSiteShell {
	return (
		typeof value === 'object' &&
		value !== null &&
		'tile' in value &&
		'constructionSite' in value &&
		'storage' in value &&
		'constructionWorkSecondsApplied' in value
	)
}

/** Compatibility alias while callers migrate to `isConstructionSiteShell`. */
export const isBuildSite = isConstructionSiteShell

/** Standalone construction shells (`BuildAlveolus`, `BuildDwelling`, ...). */
export function isStandaloneConstructionSiteShell(
	content: unknown
): content is ConstructionSiteShell {
	return isConstructionSiteShell(content)
}

/** Compatibility alias while callers migrate to `isStandaloneConstructionSiteShell`. */
export const isStandaloneBuildSiteShell = isStandaloneConstructionSiteShell

export function materialRemainingNeeds(
	requiredGoods: Partial<Record<GoodType, number>>,
	storage?: Storage
): Record<string, number> {
	const needs: Record<string, number> = {}
	if (!storage?.stock) {
		for (const [good, qty] of Object.entries(requiredGoods)) {
			const n = qty ?? 0
			if (n > 0) needs[good] = n
		}
		return needs
	}
	for (const [good, qty] of Object.entries(requiredGoods)) {
		const goodType = good as GoodType
		const target = qty ?? 0
		const have = storage.available(goodType) || 0
		if (have < target) needs[good] = target - have
	}
	return needs
}

export function materialAdvertisedNeeds(
	requiredGoods: Partial<Record<GoodType, number>>,
	storage: Storage
): Record<string, number> {
	const needs: Record<string, number> = {}
	for (const [good, qty] of Object.entries(requiredGoods)) {
		const goodType = good as GoodType
		const room = Math.max(0, storage.hasRoom(goodType))
		if (room > 0) needs[good] = Math.min(qty ?? 0, room)
	}
	return needs
}

export function materialDemandRelations(
	requiredGoods: Partial<Record<GoodType, number>>,
	advertisedNeeds: Record<string, number>,
	destroyed: boolean
): GoodsRelations {
	if (destroyed) return {}
	return Object.fromEntries(
		Object.entries(requiredGoods)
			.filter(([goodType]) => (advertisedNeeds[goodType] ?? 0) > 0)
			.map(([goodType]) => [
				goodType as GoodType,
				{ advertisement: 'demand', priority: '2-use' as const },
			])
	)
}

export function materialsComplete(shell: ConstructionMaterialShell): boolean {
	return (
		Object.keys(
			materialRemainingNeeds(
				normalizeConstructionSiteState(shell.constructionSite).requiredGoods,
				shell.storage
			)
		).length === 0 && !shell.destroyed
	)
}

export function buildSiteCanTake(
	this: ConstructionSiteShell,
	goodType: GoodType,
	_priority: ExchangePriority
): boolean {
	if (!this.working) return false
	return (this.advertisedNeeds[goodType] ?? 0) > 0 && !this.destroyed
}

export function buildSiteCanGive(
	this: ConstructionSiteShell,
	_goodType: GoodType,
	_priority: ExchangePriority
): boolean {
	return false
}

interface InstallBuildSitePrototypeOptions {
	readonly aliasGoodsRelations?: boolean
}

/**
 * Installs the shared `ConstructionSiteShell` accessors on classes whose inheritance trees differ
 * but whose construction semantics are the same.
 */
export function installBuildSitePrototype(
	prototype: object,
	options: InstallBuildSitePrototypeOptions = {}
): void {
	Object.defineProperties(prototype, {
		canTake: {
			value: buildSiteCanTake,
			writable: true,
			configurable: true,
		},
		canGive: {
			value: buildSiteCanGive,
			writable: true,
			configurable: true,
		},
		requiredGoods: {
			get(this: ConstructionSiteShell) {
				return normalizeConstructionSiteState(this.constructionSite).requiredGoods as Record<
					GoodType,
					number
				>
			},
			configurable: true,
		},
		remainingNeeds: {
			get(this: ConstructionSiteShell) {
				return materialRemainingNeeds(
					normalizeConstructionSiteState(this.constructionSite).requiredGoods,
					this.storage
				)
			},
			configurable: true,
		},
		advertisedNeeds: {
			get(this: ConstructionSiteShell) {
				return materialAdvertisedNeeds(
					normalizeConstructionSiteState(this.constructionSite).requiredGoods,
					this.storage
				)
			},
			configurable: true,
		},
		isReady: {
			get(this: ConstructionSiteShell) {
				return materialsComplete(this)
			},
			configurable: true,
		},
		workingGoodsRelations: {
			get(this: ConstructionSiteShell) {
				return materialDemandRelations(
					normalizeConstructionSiteState(this.constructionSite).requiredGoods,
					this.advertisedNeeds,
					this.destroyed
				)
			},
			configurable: true,
		},
		...(options.aliasGoodsRelations
			? {
					goodsRelations: {
						get(this: ConstructionSiteShell) {
							return this.workingGoodsRelations
						},
						configurable: true,
					},
				}
			: {}),
	})
}

/**
 * Syncs `constructionSite` phase and delivered-goods snapshot from shell storage (shared by
 * `BuildAlveolus` and `BuildDwelling`).
 */
export function registerConstructionMaterialPhaseEffect(
	debugLabel: string,
	shell: ConstructionMaterialShell
): void {
	effect`build-site:${debugLabel}`(() => {
		if (shell.destroyed) {
			const constructionSite = normalizeConstructionSiteState(shell.constructionSite)
			if (constructionSite.workSecondsApplied < constructionSite.recipe.workSeconds) {
				if (constructionSite.phase !== 'failed') constructionSite.phase = 'failed'
			}
			return
		}
		const constructionSite = normalizeConstructionSiteState(shell.constructionSite)
		const deliveredGoods = (shell.storage?.stock ?? {}) as Partial<Record<GoodType, number>>
		setConstructionDeliveredGoods(constructionSite, deliveredGoods)
		if (!materialsComplete(shell)) {
			if (constructionSite.phase !== 'building' && constructionSite.phase !== 'waiting_materials') {
				constructionSite.phase = 'waiting_materials'
			}
			return
		}
		if (
			constructionSite.phase !== 'building' &&
			constructionSite.phase !== 'waiting_construction'
		) {
			constructionSite.phase = 'waiting_construction'
		}
	})
}
