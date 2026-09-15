import { jobBalance, offloadRange } from 'engine-rules'
import { Alveolus } from 'ssh/board/content/alveolus'
import { UnBuiltLand } from 'ssh/board/content/unbuilt-land'
import type { LooseGood } from 'ssh/board/looseGoods'
import type { Tile } from 'ssh/board/tile'
import { freightConstructionDemandTarget } from 'ssh/freight/construction-demand'
import {
	type FreightLineDefinition,
	type FreightStop,
	distributeSegmentAllowsGoodTypeForSegment,
	findDistributeRouteSegments,
	findGatherRouteSegments,
	freightStopAnchorMatchesAlveolus,
	gatherSegmentAllowsGoodType,
	gatherSegmentAllowsGoodTypeForSegment,
	gatherSelectableGoodTypes,
} from 'ssh/freight/freight-line'
import { aggregateHiveNeedTypes } from 'ssh/freight/freight-zone-gather-target'
import {
	isLineFreightVehicleType,
	type LineFreightVehicleType,
	lineFreightVehicleTypes,
} from 'ssh/freight/line-freight-vehicles'
import { scoreVehicleCandidate } from 'ssh/freight/vehicle-candidate-policy'
import {
	collectDockedVehicleAdvertisementCandidates,
	type DockedVehicleAdvertisementCandidate,
	isVehicleFreightDock,
	refreshDockedVehicleAdvertisement,
} from 'ssh/freight/vehicle-freight-dock'
import {
	ensureFreightVehicleDockRegistration,
	freightVehicleDockBay,
} from 'ssh/freight/vehicle-freight-dock-sync'
import {
	ensureVehicleServiceStarted,
	freightStopMovementTarget,
	freightStopTargetPosition,
	gatherUnloadAnchorHiveDemandsGood,
	nextActionableVehicleLineStop,
	pickInitialVehicleServiceCandidate,
	projectedLineStopForVehicleHop,
	stopHasPotentialVehicleTransfer,
	vehicleNeedsParkingOnCurrentTile,
} from 'ssh/freight/vehicle-run'
import {
	findVehicleZoneBrowseSelection,
	inferZoneLoadAdSource,
	pickVehicleZoneBrowseSelection,
	type VehicleZoneBrowseSelection,
	zoneBrowseLoadPriorityTier,
	zoneBrowseUrgency,
	zoneBrowseUtilityContext,
} from 'ssh/freight/vehicle-zone-browse'
import type { Game } from 'ssh/game/game'
import { options } from 'ssh/globals'
import type { FreightBayAlveolus } from 'ssh/hive/freight-bay'
import {
	asAlveolusProposedJob,
	asVehicleProposedJob,
	type ProposedJob,
	proposedJobScore,
	proposedVehicleJobIdentityKey,
	type VehicleProposedJob,
} from 'ssh/jobs/offers'
import type { Character } from 'ssh/population/character'
import type { Vehicle } from 'ssh/population/vehicle/entity'
import {
	isVehicleLineService,
	isVehicleMaintenanceService,
	type VehicleMaintenanceService,
} from 'ssh/population/vehicle/vehicle'
import type { Storage } from 'ssh/storage'
import type {
	GoodType,
	Job,
	UnloadFromVehicleProbe,
	VehicleHopJob,
	VehicleJob,
	VehicleOffloadJob,
	ZoneBrowseJob,
} from 'ssh/types/base'
import { isVehicleBoundJob } from 'ssh/types/base'
import { type AxialCoord, type AxialKeyMap, axial, Derived, GenerationCache } from 'ssh/utils'
import { sameRef } from 'ssh/utils/identity'
import { toAxialCoord } from 'ssh/utils/position'
import { maxWalkTime } from '../../../assets/constants'
import { profile, traces } from '../dev/debug.ts'


function vehicleHasStock(vehicle: Vehicle): boolean {
	return Object.values(vehicle.storage.stock).some((n) => (n ?? 0) > 0)
}

function compareAxialCoord(a: AxialCoord, b: AxialCoord): number {
	if (a.r !== b.r) return a.r - b.r
	return a.q - b.q
}

/** True for jobs that use {@link Vehicle} line/offload service and `vehicleUid`. */
export function isVehicleFreightJob(job: Job): job is Job & VehicleJob {
	return isVehicleBoundJob(job)
}

/**
 * When a vehicle work job is selected, attach the correct {@link Vehicle.service} immediately
 * (line-freight vs maintenance offload) and bind {@link Vehicle.service.operator}.
 */
export function allocateVehicleServiceForJob(
	game: Game,
	character: Character,
	vehicle: Vehicle,
	job: Job
): void {
	switch (job.job) {
		case 'vehicleOffload': {
			if (isVehicleLineService(vehicle.service)) {
				const canParkCompletedDockedLine =
					job.maintenanceKind === 'park' &&
					vehicle.isDocked &&
					!dockedVehicleHasPendingDockWork(vehicle) &&
					!nextLineStopAfterCurrent(game, vehicle)
				if (
					!canParkCompletedDockedLine &&
					projectedLineStopForVehicleHop(game, character, vehicle)
				) {
					throw new Error('vehicleOffload: line service already active')
				}
				if (job.maintenanceKind !== 'park')
					throw new Error('vehicleOffload: line service already active')
				vehicle.endService()
			}
			// Discard any prior maintenance service: each offload run gets a fresh per-kind service.
			if (isVehicleMaintenanceService(vehicle.service)) {
				vehicle.endService()
			}
			if (job.maintenanceKind === 'loadFromBurden') {
				vehicle.beginMaintenanceService(
					{
						kind: 'loadFromBurden',
						looseGood: job.looseGood,
						targetCoord: job.targetCoord,
					},
					character
				)
			} else if (job.maintenanceKind === 'unloadToTile') {
				vehicle.beginMaintenanceService(
					{ kind: 'unloadToTile', targetCoord: job.targetCoord },
					character
				)
			} else {
				vehicle.beginMaintenanceService({ kind: 'park', targetCoord: job.targetCoord }, character)
			}
			return
		}
		case 'vehicleHop': {
			if (job.approachPath?.length) {
				// Approach still claims the selected service immediately so another worker cannot pick the
				// same wheelbarrow while this one is walking toward it. Physical boarding remains in
				// `vehicleApproachStep` after the worker reaches the vehicle.
				traces.vehicle(vehicle).assert?.(
					ensureVehicleServiceStarted(vehicle, character, game, character, {
						line: job.line,
						stopIndex: job.stopIndex,
					}),
					'vehicleHop approach: could not reserve selected line service'
				)
				return
			}
			if (job.needsBeginService) {
				traces.vehicle(vehicle).assert?.(
					ensureVehicleServiceStarted(vehicle, character, game, character, {
						line: job.line,
						stopIndex: job.stopIndex,
					}),
					'vehicleHop beginService: could not start line service'
				)
				return
			}
			traces.vehicle(vehicle).assert?.(
				isVehicleLineService(vehicle.service),
				'vehicleHop requires line service'
			)
			vehicle.setServiceOperator(character)
			return
		}
		case 'zoneBrowse': {
			traces.vehicle(vehicle).assert?.(
				isVehicleLineService(vehicle.service),
				'zoneBrowse requires line service'
			)
			vehicle.setServiceOperator(character)
			return
		}
		default: {
			throw new Error(`allocateVehicleServiceForJob: unexpected job ${(job as Job).job}`)
		}
	}
}

function vehicleHasNoOtherOperator(game: Game, vehicle: Vehicle, character: Character): boolean {
	if (vehicle.operator) return sameRef(vehicle.operator, character)
	for (const c of game.population) {
		if (sameRef(c, character)) continue
		if (sameRef(c.operates, vehicle)) return false
	}
	return true
}

const dockMovementActiveCache = new GenerationCache<boolean>()

function hasActiveVehicleDockMovement(game: Game): boolean {
	return dockMovementActiveCache.getOrCompute(game, game.candidateVersion, 'dock-movement', () => {
		// O(hives), not O(board): the previous tile walk only deduped hives.
		for (const hive of game.hex.listHives()) {
			if (
				hive
					.collectActiveMovements()
					.some(
						(movement) =>
							isVehicleFreightDock(movement.provider) || isVehicleFreightDock(movement.demander)
					)
			) {
				return true
			}
		}
		return false
	})
}

function characterCanUseLinkedVehicleHere(character: Character, vehicle: Vehicle): boolean {
	if (character.driving) return true
	if (!sameRef(character.operates, vehicle)) return false
	const characterCoord = toAxialCoord(character.position)
	const vehicleCoord = toAxialCoord(vehicle.effectivePosition)
	if (!characterCoord || !vehicleCoord) return false
	return axial.key(axial.round(characterCoord)) === axial.key(axial.round(vehicleCoord))
}

function dockedVehicleHasPendingDockWork(vehicle: Vehicle): boolean {
	if (vehicle.storage.virtualGoodsCount > 0) return true
	const bay = freightVehicleDockBay(vehicle)
	if (!bay) return false
	if (bay.proposedJobs.some((job) => job.job === 'convey')) return true
	const dock = bay.hive.freightVehicleDockFor(vehicle)
	if (dock && bay.hive.hasActiveFreightVehicleDockMovement(vehicle)) return true
	return (
		!!dock &&
		bay.hive.collectActiveMovements().some((movement) => {
			if (movement.provider !== dock && movement.demander !== dock) return false
			if (movement.claimed) return true
			return movement.path.length > 0 && movement.provider instanceof Alveolus
		})
	)
}

function hasActiveMovementForVehicleDock(bay: FreightBayAlveolus, vehicle: Vehicle): boolean {
	const dock = bay.hive.freightVehicleDockFor(vehicle)
	if (!dock) return false
	return bay.hive
		.collectActiveMovements()
		.some((movement) => movement.provider === dock || movement.demander === dock)
}

function alveolusHasConveyableGood(alveolus: Alveolus, goodType: GoodType): boolean {
	return (
		(alveolus.storage?.available(goodType) ?? 0) > 0 || (alveolus.storage?.stock[goodType] ?? 0) > 0
	)
}

function activeDockSourceConveyJob(
	bay: FreightBayAlveolus,
	vehicle: Vehicle,
	targetTile?: Tile
): ProposedJob | undefined {
	const dock = bay.hive.freightVehicleDockFor(vehicle)
	if (!dock) return undefined
	const movement = bay.hive.collectActiveMovements().find((candidate) => {
		if (candidate.demander !== dock) return false
		if (candidate.claimed) return false
		if (!(candidate.provider instanceof Alveolus)) return false
		return alveolusHasConveyableGood(candidate.provider, candidate.goodType)
	})
	if (!movement || !(movement.provider instanceof Alveolus)) return undefined
	return asAlveolusProposedJob(
		{ job: 'convey', fatigue: 1, urgency: jobBalance.convey },
		movement.provider,
		targetTile ?? movement.provider.tile
	)
}

function rerouteBayConveyToActiveDockSource(
	bay: FreightBayAlveolus,
	vehicle: Vehicle,
	job: ProposedJob
): ProposedJob {
	if (job.source.kind !== 'alveolus' || job.source.alveolus !== bay) return job
	const rerouted = activeDockSourceConveyJob(bay, vehicle)
	if (!rerouted || rerouted.source.kind !== 'alveolus') return job
	traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] rerouted bay convey to active dock source', {
		...vehicleTraceSnapshot(vehicle),
		bay: bay.name,
		provider: rerouted.source.alveolus.name,
	})
	return rerouted
}

function characterOwnsConveyClaim(character: Character | undefined): boolean {
	if (!character) return false
	const action = character.actionDescription ?? []
	if (action.includes('work.convey') || action.includes('work.conveyStep')) return true
	return character.runningScripts.some((script) => script.name === 'work.convey')
}

function releaseStaleDockMovementClaims(bay: FreightBayAlveolus, vehicle: Vehicle): number {
	const dock = bay.hive.freightVehicleDockFor(vehicle)
	if (!dock) return 0
	const now = Date.now()
	const settleMs = Math.max(
		options.stalledMovementSettleMs,
		Number(options.stalledMovementScanIntervalMs) || 0
	)
	let released = 0
	for (const movement of bay.hive.collectActiveMovements()) {
		if (movement.provider !== dock && movement.demander !== dock) continue
		if (!movement.claimed) continue
		if (characterOwnsConveyClaim(movement.claimedBy)) continue
		const claimedAt = movement.claimedAtMs ?? 0
		if (now - claimedAt < settleMs) continue
		traces.vehicle(vehicle).warn?.('vehicleJob.dock.releaseStaleClaim', {
			goodType: movement.goodType,
			provider: movement.provider.name,
			demander: movement.demander.name,
			claimedByUid: debugObjectId(movement.claimedBy),
			claimedByAction: movement.claimedBy?.actionDescription,
			claimedForMs: now - claimedAt,
		})
		movement.claimed = false
		delete movement.claimedBy
		delete movement.claimedAtMs
		released++
	}
	if (released > 0) {
		bay.hive.invalidateConveyPlanning('vehicle-dock.stale-claim')
		bay.hive.invalidateAdvertisements([dock, bay], 'audit.cleanup')
	}
	return released
}

