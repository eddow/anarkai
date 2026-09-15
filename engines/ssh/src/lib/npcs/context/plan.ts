/** Plan begin/conclude for transfers; reservations use {@link Character.carry} (vehicle storage when driving). */
import { type HexBoard, isTileCoord } from 'ssh/board'
import type { Alveolus } from 'ssh/board/content/alveolus'
import { BasicDwelling } from 'ssh/board/content/basic-dwelling'
import {
	type ConstructionSiteShell,
	cancelVehicleInTransitReservations,
	isStandaloneConstructionSiteShell,
	reserveInTransit,
} from 'ssh/build-site'
import { debugObjectId } from 'ssh/dev/debug-object-id'
import { assertVehicleOperationConsistency } from 'ssh/freight/vehicle-invariants'
import { releaseVehicleFreightWorkOnPlanInterrupt } from 'ssh/freight/vehicle-run'
import { allocateVehicleServiceForJob } from 'ssh/freight/vehicle-work'
import type { Character } from 'ssh/population/character'
import type { Vehicle } from 'ssh/population/vehicle/entity'
import { isVehicleMaintenanceService } from 'ssh/population/vehicle/vehicle'
import type { Goods, GoodType } from 'ssh/types'
import type {
	HomePlan,
	IdlePlan,
	Job,
	PickupPlan,
	Plan,
	TransferPlan,
	WorkPlan,
} from 'ssh/types/base'
import { releaseDwellingHome, tryReserveDwellingHome } from 'ssh/residential/housing-reservations'
import { gameObjectsModule } from 'ssh/types/game-objects'
import { axial, type Positioned, toAxialCoord } from 'ssh/utils'
import { sameRef } from 'ssh/utils/identity'
import { assert, traces } from '../../dev/debug.ts'

import { subject } from '../scripts'
import { DurationStep } from '../steps'
import { PlanCommitment } from './plan-commitment'

function characterSameHexAsVehicle(character: Character, vehicle: Vehicle): boolean {
	const a = axial.round(toAxialCoord(character.position)!)
	const b = axial.round(toAxialCoord(vehicle.effectivePosition)!)
	return axial.key(a) === axial.key(b)
}

/**
 * Claim line/offload service and `operates` at work-plan start. A `vehicleHop` approach still
 * walks on foot, but it owns the vehicle usage while walking and only boards at the vehicle hex.
 */
function beginVehicleFreightWorkPlan(plan: WorkPlan, character: Character): void {
	if (plan.type !== 'work' || !('vehicle' in plan)) return
	const vehicle = plan.vehicle
	assert(vehicle, 'vehicle work plan: vehicle missing')
	allocateVehicleServiceForJob(character.game, character, vehicle, plan as unknown as Job)

	const job = plan.job
	const hopNeedsWalkToVehicle = job === 'vehicleHop' && !!plan.approachPath?.length

	character.operates = vehicle
	/** `vehicleOffload` carries the walk-to-vehicle prefix in `path`; length 0 means already at the vehicle hex. */
	const vehicleOffloadAtVehicleHex = job === 'vehicleOffload' && (plan.path?.length ?? 0) === 0
	const needsImmediateBoard =
		!hopNeedsWalkToVehicle &&
		(job === 'vehicleHop' || job === 'zoneBrowse' || vehicleOffloadAtVehicleHex)

	if (needsImmediateBoard && !character.driving && characterSameHexAsVehicle(character, vehicle)) {
		character.onboard()
	}
	assertVehicleOperationConsistency(vehicle, character)
}

function releaseStaleVehicleBeforeNonVehicleWork(plan: WorkPlan, character: Character): void {
	if (plan.type !== 'work' || 'vehicle' in plan) return
	if (!character.operates) return
	releaseVehicleFreightWorkOnPlanInterrupt(character)
}

