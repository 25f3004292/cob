import type { DesktopApi } from "../shared/types";

export type ManualDataApi = Pick<DesktopApi, "teamAddManualData">;

export const MANUAL_DATA_MAX_BYTES = 5_000_000;
export const FILE_TOO_LARGE =
  "That file is too large. Please use a file smaller than 5 MB.";

// Only exact, known validation messages may cross the bridge into feedback.
const VALIDATION_MESSAGES = new Set([
  FILE_TOO_LARGE,
  "Choose a CSV or text file to add.",
  "That pasted text is too large. Please use text smaller than 5 MB.",
  "That data is empty. Please add some text or rows.",
  "Give the data a name first.",
  "That CSV has rows with different numbers of columns.",
  "That CSV needs distinct, short column names.",
  "That CSV has a misplaced quote.",
  "That CSV has an unfinished quoted value.",
  "That data has no rows to add.",
  "That data has a row that is too large. Please split it into smaller rows.",
]);
const ADD_FAILED = "Could not add that file. Please try again.";
function validationFeedback(error: unknown): string {
  if (!(error instanceof Error)) return ADD_FAILED;
  const message = error.message.replace(
    /^Error invoking remote method 'cobble:team:add-manual-data': Error: /,
    "",
  );
  return VALIDATION_MESSAGES.has(message) ? message : ADD_FAILED;
}

interface DroppedFile {
  name: string;
  size: number;
  text(): Promise<string>;
}
interface FileDrop {
  preventDefault(): void;
  dataTransfer: { files: ArrayLike<DroppedFile> };
}

/** Snapshot files during the event; serialize reads and submissions across drops. */
export function createManualDataDropHandler(
  api: ManualDataApi,
  feedback: (message: string, busy: boolean) => void,
) {
  let queue = Promise.resolve();
  return (event: FileDrop): Promise<void> => {
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return queue;
    queue = queue.then(async () => {
      const errors: string[] = [];
      feedback("Adding data...", true);
      for (const file of files) {
        const name = file.name.split(/[\\/]/).pop() || file.name;
        const format = /\.csv$/i.test(name)
          ? "csv"
          : /\.txt$/i.test(name)
            ? "text"
            : null;
        if (!format) {
          errors.push("Please use CSV (.csv) or text (.txt) files.");
          continue;
        }
        if (file.size >= MANUAL_DATA_MAX_BYTES) {
          errors.push(FILE_TOO_LARGE);
          continue;
        }
        if (!api.teamAddManualData) {
          errors.push("Adding files is not available right now.");
          continue;
        }
        try {
          const content = await file.text();
          try {
            await api.teamAddManualData({ name, content, format });
          } catch (error) {
            errors.push(validationFeedback(error));
          }
        } catch {
          errors.push(ADD_FAILED);
        }
      }
      // Success is already saved and announced by the backend.
      feedback([...new Set(errors)].join(" "), false);
    });
    return queue;
  };
}