function vehicleStockCount(vehicle: Vehicle): number {
	return Object.values(vehicle.storage.stock).reduce(
		(total, qty) => total + Math.max(0, qty ?? 0),
		0
	)
}

function vehicleAvailableStockCount(vehicle: Vehicle): number {
	return Object.values(vehicle.storage.availables).reduce(
		(total, qty) => total + Math.max(0, qty ?? 0),
		0
	)
}

function vehicleTraceSnapshot(vehicle: Vehicle) {
	const service = vehicle.service
	const lineService = isVehicleLineService(service) ? service : undefined
	const maintenanceService = isVehicleMaintenanceService(service) ? service : undefined
	return {
		vehicleType: vehicle.vehicleType,
		isDocked: vehicle.isDocked,
		stock: { ...vehicle.storage.stock },
		available: { ...vehicle.storage.availables },
		allocated: Object.fromEntries(
			(Object.keys(vehicle.storage.stock) as GoodType[])
				.map((goodType) => [goodType, vehicle.storage.allocated(goodType)] as const)
				.filter(([, quantity]) => quantity > 0)
		),
		virtualGoodsCount: vehicle.storage.virtualGoodsCount,
		serviceKind: lineService ? 'line' : maintenanceService?.kind,
		// lineId removed
		stopIndex: lineService ? lineService.line.stops.indexOf(lineService.stop) : -1,
		stopKind: lineService
			? 'anchor' in lineService.stop
				? 'anchor'
				: 'zone' in lineService.stop
					? 'zone'
					: 'unknown'
			: undefined,
	}
}

function dockCandidateTargetDiagnostics(
	bay: FreightBayAlveolus,
	vehicle: Vehicle,
	candidates: readonly DockedVehicleAdvertisementCandidate[]
) {
	const dock = bay.hive.freightVehicleDockFor(vehicle)
	const candidateGoods = [...new Set(candidates.map((candidate) => candidate.goodType))]
	const allocationState = (allocation: { ended?: unknown; label?: string } | undefined) => ({
		label: allocation?.label,
		valid: !!allocation && (allocation.ended === undefined || allocation.ended === false),
		ended: allocation?.ended,
	})
	const activeDockMovements = bay.hive
		.collectActiveMovements()
		.filter((movement) => !dock || movement.provider === dock || movement.demander === dock)
		.map((movement) => ({
			goodType: movement.goodType,
			provider: movement.provider.name,
			demander: movement.demander.name,
			pathLength: movement.path.length,
			claimed: movement.claimed,
			claimedByUid: debugObjectId(movement.claimedBy),
			from: axial.key(movement.from),
			sourceAllocation: allocationState(movement.allocations.source),
			targetAllocation: allocationState(movement.allocations.target),
		}))
	const candidateTargets = candidates.map((candidate) => ({
		goodType: candidate.goodType,
		advertisement: candidate.advertisement,
		quantity: candidate.quantity,
		targets: bay.hive.generalStorages.map((storage) => {
			const acceptedRoomFor = (
				storage as {
					acceptedRoomFor?: (
						goodType: GoodType,
						priority: '0-store' | '1-buffer' | '2-use'
					) => number
				}
			).acceptedRoomFor
			return {
				name: storage.name,
				working: storage.working,
				relation: storage.workingGoodsRelations[candidate.goodType],
				stock: Object.fromEntries(
					candidateGoods.map((goodType) => [goodType, storage.storage.stock[goodType] ?? 0])
				),
				available: Object.fromEntries(
					candidateGoods.map((goodType) => [goodType, storage.storage.available(goodType)])
				),
				canTakeFromDock2Use:
					candidate.advertisement === 'provide' && dock
						? (storage.canTakeFrom?.(dock, candidate.goodType, '2-use') ??
							storage.canTake(candidate.goodType, '2-use'))
						: undefined,
				acceptedRoom2Use: acceptedRoomFor?.call(storage, candidate.goodType, '2-use'),
				canGive2Use:
					candidate.advertisement === 'demand'
						? storage.canGive(candidate.goodType, '2-use')
						: undefined,
			}
		}),
	}))
	return {
		dockRegistered: !!dock,
		hiveNeeds: { ...bay.hive.needs },
		activeDockMovements,
		candidateTargets,
	}
}

function nextLineStopAfterCurrent(
	game: Game,
	vehicle: Vehicle
): { line: FreightLineDefinition; stop: FreightStop } | undefined {
	const service = vehicle.service
	if (!isVehicleLineService(service)) return undefined
	return nextActionableVehicleLineStop(game, vehicle, service.line, service.stop)
}

function dockedVehicleProviderJob(game: Game, vehicle: Vehicle): ProposedJob | undefined {
	const service = vehicle.service
	// Unserviced vehicle with served lines: advertise begin-service for any actionable stop.
	// vehicle.isDocked and freightVehicleDockBay both require active line service, so check
	// the tile content directly instead.
	if (
		!service &&
		!isVehicleMaintenanceService(service) &&
		vehicle.servedLines.length > 0 &&
		vehicle.tile.content instanceof Alveolus &&
		(vehicle.tile.content as Alveolus).action.type === 'road-fret'
	) {
		for (const line of vehicle.servedLines) {
			for (const stop of line.stops) {
				if (!stopHasPotentialVehicleTransfer(game, undefined, vehicle, line, stop)) continue
				const targetPos = freightStopTargetPosition(game, stop)
				if (!targetPos) continue
				traces.vehicle(vehicle).log?.(
					'[vehicle.advertisedJobs] provider begin-service for unserviced vehicle',
					{
						...vehicleTraceSnapshot(vehicle),
						// lineId removed
						line,
						stopIndex: line.stops.indexOf(stop),
						stop,
					}
				)
				return asVehicleProposedJob(
					{
						job: 'vehicleHop',
						urgency: jobBalance.vehicleHop,
						fatigue: 1,
						// lineId removed
						line,
						stopIndex: line.stops.indexOf(stop),
						stop,
						path: [],
						approachPath: [],
						dockEnter: 'anchor' in stop,
						needsBeginService: true,
					},
					vehicle,
					vehicle.tile
				)
			}
		}
	}
	if (
		isVehicleLineService(service) &&
		!vehicle.isDocked &&
		'anchor' in service.stop &&
		(() => {
			const targetCoord = {
				q: service.stop.anchor.coord[0],
				r: service.stop.anchor.coord[1],
			}
			const vehicleCoord = axial.round(toAxialCoord(vehicle.effectivePosition)!)
			return axial.key(targetCoord) === axial.key(vehicleCoord)
		})()
	) {
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider dock current anchor', {
			...vehicleTraceSnapshot(vehicle),
		})
		return asVehicleProposedJob(
			{
				job: 'vehicleHop',
				urgency: jobBalance.vehicleHop,
				fatigue: 1,
				vehicle,
				// lineId removed
				line: service.line,
				stopIndex: service.line.stops.indexOf(service.stop),
				stop: service.stop,
				path: [],
				approachPath: [],
				dockEnter: true,
			},
			vehicle,
			vehicle.tile
		)
	}
	if (!isVehicleLineService(service) || !vehicle.isDocked || !('anchor' in service.stop)) {
		traces.vehicle(vehicle).log?.(
			'[vehicle.advertisedJobs] no docked provider job: not docked anchor line',
			{
				...vehicleTraceSnapshot(vehicle),
			}
		)
		return undefined
	}

	const dockBay = ensureFreightVehicleDockRegistration(vehicle)
	if (dockBay) releaseStaleDockMovementClaims(dockBay, vehicle)
	const dockCandidates = dockBay
		? collectDockedVehicleAdvertisementCandidates(vehicle, dockBay)
		: []
	if (
		dockBay &&
		!dockBay.hive.hasActiveFreightVehicleDockMovement(vehicle) &&
		(vehicle.storage.virtualGoodsCount > 0 || dockCandidates.length > 0)
	) {
		const dock = dockBay.hive.freightVehicleDockFor(vehicle)
		const dockMovement =
			dock &&
			dockBay.hive
				.collectActiveMovements()
				.find(
					(movement) =>
						(movement.provider === dock || movement.demander === dock) &&
						movement.path.length > 0 &&
						!movement.claimed
				)
		if (dockMovement) {
			const sourceAlveolus =
				dockMovement.provider instanceof Alveolus ? dockMovement.provider : dockBay
			traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider fallback convey', {
				...vehicleTraceSnapshot(vehicle),
				bay: dockBay.name,
				provider: dockMovement.provider.name,
				demander: dockMovement.demander.name,
				goodType: dockMovement.goodType,
				dockCandidates,
			})
			return asAlveolusProposedJob(
				{ job: 'convey', fatigue: 1, urgency: jobBalance.convey },
				sourceAlveolus
			)
		}
		if (vehicle.storage.virtualGoodsCount > 0) {
			traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider fallback convey', {
				...vehicleTraceSnapshot(vehicle),
				bay: dockBay.name,
				dockCandidates,
			})
			return undefined
		}
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider dock candidates without convey', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay.name,
			dockCandidates,
		})
	}

	if (dockedVehicleHasPendingDockWork(vehicle)) {
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider waits for pending dock work', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay?.name,
		})
		return undefined
	}

	const next = nextLineStopAfterCurrent(game, vehicle)
	if (next) {
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider next-stop hop', {
			...vehicleTraceSnapshot(vehicle),
			nextLineId: debugObjectId(next.line),
			nextStopId: next.line.stops.indexOf(next.stop),
		})
		const targetCoord: AxialCoord | undefined =
			'anchor' in next.stop
				? { q: next.stop.anchor.coord[0], r: next.stop.anchor.coord[1] }
				: (() => {
						const target = freightStopTargetPosition(game, next.stop)
						return target ? toAxialCoord(target) : undefined
					})()
		const targetTile = targetCoord ? (game.hex.getTile(targetCoord) ?? vehicle.tile) : vehicle.tile
		return asVehicleProposedJob(
			{
				job: 'vehicleHop',
				urgency: jobBalance.vehicleHop,
				fatigue: 1,
				vehicle,
				// lineId removed
				line: next.line,
				stopIndex: next.line.stops.indexOf(next.stop),
				stop: next.stop,
				path: [],
				approachPath: [],
				dockEnter: 'anchor' in next.stop,
				...(targetCoord ? { targetCoord } : {}),
			},
			vehicle,
			targetTile
		)
	}

	const coord = axial.round(toAxialCoord(vehicle.effectivePosition)!)
	traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] provider park fallback', {
		...vehicleTraceSnapshot(vehicle),
		targetCoord: { q: coord.q, r: coord.r },
	})
	return asVehicleProposedJob(
		{
			job: 'vehicleOffload',
			urgency: jobBalance.offload.park,
			fatigue: 1,
			vehicle,
			maintenanceKind: 'park',
			targetCoord: { q: coord.q, r: coord.r },
			approachPath: [],
			path: [],
		},
		vehicle,
		dockBay?.tile ?? vehicle.tile
	)
}

/**
 * Provider-facing "empty vehicle" job for a loaded vehicle that is not already being serviced.
 *
 * "Offload = empty the vehicle" is the minimum fallback for ANY loaded vehicle — free (no service)
 * OR mid-transit on a line service whose cargo the line cannot sink. Line-continuation/entry for
 * deliverable cargo is proposed separately by the character-scoped planner (`findVehicleHopJob`)
 * at higher priority; this only guarantees the offload job is always visible.
 *
 * This is the vehicle-scoped counterpart to `pickMaintenanceForVehicle` (character-scoped): it makes
 * `collectVehicleAdvertisedJobs` (the UI's `vehicle.advertisedJobs`) propose the empty job even when
 * no idle character happens to be ranking it, so a loaded vehicle never sits silent.
 *
 * TODO(lines): instead of always emptying, scan ALL lines (not just the vehicle's affected
 * `servedLines`) for one that demands the loaded good, and prefer entering/continuing that line so
 * the cargo becomes useful rather than dumped.
 */
function loadedVehicleOffloadProviderJob(game: Game, vehicle: Vehicle): ProposedJob | undefined {
	// A vehicle already mid-maintenance (offload/load/park) is handled by that run.
	if (isVehicleMaintenanceService(vehicle.service)) return undefined
	if (!vehicleHasStock(vehicle)) return undefined
	// A docked vehicle (bay) is handled by the dock/bay convey branches above.
	if (vehicle.isDocked) return undefined

	// Offload: empty the vehicle onto the nearest eligible non-burdening tile.
	const unload = pickUnloadTargetForVehicle(game, vehicle)
	if (!unload) return undefined
	const targetCoord = toAxialCoord(unload.tile.position)
	if (!targetCoord) return undefined
	traces.vehicle(vehicle).log?.('vehicleJob.maintenance.loadedVehicle.offload', {
		characterUid: '',
		stock: vehicle.storage.stock,
		serviceKind: isVehicleLineService(vehicle.service) ? 'line' : 'none',
		targetCoord,
	})
	return asVehicleProposedJob(
		{
			job: 'vehicleOffload',
			urgency: unload.urgency,
			fatigue: 1,
			vehicle,
			maintenanceKind: 'unloadToTile',
			targetCoord,
			approachPath: [],
			path: [],
		},
		vehicle,
		vehicle.tile
	)
}

