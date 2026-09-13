import type { ShopType } from 'engine-rules'
import {
	bootstrapCharacterRadiusFallback,
	commerce,
	defaultNewGameCharacterCount,
	defaultNewGameCharacterRadius,
	districtSpawning,
	gameMaxTickDeltaSeconds,
	gameplayBootstrapMinRadius,
	gameRootSpeed,
	gameTimeSpeedFactors,
	terrain as terrainDetails,
} from 'engine-rules'
import type { TerrainMacroHydrologySnapshot, TerrainSectorCoord } from 'engine-terrain'
import { atomic, defer, Eventful, markRaw, reactive, toRaw, unreactive } from 'mutts'
import { Alveolus } from 'ssh/board'
import { HexBoard } from 'ssh/board/board'
import type { ProjectClaimChange } from 'ssh/board/claim-index'
import { BasicDwelling } from 'ssh/board/content/basic-dwelling'
import { Deposit, normalizePlantedTrees, UnBuiltLand } from 'ssh/board/content/unbuilt-land'
import {
	canBuildRoadOnTrace,
	type RoadPatch,
	type RoadPatches,
	type RoadPatchInput,
	type RoadType,
	roadBordersForTrace,
} from 'ssh/board/roads'
import { Tile, type TileTerrainState } from 'ssh/board/tile'
import { isConstructionSiteShell, materialRemainingNeeds } from 'ssh/build-site'
import type { NetDeficitLedger, Reserve } from 'ssh/commerce/commerce-model'
import { CommercialDemandTicker } from 'ssh/commerce/commercial-demand'
import { computeNetDeficitLedger, computeProjectForwardNeeds } from 'ssh/commerce/deficit-ledger'
import {
	createNpcSettlementTradeProfile,
	type NpcSettlementTradeProfile,
} from 'ssh/commerce/settlement-trade'
import { Shop } from 'ssh/commerce/shop'
import { RoadConstructionSite, roadAnchorTile } from 'ssh/construction-road'
import { applyConstructionConcreteTerrain, createConstructionShell } from 'ssh/construction-shell'
import {
	type ConstructionPhase,
	constructionTargetFromSite,
	createConstructionSiteState,
	type DwellingTier,
	projectFromConstructionTarget,
	resolveAlveolusVariant,
	VARIANT_DELIMITER,
} from 'ssh/construction-state'
import type { FreightLineDefinition } from 'ssh/freight/freight-line'
import {
	collectFreightLineBootstrapCoords,
	hydrateFreightLineTradeProfiles,
	normalizeFreightLineDefinition,
	serializeFreightLineForSave,
} from 'ssh/freight/freight-line'
import { OneShotLineTicker } from 'ssh/freight/one-shot-lines'
import {
	GameGenerator,
	type GeneratedCharacterData,
	type GeneratedTileData,
	generateSettlementRegionSetPlan,
	type NameThemeId,
	type TerrainTerraformPatch,
} from 'ssh/generation'
import { configuration } from 'ssh/globals'
import { AlveolusConfigurationManager, createAlveolus, Hive } from 'ssh/hive'
import { BuildAlveolus } from 'ssh/hive/build'
import {
	collectSerializedConveyMovementsWithIndex,
	restoreSerializedConveyMovements,
} from 'ssh/hive/convey-restore'
import type { SerializedConveyMovement } from 'ssh/hive/convey-serialize'
import type { TrackedMovement } from 'ssh/hive/hive'
import type { MovementRef } from 'ssh/hive/movement-ref'
import { StorageAlveolus } from 'ssh/hive/storage'
import { readSlottedStorageParams, usesSlottedStorageLayout } from 'ssh/hive/storage-action'
import { TransformAlveolus } from 'ssh/hive/transform'
import {
	createConstructionSiteForHivePlanEntry,
	type HivePlan,
	HivePlanCollection,
	type HivePlanPlacementPreview,
	type HivePlanStructuralIssue,
	previewHivePlanPlacement,
} from 'ssh/hive-plan'
import {
	deserializeCharacters,
	type SerializedCharacter,
	serializeCharacters,
} from 'ssh/population/character'
import { Population } from 'ssh/population/population'
import {
	deserializeVehicles,
	type SerializedVehicle,
	serializeVehicles,
	type VehicleSerializedState,
	Vehicles,
} from 'ssh/population/vehicle'
import type { Vehicle } from 'ssh/population/vehicle/entity'
import {
	type Project,
	ProjectCollection,
	type ProjectEntry,
	type ProjectProgress,
	type ProjectProgressItem,
	type SerializedProject,
	validateProjectStructure,
} from 'ssh/project'
import { ResidentialDemandTicker } from 'ssh/residential/demand'
import { buildSaveIndexes, IndexStore } from 'ssh/serialization'
import type { AlveolusType, DepositType, GoodType, TerrainType } from 'ssh/types'
import type { GameRenderer, InputAdapter } from 'ssh/types/engine'
import type { AxialCoord } from 'ssh/utils'
import { axial } from 'ssh/utils/axial'
import { Version } from 'ssh/utils/cell'
import { Clock } from 'ssh/utils/clock'
import { SimulationLoop } from 'ssh/utils/loop'
import { LCG } from 'ssh/utils/numbers'
import { toAxialCoord } from 'ssh/utils/position'
import * as gameContent from '../../../assets/game-content'
import { profile, setTraceTimeSource, traces } from '../dev/debug.ts'

import { watch } from '../dev/watch.ts'
import { GameplayFrontierController } from './gameplay-frontier'
import type { GameObject, InteractiveGameObject } from './object'
import {
	TerrainProvider,
	type TerrainProviderDiagnostics,
	type TerrainSample,
} from './terrain-provider'

try {
	unreactive(gameContent)
} catch {
	// Ignore errors in test environment where gameContent might be a mock namespace
}
/** Save/new-game must replace with a persisted random seed; not authored rules data. */
const UNSAVED_DEFAULT_TERRAIN_SEED = 1234
const GAMEPLAY_SECTOR_STEP = 17
const SETTLEMENT_REGION_SET_SECTOR_SPAN = 4

export type GameEvents = {
	gameStart(): void
	presentationEvents(events: readonly GamePresentationEvent[]): void
	objectsAdded(objects: InteractiveGameObject[]): void
	objectsChanged(objects: InteractiveGameObject[]): void
	objectsRemoved(objects: InteractiveGameObject[]): void
	objectOver(pointer: any, object: InteractiveGameObject, stopPropagation?: () => void): void
	objectOut(pointer: any, object: InteractiveGameObject): void
	objectDown(pointer: any, object: InteractiveGameObject, stopPropagation?: () => void): void
	objectUp(pointer: any, object: InteractiveGameObject): void
	objectClick(pointer: any, object: InteractiveGameObject): void
	objectDrag(tiles: Tile[], event: unknown): void
	roadDrag(tiles: Tile[], roadType: RoadType, event: unknown): void
	dragPreview(tiles: Tile[], zoneType: string): void
	roadPreview(tiles: Tile[], roadType: RoadType, valid: boolean): void
	dragPreviewClear(): void
	placementPreview(
		entries: ReadonlyArray<{
			coord: readonly [number, number]
			alveolusType?: AlveolusType
			variant?: string
			/** Non-empty when this tile collides (water, existing alveolus, other project, …). */
			blocked?: string
			/** Non-empty when this pending tile is refused without collision (deadlock/partition). */
			invalid?: string
			/** Non-empty when this tile is a walled-in victim beside the footprint. */
			inaccessible?: string
			/** true = pending (hover) placement; false/undefined = already-placed project footprint. */
			pending?: boolean
		}>,
		roads?: ReadonlyArray<import('ssh/board/roads').RoadPreviewEntry>,
		demolitions?: ReadonlyArray<readonly [number, number]>
	): void
	placementPreviewClear(): void
	roadsChanged(coords: AxialCoord[]): void
	projectClaims(changes: readonly ProjectClaimChange[]): void
}
export type GamePresentationEvent =
	| { type: 'storage.changed'; owner: GameObject }
	| { type: 'vehicle.dock.changed'; owner: GameObject; vehicle: GameObject }
	| { type: 'work-planning.changed'; revision: number }
	| {
			type: 'npc-trade.transferred'
			line: FreightLineDefinition
			stopIndex: number
			settlementName: string
			vehicle: Vehicle
			exported: Partial<Record<GoodType, number>>
			imported: Partial<Record<GoodType, number>>
			creditedVp: number
			spentVp: number
	  }

/** Accumulated trade transfer log entry, keyed by line-stop-vehicle. */
export interface TradeTransferLogEntry {
	readonly line: FreightLineDefinition
	readonly stopIndex: number
	readonly settlementName: string
	readonly vehicle: Vehicle
	readonly exported: Partial<Record<GoodType, number>>
	readonly imported: Partial<Record<GoodType, number>>
	readonly creditedVp: number
	readonly spentVp: number
	readonly tick: number
}

unreactive(Eventful)
export type GameGenerationOptions = {
	terrainSeed: number
	characterCount: number
	characterRadius?: number
	nameTheme?: NameThemeId
	settlementGeneration?: boolean | { settlementCount?: number; minSpacing?: number }
}

export type RenderableTerrainTile = TerrainSample

function hasTerrainProperty(value: unknown): value is { terrain: TerrainType } {
	return (
		!!value &&
		typeof value === 'object' &&
		typeof (value as { terrain?: unknown }).terrain === 'string'
	)
}

/** Whether a terrain type has any resource generation (deposits or ambient goods). */
function terrainHasResourceGeneration(terrain: TerrainType): boolean {
	const def = terrainDetails[terrain as keyof typeof terrainDetails] as
		| { generation?: { deposits?: object; goods?: object } }
		| undefined
	const generation = def?.generation
	if (!generation) return false
	const hasDeposits = !!generation.deposits && Object.keys(generation.deposits).length > 0
	const hasGoods = !!generation.goods && Object.keys(generation.goods).length > 0
	return hasDeposits || hasGoods
}

export interface AlveolusPatch {
	coord: readonly [number, number]
	goods?: Partial<Record<GoodType, number>>
	processBuffers?: Partial<Record<GoodType, number>>
	alveolus: AlveolusType
	/** Dot-separated variant path (e.g., "wood.extra"). Persisted for save/load round-trip. */
	variant?: string
	/** When true, tile hosts a build shell for `alveolus` target, not the finished building. */
	underConstruction?: boolean
	/** Persisted construction work seconds on the build shell. */
	constructionWorkSecondsApplied?: number
	constructionPhase?: ConstructionPhase
	hivePlanIndex?: number
	/** Owning project (placement provenance) index into `projects`. */
	projectIndex?: number
	/** Configuration reference and individual config for this alveolus */
	configuration?: {
		ref: Ssh.ConfigurationReference
		individual?: Ssh.AlveolusConfiguration
	}
	assignedZoneIndices?: readonly number[]
}

export interface DwellingPatch {
	coord: readonly [number, number]
	tier: DwellingTier
	/** When true, tile hosts an in-progress `BuildDwelling` shell. */
	underConstruction?: boolean
	constructionWorkSecondsApplied?: number
	constructionPhase?: ConstructionPhase
	goods?: Partial<Record<GoodType, number>>
}

export interface ShopPatch {
	coord: readonly [number, number]
	shopType: ShopType
	goods?: Partial<Record<GoodType, number>>
}

export interface SitePatch {
	coord: readonly [number, number]
	site: string
	/** Dot-separated variant path for variant-capable alveolus projects. */
	variant?: string
	constructionPhase?: ConstructionPhase
	foundationGoods?: Partial<Record<GoodType, number>>
	foundationConsumedGoods?: Partial<Record<GoodType, number>>
	constructionGoods?: Partial<Record<GoodType, number>>
	constructionWorkSecondsApplied?: number
	hivePlanIndex?: number
	/** Owning project (placement provenance) index into `projects`. */
	projectIndex?: number
	/** Plan-entry configuration for the build shell (replaces the former `planRoleId` lookup). */
	configuration?: {
		ref: Ssh.ConfigurationReference
		individual?: Ssh.AlveolusConfiguration
	}
}

export interface PlayerAccountPatch {
	balanceVp: number
}

export interface TilePatch {
	coord: readonly [number, number]
	deposit?: {
		type: DepositType
		name?: string
		amount: number
	}
	plantedTrees?: {
		ages: readonly number[]
	}
	terrain?: TerrainType
	height?: number
	temperature?: number
	humidity?: number
	sediment?: number
	waterTable?: number
}

export interface VehiclePatch extends VehicleSerializedState {}

/** Declarative character placement for example games / authored scenarios. */
export interface CharacterPatch {
	name: string
	position: { q: number; r: number }
	/** Alveolus coordinate this worker is assigned to (resolved to the tile's alveolus content). */
	assignedAlveolus?: readonly [number, number]
}

/** Distinguish authored {@link CharacterPatch} from a serialized save row. */
function isCharacterPatch(entry: CharacterPatch | SerializedCharacter): entry is CharacterPatch {
	return !('stats' in entry)
}

type CoordPatchMap<T extends string> = Partial<Record<T, ReadonlyArray<readonly [number, number]>>>
type TerrainPatches = CoordPatchMap<TerrainType>
/** Canonical map form: `{ wood: [[q,r], ...], ... }`. */
type LooseGoodsMapPatches = CoordPatchMap<GoodType>
/** Convenience array form used by many scenarios/tests: `[{ goodType, position }]`. */
type LooseGoodsArrayPatch = {
	goodType: GoodType
	position: { q: number; r: number } | readonly [number, number]
}
type LooseGoodsPatches = LooseGoodsMapPatches | ReadonlyArray<LooseGoodsArrayPatch>
/** Canonical array form used by save/load. */
type ZoneArrayPatches = ReadonlyArray<import('ssh/board/zone').ZoneDefinitionPatch>
/** Convenience map form used by many scenarios/tests. */
type ZoneMapPatches = Partial<
	Record<import('ssh/board/zone').ZoneType, ReadonlyArray<readonly [number, number]>>
> & {
	named?: ReadonlyArray<{
		id?: string
		name?: string
		color?: string
		coords: ReadonlyArray<readonly [number, number]>
	}>
}
type ZonesPatches = ZoneArrayPatches | ZoneMapPatches

export type { ZoneDefinitionPatch } from 'ssh/board/zone'

export interface GamePatches {
	seed?: number
	terrains?: TerrainPatches
	tiles?: ReadonlyArray<TilePatch>
	hives?: ReadonlyArray<{
		name?: string
		working?: boolean
		alveoli: ReadonlyArray<AlveolusPatch>
	}>
	/** Explicit freight lines. No implicit lines are synthesized — every line in play is explicit. */
	freightLines?: ReadonlyArray<FreightLineDefinition>
	looseGoods?: LooseGoodsPatches
	zones?: ZonesPatches
	siteMap?: Record<string, ReadonlyArray<readonly [number, number]>>
	sites?: ReadonlyArray<SitePatch>
	dwellings?: ReadonlyArray<DwellingPatch>
	shops?: ReadonlyArray<ShopPatch>
	playerAccount?: PlayerAccountPatch
	vehicles?: ReadonlyArray<VehiclePatch>
	/** Characters (workers) placed at explicit coords; `assignedAlveolus` links them to a building. */
	characters?: ReadonlyArray<CharacterPatch | SerializedCharacter>
	roads?: RoadPatchInput
	/** Global named configurations (by alveolus type, then name) — referenced via `configuration.ref = { scope: 'named', name }`. */
	namedConfigurations?: Partial<Record<AlveolusType, Record<string, Ssh.AlveolusConfiguration>>>
	/** Registered hive plans (templates, relative coords), resolved before hives so `hivePlanIndex` links. */
	hivePlans?: ReadonlyArray<HivePlan>
	/** Registered projects (placed alveoli + roads), resolved before hives so `hivePlanIndex` links. */
	projects?: ReadonlyArray<SerializedProject>
}

export interface SaveState extends GamePatches {
	/** In-flight convey movements; array index is the serialization identity for resume. */
	conveyMovements?: ReadonlyArray<SerializedConveyMovement>
	/** Index-based character array — array order IS identity. */
	characters?: readonly SerializedCharacter[]
	/** Index-based vehicle array — array order IS identity. Cross-references use indexes into `characters` and `freightLines`. */
	serializedVehicles?: readonly SerializedVehicle[]
	generationOptions: GameGenerationOptions
	streamedFrontier?: Array<[number, number]>
	/** Simulation RNG (`Game.random`) state, so a loaded game continues deterministically. */
	randomState?: number
	/** Simulation clock virtual time, so throttle/traces continue deterministically. */
	clockVirtualTime?: number
	/** Per-hive configurations by alveolus type */
	hiveConfigurations?: Record<string, Record<string, Ssh.AlveolusConfiguration>>
}

function terrainPatchesAsTiles(terrains: TerrainPatches | undefined): TilePatch[] {
	const tiles: TilePatch[] = []
	for (const [terrain, coords] of Object.entries(terrains ?? {}) as Array<
		[TerrainType, ReadonlyArray<readonly [number, number]>]
	>) {
		for (const coord of coords) {
			tiles.push({ coord, terrain })
		}
	}
	return tiles
}

function looseGoodsPatchEntries(
	looseGoods: LooseGoodsPatches | undefined
): Array<[GoodType, ReadonlyArray<readonly [number, number]>]> {
	if (!looseGoods) return []
	// Array form: [{ goodType, position: {q,r} | [q,r] }, ...]
	if (Array.isArray(looseGoods)) {
		const byType = new Map<GoodType, Array<readonly [number, number]>>()
		for (const entry of looseGoods) {
			if (!entry || typeof entry !== 'object' || !('goodType' in entry)) continue
			const goodType = entry.goodType as GoodType
			const pos = entry.position as LooseGoodsArrayPatch['position'] | undefined
			let coord: readonly [number, number] | undefined
			if (Array.isArray(pos) && pos.length >= 2) {
				coord = [Number(pos[0]), Number(pos[1])] as const
			} else if (pos && typeof pos === 'object' && 'q' in pos && 'r' in pos) {
				coord = [Number(pos.q), Number(pos.r)] as const
			}
			if (!coord || !Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) continue
			const list = byType.get(goodType) ?? []
			list.push(coord)
			byType.set(goodType, list)
		}
		return [...byType.entries()]
	}
	// Map form: { wood: [[q,r], ...], ... }
	return Object.entries(looseGoods).filter(
		(entry): entry is [GoodType, ReadonlyArray<readonly [number, number]>] => {
			const [, coords] = entry
			return Array.isArray(coords)
		}
	)
}

function looseGoodsPatchKindCount(looseGoods: LooseGoodsPatches | undefined): number {
	return looseGoodsPatchEntries(looseGoods).length
}

const ZONE_TYPES = new Set(['passive', 'harvest', 'residential', 'commercial'] as const)

