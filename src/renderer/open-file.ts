/**
 * Opens a project file at a line: in the user's editor when Cobble knows one
 * (VS Code family), otherwise in the app's own read-only viewer.
 */
export function openFileInApp(path: string, line?: number, column?: number): void {
  if (typeof window === "undefined") return;
  const inApp = () => {
    window.dispatchEvent(new CustomEvent("cobble:navigate", { detail: "panel:files" }));
    setTimeout(() => window.dispatchEvent(new CustomEvent("cobble:open-file", { detail: { path, line } })), 60);
  };
  const editor = window.cobble?.openInEditor;
  if (!editor) return inApp();
  void editor(path, line, column).then((opened) => !opened && inApp(), inApp);
}