/**
 * Tile is a legal target for `unloadToTile` / `park`: undeveloped, not under construction,
 * not residential, not currently burdened, and not an endpoint of any road segment. The vehicle's
 * own tile is excluded by callers.
 */
export function isVehicleOffloadDestinationEligible(tile: Tile): boolean {
	if (!(tile.content instanceof UnBuiltLand)) return false
	if (tile.content.site) return false
	if (tile.zone?.type === 'residential') return false
	if (tile.isBurdened) return false
	if (tileTouchesRoad(tile)) return false
	return true
}

function tileTouchesRoad(tile: Tile): boolean {
	for (const neighbor of tile.neighborTiles) {
		const border = tile.borderWith(neighbor)
		if (border && tile.board.getRoadType(border.position)) return true
	}
	return false
}

type MaintenanceReachability = {
	readonly game: Game
	readonly start: AxialCoord
	readonly reachable: AxialKeyMap<number>
}

// The flood is character-independent: it depends only on the vehicle's rounded position and the board
// transit state (blocking / walk-cost / roads). The per-game cache is a `Derived` over the game's
// `transitVersion` — it yields a fresh Map on each geometry change and is populated lazily per vehicle,
// so the target ring + flood computed once per (vehicle, geometry) is shared across every character
// that evaluates the same vehicle in the same sweep, collapsing C×V flood + target-building to V.
const vehicleReachabilityCache = new WeakMap<
	Game,
	Derived<Map<string, { start: AxialCoord; reachable: AxialKeyMap<number> }>>
>()

/** The per-game flood cache: a fresh Map per transit version, populated lazily per vehicle. */
function vehicleFloodCache(
	game: Game
): Map<string, { start: AxialCoord; reachable: AxialKeyMap<number> }> {
	let derived = vehicleReachabilityCache.get(game)
	if (!derived) {
		derived = new Derived(() => new Map(), [game.transitVersion])
		vehicleReachabilityCache.set(game, derived)
	}
	return derived.get()
}

function vehicleMaintenanceReachability(
	game: Game,
	vehicle: Vehicle,
	_character?: Character
): MaintenanceReachability | undefined {
	const end = profile.proposedJobs.begin?.('maintenanceReachability', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
	}))
	try {
		const from = toAxialCoord(vehicle.effectivePosition)
		if (!from) return undefined
		const start = axial.round(from)
		const entry = vehicleFloodCache(game)
		const cacheKey = debugObjectId(vehicle) ?? ''
		let cached = entry.get(cacheKey)
		if (!cached) {
			cached = { start, reachable: maintenanceReachabilityFlood(game, vehicle, start) }
			entry.set(cacheKey, cached)
		}
		return { game, start: cached.start, reachable: cached.reachable }
	} finally {
		end?.()
	}
}

/**
 * Builds the target ring and runs the target-bounded flood for a single vehicle. Called only on a
 * transit-revision cache miss — the result is shared across characters.
 *
 * The flood is the single reachability oracle for the candidate scans. It must settle:
 *  1. every NON-blocking tile within `offloadRange` (answered by `reachable.has(goal)`), and
 *  2. the non-blocking neighbours of every BLOCKING tile within `offloadRange`, so that a
 *     blocking tile's service-border reachability can be answered as "any non-blocking
 *     neighbour reachable" — an O(6) lookup instead of a fresh board-wide A* per blocking tile.
 *
 * CRITICAL: never add a blocking tile itself as a target. A blocking tile is never settled by the
 * flood (its neighbours carry `walkTime = Infinity`, so it is never added to the cost map), which
 * would keep `pending` non-empty and degenerate the flood into a full-board exploration.
 */
function maintenanceReachabilityFlood(
	game: Game,
	vehicle: Vehicle,
	start: AxialCoord
): AxialKeyMap<number> {
	const origin = toAxialCoord(vehicle.tile.position)!
	const targets: AxialCoord[] = []
	const seen = new Set<string>()
	const addTarget = (coord: AxialCoord) => {
		const key = axial.key(coord)
		if (seen.has(key)) return
		seen.add(key)
		targets.push(coord)
	}
	for (const tile of game.hex.tilesAround(origin, offloadRange)) {
		if (tile.isBlockingSpace) {
			for (const neighbor of tile.neighborTiles) {
				if (neighbor.isBlockingSpace) continue
				const nc = toAxialCoord(neighbor.position)
				if (nc) addTarget(axial.round(nc))
			}
		} else {
			const tc = toAxialCoord(tile.position)
			if (tc) addTarget(axial.round(tc))
		}
	}
	return game.hex.reachableForVehicleTargets(start, maxWalkTime, targets)
}

function maintenanceReachabilityCanReach(
	reachability: MaintenanceReachability | undefined,
	tile: Tile
): boolean {
	if (!reachability) return false
	const to = toAxialCoord(tile.position)
	if (!to) return false
	const goal = axial.round(to)
	if (axial.key(reachability.start) === axial.key(goal)) return true
	if (tile.isBlockingSpace) {
		// `findPathForVehicleServiceBorder(start, blockingTile)` exists iff at least one non-blocking
		// neighbour of the blocking tile is reachable from `start`. The flood already settled those
		// neighbours (see `vehicleMaintenanceReachability`), and both the A* and the flood share the
		// same `start` (an integer tile coord), so answer from the flood — O(6) lookups, no A*.
		for (const neighbor of tile.neighborTiles) {
			if (neighbor.isBlockingSpace) continue
			const nc = toAxialCoord(neighbor.position)
			if (!nc) continue
			if (reachability.reachable.has(axial.round(nc))) return true
		}
		return false
	}
	return reachability.reachable.has(goal)
}

/**
 * Picks a non-burdening tile within {@link offloadRange} of `vehicle` to drop loaded cargo onto.
 * Score prefers nearest, with a mild penalty proportional to existing loose-goods on the tile so we
 * don't pile on the same hex. Returns `undefined` when storage is empty or no tile fits.
 */
function pickUnloadTargetForVehicle(
	game: Game,
	vehicle: Vehicle,
	canReach: (tile: Tile) => boolean = () => true
): { tile: Tile; urgency: number } | undefined {
	if (!vehicleHasStock(vehicle)) return undefined
	const end = profile.proposedJobs.begin?.('pickUnloadTarget', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
	}))
	try {
		const origin = toAxialCoord(vehicle.tile.position)!
		let best: { tile: Tile; score: number } | undefined
		for (const tile of game.hex.tilesAround(origin, offloadRange)) {
			const tc = toAxialCoord(tile.position)!
			const dist = axial.distance(origin, tc)
			if (axial.key(tc) === axial.key(origin)) continue
			if (!isVehicleOffloadDestinationEligible(tile)) continue
			if (!canReach(tile)) continue
			const looseCount = game.hex.looseGoods.getGoodsAt(tc).length
			// Distance dominates; mild crowding penalty avoids piling on the same hex.
			const score = 1 / (dist + 1) / (1 + 0.25 * looseCount)
			if (
				!best ||
				score > best.score ||
				(score === best.score && compareAxialCoord(tc, toAxialCoord(best.tile.position)!) > 0)
			) {
				best = { tile, score }
			}
		}
		if (!best) return undefined
		return { tile: best.tile, urgency: jobBalance.offload.unloadToTile }
	} finally {
		end?.()
	}
}

export function beginLoadedVehicleUnloadMaintenance(
	game: Game,
	vehicle: Vehicle,
	character: Character
): boolean {
	const reachability = vehicleMaintenanceReachability(game, vehicle, character)
	const unload = pickUnloadTargetForVehicle(game, vehicle, (tile) =>
		maintenanceReachabilityCanReach(reachability, tile)
	)
	if (!unload) return false
	const targetCoord = toAxialCoord(unload.tile.position)
	if (!targetCoord) return false
	vehicle.beginMaintenanceService(
		{ kind: 'unloadToTile', targetCoord: { q: targetCoord.q, r: targetCoord.r } },
		character
	)
	traces.vehicle(vehicle).log?.('vehicleJob.maintenance.chainUnload', {
		characterUid: debugObjectId(character) ?? '',
		targetCoord,
		stock: vehicle.storage.stock,
	})
	return true
}

/**
 * Picks the nearest non-burdening parking tile for an empty wheelbarrow that itself burdens its
 * current hex. Ties broken by lowest count of already-parked vehicles among 6-neighbors so parking
 * spreads rather than clustering. Returns `undefined` when no eligible tile exists in range.
 */
function pickParkingTargetForVehicle(
	game: Game,
	vehicle: Vehicle,
	canReach: (tile: Tile) => boolean = () => true
): { tile: Tile; urgency: number } | undefined {
	if (vehicleHasStock(vehicle)) return undefined
	if (!vehicleNeedsParkingOnCurrentTile(vehicle)) return undefined
	const end = profile.proposedJobs.begin?.('pickParkingTarget', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
	}))
	try {
		const origin = toAxialCoord(vehicle.tile.position)!
		const parkedNeighborCount = (tc: AxialCoord): number => {
			let count = 0
			for (const v of game.vehicles) {
				if (v === vehicle) continue
				if (!isLineFreightVehicleType(v.vehicleType)) continue
				if (!v.position) continue
				const vp = toAxialCoord(v.position)
				if (!vp) continue
				const vc: AxialCoord = { q: Math.round(vp.q), r: Math.round(vp.r) }
				if (axial.distance(tc, vc) <= 1) count++
			}
			return count
		}
		let best: { tile: Tile; dist: number; cluster: number } | undefined
		for (const tile of game.hex.tilesAround(origin, offloadRange)) {
			const tc = toAxialCoord(tile.position)!
			const dist = axial.distance(origin, tc)
			if (axial.key(tc) === axial.key(origin)) continue
			if (!isVehicleOffloadDestinationEligible(tile)) continue
			if (!canReach(tile)) continue
			const cluster = parkedNeighborCount(tc)
			if (
				!best ||
				dist < best.dist ||
				(dist === best.dist &&
					(cluster < best.cluster ||
						(cluster === best.cluster &&
							compareAxialCoord(tc, toAxialCoord(best.tile.position)!) > 0)))
			) {
				best = { tile, dist, cluster }
			}
		}
		if (!best) return undefined
		return { tile: best.tile, urgency: jobBalance.offload.park }
	} finally {
		end?.()
	}
}

/**
 * Whether a maintenance `loadFromBurden` may take `good` into `vehicle`.
 *
 * Zone-browse loads are already line-filtered (`collectZoneLoadMatches`,
 * `zoneBrowseJobFromTileLooseLoad`); the maintenance path (`pickOffloadForTile`)
 * historically only checked transport room, so a free wheelbarrow could scoop a
 * mushroom no line sinks and wedge (real-game `soviet-gather-wedge`: wheelbarrow4
 * with `{mushrooms: 1}`). Gate on the segment allow-list: served lines when the
 * vehicle has any, else any line in the game (free pool vehicles must still only
 * take goods some line can sink). No lines at all → unrestricted.
 */
function vehicleMaintenanceLoadAllowsGood(
	game: Game,
	vehicle: Vehicle,
	good: GoodType
): boolean {
	const allowsOnLine = (line: FreightLineDefinition): boolean => {
		for (const segment of findGatherRouteSegments(line)) {
			if (gatherSegmentAllowsGoodTypeForSegment(line, segment, good)) return true
		}
		for (const segment of findDistributeRouteSegments(line)) {
			if (distributeSegmentAllowsGoodTypeForSegment(line, segment, good)) return true
		}
		return false
	}
	const served = vehicle.servedLines
	if (served.length > 0) return served.some(allowsOnLine)
	const allLines = [...game.freightLines]
	if (allLines.length === 0) return true
	return allLines.some(allowsOnLine)
}

function pickOffloadForTile(
	game: Game,
	tile: Tile,
	storage: Storage,
	vehicle: Vehicle
): { looseGood: LooseGood; urgency: number } | undefined {
	const available = tile.availableGoods
	if (available.length === 0) return undefined

	const roomFor = (g: LooseGood) => (storage.hasRoom(g.goodType as GoodType) ?? 0) > 0
	const lineAllows = (g: LooseGood) =>
		vehicleMaintenanceLoadAllowsGood(game, vehicle, g.goodType as GoodType)

	if (tile.content instanceof Alveolus) {
		const content = tile.content
		const coord = toAxialCoord(tile.position)!
		if (content.hive.movingGoods.get(coord)?.length) return undefined
		const looseGood = available.find(
			(g) =>
				roomFor(g) &&
				lineAllows(g) &&
				content.goodsRelations[g.goodType as GoodType]?.advertisement !== 'demand'
		)
		if (!looseGood) return undefined
		return { looseGood, urgency: jobBalance.offload.alveolusBlocked }
	}
	if (tile.zone?.type === 'residential') {
		const looseGood = available.find((g) => roomFor(g) && lineAllows(g))
		if (!looseGood) return undefined
		return { looseGood, urgency: jobBalance.offload.residentialTile }
	}
	if (tile.content instanceof UnBuiltLand && tile.content.site) {
		const looseGood = available.find((g) => roomFor(g) && lineAllows(g))
		if (!looseGood) return undefined
		return { looseGood, urgency: jobBalance.offload.projectTile }
	}
	return undefined
}

