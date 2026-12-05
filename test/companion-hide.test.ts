import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { CompanionHideButton } from "../src/renderer/companion-hide-button";

const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("hide control is a visible, focusable native button with keyboard activation", () => {
  const element = CompanionHideButton({ companion: async () => {} });
  assert.equal(element.type, "button");
  assert.equal(element.props.type, "button");
  assert.equal(element.props["aria-label"], "Hide Pebble");
  assert.equal(element.props.disabled, undefined);
  assert.equal(element.props.tabIndex, undefined);
  // Native Enter/Space activation produces click; no key handler cancels it.
  assert.equal(element.props.onKeyDown, undefined);
  const html = renderToStaticMarkup(element);
  assert.match(html, /<span aria-hidden="true">×<\/span>/);
  const css = read("src/renderer/styles.css");
  assert.match(
    css,
    /\.companion-hide\s*\{[^}]*pointer-events: auto;[^}]*-webkit-app-region: no-drag;/s,
  );
  assert.match(css, /\.companion-hide:focus-visible\s*\{[^}]*outline:/s);
});

test("pointer and keyboard-generated clicks hide immediately without drag or chat commands", () => {
  const commands: string[] = [];
  const element = CompanionHideButton({
    companion: (command) => {
      commands.push(command);
      // Delivery need not resolve before hide is requested.
      return new Promise<void>(() => {});
    },
  });
  let stopped = 0;
  const event = { stopPropagation: () => stopped++ };
  element.props.onMouseEnter();
  element.props.onPointerDown(event);
  assert.deepEqual(commands, ["pointer-on"]);
  element.props.onClick({ ...event, detail: 1 });
  element.props.onClick({ ...event, detail: 0 });
  element.props.onMouseLeave();
  assert.deepEqual(commands, ["pointer-on", "hide", "hide", "pointer-off"]);
  assert.equal(stopped, 3);
});

test("actual floating Companion mounts hide beside the avatar using existing visibility IPC", () => {
  const source = read("src/renderer/companion-screen.tsx");
  const file = ts.createSourceFile(
    "companion-screen.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const companion = file.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "Companion",
  );
  assert.ok(companion);
  const returned = companion.body?.statements.find(ts.isReturnStatement);
  assert.ok(
    returned?.expression && ts.isParenthesizedExpression(returned.expression),
  );
  const host = returned.expression.expression;
  assert.ok(ts.isJsxElement(host));
  const close = host.children.find(
    (node): node is ts.JsxSelfClosingElement =>
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(file) === "CompanionHideButton",
  );
  assert.ok(
    close,
    "close must be a direct host child, outside the draggable avatar button",
  );
  assert.equal(
    close.attributes.properties[0].getText(file),
    "companion={window.cobble.companion}",
  );
  const avatar = host.children.find(
    (node): node is ts.JsxElement =>
      ts.isJsxElement(node) &&
      node.openingElement.tagName.getText(file) === "button",
  );
  assert.ok(avatar);
  const avatarSource = avatar.getText(file);
  assert.match(avatarSource, /companion\("drag-start"/);
  assert.match(avatarSource, /setMenu\(\(open\) => !open\)/);
  assert.match(avatarSource, /<Pebble mode=\{mode\}/);
  assert.match(
    read("src/renderer/main.tsx"),
    /onClick=\{\(\) => void window\.cobble\.companion\("show"\)\}/,
  );
  assert.match(
    read("src/main/preload.ts"),
    /ipcRenderer\.invoke\("cobble:companion", command, point\)/,
  );
  const main = read("src/main/main.ts");
  assert.match(main, /command === "hide"\) companion\.hide\(\)/);
  assert.match(main, /command === "show"\) \{\s*companion\.showInactive\(\)/);
  assert.match(
    main,
    /label: "Show companion controls",\s*click: \(\) => companion\.showInactive\(\)/,
  );
});
