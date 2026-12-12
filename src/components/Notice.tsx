import { useEffect, type ReactNode } from "react";
import { Toast, ToastBody, ToastTitle, Toaster, useToastController } from "@fluentui/react-components";

export type NoticeIntent = "info" | "success" | "warning" | "error";

const TOASTER_ID = "app-notices";

// Toaster 只能用 hook 派发，这里存下派发函数，让页面里的事件处理函数随时能调用。
let dispatch: ((content: ReactNode, options?: { intent: NoticeIntent }) => void) | null = null;

/**
 * 右上角的轻提示，对应源项目的 InfoBar。
 * title 必给，message 是可选的说明行。
 */
export function notice(intent: NoticeIntent, title: string, message?: string): void {
  dispatch?.(
    <Toast>
      <ToastTitle>{title}</ToastTitle>
      {message ? <ToastBody>{message}</ToastBody> : null}
    </Toast>,
    { intent },
  );
}

/** 挂在 FluentProvider 里面，全应用放一个。 */
export function NoticeHost() {
  const { dispatchToast } = useToastController(TOASTER_ID);
  useEffect(() => {
    dispatch = dispatchToast;
    return () => {
      dispatch = null;
    };
  }, [dispatchToast]);
  return <Toaster toasterId={TOASTER_ID} position="top-end" />;
}

/**
 * 姿势提取结果带检测器异常标记时的统一提示：输出为常数用警告，整图兜底用提醒；
 * 整图兜底后仍然一个人都没有时只说没检测到人物。提取页与姿势工坊的原地提取共用，保证两条路径给同一个说法。
 */
export function noticeDetectorIssue(
  result: {
    detectorFallback?: boolean | null;
    detectorDegenerate?: boolean | null;
    people?: readonly unknown[];
  },
  t: (key: string) => string,
): void {
  if (result.detectorDegenerate === true) {
    notice("warning", t("common.warning"), t("extract.detector_degenerate"));
    return;
  }
  if (result.detectorFallback === true) {
    notice("info", t("common.info"), t((result.people?.length ?? 0) === 0 ? "extract.detector_none" : "extract.detector_fallback"));
  }
}
