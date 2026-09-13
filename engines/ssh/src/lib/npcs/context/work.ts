import { construction, waitForIncomingGoodsPollSeconds } from 'engine-rules'
import { atomic } from 'mutts'
import { isTileCoord } from 'ssh/board/board'
import { Alveolus } from 'ssh/board/content/alveolus'
import {
	harvestMaturePlantedTree,
	hasMaturePlantedTree,
	normalizePlantedTrees,
	plantedTreeWoodYield,
	UnBuiltLand,
} from 'ssh/board/content/unbuilt-land'
import type { LooseGood } from 'ssh/board/looseGoods'
import { isConstructionSiteShell } from 'ssh/build-site'
import { Commitment } from 'ssh/commitment'
import { demolishRoadSegment, demolishStructure } from 'ssh/construction-demolition'
import {
	RoadConstructionSite,
	roadAnchorTile,
	roadBuildRecipe,
	roadRefundGoods,
	spawnRoadLooseGoods,
} from 'ssh/construction-road'
import {
	applyConstructionConcreteTerrain,
	constructionShellStepDescription,
	createConstructionShell,
	finalizeConstructionShell,
} from 'ssh/construction-shell'
import {
	constructionTargetFromSite,
	createConstructionSiteState,
	foundationGoodsComplete,
	setConstructionFoundationConsumedGoods,
	setConstructionFoundationDeliveredGoods,
} from 'ssh/construction-state'
import { assert, traces } from 'ssh/dev/debug'

import { debugObjectId, debugRawObjectId } from 'ssh/dev/debug-object-id'
import { ForesterAlveolus } from 'ssh/hive/forester'
import { commitmentValid, type TrackedMovement } from 'ssh/hive/hive'
import { movementRefId } from 'ssh/hive/movement-ref'
import { MovementState, transitionMovement } from 'ssh/hive/movement-state'
import { StorageAlveolus } from 'ssh/hive/storage'
import { TransformAlveolus } from 'ssh/hive/transform'
import { getActionJobProvider } from 'ssh/jobs/action-job-registry'
import type { Character } from 'ssh/population/character'
import type { Storage } from 'ssh/storage'
import { SlottedStorage } from 'ssh/storage/slotted-storage'
import { contract, type GoodType } from 'ssh/types'
import { type AxialCoord, axial } from 'ssh/utils'
import { toAxialCoord } from 'ssh/utils/position'
import { epsilon } from 'ssh/utils/varied'
import { subject } from '../scripts'
import type { GameObject } from 'ssh/game/object'
import {
	AEvolutionStep,
	DurationStep,
	MoveToStep,
	MultiMoveStep,
	type StepActionObject,
	type TextKey,
} from '../steps'
import type { WorkPlan } from '.'
import { getConveyDuration, getConveyVisualMovements, rebindConveyMovementRows } from './convey'
import { cleanupFailedConveyMovement, type FailedConveyMovementData } from './convey-cleanup'
import { ConveyStaleBookkeepingError } from './convey-errors'
import { characterWalkDuration } from './walk'

/**
 * Runtime snapshot for a single convey sub-movement.
 *
 * - `movement` is the authoritative transfer token tracked by the hive.
 * - `from` is the origin snapshot captured before `movement.hop()` mutates `movement.from`.
 * - `hop` is the coordinate reached by this step.
 * - `moving` is the transient loose-good used for the visual in-transit representation.
 *
 * Destination capacity is held by the animation step, but the movement keeps its
 * original source reservation until the animation fulfills. That keeps freight
 * from leaving storage before the carrier actually completes the carry.
 */
interface MovementData {
	movement: TrackedMovement
	hop: AxialCoord
	from: AxialCoord
	moving: LooseGood
	sourceFulfilled?: boolean
}

function waitStep(actionTarget?: GameObject) {
	return new DurationStep(
		waitForIncomingGoodsPollSeconds,
		'idle',
		'waitForIncomingGoods',
		{
			key: 'waitForIncomingGoods',
		},
		actionTarget
	)
}

function storageTrace(storage: Storage | undefined, goodType: GoodType) {
	if (!storage) return undefined
	return {
		stock: storage.stock[goodType] ?? 0,
		available: storage.available(goodType),
		allocated: storage.allocated(goodType),
		virtualGoodsCount: storage.virtualGoodsCount,
		slots: storage
			.renderedGoods()
			.slots.filter(
				(slot) =>
					slot.goodType === goodType ||
					(slot.present === 0 && slot.reserved === 0 && slot.allocated === 0)
			)
			.map((slot) => ({
				goodType: slot.goodType,
				present: slot.present,
				reserved: slot.reserved,
				allocated: slot.allocated,
				allowed: slot.allowed,
			})),
	}
}

function commitmentTrace(commitment: Commitment | undefined) {
	return {
		label: commitment?.label,
		traceId: commitment?.traceId,
		ended: commitment?.ended,
		valid: commitmentValid(commitment),
		reason: (commitment as (Commitment & { reason?: unknown }) | undefined)?.reason,
	}
}

function enqueueBorderStoragePresentationChange(character: Character, coord: AxialCoord): void {
	if (isTileCoord(coord)) return
	const border = character.game.hex.getBorder(coord)
	if (border) character.game.enqueueStoragePresentationChange(border)
}

class ConstructionDurationStep extends DurationStep {
	constructor(
		duration: number,
		description: string,
		private readonly onProgress: (evolution: number) => void,
		actionTarget?: GameObject
	) {
		super(duration, 'work', description, undefined, actionTarget)
	}

	override evolve(evolution: number, dt: number): void {
		super.evolve(evolution, dt)
		this.onProgress(evolution)
	}
}

const transformBoundaryDurationSeconds = 0.5

class TransformProcessStep extends AEvolutionStep {
	override get description(): string | false {
		return `transform.${this.alveolus.name}`
	}

	override get descriptionKey(): TextKey {
		return { key: 'transform.process', params: { alveolus: this.alveolus.name } }
	}

	get type() {
		return 'work' as const
	}

	constructor(
		readonly alveolus: TransformAlveolus,
		duration: number,
		private readonly startBuffers: Partial<Record<GoodType, number>>
	) {
		super(duration, `transform.${alveolus.name}`)
	}

	override get actionObjects(): readonly StepActionObject[] {
		return [{ role: 'goal', object: this.alveolus }]
	}

	override evolve(evolution: number): void {
		for (const [goodType, rate] of this.alveolus.rateEntries) {
			const start = this.startBuffers[goodType] ?? 0
			this.alveolus.setProcessBuffer(goodType, start + rate * this.duration * evolution)
		}
	}
}

function transformProcessDuration(alveolus: TransformAlveolus): number | undefined {
	let duration = Number.POSITIVE_INFINITY
	for (const [goodType, rate] of alveolus.rateEntries) {
		const buffer = alveolus.processBuffer(goodType)
		if (rate < 0 && buffer > epsilon) {
			duration = Math.min(duration, buffer / -rate)
		} else if (rate > 0 && buffer < 1 - epsilon) {
			duration = Math.min(duration, (1 - buffer) / rate)
		}
	}
	return Number.isFinite(duration) && duration > epsilon ? duration : undefined
}

/**
 * When all harvest fallback is exhausted (no valid rock within search range from
 * the current tile), walk the character one hex away so the next `myNextJob`
 * search starts from a different origin. Stagnating on the mismatched tile lets
 * the zone-based search re-pick the same hex, creating an endless skip loop.
 *
 * Chooses a walkable neighbor tile farthest from the assigned alveolus so the
 * next deposit search explores fresh ground.
 */
