import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { getRelativeFilePath } from "../lib/file-paths.ts";
import { buildAtMentionText } from "../lib/file-fuzzy.ts";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const image = source.slice(source.indexOf("function ImageViewer("), source.indexOf("function formatDuration("));

test("FileViewer forwards the chat mention callback to the image toolbar", () => {
  assert.match(source, /<ImageViewer\s[^>]*onAtMention=\{onAtMention\}/);
  assert.match(image, /function ImageViewer\(\{[^}]*\bonAtMention\b/);
});

test("image toolbar mentions the current file once without submitting", () => {
  const action = image.match(/\{(onAtMention && \([\s\S]*?<\/button>\s*\))\}/)?.[1];
  assert.ok(action);
  const { outputText } = ts.transpileModule(`return (filePath, cwd, onAtMention) => ${action};`, {
    compilerOptions: { jsx: ts.JsxEmit.React },
  });
  const render = new Function("React", "MentionIcon", "t", "getRelativeFilePath", outputText)(
    React, "mention-icon", (key) => key, getRelativeFilePath,
  );
  assert.equal(render("/project/a.png", "/project"), undefined);
  const inserts = [];
  const mention = (path, isDir) => inserts.push(buildAtMentionText(path, isDir));
  for (const name of ["a.png", "assets/new image.jpg"]) {
    const button = render(`/project/${name}`, "/project", mention);
    assert.equal(button.type, "button");
    assert.equal(button.props.type, "button");
    assert.equal(button.props.children.type, "mention-icon");
    button.props.onClick();
  }
  assert.deepEqual(inserts, ["@a.png ", '@"assets/new image.jpg" ']);
});