function zonePatchEntries(
	zones: ZonesPatches | undefined
): import('ssh/board/zone').ZoneDefinitionPatch[] {
	if (!zones) return []
	// Array form: [{ type, name?, color?, coords }, ...]
	if (Array.isArray(zones)) return [...zones]
	// Map form: { residential: [[q,r], ...], named: [{ id, name, coords }], ... }
	const out: import('ssh/board/zone').ZoneDefinitionPatch[] = []
	const map = zones as ZoneMapPatches
	for (const [key, value] of Object.entries(map)) {
		if (key === 'named') {
			for (const entry of map.named ?? []) {
				if (!entry?.coords?.length) continue
				out.push({
					type: 'passive',
					name: entry.name ?? entry.id,
					color: entry.color,
					coords: entry.coords,
				})
			}
			continue
		}
		if (!ZONE_TYPES.has(key as import('ssh/board/zone').ZoneType)) continue
		if (!Array.isArray(value) || value.length === 0) continue
		// named entries are objects; type maps are coord tuples
		if (typeof value[0] === 'object' && value[0] !== null && 'coords' in (value[0] as object)) {
			continue
		}
		out.push({
			type: key as import('ssh/board/zone').ZoneType,
			coords: value as ReadonlyArray<readonly [number, number]>,
		})
	}
	return out
}

function terrainOverrideNeedsBroadSampleInvalidation(
	override: Omit<TerrainTerraformPatch, 'coord'>
): boolean {
	return (
		'height' in override ||
		'temperature' in override ||
		'humidity' in override ||
		'sediment' in override ||
		'waterTable' in override
	)
}

export class Game extends Eventful<GameEvents> {
	/** Display name of this game instance. */
	public get name() {
		return 'GameX'
	}

	/** The deterministic terrain seed used for world generation. */
	public get terrainSeed() {
		return this.generationOptions.terrainSeed
	}

	/** All currently-applied terrain terraforming/override patches. */
	public get terrainOverrides(): ReadonlyArray<TerrainTerraformPatch> {
		return this.terrainTerraforming
	}
	private readonly pendingCoordTerrainInvalidations = new Set<string>()
	private terrainInvalidationFlushScheduled = false

	private scheduleTerrainInvalidationCoalescingFlush(): void {
		if (this.terrainInvalidationFlushScheduled) return
		this.terrainInvalidationFlushScheduled = true
		// `defer` does not do the job. TODO: Investigate why `defer` is not working as expected in this context, avoid `queueMicrotask` as much as possible.
		queueMicrotask(() => {
			this.terrainInvalidationFlushScheduled = false
			this.pendingCoordTerrainInvalidations.clear()
		})
	}

	private invalidateTerrainPresentation(coord?: AxialCoord, hard = false): void {
		if (coord) {
			const key = axial.key(coord)
			if (this.pendingCoordTerrainInvalidations.has(key)) return
			this.pendingCoordTerrainInvalidations.add(key)
			this.scheduleTerrainInvalidationCoalescingFlush()
		}
		const renderer = this.renderer
		if (hard) renderer?.invalidateTerrainHard?.(coord) ?? renderer?.invalidateTerrain?.(coord)
		else renderer?.invalidateTerrain?.(coord)
	}

	/** Notify that ground semantics changed at `coord`, hard-invalidating terrain presentation. */
	public notifyGroundSemanticsChanged(coord?: AxialCoord): void {
		this.invalidateTerrainPresentation(coord, true)
	}

	/** Emit a `roadsChanged` event for the given road coordinates. */
	public notifyRoadsChanged(coords: AxialCoord[] = []): void {
		this.emit('roadsChanged', coords)
	}

	/**
	 * Upsert a terrain override at `coord`, merging with any existing override and
	 * invalidating the affected terrain samples/presentation.
	 */
	public upsertTerrainOverride(
		coord: AxialCoord,
		override: Omit<TerrainTerraformPatch, 'coord'>
	): void {
		const next = [...this.terrainTerraforming]
		const index = next.findIndex(
			(entry) => entry.coord[0] === coord.q && entry.coord[1] === coord.r
		)
		const merged: TerrainTerraformPatch = {
			...(index >= 0 ? next[index] : { coord: [coord.q, coord.r] as [number, number] }),
			coord: [coord.q, coord.r],
			...override,
		}
		if (index >= 0) next[index] = merged
		else next.push(merged)
		this.terrainTerraforming = next
		if (terrainOverrideNeedsBroadSampleInvalidation(override)) {
			// Field overrides can affect hydrology neighborhoods, so invalidate cached samples broadly.
			this.terrainProvider.invalidateAll()
			// Hydrology changes `effectiveWalkTime` (river channel multiplier), a first-order flood input.
			this.invalidateTransit('terrain.hydrology')
		} else {
			// Terrain/biome-only overrides are visual; keep cached terrain samples outside this tile.
			this.terrainProvider.invalidateCoord(coord)
			// Water↔land overrides flip `effectiveWalkTime` (∞ vs 1) — a first-order flood input.
			if ('terrain' in override) this.invalidateTransit('terrain.terrain')
		}
		this.invalidateTerrainPresentation(coord, true)
	}
	readonly random: ReturnType<typeof LCG> = LCG('gameSeed', 0)

	/** Create a deterministic LCG seeded from the given value. */
	public lcg(seed: string | number) {
		return LCG('gameSeed', seed)
	}
	public renderer?: GameRenderer
	public input?: InputAdapter
	public readonly population: Population
	public readonly vehicles: Vehicles
	public readonly configurationManager = new AlveolusConfigurationManager()
	public readonly hivePlans = new HivePlanCollection(this)
	public readonly projects = new ProjectCollection(this)
	public readonly procurementDefaults = commerce.procurement
	public readonly playerAccount = reactive<PlayerAccountPatch>({
		balanceVp: commerce.startingAccountBalanceVp,
	})
	/**
	 * Reactive transport-automation config, seeded from `commerce.transportAutomation`
	 * and tunable at runtime — the player-preference knob the one-shot line spawner
	 * reads. `autoSpawn` gates whether lines are created at all; `internality` +
	 * `reserve` feed the sourcing policy. See `plans/spontaneous-lines.md`.
	 */
	public readonly transportAutomation = reactive({
		autoSpawn: commerce.transportAutomation.autoSpawn,
		autoBuy: commerce.transportAutomation.autoBuy,
		internality: commerce.transportAutomation.internality,
		reserve: { ...commerce.transportAutomation.reserve } as Reserve,
		spawnCooldownSeconds: commerce.transportAutomation.spawnCooldownSeconds,
		maxSelfHaulDistance: commerce.transportAutomation.maxSelfHaulDistance,
		maxInternalTransfer: commerce.transportAutomation.maxInternalTransfer,
		minLocalProvision: commerce.transportAutomation.minLocalProvision,
	})
	/**
	 * Reactive district-spawning config, seeded from `districtSpawning`
	 * and tunable at runtime — the cadence knob both spawners read live.
	 * See `plans/spontaneous-construction-test.md`.
	 */
	public readonly districtSpawning = reactive({
		residentialSpawnCooldownSeconds: districtSpawning.residentialSpawnCooldownSeconds,
		commercialSpawnCooldownSeconds: districtSpawning.commercialSpawnCooldownSeconds,
		commercialObservationThreshold: districtSpawning.commercialObservationThreshold,
		residentialHousingDemandRadius: districtSpawning.residentialHousingDemandRadius,
		commercialShopSensingRadius: districtSpawning.commercialShopSensingRadius,
	})
	/**
	 * Registered freight lines (gather/distribute); merged at bootstrap from hive patches
	 * and explicit saves. A reactive `Set` keyed by object identity — the array form exists
	 * only in the serialized savefile (and the transient {@link unpackedFreightLines} buffer).
	 * Iteration order is insertion order.
	 */
	public freightLines = reactive(new Set<FreightLineDefinition>())
	/** Transient unpack buffer: freight lines in serialized array order, valid only while deserializing. */
	private unpackedFreightLines: FreightLineDefinition[] = []
	// Dynamically loaded usage of Hive class
	private HiveClass?: typeof Hive

	public readonly objects = reactive(new Set<InteractiveGameObject>())
	public readonly hex: HexBoard
	public readonly generator: GameGenerator
	public readonly ticker: SimulationLoop
	/** Pure-dt event scheduler for timed simulation steps (characters, transforms, etc.). */
	public readonly clock: Clock
	private tickedObjects = new Set<{ update(deltaSeconds: number): void }>()
	private readonly pendingInteractiveRegistrations = new Set<InteractiveGameObject>()
	private readonly pendingInteractiveChanges = new Set<InteractiveGameObject>()
	private readonly pendingInteractiveUnregistrations = new Set<InteractiveGameObject>()
	/** Pending presentation events, deduplicated by object identity (no string keys). */
	private readonly pendingStorageEvents = new Map<GameObject, GamePresentationEvent>()
	private readonly pendingDockEvents = new Map<GameObject, Map<GameObject, GamePresentationEvent>>()
	private readonly pendingNpcTradeEvents = new Map<
		FreightLineDefinition,
		Map<number, Map<Vehicle, GamePresentationEvent>>
	>()
	private pendingWorkPlanningEvent: GamePresentationEvent | undefined
	private interactiveRegistrationBatchDepth = 0
	private interactiveLifecycleFlushScheduled = false
	private presentationEventsFlushScheduled = false
	/**
	 * Locally-owned work-planning change signal — the kernel revision for job-relevant state (goods,
	 * hive needs, construction, deposits, operator/service/assignment). Bumped by both
	 * `invalidateWorkPlanning` and `invalidateWorkPlanningAllocation`; every convey change also bumps
	 * it (via `invalidateConveyPlanning` → `invalidateWorkPlanning`), so it is the single superset
	 * signal the per-entity job caches declare as a dependency. `markRaw` keeps it out of mutts so the
	 * kernel never pays reactive overhead on it. Read via the `workPlanningRevision` shim (tests /
	 * presentation event).
	 */
	public readonly workPlanningVersion = markRaw(new Version())
	/**
	 * Locally-owned transit change signal — the kernel revision for geometry (blocking / walk-cost /
	 * roads). Geometry-derived caches declare it as a `Derived` dependency and recompute lazily on
	 * read. `markRaw` keeps it out of mutts so the kernel never pays reactive overhead on it.
	 */
	public readonly transitVersion = markRaw(new Version())
	/**
	 * Locally-owned candidate change signal — the kernel revision for what a vehicle can *offer*
	 * (board, goods, storage, lines) but **not** ownership (operator / service / assignment). Bumped
	 * by `invalidateWorkPlanning` and `invalidateTransit` (not `invalidateWorkPlanningAllocation`), so
	 * per-vehicle candidate caches (zone-browse, load/unload, stop measures) recompute on offer
	 * changes while surviving intra-sweep ownership bumps.
	 */
	public readonly candidateVersion = markRaw(new Version())
	private terrainTerraforming: TerrainTerraformPatch[] = []
	private readonly bootstrapGameplayCoords = new Set<string>()
	private readonly materializedGameplayCoords = new Map<string, AxialCoord>()
	private readonly inFlightGameplaySectors = new Map<string, Promise<boolean>>()
	private readonly appliedSettlementRegionSets = new Set<string>()
	private readonly inFlightSettlementRegionSets = new Map<string, Promise<void>>()
	private readonly settlementTradeProfiles = reactive(new Set<NpcSettlementTradeProfile>())
	private readonly settlementTradeProfilesByCityHallCoord = new Map<
		string,
		NpcSettlementTradeProfile
	>()
	/** Accumulated trade transfer events keyed by (line, stopIndex, vehicle) object identity. */
	private readonly tradeTransferLog = new Map<
		FreightLineDefinition,
		Map<number, Map<Vehicle, TradeTransferLogEntry[]>>
	>()
	private readonly terrainProvider: TerrainProvider
	private readonly gameplayFrontier = new GameplayFrontierController({
		hasMaterializedTile: (coord) => this.hasMaterializedGameplayTile(coord),
		materialize: async (coords) => {
			return this.materializeGameplayTilesAsync(coords)
		},
		materializedCount: () => this.materializedGameplayCoords.size,
	})
	private residentialDemandTicker?: ResidentialDemandTicker
	private oneShotLineTicker?: OneShotLineTicker
	private commercialDemandTicker?: CommercialDemandTicker
	private conveyRestoredAtLoad: TrackedMovement[] = []
	private conveySaveIndexByRef: Map<MovementRef, number> | undefined
	/** Active convey movements last restored from save (indexed by save order). */
	get conveyRestoredMovements(): readonly TrackedMovement[] {
		return this.conveyRestoredAtLoad
	}

	/** Resolve the save index of a convey movement ref (for save/load linkage). */
	conveyMovementSaveIndex(ref: MovementRef): number | undefined {
		return this.conveySaveIndexByRef?.get(ref)
	}

	/** Set the player account balance (floored, clamped ≥ 0) and invalidate planning. */
	public setPlayerAccountBalance(balanceVp: number): void {
		const next = Math.max(0, Math.floor(balanceVp))
		if (this.playerAccount.balanceVp === next) return
		this.playerAccount.balanceVp = next
		this.invalidateWorkPlanning('player-account.balance.set')
	}

	/** Whether the current account balance can cover `amountVp` (ceiled). */
	public canAffordVp(amountVp: number): boolean {
		return this.playerAccount.balanceVp >= Math.max(0, Math.ceil(amountVp))
	}

	/**
	 * Deduct `amountVp` from the account when affordable.
	 * @returns `true` when the amount was spent, `false` when the balance was insufficient.
	 */
	public spendVp(amountVp: number): boolean {
		const amount = Math.max(0, Math.ceil(amountVp))
		if (!this.canAffordVp(amount)) return false
		this.playerAccount.balanceVp -= amount
		this.invalidateWorkPlanning('player-account.balance.spend')
		return true
	}

	/** Add `amountVp` to the account (floored; ignores amounts ≤ 0). */
	public creditVp(amountVp: number): void {
		const amount = Math.max(0, Math.floor(amountVp))
		if (amount <= 0) return
		this.playerAccount.balanceVp += amount
		this.invalidateWorkPlanning('player-account.balance.credit')
	}

	private readonly traceTimeSource = () => this.clock.virtualTime
	private clearTraceTimeSource: (() => void) | undefined
	public loaded: Promise<void>
	public rendererReady: Promise<void>
	public rendererReadyResolver?: () => void
	private async load() {
		// Headless load - just start ticker?
		this.ticker.start()
	}

	// getObject removed — identity is object reference, not string lookup

	/** Apply a build action to a tile, optionally targeting a variant. */
	public applyBuildAction(tile: Tile, alveolusType: AlveolusType, variant?: string): boolean {
		return tile.build(alveolusType, variant)
	}

	/**
	 * Change the variant of an existing alveolus or construction shell.
	 * Finds the nearest common ancestor between current and target variants,
	 * preserves that ancestor, and starts construction only for the remaining steps.
	 *
	 * E.g. changing "planks" → "stone" on a pile keeps the root pile and only
	 * constructs the stone variant recipe (no foundation/root rebuild).
	 */
	public changeAlveolusVariant(tile: Tile, alveolusType: AlveolusType, variant?: string): boolean {
		const content = tile.content
		if (!(content instanceof Alveolus || isConstructionSiteShell(content))) return false

		const resolved = resolveAlveolusVariant(alveolusType, variant || undefined)
		if (!resolved) return false

		// Find nearest common ancestor between current and target variant paths
		const currentSegments = ((content as { variant?: string }).variant ?? '')
			.split('.')
			.filter(Boolean)
		const targetSegments = (variant ?? '').split('.').filter(Boolean)

		let commonCount = 0
		while (
			commonCount < currentSegments.length &&
			commonCount < targetSegments.length &&
			currentSegments[commonCount] === targetSegments[commonCount]
		) {
			commonCount++
		}

		const chain = resolved.ancestorChain
		// Start construction at the step immediately after the common ancestor.
		// If commonCount = 0, step 0 is the root recipe → we're at root, start at step 1 (variant recipe).
		// If commonCount = 1 (e.g. both variants share "wood"), start at step 2.
		const stepIndex = commonCount + 1

		if (stepIndex >= chain.length) {
			// Target is the common ancestor itself (or we're clearing back to root).
			// Just create the finished alveolus at that ancestor.
			const ancestorVariantId = targetSegments.slice(0, commonCount).join('.') || undefined
			const alv = createAlveolus(alveolusType, tile, ancestorVariantId)
			if (!alv) return false
			applyConstructionConcreteTerrain(tile)
			this.hex.setTileContent(tile, alv)
			tile.asGenerated = false
			this.invalidateWorkPlanning('variant-change')
			return true
		}

		// Create BuildAlveolus starting from the step after common ancestor
		const site = createConstructionSiteState(
			{ kind: 'alveolus', alveolusType, variant: variant || undefined },
			stepIndex
		)
		const build = new BuildAlveolus(
			tile,
			alveolusType,
			site,
			variant || undefined,
			chain,
			stepIndex
		)

		applyConstructionConcreteTerrain(tile)
		this.hex.setTileContent(tile, build)
		tile.asGenerated = false
		this.invalidateWorkPlanning('variant-change')
		return true
	}

	/**
	 * Preview the placement of a working hive plan at `anchor` (the plan's center)
	 * with the given rotation + mirror.
	 * @returns a placement preview, or `undefined` when the plan is missing.
	 */
	public previewHivePlanPlacement(
		plan: HivePlan,
		anchor: AxialCoord,
		rotation: number,
		mirror = false
	): HivePlanPlacementPreview | undefined {
		if (!plan) return undefined
		return previewHivePlanPlacement(this, plan, anchor, rotation, mirror)
	}

	/**
	 * Apply a validated hive plan placement, materializing construction shells on
	 * every covered tile. Requires the preview to be valid and all cells to resolve
	 * to concrete tiles.
	 * @returns `true` when the placement was applied.
	 */
	public applyHivePlanPlacement(
		plan: HivePlan,
		anchor: AxialCoord,
		rotation: number,
		mirror = false
	): boolean {
		if (!plan) return false
		const preview = previewHivePlanPlacement(this, plan, anchor, rotation, mirror)
		if (!preview.valid) return false
		for (const cell of preview.cells) {
			if (!cell.tile) return false
		}
		for (const cell of preview.cells) {
			const tile = cell.tile!
			tile.baseTerrain = 'concrete'
			tile.terrainState = {
				...(tile.terrainState ?? {}),
				terrain: 'concrete',
			}
			this.upsertTerrainOverride(cell.coord, { terrain: 'concrete' })
			const shell = createConstructionSiteForHivePlanEntry(tile, plan, cell.entry)
			this.hex.setTileContent(tile, shell)
			tile.asGenerated = false
		}
		this.invalidateWorkPlanning('hive-plan.place')
		return true
	}

