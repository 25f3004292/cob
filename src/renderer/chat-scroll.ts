import { CHAT_PAGE } from "./chat-scale";

type Position = { top: number; bottom: boolean; limit: number; count: number };
type Scroller = Pick<
  HTMLElement,
  "scrollTop" | "scrollHeight" | "clientHeight"
>;
// Renderer session only: no project data is written to disk.
const positions = new Map<string, Position>();

export function createChatScroll(project: string, view: string) {
  const key = JSON.stringify([project, view]);
  let position = {
    ...(positions.get(key) ?? {
      top: 0,
      bottom: true,
      limit: CHAT_PAGE,
      count: 0,
    }),
  };
  let ready = false;
  return {
    limit(count: number) {
      return position.bottom
        ? position.limit
        : position.limit + Math.max(0, count - position.count);
    },
    layout(el: Scroller, loaded: boolean, limit: number, count: number) {
      if (!loaded || el.clientHeight === 0) return;
      el.scrollTop = position.bottom
        ? Math.max(0, el.scrollHeight - el.clientHeight)
        : Math.min(
            position.top,
            Math.max(0, el.scrollHeight - el.clientHeight),
          );
      ready = true;
      position = { ...position, limit, count };
    },
    capture(el: Scroller, limit: number, count: number) {
      if (!ready) return; // Never replace a saved reading position with loading's zero.
      position = {
        top: el.scrollTop,
        bottom: el.scrollHeight - el.clientHeight - el.scrollTop <= 32,
        limit,
        count,
      };
      positions.set(key, { ...position });
    },
  };
}
