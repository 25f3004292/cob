import React, { useState } from "react";
import { ModalShell } from "./modal-shell";
import type { TeamChatMessage } from "../shared/types";

/** Encode filesystem paths without treating #, ? or % as URL syntax. */
export function screenshotFileUrl(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const encoded = normalized.split("/").map(encodeURIComponent).join("/");
  if (normalized.startsWith("//")) return `file:${encoded}`;
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encoded.replace(/^([A-Za-z])%3A/, "$1:")}`;
  }
  return `file://${encoded}`;
}

/** Controlled view also lets renderer tests exercise the actual click callbacks. */
export function ScreenshotPreview({
  screenshot,
  open,
  onOpen,
  onClose,
}: {
  screenshot: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const src = screenshotFileUrl(screenshot);
  return (
    <>
      <button
        type="button"
        className="message-screenshot-button"
        aria-label="Enlarge app screenshot"
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        <img
          src={src}
          alt="App screenshot"
          className="message-screenshot-thumbnail"
        />
      </button>
      {open && (
        <ModalShell
          title="App screenshot"
          onClose={onClose}
          className="message-screenshot-modal"
        >
          <img
            src={src}
            alt="Enlarged app screenshot"
            className="message-screenshot-full"
          />
        </ModalShell>
      )}
    </>
  );
}

export function MessageScreenshot({
  message,
}: {
  message: TeamChatMessage & { screenshot?: string };
}) {
  const [open, setOpen] = useState(false);
  if (!message.screenshot) return null;
  return (
    <ScreenshotPreview
      screenshot={message.screenshot}
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
    />
  );
}
