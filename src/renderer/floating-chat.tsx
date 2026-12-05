import { sendComposer } from "./chat-composer";
import React, { useEffect, useRef, useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { parseCommand } from "../shared/voice";
import { recordingToWav } from "../shared/audio";
import { IconChats, IconExternal, IconArrowRight, IconMic, IconStop, IconSend, IconClose, IconMinimize, IconTrash } from "./icons";
import { stamp, message } from "./app-shared";

export function FloatingChat({
  state,
  act,
  busy,
  onError,
  minimized,
  onToggleMinimize,
  onClose,
  onOpenFullChat,
  onPopOut,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  busy: boolean;
  onError: (s: string) => void;
  minimized: boolean;
  onToggleMinimize: () => void;
  onClose: () => void;
  onOpenFullChat: () => void;
  onPopOut?: () => void;
}) {
  const [recipient, setRecipient] = useState("team");
  const [content, setContent] = useState("");
  const sendPending = useRef(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const [voiceDraft, setVoiceDraft] = useState(false);
  useEffect(
    () => () => {
      mounted.current = false;
      clearTimeout(timer.current);
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  const messages = state.messages.filter((m) =>
    recipient === "team"
      ? m.recipientId === null
      : (m.senderId === state.profile?.id && m.recipientId === recipient) ||
        (m.senderId === recipient && m.recipientId === state.profile?.id),
  );

  useEffect(() => {
    if (!minimized) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages.length, minimized]);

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
          else setRecipient("");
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

  if (minimized) {
    return (
      <div
        className="floating-chat-pill"
        onClick={onToggleMinimize}
        role="button"
        tabIndex={0}
        title="Click to restore floating discussions"
      >
        <span className="pill-dot" />
        <IconChats />
        <span className="pill-text">Discussions · {recipientName}</span>
        <span className="pill-count">{messages.length}</span>
        <button
          type="button"
          className="pill-close-btn"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          title="Close floating chat"
        >
          <IconClose />
        </button>
      </div>
    );
  }

  return (
    <div
      className="floating-chat-window"
      role="dialog"
      aria-label="Floating discussions window"
    >
      <div className="floating-chat-header">
        <div className="floating-chat-header-left">
          <IconChats />
          <span className="title">Discussions</span>
          <select
            className="floating-recipient-select"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            aria-label="Floating chat recipient"
          >
            <option value="" disabled>
              Choose a recipient
            </option>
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
        <div className="floating-chat-header-actions">
          <button
            type="button"
            className="header-icon-btn"
            onClick={onToggleMinimize}
            title="Minimize"
          >
            <IconMinimize />
          </button>
          {onPopOut && (
            <button
              type="button"
              className="header-icon-btn"
              onClick={onPopOut}
              title="Pop out into desktop window outside Cobble"
            >
              <IconExternal />
            </button>
          )}
          <button
            type="button"
            className="header-icon-btn"
            onClick={onOpenFullChat}
            title="Open full view"
          >
            <IconArrowRight />
          </button>
          <button
            type="button"
            className="header-icon-btn"
            onClick={onClose}
            title="Close"
          >
            <IconClose />
          </button>
        </div>
      </div>
      <div className="floating-chat-messages">
        {messages.length === 0 ? (
          <div className="floating-empty">
            <p>No messages yet in this channel.</p>
          </div>
        ) : (
          messages.map((m) => {
            const isMine = m.senderId === state.profile?.id;
            const author = isMine
              ? "You"
              : (state.members.find((p) => p.id === m.senderId)?.name ??
                "Teammate");
            return (
              <div
                key={m.id}
                className={
                  isMine ? "float-bubble-row mine" : "float-bubble-row"
                }
              >
                <div className={isMine ? "float-bubble mine" : "float-bubble"}>
                  <div className="float-meta">
                    <b>{author}</b>
                    <small>{stamp(m.createdAt)}</small>
                    {isMine && (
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
              </div>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>
      <form className="floating-chat-composer" onSubmit={send}>
        <input
          type="text"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={
            recording
              ? "Listening…"
              : transcribing
                ? "Transcribing…"
                : `Message ${recipientName}…`
          }
          maxLength={8000}
        />
        <button
          type="button"
          className={recording ? "recording-btn" : "composer-icon-btn"}
          disabled={transcribing || !state.activeTeamId}
          onClick={() => void capture()}
          title={recording ? "Stop recording" : "Voice message"}
        >
          {recording ? <IconStop /> : <IconMic />}
        </button>
        <button
          type="submit"
          className="composer-send-btn"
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
  );
}
