/**
 * 姿势指派对话框（姿势工坊内的统一入口）：
 * 提取页「应用到 3D 姿势」与原地提取检测到多人时都走这里：
 * 带编号的骨架预览 + 逐人目标下拉（现有人偶 / 新建人偶 / 不应用）+ 三个预设。
 * 确认后交出 PoseAssignPlan，由 PoseEngine.applyExtractedPoses 执行。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
} from "@fluentui/react-components";
import type { DetectedPerson2D } from "../core/extractTypes";
import { DEFAULT_OPENPOSE_RENDER_OPTIONS } from "../core/extractTypes";
import {
  MAX_POSE_CHARACTERS,
  autoAssignCharacterColor,
  defaultCharacterLabel,
  nextAvailableCharacterLabel,
} from "../core/posePalettes";
import {
  applyAssignPreset,
  buildAssignPlan,
  initialAssignTargets,
  presetResetsCharacters,
  type PoseAssignPlan,
  type PoseAssignPreset,
  type PoseAssignTarget,
} from "../core/poseAssign";
import { useTr } from "../hooks/useLanguage";
import { platform } from "../platform";
import type { ExtractToPosePayload } from "../state/poseTransfer";
import { FluentSelect } from "../components/FluentSelect";
import { renderOpenPoseCanvas } from "./extractRender";
import "./PoseAssignDialog.css";

const PREVIEW_OPTIONS = { ...DEFAULT_OPENPOSE_RENDER_OPTIONS, scoreThreshold: 0.3, overlaySource: true };
const NO_PEOPLE: readonly DetectedPerson2D[] = [];

export interface PoseAssignDialogProps {
  /** 非空时打开。换一份 payload 时请配合 key 重挂载，各行目标才会在挂载时按新数据初始化。 */
  payload: ExtractToPosePayload | null;
  /** 现有人偶，用于目标下拉与色点。 */
  characters: ReadonlyArray<{ label: string; colorHex: string }>;
  onConfirm(plan: PoseAssignPlan): void;
  onClose(): void;
}