type LoadCandidate = {
	kind: 'load'
	tile: Tile
	pick: { looseGood: LooseGood; urgency: number }
}
type UnloadCandidate = { kind: 'unload'; tile: Tile; urgency: number }
type ParkCandidate = { kind: 'park'; tile: Tile; urgency: number }
type MaintenanceCandidate = LoadCandidate | UnloadCandidate | ParkCandidate

export function loadedStockCanEnterServedGatherLine(game: Game, vehicle: Vehicle): boolean {
	const goods = (Object.keys(vehicle.storage.stock) as GoodType[]).filter(
		(good) => vehicle.storage.available(good) > 0
	)
	if (goods.length === 0) return false
	const vehicleCoord = toAxialCoord(vehicle.effectivePosition)
	if (!vehicleCoord) return false
	for (const line of vehicle.servedLines) {
		for (const segment of findGatherRouteSegments(line)) {
			// On a non-cyclic line the gather load must be the first stop (index 0);
			// on a cyclic line the load stop can be any index (e.g. [bay, zone] puts
			// the load at index 1). Mirror `findBeginServiceActionableWork`.
			if (!line.cyclic && segment.loadStopIndex !== 0) continue
			const loadStop = line.stops[segment.loadStopIndex]
			const unloadStop = line.stops[segment.unloadStopIndex]
			if (!loadStop || !('zone' in loadStop)) continue
			if (!unloadStop) continue
			if (
				goods.some(
					(good) =>
						gatherSegmentAllowsGoodTypeForSegment(line, segment, good) &&
						gatherUnloadAnchorHiveDemandsGood(game, unloadStop, good)
				)
			) {
				return true
			}
		}
	}
	return false
}

function maintenanceCandidateUrgency(candidate: MaintenanceCandidate): number {
	return candidate.kind === 'load' ? candidate.pick.urgency : candidate.urgency
}

function maintenanceCandidateScore(candidate: MaintenanceCandidate, distance: number): number {
	return scoreVehicleCandidate({
		kind:
			candidate.kind === 'load'
				? 'maintenanceLoad'
				: candidate.kind === 'unload'
					? 'maintenanceUnload'
					: 'park',
		urgency: maintenanceCandidateUrgency(candidate),
		distance,
	}).score
}

function lineHopUrgencyForZoneSelection(
	selection?: Pick<VehicleZoneBrowseSelection, 'action' | 'priorityTier'>
): number {
	return selection
		? Math.max(jobBalance.vehicleHop, zoneBrowseUrgency(selection.action, selection.priorityTier))
		: jobBalance.vehicleHop
}

function isJointLineLoadCandidate(
	character: Character,
	vehicle: Vehicle,
	candidate: LoadCandidate
): boolean {
	const candidateCoord = toAxialCoord(candidate.tile.position)
	if (!candidateCoord) return false
	const traceAttempts: Array<Record<string, unknown>> | undefined = traces.vehicle(vehicle)
		.log
		? []
		: undefined
	for (const line of vehicle.servedLines) {
		for (const segment of findGatherRouteSegments(line)) {
			const stop = line.stops[segment.loadStopIndex]
			if (!stop || !('zone' in stop)) {
				traceAttempts?.push({
					// lineId removed
					line,
					segment,
					reason: 'load_stop_not_radius_zone',
				})
				continue
			}
			const selection = findVehicleZoneBrowseSelection(
				vehicle.game,
				character,
				vehicle,
				line,
				stop,
				vehicle.effectivePosition
			)
			if (selection?.action !== 'load') {
				traceAttempts?.push({
					// lineId removed
					line,
					stopIndex: line.stops.indexOf(stop),
					stop,
					reason: selection ? 'selection_not_load' : 'no_zone_selection',
					selectionAction: selection?.action,
					selectionGoodType: selection?.goodType,
				})
				continue
			}
			const selectionCoord = toAxialCoord(selection.targetTile.position)
			if (!selectionCoord || axial.key(selectionCoord) !== axial.key(candidateCoord)) {
				traceAttempts?.push({
					// lineId removed
					line,
					stopIndex: line.stops.indexOf(stop),
					stop,
					reason: 'selection_target_mismatch',
					selectionCoord,
					candidateCoord,
					selectionGoodType: selection.goodType,
				})
				continue
			}
			if (selection.goodType !== candidate.pick.looseGood.goodType) {
				traceAttempts?.push({
					// lineId removed
					line,
					stopIndex: line.stops.indexOf(stop),
					stop,
					reason: 'selection_good_mismatch',
					selectionGoodType: selection.goodType,
					candidateGoodType: candidate.pick.looseGood.goodType,
					candidateCoord,
				})
				continue
			}
			traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipJointLineLoad', {
				characterUid: debugObjectId(character) ?? '',
				// lineId removed
				line,
				stopIndex: line.stops.indexOf(stop),
				stop,
				goodType: selection.goodType,
				targetCoord: candidateCoord,
				selectionScore: selection.score,
				adSource: selection.adSource,
				priorityTier: selection.priorityTier,
			})
			return true
		}
	}
	traces.vehicle(vehicle).log?.('vehicleJob.maintenance.notJointLineLoad', {
		characterUid: debugObjectId(character) ?? '',
		targetCoord: candidateCoord,
		goodType: candidate.pick.looseGood.goodType,
		urgency: candidate.pick.urgency,
		attempts: traceAttempts,
	})
	return false
}

function vehicleServesTradeLine(vehicle: Vehicle): boolean {
	return vehicle.servedLines.some((line) => line.stops.some((stop) => 'trade' in stop))
}

/**
 * Profiled wrapper around {@link pickInitialVehicleServiceCandidate}: it contains unbounded
 * service-border pathfinding (`findPathForVehicleServiceBorder(..., Infinity)`), the most likely
 * remaining hotspot in maintenance planning. The span lets `profile.proposedJobs` attribute that
 * cost separately from the flood and the candidate scans.
 */
function profiledInitialVehicleServiceCandidate(
	game: Game,
	character: Character,
	vehicle: Vehicle
): ReturnType<typeof pickInitialVehicleServiceCandidate> {
	const end = profile.proposedJobs.begin?.('initialVehicleServiceCandidate', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
	}))
	try {
		return pickInitialVehicleServiceCandidate(game, character, vehicle)
	} finally {
		end?.()
	}
}

/**
 * Character-independent load + unload candidate discovery for a single vehicle. Depends only on the
 * vehicle's storage, board loose goods, content, and the reachability flood — none of which change on
 * intra-sweep ownership (operator/service/assignment). Cached per `(vehicle, candidateVersion)` so
 * the scans are computed once per version instead of once per (character × vehicle).
 */
type VehicleLoadUnloadCandidates = {
	load?: LoadCandidate
	loadDistance: number
	unload?: UnloadCandidate
	unloadDistance: number
}

const loadUnloadCandidatesCache = new GenerationCache<VehicleLoadUnloadCandidates>()

function pickLoadUnloadCandidatesForVehicle(
	game: Game,
	vehicle: Vehicle
): VehicleLoadUnloadCandidates {
	const key = debugObjectId(vehicle) ?? ''
	return loadUnloadCandidatesCache.getOrCompute(game, game.candidateVersion, key, () =>
		pickLoadUnloadCandidatesForVehicleUncached(game, vehicle)
	)
}

function pickLoadUnloadCandidatesForVehicleUncached(
	game: Game,
	vehicle: Vehicle
): VehicleLoadUnloadCandidates {
	const reachability = vehicleMaintenanceReachability(game, vehicle)
	const canReach = (tile: Tile) => maintenanceReachabilityCanReach(reachability, tile)
	const origin = toAxialCoord(vehicle.tile.position)!

	const loadScanEnd = profile.proposedJobs.begin?.('pickLoadTarget', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
	}))
	let load: LoadCandidate | undefined
	let loadDistance = Number.POSITIVE_INFINITY
	for (const tile of game.hex.tilesAround(origin, offloadRange)) {
		const tc = toAxialCoord(tile.position)!
		const dist = axial.distance(origin, tc)
		// Reorder: the cheap "is there anything to load here" check first, so the (comparatively)
		// expensive reachability lookup only runs for tiles that can actually yield a pick.
		const pick = pickOffloadForTile(game, tile, vehicle.storage, vehicle)
		if (!pick) continue
		if (!canReach(tile)) continue
		const candidate: LoadCandidate = { kind: 'load', tile, pick }
		if (
			dist < loadDistance ||
			(load &&
				dist === loadDistance &&
				compareAxialCoord(tc, toAxialCoord(load.tile.position)!) > 0)
		) {
			load = candidate
			loadDistance = dist
		}
	}
	loadScanEnd?.()

	const unloadPick = pickUnloadTargetForVehicle(game, vehicle, canReach)
	let unload: UnloadCandidate | undefined
	let unloadDistance = Number.POSITIVE_INFINITY
	if (unloadPick) {
		const tc = toAxialCoord(unloadPick.tile.position)!
		unload = { kind: 'unload', tile: unloadPick.tile, urgency: unloadPick.urgency }
		unloadDistance = axial.distance(origin, tc)
	}

	const result: VehicleLoadUnloadCandidates = { load, loadDistance, unload, unloadDistance }
	return result
}

/**
 * Picks the best maintenance target for `vehicle`. Load and unload candidates compete head-to-head
 * (path length is the same for both — `pathLength` is the operator's walk to the vehicle, not from
 * the vehicle to the target). Park is only considered when **no** load or unload candidate exists.
 */
function pickMaintenanceForVehicle(
	game: Game,
	vehicle: Vehicle,
	character: Character
): MaintenanceCandidate | undefined {
	const end = profile.proposedJobs.begin?.('pickMaintenanceForVehicle', () => ({
		vehicleUid: debugObjectId(vehicle) ?? '',
		characterUid: debugObjectId(character) ?? '',
	}))
	try {
		// `pickInitialVehicleServiceCandidate` is pure over (game, character, vehicle) — none of
		// which change during this call — yet it is consulted up to three times below. Evaluate it
		// lazily and reuse the result, so the unbounded anchor reachability it contains runs at most
		// once per (character, vehicle) instead of up to three times.
		let initialCandidate: ReturnType<typeof pickInitialVehicleServiceCandidate> | undefined
		let initialCandidateComputed = false
		const initialServiceCandidate = (): ReturnType<typeof pickInitialVehicleServiceCandidate> => {
			if (!initialCandidateComputed) {
				initialCandidateComputed = true
				initialCandidate = profiledInitialVehicleServiceCandidate(game, character, vehicle)
			}
			return initialCandidate
		}
		// Line-entry is higher priority than offload: a loaded free vehicle whose cargo is expected on
		// its affected line should enter/continue that line instead of emptying onto a tile. The
		// structural "could begin gather line from loaded cargo" check must not suppress maintenance
		// unless begin-service is actually actionable for this worker (path, unload anchor, zone load).
		// TODO(lines): we only consult the vehicle's AFFECTED line(s) here
		// (`loadedStockCanEnterServedGatherLine` walks `vehicle.servedLines`). To make a loaded good
		// genuinely useful, later scan ALL lines for one that demands it — not just the served ones.
		if (loadedStockCanEnterServedGatherLine(game, vehicle) && initialServiceCandidate()) {
			traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipLoadedCanEnterLine', {
				characterUid: debugObjectId(character) ?? '',
				stock: vehicle.storage.stock,
			})
			return undefined
		}
		const currentContent = vehicle.tile.content
		const currentLineCandidate =
			currentContent instanceof Alveolus && currentContent.action.type === 'road-fret'
				? initialServiceCandidate()
				: undefined
		const currentDistributeLoadCandidate =
			!!currentLineCandidate &&
			findDistributeRouteSegments(currentLineCandidate.line).some(
				(segment) =>
					segment.loadStopIndex ===
					currentLineCandidate.line.stops.indexOf(currentLineCandidate.stop)
			)
		if (currentDistributeLoadCandidate) {
			traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipForCurrentDistributeDock', {
				characterUid: debugObjectId(character) ?? '',
				// lineId removed
				stopIndex: currentLineCandidate.line.stops.indexOf(currentLineCandidate.stop),
			})
			return undefined
		}
		const {
			load: bestLoad,
			loadDistance: bestLoadDistance,
			unload: bestUnload,
			unloadDistance: bestUnloadDistance,
		} = pickLoadUnloadCandidatesForVehicle(game, vehicle)
		if (bestLoad || bestUnload) {
			// A loaded free vehicle must always be able to empty itself: `unloadToTile` (offload) is the
			// minimum fallback and must not be displaced by `loadFromBurden` (loading MORE goods), which
			// would otherwise win on distance and keep the vehicle loaded indefinitely.
			if (bestLoad && !vehicleHasStock(vehicle) && bestLoadDistance <= bestUnloadDistance) {
				if (
					vehicleServesTradeLine(vehicle) &&
					!isJointLineLoadCandidate(character, vehicle, bestLoad)
				) {
					traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipNonLineLoadForTradeVehicle', {
						characterUid: debugObjectId(character) ?? '',
						targetCoord: toAxialCoord(bestLoad.tile.position),
						goodType: bestLoad.pick.looseGood.goodType,
						urgency: bestLoad.pick.urgency,
					})
					if (!bestUnload) return undefined
				} else {
					traces.vehicle(vehicle).log?.('vehicleJob.maintenance.pick', {
						characterUid: debugObjectId(character) ?? '',
						kind: 'loadFromBurden',
						targetCoord: toAxialCoord(bestLoad.tile.position),
						goodType: bestLoad.pick.looseGood.goodType,
						urgency: bestLoad.pick.urgency,
						distance: bestLoadDistance,
						competingUnloadDistance: bestUnloadDistance,
					})
					return bestLoad
				}
			}
			if (bestUnload) {
				if (vehicleServesTradeLine(vehicle)) {
					traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipUnloadForTradeVehicle', {
						characterUid: debugObjectId(character) ?? '',
						targetCoord: toAxialCoord(bestUnload.tile.position),
						urgency: bestUnload.urgency,
						distance: bestUnloadDistance,
						competingLoadDistance: bestLoadDistance,
					})
					return undefined
				}
				traces.vehicle(vehicle).log?.('vehicleJob.maintenance.pick', {
					characterUid: debugObjectId(character) ?? '',
					kind: 'unloadToTile',
					targetCoord: toAxialCoord(bestUnload.tile.position),
					urgency: bestUnload.urgency,
					distance: bestUnloadDistance,
					competingLoadDistance: bestLoadDistance,
				})
				return bestUnload
			}
		}
		const lineCandidate = initialServiceCandidate()
		if (lineCandidate) {
			traces.vehicle(vehicle).log?.('vehicleJob.maintenance.skipParkForLineService', {
				characterUid: debugObjectId(character) ?? '',
				// lineId removed
				stopIndex: lineCandidate.line.stops.indexOf(lineCandidate.stop),
			})
			return undefined
		}
		const reachability = vehicleMaintenanceReachability(game, vehicle, character)
		const canReach = (tile: Tile) => maintenanceReachabilityCanReach(reachability, tile)
		const park = pickParkingTargetForVehicle(game, vehicle, canReach)
		if (park) {
			traces.vehicle(vehicle).log?.('vehicleJob.maintenance.pick', {
				characterUid: debugObjectId(character) ?? '',
				kind: 'park',
				targetCoord: toAxialCoord(park.tile.position),
				urgency: park.urgency,
			})
			return { kind: 'park', tile: park.tile, urgency: park.urgency }
		}
		return undefined
	} finally {
		end?.()
	}
}

