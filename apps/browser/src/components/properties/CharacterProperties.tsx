import { css } from '@app/lib/css'
import { T } from '@app/lib/i18n'
import { workPlanningPresentationRevision } from '@app/lib/presentation-events'
import { type AnarkaiBadgeTone, Badge, InspectorSection, Panel } from '@app/ui/anarkai'
import { renderAnarkaiIcon } from '@app/ui/anarkai/icons/render-icon'
import { effect } from 'mutts'
import {
	tablerOutlineArrowDownRight,
	tablerOutlineArrowUpRight,
	tablerOutlineBasket,
	tablerOutlineBriefcase,
	tablerOutlineFlag,
	tablerOutlineHandStop,
	tablerOutlineMapPin,
} from 'pure-glyf/icons'
import { QueueStep, AEvolutionStep, ALerpStep, type TextKey } from 'ssh/npcs/steps'
import type { StepActionObjectRole } from 'ssh/npcs/steps'
import type { Character, RankedWorkPlannerSnapshot } from 'ssh/population/character'
import type { NextActivityKind, PlannerFindActionSnapshot } from 'ssh/population/findNextActivity'
import type { GoodType, JobType } from 'ssh/types/base'
import GoodsList from '../GoodsList'
import InspectorObjectLink from '../InspectorObjectLink'
import LinkedEntityControl from '../LinkedEntityControl'
import PropertyGrid from '../PropertyGrid'
import PropertyGridRow from '../PropertyGridRow'
import StatProgressBar from '../StatProgressBar'
import { resolveActionObjects, type ResolvedActionObject } from './action-objects'

css`/*
.character-properties {
	padding: 0;
}

.character-properties__stats {
	margin-top: 0;
}*/

.character-properties__stats-grid {
	display: grid;
	grid-template-columns: 1fr;
	gap: 1px;
}

@media (min-width: 640px) {
	.character-properties__stats-grid {
		grid-template-columns: repeat(2, 1fr);
	}
}

@media (min-width: 1024px) {
	.character-properties__stats-grid {
		grid-template-columns: repeat(3, 1fr);
	}
}

.character-activity {
	display: flex;
	align-items: center;
	gap: 0.5rem;
}

.character-activity__progress {
	flex: 1;
	height: 0.5rem;
	background-color: var(--ak-surface-1);
	border-radius: 9999px;
	overflow: hidden;
}

.character-activity__progress-fill {
	height: 0.5rem;
	background-color: var(--ak-text-muted);
	border-radius: 9999px;
}

.character-actions {
	font-size: 0.875rem;
	min-width: 0;
	max-width: 100%;
}

.character-actions__path {
	display: block;
	width: 100%;
	max-width: 100%;
	overflow-x: auto;
	overflow-y: hidden;
	white-space: nowrap;
	font-family: ui-monospace, monospace;
	color: var(--ak-text-muted);
}

.character-actions__empty {
	font-size: 0.875rem;
	color: var(--ak-text-muted);
	font-style: italic;
}

.character-planner__choices {
	display: flex;
	flex-direction: column;
	gap: 0.5rem;
}

.character-planner__choice {
	display: flex;
	flex-direction: column;
	gap: 0.25rem;
}

.character-planner__choice-header {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 0.75rem;
	font-size: 0.75rem;
}

.character-planner__choice-label {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.character-planner__choice-value {
	flex: none;
	font-family: ui-monospace, monospace;
	color: var(--ak-text-muted);
}

.character-planner__choice-track {
	width: 100%;
	height: 0.375rem;
	background-color: var(--ak-surface-1);
	border-radius: 9999px;
	overflow: hidden;
}

.character-planner__choice-fill {
	height: 100%;
	background: linear-gradient(90deg, var(--ak-accent, #8b5cf6), var(--ak-text-muted));
	border-radius: 9999px;
}

.character-work__list {
	display: flex;
	flex-direction: column;
	gap: 0.5rem;
}

.character-work__item {
	display: flex;
	align-items: center;
	gap: 0.5rem;
	padding: 0.375rem 0.5rem;
	border: 1px solid color-mix(in srgb, var(--ak-text-muted) 18%, transparent);
	border-radius: 0.5rem;
	background-color: color-mix(in srgb, var(--ak-surface-1) 72%, transparent);
}

.character-work__target-control {
	transform: scale(0.88);
	transform-origin: left center;
}

.character-work__content {
	min-width: 0;
	flex: 1;
	display: flex;
	flex-direction: column;
	gap: 0.15rem;
}

.character-work__item--selected {
	border-color: color-mix(in srgb, var(--ak-accent, #8b5cf6) 50%, transparent);
	background-color: color-mix(in srgb, var(--ak-accent, #8b5cf6) 10%, transparent);
}

.character-work__header {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 0.75rem;
	font-size: 0.75rem;
}

.character-work__type {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.character-work__score {
	flex: none;
	font-family: ui-monospace, monospace;
	color: var(--ak-text-muted);
}

.character-work__meta {
	font-size: 0.6875rem;
	line-height: 1.35;
	color: var(--ak-text-muted);
}

.character-planner__mono {
	font-family: ui-monospace, monospace;
	font-size: 0.75rem;
	line-height: 1.35;
	white-space: pre-wrap;
	word-break: break-word;
	color: var(--ak-text-muted);
	margin: 0;
}

.character-linked-object {
	display: flex;
	align-items: center;
	gap: 0.5rem;
}

.character-action-objects {
	display: flex;
	flex-wrap: wrap;
	gap: 0.5rem;
}

.character-action-object {
	display: inline-flex;
	align-items: center;
	gap: 0.35rem;
}

.character-action-object__role {
	display: inline-flex;
	align-items: center;
	color: var(--ak-text-muted);
}

.character-action-object__detail {
	font-size: 0.72rem;
	color: var(--ak-text-muted);
}
`