/**
 * A vehicle work plan owns the operator/control link for its duration. Service completion is decided
 * by vehicle-specific script steps; this finalizer only handles the edge case where the vehicle
 * service ended unexpectedly during the plan (leaving the character in a stale driving/operating
 * state).
 *
 * The operator link is intentionally NOT released here for the normal case — consecutive same-vehicle
 * work plans reuse the operator via {@link Vehicle.setServiceOperator}'s early-return when the same
 * character is already set.  The operator is released when the character switches to non-vehicle work
 * (via {@link releaseStaleVehicleBeforeNonVehicleWork}) or when the plan is cancelled
 * ({@link workPlanHandler.cancel} → {@link releaseVehicleFreightWorkOnPlanInterrupt}).
 */
function finalizeVehicleFreightWorkPlanOccupancy(plan: WorkPlan, character: Character): void {
	if (plan.type !== 'work' || !('vehicle' in plan)) return
	const vehicle = plan.vehicle
	if (!vehicle) return
	const controlsPlanVehicle = sameRef(character.operates, vehicle)
	if (!controlsPlanVehicle && !sameRef(vehicle.operator, character)) return
	if (!vehicle.service) {
		if (controlsPlanVehicle) {
			if (character.driving) character.offboard()
			else character.setOperatedVehicleFromService(undefined)
		}
		return
	}
	// Normal case: keep the operator link intact.  The next plan's begin() will reuse it
	// (setServiceOperator early-returns when the same character is already the operator),
	// and releaseStaleVehicleBeforeNonVehicleWork handles the transition to non-vehicle work.
}

function clearVehicleOffloadPickupPlanMirror(plan: WorkPlan, _character: Character): void {
	if (!('vehicle' in plan) || !('offloadPickupPlan' in plan) || !plan.offloadPickupPlan) return
	const vehicle = plan.vehicle
	const svc = vehicle?.service
	if (isVehicleMaintenanceService(svc) && svc.kind === 'loadFromBurden') {
		if (svc.offloadPickupPlan === plan.offloadPickupPlan) delete svc.offloadPickupPlan
	}
}

/**
 * Cancels a plan when the loose unit backing it is destroyed by the world (decay / removal).
 *
 * A successful pickup also removes the good, so this must **not** key on removal in general: it
 * keys on the claim ending with a disposal reason. `LooseGoods.removeKnownGood` cancels the claim
 * *before* unlinking (`loose-decayed` for decay, `loose-good-removed` for an explicit removal), and
 * the matching `onCancelled` still sees `claimedBy === commitment` at that point — so the reason
 * tells us why the unit went away. A fulfilled claim (the normal, successful pickup) never reaches
 * here, and plan-initiated cancels (`work-plan-cancelled`, `vehicle-service-ended`, …) are ignored
 * to avoid re-entrant cancellation.
 *
 * Without this, a unit that decays while the vehicle is still driving is only noticed on arrival:
 * `planGrabLoose` finds nothing, idles 0.1s, and the planner re-issues the same doomed drive.
 */
const looseClaimDisposalReasons = new Set(['loose-decayed', 'loose-good-removed'])

function bindLooseClaimCancellationToPlan(
	plan: WorkPlan,
	character: Character,
	pickupPlan: PickupPlan
): void {
	const commitment = pickupPlan.commitment
	if (!commitment) return
	commitment.onCancelled(() => {
		const reason = commitment.ended
		if (typeof reason !== 'string' || !looseClaimDisposalReasons.has(reason)) return
		character.cancelPlan(plan)
	})
}

/**
 * Releases a zone-load claim and drops the plan's reference to it.
 *
 * The claim must never outlive the plan: `loadOntoVehicleStep` only fulfils it on a successful grab,
 * so every other ending (approach aborted, run ended by stop advance, plan cancelled, replan) would
 * otherwise leave the unit claimed and its transport reservation held forever. Cancelling a
 * resolved commitment is a no-op, so this is safe to call from both `cancel` and `finally`.
 */
