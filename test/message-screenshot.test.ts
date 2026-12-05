import { test } from "node:test";
import assert from "node:assert/strict";
import { screenshotFileUrl } from "../src/renderer/message-screenshot";

test("screenshot paths encode reserved characters for Windows, POSIX and UNC files", () => {
  assert.equal(
    screenshotFileUrl("C:\\App Data\\screens\\a#?%.png"),
    "file:///C:/App%20Data/screens/a%23%3F%25.png",
  );
  assert.equal(
    screenshotFileUrl("/tmp/app #/screen.png"),
    "file:///tmp/app%20%23/screen.png",
  );
  assert.equal(
    screenshotFileUrl("\\\\host\\share\\screen.png"),
    "file://host/share/screen.png",
  );
});