function maintenanceCandidateToJob(
	candidate: MaintenanceCandidate,
	vehicle: Vehicle,
	path: AxialCoord[]
): VehicleOffloadJob {
	const tc = toAxialCoord(candidate.tile.position)!
	const targetCoord: AxialCoord = { q: tc.q, r: tc.r }
	const base = {
		job: 'vehicleOffload' as const,
		fatigue: 1,
		vehicle,
		targetCoord,
		approachPath: path,
		path,
	}
	if (candidate.kind === 'load') {
		return {
			...base,
			maintenanceKind: 'loadFromBurden',
			urgency: candidate.pick.urgency,
			looseGood: candidate.pick.looseGood,
		}
	}
	if (candidate.kind === 'unload') {
		return { ...base, maintenanceKind: 'unloadToTile', urgency: candidate.urgency }
	}
	return { ...base, maintenanceKind: 'park', urgency: candidate.urgency }
}

function maintenanceServiceToJob(
	service: VehicleMaintenanceService,
	vehicle: Vehicle,
	path: AxialCoord[]
): VehicleOffloadJob | undefined {
	const base = {
		job: 'vehicleOffload' as const,
		fatigue: 1,
		vehicle,
		targetCoord: service.targetCoord,
		approachPath: path,
		path,
	}
	if (service.kind === 'loadFromBurden') {
		if (service.looseGood.claimedBy !== undefined || service.looseGood.isRemoved) return undefined
		return {
			...base,
			maintenanceKind: 'loadFromBurden',
			urgency: jobBalance.offload.alveolusBlocked,
			looseGood: service.looseGood,
		}
	}
	if (service.kind === 'unloadToTile') {
		if (!vehicleHasStock(vehicle)) return undefined
		return { ...base, maintenanceKind: 'unloadToTile', urgency: jobBalance.offload.unloadToTile }
	}
	if (vehicleHasStock(vehicle)) return undefined
	return { ...base, maintenanceKind: 'park', urgency: jobBalance.offload.park }
}

function findVehicleOffloadJobApproach(
	game: Game,
	character: Character
): VehicleOffloadJob | undefined {
	traces.vehicle(character).log?.('vehicleJob.offload.entry', {
		characterUid: debugObjectId(character) ?? '',
		characterName: character.name,
		driving: character.driving,
		operates: !!character.operates,
		vehicleCount: [...game.vehicles].length,
	})
	if (character.driving) return undefined
	if (character.operates) return undefined
	// A global dock-movement gate would starve the resume of an in-progress maintenance service
	// (e.g. a loaded vehicle stuck in `unloadToTile`) whenever ANY hive has an active dock convey.
	// Compute it once and apply it ONLY to NEW `loadFromBurden` maintenance (which competes with the
	// dock convey for loose goods) — never to resume, `park`, or `unloadToTile`.
	const dockMovementActive = hasActiveVehicleDockMovement(game)

	const characterCoord = toAxialCoord(character.position)
	if (!characterCoord) return undefined

	let best:
		| {
				score: number
				vehicle: Vehicle
				candidate: MaintenanceCandidate
		  }
		| undefined

	for (const vehicle of game.vehicles) {
		if (!isLineFreightVehicleType(vehicle.vehicleType)) continue
		if (!vehicleHasNoOtherOperator(game, vehicle, character)) {
			traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.otherOperator', {
				characterUid: debugObjectId(character) ?? '',
				vehicleUid: debugObjectId(vehicle) ?? '',
				stock: vehicle.storage.stock,
			})
			continue
		}

		// Phase 0 (pathfind-to-score → hex-distance score): the per-vehicle `findPathForCharacter`
		// here was the dominant remaining cost (O(V) unbounded A* per re-plan, only to read `.length`
		// for scoring). Score by O(1) hex distance and defer the real pathfind to the winner only.
		const vehicleCoord = axial.round(toAxialCoord(vehicle.effectivePosition)!)
		const distance = axial.distance(characterCoord, vehicleCoord)

		const service = vehicle.service
		if (isVehicleMaintenanceService(service)) {
			// `maintenanceServiceToJob` is called only for its validity check + urgency; the returned
			// job is discarded (the winner is rebuilt below). The path arg is therefore irrelevant.
			const job = maintenanceServiceToJob(service, vehicle, [])
			if (!job) {
				traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.maintenanceNoJob', {
					characterUid: debugObjectId(character) ?? '',
					vehicleUid: debugObjectId(vehicle) ?? '',
					serviceKind: service.kind,
					stock: vehicle.storage.stock,
				})
				continue
			}
			const tile = game.hex.getTile(service.targetCoord)
			if (!tile) continue
			// Single arbitrary resume target — no need for a flood. A direct bounded path search is
			// both cheaper and semantically identical to `maintenanceReachabilityCanReach` (same-hex
			// shortcut + service-border A* for blocking targets).
			const targetCoord = axial.round(toAxialCoord(tile.position)!)
			const reachable =
				axial.key(vehicleCoord) === axial.key(targetCoord) ||
				!!game.hex.findPathForVehicleServiceBorder(vehicleCoord, tile.position, maxWalkTime)
			if (!reachable) {
				traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.maintenanceUnreachable', {
					characterUid: debugObjectId(character) ?? '',
					vehicleUid: debugObjectId(vehicle) ?? '',
					serviceKind: service.kind,
				})
				continue
			}
			const candidate: MaintenanceCandidate =
				service.kind === 'loadFromBurden'
					? {
							kind: 'load',
							tile,
							pick: { looseGood: service.looseGood, urgency: job.urgency },
						}
					: service.kind === 'park'
						? {
								kind: 'park',
								tile,
								urgency: job.urgency,
							}
						: {
								kind: 'unload',
								tile,
								urgency: job.urgency,
							}
			const score = maintenanceCandidateScore(candidate, distance)
			if (!best || score > best.score) best = { score, vehicle, candidate }
			continue
		}
		if (isVehicleLineService(service)) {
			if (vehicle.isDocked && dockedVehicleHasPendingDockWork(vehicle)) continue
			if (projectedLineStopForVehicleHop(game, character, vehicle)) {
				traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.lineHasHop', {
					characterUid: debugObjectId(character) ?? '',
					vehicleUid: debugObjectId(vehicle) ?? '',
					stock: vehicle.storage.stock,
					isDocked: vehicle.isDocked,
				})
				continue
			}
			const reachability = vehicleMaintenanceReachability(game, vehicle, character)
			const candidate = pickParkingTargetForVehicle(game, vehicle, (tile) =>
				maintenanceReachabilityCanReach(reachability, tile)
			)
			if (!candidate) {
				traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.lineNoParkTarget', {
					characterUid: debugObjectId(character) ?? '',
					vehicleUid: debugObjectId(vehicle) ?? '',
					stock: vehicle.storage.stock,
					isDocked: vehicle.isDocked,
				})
				continue
			}
			const maintenanceCandidate: ParkCandidate = {
				kind: 'park',
				tile: candidate.tile,
				urgency: candidate.urgency,
			}
			const score = maintenanceCandidateScore(maintenanceCandidate, distance)
			if (!best || score > best.score) {
				best = { score, vehicle, candidate: maintenanceCandidate }
			}
			continue
		}
		if (service) continue

		const candidate = pickMaintenanceForVehicle(game, vehicle, character)
		if (!candidate) {
			traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.noMaintenanceCandidate', {
				characterUid: debugObjectId(character) ?? '',
				vehicleUid: debugObjectId(vehicle) ?? '',
				stock: vehicle.storage.stock,
				hasStock: vehicleHasStock(vehicle),
				servedLines: vehicle.servedLines.length,
			})
			continue
		}
		// Only NEW `loadFromBurden` maintenance competes with the dock convey for loose goods, so
		// it is the only candidate the dock-movement gate should suppress. `park` (empty vehicle
		// moving off a burdened tile) and `unloadToTile` (dropping cargo) are always safe and must
		// not be gated — gating them wedges empty/loaded vehicles whenever a dock convey is active.
		if (dockMovementActive && candidate.kind === 'load') {
			traces.vehicle(vehicle).log?.('vehicleJob.offload.approach.skip.dockMovementGatedLoad', {
				characterUid: debugObjectId(character) ?? '',
				vehicleUid: debugObjectId(vehicle) ?? '',
				stock: vehicle.storage.stock,
			})
			continue
		}
		if (candidate.kind === 'load' && isJointLineLoadCandidate(character, vehicle, candidate)) {
			continue
		}
		const score = maintenanceCandidateScore(candidate, distance)
		if (!best || score > best.score) best = { score, vehicle, candidate }
	}
	if (!best) {
		traces.vehicle(character).log?.('vehicleJob.offload.approach.none', {
			characterUid: debugObjectId(character) ?? '',
			dockMovementActive,
		})
		return undefined
	}
	// Deferred real path — computed once for the winner (Phase 0). If the hex-closest vehicle is
	// walled off, this returns undefined and the character wanders (self-correcting, same trade-off
	// as `tailorProposedJob`).
	const vehicleCoord = axial.round(toAxialCoord(best.vehicle.effectivePosition)!)
	const sameVehicleHex = axial.key(axial.round(characterCoord)) === axial.key(vehicleCoord)
	const approachEnd = profile.proposedJobs.begin?.('approachPath', () => ({
		vehicleUid: debugObjectId(best.vehicle) ?? '',
	}))
	try {
		const pathToVehicle = sameVehicleHex
			? []
			: game.hex.findPathForCharacter(
					character.tile.position,
					vehicleCoord,
					character,
					maxWalkTime,
					true
				)
		if (!pathToVehicle) return undefined
		return maintenanceCandidateToJob(best.candidate, best.vehicle, pathToVehicle)
	} finally {
		approachEnd?.()
	}
}

function findVehicleOffloadJobDriving(
	game: Game,
	character: Character
): VehicleOffloadJob | undefined {
	const vehicle = character.operates
	if (!vehicle) return undefined
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	if (isVehicleLineService(vehicle.service)) return undefined
	// Respect the current maintenance run: switching mid-script (e.g. picking a fresh `load`
	// while still dropping the previous one) cancels the active job and leaves stock stranded.
	// The planner re-picks naturally on the next turn after the script offboards.
	if (isVehicleMaintenanceService(vehicle.service)) return undefined

	const candidate = pickMaintenanceForVehicle(game, vehicle, character)
	if (!candidate) return undefined
	if (candidate.kind === 'load' && isJointLineLoadCandidate(character, vehicle, candidate)) {
		return undefined
	}
	const tc = toAxialCoord(candidate.tile.position)!
	const here = toAxialCoord(character.position)!
	const sameTile = axial.key(tc) === axial.key(here)
	const pathToTile = game.hex.findPathForVehicleServiceBorder(
		character.position,
		candidate.tile.position,
		maxWalkTime
	)
	if (!pathToTile && !sameTile) return undefined
	return maintenanceCandidateToJob(candidate, vehicle, [])
}

