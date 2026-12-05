import { useEffect, useRef, useState } from "react";
import type { ExtendedAction as Action, AppState, CompanionMode } from "../shared/types";
import { IconHome, IconChats, IconTeams, IconMic, IconActivity, IconClose, IconSun, IconMoon } from "./icons";
import { Pebble, PebbleMotionSettings } from "./cinematic-pebble";
import { CompanionHideButton } from "./companion-hide-button";
import { ideConnected } from "./app-shared";
import { Teams } from "./teams-screen";
import { Chat } from "./chat-screen";

export function Companion({
  state,
  act,
  error,
  theme,
  onToggleTheme,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  error: string;
  theme?: "light" | "dark";
  onToggleTheme?: () => void;
}) {
  const [mode, setMode] = useState<CompanionMode>("normal");
  const [menu, setMenu] = useState(false);
  const [direction, setDirection] = useState<"left" | "right">("right");
  const [greeting, setGreeting] = useState(0);
  const [bubbleText, setBubbleText] = useState<string | null>(null);
  const lastNoticeId = useRef<string | null>(null);
  const drag = useRef(false);
  const pointerId = useRef<number | null>(null);
  const origin = useRef({ x: 0, y: 0 });
  const lastPoint = useRef({ x: 0, y: 0 });
  const grabAnchor = useRef<{
    element: HTMLElement;
    x: number;
    y: number;
  } | null>(null);
  const dragFrame = useRef<number | null>(null);
  const dragGeneration = useRef(0);
  const grabOffset = () => {
    const anchor = grabAnchor.current;
    if (!anchor) return undefined;
    const rect = anchor.element.getBoundingClientRect();
    return {
      x: rect.left + anchor.x * rect.width,
      y: rect.top + anchor.y * rect.height,
    };
  };
  const finishDrag = (sampleFinalPosition = false) => {
    if (pointerId.current === null) return;
    if (sampleFinalPosition && drag.current)
      void window.cobble.companion("drag-move", grabOffset());
    pointerId.current = null;
    dragGeneration.current++;
    if (dragFrame.current !== null) window.clearTimeout(dragFrame.current);
    dragFrame.current = null;
    drag.current = false;
    grabAnchor.current = null;
    setMode("normal");
    void window.cobble.companion("drag-end");
  };
  const sampleDrag = () => {
    if (dragFrame.current !== null) return;
    const generation = dragGeneration.current;
    dragFrame.current = window.setTimeout(async () => {
      try {
        if (
          generation !== dragGeneration.current ||
          pointerId.current === null ||
          !drag.current
        )
          return;
        await window.cobble.companion("drag-move", grabOffset());
      } catch {
        if (generation === dragGeneration.current) finishDrag();
      } finally {
        if (generation === dragGeneration.current) {
          dragFrame.current = null;
          if (pointerId.current !== null && drag.current) sampleDrag();
        }
      }
    }, 16);
  };

  useEffect(() => {
    const cancel = () => finishDrag();
    const visibility = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", visibility);
      cancel();
    };
  }, []);

  useEffect(() => {
    const latest = state.notifications?.[0];
    if (latest && latest.id !== lastNoticeId.current) {
      lastNoticeId.current = latest.id;
      setBubbleText(latest.title || latest.detail);
      const timer = setTimeout(() => setBubbleText(null), 4500);
      return () => clearTimeout(timer);
    }
  }, [state.notifications]);

  useEffect(() => {
    return window.cobble.onCompanion((pose) => {
      setMode(pose);
      if (pose === "idle") setMenu(false);
    });
  }, []);
  useEffect(() => {
    void window.cobble.companion(menu ? "menu-open" : "menu-close");
  }, [menu]);
  return (
    <div className={`companion-host pose-${mode}`}>
      <CompanionHideButton companion={window.cobble.companion} />
      {bubbleText && !menu && (
        <div className="companion-bubble" role="status">
          <span>{bubbleText}</span>
        </div>
      )}
      {menu && (
        <div
          className="companion-menu"
          onMouseEnter={() => void window.cobble.companion("pointer-on")}
          onMouseLeave={() => void window.cobble.companion("pointer-off")}
        >
          <small>
            {state.paused
              ? "Watching paused"
              : ideConnected(state)
                ? "IDE connected · watching saved files"
                : "IDE not connected"}
          </small>
          <button onClick={() => void window.cobble.open("Home")}>
            <IconHome />
            <span>Open Cobble</span>
          </button>
          <button
            disabled={!state.activeTeamId}
            onClick={() => {
              void window.cobble.chatWindow?.("show");
              setMenu(false);
              void window.cobble.companion("pointer-off");
            }}
            title="Open floating discussions window"
          >
            <IconChats />
            <span>Chat window</span>
          </button>
          <button
            disabled={!state.activeTeamId}
            onClick={() => void window.cobble.open("Chats", true)}
          >
            <IconMic />
            <span>Record voice note</span>
          </button>
          <button onClick={() => void window.cobble.open("Teams")}>
            <IconTeams />
            <span>Core plan & workspace</span>
          </button>
          <select
            aria-label="Mark my availability"
            value={state.profile?.availability ?? "available"}
            onChange={(e) =>
              void act({ type: "availability", value: e.target.value as any })
            }
          >
            <option value="available">Mark available</option>
            <option value="focused">Mark focused</option>
            <option value="away">Mark away</option>
          </select>
          <PebbleMotionSettings />
          <button
            onClick={() => void act({ type: "pause", paused: !state.paused })}
          >
            <IconActivity />
            <span>{state.paused ? "Resume watching" : "Pause watching"}</span>
          </button>
          {onToggleTheme && (
            <button onClick={onToggleTheme}>
              {theme === "dark" ? <IconSun /> : <IconMoon />}
              <span>{theme === "dark" ? "Light Mode" : "Dark Mode"}</span>
            </button>
          )}
          <button
            onClick={() => {
              setMenu(false);
              void window.cobble.companion("pointer-off");
            }}
          >
            <IconClose />
            <span>Hide controls</span>
          </button>
          {error && <small className="error">{error}</small>}
        </div>
      )}
      <button
        className="companion-placeholder companion-cinematic"
        aria-label={`Pebble companion avatar, ${mode}`}
        aria-expanded={menu}
        onMouseEnter={() => {
          void window.cobble.companion("pointer-on");
          if (mode === "idle") void window.cobble.companion("interact");
        }}
        onMouseLeave={() => {
          if (!drag.current) void window.cobble.companion("pointer-off");
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || pointerId.current !== null) return;
          pointerId.current = e.pointerId;
          dragGeneration.current++;
          e.currentTarget.setPointerCapture(e.pointerId);
          origin.current = { x: e.screenX, y: e.screenY };
          lastPoint.current = origin.current;
          drag.current = false;
          const rect = e.currentTarget.getBoundingClientRect();
          grabAnchor.current = {
            element: e.currentTarget,
            x: (e.clientX - rect.left) / rect.width,
            y: (e.clientY - rect.top) / rect.height,
          };
          void window.cobble.companion("drag-start", {
            x: e.clientX,
            y: e.clientY,
          });
        }}
        onPointerMove={(e) => {
          if (pointerId.current !== e.pointerId) return;
          if ((e.buttons & 1) === 0) {
            finishDrag();
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              e.currentTarget.releasePointerCapture(e.pointerId);
            return;
          }
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
            finishDrag();
            return;
          }
          const dx = e.screenX - origin.current.x;
          const dy = e.screenY - origin.current.y;
          if (!drag.current && Math.hypot(dx, dy) > 3) {
            drag.current = true;
            setMode("dragging");
          }
          if (drag.current) {
            const delta = e.screenX - lastPoint.current.x;
            if (Math.abs(delta) > 2) setDirection(delta < 0 ? "left" : "right");
            lastPoint.current = { x: e.screenX, y: e.screenY };
            // Native main-process coordinates are stable while the window moves.
            // Keep the grabbed point on the fixed video canvas under the cursor.
            sampleDrag();
          }
        }}
        onPointerUp={(e) => {
          if (pointerId.current !== e.pointerId) return;
          const wasDragging = drag.current;
          finishDrag(true);
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            e.currentTarget.releasePointerCapture(e.pointerId);
          if (!wasDragging) {
            setMenu((open) => !open);
            setGreeting((value) => value + 1);
            void window.cobble.companion("interact");
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const isInside =
            e.clientX >= rect.left &&
            e.clientX <= rect.right &&
            e.clientY >= rect.top &&
            e.clientY <= rect.bottom;
          if (!isInside) {
            void window.cobble.companion("pointer-off");
          }
        }}
        onPointerCancel={(e) => {
          if (pointerId.current !== e.pointerId) return;
          finishDrag();
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            e.currentTarget.releasePointerCapture(e.pointerId);
          void window.cobble.companion("pointer-off");
        }}
        onLostPointerCapture={(e) => {
          if (pointerId.current === e.pointerId) finishDrag();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setMenu(!menu);
            setGreeting((value) => value + 1);
            void window.cobble.companion("interact");
          }
        }}
      >
        <Pebble mode={mode} direction={direction} greeting={greeting} />
      </button>
    </div>
  );
}
