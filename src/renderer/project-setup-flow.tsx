import React, { useRef } from "react";
import type {
  AppState,
  DesktopApi,
  ProjectSetupInput,
  ProjectSetupResult,
} from "../shared/types";
import { ProjectSetupDialog } from "./project-setup-dialog";

/** Keep setup mounted across the state/selection changes caused by registration. */
export function ProjectSetupFlow({
  api,
  onState,
  onSelected,
  onClose,
  onError,
}: {
  api: Pick<
    DesktopApi,
    "setupProject" | "chooseWorkspace" | "state" | "action"
  >;
  onState: (state: AppState) => void;
  onSelected: () => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const completed = useRef<ProjectSetupResult | null>(null);
  const pending = useRef<Promise<ProjectSetupResult> | null>(null);
  function submit(input: ProjectSetupInput): Promise<ProjectSetupResult> {
    if (completed.current) return Promise.resolve(completed.current);
    if (pending.current) return pending.current;
    pending.current = (async () => {
      const result = await api.setupProject(input);
      completed.current = result;
      // Registration succeeded even if refreshing the UI fails. Never offer a
      // retry that would repeat file creation or cloning after that point.
      try {
        const state = await api.state();
        onState(state);
        const team = state.teams.find(
          (team) =>
            result.teamId !== undefined
              ? team.id === result.teamId
              : team.workspace === result.workspace,
        );
        if (!team)
          throw new Error(
            "The project is ready. Reopen Cobble to refresh your projects.",
          );
        if (state.activeTeamId !== team.id) {
          onState(await api.action({ type: "selectTeam", teamId: team.id }));
        }
        onSelected();
      } catch {
        onError(
          "The project is ready, but its selection could not be refreshed. Reopen Cobble to refresh your projects.",
        );
      }
      return result;
    })().finally(() => {
      pending.current = null;
    });
    return pending.current;
  }
  return (
    <ProjectSetupDialog
      chooseFolder={() => api.chooseWorkspace()}
      onSubmit={submit}
      onClose={onClose}
    />
  );
}