	/**
	 * Commit a draft project: validate its placed entries against the board, then
	 * materialize each entry as a construction **site** (`UnBuiltLand.setSite`, the
	 * old "construction order") linked to the project, and each road as a
	 * {@link RoadConstructionSite} on its anchor tile, and freeze the project to
	 * `working` (now executing). The site then runs the unchanged clearing flow:
	 * harvesters clear the deposit (yielding loose goods), offload clears loose
	 * goods, and the engineer lays the foundation once the tile is unburdened.
	 *
	 * Entries sitting on tiles planned for demolition are deferred: their structure
	 * is bulldozed first by construction engineers, then the entry is materialized
	 * (see {@link materializeDeferredEntriesAt}).
	 * @returns ok, or the issues that refused the commit (nothing is written on failure).
	 */
	public commitProject(
		project: Project
	): { ok: true } | { ok: false; issues: HivePlanStructuralIssue[] } {
		if (!project || project.stage !== 'draft') {
			return {
				ok: false,
				issues: [{ code: 'empty', message: 'Only draft projects can be committed.' }],
			}
		}
		const issues = validateProjectStructure(this, project.entries)
		if (issues.length > 0) return { ok: false, issues }

		// Conflict + occupancy checks: `ProjectCollection.commit` re-checks claims as
		// the freeze authority, but the board occupancy check lives here — fail fast
		// before any write.

		// Tiles planned for demolition are available for construction (bulldozed first).
		const demolitionKeys = new Set(project.demolitions.map((dem) => `${dem[0]},${dem[1]}`))

		// Board occupancy check — fail fast before any write.
		for (const entry of project.entries) {
			const tile = this.hex.getTile({ q: entry.coord[0], r: entry.coord[1] })
			if (!tile) {
				return {
					ok: false,
					issues: [{ code: 'invalid-alveolus', message: `No tile at ${entry.coord}.` }],
				}
			}
			// Deferred until the structure here is demolished; skip the occupancy check.
			if (demolitionKeys.has(`${entry.coord[0]},${entry.coord[1]}`)) continue
			// Match the authoring collision rule (`entryBlocked` in game.tsx): river /
			// water / existing structure block. Deposits and loose goods do NOT block
			// (`isClear` is deliberately not checked) — they are cleared after commit
			// by the normal site flow (harvest → offload → foundation), not at commit.
			if (tile.hydrology?.isChannel) {
				return {
					ok: false,
					issues: [{ code: 'invalid-alveolus', message: `Tile ${entry.coord} is a river.` }],
				}
			}
			const terrain =
				tile.content instanceof UnBuiltLand
					? tile.content.terrain
					: (tile.terrainState?.terrain ?? tile.baseTerrain)
			if (terrain === 'water') {
				return {
					ok: false,
					issues: [{ code: 'invalid-alveolus', message: `Tile ${entry.coord} is water.` }],
				}
			}
			if (!tile.canInteract(`build:${entry.alveolusType}`)) {
				return {
					ok: false,
					issues: [{ code: 'invalid-alveolus', message: `Tile ${entry.coord} is blocked.` }],
				}
			}
		}

		// Materialize entries NOT on demolition tiles as construction sites linked to the project.
		for (const entry of project.entries) {
			if (demolitionKeys.has(`${entry.coord[0]},${entry.coord[1]}`)) continue
			this.materializeProjectEntry(project, entry)
		}

		const result = this.projects.commit(project)
		if (!result.ok) return result
		// Roads stay in `project.roads` as the pending build list: each segment becomes
		// a {@link RoadConstructionSite} on its anchor tile (advertising demand like any
		// building); road engineers build them over time.
		this.materializePendingRoadSites()
		this.invalidateWorkPlanning('project.commit')
		return { ok: true }
	}

	/**
	 * Materialize a single pending road segment as a {@link RoadConstructionSite} on its
	 * anchor tile. When the anchor tile is empty `UnBuiltLand` the site is created there;
	 * when it already hosts this segment's site it is a no-op (returns `true`). When the
	 * anchor is occupied the segment stays pending (returns `true` so the sweep retries
	 * once the anchor frees) — never instant-built, so roads always cost materials.
	 * Returns `false` only when the segment is already built on the board.
	 */
	public materializeRoadSite(project: Project, road: RoadPatch): boolean {
		if (this.hex.getRoadType({ q: road.coord[0], r: road.coord[1] })) return false
		const tile = roadAnchorTile(this, road.coord)
		if (!tile) return false

		if (tile.content instanceof RoadConstructionSite) {
			return tile.content.coord[0] === road.coord[0] && tile.content.coord[1] === road.coord[1]
		}

		if (tile.content instanceof UnBuiltLand) {
			const site = new RoadConstructionSite(tile, road.coord, road.type, project)
			this.hex.setTileContent(tile, site)
			return true
		}

		// Anchor occupied (e.g. a freight bay or another site): stay pending until it frees.
		return true
	}

	/**
	 * Sweep all working projects' pending roads, materializing any whose anchor tile
	 * is now free. Idempotent; called on commit and whenever a road site finalizes
	 * and frees its anchor tile. `project.roads` is the stable build list — built
	 * segments stay listed so `projectProgress` keeps a stable denominator.
	 */
	public materializePendingRoadSites(): void {
		for (const project of this.projects.workingProjects) {
			for (const road of project.roads) {
				this.materializeRoadSite(project, road)
			}
		}
		this.invalidateWorkPlanning('project.road-sites')
	}

	/**
	 * Materialize a single project entry as a construction **site** on the board
	 * (the old "construction order": `UnBuiltLand.setSite`, still carrying the
	 * deposit + loose goods). The site then runs the unchanged clearing flow —
	 * harvesters clear the deposit (yielding loose goods), offload clears loose
	 * goods, and the engineer lays the foundation once the tile is unburdened
	 * (`planned` → `foundation` → shell). No-op unless the tile currently holds
	 * `UnBuiltLand` (safe to re-call after a demolition has cleared the tile).
	 */
	public materializeProjectEntry(project: Project, entry: ProjectEntry): void {
		const tile = this.hex.getTile({ q: entry.coord[0], r: entry.coord[1] })
		if (!tile || !(tile.content instanceof UnBuiltLand)) return
		if (tile.content.site) return
		const site = projectFromConstructionTarget({
			kind: 'alveolus',
			alveolusType: entry.alveolusType,
			variant: entry.variant,
		})
		tile.content.setSite(site)
		tile.content.project = project
		tile.content.planConfiguration = entry.configuration ? { ...entry.configuration } : undefined
		this.invalidateWorkPlanning('project.entry-materialized')
	}

	/**
	 * After a demolition clears `coord`, materialize any working-project entry that
	 * was deferred on that tile (bulldoze → clean → foundation → construction).
	 */
	public materializeDeferredEntriesAt(coord: { q: number; r: number }): void {
		const key = `${coord.q},${coord.r}`
		for (const project of this.projects.workingProjects) {
			for (const entry of project.entries) {
				if (`${entry.coord[0]},${entry.coord[1]}` === key) {
					this.materializeProjectEntry(project, entry)
				}
			}
		}
	}

	/**
	 * Live construction progress for a project, read from the board (not the frozen
	 * plan). Each alveolus entry and road segment reports `pending` / `building` /
	 * `done` with applied work seconds and remaining material needs. `completed` /
	 * `total` drive the aggregate progress bar (finished items count 1, building
	 * items count their `applied/total` fraction).
	 */
	public projectProgress(project: Project): ProjectProgress {
		const items: ProjectProgressItem[] = []
		const missingGoods: Partial<Record<GoodType, number>> = {}
		const addMissing = (needs: Partial<Record<GoodType, number>>) => {
			for (const [good, qty] of Object.entries(needs)) {
				const n = qty ?? 0
				if (n > 0) missingGoods[good as GoodType] = (missingGoods[good as GoodType] ?? 0) + n
			}
		}
		const ownedProject = (content: unknown): boolean =>
			(content as { project?: Project } | null)?.project === project

		for (const entry of project.entries) {
			const label = entry.variant ? `${entry.alveolusType}#${entry.variant}` : entry.alveolusType
			const tile = this.hex.getTile({ q: entry.coord[0], r: entry.coord[1] })
			const content = tile?.content

			if (isConstructionSiteShell(content) && ownedProject(content)) {
				const total = content.constructionSite.recipe.workSeconds
				const needs = content.remainingNeeds as Partial<Record<GoodType, number>>
				items.push({
					kind: 'alveolus',
					label,
					coord: entry.coord,
					state: 'building',
					applied: content.constructionWorkSecondsApplied,
					total,
					remainingNeeds: needs,
				})
				addMissing(needs)
				continue
			}
			if (content instanceof UnBuiltLand && content.site && ownedProject(content)) {
				// Committed entry still in the site phase (clearing → foundation):
				// report foundation demand as building so progress + missing goods
				// stay live before the shell exists.
				const site = content.constructionSite
				const needs = site
					? (materialRemainingNeeds(
							site.foundationRequiredGoods,
							content.foundationStorage
						) as Partial<Record<GoodType, number>>)
					: {}
				items.push({
					kind: 'alveolus',
					label,
					coord: entry.coord,
					state: 'building',
					applied: 0,
					total: site?.foundationWorkSeconds ?? 0,
					remainingNeeds: needs,
				})
				addMissing(needs)
				continue
			}
			if (content instanceof Alveolus) {
				// Only the planned type/variant counts as done — a foreign or stale
				// alveolus (e.g. a deferred demolition tile not yet bulldozed) is pending.
				const builtType = (content as { resourceName?: unknown }).resourceName
				const builtVariant = (content as { variant?: unknown }).variant
				if (
					builtType === entry.alveolusType &&
					(builtVariant ?? undefined) === (entry.variant ?? undefined)
				) {
					items.push({
						kind: 'alveolus',
						label,
						coord: entry.coord,
						state: 'done',
						applied: 1,
						total: 1,
						remainingNeeds: {},
					})
					continue
				}
			}
			items.push({
				kind: 'alveolus',
				label,
				coord: entry.coord,
				state: 'pending',
				applied: 0,
				total: 0,
				remainingNeeds: {},
			})
		}

		for (const road of project.roads) {
			const label = `road ${road.type}`
			if (this.hex.getRoadType({ q: road.coord[0], r: road.coord[1] })) {
				items.push({
					kind: 'road',
					label,
					coord: road.coord,
					state: 'done',
					applied: 1,
					total: 1,
					remainingNeeds: {},
				})
				continue
			}
			const anchor = roadAnchorTile(this, road.coord)
			const site = anchor?.content
			if (
				site instanceof RoadConstructionSite &&
				site.project === project &&
				site.coord[0] === road.coord[0] &&
				site.coord[1] === road.coord[1]
			) {
				const total = site.constructionSite.recipe.workSeconds
				const needs = site.remainingNeeds as Partial<Record<GoodType, number>>
				items.push({
					kind: 'road',
					label,
					coord: road.coord,
					state: 'building',
					applied: site.constructionWorkSecondsApplied,
					total,
					remainingNeeds: needs,
				})
				addMissing(needs)
				continue
			}
			items.push({
				kind: 'road',
				label,
				coord: road.coord,
				state: 'pending',
				applied: 0,
				total: 0,
				remainingNeeds: {},
			})
		}

		let completed = 0
		for (const item of items) {
			if (item.state === 'done') completed += 1
			else if (item.state === 'building' && item.total > 0) {
				completed += Math.max(0, Math.min(1, item.applied / item.total))
			}
		}
		const progress = { items, completed, total: items.length, missingGoods }
		// Auto-archive fully-built projects (releases claims via `archive` → `sync`).
		if (project.stage === 'working' && items.length > 0 && completed >= items.length) {
			this.projects.archive(project, 'obsolete')
		}
		return progress
	}

	/** Whether every entry and road in the project is built (board-derived). */
	public isProjectComplete(project: Project): boolean {
		const progress = this.projectProgress(project)
		return progress.total > 0 && progress.completed >= progress.total
	}

	/**
	 * Apply a zone action to a tile. `zoneType === 'none'` clears the zone; otherwise
	 * the zone is resolved via {@link ZoneManager.resolveZone}, which handles **typed**
	 * zone tools (`residential` / `harvest` / `commercial`) by reusing or creating the
	 * matching `type` (not a passive zone named after the tool), and **named** custom
	 * zones by their name.
	 * @returns `true` when the tile accepted the action.
	 */
	public applyZoneAction(tile: Tile, zoneType: string): boolean {
		if (!tile.canInteract(`zone:${zoneType}`)) return false
		if (zoneType === 'none') {
			tile.zone = undefined
		} else {
			const def = this.hex.zoneManager.resolveZone(zoneType)
			if (def) tile.zone = def
		}
		return true
	}

	/**
	 * Apply a road of `roadType` along the borders spanned by `tiles` when the trace
	 * is buildable.
	 * @returns `true` when the road was applied.
	 */
	public applyRoadTrace(tiles: readonly Tile[], roadType: RoadType): boolean {
		if (!canBuildRoadOnTrace(tiles)) return false
		for (const border of roadBordersForTrace(tiles)) {
			this.hex.setRoadType(border.position, roadType)
		}
		return true
	}

	/** Look up the settlement trade profile whose center sits at `coord`. */
	public getSettlementTradeProfileAtCenter(
		center: AxialCoord
	): NpcSettlementTradeProfile | undefined {
		const key = axial.key(center)
		for (const profile of this.settlementTradeProfiles) {
			if (axial.key(profile.center) === key) return profile
		}
		return undefined
	}

	/** Look up the settlement trade profile whose city hall sits at `coord`. */
	public getSettlementTradeProfileAtCityHall(
		coord: AxialCoord
	): NpcSettlementTradeProfile | undefined {
		return this.settlementTradeProfilesByCityHallCoord.get(axial.key(coord))
	}

	/** All registered settlement trade profiles, sorted by display name. */
	public listSettlementTradeProfiles(): NpcSettlementTradeProfile[] {
		return [...this.settlementTradeProfiles].sort((left, right) =>
			left.name.localeCompare(right.name)
		)
	}

	/**
	 * Board/group-scoped net deficit over construction demand (player plans +
	 * spontaneous residential/commercial foundations). Fresh on every access, like
	 * {@link Hive.needs}; consumers that poll it per planning revision keep it cheap.
	 * This is the read a future `deficit` stop / commerce overview consumes.
	 *
	 * ⚠️ This is an O(board) scan — do **not** call it once per line / once per need.
	 * Batch callers should compute it once per pass and thread the snapshot through.
	 */
	get netDeficitLedger(): NetDeficitLedger {
		const end = profile.commerce.begin?.('netDeficitLedger')
		try {
			const forwardNeeds = computeProjectForwardNeeds(
				this.projects.workingProjects,
				(coord) => this.hex.getTile({ q: coord[0], r: coord[1] })?.content,
				(coord) => this.hex.getRoadType({ q: coord[0], r: coord[1] })
			)
			return computeNetDeficitLedger(this.hex.tiles, forwardNeeds)
		} finally {
			end?.()
		}
	}

	/** Test/bootstrap seam: register a settlement trade profile by center coord. */
	public registerSettlementTradeProfile(profile: NpcSettlementTradeProfile): void {
		// Keep the profile raw so the reactive `settlementTradeProfiles` set stores it
		// by identity — consumers (and the by-city-hall map) compare `===` against the raw object.
		const rawProfile = markRaw(profile)
		const existing = this.getSettlementTradeProfileAtCenter(rawProfile.center)
		if (existing) this.settlementTradeProfiles.delete(existing)
		this.settlementTradeProfiles.add(rawProfile)
		this.settlementTradeProfilesByCityHallCoord.set(
			axial.key(rawProfile.cityHall.position),
			rawProfile
		)
	}

	/**
	 * Ensure at least `minCount` settlement trade profiles exist near `center`.
	 *
	 * Scans expanding sector rings until enough settlements are found or a max ring
	 * radius is exhausted. Calls {@link ensureGameplaySectors} under the hood — this
	 * generates terrain, gameplay tiles, and settlement data as needed.
	 *
	 * @returns the current list of trade profiles (may be fewer than minCount if
	 *          generation did not produce enough).
	 */
	public async ensureNearbySettlements(
		center: AxialCoord,
		minCount: number
	): Promise<NpcSettlementTradeProfile[]> {
		const SETTLEMENT_SECTOR_RING = 4 as const
		const MAX_RINGS = 5 as const
		const current = () => this.listSettlementTradeProfiles()

		for (let ring = 0; ring < MAX_RINGS && current().length < minCount; ring++) {
			const sectorKeys: string[] = []
			const centerSectorQ = Math.floor(center.q / GAMEPLAY_SECTOR_STEP)
			const centerSectorR = Math.floor(center.r / GAMEPLAY_SECTOR_STEP)
			const radius = ring * SETTLEMENT_SECTOR_RING

			for (let dq = -radius; dq <= radius; dq++) {
				for (let dr = -radius; dr <= radius; dr++) {
					if (Math.abs(dq) < radius - 1 && Math.abs(dr) < radius - 1) continue
					sectorKeys.push(`${centerSectorQ + dq},${centerSectorR + dr}`)
				}
			}
			if (sectorKeys.length > 0) {
				await this.ensureGameplaySectors(sectorKeys)
			}
		}
		return current()
	}

	/** Register a new freight line in the registry, returning the normalized canonical instance. */
	addFreightLine(line: FreightLineDefinition): FreightLineDefinition {
		const normalized = normalizeFreightLineDefinition(line)
		this.freightLines.add(normalized)
		return normalized
	}

	/**
	 * Apply `updated` onto `original` in place, preserving `original`'s identity so
	 * vehicles holding the line reference keep pointing at it. Active line services
	 * are re-pointed to the stop at their previous index (the stops array is replaced).
	 *
	 * @param original The registered line to mutate (identity preserved).
	 * @param updated  The replacement definition (normalized before applying).
	 */
	replaceFreightLine(original: FreightLineDefinition, updated: FreightLineDefinition): void {
		const normalized = normalizeFreightLineDefinition(updated)
		const rebinds: Array<{ vehicle: Vehicle; stopIndex: number }> = []
		for (const vehicle of this.vehicles) {
			const stopIndex = vehicle.lineStopIndexFor(original)
			if (stopIndex >= 0) rebinds.push({ vehicle, stopIndex })
		}
		original.name = normalized.name
		original.stops = normalized.stops
		original.cyclic = normalized.cyclic
		original.repeat = normalized.repeat
		original.minBalanceAfterBuyVp = normalized.minBalanceAfterBuyVp
		for (const { vehicle, stopIndex } of rebinds) vehicle.rebindFreightLineStop(original, stopIndex)
		this.invalidateWorkPlanning('freight-line.edit')
	}

	/** Assign a vehicle to a freight line. */
	assignVehicleToFreightLine(vehicle: Vehicle, line: FreightLineDefinition): boolean {
		return vehicle.assignFreightLine(line)
	}

	/** Unassign a vehicle from a freight line. */
	unassignVehicleFromFreightLine(vehicle: Vehicle, line: FreightLineDefinition): boolean {
		return vehicle.unassignFreightLine(line)
	}

	/**
	 * Removes a freight line from the game. The line is unassigned from all vehicles
	 * that were serving it.
	 */
	removeFreightLine(line: FreightLineDefinition): boolean {
		if (!this.freightLines.delete(line)) return false
		for (const vehicle of this.vehicles) vehicle.unassignFreightLine(line)
		return true
	}

	/** Resolve a texture from the active renderer by spec key. */
	public getTexture(spec: string) {
		return this.renderer?.getTexture(spec)
	}

	/** Register an interactive object in the live object set. */
	register(object: InteractiveGameObject) {
		this.objects.add(object)
	}

	/** Remove an interactive object from the live object set. */
	unregister(object: InteractiveGameObject) {
		this.objects.delete(object)
	}