interface CharacterPropertiesProps {
	character: Character
}

const activityBadgeColors: Record<Ssh.ActivityType, AnarkaiBadgeTone> = {
	walk: 'yellow',
	work: 'red',
	eat: 'green',
	sleep: 'purple',
	rest: 'indigo',
	convey: 'blue',
	idle: 'gray',
}

const plannerChoiceLimit = 6
const rankedWorkLimit = 6

function formatPlannerUtility(value: number): string {
	return value.toFixed(2)
}

function utilityBarPercent(value: number): number {
	return Math.max(0, Math.min(100, value))
}

function plannerKindLabel(kind: NextActivityKind): string {
	return T.character.plannerKinds[kind] ?? kind
}

function workKindLabel(kind: JobType): string {
	return T.character.plannerWorkKinds[kind] ?? kind
}

function isTranslationNode(node: unknown): node is Record<string, unknown> {
	return (typeof node === 'object' || typeof node === 'function') && node !== null
}

function translationAt(path: string): unknown {
	return path.split('.').reduce<unknown>((node, part) => {
		if (!isTranslationNode(node)) return undefined
		return (node as Record<string, unknown>)[part]
	}, T)
}

function actionLabel(key: TextKey, fallback: string): string {
	const translated = translationAt(`action.${key.key}`)
	if (translated === undefined || translated === null) return fallback
	const label = String(translated)
	return label && label !== key.key && label !== `action.${key.key}` ? label : fallback
}

interface CharacterActionLabelProps {
	item: {
		key: TextKey
		fallback: string
		last: boolean
	}
}

const CharacterActionLabel = (props: CharacterActionLabelProps) => (
	<fragment>
		{actionLabel(props.item.key, props.item.fallback)}
		<span if={!props.item.last}> / </span>
	</fragment>
)

const actionObjectRoleIcon: Record<StepActionObjectRole, string> = {
	target: tablerOutlineMapPin,
	blocker: tablerOutlineHandStop,
	goal: tablerOutlineBriefcase,
	provider: tablerOutlineArrowUpRight,
	demander: tablerOutlineArrowDownRight,
	source: tablerOutlineBasket,
	destination: tablerOutlineFlag,
}

function actionObjectRoleHint(role: StepActionObjectRole): string {
	return (
		(T.character as { actionObjectsRoles?: Record<string, string> })?.actionObjectsRoles?.[
			`${role}Hint`
		] ?? role
	)
}

const ActionObjectChip = (props: { entry: ResolvedActionObject }) => (
	<span class="character-action-object" data-testid={`character-action-object-${props.entry.role}`}>
		<span
			class="character-action-object__role"
			title={actionObjectRoleHint(props.entry.role)}
			aria-label={actionObjectRoleHint(props.entry.role)}
		>
			{renderAnarkaiIcon(actionObjectRoleIcon[props.entry.role], { size: 16 })}
		</span>
		<LinkedEntityControl object={props.entry.object as never} />
		<InspectorObjectLink object={props.entry.object as never} />
		<span if={props.entry.detail} class="character-action-object__detail">
			{props.entry.detail}
		</span>
	</span>
)