export function PoseAssignDialog({ payload, characters, onConfirm, onClose }: PoseAssignDialogProps) {
  const t = useTr();
  const people = payload?.people ?? NO_PEOPLE;
  // 各行目标在挂载时一次定型（沿用提取页勾选，否则依次套用），打开的第一帧就是正确值
  const [targets, setTargets] = useState<PoseAssignTarget[]>(() =>
    payload ? initialAssignTargets(payload.people.length, payload.targets) : [],
  );
  const [resetAll, setResetAll] = useState(false);
  // 默认按片中站位排布人偶；没有原图尺寸就无从换算
  const canLayout = Boolean(payload && payload.width !== undefined && payload.height !== undefined);
  const [layout, setLayout] = useState(true);
  // 「清空后按图重建」不可撤销：应用按钮第一次点击只上膛，第二次才执行
  const [armed, setArmed] = useState(false);
  const [emptyHint, setEmptyHint] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // 带编号的骨架预览：先画纯骨架，原图加载完成后再压在原图上
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!payload || !canvas) return;
    let cancelled = false;
    const draw = (sourceImage: HTMLImageElement | null) => {
      if (cancelled || payload.width === undefined || payload.height === undefined) return;
      renderOpenPoseCanvas(canvas, payload.width, payload.height, payload.people, PREVIEW_OPTIONS, sourceImage, true);
    };
    draw(null);
    if (!payload.sourceImagePath) return;
    const sourceImage = new Image();
    sourceImage.crossOrigin = "anonymous";
    sourceImage.src = platform.media.url(payload.sourceImagePath);
    sourceImage.onload = () => draw(sourceImage);
    return () => {
      cancelled = true;
    };
  }, [payload]);

  const canAddCharacter = characters.length < MAX_POSE_CHARACTERS;
  // 为超出当前人偶数量的索引（以及重建模式下的全新 A/B/C… 序列）补齐展示项，避免下拉框回落成裸数字
  const slotCharacters = useMemo(() => {
    const maxNumericTarget = targets.reduce<number>(
      (max, target) => (typeof target === "number" && target >= 0 ? Math.max(max, Math.trunc(target)) : max),
      -1,
    );
    const neededCount = Math.min(
      MAX_POSE_CHARACTERS,
      resetAll ? Math.max(1, maxNumericTarget + 1) : Math.max(characters.length, maxNumericTarget + 1),
    );
    if (resetAll) {
      const fresh: Array<{ label: string; colorHex: string }> = [];
      const usedHexes: string[] = [];
      for (let i = 0; i < neededCount; i += 1) {
        const color = autoAssignCharacterColor(usedHexes, i);
        usedHexes.push(color.hex);
        fresh.push({ label: defaultCharacterLabel(i), colorHex: color.hex });
      }
      return fresh;
    }
    const extended = characters.map((char) => ({ label: char.label, colorHex: char.colorHex }));
    const usedLabels = extended.map((char) => char.label);
    const usedHexes = extended.map((char) => char.colorHex);
    while (extended.length < neededCount) {
      const label = nextAvailableCharacterLabel(usedLabels);
      const color = autoAssignCharacterColor(usedHexes, extended.length);
      usedLabels.push(label);
      usedHexes.push(color.hex);
      extended.push({ label, colorHex: color.hex });
    }
    return extended;
  }, [characters, resetAll, targets]);

  const targetOptions = useMemo(
    () => [
      ...slotCharacters.map((char, idx) => ({
        value: String(idx),
        label: t("pose.assign.target_char", { name: char.label }),
      })),
      ...(canAddCharacter ? [{ value: "new", label: t("pose.assign.target_new") }] : []),
      { value: "skip", label: t("pose.assign.target_skip") },
    ],
    [canAddCharacter, slotCharacters, t],
  );

  const updateTarget = (index: number, value: string) => {
    const next: PoseAssignTarget = value === "new" || value === "skip" ? value : Number(value);
    setTargets((current) => current.map((target, idx) => (idx === index ? next : target)));
    setArmed(false);
    setEmptyHint(false);
  };

  const choosePreset = (preset: PoseAssignPreset) => {
    setTargets(applyAssignPreset(preset, people.length, characters.length));
    setResetAll(presetResetsCharacters(preset));
    setArmed(false);
    setEmptyHint(false);
  };

  const submit = () => {
    const plan = buildAssignPlan(targets, resetAll, layout && canLayout);
    if (!plan.targets.some((target) => target !== "skip")) {
      setEmptyHint(true);
      return;
    }
    if (resetAll && !armed) {
      setArmed(true);
      return;
    }
    onConfirm(plan);
  };

  const appliedCount = targets.filter((target) => target !== "skip").length;
  const overflowCount = Math.max(0, people.length - MAX_POSE_CHARACTERS);

  return (
    <Dialog
      open={payload !== null}
      onOpenChange={(_event, data) => {
        if (!data.open) onClose();
      }}
    >
      <DialogSurface className="pose-assign__surface">
        <DialogBody>
          <DialogTitle>{t("pose.assign.title")}</DialogTitle>
          <DialogContent className="pose-assign">
            <p className="pose-assign__summary">{t("pose.assign.summary", { count: people.length })}</p>
            <div className="pose-assign__preview-wrap">
              <canvas ref={canvasRef} className="pose-assign__preview" />
            </div>
            <div className="pose-assign__rows">
              {people.map((person, idx) => {
                const target = targets[idx];
                const pickedHex = typeof target === "number" ? slotCharacters[target]?.colorHex : undefined;
                return (
                  <div key={idx} className="pose-assign__row">
                    <span className="pose-assign__badge">{`#${idx + 1}`}</span>
                    <span className="pose-assign__score">{person.score.toFixed(2)}</span>
                    <span
                      className="pose-assign__dot"
                      style={pickedHex ? { background: pickedHex } : undefined}
                    />
                    <FluentSelect
                      className="pose-assign__select"
                      size="small"
                      value={String(target ?? "skip")}
                      options={targetOptions}
                      ariaLabel={t("pose.assign.target")}
                      onChange={(value) => updateTarget(idx, value)}
                    />
                  </div>
                );
              })}
            </div>
            <div className="pose-assign__presets">
              <span className="pose-assign__preset-label">{t("pose.assign.preset")}</span>
              <Button size="small" onClick={() => choosePreset("sequential")}>
                {t("pose.assign.preset_sequential")}
              </Button>
              <Button size="small" disabled={!canAddCharacter} onClick={() => choosePreset("allNew")}>
                {t("pose.assign.preset_all_new")}
              </Button>
              <Button size="small" onClick={() => choosePreset("rebuild")}>
                {t("pose.assign.preset_rebuild")}
              </Button>
              <Checkbox
                className="pose-assign__layout"
                label={t("pose.assign.layout")}
                checked={layout && canLayout}
                disabled={!canLayout}
                onChange={(_event, data) => setLayout(data.checked === true)}
              />
            </div>
            {resetAll ? (
              <p className="pose-assign__warn">{t("pose.assign.rebuild_warn", { count: characters.length })}</p>
            ) : null}
            {overflowCount > 0 ? (
              <p className="pose-assign__hint">
                {t("pose.assign.overflow", { max: MAX_POSE_CHARACTERS, count: overflowCount })}
              </p>
            ) : null}
            {emptyHint ? <p className="pose-assign__warn">{t("pose.assign.none")}</p> : null}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button appearance="primary" onClick={submit}>
              {resetAll && !armed
                ? t("pose.assign.confirm_rebuild")
                : t("pose.assign.apply", { count: appliedCount })}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