	/** Enqueue an interactive object for deferred registration (flushed as a batch). */
	public enqueueInteractiveRegistration(object: InteractiveGameObject) {
		this.pendingInteractiveUnregistrations.delete(object)
		this.pendingInteractiveChanges.delete(object)
		this.pendingInteractiveRegistrations.add(object)
		this.scheduleInteractiveLifecycleFlush()
	}

	/** Enqueue an interactive object for deferred change notification (no-op if queued for reg/unreg). */
	public enqueueInteractiveChange(object: InteractiveGameObject) {
		if (
			this.pendingInteractiveRegistrations.has(object) ||
			this.pendingInteractiveUnregistrations.has(object)
		) {
			return
		}
		if (!this.objects.has(object)) return
		this.pendingInteractiveChanges.add(object)
		this.scheduleInteractiveLifecycleFlush()
	}

	/** Enqueue a `storage.changed` presentation event for an object. */
	public enqueueStoragePresentationChange(owner: GameObject): void {
		const event: GamePresentationEvent = { type: 'storage.changed', owner }
		this.pendingStorageEvents.set(toRaw(owner) as GameObject, event)
		this.schedulePresentationEventsFlush()
	}

	/** Enqueue a `vehicle.dock.changed` presentation event for a dock/undock transition. */
	public enqueueVehicleDockPresentationChange(owner: GameObject, vehicle: GameObject): void {
		const event: GamePresentationEvent = {
			type: 'vehicle.dock.changed',
			owner,
			vehicle,
		}
		let byVehicle = this.pendingDockEvents.get(toRaw(owner) as GameObject)
		if (!byVehicle) {
			byVehicle = new Map()
			this.pendingDockEvents.set(toRaw(owner) as GameObject, byVehicle)
		}
		byVehicle.set(toRaw(vehicle) as GameObject, event)
		this.schedulePresentationEventsFlush()
	}

	/** Enqueue an NPC trade transfer presentation event and accumulate its log entry. */
	public enqueueNpcTradePresentationChange(
		event: Omit<Extract<GamePresentationEvent, { type: 'npc-trade.transferred' }>, 'type'>
	): void {
		let byStop = this.pendingNpcTradeEvents.get(toRaw(event.line))
		if (!byStop) {
			byStop = new Map()
			this.pendingNpcTradeEvents.set(toRaw(event.line), byStop)
		}
		let byVehicle = byStop.get(event.stopIndex)
		if (!byVehicle) {
			byVehicle = new Map()
			byStop.set(event.stopIndex, byVehicle)
		}
		byVehicle.set(toRaw(event.vehicle), { type: 'npc-trade.transferred', ...event })
		this.schedulePresentationEventsFlush()
		this.accumulateTradeTransferLog(event)
	}

	private accumulateTradeTransferLog(
		event: Omit<Extract<GamePresentationEvent, { type: 'npc-trade.transferred' }>, 'type'>
	): void {
		let byStop = this.tradeTransferLog.get(toRaw(event.line))
		if (!byStop) {
			byStop = new Map()
			this.tradeTransferLog.set(toRaw(event.line), byStop)
		}
		let byVehicle = byStop.get(event.stopIndex)
		if (!byVehicle) {
			byVehicle = new Map()
			byStop.set(event.stopIndex, byVehicle)
		}
		const entries = byVehicle.get(toRaw(event.vehicle)) ?? []
		const entry: TradeTransferLogEntry = {
			...event,
			tick: this.ticker.elapsedMS,
		}
		entries.push(entry)
		if (entries.length > 10) entries.splice(0, entries.length - 10)
		byVehicle.set(toRaw(event.vehicle), entries)
	}

	/** Returns trade transfer history for a freight line, most recent first. */
	public getFreightLineTradeHistory(line: FreightLineDefinition): TradeTransferLogEntry[] {
		const byStop = this.tradeTransferLog.get(toRaw(line))
		if (!byStop) return []
		const out: TradeTransferLogEntry[] = []
		for (const byVehicle of byStop.values()) {
			for (const entries of byVehicle.values()) out.push(...entries)
		}
		return out.sort((a, b) => b.tick - a.tick)
	}

	/**
	 * Monotonic work-planning change stamp — a read view of {@link workPlanningVersion}, retained for
	 * the `work-planning.changed` presentation event and the invalidation-semantics tests. The manual
	 * counter is gone; this just exposes the cell's version.
	 */
	get workPlanningRevision(): number {
		return this.workPlanningVersion.versionOf()
	}

	/**
	 * Bump the work-planning revision and schedule a `work-planning.changed` presentation
	 * event, forcing dependent planners/caches to recompute.
	 *
	 * Also bumps the candidate revision: every work-planning change is (conservatively) a candidate
	 * change too. The reverse is not true — {@link invalidateWorkPlanningAllocation} bumps only work
	 * planning, for ownership changes (operator / service / assignment) that do not affect what a
	 * vehicle can *offer* as a job (zone-browse / load / unload candidates read storage, goods, and
	 * board state — never who currently operates the vehicle).
	 */
	public invalidateWorkPlanning(_reason: string): void {
		this.workPlanningVersion.bump()
		this.candidateVersion.bump()
		const event: GamePresentationEvent = {
			type: 'work-planning.changed',
			revision: this.workPlanningVersion.versionOf(),
		}
		this.pendingWorkPlanningEvent = event
		this.schedulePresentationEventsFlush()
	}

	/**
	 * Bump work planning for an *ownership* change (operator / service / assignment) that does not
	 * change the board, goods, or storage — i.e. does not change what jobs a vehicle can offer. These
	 * bumps happen **intra-sweep** (e.g. `allocateVehicleServiceForJob` during `findAction`), so excluding
	 * them from the candidate revision lets per-vehicle candidate caches survive the population sweep.
	 */
	public invalidateWorkPlanningAllocation(_reason: string): void {
		this.workPlanningVersion.bump()
		const event: GamePresentationEvent = {
			type: 'work-planning.changed',
			revision: this.workPlanningVersion.versionOf(),
		}
		this.pendingWorkPlanningEvent = event
		this.schedulePresentationEventsFlush()
	}

	/**
	 * Invalidate transit-derived caches. Unlike {@link invalidateWorkPlanning}, this emits no
	 * presentation event — it only bumps the transit {@link Version} that geometry-derived caches
	 * (board neighbour / service-path memos, the vehicle reachability flood) declare as a dependency.
	 * They recompute lazily on the next read via a version compare — no global counter, and no `clear()`
	 * the mutator could forget.
	 *
	 * Also bumps the candidate version: transit changes are a subset of candidate changes.
	 */
	public invalidateTransit(_reason: string): void {
		this.candidateVersion.bump()
		this.transitVersion.bump()
	}

	/**
	 * After mutating `UnBuiltLand.deposit` or its `amount`, notify tile observers and refresh
	 * sector-baked resource visuals when a renderer implements `invalidateTerrain`.
	 */
	public notifyTerrainDepositsChanged(tile: Tile): void {
		tile.asGenerated = false
		this.enqueueInteractiveChange(tile)
		// Any deposit mutation affects work/job planning (harvest targets, planted-tree state, etc.)
		this.invalidateWorkPlanning('terrain.deposit-changed')
		const coord = toAxialCoord(tile.position)
		if (!coord) return
		this.renderer?.invalidateTerrain?.(coord)
	}

	/**
	 * Enqueue an interactive object for deferred unregistration. If the object was
	 * still pending registration, that registration is cancelled instead.
	 */
	public enqueueInteractiveUnregistration(object: InteractiveGameObject) {
		if (this.pendingInteractiveRegistrations.has(object)) {
			this.pendingInteractiveRegistrations.delete(object)
			return
		}
		this.pendingInteractiveRegistrations.delete(object)
		this.pendingInteractiveChanges.delete(object)
		if (this.objects.has(object)) {
			this.pendingInteractiveUnregistrations.add(object)
		}
		this.scheduleInteractiveLifecycleFlush()
	}

	/** Drain pending interactive change notifications, filtered to still-registered objects. */
	public flushInteractiveChanges(): InteractiveGameObject[] {
		if (this.pendingInteractiveChanges.size === 0) return []
		const changed = [...this.pendingInteractiveChanges]
		this.pendingInteractiveChanges.clear()
		return changed.filter((object) => this.objects.has(object))
	}

	/** Drain pending interactive unregistrations, atomically removing still-registered objects. */
	public flushInteractiveUnregistrations(): InteractiveGameObject[] {
		if (this.pendingInteractiveUnregistrations.size === 0) return []
		const pending = [...this.pendingInteractiveUnregistrations]
		this.pendingInteractiveUnregistrations.clear()
		const removed: InteractiveGameObject[] = []
		atomic(() => {
			for (const object of pending) {
				if (!this.objects.has(object)) continue
				this.objects.delete(object)
				removed.push(object)
			}
		})()
		return removed
	}

	/** Drain pending interactive registrations, atomically adding not-yet-registered objects. */
	public flushInteractiveRegistrations(): InteractiveGameObject[] {
		if (this.pendingInteractiveRegistrations.size === 0) return []
		const pending = [...this.pendingInteractiveRegistrations]
		this.pendingInteractiveRegistrations.clear()
		const added: InteractiveGameObject[] = []
		atomic(() => {
			for (const object of pending) {
				if (this.objects.has(object)) continue
				this.objects.add(object)
				added.push(object)
			}
		})()
		return added
	}

	private flushInteractiveLifecycleQueues() {
		this.interactiveLifecycleFlushScheduled = false
		const removed = this.flushInteractiveUnregistrations()
		const added = this.flushInteractiveRegistrations()
		const changed = this.flushInteractiveChanges()
		if (removed.length > 0) this.emit('objectsRemoved', removed)
		if (added.length > 0) this.emit('objectsAdded', added)
		if (changed.length > 0) this.emit('objectsChanged', changed)
	}

	private scheduleInteractiveLifecycleFlush() {
		if (this.interactiveRegistrationBatchDepth > 0 || this.interactiveLifecycleFlushScheduled)
			return
		this.interactiveLifecycleFlushScheduled = true
		defer(() => {
			this.interactiveLifecycleFlushScheduled = false
			this.flushInteractiveLifecycleQueues()
		})
	}

	private flushPresentationEvents() {
		this.presentationEventsFlushScheduled = false
		const events: GamePresentationEvent[] = []
		for (const event of this.pendingStorageEvents.values()) events.push(event)
		for (const byVehicle of this.pendingDockEvents.values()) {
			for (const event of byVehicle.values()) events.push(event)
		}
		for (const byStop of this.pendingNpcTradeEvents.values()) {
			for (const byVehicle of byStop.values()) {
				for (const event of byVehicle.values()) events.push(event)
			}
		}
		if (this.pendingWorkPlanningEvent) events.push(this.pendingWorkPlanningEvent)
		this.pendingStorageEvents.clear()
		this.pendingDockEvents.clear()
		this.pendingNpcTradeEvents.clear()
		this.pendingWorkPlanningEvent = undefined
		if (events.length === 0) return
		this.emit('presentationEvents', events)
	}

	private schedulePresentationEventsFlush() {
		if (this.presentationEventsFlushScheduled) return
		this.presentationEventsFlushScheduled = true
		defer(() => {
			this.flushPresentationEvents()
		})
	}

	/**
	 * Run `fn` inside an object-registration batch, deferring lifecycle flushes until
	 * the outermost batch completes.
	 */
	public withObjectRegistrationBatch<T>(fn: () => T): T {
		this.interactiveRegistrationBatchDepth++
		try {
			return fn()
		} finally {
			this.interactiveRegistrationBatchDepth--
			if (this.interactiveRegistrationBatchDepth === 0) {
				this.flushInteractiveLifecycleQueues()
			}
		}
	}

	/** Register an object that receives per-tick `update(deltaSeconds)` callbacks. */
	registerTickedObject(object: { update(deltaSeconds: number): void }) {
		this.tickedObjects.add(object)
	}

	/** Unregister a previously registered ticked object. */
	unregisterTickedObject(object: { update(deltaSeconds: number): void }) {
		this.tickedObjects.delete(object)
	}

	/**
	 * Main simulation tick. Advances the clock by the elapsed (speed-scaled) delta,
	 * then updates all registered ticked objects. Registered as an atomic callback on
	 * the {@link SimulationLoop}.
	 */
	public tickerCallback = atomic((timer: SimulationLoop) => {
		const controlIndex = Math.max(
			0,
			Math.min(gameTimeSpeedFactors.length - 1, configuration.timeControl)
		)
		const speedFactor = gameTimeSpeedFactors[controlIndex] ?? gameTimeSpeedFactors[1]
		const deltaSeconds = ((gameRootSpeed * timer.elapsedMS) / 1000) * speedFactor
		if (deltaSeconds > gameMaxTickDeltaSeconds) return // debugger / tab-freeze guard

		// Execution spans — separate from the planning spans under `profile.proposedJobs`
		// (`character-planner.work`). After the pathfind-to-score elimination, the residual lag may
		// now live in EXECUTION (clock-driven step progress = walking/lerp) rather than planning; this
		// span lets one `profile.simulation` summary separate the two without guessing.
		const tickEnd = profile.simulation.begin?.('tick', () => ({ deltaSeconds }))
		try {
			// Character steps & future off-clock periodic entries via clock
			const advanceEnd = profile.simulation.begin?.('clock.advance', () => ({ deltaSeconds }))
			this.clock.advance(deltaSeconds)
			advanceEnd?.()

			// Constant evolutions (growth + decay) and legacy ticked objects (ResidentialDemandTicker)
			// — to be migrated to clock.setInterval later
			const evolveEnd = profile.simulation.begin?.('tickedObjects.update', () => ({ deltaSeconds }))
			for (const object of this.tickedObjects) {
				if ('destroyed' in object && object.destroyed) continue
				object.update(deltaSeconds)
			}
			evolveEnd?.()
		} finally {
			tickEnd?.()
		}
	})

	public readonly generationOptions: GameGenerationOptions

	constructor(
		generationOptions: GameGenerationOptions = {
			terrainSeed: UNSAVED_DEFAULT_TERRAIN_SEED,
			characterCount: defaultNewGameCharacterCount,
			characterRadius: defaultNewGameCharacterRadius,
		},
		private readonly patches: GamePatches = {}
	) {
		super()
		this.generationOptions = {
			...generationOptions,
			terrainSeed: patches.seed ?? generationOptions.terrainSeed,
		}
		this.clearTraceTimeSource = setTraceTimeSource(this.traceTimeSource)
		this.ticker = new SimulationLoop()
		this.clock = new Clock()
		this.loaded = this.load()
		// Create rendererReady promise that will be resolved when renderer is initialized
		this.rendererReady = new Promise((resolve) => {
			this.rendererReadyResolver = resolve
		})

		this.hex = new HexBoard(this)

		// Create population singleton
		this.population = new Population(this)
		this.vehicles = new Vehicles(this)

		const self = this

		// ── Constant evolutions: growth (tree aging + deposit generation) ──
		// NOTE: if the number of tiles/trees grows too large, split into
		// roughly-balanced groups with dephasing so each group still fires ~1×/s.
		// The only purpose is that all these constant evolutions are called each second.
		let growthAccumulator = 0
		const GROWTH_INTERVAL_S = 1
		this.registerTickedObject({
			update(deltaSeconds: number) {
				growthAccumulator += deltaSeconds
				if (growthAccumulator < GROWTH_INTERVAL_S) return
				const dt = growthAccumulator
				growthAccumulator = 0
				for (const tile of self.hex.tiles) {
					const land = tile.content
					if (land instanceof UnBuiltLand) {
						land.advanceGrowth(dt)
						land.generateDepositGoods(dt)
					}
				}
			},
		})

		// ── Constant evolutions: decay (loose-good perishability) ──
		// NOTE: same grouping note as growth if goods count becomes large.
		let decayAccumulator = 0
		const DECAY_INTERVAL_S = 1
		this.registerTickedObject({
			update(deltaSeconds: number) {
				decayAccumulator += deltaSeconds
				if (decayAccumulator < DECAY_INTERVAL_S) return
				const dt = decayAccumulator
				decayAccumulator = 0
				self.hex.looseGoods.applyDecay(dt)
			},
		})

		this.generator = new GameGenerator()
		this.terrainProvider = new TerrainProvider({
			generator: this.generator,
			getGenerationConfig: () => this.generationOptions,
			getTerraformingPatches: () => this.terrainTerraforming,
			getGameplayTerrainSample: (coord) => this.getGameplayTerrainSample(coord),
		})

		this.loaded = this.loaded.then(async () => {
			this.HiveClass = Hive
			// Await WASM module so terrain generation uses Rust/WASM
			try {
				const { wasmLoadReady } = await import('engine-terrain')
				await wasmLoadReady
			// A failed WASM load falls back to JS terrain generation — still worth
			// surfacing at warn level so a silently-slow fallback never hides.
			} catch (e) {
				traces.terrain.warn?.(
					'[game] WASM terrain module failed to load; falling back to JS terrain generation',
					e
				)
			}
			// Initialize base RNG with terrainSeed so everything is reproducible
			;(this as any).rng = LCG('gameSeed', this.generationOptions.terrainSeed)
			// Expose RNG to global for script helpers
			;(globalThis as any).__GAME_RANDOM__ = (max?: number, min?: number) => this.random(max, min)
			await this.generateAsync(this.generationOptions, this.patches)
			try {
				this.emit('gameStart')
			} catch (e) {
				// A listener throwing here must surface — swallowing it would leave
				// characters without their first action and no trace of why.
				traces.scriptEngine.error?.('Error during gameStart emission:', e)
				throw e
			}

			this.residentialDemandTicker?.destroy()
			this.residentialDemandTicker = new ResidentialDemandTicker(this)
			this.oneShotLineTicker?.destroy()
			this.oneShotLineTicker = new OneShotLineTicker(this)
			this.commercialDemandTicker?.destroy()
			this.commercialDemandTicker = new CommercialDemandTicker(this)
			// Register the main ticker callback and start the game ticker after everything is built
			this.ticker.add(this.tickerCallback)
		})
	}

	/** Emit an object-click event (e.g. from input adapters). */
	public simulateObjectClick(object: InteractiveGameObject, event: unknown = {}) {
		this.emit('objectClick', event, object)
	}

	private addBootstrapStateCoords(coords: AxialCoord[], patches: GamePatches | SaveState) {
		const streamedFrontier = 'streamedFrontier' in patches ? patches.streamedFrontier : undefined
		for (const coord of streamedFrontier ?? []) {
			coords.push({ q: coord[0], r: coord[1] })
		}
		for (const vehicle of patches.vehicles ?? []) {
			coords.push({ q: vehicle.position.q, r: vehicle.position.r })
		}
		for (const line of patches.freightLines ?? []) {
			for (const coord of collectFreightLineBootstrapCoords(line)) {
				coords.push(coord)
			}
		}
	}