/** Idle wheelbarrows may propose maintenance offload for burdened tiles within {@link offloadRange}. */
export function findVehicleOffloadJob(
	game: Game,
	character: Character
): VehicleOffloadJob | undefined {
	const end = profile.proposedJobs.begin?.('findVehicleOffloadJob', () => ({
		characterUid: debugObjectId(character) ?? '',
		driving: character.driving,
		operatesUid: debugObjectId(character.operates),
	}))
	try {
		if (character.driving) return findVehicleOffloadJobDriving(game, character)
		return findVehicleOffloadJobApproach(game, character)
	} finally {
		end?.()
	}
}

function findAdvertisedVehicleOffloadJob(
	game: Game,
	character: Character
): VehicleWorkPick | undefined {
	if (character.driving) return undefined
	if (character.operates) return undefined
	const characterCoord = toAxialCoord(character.position)
	if (!characterCoord) return undefined
	let best:
		| {
				score: number
				vehicle: Vehicle
				proposed: VehicleProposedJob & { job: 'vehicleOffload' }
		  }
		| undefined
	for (const vehicle of game.vehicles) {
		if (!isLineFreightVehicleType(vehicle.vehicleType)) continue
		if (!vehicleHasNoOtherOperator(game, vehicle, character)) continue

		// Phase 0 (pathfind-to-score → hex-distance score): the per-vehicle `findPathForCharacter`
		// here was the un-instrumented ~1s/call hotspot in `collectVehicleWorkPicks` (its only use was
		// `pathToVehicle.length` for scoring). Score by O(1) hex distance and defer the real pathfind
		// to the winner only.
		const vehicleCoord = axial.round(toAxialCoord(vehicle.effectivePosition)!)
		const distance = axial.distance(characterCoord, vehicleCoord)

		for (const proposed of collectVehicleAdvertisedJobs(game, vehicle)) {
			if (proposed.source.kind !== 'vehicle') continue
			if (proposed.job !== 'vehicleOffload') continue
			// A loaded line-service vehicle's `unloadToTile` is UI-only: executing it would flow into
			// `allocateVehicleServiceForJob`, which throws "line service already active" for non-park
			// maintenance and re-wedges the vehicle. Its `park` fallback (empty, docked) stays executable.
			if (isVehicleLineService(vehicle.service) && proposed.maintenanceKind === 'unloadToTile')
				continue
			const score = proposedJobScore(proposed, distance)
			if (!best || score > best.score)
				best = {
					score,
					vehicle,
					proposed: proposed as VehicleProposedJob & { job: 'vehicleOffload' },
				}
		}
	}
	if (!best) return undefined
	// Deferred real path — computed once for the winner (Phase 0). A walled-off winner returns
	// undefined and the character falls through (self-correcting, same trade-off as `tailorProposedJob`).
	const vehicleCoord = axial.round(toAxialCoord(best.vehicle.effectivePosition)!)
	const sameVehicleHex = axial.key(axial.round(characterCoord)) === axial.key(vehicleCoord)
	const pathToVehicle = sameVehicleHex
		? []
		: game.hex.findPathForCharacter(
				character.tile.position,
				vehicleCoord,
				character,
				maxWalkTime,
				true
			)
	if (!pathToVehicle) return undefined
	const job: VehicleOffloadJob = {
		...best.proposed,
		approachPath: pathToVehicle,
		path: pathToVehicle,
	}
	return { job, targetTile: best.vehicle.tile }
}

export function lineFreightVehicleType(): LineFreightVehicleType {
	return lineFreightVehicleTypes[0]
}

/** Walk to a line-freight wheelbarrow (planner prelude; merged into {@link findVehicleHopJob}). */
export function findVehicleApproachJob(
	game: Game,
	character: Character
): { vehicle: Vehicle; path: AxialCoord[] } | undefined {
	if (character.driving) return undefined
	if (character.operates) return undefined
	let best:
		| { vehicle: Vehicle; path: AxialCoord[]; len: number; score: number; urgency: number }
		| undefined
	for (const vehicle of game.vehicles) {
		if (!isLineFreightVehicleType(vehicle.vehicleType)) continue
		if (!vehicleHasNoOtherOperator(game, vehicle, character)) continue
		const service = vehicle.service
		if (isVehicleMaintenanceService(service)) continue
		let urgency = Math.max(jobBalance.vehicleHop, jobBalance.vehicleApproach)
		if (isVehicleLineService(service)) {
			if (vehicleStockCount(vehicle) > 0) {
				urgency = Math.max(urgency, jobBalance.convey + 0.5)
			}
			// Discovery is read-only: dock completion/advancement is handled by `vehicleHopPrepare`.
			if (vehicle.isDocked && 'anchor' in service.stop) {
				if (dockedVehicleHasPendingDockWork(vehicle)) continue
				if (!nextLineStopAfterCurrent(game, vehicle)) continue
			}
		} else {
			if (vehicle.servedLines.length === 0) continue
			const pick = pickInitialVehicleServiceCandidate(game, character, vehicle)
			if (!pick) continue
			urgency = Math.max(urgency, pick.urgency)
		}
		const sameVehicleHex =
			axial.key(axial.round(toAxialCoord(character.position)!)) ===
			axial.key(axial.round(toAxialCoord(vehicle.effectivePosition)!))
		const vehicleCoord = axial.round(toAxialCoord(vehicle.effectivePosition)!)
		// punctual must be true: false stops one hex short of the vehicle, breaking onboarding.
		// Target the rounded effective position, not `vehicle.tile`: border service can resolve the
		// tile to an adjacent service side while boarding checks the effective hex.
		const path = sameVehicleHex
			? []
			: game.hex.findPathForCharacter(
					character.tile.position,
					vehicleCoord,
					character,
					maxWalkTime,
					true
				)
		if (!path) continue
		const len = path.length
		const score = urgency / (len + 1)
		if (
			!best ||
			score > best.score ||
			(score === best.score && urgency > best.urgency) ||
			(score === best.score && urgency === best.urgency && len < best.len)
		) {
			best = { vehicle, path, len, score, urgency }
		}
	}
	if (!best) return undefined
	return { vehicle: best.vehicle, path: best.path }
}

/** Attach initial line service while already operating the vehicle (merged into {@link findVehicleHopJob}). */
export function findVehicleBeginServiceLeg(
	game: Game,
	character: Character
):
	| {
			stopIndex: number
			line: FreightLineDefinition
			stop: FreightStop
			urgency: number
	  }
	| undefined {
	if (!character.driving || !character.operates) return undefined
	const vehicle = character.operates
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	if (isVehicleLineService(vehicle.service)) return undefined
	if (isVehicleMaintenanceService(vehicle.service)) return undefined
	if (vehicle.servedLines.length === 0) return undefined
	const pick = pickInitialVehicleServiceCandidate(game, character, vehicle)
	if (!pick) return undefined
	return {
		stopIndex: pick.line.stops.indexOf(pick.stop),
		line: pick.line,
		stop: pick.stop,
		urgency: pick.urgency,
	}
}

/** Same as {@link findVehicleBeginServiceLeg}, as a `vehicleHop` plan with {@link VehicleHopJob.needsBeginService}. */
export function findVehicleBeginServiceJob(
	game: Game,
	character: Character
): VehicleHopJob | undefined {
	const leg = findVehicleBeginServiceLeg(game, character)
	if (!leg) return undefined
	return {
		job: 'vehicleHop',
		urgency: leg.urgency,
		fatigue: 1,

		line: leg.line,
		stopIndex: leg.stopIndex,
		path: [],
		approachPath: [],
		dockEnter: false,
		needsBeginService: true,
	}
}

function zoneBrowseJobFromTileLooseLoad(
	game: Game,
	character: Character
): ZoneBrowseJob | undefined {
	if (!character.driving || !character.operates) return undefined
	const vehicle = character.operates
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	const svc = vehicle.service
	if (!isVehicleLineService(svc)) return undefined
	if (!('zone' in svc.stop)) return undefined
	const hiveNeeds = aggregateHiveNeedTypes(game)
	const selectable = gatherSelectableGoodTypes(svc.line, hiveNeeds).filter((good) =>
		gatherSegmentAllowsGoodType(svc.line, good)
	)
	const loose = game.hex.looseGoods.getGoodsAt(character.tile.position)
	const storage = vehicle.storage
	const utility = zoneBrowseUtilityContext(game, vehicle, svc.line, svc.stop)
	const downstreamNeed = utility?.remainingNeededGoods ?? {}
	const pick = loose.find(
		(g) =>
			g.claimedBy === undefined &&
			!g.isRemoved &&
			selectable.includes(g.goodType as GoodType) &&
			storage.hasRoom(g.goodType as GoodType) > 0 &&
			(downstreamNeed[g.goodType as GoodType] ?? 1) > 0
	)
	if (!pick) return undefined
	const tc = toAxialCoord(character.tile.position)!
	const adSource = inferZoneLoadAdSource(character.tile)
	const priorityTier = zoneBrowseLoadPriorityTier(adSource)
	const room = vehicle.storage.hasRoom(pick.goodType as GoodType) ?? 0
	const need = downstreamNeed[pick.goodType as GoodType] ?? 0
	const quantity = room > 0 ? Math.min(room, Math.max(1, need)) : 0
	if (quantity <= 0) return undefined
	return {
		job: 'zoneBrowse',
		urgency: zoneBrowseUrgency('load', priorityTier),
		fatigue: 1,
		vehicle,
		// lineId removed
		stopIndex: svc.line.stops.indexOf(svc.stop),
		line: svc.line,
		stop: svc.stop,
		path: [],
		approachPath: [],
		zoneBrowseAction: 'load',
		goodType: pick.goodType as GoodType,
		quantity,
		targetCoord: tc,
		adSource,
		priorityTier,
	}
}

/**
 * Same-tile construction provide when {@link pickVehicleZoneBrowseSelection} yields no pick (e.g. gather
 * lines without distribute segments) but surplus cargo can still satisfy an adjacent standalone site.
 */
function zoneBrowseJobFromConstructionProvide(
	game: Game,
	character: Character
): ZoneBrowseJob | undefined {
	if (!character.driving || !character.operates) return undefined
	const vehicle = character.operates
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	const svc = vehicle.service
	if (!isVehicleLineService(svc)) return undefined
	if (!('zone' in svc.stop)) return undefined

	const utility = zoneBrowseUtilityContext(game, vehicle, svc.line, svc.stop)
	if (!utility) return undefined
	if (
		findGatherRouteSegments(svc.line).some((segment) => segment.loadStopIndex === utility.stopIndex)
	) {
		return undefined
	}

	const site = freightConstructionDemandTarget(character.tile.content)
	if (!site || site.destroyed || site.isReady) return undefined
	const remaining = site.effectiveRemainingNeeds
	const goodTypes = (Object.keys(remaining) as GoodType[]).filter((g) => (remaining[g] ?? 0) > 0)
	goodTypes.sort()
	for (const goodType of goodTypes) {
		const need = remaining[goodType] ?? 0
		if (need <= 0) continue
		const rawAvail = vehicle.storage.available(goodType)
		const surplus = utility.surplusLoadedGoods[goodType] ?? 0
		const avail = Math.min(rawAvail, surplus)
		if (avail <= 0) continue
		const room = site.storage.hasRoom(goodType) ?? 0
		if (room <= 0) continue
		const quantity = Math.min(need, avail, room)
		if (quantity <= 0) continue
		const tc = toAxialCoord(character.tile.position)!
		return {
			job: 'zoneBrowse',
			urgency: zoneBrowseUrgency('provide', 'pureOffload'),
			fatigue: 1,
			vehicle,
			// lineId removed
			stopIndex: svc.line.stops.indexOf(svc.stop),
			line: svc.line,
			stop: svc.stop,
			path: [],
			approachPath: [],
			zoneBrowseAction: 'provide',
			goodType,
			quantity,
			targetCoord: tc,
			adSource: 'project',
			priorityTier: 'pureOffload',
		}
	}
	return undefined
}

export function findZoneBrowseJob(game: Game, character: Character): ZoneBrowseJob | undefined {
	const end = profile.proposedJobs.begin?.('findZoneBrowseJob', () => ({
		characterUid: debugObjectId(character) ?? '',
		operatesUid: debugObjectId(character.operates),
	}))
	try {
		const vehicle = character.operates
		if (!vehicle) return undefined
		if (!characterCanUseLinkedVehicleHere(character, vehicle)) return undefined
		if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
		const svc = vehicle.service
		if (!isVehicleLineService(svc)) return undefined
		if ('zone' in svc.stop) {
			const selection = pickVehicleZoneBrowseSelection(game, character, vehicle, svc.line, svc.stop)
			if (selection) {
				return {
					job: 'zoneBrowse',
					urgency: zoneBrowseUrgency(selection.action, selection.priorityTier),
					fatigue: 1,
					vehicle,
					// lineId removed
					stopIndex: svc.line.stops.indexOf(svc.stop),
					line: svc.line,
					stop: svc.stop,
					path: selection.path,
					approachPath: [],
					zoneBrowseAction: selection.action,
					goodType: selection.goodType,
					quantity: selection.quantity ?? 1,
					targetCoord: toAxialCoord(selection.targetTile.position)!,
					adSource: selection.adSource,
					priorityTier: selection.priorityTier,
				}
			}
			const construction = zoneBrowseJobFromConstructionProvide(game, character)
			if (construction) return construction
		}
		return zoneBrowseJobFromTileLooseLoad(game, character)
	} finally {
		end?.()
	}
}

