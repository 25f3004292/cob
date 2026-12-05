import React from "react";
import type { DesktopApi } from "../shared/types";

export function CompanionHideButton({
  companion,
}: {
  companion: DesktopApi["companion"];
}) {
  return (
    <button
      type="button"
      className="companion-hide"
      aria-label="Hide Pebble"
      title="Hide Pebble"
      onMouseEnter={() => void companion("pointer-on")}
      onMouseLeave={() => void companion("pointer-off")}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        void companion("hide");
      }}
    >
      <span aria-hidden="true">×</span>
    </button>
  );
}