	private bootstrapAnchor(patches: GamePatches | SaveState): AxialCoord {
		const coords: AxialCoord[] = []
		for (const tile of terrainPatchesAsTiles(patches.terrains)) {
			coords.push({ q: tile.coord[0], r: tile.coord[1] })
		}
		for (const tile of patches.tiles ?? []) coords.push({ q: tile.coord[0], r: tile.coord[1] })
		for (const hive of patches.hives ?? []) {
			for (const alveolus of hive.alveoli)
				coords.push({ q: alveolus.coord[0], r: alveolus.coord[1] })
		}
		for (const zone of zonePatchEntries(patches.zones)) {
			for (const coord of zone.coords) coords.push({ q: coord[0], r: coord[1] })
		}
		for (const coordsForProject of Object.values(patches.siteMap ?? {})) {
			for (const coord of coordsForProject) coords.push({ q: coord[0], r: coord[1] })
		}
		for (const site of patches.sites ?? []) {
			coords.push({ q: site.coord[0], r: site.coord[1] })
		}
		for (const dwelling of patches.dwellings ?? []) {
			coords.push({ q: dwelling.coord[0], r: dwelling.coord[1] })
		}
		for (const shop of patches.shops ?? []) {
			coords.push({ q: shop.coord[0], r: shop.coord[1] })
		}
		for (const [, goodCoords] of looseGoodsPatchEntries(patches.looseGoods)) {
			for (const coord of goodCoords) coords.push({ q: coord[0], r: coord[1] })
		}
		for (const vehicle of patches.vehicles ?? []) {
			coords.push({ q: vehicle.position.q, r: vehicle.position.r })
		}
		for (const line of patches.freightLines ?? []) {
			for (const coord of collectFreightLineBootstrapCoords(line)) {
				coords.push(coord)
			}
		}
		this.addBootstrapStateCoords(coords, patches)
		if (coords.length === 0) return { q: 0, r: 0 }

		const q = Math.round(coords.reduce((sum, coord) => sum + coord.q, 0) / coords.length)
		const r = Math.round(coords.reduce((sum, coord) => sum + coord.r, 0) / coords.length)
		return { q, r }
	}

	private collectBootstrapCoords(
		config: GameGenerationOptions,
		patches: GamePatches | SaveState
	): { coords: AxialCoord[]; anchor: AxialCoord } {
		const anchor = this.bootstrapAnchor(patches)
		const coords = new Map<string, AxialCoord>()
		const addCoord = (coord: AxialCoord) => {
			coords.set(`${coord.q},${coord.r}`, coord)
		}
		const addPatchCoord = (coord: readonly [number, number]) => {
			addCoord({ q: coord[0], r: coord[1] })
		}

		for (const tile of terrainPatchesAsTiles(patches.terrains)) addPatchCoord(tile.coord)
		for (const tile of patches.tiles ?? []) addPatchCoord(tile.coord)
		for (const hive of patches.hives ?? []) {
			for (const alveolus of hive.alveoli) addPatchCoord(alveolus.coord)
		}
		for (const zone of zonePatchEntries(patches.zones)) {
			for (const coord of zone.coords) addPatchCoord(coord)
		}
		for (const coordsForProject of Object.values(patches.siteMap ?? {})) {
			for (const coord of coordsForProject) addPatchCoord(coord)
		}
		for (const site of patches.sites ?? []) addPatchCoord(site.coord)
		for (const dwelling of patches.dwellings ?? []) addPatchCoord(dwelling.coord)
		for (const shop of patches.shops ?? []) addPatchCoord(shop.coord)
		for (const [, goodCoords] of looseGoodsPatchEntries(patches.looseGoods)) {
			for (const coord of goodCoords) addPatchCoord(coord)
		}
		for (const vehicle of patches.vehicles ?? []) {
			addCoord({ q: vehicle.position.q, r: vehicle.position.r })
		}
		for (const line of patches.freightLines ?? []) {
			for (const coord of collectFreightLineBootstrapCoords(line)) {
				addCoord(coord)
			}
		}
		const streamedFrontier = 'streamedFrontier' in patches ? patches.streamedFrontier : undefined
		for (const coord of streamedFrontier ?? []) addPatchCoord(coord)

		const spawnRadius = Math.max(
			gameplayBootstrapMinRadius,
			config.characterRadius ?? bootstrapCharacterRadiusFallback
		)
		if (config.characterCount > 0 || coords.size > 0) {
			for (const coord of axial.allTiles(anchor, spawnRadius)) addCoord(coord)
		}

		return { coords: [...coords.values()], anchor }
	}

	private collectCoreBootstrapCoords(
		config: GameGenerationOptions,
		patches: GamePatches
	): AxialCoord[] {
		return this.collectBootstrapCoords(config, patches).coords
	}

	private materializeRestoreBaselineTiles(config: GameGenerationOptions, patches: SaveState): void {
		this.bootstrapGameplayCoords.clear()
		for (const coord of this.collectCoreBootstrapCoords(config, patches)) {
			this.bootstrapGameplayCoords.add(axial.key(coord))
		}
		const { coords } = this.collectBootstrapCoords(config, patches)
		this.withObjectRegistrationBatch(() => {
			for (const coord of coords) {
				this.materializedGameplayCoords.set(axial.key(coord), { q: coord.q, r: coord.r })
				if (this.hex.getTileContent(coord)) continue
				const tile =
					this.hex.getTile(coord) ??
					this.withObjectRegistrationBatch(() => new Tile(this.hex, { q: coord.q, r: coord.r }))
				const sample = this.terrainProvider.getTerrainSample(coord)
				tile.baseTerrain = sample?.terrain ?? 'grass'
				tile.terrainHeight = sample?.height
				tile.terrainHydrology = sample?.hydrology
				const terrain = sample?.terrain ?? 'grass'
				const land = new UnBuiltLand(tile, terrain, undefined)
				this.hex.setTileContent(tile, land)
				tile.asGenerated = true
			}
		})
		console.info('[save-load][restore-baseline] materialized', {
			coords: coords.length,
			materializedGameplayTiles: this.materializedGameplayCoords.size,
		})
	}

	private generateInitialWorld(
		config: GameGenerationOptions,
		patches: GamePatches
	): Promise<void> | undefined {
		this.bootstrapGameplayCoords.clear()
		for (const coord of this.collectCoreBootstrapCoords(config, patches)) {
			this.bootstrapGameplayCoords.add(axial.key(coord))
		}
		const { coords, anchor } = this.collectBootstrapCoords(config, patches)
		if (coords.length > 0) {
			const boardData = this.generator.generateRegion(config, coords, this.terrainTerraforming)
			this.loadGeneratedBoard(boardData)
			this.applyGeneratedTerrainMetadata(boardData)
			if (config.characterCount > 0) {
				return this.generator
					.generateCharacters(config.terrainSeed, boardData, {
						characterCount: config.characterCount,
						radius: config.characterRadius,
						origin: anchor,
						nameTheme: config.nameTheme,
					})
					.then((populationData) => this.loadGeneratedPopulation(populationData))
			}
		}
		return undefined
	}

	private async generateInitialWorldAsync(config: GameGenerationOptions, patches: GamePatches) {
		this.bootstrapGameplayCoords.clear()
		for (const coord of this.collectCoreBootstrapCoords(config, patches)) {
			this.bootstrapGameplayCoords.add(axial.key(coord))
		}
		const { coords, anchor } = this.collectBootstrapCoords(config, patches)
		if (coords.length > 0) {
			const boardData = await this.generator.generateRegionAsync(
				config,
				coords,
				this.terrainTerraforming
			)
			this.loadGeneratedBoard(boardData)
			await this.ensureSettlementRegionSetsForTiles(boardData)
			if (config.characterCount > 0) {
				const populationData = await this.generator.generateCharacters(
					config.terrainSeed,
					boardData,
					{
						characterCount: config.characterCount,
						radius: config.characterRadius,
						origin: anchor,
						nameTheme: config.nameTheme,
					}
				)
				this.loadGeneratedPopulation(populationData)
			}
		}
	}

	private settlementRegionSetKeyForCoord(coord: AxialCoord): string {
		const sectorQ = Math.floor(coord.q / GAMEPLAY_SECTOR_STEP)
		const sectorR = Math.floor(coord.r / GAMEPLAY_SECTOR_STEP)
		const originQ =
			Math.floor(sectorQ / SETTLEMENT_REGION_SET_SECTOR_SPAN) * SETTLEMENT_REGION_SET_SECTOR_SPAN
		const originR =
			Math.floor(sectorR / SETTLEMENT_REGION_SET_SECTOR_SPAN) * SETTLEMENT_REGION_SET_SECTOR_SPAN
		return `${originQ},${originR}`
	}

	private parseSettlementRegionSetKey(key: string): TerrainSectorCoord {
		const [q, r] = key.split(',').map(Number)
		return { q: q ?? 0, r: r ?? 0 }
	}

	private sectorsForSettlementRegionSet(key: string): TerrainSectorCoord[] {
		const origin = this.parseSettlementRegionSetKey(key)
		const sectors: TerrainSectorCoord[] = []
		for (let q = origin.q; q < origin.q + SETTLEMENT_REGION_SET_SECTOR_SPAN; q++) {
			for (let r = origin.r; r < origin.r + SETTLEMENT_REGION_SET_SECTOR_SPAN; r++) {
				sectors.push({ q, r })
			}
		}
		return sectors
	}

	private coordsForSettlementRegionSetInterior(key: string): AxialCoord[] {
		return this.sectorsForSettlementRegionSet(key).flatMap((sector) =>
			this.coordsForGameplaySectorInterior(`${sector.q},${sector.r}`)
		)
	}

	private settlementRegionSetKeysForTiles(tileData: readonly GeneratedTileData[]): string[] {
		return [
			...new Set(tileData.map((tileInfo) => this.settlementRegionSetKeyForCoord(tileInfo.coord))),
		].sort()
	}

	private settlementRegionSetKeysForSectorKeys(sectorKeys: readonly string[]): string[] {
		const keys = new Set<string>()
		for (const sectorKey of sectorKeys) {
			for (const coord of this.coordsForGameplaySectorInterior(sectorKey)) {
				keys.add(this.settlementRegionSetKeyForCoord(coord))
			}
		}
		return [...keys].sort()
	}

	private async applySettlementRegionSetPlan(
		regionSetKey: string,
		boardData: readonly GeneratedTileData[]
	): Promise<void> {
		if (this.generationOptions.settlementGeneration === false) return
		const options =
			typeof this.generationOptions.settlementGeneration === 'object'
				? this.generationOptions.settlementGeneration
				: {}

		// Use WASM-based settlement placement
		const { settlements, coords, terrainKinds, hasRiver } = await this.generator.placeSettlements(
			this.generationOptions.terrainSeed,
			boardData as GeneratedTileData[],
			{
				settlementCount: options.settlementCount ?? 5,
				minSpacing: options.minSpacing ?? 7,
				nameTheme: this.generationOptions.nameTheme,
			}
		)

		const plan = await generateSettlementRegionSetPlan(
			boardData,
			settlements,
			regionSetKey,
			this.generationOptions.terrainSeed,
			coords,
			terrainKinds,
			hasRiver,
			this.generationOptions.nameTheme
		)
		for (const settlement of plan.settlements) {
			const profile = createNpcSettlementTradeProfile({
				seed: this.generationOptions.terrainSeed,
				regionSetKey,
				settlement,
				tileData: boardData,
				zones: plan.zones,
			})
			this.settlementTradeProfiles.add(profile)
			this.settlementTradeProfilesByCityHallCoord.set(axial.key(profile.cityHall.position), profile)
		}
		this.applyGeneratedZonePatches(plan.zones)
		this.applyRoadPatches(plan.roads)
		this.clearGeneratedInfrastructureBurden(boardData.map((tile) => tile.coord))
		this.appliedSettlementRegionSets.add(regionSetKey)
	}

	private applyGeneratedTerrainMetadata(tileData: readonly GeneratedTileData[]): void {
		if (this.generationOptions.settlementGeneration === false) return
		const keys = this.settlementRegionSetKeysForTiles(tileData).filter(
			(key) => !this.appliedSettlementRegionSets.has(key)
		)
		for (const key of keys) {
			if (this.inFlightSettlementRegionSets.has(key)) continue
			const generation = this.generateSettlementRegionSet(key).finally(() => {
				this.inFlightSettlementRegionSets.delete(key)
			})
			this.inFlightSettlementRegionSets.set(key, generation)
		}
	}

	private async ensureSettlementRegionSetsForTiles(
		tileData: readonly GeneratedTileData[]
	): Promise<void> {
		if (this.generationOptions.settlementGeneration === false) return
		const keys = this.settlementRegionSetKeysForTiles(tileData)
		if (keys.length === 0) return

		const waiting: Promise<void>[] = []
		const keysToGenerate: string[] = []
		for (const key of keys) {
			if (this.appliedSettlementRegionSets.has(key)) continue
			const inFlight = this.inFlightSettlementRegionSets.get(key)
			if (inFlight) {
				waiting.push(inFlight)
				continue
			}
			keysToGenerate.push(key)
		}

		if (keysToGenerate.length > 0) {
			const generation = this.generateSettlementRegionSets(keysToGenerate)
			for (const key of keysToGenerate) {
				const perSet = generation.finally(() => {
					this.inFlightSettlementRegionSets.delete(key)
				})
				this.inFlightSettlementRegionSets.set(key, perSet)
				waiting.push(perSet)
			}
		}

		await Promise.all(waiting)
	}

	private async generateSettlementRegionSet(regionSetKey: string): Promise<void> {
		const boardData = this.generator.generateRegion(
			this.generationOptions,
			this.coordsForSettlementRegionSetInterior(regionSetKey),
			this.terrainTerraforming
		)
		this.terrainProvider.cacheGeneratedTiles(boardData)
		await this.applySettlementRegionSetPlan(regionSetKey, boardData)
	}

	private async generateSettlementRegionSets(regionSetKeys: readonly string[]): Promise<void> {
		const sectorKeys = new Set<string>()
		for (const key of regionSetKeys) {
			for (const sector of this.sectorsForSettlementRegionSet(key)) {
				sectorKeys.add(`${sector.q},${sector.r}`)
			}
		}
		const sectors = [...sectorKeys].map((key) => this.parseGameplaySectorKey(key))
		const boardData = await this.generator.generateSectorsAsync(
			this.generationOptions,
			sectors,
			this.terrainTerraforming,
			{ includeHydrology: true }
		)
		this.terrainProvider.cacheGeneratedTiles(boardData)

		const grouped = new Map<string, GeneratedTileData[]>()
		const expectedKeys = new Set(regionSetKeys)
		for (const tileInfo of boardData) {
			const key = this.settlementRegionSetKeyForCoord(tileInfo.coord)
			if (!expectedKeys.has(key)) continue
			let tiles = grouped.get(key)
			if (!tiles) {
				tiles = []
				grouped.set(key, tiles)
			}
			tiles.push(tileInfo)
		}
		for (const key of regionSetKeys) {
			if (this.appliedSettlementRegionSets.has(key)) continue
			await this.applySettlementRegionSetPlan(key, grouped.get(key) ?? [])
		}
	}

	private hasMaterializedGameplayTile(coord: AxialCoord) {
		return this.hex.getTileContent(coord) !== undefined
	}

	/** Whether a gameplay tile is materialized at `coord`. */
	public hasGameplayContentAt(coord: AxialCoord): boolean {
		return this.hasMaterializedGameplayTile(coord)
	}

	/** Whether a renderable terrain sample (gameplay or streamed) is available at `coord`. */
	public hasRenderableTerrainAt(coord: AxialCoord): boolean {
		return this.getRenderableTerrainAt(coord) !== undefined
	}

	/** Resolve a renderable terrain sample at `coord`, preferring gameplay state then streamed terrain. */
	public getRenderableTerrainAt(coord: AxialCoord): RenderableTerrainTile | undefined {
		const gameplay = this.getGameplayTerrainSample(coord)
		if (gameplay) return this.withRenderableZone(coord, gameplay)
		const sample = this.terrainProvider.getTerrainSample(coord)
		return sample ? this.withRenderableZone(coord, sample) : undefined
	}

	private getGameplayTerrainSample(coord: AxialCoord): TerrainSample | undefined {
		if (!this.hasMaterializedGameplayTile(coord)) return undefined
		const content = this.hex.getTileContent(coord)
		const tile = content?.tile ?? this.hex.getTile(coord)
		const terrain =
			tile?.terrainState?.terrain ??
			tile?.baseTerrain ??
			(content instanceof UnBuiltLand ? content.terrain : undefined) ??
			(hasTerrainProperty(content) ? content.terrain : undefined) ??
			(content ? 'concrete' : undefined)

		if (!terrain) return undefined

		const deposit =
			content instanceof UnBuiltLand && content.deposit && content.deposit.amount > 0
				? {
						type:
							content.deposit.name ||
							(content.deposit.constructor as { resourceName?: string; key?: string })
								.resourceName ||
							(content.deposit.constructor as { resourceName?: string; key?: string }).key ||
							(content.deposit.constructor as { name?: string }).name ||
							'rock',
						amount: content.deposit.amount,
						name: content.deposit.name,
						maxAmount: content.deposit.maxAmount,
					}
				: undefined

		const sample: TerrainSample = {
			terrain,
			height: tile?.terrainState?.height ?? tile?.terrainHeight,
			deposit,
		}
		const hydrology = tile?.terrainHydrology ?? tile?.terrainState?.hydrology
		if (hydrology) sample.hydrology = hydrology
		return sample
	}

	private withRenderableZone(coord: AxialCoord, sample: TerrainSample): TerrainSample {
		const explicitZone = this.hex.zoneManager.getZone(coord)
		const generatedZone = this.hex.zoneManager.getGeneratedZone(coord)
		const zone = explicitZone ?? generatedZone
		if (!zone) return sample
		return {
			...sample,
			zone: {
				name: zone.name ?? zone.type,
				type: zone.type,
				color: zone.color,
				generated: explicitZone === undefined && generatedZone !== undefined,
			},
		}
	}

	/** Resolve a terrain sample at `coord` (streamed only; no gameplay override), with zone decoration. */
	public getTerrainSample(coord: AxialCoord): TerrainSample | undefined {
		const sample = this.terrainProvider.getTerrainSample(coord)
		return sample ? this.withRenderableZone(coord, sample) : undefined
	}

	/** Ensure terrain samples are generated for the given coordinates. */
	public async ensureTerrainSamples(coords: Iterable<AxialCoord>): Promise<void> {
		await this.terrainProvider.ensureTerrainSamples(coords)
	}

	/** Ensure terrain sectors are generated for the given sector keys. */
	public async ensureTerrainSectors(
		sectorKeys: Iterable<string>,
		options?: { includeHydrology?: boolean }
	): Promise<void> {
		await this.terrainProvider.ensureTerrainSectors(sectorKeys, options)
	}

