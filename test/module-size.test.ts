import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const lines = (file: string) => readFileSync(file, "utf8").split(/\r?\n/).length;

test("the desktop screen is split into components per screen", () => {
  assert.ok(lines("src/renderer/main.tsx") < 800, `main.tsx has ${lines("src/renderer/main.tsx")} lines`);
  for (const file of ["teams-screen.tsx", "chat-screen.tsx", "companion-screen.tsx", "floating-chat.tsx", "workspace-modal.tsx", "mini-chat.tsx", "profile-form.tsx", "ide-connections.tsx", "app-shared.tsx", "app-hooks.ts"])
    assert.ok(readdirSync("src/renderer").includes(file), file);
});

test("the service is split into domain modules behind the same public methods", () => {
  assert.ok(lines("src/core/service.ts") < 1500, `service.ts has ${lines("src/core/service.ts")} lines`);
  const modules = readdirSync("src/core").filter((f) => /^service-[\w-]+\.ts$/.test(f));
  assert.ok(modules.length >= 6, modules.join(", "));
  for (const m of modules) assert.ok(lines(`src/core/${m}`) <= 1200, `${m} has ${lines(`src/core/${m}`)} lines`);
});
