import { deposits } from 'engine-rules'
import { effect, reactive } from 'mutts'
import {
	type ConstructionSiteState,
	constructionTargetFromSite,
	createConstructionSiteState,
	setConstructionFoundationDeliveredGoods,
} from 'ssh/construction-state'
import { traces } from 'ssh/dev/debug'
import { gameIsaTypes } from 'ssh/npcs/utils'
import { residentialBasicDwellingSite } from 'ssh/residential/constants'
import type { Project } from 'ssh/project'
import { SpecificStorage } from 'ssh/storage/specific-storage'
import type { TerrainType } from 'ssh/types'
import type { GoodType } from 'ssh/types/base'
import { LCG, subSeed } from 'ssh/utils/numbers'
import { fastPoissonRandom } from 'ssh/utils/poisson'
import { toAxialCoord } from 'ssh/utils/position'
import type { Tile } from '../tile'
import { TileContent } from './content'
import { GcClassed } from './utils'

export interface PlantedTreesState {
	ages: number[]
}

export const plantedTreeMaxPerTile = 2
export const plantedTreeImmatureAgeSeconds = 30
export const plantedTreeMatureAgeSeconds = 60
export const plantedTreeWoodYield = 6
export const tileLooseGoodsCapacity = 12
export const plantedTreeTileFootprint = plantedTreeWoodYield

export class Deposit extends GcClassed<Ssh.DepositDefinition>() {
	constructor(
		public amount: number,
		definition: Ssh.DepositDefinition,
		resourceName: string
	) {
		super()
		this.assignGameContent(definition, resourceName)
	}

	static create(type: string, amount: number): Deposit | undefined {
		const def = deposits[type as keyof typeof deposits]
		if (!def) return undefined
		return new Deposit(amount, def, type)
	}
}

@reactive
export class UnBuiltLand extends TileContent {
	/** Site identifier (e.g., "build:sawmill") indicating pending construction */
	public site?: string
	public constructionSite?: ConstructionSiteState
	public foundationStorage?: SpecificStorage
	public plantedTrees?: PlantedTreesState
	/** Owning committed project (placement provenance); set when materialized by `commitProject`. */
	public project?: Project
	/** Plan-entry configuration, applied to the finished alveolus at finalize. */
	public planConfiguration?: {
		ref: Ssh.ConfigurationReference
		individual?: Ssh.AlveolusConfiguration
	}
	/** Dispose handle for the foundation-phase effect; cleared when content is replaced. */
	private stopConstructionPhaseEffect?: () => void