	/**
	 * Ensure gameplay tiles exist for the given sector keys, generating missing sectors
	 * (and their settlement data).
	 * @returns `true` when any missing gameplay content was generated.
	 */
	public async ensureGameplaySectors(
		sectorKeys: Iterable<string>,
		options: { includeHydrology?: boolean; populateInitialGoods?: boolean } = {}
	): Promise<boolean> {
		const unique = [...new Set(sectorKeys)]
		if (unique.length === 0) return false

		const missingSectorKeys = unique.filter((key) =>
			this.coordsForGameplaySectorInterior(key).some(
				(coord) => !this.hasMaterializedGameplayTile(coord)
			)
		)
		if (missingSectorKeys.length === 0) return false

		const waiting: Promise<boolean>[] = []
		const sectorsToGenerate: string[] = []
		for (const key of missingSectorKeys) {
			const inFlight = this.inFlightGameplaySectors.get(key)
			if (inFlight) {
				waiting.push(inFlight)
				continue
			}
			sectorsToGenerate.push(key)
		}

		if (sectorsToGenerate.length > 0) {
			const generation = this.generateGameplaySectors(sectorsToGenerate, options)
			for (const key of sectorsToGenerate) {
				const perSector = generation.finally(() => {
					this.inFlightGameplaySectors.delete(key)
				})
				this.inFlightGameplaySectors.set(key, perSector)
				waiting.push(perSector)
			}
		}

		if (waiting.length === 0) return false
		const results = await Promise.all(waiting)
		return results.some(Boolean)
	}

	/** Ensure macro hydrology has been computed around a center sector. */
	public async ensureMacroHydrology(
		centerSectorKey: string,
		options?: { macroStep?: number; sectorRadius?: number }
	): Promise<void> {
		await this.terrainProvider.ensureMacroHydrology(centerSectorKey, options)
	}

	/** Current macro hydrology snapshot, if available. */
	public getTerrainMacroHydrology(): TerrainMacroHydrologySnapshot | undefined {
		return this.terrainProvider.getTerrainMacroHydrology()
	}

	/** Diagnostics for the terrain provider (queue, cache, generation state). */
	public getTerrainProviderDiagnostics(): TerrainProviderDiagnostics {
		return this.terrainProvider.getDiagnostics()
	}

	/** Declare the terrain coordinates a viewport currently needs to render. */
	public updateTerrainViewportDemand(viewportId: string, coords: Iterable<AxialCoord>) {
		this.terrainProvider.updateViewportDemand(viewportId, coords)
	}

	/** Clear a viewport's terrain demand (e.g. view closed). */
	public clearTerrainViewportDemand(viewportId: string) {
		this.terrainProvider.clearViewportDemand(viewportId)
	}

	private materializeGameplayTiles(coords: Iterable<AxialCoord>): boolean {
		const missingCoords: AxialCoord[] = []
		for (const coord of coords) {
			if (this.hasMaterializedGameplayTile(coord)) continue
			missingCoords.push(coord)
		}
		if (missingCoords.length === 0) return false

		const boardData = this.generator.generateRegion(
			this.generationOptions,
			missingCoords,
			this.terrainTerraforming
		)
		const mergedBoardData = this.mergeRenderableTerrainSamples(boardData)
		this.loadGeneratedBoard(mergedBoardData, {
			populateInitialGoods: false,
		})
		this.applyGeneratedTerrainMetadata(mergedBoardData)
		return boardData.length > 0
	}

	private async materializeGameplayTilesAsync(coords: Iterable<AxialCoord>): Promise<boolean> {
		const missingCoords: AxialCoord[] = []
		for (const coord of coords) {
			if (this.hasMaterializedGameplayTile(coord)) continue
			missingCoords.push(coord)
		}
		if (missingCoords.length === 0) return false

		const boardData = await this.generator.generateRegionAsync(
			this.generationOptions,
			missingCoords,
			this.terrainTerraforming
		)
		const mergedBoardData = this.mergeRenderableTerrainSamples(boardData)
		this.loadGeneratedBoard(mergedBoardData, {
			populateInitialGoods: false,
		})
		await this.ensureSettlementRegionSetsForTiles(mergedBoardData)
		return boardData.length > 0
	}

	private mergeRenderableTerrainSamples(boardData: GeneratedTileData[]): GeneratedTileData[] {
		return boardData.map((tileInfo) => {
			const sample = this.terrainProvider.getTerrainSample(tileInfo.coord)
			if (!sample) return tileInfo
			return {
				...tileInfo,
				terrain: sample.terrain,
				height: sample.height ?? tileInfo.height,
				hydrology: sample.hydrology ?? tileInfo.hydrology,
				deposit: sample.deposit
					? {
							type: sample.deposit.type as DepositType,
							amount: sample.deposit.amount,
						}
					: tileInfo.deposit,
			}
		})
	}

	private tileTouchesRoad(coord: AxialCoord): boolean {
		for (const neighbor of axial.neighbors(coord)) {
			const borderCoord = axial.linear([0.5, coord], [0.5, neighbor])
			if (this.hex.getRoadType(borderCoord)) return true
		}
		return false
	}

	private isGeneratedInfrastructureZone(coord: AxialCoord): boolean {
		const zone = this.hex.zoneManager.getGeneratedZone(coord)
		return zone !== undefined && zone.type !== 'harvest'
	}

	private shouldSuppressGeneratedBurden(tileInfo: GeneratedTileData): boolean {
		return (
			this.tileTouchesRoad(tileInfo.coord) || this.isGeneratedInfrastructureZone(tileInfo.coord)
		)
	}

	/** Clear a tile's generated deposit + loose goods (used for authored burden-free terrain). */
	private clearTileBurden(coord: AxialCoord): void {
		const tile = this.hex.getTile(coord)
		if (!tile) return
		const content = tile.content
		if (content instanceof UnBuiltLand && content.deposit) {
			content.deposit = undefined
			this.enqueueInteractiveChange(tile)
			this.renderer?.invalidateTerrain?.(coord)
		}
		for (const good of [...this.hex.looseGoods.getGoodsAt(coord)]) {
			if (!good.isRemoved) good.remove()
		}
	}

	private clearGeneratedInfrastructureBurden(coords: Iterable<AxialCoord>): void {
		for (const coord of coords) {
			if (!this.tileTouchesRoad(coord) && !this.isGeneratedInfrastructureZone(coord)) continue
			const tile = this.hex.getTile(coord)
			if (!tile) continue
			const content = tile.content
			if (content instanceof UnBuiltLand && content.deposit) {
				content.deposit = undefined
				this.enqueueInteractiveChange(tile)
				this.renderer?.invalidateTerrain?.(coord)
			}
			for (const good of [...this.hex.looseGoods.getGoodsAt(coord)]) {
				if (!good.isRemoved) good.remove()
			}
			tile.asGenerated = true
		}
	}

	private async generateGameplaySectors(
		sectorKeys: readonly string[],
		options: { includeHydrology?: boolean; populateInitialGoods?: boolean }
	): Promise<boolean> {
		const allSectorKeys = new Set(sectorKeys)
		const regionSetKeys =
			this.generationOptions.settlementGeneration === false
				? []
				: this.settlementRegionSetKeysForSectorKeys(sectorKeys)
		for (const regionSetKey of regionSetKeys) {
			if (this.appliedSettlementRegionSets.has(regionSetKey)) continue
			if (this.inFlightSettlementRegionSets.has(regionSetKey)) continue
			for (const sector of this.sectorsForSettlementRegionSet(regionSetKey)) {
				allSectorKeys.add(`${sector.q},${sector.r}`)
			}
		}
		const sectors = [...allSectorKeys].map((key) => this.parseGameplaySectorKey(key))
		const boardData = await this.generator.generateSectorsAsync(
			this.generationOptions,
			sectors,
			this.terrainTerraforming,
			{ includeHydrology: options.includeHydrology ?? true }
		)
		this.terrainProvider.cacheGeneratedTiles(boardData)
		for (const regionSetKey of regionSetKeys) {
			if (this.appliedSettlementRegionSets.has(regionSetKey)) continue
			const inFlight = this.inFlightSettlementRegionSets.get(regionSetKey)
			if (inFlight) {
				await inFlight
				continue
			}
			const regionSetTiles = boardData.filter(
				(tileInfo) => this.settlementRegionSetKeyForCoord(tileInfo.coord) === regionSetKey
			)
			await this.applySettlementRegionSetPlan(regionSetKey, regionSetTiles)
		}

		const interiorKeys = new Set<string>()
		for (const sectorKey of sectorKeys) {
			for (const coord of this.coordsForGameplaySectorInterior(sectorKey)) {
				if (this.hasMaterializedGameplayTile(coord)) continue
				interiorKeys.add(axial.key(coord))
			}
		}
		if (interiorKeys.size === 0) return false

		const interiorBoardData = boardData.filter((tileInfo) =>
			interiorKeys.has(axial.key(tileInfo.coord))
		)
		if (interiorBoardData.length === 0) return false
		this.loadGeneratedBoard(interiorBoardData, {
			populateInitialGoods: options.populateInitialGoods ?? false,
		})
		return true
	}

	private parseGameplaySectorKey(sectorKey: string): AxialCoord {
		const [q, r] = sectorKey.split(',').map(Number)
		return { q: q ?? 0, r: r ?? 0 }
	}

	private coordsForGameplaySectorInterior(sectorKey: string): AxialCoord[] {
		const sector = this.parseGameplaySectorKey(sectorKey)
		const startQ = sector.q * GAMEPLAY_SECTOR_STEP
		const startR = sector.r * GAMEPLAY_SECTOR_STEP
		const coords: AxialCoord[] = []
		for (let q = startQ; q < startQ + GAMEPLAY_SECTOR_STEP; q++) {
			for (let r = startR; r < startR + GAMEPLAY_SECTOR_STEP; r++) {
				coords.push({ q, r })
			}
		}
		return coords
	}

	public requestGameplayFrontier(
		center: AxialCoord,
		radius: number,
		options: { maxBatchSize?: number } = {}
	): Promise<boolean> {
		return this.gameplayFrontier.request({
			center,
			radius,
			maxBatchSize: options.maxBatchSize,
		})
	}

	/**
	 * Debug/test visibility into SSH-owned gameplay frontier state.
	 *
	 * Renderers may request visibility-driven frontier expansion through
	 * `requestGameplayFrontier`, but generation, retention, and persistence policy
	 * stay inside Game/ssh.
	 */
	public gameplayFrontierSnapshot() {
		return this.gameplayFrontier.snapshot()
	}

	/** Ensure gameplay tiles are materialized for the given coordinates (sync). */
	public ensureGeneratedTiles(coords: Iterable<AxialCoord>) {
		this.materializeGameplayTiles(coords)
	}

	/** Ensure gameplay tiles are materialized for the given coordinates (async). */
	async ensureGeneratedTilesAsync(coords: Iterable<AxialCoord>) {
		await this.materializeGameplayTilesAsync(coords)
	}

	/** Synchronously (re)generate the world from `config` and `patches`. */
	async generate(config: GameGenerationOptions, patches: GamePatches = {}, saveState?: SaveState) {
		try {
			const terrainTiles = terrainPatchesAsTiles(patches.terrains)
			const tilePatches = [...terrainTiles, ...(patches.tiles ?? [])]
			const terraforming: TerrainTerraformPatch[] = tilePatches
				.filter(
					(p) =>
						p.height !== undefined ||
						p.temperature !== undefined ||
						p.humidity !== undefined ||
						p.sediment !== undefined ||
						p.waterTable !== undefined ||
						p.terrain !== undefined
				)
				.map((patch) => ({
					...patch,
					coord: [patch.coord[0], patch.coord[1]] as [number, number],
				}))
			this.terrainTerraforming = terraforming
			this.terrainProvider.invalidateAll()
			this.bootstrapGameplayCoords.clear()
			this.materializedGameplayCoords.clear()
			this.appliedSettlementRegionSets.clear()
			this.inFlightSettlementRegionSets.clear()
			this.settlementTradeProfiles.clear()
			this.settlementTradeProfilesByCityHallCoord.clear()
			this.setPlayerAccountBalance(
				patches.playerAccount?.balanceVp ?? commerce.startingAccountBalanceVp
			)
			this.vehicles.clear()

			const populationLoad = this.generateInitialWorld(config, patches)
			// Named configurations must be registered before hives so alveoli resolve them.
			if (patches.namedConfigurations) {
				this.configurationManager.deserialize(patches.namedConfigurations)
			}
			// Registered hive plans (templates) and projects are resolved before hives so `hivePlanIndex` links.
			this.hivePlans.deserialize(patches.hivePlans)
			this.projects.deserialize(patches.projects)
			// Apply patches if any (zones before hives so named-zone references resolve)
			if (terrainTiles.length) this.applyTilePatches(terrainTiles)
			if (patches.tiles?.length) this.applyTilePatches(patches.tiles)
			if (patches.zones) this.applyZonePatches(patches.zones)
			if (patches.hives?.length)
				this.applyHivesPatches(patches.hives, saveState?.hiveConfigurations)
			if (patches.looseGoods) this.applyLooseGoodsPatches(patches.looseGoods)
			if (patches.siteMap) this.applySiteMapPatches(patches.siteMap)
			if (patches.sites?.length) this.applySitePatches(patches.sites)
			if (patches.dwellings?.length) this.applyDwellingPatches(patches.dwellings)
			if (patches.shops?.length) this.applyShopPatches(patches.shops)
			this.bootstrapFreightLines(patches)
			if (patches.vehicles?.length) this.applyVehiclePatches(patches.vehicles)
			if (patches.characters?.length) this.applyCharacterPatches(patches.characters)
			if (patches.roads) this.applyRoadPatches(patches.roads)
			await populationLoad
		} catch (error) {
			// World generation must surface: a half-built board with no trace is
			// undebuggable, so record at error level and rethrow.
			traces.terrain.error?.('Generation failed:', error)
			throw error
		}
	}
	/** Asynchronously (re)generate the world from `config` and `patches` (with optional save restore). */
	async generateAsync(
		config: GameGenerationOptions,
		patches: GamePatches = {},
		saveState?: SaveState,
		options: { restoreMode?: boolean } = {}
	) {
		try {
			console.info('[save-load][generateAsync] begin', {
				seed: config.terrainSeed,
				characterCount: config.characterCount,
				patches: {
					tiles: (patches.tiles ?? []).length,
					hives: (patches.hives ?? []).length,
					looseGoodsKinds: looseGoodsPatchKindCount(patches.looseGoods),
					vehicles: (patches.vehicles ?? []).length,
					freightLines: (patches.freightLines ?? []).length,
					streamedFrontier:
						'streamedFrontier' in (patches as SaveState)
							? (((patches as SaveState).streamedFrontier ?? []).length as number)
							: 0,
				},
				hasSaveState: !!saveState,
			})
			const terrainTiles = terrainPatchesAsTiles(patches.terrains)
			const tilePatches = [...terrainTiles, ...(patches.tiles ?? [])]
			const terraforming: TerrainTerraformPatch[] = tilePatches
				.filter(
					(p) =>
						p.height !== undefined ||
						p.temperature !== undefined ||
						p.humidity !== undefined ||
						p.sediment !== undefined ||
						p.waterTable !== undefined ||
						p.terrain !== undefined
				)
				.map((patch) => ({
					...patch,
					coord: [patch.coord[0], patch.coord[1]] as [number, number],
				}))
			this.terrainTerraforming = terraforming
			this.terrainProvider.invalidateAll()
			this.bootstrapGameplayCoords.clear()
			this.materializedGameplayCoords.clear()
			this.appliedSettlementRegionSets.clear()
			this.inFlightSettlementRegionSets.clear()
			this.settlementTradeProfiles.clear()
			this.settlementTradeProfilesByCityHallCoord.clear()
			this.setPlayerAccountBalance(
				patches.playerAccount?.balanceVp ?? commerce.startingAccountBalanceVp
			)
			this.vehicles.clear()

			if (options.restoreMode && saveState) {
				console.info(
					'[save-load][generateAsync] restoreMode enabled: skipping generateInitialWorldAsync'
				)
				this.materializeRestoreBaselineTiles(config, saveState)
			} else {
				await this.generateInitialWorldAsync(config, patches)
			}
			console.info('[save-load][generateAsync] after world baseline', {
				materializedGameplayTiles: this.materializedGameplayCoords.size,
				bootstrapGameplayTiles: this.bootstrapGameplayCoords.size,
			})
			// Named configurations must be registered before hives so alveoli resolve them.
			if (patches.namedConfigurations) {
				this.configurationManager.deserialize(patches.namedConfigurations)
			}
			// Registered hive plans (templates) and projects are resolved before hives so `hivePlanIndex` links.
			this.hivePlans.deserialize(patches.hivePlans)
			this.projects.deserialize(patches.projects)
			if (terrainTiles.length) this.applyTilePatches(terrainTiles)
			if (patches.tiles?.length) this.applyTilePatches(patches.tiles)
			if (patches.zones) this.applyZonePatches(patches.zones)
			if (patches.hives?.length)
				this.applyHivesPatches(patches.hives, saveState?.hiveConfigurations)
			if (patches.looseGoods) this.applyLooseGoodsPatches(patches.looseGoods)
			if (patches.siteMap) this.applySiteMapPatches(patches.siteMap)
			if (patches.sites?.length) this.applySitePatches(patches.sites)
			if (patches.dwellings?.length) this.applyDwellingPatches(patches.dwellings)
			if (patches.shops?.length) this.applyShopPatches(patches.shops)
			this.bootstrapFreightLines(patches)
			if (patches.characters?.length) this.applyCharacterPatches(patches.characters)
			if (patches.vehicles?.length) this.applyVehiclePatches(patches.vehicles)
			if (patches.roads) this.applyRoadPatches(patches.roads)
		} catch (error) {
			traces.terrain.error?.('Async generation failed:', error)
			throw error
		}
	}
	/** Emit an object-click event from the pixi/renderer input path. */
	clickObject(event: any, object: InteractiveGameObject) {
		this.emit('objectClick', event, object)
	}

	/**
	 * Load generated board data into the game
	 */
	private loadGeneratedBoard(
		tileData: GeneratedTileData[],
		options: { populateInitialGoods?: boolean } = {}
	): void {
		const populateInitialGoods = options.populateInitialGoods ?? true
		this.withObjectRegistrationBatch(() => {
			for (const tileInfo of tileData) {
				this.materializedGameplayCoords.set(axial.key(tileInfo.coord), {
					q: tileInfo.coord.q,
					r: tileInfo.coord.r,
				})
				if (this.hex.getTileContent(tileInfo.coord)) continue
				const tile =
					this.hex.getTile(tileInfo.coord) ??
					this.withObjectRegistrationBatch(() => new Tile(this.hex, tileInfo.coord))
				tile.baseTerrain = tileInfo.terrain
				tile.terrainHeight = tileInfo.height
				tile.terrainHydrology = tileInfo.hydrology

				// Create deposit if present
				let deposit: Deposit | undefined
				const suppressGeneratedBurden = this.shouldSuppressGeneratedBurden(tileInfo)
				if (tileInfo.deposit && !suppressGeneratedBurden) {
					deposit = Deposit.create(tileInfo.deposit.type, tileInfo.deposit.amount)
				}

				const land = new UnBuiltLand(tile, tileInfo.terrain, deposit)
				this.hex.setTileContent(tile, land)
				// Mark as generated after the content attach path, which otherwise dirties the tile.
				tile.asGenerated = true

				if (!populateInitialGoods || suppressGeneratedBurden) continue

				for (const [goodType, amount] of Object.entries(tileInfo.goods)) {
					for (let i = 0; i < amount; i++) {
						const u = this.random()
						const v = this.random()
						const q = (u - v) * 0.5
						const r = v - 0.5

						const randomPos = {
							q: tileInfo.coord.q + q,
							r: tileInfo.coord.r + r,
						}

						this.hex.looseGoods.add(tile, goodType as any, {
							position: randomPos,
							preserveGeneratedTile: true,
						})
					}
				}
			}
		})
	}