function clearZoneLoadPickupPlanMirror(plan: WorkPlan, _character: Character): void {
	const pickupPlan = 'zoneLoadPickupPlan' in plan ? plan.zoneLoadPickupPlan : undefined
	if (!pickupPlan) return
	pickupPlan.commitment?.cancel('zone-load-plan-finished')
	delete (plan as WorkPlan & { zoneLoadPickupPlan?: PickupPlan }).zoneLoadPickupPlan
}

function getContentFromPosition(hex: HexBoard, position: Positioned) {
	const coord = toAxialCoord(position)
	if (!coord) return undefined
	return isTileCoord(coord) ? hex.getTileContent(coord) : hex.getBorderContent(coord)
}

function computeGrabGoods(plan: TransferPlan, character: Character, target: Positioned): Goods {
	const transport = character.carry
	assert(transport, 'grab plan requires active transport (driving)')
	const content = getContentFromPosition(character.game.hex, target)
	assert(content, 'target content must be set')
	assert('storage' in content, 'grab source must expose storage')
	const actualGoods: Goods = {}
	for (const [goodType, requestedQuantity] of Object.entries(plan.goods) as [GoodType, number][]) {
		if (!requestedQuantity || requestedQuantity <= 0) continue
		const canGrab = transport.hasRoom(goodType)
		if (canGrab <= 0) continue
		const available = content.storage?.available(goodType) ?? 0
		const amount = Math.min(canGrab, available, requestedQuantity)
		if (amount > 0) actualGoods[goodType] = amount
	}
	return actualGoods
}

// Plan handler interface
interface PlanHandler<T extends Plan> {
	begin(plan: T, character: Character): void
	conclude?(plan: T, character: Character): void
	cancel?(plan: T, character: Character): void
	finally?(plan: T, character: Character): void
}

// Transfer plan handler
const transferPlanHandler: PlanHandler<TransferPlan> = {
	begin(plan: TransferPlan, character: Character) {
		const hex = character.game.hex
		const { description, target } = plan
		const transport = character.carry

		// Create allocations based on plan type
		let commitment: PlanCommitment | undefined
		try {
			if (description === 'drop') {
				// Drop plans reserve destination storage only when the worker is
				// actually performing the transfer, otherwise border slots can be
				// "incoming" long before any good physically reaches them.
			} else if (description === 'grab') {
				// Grab plan: allocate vehicle space and reserve source storage
			assert(transport, 'grab requires active transport (driving)')
			assert(target, 'target must be set for storage grab')
				const content = getContentFromPosition(hex, target)
			assert(content, 'target content must be set')
			assert('storage' in content, 'planGrabStored only works with TileContent that has storage')
				const goods = computeGrabGoods(plan, character, target)
				if (Object.keys(goods).length === 0) throw new Error('No goods to grab at execution time')
				plan.resolvedGoods = goods

				commitment = new PlanCommitment(`transfer.grab.${plan.description}`)

				// Storage calls register their lifecycle callbacks on the commitment
				const allocResult = transport.allocate(goods, commitment)
				if (allocResult !== undefined) throw new Error(allocResult)
				const reserveResult = content.storage?.reserve(goods, commitment)
				if (reserveResult !== undefined) throw new Error(reserveResult)

				commitment.onFinal(() => {
					delete plan.resolvedGoods
				})
			} else if (description === 'idle') {
				// Idle plan: do nothing (safe fallback)
			}
		} catch (error) {
			commitment?.cancel('begin-error')
			throw error
		}

		// Link commitment back to the plan for external lifecycle calls
		if (commitment) {
			;(plan as any).commitment = commitment
		}
	},

	// conclude/cancel/finally removed — PlanCommitment handles allocation lifecycle
}

