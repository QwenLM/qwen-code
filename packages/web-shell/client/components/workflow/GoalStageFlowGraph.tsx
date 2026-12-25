import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CircleIcon,
  FileTextIcon,
  Loader2Icon,
} from 'lucide-react';
import type { TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { layerPlanTodos } from '../messages/PlanExecutionView';
import {
  matchStageArtifacts,
  type GoalStageDetail,
} from './goal-stages-adapter';
import type { SessionWorkflowProjection } from './session-workflow-model';
import styles from './GoalStageFlowGraph.module.css';

export type GoalStageFlowTone =
  | 'completed'
  | 'running'
  | 'attention'
  | 'pending';
type GoalStageEdgeTone = 'completed' | 'active' | 'attention' | 'pending';

interface MeasuredEdge {
  id: string;
  from: string;
  to: string;
  tone: GoalStageEdgeTone;
  x1: number;
  y1: number;
  d: string;
}

interface MeasuredGraphLayout {
  width: number;
  height: number;
  edges: MeasuredEdge[];
}

const EMPTY_LAYOUT: MeasuredGraphLayout = {
  width: 0,
  height: 0,
  edges: [],
};

export interface GoalStageFlowGraphProps {
  todos: readonly TodoItem[];
  projection: SessionWorkflowProjection;
  stageDetails?: ReadonlyMap<string, GoalStageDetail>;
  artifacts?: readonly DaemonSessionArtifact[];
  selectedTodoId?: string;
  onSelectStage?: (todoId: string) => void;
  variant?: 'compact' | 'inspector';
  /** Removes the outer card border/radius when embedded flush inside an inline card. */
  flush?: boolean;
}

function resolveStageTone(
  todo: TodoItem,
  projection: SessionWorkflowProjection,
  attentionIds: ReadonlySet<string>,
): GoalStageFlowTone {
  const status = projection.states.get(todo.id)?.status;
  if (attentionIds.has(todo.id) || status === 'paused') return 'attention';
  if (status === 'completed' || todo.status === 'completed') return 'completed';
  if (
    status === 'running' ||
    status === 'in_progress' ||
    todo.status === 'in_progress'
  ) {
    return 'running';
  }
  return 'pending';
}

function resolveEdgeTone(
  fromTone: GoalStageFlowTone,
  toTone: GoalStageFlowTone,
): GoalStageEdgeTone {
  if (toTone === 'attention') return 'attention';
  if (toTone === 'running' || fromTone === 'running') return 'active';
  if (fromTone === 'completed') return 'completed';
  return 'pending';
}

export function GoalStageFlowGraph({
  todos,
  projection,
  stageDetails,
  artifacts = [],
  selectedTodoId,
  onSelectStage,
  variant = 'inspector',
  flush = false,
}: GoalStageFlowGraphProps) {
  const { t } = useI18n();
  const markerPrefix = useId();
  const fieldRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [layout, setLayout] = useState<MeasuredGraphLayout>(EMPTY_LAYOUT);

  const layers = useMemo(() => layerPlanTodos(todos), [todos]);
  const attentionIds = useMemo(
    () => new Set(projection.attentionTodos.map((todo) => todo.id)),
    [projection.attentionTodos],
  );
  const indexById = useMemo(() => {
    const map = new Map<string, number>();
    todos.forEach((todo, index) => map.set(todo.id, index + 1));
    return map;
  }, [todos]);
  const toneById = useMemo(() => {
    const map = new Map<string, GoalStageFlowTone>();
    for (const todo of todos) {
      map.set(todo.id, resolveStageTone(todo, projection, attentionIds));
    }
    return map;
  }, [attentionIds, projection, todos]);

  const edgeDefs = useMemo(() => {
    const validIds = new Set(todos.map((todo) => todo.id));
    const edges: Array<{ from: string; to: string; tone: GoalStageEdgeTone }> =
      [];
    for (const todo of todos) {
      const seen = new Set<string>();
      for (const depId of todo.blockedBy ?? []) {
        if (depId === todo.id || !validIds.has(depId) || seen.has(depId)) {
          continue;
        }
        seen.add(depId);
        const fromTone = toneById.get(depId) ?? 'pending';
        const toTone = toneById.get(todo.id) ?? 'pending';
        edges.push({
          from: depId,
          to: todo.id,
          tone: resolveEdgeTone(fromTone, toTone),
        });
      }
    }
    return edges;
  }, [todos, toneById]);

  const artifactCountById = useMemo(() => {
    const map = new Map<string, number>();
    if (!stageDetails || artifacts.length === 0) return map;
    for (const todo of todos) {
      const detail = stageDetails.get(todo.id);
      if (detail?.artifactIds.length) {
        const count = matchStageArtifacts(detail.artifactIds, artifacts).length;
        if (count > 0) map.set(todo.id, count);
      }
    }
    return map;
  }, [artifacts, stageDetails, todos]);

  const measureEdges = useCallback(() => {
    const field = fieldRef.current;
    if (!field) return;
    const fieldRect = field.getBoundingClientRect();
    if (fieldRect.width === 0 || fieldRect.height === 0) {
      setLayout((prev) => (prev.edges.length === 0 ? prev : EMPTY_LAYOUT));
      return;
    }

    const measured: MeasuredEdge[] = [];
    for (const edge of edgeDefs) {
      const fromEl = nodeRefs.current.get(edge.from);
      const toEl = nodeRefs.current.get(edge.to);
      if (!fromEl || !toEl) continue;
      const fromRect = fromEl.getBoundingClientRect();
      const toRect = toEl.getBoundingClientRect();
      if (fromRect.width === 0 || toRect.width === 0) continue;

      const isRtlFlow = fromRect.left > toRect.left + toRect.width * 0.5;
      const x1 = isRtlFlow
        ? fromRect.left - fieldRect.left
        : fromRect.right - fieldRect.left;
      const y1 = fromRect.top - fieldRect.top + fromRect.height / 2;
      const x2 = isRtlFlow
        ? toRect.right - fieldRect.left + 4
        : toRect.left - fieldRect.left - 4;
      const y2 = toRect.top - fieldRect.top + toRect.height / 2;
      const dx = Math.max(24, Math.abs(x2 - x1));
      const cx1 = isRtlFlow ? x1 - dx * 0.5 : x1 + dx * 0.5;
      const cx2 = isRtlFlow ? x2 + dx * 0.5 : x2 - dx * 0.5;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${y1.toFixed(1)}, ${cx2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      measured.push({
        id: `${edge.from}->${edge.to}`,
        from: edge.from,
        to: edge.to,
        tone: edge.tone,
        x1,
        y1,
        d,
      });
    }

    setLayout({
      width: Math.ceil(fieldRect.width),
      height: Math.ceil(fieldRect.height),
      edges: measured,
    });
  }, [edgeDefs]);

  useLayoutEffect(() => {
    measureEdges();
    const field = fieldRef.current;
    if (!field || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureEdges());
    observer.observe(field);
    return () => observer.disconnect();
  }, [layers, measureEdges]);

  if (todos.length === 0) return null;

  const singleNode = todos.length === 1;
  const multiLayer = layers.length >= 2;
  const markerId = (tone: GoalStageEdgeTone) => `${markerPrefix}-${tone}`;

  return (
    <div
      className={styles.canvas}
      data-testid="goal-stage-flow-graph"
      data-variant={variant}
      data-single-node={singleNode || undefined}
      data-multi-layer={multiLayer || undefined}
      data-flush={flush || undefined}
    >
      <div className={styles.stageField} ref={fieldRef}>
        {layout.width > 0 && layout.height > 0 && layout.edges.length > 0 && (
          <svg
            className={styles.edgeLayer}
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden="true"
            data-testid="goal-stage-flow-edges"
          >
            <defs>
              {(
                [
                  ['completed', styles.markerCompleted],
                  ['active', styles.markerActive],
                  ['attention', styles.markerAttention],
                  ['pending', styles.markerPending],
                ] as const
              ).map(([tone, markerClass]) => (
                <marker
                  key={tone}
                  id={markerId(tone)}
                  viewBox="0 0 8 8"
                  refX="6"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.2 L 7 4 L 1 6.8 z" className={markerClass} />
                </marker>
              ))}
            </defs>
            {layout.edges.map((edge) => {
              const highlighted =
                hoveredNodeId === edge.from || hoveredNodeId === edge.to;
              const effectiveMarkerTone: GoalStageEdgeTone = highlighted
                ? edge.tone === 'attention'
                  ? 'attention'
                  : 'active'
                : edge.tone;
              return (
                <g key={edge.id}>
                  <path
                    className={styles.edgePath}
                    d={edge.d}
                    data-tone={edge.tone}
                    data-highlighted={highlighted || undefined}
                    markerEnd={`url(#${markerId(effectiveMarkerTone)})`}
                  />
                  <circle
                    className={styles.edgeAnchor}
                    cx={edge.x1}
                    cy={edge.y1}
                    r={3}
                    data-tone={edge.tone}
                    data-highlighted={highlighted || undefined}
                  />
                </g>
              );
            })}
          </svg>
        )}

        {layers.map((layer, layerIndex) => (
          <div className={styles.layer} key={`layer-${layerIndex}`}>
            {layer.map((todo) => {
              const tone = toneById.get(todo.id) ?? 'pending';
              const isSelected = selectedTodoId === todo.id;
              const stepNumber = indexById.get(todo.id) ?? 1;
              const formattedIndex = String(stepNumber).padStart(2, '0');
              const artifactCount = artifactCountById.get(todo.id) ?? 0;
              const detail = stageDetails?.get(todo.id);
              const state = projection.states.get(todo.id);
              const footerText =
                variant === 'inspector'
                  ? detail?.summary ||
                    detail?.description.trim() ||
                    (state ? t(`planExecution.status.${state.status}`) : '')
                  : undefined;

              return (
                <button
                  key={todo.id}
                  ref={(el) => {
                    if (el) nodeRefs.current.set(todo.id, el);
                    else nodeRefs.current.delete(todo.id);
                  }}
                  type="button"
                  className={styles.node}
                  data-plan-node-id={todo.id}
                  data-plan-interactive
                  data-status={tone}
                  data-selected={isSelected || undefined}
                  aria-pressed={isSelected}
                  title={todo.content}
                  onClick={() => onSelectStage?.(todo.id)}
                  onMouseEnter={() => setHoveredNodeId(todo.id)}
                  onMouseLeave={() =>
                    setHoveredNodeId((prev) => (prev === todo.id ? null : prev))
                  }
                >
                  <span className={styles.nodeHeader}>
                    <span className={styles.nodeHeaderLeft}>
                      {tone === 'completed' ? (
                        <CheckCircle2Icon
                          className={styles.statusIcon}
                          aria-hidden="true"
                        />
                      ) : tone === 'attention' ? (
                        <AlertCircleIcon
                          className={styles.statusIcon}
                          aria-hidden="true"
                        />
                      ) : tone === 'running' ? (
                        <Loader2Icon
                          className={`${styles.statusIcon} ${styles.statusIconSpin}`}
                          aria-hidden="true"
                        />
                      ) : (
                        <CircleIcon
                          className={styles.statusIcon}
                          aria-hidden="true"
                        />
                      )}
                      <span className={styles.nodeIndex}>{formattedIndex}</span>
                    </span>
                    {artifactCount > 0 && (
                      <span
                        className={styles.artifactPill}
                        data-testid={`goal-stage-node-artifacts-${todo.id}`}
                      >
                        <FileTextIcon aria-hidden="true" />
                        <span>{artifactCount}</span>
                      </span>
                    )}
                  </span>
                  <span className={styles.nodeTitle}>{todo.content}</span>
                  {footerText && (
                    <span className={styles.nodeFooter}>{footerText}</span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
