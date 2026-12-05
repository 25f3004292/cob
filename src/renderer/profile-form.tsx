import { useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { IconArrowRight } from "./icons";

export function ProfileForm({
  state,
  act,
  busy,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  busy: boolean;
}) {
  const [name, setName] = useState(state.profile?.name ?? "");
  const [email, setEmail] = useState(state.profile?.email ?? "");
  const [speak, setSpeak] = useState(state.profile?.speak ?? false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void act({ type: "profile", name, email, speak });
      }}
    >
      <label>
        Your name
        <input
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="What should we call you?"
        />
      </label>
      <label>
        Email <span className="muted">(optional, display only)</span>
        <input
          type="email"
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
      </label>
      {state.profile && (
        <label className="checkbox">
          <input
            type="checkbox"
            checked={speak}
            onChange={(e) => setSpeak(e.target.checked)}
          />
          Speak short chat confirmations
        </label>
      )}
      <button disabled={busy}>
        {state.profile ? (
          "Save profile"
        ) : (
          <>
            <span>Get started</span>
            <IconArrowRight />
          </>
        )}
      </button>
    </form>
  );
}

/** The first screen, before there is a profile on this PC. */
export function WelcomeScreen({ state, act, busy, error }: { state: AppState; act: (a: Action) => Promise<boolean>; busy: boolean; error: string }) {
  return (
      <div className="welcome">
        <div className="wordmark">
          cobble<span>●</span>
        </div>
        <div className="welcome-card">
          <span className="eyebrow">LOCAL-FIRST COLLABORATION</span>
          <h1>Build in sync.</h1>
          <p>
            Your team's plan, live code changes, and encrypted collaboration.
            Keep your projects local and connect on LAN or through your team's
            internet relay.
          </p>
          <ProfileForm state={state} act={act} busy={busy} />
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <small>
            Your profile stays on this device. Zero cloud account required.
          </small>
        </div>
        <div className="welcome-note">
          No Cobble subscription. Your team's own host.
        </div>
      </div>
  );
}