// Pickup plan handler
const pickupPlanHandler: PlanHandler<PickupPlan> = {
	begin(plan: PickupPlan, character: Character) {
		const { goodType, target } = plan
		const transport = character.carry
		const existingCommitment = plan.commitment
		if (
			existingCommitment &&
			'trace' in existingCommitment &&
			typeof existingCommitment.trace === 'function'
		) {
			existingCommitment.trace('pickup.planHandler.begin.enter', {
				goodType,
				target: toAxialCoord(target),
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
			})
		}

		let commitment: PlanCommitment | undefined
		try {
			assert(transport, 'loose pickup requires active transport (driving)')
			// Find and allocate the loose good
			const coord = toAxialCoord(target)
			const looseGoods = character.game.hex.looseGoods.getGoodsAt(coord)
			const matchingLooseGoods = looseGoods.filter(
				(good) => good.goodType === goodType && good.claimedBy === undefined
			)

			if (matchingLooseGoods.length === 0) {
				if (
					existingCommitment &&
					'trace' in existingCommitment &&
					typeof existingCommitment.trace === 'function'
				) {
					existingCommitment.trace('pickup.planHandler.noMatchingLooseGoods', {
						goodType,
						target: coord,
					})
				}
				traces.script(character).warn?.(`No LooseGoods to grab for ${goodType}`, {
					goodType,
					target: coord,
				})
				return
			}

			const looseGoodToGrab = matchingLooseGoods[0]

			if (
				existingCommitment &&
				'trace' in existingCommitment &&
				typeof existingCommitment.trace === 'function'
			) {
				existingCommitment.trace('pickup.planHandler.replacingExistingCommitment', {
					replacementLabel: `pickup.${plan.goodType}`,
				})
			}

			commitment = new PlanCommitment(`pickup.${plan.goodType}`).addTraceInfo({
				kind: 'pickup-plan-handler',
				goodType,
				target: coord,
				characterUid: debugObjectId(character) ?? '',
				characterName: character.name,
				replacedCommitment: existingCommitment ? 'yes' : 'no',
			})
			commitment.trace('pickup.planHandler.commitment.created')

			// Allocate loose good FIRST (no reactive side-effects) so active-transport `allocate`
			// cannot fire effects that remove the good before it is secured.
			const looseResult = looseGoodToGrab.allocate(commitment)
			if (looseResult !== undefined) throw new Error(looseResult)
			commitment.trace('pickup.planHandler.looseAllocated')

			const vehicleResult = transport.allocate({ [goodType]: 1 }, commitment)
			if (vehicleResult !== undefined) throw new Error(vehicleResult)
			commitment.trace('pickup.planHandler.transportAllocated')

			// NOTE: A prior `effect` on `looseGoodToGrab.isRemoved` called `cancelPlan` on removal.
			// Successful pickup removes the loose good after the vehicle allocation is fulfilled, which
			// aborted offload before `inventory.offloadDropBuffer()` could run.
		} catch (error) {
			commitment?.cancel('begin-error')
			throw error
		}

		if (commitment) {
			commitment.trace('pickup.planHandler.assignedToPlan')
			;(plan as any).commitment = commitment
		}
	},

	// conclude/cancel/finally removed — PlanCommitment handles allocation lifecycle
}