	/**
	 * Initializes or restores freight lines from game patches (new game or save load).
	 *
	 * Called during `generate()` / `generateAsync()` after hive, tile, zone, project,
	 * and dwelling patches have been applied, but before vehicle and road patches.
	 *
	 * All freight lines are explicit: no gather lines are synthesized from freight-bay
	 * hive patches. The "create gather line" UI shortcut materializes an explicit line
	 * via `createExplicitFreightLineDraftForFreightBay` + `addFreightLine`, so the
	 * serialized array is restored 1:1 here (order preserved for index resolution).
	 */
	private bootstrapFreightLines(patches: GamePatches | SaveState): void {
		this.unpackedFreightLines = (patches.freightLines ?? []).map(normalizeFreightLineDefinition)
		this.freightLines.clear()
		for (const line of this.unpackedFreightLines) this.freightLines.add(line)
		hydrateFreightLineTradeProfiles(this.unpackedFreightLines, this)
	}

	private applyTilePatches(patches: NonNullable<GamePatches['tiles']>) {
		for (const p of patches) {
			const coord = { q: p.coord[0], r: p.coord[1] }
			const tile = this.hex.getTile(coord)
			if (!tile) continue
			const terrainState: TileTerrainState = { ...(tile.terrainState ?? {}) }
			let hasTerrainState = false
			if (p.terrain !== undefined) {
				tile.baseTerrain = p.terrain
				terrainState.terrain = p.terrain
				hasTerrainState = true
				this.terrainProvider.invalidateCoord(coord)
			}
			if (p.height !== undefined) {
				tile.terrainHeight = p.height
				terrainState.height = p.height
				hasTerrainState = true
				this.terrainProvider.invalidateCoord(coord)
			}
			if (p.temperature !== undefined) {
				terrainState.temperature = p.temperature
				hasTerrainState = true
			}
			if (p.humidity !== undefined) {
				terrainState.humidity = p.humidity
				hasTerrainState = true
			}
			if (p.sediment !== undefined) {
				terrainState.sediment = p.sediment
				hasTerrainState = true
			}
			if (p.waterTable !== undefined) {
				terrainState.waterTable = p.waterTable
				hasTerrainState = true
			}
			if (hasTerrainState) {
				terrainState.hydrology = tile.terrainHydrology
				tile.terrainState = terrainState
				this.upsertTerrainOverride(coord, {
					terrain: terrainState.terrain,
					height: terrainState.height,
					temperature: terrainState.temperature,
					humidity: terrainState.humidity,
					sediment: terrainState.sediment,
					waterTable: terrainState.waterTable,
				})
			}

			// A terrain patch to a burden-free terrain (concrete/water/snow) is
			// authoritative: the tile is clean, so clear any deposit/loose goods the
			// seed-based generation may have placed here (the biome override has no
			// `concrete` entry, so generation still classifies the tile by seed).
			if (p.terrain !== undefined && !terrainHasResourceGeneration(p.terrain)) {
				this.clearTileBurden(coord)
			}

			// If missing content and patch defines terrain, create UnBuiltLand
			if (!tile.content && p.terrain) {
				// Stub deposit if needed, will be refined below
				this.hex.setTileContent(tile, new UnBuiltLand(tile, p.terrain, undefined))
			}

			const content = tile.content
			if (content instanceof UnBuiltLand) {
				if (p.terrain) {
					// Hack: update terrain property if possible, or recreate?
					// UnBuiltLand.terrain might be readonly.
					// Checking UnBuiltLand definition is needed.
					// Assuming we can recreate if needed, or cast.
					// For now let's assume if we just created it, it's fine.
					// If it existed, we might need to replace.
					if ((content as any).terrain !== p.terrain) {
						// Recreate UnBuiltLand with new terrain
						const deposit = content.deposit
						const plantedTrees = content.plantedTrees
						this.hex.setTileContent(tile, new UnBuiltLand(tile, p.terrain, deposit, plantedTrees))
					}
				}

				if (p.deposit) {
					const created = Deposit.create(p.deposit.type, p.deposit.amount)
					if (created) {
						// Re-fetch content in case it was replaced
						const currentContent = tile.content as UnBuiltLand
						currentContent.deposit = created
						this.notifyTerrainDepositsChanged(tile)
					}
				}
				if (p.plantedTrees) {
					const currentContent = tile.content as UnBuiltLand
					currentContent.plantedTrees = normalizePlantedTrees(
						{ ages: [...p.plantedTrees.ages] },
						currentContent.deposit
					)
					this.notifyTerrainDepositsChanged(tile)
				}
				if (
					p.terrain !== undefined ||
					p.deposit !== undefined ||
					p.plantedTrees !== undefined ||
					p.height !== undefined ||
					p.temperature !== undefined ||
					p.humidity !== undefined ||
					p.sediment !== undefined ||
					p.waterTable !== undefined
				) {
					tile.asGenerated = false
				}
			}
		}
	}

	private applyLooseGoodsPatches(patches: NonNullable<GamePatches['looseGoods']>) {
		const patchedCoords = new Map<string, AxialCoord>()
		for (const [, coords] of looseGoodsPatchEntries(patches)) {
			for (const position of coords) {
				const coord = { q: position[0], r: position[1] }
				patchedCoords.set(axial.key(coord), coord)
			}
		}
		for (const coord of patchedCoords.values()) {
			const existingGoods = [...this.hex.looseGoods.getGoodsAt(coord)]
			for (const good of existingGoods) {
				if (!good.isRemoved) good.remove()
			}
		}
		for (const [goodType, coords] of looseGoodsPatchEntries(patches)) {
			for (const position of coords) {
				const tile = this.hex.getTile({ q: position[0], r: position[1] })
				if (!tile) continue
				this.hex.looseGoods.add(tile, goodType)
			}
		}
	}

	private applyHivesPatches(
		hives: NonNullable<GamePatches['hives']>,
		hiveConfigurations?: SaveState['hiveConfigurations']
	) {
		for (const hive of hives) {
			let hiveInstance: Hive | undefined
			for (const a of hive.alveoli) {
				const coord = { q: a.coord[0], r: a.coord[1] }
				const tile = this.hex.getTile(coord)
				if (!tile) continue
				tile.baseTerrain = 'concrete'
				tile.terrainState = {
					...(tile.terrainState ?? {}),
					terrain: 'concrete',
				}
				this.upsertTerrainOverride(coord, { terrain: 'concrete' })
				// A built hive tile must be burden-free: clear any seed-generated deposit
				// or loose goods so an alveolus doesn't sit on stray mushrooms/berries that
				// the offload planner then tries (and fails) to clear from a building tile.
				this.clearTileBurden(coord)
				const alveolusType = a.alveolus
				if (a.underConstruction) {
					const constructionSite = createConstructionSiteState({
						kind: 'alveolus',
						alveolusType,
						variant: a.variant,
					})
					constructionSite.phase = a.constructionPhase ?? 'waiting_materials'
					constructionSite.workSecondsApplied = a.constructionWorkSecondsApplied ?? 0
					const build = createConstructionShell(tile, constructionSite)
					build.constructionWorkSecondsApplied = a.constructionWorkSecondsApplied ?? 0
					Object.assign(build, {
						hivePlan:
							a.hivePlanIndex !== undefined ? this.hivePlans.byIndex(a.hivePlanIndex) : undefined,
						project:
							a.projectIndex !== undefined ? this.projects.byIndex(a.projectIndex) : undefined,
						planConfiguration: a.configuration,
					})
					this.hex.setTileContent(tile, build)
					if (a.goods)
						for (const [good, qty] of Object.entries(a.goods))
							build.storage?.addGood(good as GoodType, qty)
					tile.asGenerated = false
					continue
				}
				const alv = createAlveolus(alveolusType, tile, a.variant)
				if (!alv) {
					// Unknown/legacy alveolus keys (e.g. the retired `gather` key) are
					// skipped with a warn diagnostic instead of throwing: scenario/save
					// loading must stay forward-compatible, and the freight bootstrap
					// test pins that `gather` maps to nothing (no freight_bay, no lines).
					traces.scriptEngine.warn?.(
						`Unknown alveolus type in hive patch (skipped): ${a.alveolus}`,
						{ coord }
					)
					continue
				}
				this.hex.setTileContent(tile, alv)
				if (a.goods && alv.name !== 'freight_bay')
					for (const [good, qty] of Object.entries(a.goods))
						alv.storage?.addGood(good as GoodType, qty)
				if (alv instanceof TransformAlveolus) {
					alv.restoreProcessBuffers(a.processBuffers)
				}
				// Restore configuration if present before hive attachment advertises the alveolus.
				if (a.configuration) {
					alv.configurationRef = a.configuration.ref
					if (a.configuration.individual) {
						const individual = reactive({ ...a.configuration.individual })
						if (
							alv instanceof StorageAlveolus &&
							usesSlottedStorageLayout(alv.action) &&
							'buffers' in individual &&
							individual.buffers
						) {
							const slotCount = readSlottedStorageParams(alv.action).slots
							const goods = Object.fromEntries(
								Object.entries(individual.buffers).map(([goodType, minSlots]) => [
									goodType,
									{
										minSlots: Math.max(0, Math.min(slotCount, Math.floor(minSlots))),
										maxSlots: 0,
									},
								])
							)
							const usedSlots = Object.values(goods).reduce(
								(total, rule) => total + rule.minSlots,
								0
							)
							alv.individualConfiguration = reactive({
								working: individual.working ?? true,
								generalSlots: Math.max(0, slotCount - usedSlots),
								goods,
							})
						} else {
							alv.individualConfiguration = individual
						}
					}
				}
				if (a.assignedZoneIndices) {
					const customZones = IndexStore.fromOrdered(
						this.hex.zoneManager.listCustomZoneDefinitions()
					)
					alv.setAssignedZones(
						a.assignedZoneIndices
							.map((index) => customZones.fromIndex(index))
							.filter((zone): zone is import('ssh/board/zone').ZoneDefinition => zone !== undefined)
					)
				}
				if (!alv.hive && this.HiveClass) {
					const h = this.HiveClass.for(tile)
					if (hive.name !== undefined) h.name = hive.name
					h.working = hive.working ?? true
					h.attach(alv)
				}
				hiveInstance = alv.hive
				if (hive.name !== undefined) alv.hive.name = hive.name
				alv.hive.working = hive.working ?? true
				tile.asGenerated = false
			}
			if (hiveInstance) {
				traces.scriptEngine.assert?.(!!hiveInstance, 'Alveolus building on load')
			}
			// Restore hive-level configurations
			if (hive.name && hiveConfigurations?.[hive.name] && hiveInstance) {
				for (const [alvType, config] of Object.entries(hiveConfigurations[hive.name])) {
					hiveInstance.configurations.set(alvType, config)
				}
				hiveInstance.invalidateAdvertisements?.(hiveInstance.alveoli, 'alveolus.config')
			}
		}
	}

	private applyZonePatches(zones: NonNullable<GamePatches['zones']>) {
		for (const patch of zonePatchEntries(zones)) {
			const def = this.hex.zoneManager.defineZone({
				name: patch.name,
				color: patch.color,
				type: patch.type,
			})
			for (const coord of patch.coords) {
				const coordObj = { q: coord[0], r: coord[1] }
				const tile = this.hex.getTile(coordObj)
				if (!tile) continue
				tile.zone = def
			}
		}
	}

	private applyGeneratedZonePatches(zones: NonNullable<GamePatches['zones']>) {
		for (const patch of zonePatchEntries(zones)) {
			const def = this.hex.zoneManager.defineZone({
				name: patch.name,
				color: patch.color,
				type: patch.type,
				generated: true,
				readonly: true,
			})
			for (const coord of patch.coords) {
				this.hex.zoneManager.setGeneratedZone({ q: coord[0], r: coord[1] }, def)
			}
		}
	}

	private applySiteMapPatches(siteMap: NonNullable<GamePatches['siteMap']>) {
		for (const [siteType, coords] of Object.entries(siteMap)) {
			for (const coord of coords) {
				const coordObj = { q: coord[0], r: coord[1] }
				const tile = this.hex.getTile(coordObj)
				if (!tile) continue
				const content = tile.content
				if (content instanceof UnBuiltLand) {
					content.setSite(siteType)
					tile.asGenerated = false
				}
			}
		}
	}

	private applySitePatches(sites: NonNullable<GamePatches['sites']>) {
		for (const entry of sites) {
			const coordObj = { q: entry.coord[0], r: entry.coord[1] }
			const tile = this.hex.getTile(coordObj)
			if (!tile) continue
			const content = tile.content
			const constructionTarget = constructionTargetFromSite(entry.site)
			if (!constructionTarget) continue
			// Attach variant from the save if not already parsed from the project string
			if (entry.variant && constructionTarget.kind === 'alveolus' && !constructionTarget.variant) {
				;(constructionTarget as { variant?: string }).variant = entry.variant
			}
			const constructionSite = createConstructionSiteState(constructionTarget)
			constructionSite.phase = entry.constructionPhase ?? constructionSite.phase
			constructionSite.foundationConsumedGoods = { ...(entry.foundationConsumedGoods ?? {}) }
			if (entry.constructionGoods || entry.constructionWorkSecondsApplied !== undefined) {
				tile.baseTerrain = 'concrete'
				tile.terrainState = {
					...(tile.terrainState ?? {}),
					terrain: 'concrete',
				}
				this.upsertTerrainOverride(coordObj, { terrain: 'concrete' })
				// A construction shell sits on a concrete tile: clear any seed deposit/loose
				// goods so the shell never inherits stray burden.
				this.clearTileBurden(coordObj)
				const build = createConstructionShell(tile, constructionSite)
				build.constructionWorkSecondsApplied = entry.constructionWorkSecondsApplied ?? 0
				const hivePlan =
					entry.hivePlanIndex !== undefined
						? this.hivePlans.byIndex(entry.hivePlanIndex)
						: undefined
				const project =
					entry.projectIndex !== undefined ? this.projects.byIndex(entry.projectIndex) : undefined
				Object.assign(build, {
					hivePlan,
					project,
					planConfiguration: entry.configuration,
				})
				this.hex.setTileContent(tile, build)
				for (const [good, qty] of Object.entries(entry.constructionGoods ?? {})) {
					build.storage?.addGood(good as GoodType, qty as number)
				}
				tile.asGenerated = false
				continue
			}
			if (!(content instanceof UnBuiltLand)) continue
			content.setSite(entry.site, constructionSite)
			if (entry.projectIndex !== undefined) {
				content.project = this.projects.byIndex(entry.projectIndex)
			}
			if (entry.configuration) content.planConfiguration = entry.configuration
			for (const [good, qty] of Object.entries(entry.foundationGoods ?? {})) {
				content.foundationStorage?.addGood(good as GoodType, qty as number)
			}
			tile.asGenerated = false
		}
	}

	private applyDwellingPatches(dwellings: NonNullable<GamePatches['dwellings']>) {
		for (const entry of dwellings) {
			const coordObj = { q: entry.coord[0], r: entry.coord[1] }
			const tile = this.hex.getTile(coordObj)
			if (!tile) continue
			tile.baseTerrain = 'concrete'
			tile.terrainState = {
				...(tile.terrainState ?? {}),
				terrain: 'concrete',
			}
			this.upsertTerrainOverride(coordObj, { terrain: 'concrete' })
			// A dwelling sits on a concrete tile: clear any seed deposit/loose goods so it
			// never inherits stray burden.
			this.clearTileBurden(coordObj)
			if (entry.underConstruction) {
				const constructionSite = createConstructionSiteState({
					kind: 'dwelling',
					tier: entry.tier,
				})
				constructionSite.phase = entry.constructionPhase ?? 'waiting_materials'
				constructionSite.workSecondsApplied = entry.constructionWorkSecondsApplied ?? 0
				const build = createConstructionShell(tile, constructionSite)
				build.constructionWorkSecondsApplied = entry.constructionWorkSecondsApplied ?? 0
				this.hex.setTileContent(tile, build)
				if (entry.goods) {
					for (const [good, qty] of Object.entries(entry.goods))
						build.storage?.addGood(good as GoodType, qty as number)
				}
			} else {
				this.hex.setTileContent(tile, new BasicDwelling(tile))
			}
			tile.asGenerated = false
		}
	}

	private applyShopPatches(shops: NonNullable<GamePatches['shops']>) {
		for (const entry of shops) {
			const coordObj = { q: entry.coord[0], r: entry.coord[1] }
			const tile = this.hex.getTile(coordObj)
			if (!tile) continue
			tile.baseTerrain = 'concrete'
			tile.terrainState = {
				...(tile.terrainState ?? {}),
				terrain: 'concrete',
			}
			this.upsertTerrainOverride(coordObj, { terrain: 'concrete' })
			// A shop sits on a concrete tile: clear any seed deposit/loose goods so it never
			// inherits stray burden.
			this.clearTileBurden(coordObj)
			const shop = new Shop(tile, entry.shopType)
			this.hex.setTileContent(tile, shop)
			for (const [good, qty] of Object.entries(entry.goods ?? {})) {
				shop.storage.addGood(good as GoodType, qty as number)
			}
			tile.asGenerated = false
		}
	}

	private applyVehiclePatches(vehicles: NonNullable<GamePatches['vehicles']>) {
		this.withObjectRegistrationBatch(() => {
			for (const entry of vehicles) {
				const servedLines = (entry.servedLineIndices ?? [])
					.map((idx) => this.unpackedFreightLines[idx])
					.filter((line): line is FreightLineDefinition => !!line)
				const vehicle = this.vehicles.createVehicle(
					entry.vehicleType,
					entry.position,
					servedLines,
					entry.name
				)
				if (entry.watched) watch(vehicle)
				for (const [goodType, qty] of Object.entries(entry.goods ?? {})) {
					vehicle.storage.addGood(goodType as GoodType, qty as number)
				}
				const saved = entry.service
				if (!saved) continue
				// Maintenance / legacy offload services are transient — planner rediscovers.
				if ('kind' in saved && (saved.kind === 'offload' || saved.kind === 'maintenance')) {
					continue
				}
				const linePayload = saved as {
					kind?: 'line'
					lineIndex?: number
					stopIndex: number
					docked: boolean
				}
				const line =
					typeof linePayload.lineIndex === 'number'
						? this.unpackedFreightLines[linePayload.lineIndex]
						: undefined
				if (!line) continue
				const stop = line.stops[linePayload.stopIndex]
				if (!stop) continue
				vehicle.beginLineService(line, stop)
				if (linePayload.docked) vehicle.dock()
			}
		})
	}

	private applyRoadPatches(roads: NonNullable<GamePatches['roads']>) {
		if (Array.isArray(roads)) {
			for (const road of roads) {
				this.hex.setRoadType({ q: road.coord[0], r: road.coord[1] }, road.type)
			}
			return
		}
		for (const [type, coords] of Object.entries(roads) as Array<
			[RoadType, ReadonlyArray<readonly [number, number]> | undefined]
		>) {
			for (const coord of coords ?? []) {
				this.hex.setRoadType({ q: coord[0], r: coord[1] }, type)
			}
		}
	}