	/**
	 * Set a site and clear any existing zone
	 */
	setSite(site: string, constructionSite?: ConstructionSiteState): void {
		this.tile.asGenerated = false
		this.site = site
		const target = constructionTargetFromSite(site)
		this.constructionSite =
			constructionSite ?? (target ? createConstructionSiteState(target) : undefined)
		this.foundationStorage = this.constructionSite
			? new SpecificStorage(
					this.constructionSite.foundationRequiredGoods as Record<GoodType, number>
				)
			: undefined
		if (this.foundationStorage) this.foundationStorage.ownerTile ??= this.tile
		this.foundationStorage?.setPresentationChangeNotifier(() =>
			this.game.enqueueStoragePresentationChange(this.tile)
		)
		this.foundationStorage?.setPlanningChangeNotifier(() =>
			this.game.invalidateWorkPlanning('unbuilt-land.foundation-storage')
		)
		const coord = toAxialCoord(this.tile.position)
		traces.work({ tile: this.tile }).log?.('work.site.set', {
			site,
			tileQ: coord?.q,
			tileR: coord?.r,
			zone: this.tile.zone,
			targetKind: target?.kind,
			target:
				target?.kind === 'alveolus'
					? target.alveolusType
					: target?.kind === 'dwelling'
						? target.tier
						: undefined,
			phase: this.constructionSite?.phase,
			burdened: this.tile.isBurdened,
			looseGoods: this.tile.looseGoods.length,
			availableLooseGoods: this.tile.availableGoods.length,
			deposit: this.deposit?.name,
		})
		this.stopConstructionPhaseEffect?.()
		this.stopConstructionPhaseEffect = undefined
		if (this.constructionSite) {
			// Own only foundation/planned phases. Once foundation work promotes the shared
			// constructionSite onto BuildDwelling/BuildAlveolus, this content is destroyed and the
			// effect must stop — otherwise it fights the shell phase effect over `phase`.
			this.stopConstructionPhaseEffect = effect`unbuilt-land:construction-phase`(() => {
				if (this.destroyed || !this.site || !this.constructionSite) return
				const currentPhase = this.constructionSite.phase
				if (currentPhase !== 'planned' && currentPhase !== 'foundation') return
				setConstructionFoundationDeliveredGoods(
					this.constructionSite,
					this.foundationStorage?.stock ?? {}
				)
				const phase = this.tile.isBurdened ? 'planned' : 'foundation'
				if (this.constructionSite.phase === phase) return
				this.constructionSite.phase = phase
				traces.work({ tile: this.tile }).log?.('work.site.phase', {
					site: this.site,
					phase,
					tileQ: coord?.q,
					tileR: coord?.r,
					zone: this.tile.zone,
					burdened: this.tile.isBurdened,
					looseGoods: this.tile.looseGoods.length,
					availableLooseGoods: this.tile.availableGoods.length,
					deposit: this.deposit?.name,
				})
				this.game.invalidateWorkPlanning('unbuilt-land.construction-phase')
				this.game.enqueueInteractiveChange(this.tile)
			})
		}
		// Residential construction keeps the residential zone marker; alveolus sites clear it.
		if (site !== residentialBasicDwellingSite) {
			this.tile.zone = undefined
		}
		this.game.enqueueInteractiveChange(this.tile)
	}

	override destroy(): void {
		this.stopConstructionPhaseEffect?.()
		this.stopConstructionPhaseEffect = undefined
		super.destroy()
	}

	get name() {
		return ''
	}
	get storage() {
		return this.foundationStorage
	}

	constructor(
		public readonly tile: Tile,
		public terrain: TerrainType,
		public deposit?: Deposit,
		plantedTrees?: PlantedTreesState
	) {
		const tileCoord = toAxialCoord(tile.position)!
		super(tile.board.game, `unbuilt-${tileCoord.q}-${tileCoord.r}`)
		if (plantedTrees) this.plantedTrees = normalizePlantedTrees(plantedTrees, deposit)
	}

	/**
	 * Advance planted tree ages by deltaSeconds.
	 * Fires maturity notification and terrain-deposits-changed when stages transition.
	 */
	advanceGrowth(deltaSeconds: number) {
		if (!this.plantedTrees?.ages.length) return
		const hadMature = hasMaturePlantedTree(this)
		const previousStages = this.plantedTrees.ages.map(plantedTreeStage)
		this.plantedTrees.ages = normalizePlantedTreeAges(
			this.plantedTrees.ages.map((age) => age + deltaSeconds),
			this.deposit
		)
		const nextStages = this.plantedTrees.ages.map(plantedTreeStage)
		if (!hadMature && hasMaturePlantedTree(this)) {
			this.tile.board.game.invalidateWorkPlanning('planted-tree.mature')
		}
		if (nextStages.some((stage, index) => stage !== previousStages[index])) {
			this.tile.board.game.notifyTerrainDepositsChanged(this.tile)
		}
	}

	/**
	 * Generate loose goods from deposit generation configuration.
	 * Uses Poisson distribution for bursty spawning.
	 */
	generateDepositGoods(deltaSeconds: number) {
		if (!this.deposit) return

		const generation = this.deposit.generation
		if (!generation) return

		// Generate each good type based on its rate and deposit amount
		for (const [goodType, rate] of Object.entries(generation)) {
			const totalRate = (rate as number) * this.deposit.amount
			const lambda = totalRate * deltaSeconds

			// Use proper Poisson distribution for bursty generation
			const goodsToSpawn = fastPoissonRandom(lambda, (max?: number, min?: number) =>
				this.game.random(max, min)
			)

			// Spawn the calculated number of goods
			for (let i = 0; i < goodsToSpawn; i++) {
				this.generateGoodAtTile(goodType as any)
			}
		}
	}