/** @internal Tests / diagnostics; same tile loose load surfaced as {@link findZoneBrowseJob}. */
export function findLoadOntoVehicleJob(
	game: Game,
	character: Character
): ZoneBrowseJob | undefined {
	return zoneBrowseJobFromTileLooseLoad(game, character)
}

/** Bay-anchor hive unload is primarily convey-driven; not a planner job (see {@link UnloadFromVehicleProbe}). */
export function findUnloadFromVehicleJob(
	_game: Game,
	character: Character
): UnloadFromVehicleProbe | undefined {
	if (!character.driving || !character.operates) return undefined
	const vehicle = character.operates
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	const svc = vehicle.service
	if (!isVehicleLineService(svc)) return undefined
	const { line, stop } = svc
	if (!('anchor' in stop)) return undefined
	const content = character.tile.content as Alveolus | undefined
	if (!content || !('hive' in content) || !content.hive) return undefined
	if (!freightStopAnchorMatchesAlveolus(stop.anchor, content)) return undefined
	const stopIdx = line.stops.findIndex((s) => line.stops.indexOf(s) === line.stops.indexOf(stop))
	if (stopIdx < 0) return undefined
	const segment = findGatherRouteSegments(line).find((seg) => seg.unloadStopIndex === stopIdx)
	if (!segment) return undefined
	if (!('storage' in content) || !content.storage) return undefined
	for (const goodType of Object.keys(vehicle.storage.stock) as GoodType[]) {
		const avail = vehicle.storage.available(goodType)
		if (avail <= 0) continue
		if (!gatherSegmentAllowsGoodTypeForSegment(line, segment, goodType)) continue
		const room = content.storage.hasRoom(goodType) ?? 0
		if (room <= 0) continue
		const quantity = Math.min(avail, room)
		if (quantity <= 0) continue
		return {
			job: 'unloadFromVehicle',
			urgency: jobBalance.unloadFromVehicle,
			fatigue: 1,
			goodType,
			quantity,
			path: [],
		}
	}
	return undefined
}

/**
 * @internal Diagnostics helper: filters {@link findZoneBrowseJob} to `zoneBrowseAction: 'provide'`.
 * Logs when a standalone construction site could consume vehicle stock but the wheelbarrow has no line service.
 */
export function findProvideFromVehicleJob(
	game: Game,
	character: Character
): ZoneBrowseJob | undefined {
	if (!character.driving || !character.operates) return undefined
	const vehicle = character.operates
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	const siteEarly = character.tile.content
	if (
		(() => {
			const site = freightConstructionDemandTarget(siteEarly)
			return !!site && !site.destroyed && !site.isReady
		})() &&
		vehicle.service &&
		!isVehicleLineService(vehicle.service)
	) {
		traces.vehicle(vehicle).log?.('vehicleJob.provideFromVehicle.skippedNoLineService', {})
	}
	const job = findZoneBrowseJob(game, character)
	return job?.zoneBrowseAction === 'provide' ? job : undefined
}

function findVehicleHopJobLineHop(game: Game, character: Character): VehicleHopJob | undefined {
	const vehicle = character.operates
	if (!vehicle) return undefined
	if (!characterCanUseLinkedVehicleHere(character, vehicle)) return undefined
	if (!isLineFreightVehicleType(vehicle.vehicleType)) return undefined
	const service = vehicle.service
	if (!isVehicleLineService(service)) return undefined
	const projected = projectedLineStopForVehicleHop(game, character, vehicle)
	if (!projected) return undefined
	const { line, stop } = projected
	if (line.stops.indexOf(stop) === service.line.stops.indexOf(service.stop) && 'zone' in stop)
		return undefined
	let path: AxialCoord[] = []
	let zoneBrowseAction: VehicleHopJob['zoneBrowseAction']
	let goodType: VehicleHopJob['goodType']
	let quantity: VehicleHopJob['quantity']
	let targetCoord: VehicleHopJob['targetCoord']
	if ('zone' in stop) {
		const selection = pickVehicleZoneBrowseSelection(game, character, vehicle, line, stop)
		if (!selection) return undefined
		path = selection.path
		zoneBrowseAction = selection.action
		goodType = selection.goodType
		quantity = selection.quantity
		targetCoord = toAxialCoord(selection.targetTile.position)!
		return {
			job: 'vehicleHop',
			urgency: lineHopUrgencyForZoneSelection(selection),
			fatigue: 1,
			vehicle,
			// lineId removed
			line,
			stopIndex: line.stops.indexOf(stop),
			stop,
			path,
			approachPath: [],
			dockEnter: 'anchor' in stop,
			zoneBrowseAction,
			goodType,
			quantity,
			targetCoord,
			adSource: selection.adSource,
			priorityTier: selection.priorityTier,
		}
	} else {
		const targetPos = freightStopMovementTarget(game, character, line, stop)
		if (!targetPos) return undefined
		const startPos = axial.round(toAxialCoord(character.position)!)
		path = game.hex.findPathForVehicleServiceBorderUnbounded(startPos, targetPos) ?? []
		if (path.length === 0 && 'trade' in stop) {
			traces.vehicle(vehicle).log?.('vehicleJob.tradeStop.virtualPath', {
				characterUid: debugObjectId(character) ?? '',
				// lineId removed
				line,
				stopIndex: line.stops.indexOf(stop),
				stop,
				startCoord: startPos,
				targetCoord: axial.round(toAxialCoord(targetPos)!),
			})
			return {
				job: 'vehicleHop',
				urgency: jobBalance.vehicleHop,
				fatigue: 1,
				vehicle,
				// lineId removed
				line,
				stopIndex: line.stops.indexOf(stop),
				stop,
				path,
				approachPath: [],
				dockEnter: false,
			}
		}
		// Use rounded hex, not raw fractional keys: foot/vehicle position on a tile must match the
		// anchor tile even when sub-hex coords differ from the tile center.
		const sameHex = axial.key(startPos) === axial.key(axial.round(toAxialCoord(targetPos)!))
		if (path.length === 0 && !sameHex) return undefined
	}
	return {
		job: 'vehicleHop',
		urgency: jobBalance.vehicleHop,
		fatigue: 1,
		vehicle,
		// lineId removed
		line,
		stopIndex: line.stops.indexOf(stop),
		stop,
		path,
		approachPath: [],
		dockEnter: 'anchor' in stop,
		zoneBrowseAction,
		goodType,
		quantity,
		targetCoord,
	}
}

/**
 * Line-hop (and merged approach / begin-service preludes). Planner-visible vehicle movement along a line;
 * walking to the wheelbarrow and attaching {@link Vehicle.service} are script preludes, not separate jobs.
 */
export function findVehicleHopJob(game: Game, character: Character): VehicleHopJob | undefined {
	const end = profile.proposedJobs.begin?.('findVehicleHopJob', () => ({
		characterUid: debugObjectId(character) ?? '',
		driving: character.driving,
		operatesUid: debugObjectId(character.operates),
	}))
	try {
		const lineHop = findVehicleHopJobLineHop(game, character)
		if (lineHop) return lineHop

		const beginLeg = findVehicleBeginServiceLeg(game, character)
		if (beginLeg) {
			const vehicle = character.operates
			return {
				job: 'vehicleHop',
				urgency: beginLeg.urgency,
				fatigue: 1,
				vehicle,
				stopIndex: beginLeg.stopIndex,
				line: beginLeg.line,
				stop: beginLeg.stop,
				path: [],
				approachPath: [],
				dockEnter: false,
				needsBeginService: true,
			}
		}

		const approach = findVehicleApproachJob(game, character)
		if (!approach) return undefined
		const vehicle = approach.vehicle
		if (!vehicle) return undefined
		const service = vehicle.service
		if (isVehicleMaintenanceService(service)) return undefined
		const dockedNextStop =
			isVehicleLineService(service) &&
			vehicle.isDocked &&
			'anchor' in service.stop &&
			!dockedVehicleHasPendingDockWork(vehicle)
				? nextLineStopAfterCurrent(game, vehicle)
				: undefined
		const pick =
			dockedNextStop ??
			(isVehicleLineService(service)
				? projectedLineStopForVehicleHop(game, character, vehicle)
				: pickInitialVehicleServiceCandidate(game, character, vehicle))
		if (!pick) return undefined
		const needsBeginService = !isVehicleLineService(service)
		let path: AxialCoord[] = []
		let zoneBrowseAction: VehicleHopJob['zoneBrowseAction']
		let goodType: VehicleHopJob['goodType']
		let quantity: VehicleHopJob['quantity']
		let targetCoord: VehicleHopJob['targetCoord']
		let adSource: VehicleHopJob['adSource']
		let priorityTier: VehicleHopJob['priorityTier']
		let zoneSelection: Pick<VehicleZoneBrowseSelection, 'action' | 'priorityTier'> | undefined
		if ('zone' in pick.stop) {
			const selection = pickVehicleZoneBrowseSelection(
				game,
				character,
				vehicle,
				pick.line,
				pick.stop,
				vehicle.effectivePosition
			)
			if (!selection) return undefined
			path = selection.path
			zoneBrowseAction = selection.action
			goodType = selection.goodType
			quantity = selection.quantity
			targetCoord = toAxialCoord(selection.targetTile.position)!
			adSource = selection.adSource
			priorityTier = selection.priorityTier
			zoneSelection = selection
		} else {
			const targetPos = freightStopMovementTarget(game, character, pick.line, pick.stop)
			if (targetPos) {
				const startPos = axial.round(toAxialCoord(vehicle.effectivePosition)!)
				const targetHex = axial.round(toAxialCoord(targetPos)!)
				const routePath = game.hex.findPathForVehicleServiceBorderUnbounded(startPos, targetPos)
				if (routePath) {
					path = routePath
				} else if ('trade' in pick.stop) {
					path = []
					traces.vehicle(vehicle).log?.('vehicleJob.tradeStop.virtualPath', {
						characterUid: debugObjectId(character) ?? '',
						// lineId removed
						stopIndex: pick.line.stops.indexOf(pick.stop),
						startCoord: startPos,
						targetCoord: targetHex,
					})
				} else if (axial.key(startPos) !== axial.key(targetHex)) {
					return undefined
				}
			}
		}
		const beginServiceUrgency =
			'urgency' in pick && typeof pick.urgency === 'number' ? pick.urgency : 0
		return {
			job: 'vehicleHop',
			urgency: Math.max(
				jobBalance.vehicleHop,
				jobBalance.vehicleApproach,
				beginServiceUrgency,
				lineHopUrgencyForZoneSelection(zoneSelection)
			),
			fatigue: 1,

			vehicle,
			// lineId removed
			stopIndex: pick.line.stops.indexOf(pick.stop),
			line: pick.line,
			stop: pick.stop,
			path,
			dockEnter: 'anchor' in pick.stop,
			approachPath: approach.path,
			...(zoneBrowseAction ? { zoneBrowseAction } : {}),
			...(goodType ? { goodType } : {}),
			...(quantity !== undefined ? { quantity } : {}),
			...(targetCoord ? { targetCoord } : {}),
			...(adSource ? { adSource } : {}),
			...(priorityTier ? { priorityTier } : {}),
			...(needsBeginService ? { needsBeginService } : {}),
		}
	} finally {
		end?.()
	}
}

export interface VehicleWorkPick {
	readonly job: VehicleHopJob | ZoneBrowseJob | VehicleOffloadJob
	readonly targetTile: Tile
}

function hasVehicleZoneTransferPayload(job: VehicleHopJob | ZoneBrowseJob): boolean {
	if (job.zoneBrowseAction !== 'load' && job.zoneBrowseAction !== 'provide') return false
	if (!job.goodType) return false
	if (!job.targetCoord || !toAxialCoord(job.targetCoord)) return false
	return true
}

export function isCompleteVehicleWorkPick(pick: VehicleWorkPick): boolean {
	const { job } = pick
	if (job.job === 'zoneBrowse') return hasVehicleZoneTransferPayload(job)
	if (job.job !== 'vehicleHop') return true
	if (job.zoneBrowseAction === undefined) return true
	return hasVehicleZoneTransferPayload(job)
}

function describeVehicleService(vehicle: Vehicle): Record<string, unknown> | undefined {
	return isVehicleLineService(vehicle.service)
		? {
				kind: 'line' as const,
				lineId: debugObjectId(vehicle.service.line),
				stopIndex: vehicle.service.line.stops.indexOf(vehicle.service.stop),
				docked: vehicle.service.docked,
			}
		: isVehicleMaintenanceService(vehicle.service)
			? { kind: 'maintenance' as const, maintenanceKind: vehicle.service.kind }
			: undefined
}

const noVehicleWorkTraceKeys = new WeakMap<Character, string>()

