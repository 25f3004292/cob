import { sendComposer } from "./chat-composer";
import React, { useEffect, useRef, useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { parseCommand } from "../shared/voice";
import { recordingToWav } from "../shared/audio";
import { IconChats, IconTeams, IconExternal, IconMic, IconStop, IconSend, IconTrash } from "./icons";
import { stamp, message } from "./app-shared";

export function Chat({
  state,
  act,
  busy,
  onError,
  autoRecord,
  consumed,
  onOpenFloating,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  busy: boolean;
  onError: (s: string) => void;
  autoRecord: boolean;
  consumed: () => void;
  onOpenFloating?: () => void;
}) {
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [recipient, setRecipient] = useState("team");
  const [content, setContent] = useState("");
  const sendPending = useRef(false);
  const [voice, setVoice] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [hint, setHint] = useState("");
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const cancelled = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
      cancelled.current = true;
      clearTimeout(timer.current);
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach((t) => t.stop());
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
        stream.current.getTracks().forEach((t) => t.stop());
        return;
      }
      cancelled.current = false;
      const rec = new MediaRecorder(stream.current);
      const chunks: Blob[] = [];
      recorder.current = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      rec.onstop = async () => {
        clearTimeout(timer.current);
        stream.current?.getTracks().forEach((t) => t.stop());
        setRecording(false);
        if (cancelled.current) return;
        setTranscribing(true);
        try {
          const text = await window.cobble.transcribe(
            await recordingToWav(
              await new Blob(chunks, { type: rec.mimeType }).arrayBuffer(),
            ),
          );
          const command = parseCommand(text, state.members);
          setContent(command.content);
          setVoice(true);
          if (command.type === "broadcast") {
            setRecipient("team");
            setHint("Team message — review before sending.");
          } else if (command.type === "dm") {
            setRecipient(command.recipientId!);
            setHint("Private message — review the recipient and words.");
          } else {
            setRecipient("");
            setHint("Choose who should receive this draft.");
          }
        } catch (e) {
          onError(message(e));
        } finally {
          setTranscribing(false);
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
    if (autoRecord && state.activeTeamId) {
      consumed();
      void capture();
    }
  }, [autoRecord]);
  const messages = state.messages.filter((m) =>
    recipient === "team"
      ? m.recipientId === null
      : (m.senderId === state.profile?.id && m.recipientId === recipient) ||
        (m.senderId === recipient && m.recipientId === state.profile?.id),
  );
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    if (
      busy ||
      recording ||
      transcribing ||
      !recipient ||
      !content.trim() ||
      !state.activeTeamId
    )
      return;
    const saved = await sendComposer(sendPending, content, setContent, () =>
      act({
        type: "send",
        content,
        recipientId: recipient === "team" ? null : recipient,
        sentVia: voice ? "voice" : "text",
      }),
    );
    if (!saved) return;
    setVoice(false);
    setHint("");
    if (state.profile?.speak && "speechSynthesis" in window)
      speechSynthesis.speak(
        new SpeechSynthesisUtterance(
          state.network.role === "client"
            ? "Message submitted. Check delivery status."
            : "Message saved.",
        ),
      );
  };
  return (
    <section className="chat-panel">
      <aside className="chat-people">
        <span className="eyebrow">CONVERSATIONS</span>
        <button
          className={recipient === "team" ? "selected" : ""}
          onClick={() => setRecipient("team")}
        >
          <IconTeams />
          <span>Everyone</span>
        </button>
        {state.members
          .filter((m) => m.id !== state.profile?.id)
          .map((m) => (
            <button
              className={recipient === m.id ? "selected" : ""}
              key={m.id}
              onClick={() => setRecipient(m.id)}
            >
              <span className="avatar">{m.name[0]}</span>
              {m.name}
            </button>
          ))}
      </aside>
      <div className="chat-thread">
        <div className="thread-header">
          <div className="thread-header-info">
            <h2>
              {recipient === "team"
                ? "Everyone"
                : (state.members.find((m) => m.id === recipient)?.name ??
                  "Choose a recipient")}
            </h2>
            <small>
              {recipient === "team"
                ? "Talk with your teammates here: share plans, ideas and notes, and agree on who does what. Everyone on the team sees these messages."
                : "A private conversation with this teammate, sent through your team host. Other teammates do not see it."}
            </small>
          </div>
          {onOpenFloating && (
            <div className="thread-header-actions">
              <button
                type="button"
                className="secondary floating-window-btn"
                onClick={onOpenFloating}
                title="Pop out into floating window"
              >
                <IconExternal />
                <span>Floating Window</span>
              </button>
            </div>
          )}
        </div>
        <div className="messages">
          {!messages.length && (
            <div className="empty">
              <span className="empty-mark">
                <IconChats />
              </span>
              <h3>No messages yet</h3>
              <p>
                Send a message or record a voice draft to begin syncing with
                teammates.
              </p>
            </div>
          )}
          <div className="messages-stream">
            {messages.map((m) => {
              const isMine = m.senderId === state.profile?.id;
              const author = isMine
                ? "You"
                : (state.members.find((p) => p.id === m.senderId)?.name ??
                  "Teammate");
              return (
                <div
                  className={isMine ? "bubble-row mine" : "bubble-row"}
                  key={m.id}
                >
                  {!isMine && (
                    <span className="avatar chat-avatar">
                      {author[0]?.toUpperCase() ?? "●"}
                    </span>
                  )}
                  <div className={isMine ? "bubble mine" : "bubble"}>
                    <div className="bubble-meta">
                      <span className="bubble-author">{author}</span>
                      <span className="bubble-time">{stamp(m.createdAt)}</span>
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
                    <div className="bubble-status">
                      <small>
                        {m.state === "delivered"
                          ? "Delivered"
                          : m.state === "sent"
                            ? "Sent"
                            : m.state === "queued"
                              ? "Queued"
                              : "Saved locally"}
                        {m.sentVia === "voice" ? " · voice" : ""}
                      </small>
                    </div>
                  </div>
                  {isMine && (
                    <span className="avatar chat-avatar mine">
                      {state.profile?.avatar ||
                        state.profile?.name?.[0]?.toUpperCase() ||
                        "●"}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          <div ref={messagesEndRef} />
        </div>
        <form className="composer" onSubmit={(e) => void send(e)}>
          <div className="composer-inner">
            <div className="composer-header-row">
              <label className="composer-recipient-label">
                <span>Send to</span>
                <select
                  aria-label="Message recipient"
                  value={recipient}
                  onChange={(e) => setRecipient(e.target.value)}
                >
                  <option value="" disabled>
                    Choose a recipient
                  </option>
                  <option value="team"># Everyone</option>
                  {state.members
                    .filter((m) => m.id !== state.profile?.id)
                    .map((m) => (
                      <option value={m.id} key={m.id}>
                        @{m.name}
                      </option>
                    ))}
                </select>
              </label>
              {hint && <span className="composer-hint">{hint}</span>}
            </div>
            <textarea
              rows={2}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send(e);
                }
              }}
              maxLength={8000}
              placeholder={
                recipient === "team"
                  ? "Message #Everyone (Enter to send, Shift+Enter for newline)…"
                  : `Message @${state.members.find((m) => m.id === recipient)?.name ?? "teammate"}…`
              }
            />
            <div className="composer-bottom-bar">
              <div className="composer-actions-left">
                <button
                  type="button"
                  className={recording ? "recording" : "secondary"}
                  disabled={transcribing || !state.activeTeamId}
                  onClick={() => void capture()}
                >
                  {recording ? (
                    <>
                      <IconStop />
                      <span>Stop recording</span>
                    </>
                  ) : transcribing ? (
                    <span>Transcribing locally…</span>
                  ) : (
                    <>
                      <IconMic />
                      <span>Voice draft</span>
                    </>
                  )}
                </button>
                {recording && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      cancelled.current = true;
                      recorder.current?.stop();
                    }}
                  >
                    Cancel
                  </button>
                )}
                <small className="muted voice-note-hint">
                  Offline voice transcription · On-device only
                </small>
              </div>
              <button
                disabled={
                  busy ||
                  !content.trim() ||
                  !recipient ||
                  !state.activeTeamId ||
                  recording ||
                  transcribing
                }
              >
                <span>Send</span>
                <IconSend />
              </button>
            </div>
          </div>
        </form>
      </div>
    </section>
  );
}
