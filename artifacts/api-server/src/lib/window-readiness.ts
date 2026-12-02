import type { OrderWindowDocument } from "./mongo";

type WindowReadinessState = Pick<
  OrderWindowDocument,
  | "frameStatus"
  | "shutterStatus"
  | "glassStatus"
  | "glassShutterCount"
  | "meshShutterCount"
  | "pieces"
>;

export function hasApplicableShutters(window: Pick<
  WindowReadinessState,
  "glassShutterCount" | "meshShutterCount" | "pieces"
>): boolean {
  return (window.glassShutterCount ?? 0) > 0
    || (window.meshShutterCount ?? 0) > 0
    || Boolean(window.pieces?.some((piece) => piece.kind !== "frame"));
}

export function isWindowReadyForProduction(window: WindowReadinessState): boolean {
  return window.frameStatus === "ready"
    && (!hasApplicableShutters(window) || window.shutterStatus === "ready")
    && window.glassStatus === "received";
}