	/**
	 * Provide jobs for construction site
	 */
	getJob(): any {
		if (!this.site) return undefined

		// Note: Foundation jobs are provided by engineer alveolus, not by UnBuiltLand
		return undefined
	}

	private generateGoodAtTile(goodType: string) {
		const tileCoord = toAxialCoord(this.tile.position)!

		// Generate random point using triangular distribution
		const u = this.game.random()
		const v = this.game.random()

		const q = (u - v) * 0.5
		const r = v - 0.5

		const randomPos = {
			q: tileCoord.q + q,
			r: tileCoord.r + r,
		}

		// Create the loose good
		this.tile.board.looseGoods.add(this.tile, goodType as any, {
			position: randomPos,
		})
	}

	get debugInfo() {
		return {
			type: 'UnBuiltLand',
			terrain: this.terrain,
			deposit: this.deposit?.amount,
			plantedTrees: this.plantedTrees,
		}
	}
	get walkTime() {
		return this.terrain === 'water' ? Number.POSITIVE_INFINITY : 1
	}
	get background() {
		return `terrain.${this.terrain}`
	}

	/**
	 * Override colorCode to show pink tint/border when there's a site
	 */
	colorCode(): { tint: number; borderColor?: number } {
		if (this.site) {
			return { tint: 0xffb4d9, borderColor: 0xff1493 } // pinkish tint, deep pink border
		}
		return super.colorCode()
	}

	/** Deterministic entry position for deposit interaction on this tile */
	get depositEntryPosition() {
		const tileCoord = toAxialCoord(this.tile.position)!
		const seed = subSeed('deposit-entry', tileCoord.q, tileCoord.r)
		const rnd = LCG('gameSeed', seed)
		// entry biased towards lower side of hex for visibility
		const offsetQ = (rnd() - 0.5) * 0.3
		const offsetR = 0.35 + rnd() * 0.1
		return { q: tileCoord.q + offsetQ, r: tileCoord.r + offsetR }
	}

	canInteract(action: string): boolean {
		// UnBuiltLand can accept building actions, unless a construction site
		// (old "construction order", incl. a committed project entry) already
		// occupies the tile — a sited tile blocks like a shell does.
		if (action.startsWith('build:')) {
			return !this.site
		}
		// UnBuiltLand can accept zoning actions, but only if no project is set
		if (action.startsWith('zone:')) {
			return !this.site // Cannot zone if there's already a project
		}
		// Can also accept other actions if they make sense
		return false
	}
}

gameIsaTypes.unbuilt = (value: any) => {
	return value instanceof UnBuiltLand
}

export function normalizePlantedTreeAges(
	ages: readonly number[] | undefined,
	deposit?: Deposit
): number[] {
	const count = Math.max(
		0,
		Math.min(plantedTreeMaxPerTile, Math.floor(deposit?.name === 'tree' ? deposit.amount : 0))
	)
	const normalized = [...(ages ?? [])]
		.map((age) => Math.max(0, Number.isFinite(age) ? Number(age) : 0))
		.slice(0, count)
	while (normalized.length < count) normalized.push(0)
	return normalized
}

export function normalizePlantedTrees(
	state: PlantedTreesState | undefined,
	deposit?: Deposit
): PlantedTreesState | undefined {
	if (!state || deposit?.name !== 'tree') return undefined
	const ages = normalizePlantedTreeAges(state.ages, deposit)
	return ages.length ? { ages } : undefined
}

export function plantedTreeStage(age: number): 'small' | 'medium' | 'mature' {
	if (age >= plantedTreeMatureAgeSeconds) return 'mature'
	if (age >= plantedTreeImmatureAgeSeconds) return 'medium'
	return 'small'
}