const CharacterProperties = (props: CharacterPropertiesProps, scope: any) => {
	const computed = {
		get hasTriggerLevels() {
			return !!props.character?.triggerLevels
		},
		get step() {
			return props.character?.stepExecutor instanceof AEvolutionStep
				? props.character.stepExecutor
				: undefined
		},
		get goods() {
			return props.character?.carry?.stock ?? {}
		},
		get actions() {
			return Array.isArray(props.character?.actionDescription)
				? props.character.actionDescription
				: []
		},
		get actionKeys() {
			if (Array.isArray(props.character?.actionDescriptionKeys)) {
				return props.character.actionDescriptionKeys
			}
			return computed.actions.map((key) => ({ key }))
		},
		get actionItems() {
			return computed.actionKeys.map((key, index, keys) => ({
				key,
				fallback: computed.actions[index] ?? key.key,
				last: index === keys.length - 1,
			}))
		},
		get stepEvolution() {
			return computed.step && !(computed.step instanceof ALerpStep)
				? Math.max(0, Math.min(1, computed.step.evolution))
				: 0
		},
		get plannerSnapshot(): PlannerFindActionSnapshot | undefined {
			workPlanningPresentationRevision()
			return props.character?.lastPlannerSnapshot
		},
		get workPlannerSnapshot(): RankedWorkPlannerSnapshot | undefined {
			workPlanningPresentationRevision()
			return props.character?.workPlannerSnapshot ?? props.character?.lastWorkPlannerSnapshot
		},
		get plannerChoices() {
			const snap = computed.plannerSnapshot
			if (!snap) return []
			return [...snap.ranked]
				.sort((a, b) => b.utility - a.utility)
				.slice(0, plannerChoiceLimit)
				.map((choice) => ({
					kind: choice.kind,
					label: plannerKindLabel(choice.kind),
					utility: choice.utility,
					utilityText: formatPlannerUtility(choice.utility),
					barPercent: utilityBarPercent(choice.utility),
				}))
		},
		get plannerOutcomeText() {
			const snap = computed.plannerSnapshot
			if (!snap) return ''
			const { kind, source } = snap.outcome
			return `${source} → ${plannerKindLabel(kind)}`
		},
		get workChoices() {
			const snap = computed.workPlannerSnapshot
			if (!snap) return []
			return snap.ranked.slice(0, rankedWorkLimit).map((candidate) => ({
				...candidate,
				jobLabel: workKindLabel(candidate.jobKind),
				scoreText: formatPlannerUtility(candidate.score),
				metaText: [
					`${T.character.plannerWorkUrgency} ${formatPlannerUtility(candidate.urgency)}`,
					`${T.character.plannerWorkPath} ${candidate.pathLength}`,
				]
					.filter(Boolean)
					.join(' · '),
			}))
		},
		get operatedVehicle() {
			return props.character?.operates
		},
		get actionObjects(): ResolvedActionObject[] {
			// Touch reactive queue state so the chip list re-renders as the
			// queue evolves: blocker identity, queue length, pass flag, and
			// the game clock (fallback for plain-array push/splice).
			const step = props.character?.stepExecutor
			if (step instanceof QueueStep) {
				void step.blocker
				void step.queuePosition
				void step.passed
			}
			void props.character?.game?.clock?.virtualTime
			return resolveActionObjects(props.character)
		},
	}

	effect`character-properties:title`(() => {
		scope.setTitle?.(props.character?.title ?? props.character?.name ?? 'Object')
	})

	const resolveWorkTarget = (choice: { targetCoord: { q: number; r: number } }) =>
		props.character?.game?.hex?.getTile(choice.targetCoord)

	return (
		<>
			<div if={props.character} class="character-properties">
				<InspectorSection if={computed.hasTriggerLevels} class="character-properties__stats">
					<div class="character-properties__stats-grid">
						<StatProgressBar
							value={props.character?.hunger ?? 0}
							levels={props.character?.triggerLevels?.hunger}
							label={T.character.hunger}
						/>
						<StatProgressBar
							value={props.character?.tiredness ?? 0}
							levels={props.character?.triggerLevels?.tiredness}
							label={T.character.tiredness}
						/>
						<StatProgressBar
							value={props.character?.fatigue ?? 0}
							levels={props.character?.triggerLevels?.fatigue}
							label={T.character.fatigue}
						/>
					</div>
				</InspectorSection>
				<PropertyGrid>
					<PropertyGridRow label={T.goods}>
						<GoodsList
							goods={Object.keys(computed.goods) as GoodType[]}
							game={props.character?.game}
							getBadgeProps={(g) => ({ qty: computed.goods[g] })}
						/>
					</PropertyGridRow>
					<PropertyGridRow if={computed.operatedVehicle} label={T.character.operates}>
						<div class="character-linked-object">
							<LinkedEntityControl object={computed.operatedVehicle!} />
							<InspectorObjectLink object={computed.operatedVehicle!} />
						</div>
					</PropertyGridRow>
					<PropertyGridRow label={T.character.currentActivity}>
						<div class="character-activity">
							<Badge
								tone={activityBadgeColors[props.character?.stepExecutor?.type ?? 'idle'] ?? 'gray'}
							>
								{props.character?.stepExecutor?.description
									? T.step[props.character.stepExecutor.description]
									: T.step.idle}
							</Badge>
							<div if={computed.stepEvolution > 0} class="character-activity__progress">
								<div
									class="character-activity__progress-fill"
									style={`width: ${Math.floor(computed.stepEvolution * 100)}%`}
								/>
							</div>
						</div>
					</PropertyGridRow>
					<PropertyGridRow
						if={computed.actionObjects.length > 0}
						label={T.character.actionObjects}
					>
						<div class="character-action-objects">
							<for each={computed.actionObjects}>
								{(entry) => <ActionObjectChip entry={entry} />}
							</for>
						</div>
					</PropertyGridRow>
					<PropertyGridRow>
						<Panel class="character-actions" if={computed.actionItems.length > 0}>
							<span class="character-actions__path" data-testid="character-action-path">
								<for each={computed.actionItems}>
									{(item) => <CharacterActionLabel item={item} />}
								</for>
							</span>
						</Panel>
						<Panel else class="character-actions__empty">
							{T.character.noActivity}
						</Panel>
					</PropertyGridRow>
				</PropertyGrid>
				<InspectorSection class="character-properties__stats">
					<PropertyGrid>
						<PropertyGridRow label={T.character.plannerSection}>
							<span class="character-planner__mono">
								{T.character.plannerKeepWorking}: {String(props.character?.keepWorking ?? false)}
							</span>
						</PropertyGridRow>
						<PropertyGridRow label={T.character.plannerLastPick}>
							<span class="character-planner__mono">
								{String(props.character?.lastPickedActivityKind ?? '—')}
							</span>
						</PropertyGridRow>
						<PropertyGridRow label={T.character.plannerOutcome}>
							<span class="character-planner__mono">{computed.plannerOutcomeText || '—'}</span>
						</PropertyGridRow>
						<PropertyGridRow label={T.character.plannerRanked}>
							<div if={computed.plannerChoices.length > 0} class="character-planner__choices">
								<for each={computed.plannerChoices}>
									{(choice) => (
										<div class="character-planner__choice" data-testid="character-planner-choice">
											<div class="character-planner__choice-header">
												<span class="character-planner__choice-label">{choice.label}</span>
												<span class="character-planner__choice-value">{choice.utilityText}</span>
											</div>
											<div class="character-planner__choice-track">
												<div
													class="character-planner__choice-fill"
													style={`width: ${choice.barPercent}%`}
												/>
											</div>
										</div>
									)}
								</for>
							</div>
							<span else class="character-planner__mono">
								—
							</span>
						</PropertyGridRow>
						<PropertyGridRow
							if={computed.workChoices.length > 0}
							label={T.character.plannerRankedWork}
						>
							<div class="character-work__list">
								<for each={computed.workChoices}>
									{(choice) => (
										<div
											class={[
												'character-work__item',
												choice.selected && 'character-work__item--selected',
											]}
											data-testid="character-ranked-work"
											data-selected={choice.selected ? 'true' : 'false'}
										>
											<LinkedEntityControl
												if={resolveWorkTarget(choice)}
												object={resolveWorkTarget(choice)!}
												class="character-work__target-control"
											/>
											<InspectorObjectLink
												if={resolveWorkTarget(choice)}
												object={resolveWorkTarget(choice)!}
												label={choice.jobLabel}
												class="character-work__target-link"
											/>
											<div class="character-work__content">
												<div class="character-work__header">
													<span class="character-work__type">{choice.jobLabel}</span>
													<span class="character-work__score">{choice.scoreText}</span>
												</div>
												<div if={!resolveWorkTarget(choice)} class="character-work__meta">
													{choice.targetLabel}
												</div>
												<div class="character-work__meta">{choice.metaText}</div>
											</div>
										</div>
									)}
								</for>
							</div>
						</PropertyGridRow>
					</PropertyGrid>
				</InspectorSection>
			</div>
			<div else />
		</>
	)
}

export default CharacterProperties
