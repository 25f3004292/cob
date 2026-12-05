import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { ResearchPanelModel } from "./research-panel-model";

export interface ResearchPanelProps {
  projectId: string;
}

export const ResearchPlanNavigation = createContext<(id: string) => void>(
  () => {},
);

/** Matches the build plan's persisted item identifiers. */
export function researchPlanItemTarget(planItemId: string): string {
  return `plan-item-${planItemId}`;
}

export function ResearchPanel({ projectId }: ResearchPanelProps) {
  const [, refresh] = useState(0);
  const openPlanItem = useContext(ResearchPlanNavigation);
  const model = useMemo(
    () =>
      new ResearchPanelModel(window.cobble, projectId, () =>
        refresh((n) => n + 1),
      ),
    [projectId],
  );
  useEffect(() => {
    void model.load();
    return window.cobble.onChange(() => void model.load());
  }, [model]);
  return <ResearchPanelView model={model} onOpenPlanItem={openPlanItem} />;
}

function safeSource(source: string): boolean {
  try {
    return ["https:", "http:"].includes(new URL(source).protocol);
  } catch {
    return false;
  }
}

export function ResearchPanelView({
  model,
  onOpenPlanItem,
}: {
  model: ResearchPanelModel;
  onOpenPlanItem: (planItemId: string) => void;
}) {
  return (
    <section
      id="project-research"
      className="panel research-panel"
      aria-label="Research"
      aria-busy={model.pending}
    >
      <h2>Research</h2>
      {model.error && <p role="alert">{model.error}</p>}
      {model.error && (
        <button
          type="button"
          disabled={model.pending}
          onClick={() => void model.load()}
        >
          Retry
        </button>
      )}
      {!model.loaded && !model.error && (
        <p role="status">Loading research...</p>
      )}
      {model.loaded && (
        <>
          <h3>Topic queue</h3>
          {!model.state.topics.length && <p>No research topics yet.</p>}
          <ul className="research-topics">
            {model.state.topics.map((topic) => (
              <li key={topic.id}>
                <strong>{topic.question}</strong>{" "}
                <span>
                  {topic.status === "researching"
                    ? "Being researched"
                    : topic.status}
                </span>
                {topic.why && <p>{topic.why}</p>}
              </li>
            ))}
          </ul>
          <h3>Findings</h3>
          {!model.state.findings.length && <p>No research findings yet.</p>}
          {model.state.findings.map((finding) => (
            <article
              key={finding.id}
              className="research-finding"
              aria-label="Research finding"
            >
              {finding.pinned && <span>Pinned</span>}
              {finding.dismissed && <span>Dismissed</span>}
              <p>{finding.text}</p>
              <p>Confidence: {Math.round(finding.confidence * 100)}%</p>
              <h4>Sources</h4>
              {!finding.sources.length && <p>No sources recorded.</p>}
              <ul>
                {finding.sources.map((source, index) => (
                  <li key={index}>
                    {safeSource(source) ? (
                      <a
                        href={source}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {source}
                      </a>
                    ) : (
                      <span>{source}</span>
                    )}
                  </li>
                ))}
              </ul>
              <h4>Result</h4>
              {!finding.outcomes.length && <p>No recorded result</p>}
              <ul>
                {finding.outcomes.map((outcome, index) => (
                  <li key={index}>
                    {outcome.kind === "plan-item" ? (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onOpenPlanItem(outcome.planItemId)}
                      >
                        {outcome.label}
                      </button>
                    ) : (
                      <span>
                        Merged change: {outcome.label}{" "}
                        <code>{outcome.commit}</code>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {!finding.dismissed && (
                <div className="research-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={model.pending}
                    onClick={() =>
                      void model.setPinned(finding.id, !finding.pinned)
                    }
                  >
                    {finding.pinned ? "Unpin" : "Pin"}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={model.pending}
                    onClick={() => void model.dismiss(finding.id)}
                  >
                    Dismiss
                  </button>
                </div>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