function traceNoVehicleWorkPicks(game: Game, character: Character): void {
	const sink = traces.vehicle(character)
	if (!sink.log) return
	const relevant = [...game.vehicles]
		.filter((vehicle) => isLineFreightVehicleType(vehicle.vehicleType) && !!vehicle.service)
		.map((vehicle) => ({
			hasWorldPosition: !!vehicle.position,
			effectiveCoord: toAxialCoord(vehicle.effectivePosition),
			tileCoord: toAxialCoord(vehicle.tile.position),
			isDocked: vehicle.isDocked,
			operatorUid: debugObjectId(vehicle.operator),
			operatedByCharacter: sameRef(character.operates, vehicle),
			vehicleHasNoOtherOperator: vehicleHasNoOtherOperator(game, vehicle, character),
			stock: vehicle.storage.stock,
			virtualGoodsCount: vehicle.storage.virtualGoodsCount,
			service: describeVehicleService(vehicle),
		}))
	if (relevant.length === 0) return
	const traceKey = JSON.stringify({
		characterUid: debugObjectId(character) ?? '',
		driving: character.driving,
		operatesUid: debugObjectId(character.operates),
		characterTile: axial.key(toAxialCoord(character.tile.position)!),
		vehicles: relevant.map((vehicle) => ({
			hasWorldPosition: vehicle.hasWorldPosition,
			tileCoord: vehicle.tileCoord ? axial.key(vehicle.tileCoord) : undefined,
			isDocked: vehicle.isDocked,
			operatorUid: vehicle.operatorUid,
			operatedByCharacter: vehicle.operatedByCharacter,
			vehicleHasNoOtherOperator: vehicle.vehicleHasNoOtherOperator,
			stock: vehicle.stock,
			virtualGoodsCount: vehicle.virtualGoodsCount,
			service: vehicle.service,
		})),
	})
	if (noVehicleWorkTraceKeys.get(character) === traceKey) return
	noVehicleWorkTraceKeys.set(character, traceKey)
	sink.log('vehicleJob.work.surface', {
		characterUid: debugObjectId(character) ?? '',
		character: character.name,
		driving: character.driving,
		operatesUid: debugObjectId(character.operates),
		why: 'no-picks-active-line-freight-service',
		characterCoord: toAxialCoord(character.position),
		vehicles: relevant,
	})
}

/** Planner-visible vehicle work: line-hop (incl. approach / begin-service preludes), zone-browse, loose-good offload. */
const vehicleWorkPicksCache = new GenerationCache<VehicleWorkPick[]>()
const vehicleWorkGameCacheIds = new WeakMap<Game, number>()
let nextVehicleWorkGameCacheId = 1

function vehicleWorkGameCacheId(game: Game): number {
	const existing = vehicleWorkGameCacheIds.get(game)
	if (existing !== undefined) return existing
	const next = nextVehicleWorkGameCacheId++
	vehicleWorkGameCacheIds.set(game, next)
	return next
}

export function collectVehicleWorkPicks(game: Game, character: Character): VehicleWorkPick[] {
	const key = `${vehicleWorkGameCacheId(game)}:${debugObjectId(character) ?? ''}`
	return vehicleWorkPicksCache.getOrCompute(game, game.workPlanningVersion, key, () =>
		collectVehicleWorkPicksUncached(game, character)
	)
}

function collectVehicleWorkPicksUncached(game: Game, character: Character): VehicleWorkPick[] {
	const end = profile.proposedJobs.begin?.('collectVehicleWorkPicks', () => ({
		characterUid: debugObjectId(character) ?? '',
		driving: character.driving,
		operatesUid: debugObjectId(character.operates),
	}))
	try {
		const out: VehicleWorkPick[] = []
		const zoneBrowse = findZoneBrowseJob(game, character)
		if (zoneBrowse) {
			const v = zoneBrowse.vehicle
			if (v) out.push({ job: zoneBrowse, targetTile: v.tile })
		}
		const hop = findVehicleHopJob(game, character)
		if (hop) {
			const v = hop.vehicle
			if (v) out.push({ job: hop, targetTile: v.tile })
		}
		const offload = findVehicleOffloadJob(game, character)
		if (offload) {
			const v = offload.vehicle
			if (v) out.push({ job: offload, targetTile: v.tile })
		}
		const advertisedOffload = findAdvertisedVehicleOffloadJob(game, character)
		if (
			advertisedOffload &&
			!out.some(
				(pick) =>
					pick.job.job === 'vehicleOffload' &&
					proposedVehicleJobIdentityKey(pick.job) ===
						proposedVehicleJobIdentityKey(advertisedOffload.job)
			)
		) {
			out.push(advertisedOffload)
		}
		for (let i = out.length - 1; i >= 0; i--) {
			const pick = out[i]!
			if (isCompleteVehicleWorkPick(pick)) continue
			const pickVehicle =
				'vehicle' in pick.job && pick.job.vehicle ? pick.job.vehicle : character
			traces.vehicle(pickVehicle).warn?.('vehicleJob.work.dropIncomplete', {
				characterUid: debugObjectId(character) ?? '',
				job: pick.job.job,

				lineId: 'line' in pick.job ? debugObjectId(pick.job.line) : undefined,
				stopIndex: 'stopIndex' in pick.job ? pick.job.stopIndex : undefined,
				zoneBrowseAction: 'zoneBrowseAction' in pick.job ? pick.job.zoneBrowseAction : undefined,
				goodType: 'goodType' in pick.job ? pick.job.goodType : undefined,
				targetCoord: 'targetCoord' in pick.job ? pick.job.targetCoord : undefined,
			})
			out.splice(i, 1)
		}
		if (out.length === 0) traceNoVehicleWorkPicks(game, character)
		else noVehicleWorkTraceKeys.delete(character)
		return out
	} finally {
		end?.()
	}
}

/**
 * Provider-facing vehicle work. This deliberately returns one proposed job per vehicle opportunity,
 * not one row per character. During the migration, executable vehicle payloads are still discovered
 * through the legacy character-tailored helpers and then deduped by vehicle/job identity.
 *
 * Docked bay convey is advertised by the bay/alveolus provider so nearby workers can execute it, but the
 * vehicle inspector still needs a vehicle-sourced proposition. Convert that convey advertisement into a
 * `VehicleProposedJob` here without changing the executable planner contract.
 */
export function collectVehicleProposedJobs(game: Game, vehicle: Vehicle): VehicleProposedJob[] {
	const end = profile.proposedJobs.begin?.('collectVehicleProposedJobs', () => ({}))
	try {
		const byKey = new Map<string, VehicleProposedJob>()
		for (const advertisedJob of collectVehicleAdvertisedJobs(game, vehicle)) {
			const vehicleJob =
				advertisedJob.source.kind === 'vehicle'
					? (advertisedJob as VehicleProposedJob)
					: advertisedJob.job === 'convey'
						? asVehicleProposedJob(
								{
									job: 'convey',
									fatigue: advertisedJob.fatigue,
									urgency: advertisedJob.urgency,
									vehicle,
								},
								vehicle,
								advertisedJob.targetTile
							)
						: undefined
			if (!vehicleJob) continue
			byKey.set(proposedVehicleJobIdentityKey(vehicleJob), vehicleJob)
		}
		for (const character of game.population) {
			for (const pick of collectVehicleWorkPicks(game, character)) {
				if (pick.job.vehicle !== vehicle) continue
				const key = proposedVehicleJobIdentityKey(pick.job)
				if (byKey.has(key)) continue
				byKey.set(key, asVehicleProposedJob(pick.job, vehicle, pick.targetTile))
			}
		}
		const jobs = [...byKey.values()]
		if (jobs.length === 0 && vehicle.isDocked && vehicleStockCount(vehicle) > 0) {
			const dockBay = freightVehicleDockBay(vehicle)
			traces.vehicle(vehicle).warn?.('[vehicle.proposedJobs] loaded docked vehicle has no proposed job', {
				...vehicleTraceSnapshot(vehicle),
				bay: dockBay?.name,
				dockCandidates: dockBay
					? collectDockedVehicleAdvertisementCandidates(vehicle, dockBay)
					: undefined,
				bayProposedJobs: dockBay?.proposedJobs.map((job) => ({
					job: job.job,
					urgency: job.urgency,
					source: job.source,
				})),
				population: Array.from(game.population, (character: Character) => ({
					uid: debugObjectId(character) ?? '',
					role: character.role,
					assignedAlveolus: character.assignedAlveolus?.name,
					operatesUid: debugObjectId(character.operates),
					driving: character.driving,
					actionDescription: character.actionDescription,
				})),
			})
		}
		return jobs
	} finally {
		end?.()
	}
}

/**
 * Provider-facing vehicle facts that are cheap enough for render/property paths.
 *
 * This does not answer "which worker can execute it"; character-scoped planners still do that
 * through collectVehicleWorkPicks when work is claimed or ranked for a character.
 */
export function collectVehicleAdvertisedJobs(game: Game, vehicle: Vehicle): ProposedJob[] {
	const dockBay = ensureFreightVehicleDockRegistration(vehicle)
	if (dockBay) releaseStaleDockMovementClaims(dockBay, vehicle)
	let dockConvey = dockBay?.proposedJobs.find((job) => job.job === 'convey')
	if (
		dockBay &&
		dockConvey &&
		vehicle.storage.virtualGoodsCount > 0 &&
		!dockBay.hive.hasActiveFreightVehicleDockMovement(vehicle)
	) {
		refreshDockedVehicleAdvertisement(vehicle, dockBay)
		dockConvey = dockBay.proposedJobs.find((job) => job.job === 'convey')
	}
	const dockCandidates =
		dockBay && !dockConvey ? refreshDockedVehicleAdvertisement(vehicle, dockBay) : []
	dockConvey = dockConvey ?? dockBay?.proposedJobs.find((job) => job.job === 'convey')
	if (dockConvey) {
		const advertisedConvey = dockBay
			? rerouteBayConveyToActiveDockSource(dockBay, vehicle, dockConvey)
			: dockConvey
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] using bay convey', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay?.name,
			jobSource: advertisedConvey.source,
		})
		return [advertisedConvey]
	}
	const activeDockConvey = dockBay ? activeDockSourceConveyJob(dockBay, vehicle) : undefined
	if (activeDockConvey) {
		traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] active dock movement source convey', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay?.name,
			jobSource: activeDockConvey.source,
		})
		return [activeDockConvey]
	}
	const dockedJob = dockedVehicleProviderJob(game, vehicle)
	if (dockedJob) return [dockedJob]
	// Demand candidates mean the dock still wants a load. Vehicle-side allocated/reserved room
	// (virtual goods) is often exactly that pending load — do not wait for a live movement before
	// advertising the storage→dock convey workers need to execute.
	if (dockBay && dockCandidates.length > 0) {
		const demand = dockCandidates.find((candidate) => candidate.advertisement === 'demand')
		const source = demand
			? ([dockBay, ...dockBay.hive.generalStorages] as Alveolus[]).find((alveolus) =>
					alveolusHasConveyableGood(alveolus, demand.goodType)
				)
			: undefined
		if (source) {
			if (dockBay.hive.hasActiveFreightVehicleDockMovement(vehicle)) {
				traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] active dock movement convey', {
					...vehicleTraceSnapshot(vehicle),
					bay: dockBay.name,
					goodType: demand?.goodType,
					dockCandidates,
				})
				return [
					asAlveolusProposedJob({ job: 'convey', fatigue: 1, urgency: jobBalance.convey }, source),
				]
			}
			traces.vehicle(vehicle).log?.('[vehicle.advertisedJobs] source fallback convey', {
				...vehicleTraceSnapshot(vehicle),
				bay: dockBay.name,
				goodType: demand?.goodType,
				dockCandidates,
			})
			return [
				asAlveolusProposedJob({ job: 'convey', fatigue: 1, urgency: jobBalance.convey }, source),
			]
		}
	}
	if (
		dockBay &&
		!hasActiveMovementForVehicleDock(dockBay, vehicle) &&
		(vehicle.storage.virtualGoodsCount > 0 || dockCandidates.length > 0)
	) {
		traces.vehicle(vehicle).warn?.('[vehicle.advertisedJobs] dock work exists but bay has no convey job', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay.name,
			dockCandidates,
			bayProposedJobs: dockBay.proposedJobs.map((job) => ({
				job: job.job,
				urgency: job.urgency,
				source: job.source,
			})),
			...dockCandidateTargetDiagnostics(dockBay, vehicle, dockCandidates),
		})
		return []
	}

	const hasActiveDockMovement = dockBay ? hasActiveMovementForVehicleDock(dockBay, vehicle) : false
	if (
		!dockedJob &&
		vehicle.isDocked &&
		vehicleAvailableStockCount(vehicle) > 0 &&
		(!dockBay || (!hasActiveDockMovement && dockCandidates.length === 0))
	) {
		traces.vehicle(vehicle).warn?.('[vehicle.advertisedJobs] loaded docked vehicle has no advertised job', {
			...vehicleTraceSnapshot(vehicle),
			bay: dockBay?.name,
			dockCandidates,
		})
	}
	// A FREE loaded vehicle (no service, cargo aboard) must still propose a job: line-entry when the
	// good is expected on its affected line, else "empty the vehicle" (unloadToTile). Without this the
	// vehicle-scoped `advertisedJobs` is empty and the UI shows no proposed work.
	const loadedOffloadJob = loadedVehicleOffloadProviderJob(game, vehicle)
	if (loadedOffloadJob) return [loadedOffloadJob]
	return dockedJob ? [dockedJob] : []
}

export { findVehicleEntityAtTile } from './vehicle-run'

import { debugObjectId } from 'ssh/dev/debug-object-id'
