import type { DesktopApi, ResearchPageState } from "../shared/types";

export const researchApiMethods = [
  "researchPage",
  "setResearchFindingPinned",
  "dismissResearchFinding",
] as const;

export type ResearchPanelApi = Pick<
  DesktopApi,
  (typeof researchApiMethods)[number]
>;

export class ResearchPanelModel {
  state: ResearchPageState = { topics: [], findings: [] };
  loaded = false;
  pending = false;
  error = "";

  constructor(
    readonly api: ResearchPanelApi,
    readonly projectId: string,
    private readonly changed: () => void = () => {},
  ) {}

  async load(): Promise<void> {
    await this.update(
      () => this.api.researchPage(this.projectId),
      "Research could not be loaded. Please try again.",
    );
  }

  async setPinned(findingId: string, pinned: boolean): Promise<void> {
    await this.update(
      () =>
        this.api.setResearchFindingPinned(this.projectId, findingId, pinned),
      "The pin could not be saved. Please try again.",
    );
  }

  async dismiss(findingId: string): Promise<void> {
    await this.update(
      () => this.api.dismissResearchFinding(this.projectId, findingId),
      "The finding could not be dismissed. Please try again.",
    );
  }

  private async update(
    action: () => Promise<ResearchPageState>,
    failure: string,
  ): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    this.error = "";
    this.changed();
    try {
      this.state = await action();
      this.loaded = true;
    } catch {
      this.error = failure;
    } finally {
      this.pending = false;
      this.changed();
    }
  }
}