export function hasMaturePlantedTree(land: UnBuiltLand): boolean {
	return !!land.plantedTrees?.ages.some((age) => plantedTreeStage(age) === 'mature')
}

export function plantedTreeCountOnLand(land: UnBuiltLand): number {
	return Math.max(0, Math.floor(land.deposit?.name === 'tree' ? land.deposit.amount : 0))
}

export function tilePhysicalLoadForPlanting(land: UnBuiltLand): number {
	return land.tile.looseGoods.length + plantedTreeCountOnLand(land) * plantedTreeTileFootprint
}

export function tileHasRoomForPlantedTree(land: UnBuiltLand): boolean {
	return tilePhysicalLoadForPlanting(land) + plantedTreeTileFootprint <= tileLooseGoodsCapacity
}

export function canPlantTreeOnLand(land: UnBuiltLand): boolean {
	if (land.site) return false
	if (land.terrain !== 'forest') return false
	if (land.deposit && land.deposit.name !== 'tree') return false
	if (plantedTreeCountOnLand(land) >= plantedTreeMaxPerTile) return false
	return tileHasRoomForPlantedTree(land)
}

export function canPlantDepositOnLand(land: UnBuiltLand, depositType: string): boolean {
	if (depositType === 'tree') return canPlantTreeOnLand(land)
	if (land.site) return false
	if (land.terrain !== 'grass') return false
	if (land.deposit && land.deposit.name !== depositType) return false
	const definition = deposits[depositType as keyof typeof deposits]
	if (!definition) return false
	const amount = land.deposit?.amount ?? 0
	return amount < definition.maxAmount
}

export function plantTreeOnLand(land: UnBuiltLand): boolean {
	if (!canPlantTreeOnLand(land)) return false
	if (!land.deposit) {
		const deposit = Deposit.create('tree', 0)
		if (!deposit) return false
		land.deposit = deposit
	}
	land.deposit.amount = Math.max(
		0,
		Math.min(plantedTreeMaxPerTile, Math.floor(land.deposit.amount) + 1)
	)
	land.plantedTrees = {
		ages: normalizePlantedTreeAges([...(land.plantedTrees?.ages ?? []), 0], land.deposit),
	}
	land.tile.board.game.notifyTerrainDepositsChanged(land.tile)
	land.tile.board.game.invalidateWorkPlanning('planted-tree.plant')
	return true
}

export function plantDepositOnLand(land: UnBuiltLand, depositType: string): boolean {
	if (depositType === 'tree') return plantTreeOnLand(land)
	if (!canPlantDepositOnLand(land, depositType)) return false
	if (!land.deposit) {
		const deposit = Deposit.create(depositType, 0)
		if (!deposit) return false
		land.deposit = deposit
	}
	const definition = deposits[depositType as keyof typeof deposits]
	land.deposit.amount = Math.max(0, Math.min(definition.maxAmount, land.deposit.amount + 1))
	land.tile.board.game.notifyTerrainDepositsChanged(land.tile)
	land.tile.board.game.invalidateWorkPlanning('deposit.plant')
	return true
}

export function harvestMaturePlantedTree(land: UnBuiltLand): boolean {
	if (!land.deposit || land.deposit.name !== 'tree' || !land.plantedTrees?.ages.length) return false
	const index = land.plantedTrees.ages.findIndex((age) => plantedTreeStage(age) === 'mature')
	if (index < 0) return false
	land.plantedTrees.ages.splice(index, 1)
	land.deposit.amount = Math.max(0, Math.floor(land.deposit.amount) - 1)
	if (land.deposit.amount <= 0) {
		land.deposit = undefined
		land.plantedTrees = undefined
	} else {
		land.plantedTrees = normalizePlantedTrees(land.plantedTrees, land.deposit)
	}
	land.tile.board.game.notifyTerrainDepositsChanged(land.tile)
	land.tile.board.game.invalidateWorkPlanning('planted-tree.harvest')
	return true
}
