/**
 * 任务列表和任务卡片（对应 ui/components/task_widget.py）。
 * 卡片的状态在 TaskList 状态仓里，这里只负责画。
 * 源项目里写死英文的文字（Retry、Regenerate New Image）照旧保持英文。
 */
import { useEffect, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Tooltip,
} from "@fluentui/react-components";
import { ArrowSync20Regular, Copy20Regular } from "@fluentui/react-icons";
import { useTaskCards } from "../hooks/useTaskList";
import { useTr } from "../hooks/useLanguage";
import { platform } from "../platform";
import { runAsync } from "../platform/async";
import { MediaThumb } from "./MediaThumb";
import { notice } from "./Notice";
import { openPreview, openPreviewGallery } from "../state/preview";
import { MODERATION_FAILURE_REASONS, taskStatusText, type TaskCard, type TaskList as TaskListModel } from "../state/taskList";
import "./TaskList.css";

interface TaskListViewProps {
  list: TaskListModel;
  /** 重新生成要按页面此刻的自动重试开关建新卡片，所以交回给页面处理。 */
  onRegenerate(card: TaskCard): void;
  className?: string;
}

function formatCardErrorText(
  card: TaskCard,
  translate: (key: string, kwargs?: Record<string, unknown>) => string,
): string {
  const lines = [
    `Task #${card.index} (${card.spec.model})`,
    ...(card.taskId ? [`Task ID: ${card.taskId}`] : []),
    ...(card.failureReason ? [`Failure Reason: ${card.failureReason}`] : []),
    ...(card.delivery ? [`Delivery: ${card.delivery}`] : []),
    `Error: ${card.error ?? ""}`,
    ...(card.delivery === "unknown" ? [`Note: ${translate("task.delivery_unknown")}`] : []),
  ];
  return lines.join("\n");
}

