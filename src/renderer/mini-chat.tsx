import { sendComposer } from "./chat-composer";
import React, { useEffect, useRef, useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { parseCommand } from "../shared/voice";
import { recordingToWav } from "../shared/audio";
import { IconChats, IconExternal, IconMic, IconStop, IconSend, IconClose, IconMinimize, IconTrash } from "./icons";
import { stamp, message } from "./app-shared";

export function StandaloneMiniChat({
  state,
  act,
  busy,
  onError,
  error,
  theme,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  busy: boolean;
  onError: (s: string) => void;
  error: string;
  theme: "light" | "dark";
}) {
  const [recipient, setRecipient] = useState("team");
  const [content, setContent] = useState("");
  const sendPending = useRef(false);
  const [minimized, setMinimized] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceDraft, setVoiceDraft] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(
    () => () => {
      mounted.current = false;
      clearTimeout(timer.current);
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  const capture = async () => {
    try {
      if (recording) {
        recorder.current?.stop();
        return;
      }
      stream.current = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });
      if (!mounted.current) {
        stream.current.getTracks().forEach((track) => track.stop());
        return;
      }
      const rec = new MediaRecorder(stream.current);
      const chunks: Blob[] = [];
      recorder.current = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      rec.onstop = async () => {
        clearTimeout(timer.current);
        stream.current?.getTracks().forEach((t) => t.stop());
        if (!mounted.current) return;
        setRecording(false);
        setTranscribing(true);
        try {
          const text = await window.cobble.transcribe(
            await recordingToWav(
              await new Blob(chunks, { type: rec.mimeType }).arrayBuffer(),
            ),
          );
          if (!mounted.current) return;
          const command = parseCommand(text, state.members);
          setVoiceDraft(true);
          setContent(command.content);
          if (command.type === "broadcast") setRecipient("team");
          else if (command.type === "dm" && command.recipientId)
            setRecipient(command.recipientId);
        } catch (e) {
          onError(message(e));
        } finally {
          if (mounted.current) setTranscribing(false);
        }
      };
      rec.start();
      setRecording(true);
      timer.current = setTimeout(() => rec.stop(), 60_000);
    } catch (e) {
      onError(message(e));
      stream.current?.getTracks().forEach((t) => t.stop());
    }
  };

  useEffect(() => {
    const off = window.cobble.onChatWindowState?.((value) =>
      setMinimized(value.minimized),
    );
    void window.cobble
      .chatWindow?.("status")
      .then((value) => setMinimized(value.minimized))
      .catch((e) => onError(message(e)));
    return off;
  }, []);

  const messages = state.messages.filter((m) =>
    recipient === "team"
      ? m.recipientId === null
      : (m.senderId === state.profile?.id && m.recipientId === recipient) ||
        (m.senderId === recipient && m.recipientId === state.profile?.id),
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const send = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (
      busy ||
      recording ||
      transcribing ||
      !recipient ||
      !content.trim() ||
      !state.activeTeamId
    )
      return;
    const ok = await sendComposer(sendPending, content, setContent, () =>
      act({
        type: "send",
        content,
        recipientId: recipient === "team" ? null : recipient,
        sentVia: voiceDraft ? "voice" : "text",
      }),
    );
    if (ok) {
      setVoiceDraft(false);
    }
  };

  const recipientName =
    recipient === "team"
      ? "Everyone"
      : (state.members.find((m) => m.id === recipient)?.name ?? "Direct");

  const handleMinimize = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      if (window.cobble?.chatWindow) {
        setMinimized((await window.cobble.chatWindow("minimize")).minimized);
      }
    } catch (e) {
      onError(message(e));
    }
  };

  const handleRestore = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      if (window.cobble?.chatWindow) {
        setMinimized((await window.cobble.chatWindow("restore")).minimized);
      }
    } catch (e) {
      onError(message(e));
    }
  };

  const handleRedirect = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      if (window.cobble?.chatWindow) {
        await window.cobble.chatWindow("redirect");
      }
    } catch {}
  };

  const handleClose = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      if (window.cobble?.chatWindow) {
        await window.cobble.chatWindow("hide");
      }
    } catch {}
  };

  if (minimized) {
    return (
      <div className="mini-chat-host minimized">
        <div
          className="mini-chat-pill"
          onClick={handleRestore}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void handleRestore();
            }
          }}
          title="Click to restore discussions window"
        >
          <span className="pill-dot" />
          <IconChats />
          <span className="pill-text">Discussions · {recipientName}</span>
          <span className="pill-count">{messages.length}</span>
          <button
            type="button"
            className="pill-close-btn"
            onClick={handleClose}
            title="Close discussions"
          >
            <IconClose />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mini-chat-host">
      <div className="mini-chat-container">
        <div className="mini-chat-header">
          <div className="mini-chat-header-title">
            <span className="status-dot online" />
            <span className="title">Discussions</span>
            <select
              className="mini-chat-recipient-select"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              aria-label="Discussion recipient"
            >
              <option value="team">Everyone</option>
              {state.members
                .filter((m) => m.id !== state.profile?.id)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
            </select>
          </div>
          <div className="mini-chat-controls">
            <button
              type="button"
              className="mini-chat-ctrl-btn"
              onClick={handleMinimize}
              title="Minimize to desktop pill"
            >
              <IconMinimize />
            </button>
            <button
              type="button"
              className="mini-chat-ctrl-btn"
              onClick={handleRedirect}
              title="Open inside Cobble app"
            >
              <IconExternal />
            </button>
            <button
              type="button"
              className="mini-chat-ctrl-btn close-btn"
              onClick={handleClose}
              title="Close window"
            >
              <IconClose />
            </button>
          </div>
        </div>

        <div className="mini-chat-messages">
          {!messages.length ? (
            <div className="mini-chat-empty">
              <IconChats />
              <p>No messages yet in #{recipientName}.</p>
            </div>
          ) : (
            messages.map((m) => {
              const isMe = m.senderId === state.profile?.id;
              return (
                <div
                  key={m.id}
                  className={`mini-chat-bubble ${isMe ? "me" : "other"}`}
                >
                  <div className="bubble-header">
                    <span className="sender">
                      {isMe
                        ? "You"
                        : (state.members.find((u) => u.id === m.senderId)
                            ?.name ?? "Teammate")}
                    </span>
                    <span className="time">
                      {stamp(m.createdAt)}
                      {m.sentVia === "voice" ? " · voice" : ""}
                    </span>
                    {isMe && (
                      <button
                        type="button"
                        className="msg-delete-btn"
                        title="Delete local message copy"
                        aria-label="Delete local message copy"
                        onClick={() => {
                          if (
                            confirm(
                              "Remove this message from this device? Copies already delivered to teammates are unchanged, and synchronization may restore this copy.",
                            )
                          ) {
                            void act({
                              type: "deleteMessage",
                              messageId: m.id,
                            });
                          }
                        }}
                      >
                        <IconTrash />
                      </button>
                    )}
                  </div>
                  <p>{m.content}</p>
                </div>
              );
            })
          )}
          <div ref={messagesEndRef} />
        </div>

        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <form onSubmit={send} className="mini-chat-composer">
          <input
            type="text"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={
              recording
                ? "Listening…"
                : transcribing
                  ? "Transcribing voice…"
                  : `Message ${recipientName}…`
            }
            disabled={!state.activeTeamId || recording || transcribing}
            maxLength={8000}
          />
          <button
            type="button"
            className={`mini-chat-voice-btn ${recording ? "recording" : ""}`}
            disabled={transcribing || !state.activeTeamId}
            onClick={() => void capture()}
            title={
              recording ? "Stop recording voice note" : "Record voice note"
            }
          >
            {recording ? <IconStop /> : <IconMic />}
          </button>
          <button
            type="submit"
            disabled={
              busy ||
              recording ||
              transcribing ||
              !content.trim() ||
              !recipient ||
              !state.activeTeamId
            }
            title="Send"
          >
            <IconSend />
          </button>
        </form>
      </div>
    </div>
  );
}
