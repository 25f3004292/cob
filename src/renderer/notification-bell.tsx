/** The bell: everything that needs you or finished, grouped, marked read. */
import React, { useCallback, useEffect, useState } from "react";
import { Bell } from "lucide-react";
import type { NotificationGroup } from "../core/notifications";

type Data = { unread: number; groups: NotificationGroup[] };

export function NotificationList({ data, onRead }: { data: Data; onRead: (which: { ids?: string[]; kind?: string }) => void }) {
  if (!data.groups.length) return <p className="notifications-empty">Nothing yet. Sign-ins, questions, fixes and upgrades show up here.</p>;
  return (
    <div className="notifications-list">
      <div className="notifications-head">
        <strong>{data.unread ? `${data.unread} new` : "All read"}</strong>
        {data.unread ? (
          <button type="button" onClick={() => onRead({})}>
            Mark all read
          </button>
        ) : null}
      </div>
      {data.groups.map((g) => (
        <section key={g.kind} className={`notifications-group notifications-${g.kind}`}>
          <h4>
            {g.label}
            {g.unread ? <span className="notifications-count">{g.unread}</span> : null}
            {g.unread ? (
              <button type="button" onClick={() => onRead({ kind: g.kind })}>
                Mark read
              </button>
            ) : null}
          </h4>
          <ul>
            {g.items.slice(0, 8).map((n) => (
              <li key={n.id} className={n.readAt ? "is-read" : "is-unread"} onClick={() => !n.readAt && onRead({ ids: [n.id] })}>
                <span className="notifications-time">{new Date(n.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                <span className="notifications-text">{n.text}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function NotificationBell() {
  const [data, setData] = useState<Data>({ unread: 0, groups: [] });
  const [open, setOpen] = useState(false);
  const load = useCallback(() => void window.cobble?.notifications?.().then(setData, () => undefined), []);
  useEffect(() => {
    load();
    return window.cobble?.onNotifications?.(load);
  }, [load]);
  if (!window.cobble?.notifications) return null;
  return (
    <div className="notification-bell">
      <button type="button" aria-label={`Notifications${data.unread ? `, ${data.unread} new` : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Bell size={16} />
        {data.unread ? <span className="notification-badge">{data.unread > 99 ? "99+" : data.unread}</span> : null}
      </button>
      {open ? (
        <div className="notification-popover" role="dialog" aria-label="Notifications">
          <NotificationList data={data} onRead={(which) => void window.cobble?.markNotificationsRead?.(which).then(setData, () => undefined)} />
        </div>
      ) : null}
    </div>
  );
}