export function TaskListView({ list, onRegenerate, className }: TaskListViewProps) {
  const t = useTr();
  const cards = useTaskCards(list);
  const [inspectCard, setInspectCard] = useState<TaskCard | null>(null);

  const copyCardError = async (card: TaskCard) => {
    const text = formatCardErrorText(card, t);
    try {
      await navigator.clipboard.writeText(text);
      notice("success", t("common.success"), t("task.error_copied"));
    } catch {
      notice("info", t("common.info"), text);
    }
  };

  return (
    <>
      <div className={className ? `task-list ${className}` : "task-list"} role="list">
        {cards.map((card) => (
          <TaskCardView
            key={card.index}
            card={card}
            onRetry={() => list.retry(card.index)}
            onRegenerate={() => onRegenerate(card)}
            onInspectError={() => setInspectCard(card)}
            onCopyError={() => runAsync(copyCardError(card))}
          />
        ))}
      </div>
      <Dialog
        open={inspectCard !== null}
        onOpenChange={(_event, data) => {
          if (!data.open) setInspectCard(null);
        }}
      >
        <DialogSurface className="task-error-dialog">
          <DialogBody>
            <DialogTitle>{t("task.error_dialog_title")}</DialogTitle>
            {inspectCard ? (
              <DialogContent className="task-error-dialog__content">
                <div className="task-error-dialog__meta">
                  <span>{`#${inspectCard.index} · ${inspectCard.spec.model}`}</span>
                  {inspectCard.taskId ? <span className="task-error-dialog__mono">{inspectCard.taskId}</span> : null}
                </div>
                {inspectCard.failureReason ? (
                  <div className="task-error-dialog__reason">{inspectCard.failureReason}</div>
                ) : null}
                <pre className="task-error-dialog__message">{inspectCard.error ?? ""}</pre>
                {inspectCard.delivery === "unknown" ? (
                  <p className="task-error-dialog__note">{t("task.delivery_unknown")}</p>
                ) : null}
                <div className="task-error-dialog__prompt">{inspectCard.prompt}</div>
              </DialogContent>
            ) : null}
            <DialogActions>
              {inspectCard ? (
                <Button
                  appearance="secondary"
                  icon={<Copy20Regular />}
                  onClick={() => runAsync(copyCardError(inspectCard))}
                >
                  {t("task.copy_error")}
                </Button>
              ) : null}
              <Button appearance="primary" onClick={() => setInspectCard(null)}>
                {t("history.close")}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}

const RING_SIZE = 50;
const RING_STROKE = 4;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 进度环：一圈强调色的弧，中间是百分比。 */
function ProgressRing({ value, label }: { value: number; label: string }) {
  const percent = Math.max(0, Math.min(100, Math.round(value || 0)));
  return (
    <svg
      className="task-card__ring"
      width={RING_SIZE}
      height={RING_SIZE}
      viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
      role="img"
      aria-label={label}
    >
      <circle className="task-card__ring-track" cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_RADIUS} />
      <circle
        className="task-card__ring-value"
        cx={RING_SIZE / 2}
        cy={RING_SIZE / 2}
        r={RING_RADIUS}
        strokeDasharray={`${(percent / 100) * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
        transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
      />
      <text className="task-card__ring-text" x={RING_SIZE / 2} y={RING_SIZE / 2} textAnchor="middle" dominantBaseline="central">
        {percent}%
      </text>
    </svg>
  );
}

/** 成功后的结果按钮：图像/动图/视频/音频统一渲染缩略图；多文件时右下角带白底小圈角标，点击打开多文件画廊灯箱。 */
function ResultButton({ card, onRegenerate }: { card: TaskCard; onRegenerate: () => void }) {
  // Tauri 里本地文件要先放行才读得到，放行之后再画缩略图
  const [ready, setReady] = useState(!platform.isTauri);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const paths = card.resultPaths.length > 0 ? card.resultPaths : card.resultPath ? [card.resultPath] : [];
  const path = paths[0] ?? null;
  const pathsKey = paths.join("\n");

  useEffect(() => {
    if (!platform.isTauri || paths.length === 0) {
      setReady(true);
      return;
    }
    let cancelled = false;
    const settle = () => {
      if (!cancelled) setReady(true);
    };
    runAsync(platform.media.allow(paths).then(settle, settle));
    return () => {
      cancelled = true;
    };
  }, [pathsKey]);

  // 点到别处或者按 Esc 就收起右键菜单
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);

  const openResult = () => {
    if (paths.length > 1) {
      openPreviewGallery(paths, 0);
    } else if (path) {
      openPreview(path);
    }
  };
  const openMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY });
  };

  return (
    <div className="task-card__result-wrap">
      <button
        type="button"
        className="task-card__result"
        aria-label={card.mediaType === "video" ? "Play video" : "Open result"}
        title={paths.length > 1 ? `${paths.length} files` : undefined}
        onClick={openResult}
        onContextMenu={openMenu}
      >
        {ready && path ? (
          <MediaThumb
            path={path}
            className="task-card__thumbnail"
            alt={card.mediaType === "video" ? "Play video" : "Open result"}
          />
        ) : null}
        {paths.length > 1 ? (
          <span className="task-card__count-badge" aria-hidden="true">
            {paths.length}
          </span>
        ) : null}
      </button>
      {menu ? (
        <div className="task-card__menu" role="menu" style={{ left: menu.x, top: menu.y } as CSSProperties}>
          <button
            type="button"
            role="menuitem"
            className="task-card__menu-item"
            onClick={() => {
              setMenu(null);
              onRegenerate();
            }}
          >
            Regenerate New Image
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface TaskCardViewProps {
  card: TaskCard;
  onRetry(): void;
  onRegenerate(): void;
  onInspectError(): void;
  onCopyError(): void;
}

function TaskCardView({ card, onRetry, onRegenerate, onInspectError, onCopyError }: TaskCardViewProps) {
  const t = useTr();
  const [failMenu, setFailMenu] = useState<{ x: number; y: number } | null>(null);
  const tone = card.status === "succeeded" ? "success" : card.status === "failed" ? "failed" : "normal";
  const isViolation =
    card.status === "failed" && card.failureReason !== null && MODERATION_FAILURE_REASONS.has(card.failureReason);
  const tagKind =
    card.status === "succeeded"
      ? "succeeded"
      : isViolation
        ? "violation"
        : card.status === "failed"
          ? "failed"
          : "running";
  const statusText = taskStatusText(card, t);
  const lineText =
    card.status === "failed" && card.delivery === "unknown"
      ? `${statusText} — ${t("task.delivery_unknown")}`
      : statusText;
  const reason = card.error ?? "";

  useEffect(() => {
    if (!failMenu) return;
    const close = () => setFailMenu(null);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [failMenu]);

  return (
    <div
      className={`task-card task-card--${tone}`}
      role="listitem"
      title={card.prompt}
      onContextMenu={(event) => {
        if (card.status !== "failed") return;
        event.preventDefault();
        setFailMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <span className="task-card__index">#{card.index}</span>
      <div className="task-card__stack">
        {card.status === "succeeded" ? (
          <ResultButton card={card} onRegenerate={onRegenerate} />
        ) : card.status === "failed" ? (
          <Tooltip content={`Failed: ${reason}. Click to retry.`} relationship="label">
            <Button
              appearance="transparent"
              className="task-card__stack-button"
              icon={<ArrowSync20Regular className="task-card__retry-icon" />}
              aria-label="Retry"
              onClick={onRetry}
            />
          </Tooltip>
        ) : (
          <ProgressRing value={card.progress ?? 0} label={`Status: ${statusText}`} />
        )}
      </div>
      <div className="task-card__body">
        <span className={`task-card__tag task-card__tag--${tagKind}`}>{t(`task.tag.${tagKind}`)}</span>
        {card.status === "failed" ? (
          <button
            type="button"
            className="task-card__status task-card__status--failed"
            title={card.taskId ? `Task ${card.taskId} — ${lineText}` : lineText}
            onClick={onInspectError}
          >
            {lineText}
          </button>
        ) : (
          <span
            className="task-card__status"
            title={card.taskId ? `Task ${card.taskId} — ${lineText}` : lineText}
          >
            {lineText}
          </span>
        )}
      </div>
      {failMenu ? (
        <div
          className="task-card__menu"
          role="menu"
          style={{ left: failMenu.x, top: failMenu.y } as CSSProperties}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="task-card__menu-item"
            onClick={() => {
              setFailMenu(null);
              onInspectError();
            }}
          >
            {t("task.view_error_details")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="task-card__menu-item"
            onClick={() => {
              setFailMenu(null);
              onCopyError();
            }}
          >
            {t("task.copy_error")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="task-card__menu-item"
            onClick={() => {
              setFailMenu(null);
              onRetry();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}
