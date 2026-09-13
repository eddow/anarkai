import { document, latch } from '@sursaut/core'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const translatorLeaf = (label: string) =>
	Object.assign(() => label, {
		toString: () => label,
		valueOf: () => label,
		[Symbol.toPrimitive]: () => label,
	})

const i18nState = {
	translator: {
		goods: 'Goods',
		character: {
			hunger: 'Hunger',
			tiredness: 'Tiredness',
			fatigue: 'Fatigue',
			currentActivity: 'Current Activity',
			noActivity: 'No activity',
			plannerSection: 'Planning (diagnostics)',
			plannerKeepWorking: 'Fit for work',
			plannerLastPick: 'Last stabilized pick',
			plannerOutcome: 'Last findAction outcome',
			plannerRanked: 'Ranked utilities',
			plannerRankedWork: 'Ranked work',
			plannerWorkUrgency: 'urgency',
			plannerWorkPath: 'path',
			plannerWorkWinner: 'winner',
			plannerKinds: {
				eat: 'Eat',
				home: 'Go home',
				drop: 'Drop goods',
				assignedWork: 'Assigned work',
				bestWork: 'Best work',
				wander: 'Wander',
			},
			plannerWorkKinds: {
				harvest: 'Harvest',
				transform: 'Transform',
				convey: 'Convey',
				construct: 'Construct',
				forester: 'Plant trees',
				offload: 'Offload',
				foundation: 'Foundation',
				defragment: 'Defragment',
				loadOntoVehicle: 'Load onto vehicle',
			},
			operates: 'Operates',
			actionObjects: 'Objects',
			actionObjectsRoles: {
				targetHint: 'Wanted place',
				blockerHint: 'Who is in the way',
				goalHint: 'End goal',
				providerHint: 'Provider',
				demanderHint: 'Demander',
				sourceHint: 'Source',
				destinationHint: 'Destination',
			},
		},
		step: {
			idle: 'Idle',
			harvest: 'Harvest',
		},
		action: {
			work: {
				goWork: 'Work',
			},
			walk: {
				until: 'Walk',
			},
			selfCare: {
				goHome: 'Go home',
				wander: translatorLeaf('Wander'),
			},
		},
	},
}

vi.mock('@app/lib/css', () => ({
	css: () => '',
}))

vi.mock('@app/ui/anarkai', () => ({
	Badge: (props: { children?: JSX.Children; tone?: string }) => (
		<span class="badge" data-tone={props.tone}>
			{props.children}
		</span>
	),
	InspectorSection: (props: { children?: JSX.Children; class?: string }) => (
		<section class={props.class}>{props.children}</section>
	),
	Panel: (props: { children?: JSX.Children; class?: string }) => (
		<div class={props.class}>{props.children}</div>
	),
}))

vi.mock('@app/lib/i18n', () => ({
	i18nState,
	T: i18nState.translator,
	getTranslator: () => i18nState.translator,
}))

vi.mock('ssh/npcs/steps', () => ({
	AEvolutionStep: class AEvolutionStep {},
	ALerpStep: class ALerpStep {},
	QueueStep: class QueueStep {},
}))

vi.mock('./action-objects', () => ({
	resolveActionObjects: (character: {
		stepExecutor?: { actionObjects?: unknown[] }
		assignedAlveolus?: { tile?: { title?: string } }
		game?: { hex?: { getTile?: (coord: unknown) => { title?: string } | undefined } }
	}) => {
		const step = character?.stepExecutor as
			| { actionObjects?: Array<{ role: string; object: unknown }>; target?: unknown }
			| undefined
		const out: Array<{ role: string; object: unknown }> = []
		for (const entry of step?.actionObjects ?? []) {
			if (entry?.object) out.push({ role: entry.role, object: entry.object })
		}
		const target = (step as { target?: unknown } | undefined)?.target
		if (target) {
			const tile = character?.game?.hex?.getTile?.(target)
			if (tile) out.unshift({ role: 'target', object: tile })
		}
		if (character?.assignedAlveolus?.tile && !out.some((entry) => entry.role === 'goal')) {
			out.push({ role: 'goal', object: character.assignedAlveolus.tile })
		}
		return out
	},
}))

vi.mock('../GoodsList', () => ({
	default: () => <div data-testid="goods-list" />,
}))

vi.mock('../LinkedEntityControl', () => ({
	default: (props: { object?: { title?: string } }) => (
		<div data-testid="linked-entity-control">{props.object?.title ?? 'linked'}</div>
	),
}))

vi.mock('../InspectorObjectLink', () => ({
	default: (_props: { object?: { title?: string } }) => (
		<span data-testid="inspector-object-link" />
	),
}))