// Work plan handler
const workPlanHandler: PlanHandler<WorkPlan> = {
	begin(plan: WorkPlan, character: Character) {
		beginVehicleFreightWorkPlan(plan, character)
		releaseStaleVehicleBeforeNonVehicleWork(plan, character)
		const { target } = plan
		if (plan.job === 'vehicleOffload') {
			assert('targetCoord' in plan, 'vehicleOffload requires targetCoord')
			// Only `loadFromBurden` needs an upfront pickup binding; `unloadToTile` / `park` carry no
			// pickup payload (their drop / park targets are read from `vehicle.service` at run time).
			// Pickup allocation needs {@link Character.requireActiveTransportStorage} — only after boarding.
			if (character.driving && plan.maintenanceKind === 'loadFromBurden') {
				const pickupTile = character.game.hex.getTile(plan.targetCoord)
				assert(
					pickupTile && 'availableGoods' in pickupTile,
					'vehicleOffload pickup target must be a tile with loose goods'
				)
				assert(plan.looseGood, 'loadFromBurden plan must carry a looseGood')
				const pickupPlan = character.scriptsContext.inventory.planGrabSpecificLoose(
					plan.looseGood,
					pickupTile
				)
				assert(pickupPlan.type === 'pickup', 'vehicleOffload engagement must bind to a pickup plan')
				const vehicle = plan.vehicle
				const svc = vehicle?.service
				if (isVehicleMaintenanceService(svc) && svc.kind === 'loadFromBurden') {
					svc.offloadPickupPlan = pickupPlan
				}
				plan.offloadPickupPlan = pickupPlan
			}
		}
		// Assign worker only for alveoli
		if (gameObjectsModule.Alveolus.allows(target)) {
			const alreadyAssigned =
				target.assignedWorker === character && character.assignedAlveolus === (target as Alveolus)
			if (alreadyAssigned) {
				// Phase 3: the claim already happened synchronously at selection
				// (`Character.workExecution`), which also set `preserveAssignment`. Keep it; only
				// fall back to the old preserve-on-re-run default if it was never set.
				if (
					(plan as WorkPlan & { preserveAssignment?: boolean }).preserveAssignment === undefined
				) {
					;(plan as WorkPlan & { preserveAssignment?: boolean }).preserveAssignment = true
				}
			} else {
				// Fallback claim (e.g. a direct `goWork` without the selection-time claim): bind here,
				// last-writer-wins, exactly as before.
				;(plan as WorkPlan & { preserveAssignment?: boolean }).preserveAssignment = false
				const currentAssigned = character.assignedAlveolus
				if (currentAssigned && currentAssigned !== target) {
					if (currentAssigned.assignedWorker === character)
						currentAssigned.assignedWorker = undefined
					character.assignedAlveolus = undefined
				}
				if (target.assignedWorker && target.assignedWorker !== character) {
					const previousWorker = target.assignedWorker
					target.assignedWorker = undefined
					if (previousWorker.assignedAlveolus === (target as Alveolus)) {
						previousWorker.assignedAlveolus = undefined
					}
				}
				target.assignedWorker = character
				character.assignedAlveolus = target as Alveolus
			}
		}

		// Set the assigned worker in the plan
		Object.assign(plan, {
			assignedWorker: character,
		})

		// Zone-browse **load**: claim the loose unit now, before the vehicle travels.
		//
		// The planner's pick is a read-only scan, so without an early claim the unit is only secured
		// in `loadOntoVehicleStep` — *after* the drive. A unit that decays mid-drive would then be
		// discovered on arrival (`planGrabLoose` finds nothing), producing a pointless trip. Claiming
		// here means the decay cancels this commitment, `bindLooseClaimCancellationToPlan` cancels the
		// plan, and the vehicle never leaves.
		//
		// Best-effort: `tryPlanLoosePickup` returns `undefined` (never throws) when the pick went stale
		// between the planner scan and here — the grab step then falls back to `planGrabLoose`.
		if (
			'zoneBrowseAction' in plan &&
			plan.zoneBrowseAction === 'load' &&
			plan.goodType &&
			'targetCoord' in plan &&
			plan.targetCoord &&
			'vehicle' in plan &&
			plan.vehicle
		) {
			const targetCoord = toAxialCoord(plan.targetCoord)
			const pickupTile = targetCoord ? character.game.hex.getTile(targetCoord) : undefined
			if (pickupTile) {
				const pickupPlan = character.scriptsContext.inventory.tryPlanLoosePickup(
					plan.goodType,
					pickupTile
				)
				if (pickupPlan) {
					plan.zoneLoadPickupPlan = pickupPlan
					bindLooseClaimCancellationToPlan(plan, character, pickupPlan)
				}
			}
		}

		// Reserve in-transit delivery on construction sites so concurrent wheelbarrows on
		// the same line cannot double-book the same demand (zone-browse provide).
		if (
			'zoneBrowseAction' in plan &&
			plan.zoneBrowseAction === 'provide' &&
			plan.goodType &&
			'quantity' in plan &&
			typeof plan.quantity === 'number' &&
			plan.quantity > 0 &&
			'targetCoord' in plan &&
			plan.targetCoord
		) {
			const coord = toAxialCoord(plan.targetCoord)
			if (coord) {
				const tile = character.game.hex.getTile(coord)
				if (tile && isStandaloneConstructionSiteShell(tile.content)) {
					const shell = tile.content
					const quantity = plan.quantity
					// Expiry generous enough for wheelbarrow delivery: 60 s from now.
					const expiresAt = character.game.ticker.elapsedMS + 60_000
					const vehicle = plan.vehicle
					assert(vehicle, 'work plan with vehicle commitment must have vehicle object')
					reserveInTransit(shell, vehicle, plan.goodType, quantity, expiresAt)
					;(plan as WorkPlan & { _inTransitSite?: ConstructionSiteShell })._inTransitSite = shell
				}
			}
		}
	},

	cancel(plan: WorkPlan, character: Character) {
		if ('offloadPickupPlan' in plan && plan.offloadPickupPlan) {
			// Cancel via commitment (pickup handler no longer has its own cancel)
			if (plan.offloadPickupPlan.commitment) {
				plan.offloadPickupPlan.commitment.cancel('work-plan-cancelled')
			}
			clearVehicleOffloadPickupPlanMirror(plan, character)
		}
		if ('zoneLoadPickupPlan' in plan && plan.zoneLoadPickupPlan) {
			// Releases the loose-good claim and the matching transport reservation.
			clearZoneLoadPickupPlanMirror(plan, character)
		}
		if ('vehicle' in plan) {
			releaseVehicleFreightWorkOnPlanInterrupt(character)
			if (character.operates) character.operates = undefined
		}
	},

	finally(plan: WorkPlan, character: Character) {
		if ('offloadPickupPlan' in plan && plan.offloadPickupPlan) {
			// Commitment.onFinal already runs during fulfill/cancel; just remove the plan reference
			clearVehicleOffloadPickupPlanMirror(plan, character)
			delete plan.offloadPickupPlan
		}
		clearZoneLoadPickupPlanMirror(plan, character)
		finalizeVehicleFreightWorkPlanOccupancy(plan, character)
		const shouldPreserveAssignment =
			(plan as WorkPlan & { preserveAssignment?: boolean }).preserveAssignment &&
			plan.job !== 'convey'
		if (gameObjectsModule.Alveolus.allows(plan.target) && !shouldPreserveAssignment) {
			if (plan.target.assignedWorker === character) {
				plan.target.assignedWorker = undefined
			}
			if (character.assignedAlveolus === plan.target) {
				character.assignedAlveolus = undefined
			}
		}
		// Release in-transit reservation whether the plan completed or was cancelled.
		// (vehicle.endService also cleans up, but plan-finalize handles earlier cancellation.)
		const inTransitSite = (plan as WorkPlan & { _inTransitSite?: ConstructionSiteShell })
			._inTransitSite
		if (inTransitSite && 'vehicle' in plan && plan.vehicle) {
			cancelVehicleInTransitReservations(inTransitSite, plan.vehicle)
			delete (plan as WorkPlan & { _inTransitSite?: ConstructionSiteShell })._inTransitSite
		}
	},
}

