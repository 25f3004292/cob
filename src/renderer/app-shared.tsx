import React from "react";
import type { AppState, Tab } from "../shared/types";
import { IconAgents, IconHome, IconChats, IconTeams, IconInvites } from "./icons";
import { Teams } from "./teams-screen";

export const navTabs: { tab: Tab; label: string; icon: React.ReactNode }[] = [
  { tab: "Agents", label: "Agent Team", icon: <IconAgents /> },
  { tab: "Home", label: "Plan Guard", icon: <IconHome /> },
  { tab: "Chats", label: "Discussions", icon: <IconChats /> },
  { tab: "Teams", label: "Workspace & Plan", icon: <IconTeams /> },
  { tab: "Invites", label: "Join Requests", icon: <IconInvites /> },
];

export const ideConnected = (state: AppState) =>
  ["files", "linked"].includes(state.ide.state);

export const stamp = (time: string) =>
  new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function Status({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="status-card">
      <span className="eyebrow">{label}</span>
      <h2>{value}</h2>
      <small>{detail}</small>
    </div>
  );
}

const PLAN_GROUPS: { kind: string; label: string }[] = [
  { kind: "goal", label: "Goals" },
  { kind: "feature", label: "What we are building" },
  { kind: "milestone", label: "Milestones" },
  { kind: "constraint", label: "Rules to follow" },
];

/** The plan in plain words: one short bullet list per kind of item. */

export function PlanSummary({ items }: { items: { id: string; kind: string; title: string }[] }) {
  const known = new Set(PLAN_GROUPS.map((g) => g.kind));
  const groups = [
    ...PLAN_GROUPS,
    ...[...new Set(items.map((i) => i.kind))]
      .filter((k) => !known.has(k))
      .map((kind) => ({ kind, label: kind[0]!.toUpperCase() + kind.slice(1) })),
  ]
    .map((g) => ({ ...g, items: items.filter((i) => i.kind === g.kind) }))
    .filter((g) => g.items.length);
  return (
    <div className="plan-summary">
      {groups.map((g) => (
        <div key={g.kind} className="plan-summary-group">
          <h3>{g.label}</h3>
          <ul>
            {g.items.map((i) => (
              <li key={i.id}>{i.title}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function message(e: unknown) {
  return e instanceof Error
    ? e.message.replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/,
        "",
      )
    : String(e);
}

export function download(name: string, content: string) {
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/markdown" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