function harvestGiveUp(character: Character, expectedDeposit: string): AEvolutionStep | undefined {
	const tileCoord = toAxialCoord(character.tile.position)
	const alveolus = character.assignedAlveolus
	traces.work({ character, alveolus }).warn?.('work.harvestStep.giveUp', {
		character: character.name,
		characterUid: debugObjectId(character),
		reason: 'fallback-exhausted',
		expectedDeposit,
		tileQ: tileCoord?.q,
		tileR: tileCoord?.r,
	})

	if (!tileCoord || !alveolus) {
		return new DurationStep(
			0.5,
			'idle',
			'harvest.give-up',
			{
				key: 'work.harvest.wait',
			},
			alveolus
		)
	}
	const alveolusCoord = axial.round(toAxialCoord(alveolus.tile.position)!)
	const from = axial.round(tileCoord)

	// Pick the neighbor farthest from the alveolus so the next search
	// explores away from the stonecutter rather than back through it.
	const hex = character.game.hex
	let bestNeighbor: AxialCoord | undefined
	let bestDistance = -1
	for (const n of axial.neighbors(from)) {
		const tile = hex.getTile(n)
		if (!tile || !Number.isFinite(tile.effectiveWalkTime)) continue
		const d = axial.distance(n, alveolusCoord)
		if (d > bestDistance) {
			bestDistance = d
			bestNeighbor = n
		}
	}
	if (!bestNeighbor) {
		// Nowhere to step — yield in place as last resort.
		return new DurationStep(
			0.5,
			'idle',
			'harvest.give-up',
			{
				key: 'work.harvest.wait',
			},
			alveolus
		)
	}

	const targetTile = hex.getTile(bestNeighbor)!
	const walkDuration = characterWalkDuration(character, character.position, targetTile.position)
	traces.work({ character, alveolus }).warn?.('work.harvestStep.giveUp.move', {
		character: character.name,
		characterUid: debugObjectId(character),
		fromQ: from.q,
		fromR: from.r,
		toQ: bestNeighbor.q,
		toR: bestNeighbor.r,
		distance: axial.distance(from, bestNeighbor),
		alveolusQ: alveolusCoord.q,
		alveolusR: alveolusCoord.r,
	})
	return new MoveToStep(
		walkDuration,
		character,
		targetTile.position,
		'work',
		'harvest.give-up.move',
		{ key: 'work.harvest.wait' }
	).onFulfilled(() => {
		// MoveToStep only updates the visual foot position; `_tile` must be
		// transitioned explicitly so the next deposit search starts from the
		// new tile. Use `stepOn` so board occupancy is tracked.
		character.stepOn(targetTile)
	})
}