// Idle plan handler
const idlePlanHandler: PlanHandler<IdlePlan> = {
	begin(plan: IdlePlan, character: Character) {
		// Just wait
		character.stepExecutor = new DurationStep(plan.duration, 'idle', 'panic-wait')
	},
}

const homePlanHandler: PlanHandler<HomePlan> = {
	begin(plan: HomePlan, character: Character) {
		let release: () => void
		if (plan.kind === 'dwelling') {
			assert(plan.target instanceof BasicDwelling, 'home dwelling plan requires a BasicDwelling')
			if (!tryReserveDwellingHome(plan.target, character)) {
				throw new Error('Home dwelling is no longer available')
			}
			release = () => releaseDwellingHome(plan.target, character)
		} else {
			const reserved = character.game.hex.zoneManager.tryReserveResidentialAt(
				character,
				plan.target
			)
			if (!reserved) throw new Error('Residential home tile is no longer available')
			release = () => character.game.hex.zoneManager.releaseReservation(character)
		}

		const commitment = new PlanCommitment('home.rest').addTraceInfo({
			kind: 'home-plan',
			homeKind: plan.kind,
		})
		commitment.onFinal(release)
		plan.commitment = commitment
	},
}

// Handler registry
const planHandlers: Record<Plan['type'], PlanHandler<any>> = {
	transfer: transferPlanHandler,
	pickup: pickupPlanHandler,
	work: workPlanHandler,
	idle: idlePlanHandler,
	home: homePlanHandler,
}

