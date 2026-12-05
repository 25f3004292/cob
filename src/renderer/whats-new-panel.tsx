/** What's new: the release notes of each version Cobble built, newest first. */
import React, { useEffect, useState } from "react";

type Version = { commit: string; previous: string; at: string; items: string[] };

export function WhatsNewPanel() {
  const [versions, setVersions] = useState<Version[] | null>(null);
  useEffect(() => {
    let live = true;
    void window.cobble?.whatsNew?.().then((v) => live && setVersions(v), () => live && setVersions([]));
    return () => {
      live = false;
    };
  }, []);
  if (versions === null) return <p className="whats-new-empty">Loading…</p>;
  if (!versions.length) return <p className="whats-new-empty">No new versions yet. Release notes appear here after Cobble updates itself.</p>;
  return (
    <ol className="whats-new-list">
      {versions.map((v) => (
        <li key={v.commit}>
          <h4>
            {new Date(v.at).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })} <code>{v.commit.slice(0, 7)}</code>
          </h4>
          {v.items.length ? (
            <ul>
              {v.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : (
            <p>Fixes and small changes.</p>
          )}
        </li>
      ))}
    </ol>
  );
}