class WorkFunctions {
	declare [subject]: Character
	@contract('WorkPlan')
	prepare(workPlan: WorkPlan) {
		const character = this[subject]
		const targetCoord = toAxialCoord(workPlan.target?.tile?.position)
		traces.work({ character }).log?.('work.prepare.begin', {
			character: character.name,
			characterUid: debugObjectId(character),
			job: workPlan.job,
			target: workPlan.target?.name,
			targetQ: targetCoord?.q,
			targetR: targetCoord?.r,
			assignedAlveolus: character.assignedAlveolus?.name,
			preparationTime: character.assignedAlveolus?.preparationTime,
		})
		if (['convey', 'vehicleOffload', 'transform'].includes(workPlan.job)) {
			traces.work({ character }).log?.('work.prepare.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				job: workPlan.job,
				reason: 'instant-job',
			})
			return
		}
		assert(
			character.assignedAlveolus?.preparationTime,
			'assignedAlveolus must be set and have a preparationTime'
		)
		return new DurationStep(
			character.assignedAlveolus!.preparationTime,
			'work',
			`prepare.${workPlan.job}`,
			{ key: 'work.prepare', params: { job: workPlan.job } },
			character.assignedAlveolus
		)
	}

	@contract('WorkPlan?')
	myNextJob(workPlan?: WorkPlan) {
		const target = workPlan?.target
		const alveolus =
			target && 'getJob' in target && typeof target.getJob === 'function'
				? target
				: this[subject].assignedAlveolus
		assert(alveolus, 'assignedAlveolus must be set')
		if (workPlan?.job === 'transform' && alveolus instanceof TransformAlveolus) {
			return alveolus.nextJob(this[subject])
		}
		assert(
			'getJob' in alveolus && typeof alveolus.getJob === 'function',
			'alveolus must have getJob method'
		)
		const job = alveolus.getJob(this[subject])
		const targetCoord = toAxialCoord(alveolus.tile?.position)
		const path = job && 'path' in job ? job.path : undefined
		if (workPlan && Array.isArray(path)) {
			;(workPlan as WorkPlan & { currentJobPath?: typeof path }).currentJobPath = path
		}
		traces.work({ character: this[subject], alveolus }).log?.('work.myNextJob', {
			character: this[subject].name,
			characterUid: debugObjectId(this[subject]) ?? '',
			requestedJob: workPlan?.job,
			alveolus: alveolus.name,
			alveolusQ: targetCoord?.q,
			alveolusR: targetCoord?.r,
			job: job?.job,
			hasPath: Array.isArray(path),
			pathLen: Array.isArray(path) ? path.length : undefined,
			pathEndQ: Array.isArray(path) ? path.at(-1)?.q : undefined,
			pathEndR: Array.isArray(path) ? path.at(-1)?.r : undefined,
			workPlanningRevision: this[subject].game.workPlanningVersion.versionOf(),
		})
		return job
	}

	@contract('WorkPlan')
	walkToCurrentJobTarget(workPlan: WorkPlan) {
		const character = this[subject]
		let path = (workPlan as WorkPlan & { currentJobPath?: AxialCoord[] }).currentJobPath
		if (!Array.isArray(path)) {
			const job = character.assignedAlveolus?.getJob(character)
			path =
				job?.job === workPlan.job && 'path' in job && Array.isArray(job.path)
					? job.path.map((step) => toAxialCoord(step)).filter((step): step is AxialCoord => !!step)
					: undefined
		}
		const terminal = Array.isArray(path) ? path.at(-1) : undefined
		if (!terminal) return
		const targetTile = character.game.hex.getTile(terminal)
		if (!targetTile) return
		const from = toAxialCoord(character.position)
		const to = toAxialCoord(targetTile.position)
		if (!from || !to) return
		if (axial.key(axial.round(from)) === axial.key(axial.round(to))) return
		const duration = characterWalkDuration(character, from, to)
		if (!Number.isFinite(duration) || duration <= epsilon) return
		// MoveToStep only updates the visual foot position; `_tile` must be
		// transitioned explicitly when the move completes. Without this,
		// `walk.enter` and `foundationStep`/`constructionStep` still see the
		// origin tile (e.g. the engineer alveolus) and skip with
		// `not-project-land`. Use `stepOn` so board occupancy is tracked.
		return new MoveToStep(
			duration,
			character,
			targetTile.position,
			'walk',
			`walk.${workPlan.job}`
		).onFulfilled(() => {
			character.stepOn(targetTile)
		})
	}

	@contract('string?')
	isOnDeposit(depositName?: string) {
		const content = this[subject].tile.content
		return content instanceof UnBuiltLand && content.deposit?.name === depositName
	}

	@contract()
	waitForIncomingGoods() {
		return waitStep(this[subject].assignedAlveolus)
	}

	@contract('object')
	inConveyRange(jobPlan: WorkPlan) {
		const character = this[subject]
		const target = jobPlan.target
		if (!target || !('tile' in target)) return false
		const characterCoord = toAxialCoord(character.tile.position)
		const targetCoord = toAxialCoord(target.tile.position)
		if (!characterCoord || !targetCoord) return false
		return axial.key(characterCoord) === axial.key(targetCoord)
	}

	@contract()
	@atomic
	conveyStep() {
		const character = this[subject]
		const currentHive = (movement: TrackedMovement) => {
			const hive = movement.provider.hive
			assert(hive, `conveyStep: provider hive missing for ref#${movementRefId(movement.ref)}`)
			assert(
				movement.demander.hive === hive,
				`conveyStep: provider/demander hive mismatch for ref#${movementRefId(movement.ref)}`
			)
			return hive
		}
		const claimMovement = (movement: TrackedMovement) => {
			assert(
				!movement.claimed,
				`claimMovement: movement already claimed ref#${movementRefId(movement.ref)}`
			)
			assert(
				!movement.claimedBy,
				`claimMovement: movement already has claimedBy ref#${movementRefId(movement.ref)}`
			)
			assert(
				!movement.claimedAtMs,
				`claimMovement: movement already has claimedAtMs ref#${movementRefId(movement.ref)}`
			)
			movement.claimed = true
			movement.claimedBy = character
			movement.claimedAtMs = Date.now()
			movement._state = transitionMovement(movement._state, MovementState.claimed)
			movement.provider.hive.noteMovementLifecycle(
				movement,
				`movement.claimed.by:${debugObjectId(character)}`
			)
			movement.provider.hive.invalidateConveyPlanning('movement.claim')
			traces.convey({ character, alveolus }).log?.(
				`[conveyStep] claimed ${movement.goodType} ref#${movementRefId(movement.ref)} by=${debugObjectId(character)}`,
				{
					character: debugObjectId(character),
					alveolus: character.assignedAlveolus?.name,
					goodType: movement.goodType,
					movementRef: movementRefId(movement.ref),
					from: axial.key(movement.from),
					next: movement.path[0] ? axial.key(movement.path[0]) : undefined,
					pathLength: movement.path.length,
				}
			)
		}
		const releaseMovementClaim = (movement: TrackedMovement) => {
			assert(
				movement.claimed,
				`releaseMovementClaim: movement not claimed ref#${movementRefId(movement.ref)}`
			)
			// Characters are @reactive proxies; claim ownership must compare raw identity.
			// debugObjectId(proxy) !== debugObjectId(raw) even for the same character.
			assert(
				debugRawObjectId(movement.claimedBy) === debugRawObjectId(character),
				`releaseMovementClaim: movement claimed by ${debugRawObjectId(movement.claimedBy) ?? debugObjectId(movement.claimedBy) ?? 'nobody'} not ${debugRawObjectId(character) ?? debugObjectId(character)}`
			)
			assert(
				!!movement.claimedAtMs,
				`releaseMovementClaim: movement missing claimedAtMs ref#${movementRefId(movement.ref)}`
			)
			movement.provider.hive.noteMovementLifecycle(
				movement,
				`movement.unclaimed.by:${debugObjectId(character)}`
			)
			movement._state = transitionMovement(movement._state, MovementState.tracked)
			movement.claimed = false
			delete movement.claimedBy
			delete movement.claimedAtMs
			movement.provider.hive.invalidateConveyPlanning('movement.unclaim')
			traces.convey({ character, alveolus }).log?.(
				`[conveyStep] released ${movement.goodType} ref#${movementRefId(movement.ref)} by=${debugObjectId(character)}`,
				{
					character: debugObjectId(character),
					alveolus: character.assignedAlveolus?.name,
					goodType: movement.goodType,
					movementRef: movementRefId(movement.ref),
					from: axial.key(movement.from),
					pathLength: movement.path.length,
				}
			)
		}
		const alveolus = character.assignedAlveolus
		if (!alveolus) {
			traces.convey({ character, alveolus }).warn?.('[conveyStep] skipped: assignedAlveolus missing', {
				character: debugObjectId(character),
				tile: toAxialCoord(character.tile.position),
				actionDescription: character.actionDescription,
			})
			return undefined
		}
		const characterCoord = toAxialCoord(character.tile.position)
		const assignedCoord = toAxialCoord(alveolus.tile.position)
		const onAssignedTile = axial.key(characterCoord) === axial.key(assignedCoord)
		if (!onAssignedTile) {
			traces.convey({ character, alveolus }).warn?.('[conveyStep] skipped: character is off assigned alveolus tile', {
				character: debugObjectId(character),
				characterTile: characterCoord ? axial.key(characterCoord) : undefined,
				assignedTile: assignedCoord ? axial.key(assignedCoord) : undefined,
				alveolus: alveolus.name,
				actionDescription: character.actionDescription,
			})
			return undefined
		}
		// Get movement(s) - either a single movement or a cycle
		const movements = alveolus.aGoodMovement
		if (!movements || movements.length === 0) {
			traces.convey({ character, alveolus }).log?.(`[conveyStep] no movement for ${alveolus.name}`, {
				character: debugObjectId(character),
				alveolus: alveolus.name,
				incomingGoods: alveolus.incomingGoods,
			})
			alveolus.hive?.invalidateConveyPlanning('conveyStep.no-work')
			return waitStep(alveolus)
		}

		const hive = alveolus.hive
		const movementData: MovementData[] = []
		traces.convey({ character, alveolus }).log?.(`[conveyStep] start ${movements.length} movement(s) at ${alveolus.name}`, {
			character: debugObjectId(character),
			alveolus: alveolus.name,
			movements: movements.map(({ movement, fromSnapshot }) => ({
				goodType: movement.goodType,
				movementRef: movementRefId(movement.ref),
				from: axial.key(fromSnapshot),
				next: movement.path[0] ? axial.key(movement.path[0]) : undefined,
				pathLength: movement.path.length,
			})),
		})

		for (const selection of movements) {
			const movement = selection.movement
			const from = selection.fromSnapshot
			const sourceFulfilled = false
			let moving: LooseGood | undefined
			if (
				!hive.ensureMovementInvariant(movement, {
					expectedFrom: from,
					warnLabel: '[conveyStep] Invalid movement before pickup',
					allowClaimedSourceGap: false,
				})
			) {
				continue
			}
			hive.assertMovementMine(movement, {
				label: 'conveyStep.before-pickup',
				expectedFrom: from,
				expectClaimed: false,
				requireTracked: true,
				requireSourceValid: true,
				requireTargetValid: true,
			})
			if (!movement.allocations?.source) {
				traces.convey({ character, alveolus }).warn?.('[conveyStep] Missing source allocation', movement)
				continue
			}
			try {
				const movementHive = currentHive(movement)
				const sourceReason = (
					movement.allocations.source as
						| (typeof movement.allocations.source & { reason?: { type?: string } })
						| undefined
				)?.reason
				if (!isTileCoord(from)) {
					const sourceStorage = movementHive.storageAt(from)
					assert(sourceStorage, 'conveyStep: border source storage must exist')
					if (
						sourceReason?.type !== 'convey.path' ||
						sourceStorage.available(movement.goodType) > 0
					) {
						if (
							!movementHive.bindMovementSourceToTransitStorage(
								movement,
								sourceStorage,
								'conveyStep.before-claim.border-source'
							)
						) {
							throw new ConveyStaleBookkeepingError('Border source rebind failed before claim')
						}
					}
				}
				movementHive.noteMovementLifecycle(movement, 'conveyStep.start')
				movementHive.noteMovementStorageCheckpoint(
					movement,
					'conveyStep.before-claim.storage',
					from
				)
				claimMovement(movement)
				enqueueBorderStoragePresentationChange(character, from)
				movementHive.assertMovementMine(movement, {
					label: 'conveyStep.after-claim.before-source-fulfill',
					expectedFrom: from,
					expectClaimed: true,
					requireTracked: false,
					requireSourceValid: true,
					requireTargetValid: true,
					allowClaimedSourceGap: true,
					allowClaimedTerminalPath: true,
					allowUntracked: true,
				})
				assert(movement.path.length > 0, 'conveyStep: empty movement path')

				movementHive.noteMovementStorageCheckpoint(
					movement,
					'conveyStep.before-source-fulfill.storage',
					from
				)
				movementHive.noteMovementStorageCheckpoint(
					movement,
					'conveyStep.after-source-fulfill.storage',
					from
				)
				movementHive.assertMovementMine(movement, {
					label: 'conveyStep.after-source-fulfill.before-hop',
					expectedFrom: from,
					expectClaimed: true,
					requireTracked: false,
					requireSourceValid: true,
					requireTargetValid: true,
					allowClaimedTerminalPath: true,
					allowUntracked: true,
				})

				const hop = movement.prepareHop()
				traces.convey({ character, alveolus }).log?.(
					`[conveyStep] hop prepared ${movement.goodType} ref#${movementRefId(movement.ref)} ${axial.key(from)} -> ${axial.key(hop)} remaining=${movement.path.length}`,
					{
						character: debugObjectId(character),
						goodType: movement.goodType,
						movementRef: movementRefId(movement.ref),
						from: axial.key(from),
						hop: axial.key(hop),
						remainingPathLength: movement.path.length,
					}
				)

				moving = character.game.hex.looseGoods.add(from, movement.goodType, {
					position: from,
					unavailable: true,
				})
				traces.convey({ character, alveolus }).log?.(
					`[conveyStep] visual good ${movement.goodType} ref#${movementRefId(movement.ref)} from=${axial.key(from)} to=${axial.key(hop)}`,
					{
						character: debugObjectId(character),
						goodType: movement.goodType,
						movementRef: movementRefId(movement.ref),
						from: axial.key(from),
						hop: axial.key(hop),
					}
				)

				movementData.push({
					movement,
					hop,
					from,
					moving,
					sourceFulfilled,
				})
			} catch (error) {
				cleanupFailedConveyMovement(character, {
					movement,
					from,
					moving,
					sourceFulfilled,
				} satisfies FailedConveyMovementData)
				for (const prev of movementData) cleanupFailedConveyMovement(character, prev)
				throw error
			}
		}
		if (movementData.length === 0) {
			traces.convey({ character, alveolus }).log?.(`[conveyStep] no valid movement data for ${alveolus.name}`, {
				character: debugObjectId(character),
				alveolus: alveolus.name,
			})
			return waitStep(alveolus)
		}

		if (!rebindConveyMovementRows(movementData)) {
			for (const row of movementData) {
				cleanupFailedConveyMovement(character, {
					movement: row.movement,
					from: row.from,
					moving: row.moving,
					sourceFulfilled: true,
				} satisfies FailedConveyMovementData)
			}
			for (const { movement } of movementData) {
				currentHive(movement).wakeWanderingWorkersNear(movement.provider, movement.demander)
			}
			throw new ConveyStaleBookkeepingError('Movement became invalid before convey animation')
		}

		const totalTime = getConveyDuration(character.freightTransferTime, movementData)
		traces.convey({ character, alveolus }).log?.(`[conveyStep] animate ${movementData.length} movement(s)`, {
			character: debugObjectId(character),
			totalTime,
			deferFirstTick: true,
			movements: movementData.map(({ movement, from, hop }) => ({
				goodType: movement.goodType,
				movementRef: movementRefId(movement.ref),
				from: axial.key(from),
				hop: axial.key(hop),
				hopDistance: axial.distance(from, hop),
				hopDuration:
					character.freightTransferTime *
					Math.max(1, axial.distance(from, hop)) *
					movementData.length,
				remainingPathLength: movement.path.length,
			})),
		})

		// Create unified MultiMoveStep that animates all movements
		const description =
			movementData.length === 1 ? `convey.${movementData[0].movement.goodType}` : `convey.cycle`
		const descriptionKey =
			movementData.length === 1
				? {
						key: 'work.convey',
						params: { goodType: movementData[0].movement.goodType },
					}
				: { key: 'work.convey.cycle' }
		const visualMovements = getConveyVisualMovements(movementData)
		const conveyStepRef: { step?: MultiMoveStep } = {}
		// Widget endpoints: provider/demander alveoli for single-party hops, else
		// the worker's own alveolus tile (cycle / dock parties have no linkable
		// alveolus — `VehicleFreightDock` is not a `GameObject`).
		const firstMovement = movementData[0]!.movement
		const conveyProvider =
			movementData.length === 1 && firstMovement.provider instanceof Alveolus
				? firstMovement.provider
				: undefined
		const conveyDemander =
			movementData.length === 1 && firstMovement.demander instanceof Alveolus
				? firstMovement.demander
				: undefined
		const step = new MultiMoveStep(
			totalTime,
			visualMovements,
			'work',
			description,
			() => {
				if (!rebindConveyMovementRows(movementData)) {
					conveyStepRef.step?.cancel('stale-rebind')
				}
			},
			true,
			true,
			descriptionKey,
			conveyProvider || conveyDemander
				? {
						provider: conveyProvider,
						demander: conveyDemander,
						goodType: movementData[0]!.movement.goodType,
					}
				: undefined
		).addTraceInfo({
			characterUid: debugObjectId(character),
			characterName: character.name,
			alveolus: alveolus.name,
			movements: movementData.map(({ movement, from, hop }) => ({
				goodType: movement.goodType,
				movementRef: movementRefId(movement.ref),
				from: axial.key(from),
				hop: axial.key(hop),
				pathLength: movement.path.length,
				provider: movement.provider.name,
				demander: movement.demander.name,
			})),
		}) as MultiMoveStep
		conveyStepRef.step = step
		for (const { movement, hop } of movementData) {
			if (!movement.path.length) continue
			// The final tile hop is already covered by the movement target allocation. Allocating
			// the tile storage again here can reject valid dock deliveries before the vehicle receives them.
			if (movement.path.length === 1 && isTileCoord(hop)) continue
			const movementHive = currentHive(movement)
			const nextStorage = movementHive.storageAt(hop)
			assert(nextStorage, 'nextStorage must be defined for intermediate hop')
			const hopResult = nextStorage.allocate({ [movement.goodType]: 1 }, step)
			if (hopResult !== undefined) {
				traces.convey({ character, alveolus }).warn?.(
					`[conveyStep] hop allocation refused ${movement.goodType} ref#${movementRefId(movement.ref)} at=${axial.key(hop)} reason=${hopResult}`,
					{
						character: debugObjectId(character),
						goodType: movement.goodType,
						movementRef: movementRefId(movement.ref),
						hop: axial.key(hop),
						reason: hopResult,
					}
				)
				step.cancel('conveyStep.hop-allocation-failed')
				for (const row of movementData) cleanupFailedConveyMovement(character, row)
				movementHive.wakeWanderingWorkersNear(movement.provider, movement.demander)
				return waitStep(alveolus)
			}
			movementHive.noteMovementLifecycle(movement, 'conveyStep.after-step-hop-alloc')
			movementHive.noteMovementStorageCheckpoint(
				movement,
				'conveyStep.after-step-hop-alloc.storage',
				hop
			)
		}
		return step
			.onCancelled(() => {
				rebindConveyMovementRows(movementData)
				for (const { movement, moving } of movementData) {
					if (moving && !moving.isRemoved) moving.remove()
					if (!currentHive(movement).isMovementAlive(movement)) {
						continue
					}
					const movementHive = currentHive(movement)
					movementHive.noteMovementLifecycle(movement, 'conveyStep.canceled')
					releaseMovementClaim(movement)
				}
			})
			.onFulfilled(() => {
				const hopAllocationFulfilled = new Set<TrackedMovement['ref']>()
				try {
					for (const { movement } of movementData) {
						if (
							movement.path.length &&
							!(movement.path.length === 1 && isTileCoord(movement.path[0]!))
						) {
							hopAllocationFulfilled.add(movement.ref)
						}
					}
					traces.convey({ character, alveolus }).log?.(`[conveyStep] fulfilled animation`, {
						character: debugObjectId(character),
						movements: movementData.map(({ movement, hop }) => ({
							goodType: movement.goodType,
							movementRef: movementRefId(movement.ref),
							hop: axial.key(hop),
							remainingPathLength: movement.path.length,
						})),
					})
					if (!rebindConveyMovementRows(movementData)) {
						throw new ConveyStaleBookkeepingError('Movement became invalid after hop handoff')
					}
					for (const row of movementData) {
						const { movement, moving, hop } = row
						const movementHive = currentHive(movement)
						const nextStorage = movementHive.storageAt(hop)

						if (!moving.isRemoved) moving.remove()
						movementHive.fulfillMovementSource(movement, 'conveyStep.finished.source')
						if (!isTileCoord(row.from)) {
							const sourceStorage = movementHive.storageAt(row.from)
							if (sourceStorage?.available(movement.goodType)) {
								sourceStorage.removeGood(movement.goodType, 1)
							}
						}
						row.sourceFulfilled = true
						const landed = movement.hop()!
						assert(
							axial.key(landed) === axial.key(hop),
							`conveyStep.fulfilled: hop drifted ${axial.key(landed)} !== ${axial.key(hop)}`
						)
						if (!movement.path.length) {
							if (!movement.allocations?.target) {
								console.error('Target allocation missing for', movement)
								throw new ConveyStaleBookkeepingError('Target allocation missing')
							}
							const demanderStorage = movement.demander.storage
							traces.convey({ character, alveolus }).log?.('[conveyStep.terminal.after-source-fulfill]', {
								character: debugObjectId(character),
								goodType: movement.goodType,
								movementRef: movementRefId(movement.ref),
								at: axial.key(hop),
								source: commitmentTrace(movement.allocations.source),
								target: commitmentTrace(movement.allocations.target),
								demander: movement.demander.name,
								demanderStorage: storageTrace(demanderStorage, movement.goodType),
							})
							releaseMovementClaim(movement)
							movementHive.noteMovementLifecycle(movement, 'conveyStep.finished.terminal')
							traces.convey({ character, alveolus }).log?.('[conveyStep.terminal.before-finish]', {
								character: debugObjectId(character),
								goodType: movement.goodType,
								movementRef: movementRefId(movement.ref),
								at: axial.key(hop),
								source: commitmentTrace(movement.allocations.source),
								target: commitmentTrace(movement.allocations.target),
								demander: movement.demander.name,
								demanderStorage: storageTrace(demanderStorage, movement.goodType),
							})
							movement.finish()
							traces.convey({ character, alveolus }).log?.('[conveyStep.terminal.after-finish]', {
								character: debugObjectId(character),
								goodType: movement.goodType,
								movementRef: movementRefId(movement.ref),
								at: axial.key(hop),
								source: commitmentTrace(movement.allocations.source),
								target: commitmentTrace(movement.allocations.target),
								demander: movement.demander.name,
								demanderStorage: storageTrace(demanderStorage, movement.goodType),
							})
							traces.convey({ character, alveolus }).log?.(
								`[conveyStep] terminal finished ${movement.goodType} ref#${movementRefId(movement.ref)} at=${axial.key(hop)}`,
								{
									character: debugObjectId(character),
									goodType: movement.goodType,
									movementRef: movementRefId(movement.ref),
									at: axial.key(hop),
								}
							)
						} else {
							assert(nextStorage, 'nextStorage must be defined for intermediate hop')
							movementHive.noteMovementStorageCheckpoint(
								movement,
								'conveyStep.finished.before-hop-rebind',
								hop
							)
							if (
								!movementHive.bindMovementSourceToTransitStorage(
									movement,
									nextStorage,
									'conveyStep.finished.rebind'
								)
							) {
								throw new ConveyStaleBookkeepingError('Reserve for next hop failed')
							}
							row.sourceFulfilled = true
							// Only re-index the movement when another conveyor still needs to pick it up.
							// Final-hop movements should stay out of hive.movingGoods; otherwise terminal
							// path=[] ghost entries can linger at the destination and poison job selection.
							movement.place()
							movementHive.noteMovementStorageCheckpoint(
								movement,
								'conveyStep.after-place.storage',
								hop
							)
							movementHive.assertMovementMine(movement, {
								label: 'conveyStep.after-place',
								expectedFrom: hop,
								expectClaimed: true,
								requireTracked: true,
								requireSourceValid: true,
								requireTargetValid: true,
								allowClaimedTerminalPath: true,
							})
							traces.convey({ character, alveolus }).log?.(
								`[conveyStep] placed intermediate ${movement.goodType} ref#${movementRefId(movement.ref)} at=${axial.key(hop)}`,
								{
									character: debugObjectId(character),
									goodType: movement.goodType,
									movementRef: movementRefId(movement.ref),
									at: axial.key(hop),
									remainingPathLength: movement.path.length,
								}
							)
							if (
								!movementHive.ensureMovementInvariant(movement, {
									expectedFrom: hop,
									warnLabel: '[conveyStep] Invalid movement after place',
								})
							) {
								throw new ConveyStaleBookkeepingError('Movement became invalid after place')
							}
							traces.convey({ character, alveolus }).log?.(
								`[conveyStep] rebound source ${movement.goodType} ref#${movementRefId(movement.ref)} at=${axial.key(hop)} remaining=${movement.path.length}`,
								{
									character: debugObjectId(character),
									goodType: movement.goodType,
									movementRef: movementRefId(movement.ref),
									at: axial.key(hop),
									remainingPathLength: movement.path.length,
								}
							)
							currentHive(movement).assertMovementMine(movement, {
								label: 'conveyStep.after-hop-rebind.before-unclaim',
								expectedFrom: hop,
								expectClaimed: true,
								requireTracked: true,
								requireSourceValid: true,
								requireTargetValid: true,
								allowClaimedSourceGap: true,
								allowClaimedTerminalPath: true,
							})
							if (
								!currentHive(movement).ensureMovementInvariant(movement, {
									expectedFrom: hop,
									warnLabel: '[conveyStep] Invalid movement after hop handoff',
								})
							) {
								throw new ConveyStaleBookkeepingError('Movement became invalid after hop handoff')
							}
							releaseMovementClaim(movement)
							currentHive(movement).assertMovementMine(movement, {
								label: 'conveyStep.after-hop-handoff',
								expectedFrom: hop,
								expectClaimed: false,
								requireTracked: true,
								requireSourceValid: true,
								requireTargetValid: true,
							})
							currentHive(movement).wakeWanderingWorkersNear(movement.provider, movement.demander)
						}
					}
					for (const { movement } of movementData) {
						currentHive(movement).assertBorderTransitStorageInvariant('[conveyStep.finished]')
					}
				} catch (error) {
					rebindConveyMovementRows(movementData)
					for (const { movement } of movementData) {
						currentHive(movement).noteMovementCaughtError(
							movement,
							'conveyStep.finished.catch',
							error
						)
					}
					for (const movement of movementData) {
						cleanupFailedConveyMovement(character, {
							...movement,
							hopAllocationFulfilled: hopAllocationFulfilled.has(movement.movement.ref),
						})
					}
					// The movement trail already records the caught error; surface at
					// error level too so test diagnostics fail on it unless allowed.
					traces.convey({ character, alveolus }).error?.('[conveyStep] Error in finished callback:', error)
					throw error
				}
			})
			.onFinal(() => {
				// Clean up any remaining loose goods. Note: looseGoods should *not* disappear. For now, this shouldn't happen - but if it happened, looseGoods should be stored as looseGoods
				for (const { moving } of movementData) {
					if (!moving.isRemoved) debugger
				}
			})
	}
	@contract()
	harvestStep(): AEvolutionStep | undefined {
		const unbuiltLand = this[subject].tile.content as UnBuiltLand
		if (!(unbuiltLand instanceof UnBuiltLand)) {
			traces.work({ character: this[subject] }).error?.('[harvestStep] Tile content not UnBuiltLand', {
				characterUid: debugObjectId(this[subject]) ?? '',
				content: this[subject].tile.content?.constructor.name,
			})
			return
		}
		// assert(unbuiltLand instanceof UnBuiltLand, 'tile.content must be an UnBuiltLand')
		const alveolus = this[subject].assignedAlveolus as Ssh.AlveolusDefinition<Ssh.HarvestingAction>
		assert(alveolus, 'assignedAlveolus must be set')
		assert(alveolus.action.type === 'harvest', 'assignedAlveolus.action must be a harvest')
		const action = alveolus.action as Ssh.HarvestingAction
		if (action.deposit !== unbuiltLand.deposit?.name) {
			const tileCoord = toAxialCoord(this[subject].tile.position)
			traces.work({ character: this[subject] }).warn?.('work.harvestStep.skip', {
				character: this[subject].name,
				characterUid: debugObjectId(this[subject]) ?? '',
				reason: 'deposit-mismatch',
				assignedAlveolus: this[subject].assignedAlveolus?.name,
				expectedDeposit: action.deposit,
				actualDeposit: unbuiltLand.deposit?.name,
				tileQ: tileCoord?.q,
				tileR: tileCoord?.r,
			})
			// Attempt immediate fallback: ask the alveolus for a fresh harvest target
			// from the worker's current position, avoiding a full work-planning round-trip.
			const provider = getActionJobProvider('harvest')
			const fallback = provider?.(alveolus as any).jobForCharacter(this[subject] as any)
			if (fallback && fallback.job === 'harvest' && fallback.path?.length) {
				traces.work({ character: this[subject] }).warn?.('work.harvestStep.replanned', {
					character: this[subject].name,
					characterUid: debugObjectId(this[subject]) ?? '',
					reason: 'deposit-mismatch-fallback',
					assignedAlveolus: this[subject].assignedAlveolus?.name,
					expectedDeposit: action.deposit,
					previousTileQ: tileCoord?.q,
					previousTileR: tileCoord?.r,
					fallbackPathLength: fallback.path.length,
				})
				return this.travelAndHarvest(fallback)
			}
			this[subject].game.invalidateWorkPlanning('harvest.deposit-mismatch')
			// No valid harvest target nearby from the current tile —
			// yield so the NPC script loop re-evaluates via myNextJob.
			return harvestGiveUp(this[subject], action.deposit)
		}
		const isMaturePlantedTree =
			action.deposit === 'tree' &&
			unbuiltLand.deposit?.name === 'tree' &&
			hasMaturePlantedTree(unbuiltLand)
		const outputMultiplier = isMaturePlantedTree ? plantedTreeWoodYield : 1
		if (!isMaturePlantedTree || !harvestMaturePlantedTree(unbuiltLand)) {
			const deposit = unbuiltLand.deposit!
			deposit.amount -= 1
			if (deposit.amount <= 0) {
				unbuiltLand.deposit = undefined
				unbuiltLand.plantedTrees = undefined
				this[subject].game.invalidateWorkPlanning('harvest.deposit-cleared')
			} else if (unbuiltLand.plantedTrees) {
				unbuiltLand.plantedTrees = normalizePlantedTrees(unbuiltLand.plantedTrees, deposit)
			}
			this[subject].game.notifyTerrainDepositsChanged(this[subject].tile)
		}
		return new DurationStep(
			this[subject].assignedAlveolus!.workTime,
			'work',
			`harvest.${this[subject].assignedAlveolus!.name}`,
			{ key: 'work.harvest', params: { alveolus: this[subject].assignedAlveolus!.name } },
			this[subject].assignedAlveolus
		).onFulfilled(() => {
			const character = this[subject]
			const { game, tile } = character
			for (const [goodType, qty] of Object.entries(alveolus.action.output) as [
				GoodType,
				number,
			][]) {
				let remaining = qty * outputMultiplier
				while (remaining > epsilon) {
					const chunk = remaining >= 1 ? 1 : remaining
					// Omit `position` in options so loose good uses `tile.position` (character.position
					// can be fine-grained and fail looseGoods.add's axial proximity assert).
					game.hex.looseGoods.add(tile, goodType)
					remaining -= chunk
				}
			}
		})
	}

	/**
	 * Walk to a new harvest target and then harvest, used as a fallback when
	 * arriving at a tile whose deposit no longer matches the alveolus action.
	 */
	travelAndHarvest(job: import('ssh/types/base').HarvestJob): AEvolutionStep | undefined {
		const character = this[subject]
		const lastStep = job.path?.at(-1)
		if (!lastStep) {
			// Already on the correct tile — harvest directly
			return this.harvestStep()
		}
		const targetTile = character.game.hex.getTile(lastStep)
		if (!targetTile) {
			character.game.invalidateWorkPlanning('harvest.deposit-mismatch')
			return
		}
		// Walk to the target tile, then harvest
		const from = axial.round(toAxialCoord(character.position)!)
		const toCoord = toAxialCoord(lastStep)
		if (!toCoord) {
			character.game.invalidateWorkPlanning('harvest.deposit-mismatch')
			return
		}
		const to = axial.round(toCoord)
		const distance = axial.distance(from, to)
		if (distance <= 0) {
			return this.harvestStep()
		}
		const walkDuration = characterWalkDuration(character, character.position, targetTile.position)
		return new MoveToStep(
			walkDuration,
			character,
			targetTile.position,
			'work',
			`harvest.${character.assignedAlveolus!.name}.replan`,
			{ key: 'work.harvest', params: { alveolus: character.assignedAlveolus!.name } }
		).onFulfilled(() => {
			// MoveToStep only updates the visual foot position; `_tile` must be
			// transitioned explicitly so `harvestStep` sees the deposit tile.
			// Use `stepOn` so board occupancy is tracked.
			character.stepOn(targetTile)
		})
	}

	@contract()
	plantTreeStep() {
		const forester = this[subject].assignedAlveolus
		assert(forester instanceof ForesterAlveolus, 'assignedAlveolus must be a forester')
		return new DurationStep(
			forester.workTime,
			'work',
			'forester.plant-in-zone',
			{
				key: 'work.forester',
				params: { alveolus: forester.name },
			},
			forester
		).onFulfilled(() => {
			forester.plantAtCurrentTile(this[subject])
		})
	}
	@contract()
	transformStep() {
		const alveolus = this[subject].assignedAlveolus as TransformAlveolus
		assert(alveolus, 'assignedAlveolus must be set')
		assert(alveolus.action.type === 'transform', 'assignedAlveolus.action must be a transform')
		if (!alveolus.canWork) return

		const unloadGood = alveolus.nextUnloadGood
		if (unloadGood) {
			const commitment = new Commitment(`transform.unload.${alveolus.name}.${unloadGood}`)
			const result = alveolus.storage.allocate({ [unloadGood]: 1 }, commitment)
			if (result !== undefined) {
				traces.work({ character: this[subject] }).error?.('[transformStep] Failed to allocate unload output:', result)
				commitment.cancel('transform.unload.failed')
				return waitStep(alveolus)
			}
			return new DurationStep(
				transformBoundaryDurationSeconds,
				'work',
				`transform.unload.${alveolus.name}.${unloadGood}`,
				{ key: 'transform.unload', params: { alveolus: alveolus.name, goodType: unloadGood } },
				alveolus
			)
				.onFulfilled(() => {
					commitment.fulfill()
					alveolus.setProcessBuffer(unloadGood, 0)
				})
				.onCancelled(() => {
					commitment.cancel('transform.unload.cancelled')
				})
		}

		const loadGood = alveolus.nextLoadGood
		if (loadGood) {
			const commitment = new Commitment(`transform.load.${alveolus.name}.${loadGood}`)
			const result = alveolus.storage.reserve({ [loadGood]: 1 }, commitment)
			if (result !== undefined) {
				traces.work({ character: this[subject] }).error?.('[transformStep] Failed to reserve load input:', result)
				commitment.cancel('transform.load.failed')
				return waitStep(alveolus)
			}
			return new DurationStep(
				transformBoundaryDurationSeconds,
				'work',
				`transform.load.${alveolus.name}.${loadGood}`,
				{ key: 'transform.load', params: { alveolus: alveolus.name, goodType: loadGood } },
				alveolus
			)
				.onFulfilled(() => {
					commitment.fulfill()
					alveolus.setProcessBuffer(loadGood, 1)
				})
				.onCancelled(() => {
					commitment.cancel('transform.load.cancelled')
				})
		}

		const duration = transformProcessDuration(alveolus)
		if (duration === undefined) {
			return waitStep(alveolus)
		}
		return new TransformProcessStep(alveolus, duration, { ...alveolus.processBuffers })
	}
	@contract()
	defragmentStep() {
		const character = this[subject]
		const alveolus = character.assignedAlveolus as StorageAlveolus
		assert(
			alveolus instanceof StorageAlveolus && alveolus.storage instanceof SlottedStorage,
			'assignedAlveolus must be a slotted StorageAlveolus'
		)
		const fragmentedGoodType = alveolus.storage.fragmented
		assert(fragmentedGoodType, 'alveolus must be fragmented')
		const takeCommitment = new Commitment(`defragment.take.${alveolus.name}`)
		const takeResult = alveolus.storage.allocate({ [fragmentedGoodType]: 1 }, takeCommitment)
		if (takeResult !== undefined) {
			traces.work({ character: this[subject] }).error?.('[defragmentStep] Failed to allocate take:', takeResult)
			takeCommitment.cancel('defragment.take.failed')
			return
		}
		const arrangeCommitment = new Commitment(`defragment.arrange.${alveolus.name}`)
		const arrangeResult = alveolus.storage.reserve({ [fragmentedGoodType]: 1 }, arrangeCommitment)
		if (arrangeResult !== undefined) {
			traces.work({ character: this[subject] }).error?.('[defragmentStep] Failed to reserve arrange:', arrangeResult)
			takeCommitment.cancel('defragment.arrange.failed')
			arrangeCommitment.cancel('defragment.arrange.failed')
			return
		}
		return new DurationStep(
			character.freightTransferTime,
			'work',
			`defragment.${alveolus.name}`,
			undefined,
			alveolus
		)
			.onFulfilled(() => {
				takeCommitment.fulfill()
				arrangeCommitment.fulfill()
			})
			.onCancelled(() => {
				takeCommitment.cancel('defragment.cancelled')
				arrangeCommitment.cancel('defragment.cancelled')
			})
	}
	@contract()
	foundationStep() {
		// Character must be on an UnBuiltLand tile with a site
		const character = this[subject]
		const tileCoord = toAxialCoord(character.tile.position)
		const content = character.tile.content
		if (!(content instanceof UnBuiltLand) || !content.site) {
			traces.work({ character }).warn?.('work.foundationStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'not-project-land',
				tileQ: tileCoord?.q,
				tileR: tileCoord?.r,
				contentType: content?.constructor?.name,
			})
			return
		}
		if (content.tile.isBurdened) {
			traces.work({ character }).warn?.('work.foundationStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'tile-burdened',
				tileQ: tileCoord?.q,
				tileR: tileCoord?.r,
				looseGoods: content.tile.looseGoods.length,
				availableLooseGoods: content.tile.availableGoods.length,
			})
			return
		}
		const site = content.site
		// Redundant assert for TS narrowing, or just cast
		// assert(content instanceof UnBuiltLand, 'Tile must be UnBuiltLand')
		// assert(content.site, 'UnBuiltLand must have a site')
		const target = constructionTargetFromSite(site)
		assert(target, 'UnBuiltLand site must map to a construction target')

		const constructionSite = content.constructionSite ?? createConstructionSiteState(target)

		content.constructionSite = constructionSite
		setConstructionFoundationDeliveredGoods(
			constructionSite,
			content.foundationStorage?.stock ?? {}
		)
		if (!foundationGoodsComplete(constructionSite)) {
			traces.work({ character }).warn?.('work.foundationStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'missing-foundation-goods',
				tileQ: tileCoord?.q,
				tileR: tileCoord?.r,
				requiredGoods: constructionSite.foundationRequiredGoods,
				deliveredGoods: constructionSite.foundationDeliveredGoods,
			})
			return
		}
		constructionSite.phase = 'foundation'
		traces.work({ character }).log?.('work.foundationStep.start', {
			character: character.name,
			characterUid: debugObjectId(character),
			site,
			tileQ: tileCoord?.q,
			tileR: tileCoord?.r,
			targetKind: target.kind,
			target:
				target.kind === 'alveolus'
					? target.alveolusType
					: target.kind === 'dwelling'
						? target.tier
						: undefined,
		})
		return new DurationStep(
			constructionSite.foundationWorkSeconds,
			'work',
			'foundation',
			undefined,
			character.tile
		).onFulfilled(() => {
			for (const [good, qty] of Object.entries(constructionSite.foundationRequiredGoods)) {
				content.foundationStorage?.removeGood(good as GoodType, qty ?? 0)
			}
			setConstructionFoundationConsumedGoods(
				constructionSite,
				constructionSite.foundationRequiredGoods
			)
			applyConstructionConcreteTerrain(content.tile)
			content.tile.content = createConstructionShell(content.tile, constructionSite)
			if (target.kind === 'dwelling') {
				const ac = toAxialCoord(content.tile.position)
				traces.residential.log?.('[residential] foundation -> BuildDwelling', {
					tier: target.tier,
					q: ac?.q,
					r: ac?.r,
				})
			}
		})
	}

	@contract()
	constructionStep() {
		// Character must already be on the construction site tile
		const content = this[subject].tile.content
		if (isConstructionSiteShell(content)) {
			const site = content
			assert(site.isReady, 'Construction site must be ready')
			const totalSeconds = site.constructionSite.recipe.workSeconds
			const remaining = Math.max(0, totalSeconds - site.constructionWorkSecondsApplied)
			const stepDescription = constructionShellStepDescription(site)
			const finalize = () => finalizeConstructionShell(site)
			if (remaining <= 0) {
				site.constructionSite.phase = 'building'
				site.constructionSite.workSecondsApplied = totalSeconds
				site.constructionWorkSecondsApplied = totalSeconds
				finalize()
				return
			}
			site.constructionSite.phase = 'building'
			const baselineApplied = site.constructionWorkSecondsApplied
			const step = new ConstructionDurationStep(
				remaining,
				stepDescription,
				(evolution) => {
					site.constructionSite.workSecondsApplied = baselineApplied + evolution * remaining
				},
				site.tile
			)
			return step
				.onFulfilled(() => {
					site.constructionWorkSecondsApplied = totalSeconds
					site.constructionSite.workSecondsApplied = totalSeconds
					finalize()
				})
				.onCancelled(() => {
					const progressFraction = Math.min(1, Math.max(0, step.evolution))
					site.constructionWorkSecondsApplied += progressFraction * remaining
					site.constructionSite.workSecondsApplied = site.constructionWorkSecondsApplied
					site.constructionSite.phase = 'waiting_construction'
				})
		}
		// The site was finalized while this engineer was walking to it (another
		// engineer finished it, or a variant queue advanced past the last step).
		// This is a legitimate race, not a hard invariant violation: yield a short
		// idle step so the script loop re-plans (`findAction`) against the freshly
		// invalidated work-planning cache instead of throwing inside the reactive
		// batch and breaking it.
		traces.work({ character: this[subject] }).warn?.('work.constructionStep.skip', {
			character: this[subject].name,
			characterUid: debugObjectId(this[subject]) ?? '',
			reason: 'site-finalized-during-approach',
			contentType: content?.constructor?.name,
		})
		return new DurationStep(
			0.5,
			'idle',
			'construction.re-plan',
			{
				key: 'work.construction.wait',
			},
			this[subject].tile
		)
	}

	/**
	 * Demolish the structure on the character's current tile (a working project's
	 * tile demolition todo). Refunds ~50% of construction materials as loose goods
	 * and restores the tile to `UnBuiltLand`, then clears the todo.
	 */
	@contract()
	demolishStep() {
		const character = this[subject]
		const tileCoord = toAxialCoord(character.tile.position)
		const content = character.tile.content

		const clearTodo = () => {
			if (!tileCoord) return
			for (const project of character.game.projects.workingProjects) {
				character.game.projects.removeDemolition(project, [tileCoord.q, tileCoord.r])
			}
		}

		if (!content || content instanceof UnBuiltLand) {
			// Another engineer already demolished this tile while we walked here.
			clearTodo()
			traces.work({ character: this[subject] }).warn?.('work.demolishStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'already-demolished',
				tileQ: tileCoord?.q,
				tileR: tileCoord?.r,
				contentType: content?.constructor?.name,
			})
			return new DurationStep(
				0.5,
				'idle',
				'demolish.re-plan',
				{
					key: 'work.demolish.wait',
				},
				character.tile
			)
		}

		traces.work({ character: this[subject] }).log?.('work.demolishStep.start', {
			character: character.name,
			characterUid: debugObjectId(character),
			tileQ: tileCoord?.q,
			tileR: tileCoord?.r,
			contentType: content.constructor?.name,
		})
		return new DurationStep(
			construction.demolition.structureTime,
			'work',
			'demolish',
			undefined,
			character.tile
		).onFulfilled(() => {
			demolishStructure(character.tile)
			clearTodo()
			// A deferred entry on this tile (bulldoze → … → construction) can now build.
			if (tileCoord) character.game.materializeDeferredEntriesAt(tileCoord)
		})
	}

	/**
	 * Demolish a single road segment (border midpoint) from a working project's
	 * road demolition todo. The engineer stands on the border's **anchor tile**
	 * (the same tile used for building), works there, removes the segment, and
	 * refunds ~50% of its construction goods as loose goods on that tile.
	 */
	@contract()
	demolishRoadStep() {
		const character = this[subject]
		const job = character.assignedAlveolus?.getJob(character)

		const bail = () =>
			new DurationStep(
				0.5,
				'idle',
				'demolishRoad.re-plan',
				{
					key: 'work.demolishRoad.wait',
				},
				character.tile
			)

		if (job?.job !== 'demolishRoad') {
			traces.work({ character: this[subject] }).warn?.('work.demolishRoadStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'not-demolish-road',
			})
			return bail()
		}

		const coord = job.coord
		const roadType = character.game.hex.getRoadType({ q: coord[0], r: coord[1] })
		const anchor = roadAnchorTile(character.game, coord)
		if (!roadType) {
			// Segment already gone — clear the todo and re-plan.
			character.game.projects.removeRoadDemolition(job.project, coord)
			traces.work({ character: this[subject] }).warn?.('work.demolishRoadStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'road-already-demolished',
				coordQ: coord[0],
				coordR: coord[1],
			})
			return bail()
		}

		traces.work({ character: this[subject] }).log?.('work.demolishRoadStep.start', {
			character: character.name,
			characterUid: debugObjectId(character),
			coordQ: coord[0],
			coordR: coord[1],
		})
		return new DurationStep(
			construction.demolition.roadTime,
			'work',
			'demolishRoad',
			undefined,
			character.tile
		).onFulfilled(() => {
			demolishRoadSegment(character.game, coord)
			// Refund loose goods on the anchor tile (recoverable/re-usable by the economy).
			if (anchor) {
				spawnRoadLooseGoods(anchor, roadRefundGoods(roadType, () => character.game.random()))
			}
			character.game.projects.removeRoadDemolition(job.project, coord)
		})
	}

	/**
	 * Build a single road segment (border midpoint) from a working project's
	 * pending `roads` list. The engineer stands on the border's **anchor tile**
	 * (which hosts the {@link RoadConstructionSite}), works, and finalizes the site —
	 * consuming its delivered goods and placing the segment.
	 */
	@contract()
	buildRoadStep() {
		const character = this[subject]
		const job = character.assignedAlveolus?.getJob(character)

		const bail = () =>
			new DurationStep(
				0.5,
				'idle',
				'buildRoad.re-plan',
				{
					key: 'work.buildRoad.wait',
				},
				character.tile
			)

		if (job?.job !== 'buildRoad') {
			traces.work({ character: this[subject] }).warn?.('work.buildRoadStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'not-build-road',
			})
			return bail()
		}

		const coord = job.coord
		const anchor = roadAnchorTile(character.game, coord)
		const site = anchor?.content
		if (
			!(site instanceof RoadConstructionSite) ||
			site.coord[0] !== coord[0] ||
			site.coord[1] !== coord[1]
		) {
			// Site not materialized yet, or already built (another engineer raced us).
			if (character.game.hex.getRoadType({ q: coord[0], r: coord[1] })) {
				character.game.projects.removeRoad(job.project, coord)
			}
			traces.work({ character: this[subject] }).warn?.('work.buildRoadStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'road-site-missing',
				coordQ: coord[0],
				coordR: coord[1],
			})
			return bail()
		}
		if (!site.isReady) {
			// Materials not yet complete — wait for the economy to deliver them.
			traces.work({ character: this[subject] }).warn?.('work.buildRoadStep.skip', {
				character: character.name,
				characterUid: debugObjectId(character),
				reason: 'road-goods-missing',
				coordQ: coord[0],
				coordR: coord[1],
			})
			return bail()
		}

		const recipe = roadBuildRecipe(job.roadType)
		traces.work({ character: this[subject] }).log?.('work.buildRoadStep.start', {
			character: character.name,
			characterUid: debugObjectId(character),
			coordQ: coord[0],
			coordR: coord[1],
			roadType: job.roadType,
		})
		return new DurationStep(recipe.time, 'work', 'buildRoad', undefined, anchor).onFulfilled(
			() => {
				site.finalize()
				character.game.projects.removeRoad(job.project, coord)
			}
		)
	}
}

export { WorkFunctions }