	/**
	 * Place authored characters and link their building assignment. The `assignedAlveolus`
	 * coordinate resolves to a finished alveolus on that tile, setting both the character→
	 * alveolus link and the reciprocal single-slot `alveolus.assignedWorker` (same derivable
	 * back-link the save/load path recreates). Vehicle operation is left to the planner.
	 */
	private applyCharacterPatches(characters: NonNullable<GamePatches['characters']>) {
		for (const entry of characters) {
			// Skip serialized save rows — those are restored separately in `loadGameData`.
			if (!isCharacterPatch(entry)) continue
			const character = this.population.createCharacter(entry.name, entry.position)
			if (!entry.assignedAlveolus) continue
			const tile = this.hex.getTile({
				q: entry.assignedAlveolus[0],
				r: entry.assignedAlveolus[1],
			})
			const content = tile?.content
			if (!(content instanceof Alveolus)) continue
			character.assignedAlveolus = content
			content.assignedWorker = character
		}
	}

	/** Serialize the current world into a {@link SaveState} snapshot. */
	public saveGameData(): SaveState {
		const tiles: Array<TilePatch> = []
		const hives = new Map<Hive, Array<AlveolusPatch>>()
		const looseGoodsPatches: Partial<Record<GoodType, Array<[number, number]>>> = {}
		// Untouched streamed gameplay tiles are just deterministic generated terrain/content,
		// so they are retained as frontier coordinates. Once gameplay mutates a tile,
		// `asGenerated` is cleared and the tile is persisted through ordinary patches below.
		const streamedFrontier = [...this.materializedGameplayCoords.values()]
			.filter((coord) => !this.bootstrapGameplayCoords.has(axial.key(coord)))
			.filter((coord) => this.hex.getTile(coord)?.asGenerated)
			.map((coord) => [coord.q, coord.r] as [number, number])
		const zoneTypePatches: import('ssh/board/zone').ZoneDefinitionPatch[] = []
		const zoneCoordMap = new Map<import('ssh/board/zone').ZoneDefinition, Array<[number, number]>>()
		// Build the custom-zone index store up front so alveolus zone assignments (below)
		// and the central save indexes (further down) share one index space.
		const customZonesIndex = IndexStore.fromOrdered(
			this.hex.zoneManager.listCustomZoneDefinitions()
		)
		const sites: SitePatch[] = []
		const dwellings: DwellingPatch[] = []
		const roads: RoadPatches = {}
		for (const road of this.hex.roadSegments()) {
			const coords = [...(roads[road.type] ?? [])]
			coords.push([road.coord.q, road.coord.r])
			roads[road.type] = coords
		}

		// Enumerate using hex board contents map by sampling existing tiles
		for (const tile of this.hex.tiles) {
			const coord = toAxialCoord(tile.position)
			if (!coord) continue
			const { q, r } = coord
			const zone = this.hex.zoneManager.getZone(coord)
			if (zone) {
				const coords = zoneCoordMap.get(zone) ?? []
				coords.push([q, r])
				zoneCoordMap.set(zone, coords)
			}
			if (tile.asGenerated) continue
			const terrainState = tile.terrainState
			const content = tile.content
			if (!content && !terrainState) continue
			// Serialize minimal content state
			if (content instanceof UnBuiltLand) {
				tiles.push({
					coord: [q, r],
					terrain: terrainState?.terrain ?? content.terrain,
					height: terrainState?.height ?? tile.terrainHeight,
					temperature: terrainState?.temperature,
					humidity: terrainState?.humidity,
					sediment: terrainState?.sediment,
					waterTable: terrainState?.waterTable,
					deposit: content.deposit
						? {
								type: content.deposit.name,
								amount: content.deposit.amount,
							}
						: undefined,
					plantedTrees: content.plantedTrees ? { ages: [...content.plantedTrees.ages] } : undefined,
				})

				// Save site information — `sites` is the single
				// representation (carries phase, foundation stock, variant).
				// The legacy `projects` map (project → coords) is intentionally
				// NOT emitted: emitting both made load apply `setSite` twice
				// on the same tile (two competing construction-phase effects).
				if (content.site) {
					sites.push({
						coord: [q, r],
						site: content.site,
						variant:
							content.constructionSite?.target.kind === 'alveolus'
								? content.constructionSite.target.variant
								: undefined,
						constructionPhase: content.constructionSite?.phase,
						foundationGoods: content.foundationStorage?.stock ?? {},
						foundationConsumedGoods: content.constructionSite?.foundationConsumedGoods ?? {},
						projectIndex: content.project ? this.projects.indexOf(content.project) : undefined,
						configuration: content.planConfiguration,
					})
				}
			}

			if (terrainState && !(content instanceof UnBuiltLand)) {
				tiles.push({
					coord: [q, r],
					terrain: terrainState.terrain,
					height: terrainState.height ?? tile.terrainHeight,
					temperature: terrainState.temperature,
					humidity: terrainState.humidity,
					sediment: terrainState.sediment,
					waterTable: terrainState.waterTable,
				})
			}

			if (isConstructionSiteShell(content) && content.constructionSite.target.kind === 'alveolus') {
				const target = content.constructionSite.target
				const buildVariantId = (content as { variant?: string }).variant ?? target.variant
				const projectStr = buildVariantId
					? `build:${target.alveolusType}${VARIANT_DELIMITER}${buildVariantId}`
					: `build:${target.alveolusType}`
				sites.push({
					coord: [q, r],
					site: projectStr,
					variant: buildVariantId,
					constructionPhase: content.constructionSite.phase,
					foundationConsumedGoods: content.constructionSite.foundationConsumedGoods ?? {},
					constructionGoods: content.storage?.stock ?? {},
					constructionWorkSecondsApplied: content.constructionWorkSecondsApplied,
					hivePlanIndex: (content as { hivePlan?: HivePlan }).hivePlan
						? this.hivePlans.indexOf((content as { hivePlan?: HivePlan }).hivePlan!)
						: undefined,
					projectIndex: (content as { project?: Project }).project
						? this.projects.indexOf((content as { project?: Project }).project!)
						: undefined,
					configuration: (content as { planConfiguration?: SitePatch['configuration'] })
						.planConfiguration,
				})
			}

			if (content instanceof Alveolus) {
				// Assume alveolus-like content decorated by GcClassed with resourceName accessible via .name
				const alveolusName = content.name
				if (!hives.has(content.hive)) hives.set(content.hive, [])
				const constructionShell = isConstructionSiteShell(content) ? content : undefined
				const patch: AlveolusPatch =
					constructionShell?.constructionSite.target.kind === 'alveolus'
						? {
								coord: [q, r],
								alveolus: constructionShell.constructionSite.target.alveolusType,
								underConstruction: true,
								constructionWorkSecondsApplied: constructionShell.constructionWorkSecondsApplied,
								constructionPhase: constructionShell.constructionSite.phase,
								goods: constructionShell.storage?.stock || {},
								hivePlanIndex: (constructionShell as { hivePlan?: HivePlan }).hivePlan
									? this.hivePlans.indexOf((constructionShell as { hivePlan?: HivePlan }).hivePlan!)
									: undefined,
								projectIndex: (constructionShell as { project?: Project }).project
									? this.projects.indexOf((constructionShell as { project?: Project }).project!)
									: undefined,
							}
						: {
								coord: [q, r],
								alveolus: alveolusName as AlveolusType,
								variant: (content as { variant?: string }).variant,
								goods: content.storage?.stock || {},
								processBuffers:
									content instanceof TransformAlveolus ? { ...content.processBuffers } : undefined,
							}
				// Include configuration if not default hive scope
				if (content.configurationRef.scope !== 'hive' || content.individualConfiguration) {
					patch.configuration = {
						ref: content.configurationRef,
						individual: content.individualConfiguration,
					}
				}
				if (content.assignedZones.size > 0) {
					patch.assignedZoneIndices = [...content.assignedZones]
						.map((zone) => customZonesIndex.toIndex(zone))
						.filter((index): index is number => index !== undefined)
				}
				hives.get(content.hive)!.push(patch)
			}

			if (isConstructionSiteShell(content) && content.constructionSite.target.kind === 'dwelling') {
				dwellings.push({
					coord: [q, r],
					tier: content.constructionSite.target.tier,
					underConstruction: true,
					constructionWorkSecondsApplied: content.constructionWorkSecondsApplied,
					constructionPhase: content.constructionSite.phase,
					goods: content.storage?.stock || {},
				})
			} else if (content instanceof BasicDwelling) {
				dwellings.push({
					coord: [q, r],
					tier: 'basic_dwelling',
				})
			}
		}

		// Save loose goods in the same grouped tile-coordinate format as authored patches.
		const looseGoodsMap = (this.hex.looseGoods as any).goods as Map<
			string,
			Array<{ goodType: GoodType; position: { q: number; r: number } }>
		>
		for (const [, goodsList] of looseGoodsMap.entries()) {
			for (const fg of goodsList) {
				const coord = axial.round(fg.position)
				if (!looseGoodsPatches[fg.goodType]) looseGoodsPatches[fg.goodType] = []
				looseGoodsPatches[fg.goodType]!.push([coord.q, coord.r])
			}
		}

		// Serialize hive configurations
		const hiveConfigurations: Record<string, Record<string, Ssh.AlveolusConfiguration>> = {}
		for (const [hive, _alveoli] of hives.entries()) {
			if (hive.name && hive.configurations.size > 0) {
				hiveConfigurations[hive.name] = Object.fromEntries(hive.configurations)
			}
		}

		// Build the central object ↔ index stores for this save pass. Order here is
		// what assigns serialization numbers; the serialized arrays below preserve it.
		const indexes = buildSaveIndexes({
			freightLines: this.freightLines,
			characters: this.population,
			vehicles: this.vehicles,
			customZones: customZonesIndex.ordered(),
			hivePlans: this.hivePlans.plans,
		})

		// Serialize custom zones in the same order as `indexes.customZones`.
		for (const definition of indexes.customZones.ordered()) {
			zoneTypePatches.push({
				name: definition.name,
				color: definition.color,
				type: definition.type,
				coords: zoneCoordMap.get(definition) ?? [],
			})
		}

		const serializedFreightLines = indexes.freightLines
			.ordered()
			.map((line) => serializeFreightLineForSave(line, indexes.customZones))

		const allVehicles = [...this.vehicles]
		const allCharacters = [...this.population]

		const { rows: conveyMovements, indexByRef } = collectSerializedConveyMovementsWithIndex(
			this,
			indexes
		)
		this.conveySaveIndexByRef = indexByRef

		try {
			return {
				tiles,
				hives: Array.from(hives.entries()).map(([hive, alveoli]) => ({
					name: hive.name,
					working: hive.working,
					alveoli,
				})),
				freightLines: serializedFreightLines,
				looseGoods: looseGoodsPatches,
				streamedFrontier,
				zones: zoneTypePatches,
				sites,
				dwellings,
				playerAccount: { balanceVp: this.playerAccount.balanceVp },
				roads,
				conveyMovements,
				// Index-based vehicle/character references
				serializedVehicles: serializeVehicles(allVehicles, indexes),
				characters: serializeCharacters(allCharacters, indexes),
				generationOptions: this.generationOptions,
				namedConfigurations: this.configurationManager.serialize(),
				hiveConfigurations,
				hivePlans: this.hivePlans.serialize(),
				projects: this.projects.serialize(),
				randomState: this.random.getState(),
				clockVirtualTime: this.clock.virtualTime,
			}
		} finally {
			this.conveySaveIndexByRef = undefined
		}
	}

	/** Restore a world from a {@link SaveState}, regenerating terrain and re-wiring references. */
	public async loadGameData(state: SaveState) {
		await this.loaded
		this.conveyRestoredAtLoad = []
		console.info('[save-load][loadGameData] begin', {
			seed: state.generationOptions?.terrainSeed,
			characterCount: state.generationOptions?.characterCount,
			state: {
				tiles: (state.tiles ?? []).length,
				hives: (state.hives ?? []).length,
				looseGoodsKinds: looseGoodsPatchKindCount(state.looseGoods),
				vehicles: (state.vehicles ?? []).length,
				freightLines: (state.freightLines ?? []).length,
				streamedFrontier: (state.streamedFrontier ?? []).length,
			},
		})
		// 1. Restore named configurations first (before alveoli are created)
		if (state.namedConfigurations) {
			this.configurationManager.deserialize(state.namedConfigurations)
		}
		this.hivePlans.deserialize(state.hivePlans)
		this.projects.deserialize(state.projects)

		// 2. Re-generate the base world (terrain)
		// We assume state.generationOptions has the original seed
		// TODO: Restore RNG state if necessary, or just rely on seed

		this.residentialDemandTicker?.destroy()
		this.residentialDemandTicker = undefined
		this.commercialDemandTicker?.destroy()
		this.commercialDemandTicker = undefined
		this.oneShotLineTicker?.destroy()
		this.oneShotLineTicker = undefined

		this.hex.reset()
		this.bootstrapGameplayCoords.clear()
		this.materializedGameplayCoords.clear()

		// 3. Generate and apply patches (passes hive configs for restoration)
		await this.generateAsync(state.generationOptions, state, state, { restoreMode: true })
		console.info('[save-load][loadGameData] after generateAsync', {
			materializedGameplayTiles: this.materializedGameplayCoords.size,
			objects: this.objects.size,
			hives: (state.hives ?? []).length,
			freightLines: this.freightLines.size,
		})

		this.commercialDemandTicker = new CommercialDemandTicker(this)
		this.residentialDemandTicker = new ResidentialDemandTicker(this)
		this.oneShotLineTicker = new OneShotLineTicker(this)

		this.conveyRestoredAtLoad = restoreSerializedConveyMovements(this, state.conveyMovements)

		// 4. Restore vehicles + characters (index-based format)
		if (state.serializedVehicles && state.characters) {
			const indexes = buildSaveIndexes({
				freightLines: this.unpackedFreightLines,
				characters: [],
				vehicles: [],
				customZones: this.hex.zoneManager.listCustomZoneDefinitions(),
				hivePlans: this.hivePlans.plans,
			})

			const characters = deserializeCharacters(this, state.characters, indexes)
			for (const character of characters) indexes.characters.register(character)

			const vehicles = deserializeVehicles(this, state.serializedVehicles, indexes)
			for (const vehicle of vehicles) indexes.vehicles.register(vehicle)

			// Wire character→vehicle references (characters' operates index → actual Vehicle)
			for (let i = 0; i < state.characters.length; i++) {
				const row = state.characters[i]
				const character = characters[i]
				if (!character || row.operates === undefined) continue
				const vehicle = indexes.vehicles.fromIndex(row.operates)
				if (!vehicle) continue
				character.operates = vehicle
				if (row.driving) character.onboard()
			}

			for (const vehicle of vehicles) this.vehicles.add(vehicle)
			for (const character of characters) this.population.add(character)
		}
		// Restore the simulation RNG + clock time so the loaded game continues deterministically from
		// the save point (world restoration above is deterministic and does not consume `this.random`).
		if (state.randomState !== undefined) this.random.setState(state.randomState)
		if (state.clockVirtualTime !== undefined) this.clock.virtualTime = state.clockVirtualTime
		console.info('[save-load][loadGameData] completed', {
			conveyRestored: this.conveyRestoredAtLoad.length,
		})
	}

	/**
	 * Get the bounding box of all player-owned content in the game.
	 * Returns null if there is no player content (new game).
	 */
	public getPlayerContentBounds(): {
		minQ: number
		maxQ: number
		minR: number
		maxR: number
	} | null {
		const coords: AxialCoord[] = []

		// Add tiles that have been modified by the player (not generated)
		for (const tile of this.hex.tiles) {
			if (!tile.asGenerated) {
				const coord = toAxialCoord(tile.position)
				if (coord) coords.push(coord)
			}
		}

		// Add character positions (Population has Symbol.iterator)
		for (const character of this.population) {
			const coord = toAxialCoord(character.position)
			if (coord) coords.push(coord)
		}

		// Add vehicle positions (Vehicles has Symbol.iterator)
		for (const vehicle of this.vehicles) {
			if (vehicle.position) {
				const coord = toAxialCoord(vehicle.position)
				if (coord) coords.push(coord)
			}
		}

		// Add custom zone coordinates (the colony's defined work/area zones).
		for (const zoneDef of this.hex.zoneManager.listCustomZoneDefinitions()) {
			const zoneCoords = this.hex.zoneManager.coordsForZone(zoneDef)
			for (const coord of zoneCoords) {
				coords.push(coord)
			}
		}

		if (coords.length === 0) return null

		let minQ = Infinity
		let maxQ = -Infinity
		let minR = Infinity
		let maxR = -Infinity

		for (const coord of coords) {
			minQ = Math.min(minQ, coord.q)
			maxQ = Math.max(maxQ, coord.q)
			minR = Math.min(minR, coord.r)
			maxR = Math.max(maxR, coord.r)
		}

		return { minQ, maxQ, minR, maxR }
	}

	/**
	 * Load generated population data into the game
	 */
	private loadGeneratedPopulation(characterData: GeneratedCharacterData[]): void {
		for (const charInfo of characterData) {
			this.population.createCharacter(charInfo.name, charInfo.coord)
		}
	}

	/** Tear down the game: stop simulation, clear all world/reactive state, and release resources. */
	public destroy() {
		this.clearTraceTimeSource?.()
		this.clearTraceTimeSource = undefined
		// Stop clock-driven work first so teardown does not race with pending simulation ticks.
		this.ticker.remove(this.tickerCallback)
		this.ticker.stop()
		this.residentialDemandTicker?.destroy()
		this.residentialDemandTicker = undefined
		this.oneShotLineTicker?.destroy()
		this.commercialDemandTicker?.destroy()
		this.commercialDemandTicker = undefined
		this.oneShotLineTicker = undefined
		try {
			this.vehicles.clear()
		} catch (error) {
			// Teardown is best-effort: a partially-destroyed world must not block `destroy()`.
			// Still surfaced at warn level so a broken teardown never hides silently.
			traces.scriptEngine.warn?.('[game] destroy: failed to clear vehicles', error)
		}
		try {
			this.population.clear()
		} catch (error) {
			traces.scriptEngine.warn?.('[game] destroy: failed to clear population', error)
		}
		try {
			this.hex.reset()
		} catch (error) {
			traces.scriptEngine.warn?.('[game] destroy: failed to reset hex board', error)
		}
		this.tickedObjects.clear()
		this.pendingInteractiveRegistrations.clear()
		this.pendingInteractiveChanges.clear()
		this.pendingInteractiveUnregistrations.clear()
		this.pendingStorageEvents.clear()
		this.pendingDockEvents.clear()
		this.pendingNpcTradeEvents.clear()
		this.pendingWorkPlanningEvent = undefined
		this.objects.clear()
		this.interactiveLifecycleFlushScheduled = false
		this.presentationEventsFlushScheduled = false
	}
}