vi.mock('../PropertyGrid', () => ({
	default: (props: { children?: JSX.Children; class?: string }) => (
		<table class={props.class}>
			<tbody>{props.children}</tbody>
		</table>
	),
}))

vi.mock('../PropertyGridRow', () => ({
	default: (props: { label?: string; children?: JSX.Children; class?: string }) => (
		<tr class={props.class}>
			{props.label ? <th>{props.label}</th> : null}
			<td>{props.children}</td>
		</tr>
	),
}))

vi.mock('../StatProgressBar', () => ({
	default: (props: { label: string }) => <div data-testid="stat-progress">{props.label}</div>,
}))

let CharacterProperties: typeof import('./CharacterProperties').default

describe('CharacterProperties', () => {
	let container: HTMLElement
	let stop: (() => void) | undefined

	beforeAll(async () => {
		;({ default: CharacterProperties } = await import('./CharacterProperties'))
	})

	beforeEach(() => {
		container = document.createElement('div')
		document.body.appendChild(container)
	})

	afterEach(() => {
		stop?.()
		stop = undefined
		container.remove()
		document.body.innerHTML = ''
	})

	it('renders the top 6 planner choices with localized labels and clamped progress', () => {
		const character = {
			title: 'Ari',
			name: 'Ari',
			triggerLevels: {
				hunger: { satisfied: 20, high: 60, critical: 100 },
				tiredness: { satisfied: 20, high: 60, critical: 100 },
				fatigue: { satisfied: 20, high: 60, critical: 100 },
			},
			hunger: 10,
			tiredness: 15,
			fatigue: 5,
			keepWorking: true,
			lastPickedActivityKind: 'bestWork',
			stepExecutor: {
				type: 'work',
				description: 'harvest',
			},
			carry: { stock: {} },
			actionDescription: ['work.goWork', 'walk.until', 'inventory.drop'],
			lastPlannerSnapshot: {
				ranked: [
					{ kind: 'home', utility: 130 },
					{ kind: 'bestWork', utility: 95.123 },
					{ kind: 'assignedWork', utility: 42.5 },
					{ kind: 'eat', utility: 25 },
					{ kind: 'drop', utility: 5 },
					{ kind: 'wander', utility: -10 },
					{ kind: 'eat', utility: -50 },
				],
				outcome: { kind: 'bestWork', source: 'ranked' },
			},
			lastWorkPlannerSnapshot: {
				ranked: [
					{
						jobKind: 'forester',
						targetLabel: 'Tile 0, 1',
						targetCoord: { q: 0, r: 1 },
						urgency: 4,
						pathLength: 1,
						score: 2,
						selected: true,
					},
					{
						jobKind: 'convey',
						targetLabel: 'sawmill @ 1, 0',
						targetCoord: { q: 1, r: 0 },
						urgency: 3,
						pathLength: 1,
						score: 1.5,
						selected: false,
					},
					{
						jobKind: 'harvest',
						targetLabel: 'tree_chopper @ 1, 2',
						targetCoord: { q: 1, r: 2 },
						urgency: 2.5,
						pathLength: 2,
						score: 0.833,
						selected: false,
					},
					{
						jobKind: 'transform',
						targetLabel: 'sawmill @ 1, 0',
						targetCoord: { q: 1, r: 0 },
						urgency: 1,
						pathLength: 0,
						score: 1,
						selected: false,
					},
					{
						jobKind: 'loadOntoVehicle',
						targetLabel: 'loadOntoVehicle berries @ 2, 2',
						targetCoord: { q: 2, r: 2 },
						urgency: 0.9,
						pathLength: 3,
						score: 0.225,
						selected: false,
					},
					{
						jobKind: 'defragment',
						targetLabel: 'wood @ storage @ 0, 0',
						targetCoord: { q: 0, r: 0 },
						urgency: 0.9,
						pathLength: 0,
						score: 0.9,
						selected: false,
					},
					{
						jobKind: 'construct',
						targetLabel: 'Tile 4, 4',
						targetCoord: { q: 4, r: 4 },
						urgency: 0.2,
						pathLength: 6,
						score: 0.028,
						selected: false,
					},
				],
			},
			game: {
				hex: {
					getTile: ({ q, r }: { q: number; r: number }) => ({
						title: `Tile ${q}, ${r}`,
					}),
				},
			},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const rows = Array.from(
			container.querySelectorAll('[data-testid="character-planner-choice"]')
		) as HTMLDivElement[]
		expect(rows).toHaveLength(6)
		expect(rows[0]?.textContent).toContain('Go home')
		expect(rows[0]?.textContent).toContain('130.00')
		expect(rows[1]?.textContent).toContain('Best work')
		expect(rows[5]?.textContent).toContain('Wander')
		expect(rows[5]?.textContent).toContain('-10.00')

		const fills = Array.from(
			container.querySelectorAll('.character-planner__choice-fill')
		) as HTMLDivElement[]
		expect(fills[0]?.getAttribute('style')).toContain('width: 100%')
		expect(fills[5]?.getAttribute('style')).toContain('width: 0%')
		expect(container.textContent).not.toContain('-50.00')
		expect(container.textContent).toContain('ranked → Best work')

		const workRows = Array.from(
			container.querySelectorAll('[data-testid="character-ranked-work"]')
		) as HTMLDivElement[]
		expect(workRows).toHaveLength(6)
		expect(workRows[0]?.textContent).toContain('Plant trees')
		expect(workRows[0]?.textContent).not.toContain('forester')
		expect(workRows[0]?.textContent).toContain('Tile 0, 1')
		expect(workRows[0]?.textContent).toContain('2.00')
		expect(workRows[0]?.getAttribute('data-selected')).toBe('true')
		expect(workRows.some((row) => row.textContent?.includes('Convey'))).toBe(true)
		expect(container.textContent).not.toContain('Tile 4, 4')
	})

	it('uses the live work planner snapshot when it differs from the cached snapshot', () => {
		const character = {
			title: 'Live',
			name: 'Live',
			triggerLevels: {
				hunger: { satisfied: 20, high: 60, critical: 100 },
				tiredness: { satisfied: 20, high: 60, critical: 100 },
				fatigue: { satisfied: 20, high: 60, critical: 100 },
			},
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			keepWorking: true,
			stepExecutor: undefined,
			carry: { stock: {} },
			actionDescription: [],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: {
				ranked: [
					{
						jobKind: 'harvest',
						targetLabel: 'tree @ 9, 9',
						targetCoord: { q: 9, r: 9 },
						urgency: 1,
						pathLength: 1,
						score: 0.5,
						selected: false,
					},
				],
			},
			workPlannerSnapshot: {
				ranked: [
					{
						jobKind: 'convey',
						targetLabel: 'vehicle dock @ 1, 0',
						targetCoord: { q: 1, r: 0 },
						urgency: 3,
						pathLength: 0,
						score: 3,
						selected: true,
					},
				],
			},
			game: {
				hex: {
					getTile: ({ q, r }: { q: number; r: number }) => ({
						title: `Tile ${q}, ${r}`,
					}),
				},
			},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const workRows = Array.from(
			container.querySelectorAll('[data-testid="character-ranked-work"]')
		) as HTMLDivElement[]
		expect(workRows).toHaveLength(1)
		expect(workRows[0]?.textContent).toContain('Convey')
		expect(workRows[0]?.getAttribute('data-selected')).toBe('true')
		expect(container.textContent).not.toContain('Harvest')
	})

	it('renders the full action path on one line (scrollable when wide)', () => {
		const character = {
			title: 'Milo',
			name: 'Milo',
			triggerLevels: {
				hunger: { satisfied: 20, high: 60, critical: 100 },
				tiredness: { satisfied: 20, high: 60, critical: 100 },
				fatigue: { satisfied: 20, high: 60, critical: 100 },
			},
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			keepWorking: false,
			stepExecutor: {
				type: 'idle',
				description: undefined,
			},
			lastPickedActivityKind: undefined,
			carry: { stock: {} },
			actionDescription: ['work.goWork', 'walk.until', 'inventory.drop', 'walk.until'],
			actionDescriptionKeys: [
				{ key: 'work.goWork' },
				{ key: 'walk.until' },
				{ key: 'inventory.drop' },
				{ key: 'walk.until' },
			],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			game: {},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const actionPath = container.querySelector(
			'[data-testid="character-action-path"]'
		) as HTMLSpanElement | null
		expect(actionPath).not.toBeNull()
		expect(actionPath?.textContent).toBe('Work / Walk / inventory.drop / Walk')
	})

	it('renders localized action keys even when raw action names are unavailable', () => {
		const character = {
			title: 'Mira',
			name: 'Mira',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: undefined,
			},
			carry: { stock: {} },
			actionDescription: [],
			actionDescriptionKeys: [{ key: 'selfCare.goHome' }, { key: 'walk.until' }],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			game: {},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const actionPath = container.querySelector(
			'[data-testid="character-action-path"]'
		) as HTMLSpanElement | null
		expect(actionPath?.textContent).toBe('Go home / Walk')
	})

	it('translates raw action descriptions when actionDescriptionKeys are absent', () => {
		const character = {
			title: 'Raw',
			name: 'Raw',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: undefined,
			},
			carry: { stock: {} },
			actionDescription: ['selfCare.wander'],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			game: {},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const actionPath = container.querySelector(
			'[data-testid="character-action-path"]'
		) as HTMLSpanElement | null
		expect(actionPath?.textContent).toBe('Wander')
	})

	it('uses the live work planner snapshot before the cached snapshot', () => {
		const liveWorkSnapshotGetter = vi.fn(() => ({
			ranked: [
				{
					jobKind: 'convey',
					targetLabel: 'vehicle dock @ 1, 0',
					targetCoord: { q: 1, r: 0 },
					urgency: 3,
					pathLength: 0,
					score: 3,
					selected: true,
				},
			],
		}))
		const character = {
			title: 'Nia',
			name: 'Nia',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: undefined,
			},
			carry: { stock: {} },
			actionDescription: [],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: {
				ranked: [
					{
						jobKind: 'harvest',
						targetLabel: 'tree @ 9, 9',
						targetCoord: { q: 9, r: 9 },
						urgency: 1,
						pathLength: 1,
						score: 0.5,
						selected: false,
					},
				],
			},
			game: {
				hex: {
					getTile: () => undefined,
				},
			},
			get workPlannerSnapshot() {
				return liveWorkSnapshotGetter()
			},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		const workRows = container.querySelectorAll('[data-testid="character-ranked-work"]')
		expect(workRows).toHaveLength(1)
		expect(workRows[0]?.textContent).toContain('Convey')
		expect(workRows[0]?.textContent).not.toContain('Harvest')
		expect(liveWorkSnapshotGetter).toHaveBeenCalled()
	})

	it('renders operates row linking to the operated vehicle', () => {
		const operates = { title: 'wheelbarrow vehicle-1', tile: {} }
		const character = {
			title: 'Rex',
			name: 'Rex',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: undefined,
			},
			carry: { stock: {} },
			actionDescription: [],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			game: {},
			operates,
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		expect(container.textContent).toContain('Operates')
		expect(container.textContent).toContain('wheelbarrow vehicle-1')
	})

	it('renders one action-objects row with a chip per object and icon tooltips', () => {
		const targetTile = { title: 'Tile 4, -2' }
		const blocker = { title: 'Mara' }
		const goalTile = { title: 'Tile 1, 1' }
		const character = {
			title: 'Theo',
			name: 'Theo',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: 'queue',
				target: { q: 4, r: -2 },
				actionObjects: [{ role: 'blocker', object: blocker }],
			},
			carry: { stock: {} },
			actionDescription: [],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			assignedAlveolus: { tile: goalTile },
			game: {
				hex: {
					getTile: (coord: { q: number; r: number }) =>
						coord.q === 4 && coord.r === -2 ? targetTile : undefined,
				},
			},
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		expect(container.textContent).toContain('Objects')
		const chips = Array.from(
			container.querySelectorAll('[data-testid^="character-action-object-"]')
		) as HTMLElement[]
		expect(chips).toHaveLength(3)
		expect(chips.map((chip) => chip.getAttribute('data-testid'))).toEqual([
			'character-action-object-target',
			'character-action-object-blocker',
			'character-action-object-goal',
		])
		for (const chip of chips) {
			const icon = chip.querySelector('[title]')
			expect(icon?.getAttribute('title')).toBeTruthy()
			expect(icon?.getAttribute('aria-label')).toBe(icon?.getAttribute('title'))
		}
		expect(container.textContent).toContain('Tile 4, -2')
		expect(container.textContent).toContain('Mara')
		expect(container.textContent).toContain('Tile 1, 1')
	})

	it('hides the action-objects row when the step has no objects', () => {
		const character = {
			title: 'Ida',
			name: 'Ida',
			hunger: 0,
			tiredness: 0,
			fatigue: 0,
			stepExecutor: {
				type: 'idle',
				description: undefined,
				actionObjects: [],
			},
			carry: { stock: {} },
			actionDescription: [],
			lastPlannerSnapshot: undefined,
			lastWorkPlannerSnapshot: undefined,
			game: { hex: { getTile: () => undefined } },
		}

		stop = latch(container, <CharacterProperties character={character as never} />, {
			setTitle: vi.fn(),
		} as never)

		expect(container.textContent).not.toContain('Objects')
		expect(
			container.querySelectorAll('[data-testid^="character-action-object-"]')
		).toHaveLength(0)
	})
})
