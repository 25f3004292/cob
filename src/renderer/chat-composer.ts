/** Submit once, preserving a failed draft and any edits made during the send. */
export async function sendComposer(
  pending: { current: boolean },
  submitted: string,
  setDraft: (update: (current: string) => string) => void,
  send: () => Promise<boolean | void>,
): Promise<boolean> {
  if (pending.current || !submitted.trim()) return false;
  pending.current = true;
  const restore = () =>
    setDraft((current) => (current ? `${submitted}\n${current}` : submitted));
  try {
    setDraft(() => "");
    const saved = await send();
    if (saved === false) {
      restore();
      return false;
    }
    return true;
  } catch (cause) {
    restore();
    throw cause;
  } finally {
    pending.current = false;
  }
}