class PlanFunctions {
	declare [subject]: Character

	// No @contract decorators needed - Plan types are simple interfaces
	begin(plan: Plan) {
		if (!plan) return
		this[subject].logAbout(plan, `${plan.type}: begun`)
		try {
			planHandlers[plan.type].begin(plan, this[subject])
		} catch (error) {
			// Cleanup is best-effort but must stay visible: a failing
			// releaseStopper/cancel/finally would otherwise hide behind the
			// original begin error with no trace.
			try {
				if ('releaseStopper' in plan) plan.releaseStopper?.()
			} catch (releaseError) {
				traces.script(this[subject]).warn?.('[plan] begin cleanup: releaseStopper failed', releaseError)
			}
			try {
				// Use commitment-based cascade; handler.cancel is optional fallback for work plans
				if ('commitment' in plan && plan.commitment) {
					plan.commitment.cancel('begin-error')
				} else {
					planHandlers[plan.type].cancel?.(plan, this[subject])
				}
			} catch (cancelError) {
				traces.script(this[subject]).warn?.('[plan] begin cleanup: cancel failed', cancelError)
			}
			try {
				planHandlers[plan.type].finally?.(plan, this[subject])
			} catch (finallyError) {
				traces.script(this[subject]).warn?.('[plan] begin cleanup: finally failed', finallyError)
			}
			throw error
		}
	}

	conclude(plan: Plan) {
		if (!plan) return
		this[subject].logAbout(plan, `${plan.type}: concluded`)

		if (plan.invariant) {
			try {
				if (!plan.invariant()) {
					traces.script(this[subject]).error?.(`Plan ${plan.type} invariant failed`)
					throw new Error(`Plan ${plan.type} invariant failed`)
				}
			} catch (e) {
				traces.script(this[subject]).error?.(`Error executing plan ${plan.type} invariant:`, e)
				throw e
			}
		}

		if ('releaseStopper' in plan) plan.releaseStopper?.()

		// Delegate to commitment first (transfer/pickup plans), then handler for work plans
		if ('commitment' in plan && plan.commitment) {
			plan.commitment.fulfill()
		}
		planHandlers[plan.type].conclude?.(plan, this[subject])
	}

	cancel(plan: Plan) {
		if (!plan) return
		this[subject].logAbout(plan, `${plan.type}: cancelled`)
		if ('releaseStopper' in plan) plan.releaseStopper?.()

		// Use commitment-based cascade first; handler.cancel is fallback for work plans
		if ('commitment' in plan && plan.commitment) {
			plan.commitment.cancel('plan-cancelled')
		} else {
			planHandlers[plan.type].cancel?.(plan, this[subject])
		}
	}

	finally(plan: Plan) {
		if (!plan) return
		// Commitment.onFinal already runs during fulfill/cancel — only call handler.finally
		// for work plans that still need vehicle occupancy cleanup
		planHandlers[plan.type].finally?.(plan, this[subject])
	}
}

export { PlanFunctions }
