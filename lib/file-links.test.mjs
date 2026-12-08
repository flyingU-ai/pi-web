import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-links.ts");
}

test("opens local files for plain, Command, and Ctrl left clicks", async () => {
  const { shouldOpenLocalFileInApp } = await loadSubject();
  const click = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };

  assert.equal(shouldOpenLocalFileInApp(click), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, metaKey: true }), true);
  assert.equal(shouldOpenLocalFileInApp({ ...click, ctrlKey: true }), true);
});

test("leaves secondary modified and non-left clicks to the browser", async () => {
  const { shouldOpenLocalFileInApp } = await loadSubject();
  const click = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };

  assert.equal(shouldOpenLocalFileInApp({ ...click, shiftKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, altKey: true }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, button: 1 }), false);
  assert.equal(shouldOpenLocalFileInApp({ ...click, defaultPrevented: true }), false);
});

test("resolves absolute markdown file links and strips line suffixes", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref(
      "/home/me/project/components/MarkdownBody.tsx:36",
      "/home/me/project",
    ),
    "/home/me/project/components/MarkdownBody.tsx",
  );
});

test("resolves absolute file links outside cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref(
      "/home/me/.codex/config.toml:12",
      "/home/me/project",
    ),
    "/home/me/.codex/config.toml",
  );
});

test("resolves relative markdown file links against cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("components/AppShell.tsx#L42", "/home/me/project"),
    "/home/me/project/components/AppShell.tsx",
  );
});

test("does not let relative links escape cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("../outside.md", "/home/me/project"),
    null,
  );
});

test("resolves preview links from the file directory within the project root", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("../file.js", "/home/me/project/docs/nested", "/home/me/project"),
    "/home/me/project/docs/file.js",
  );
  assert.equal(
    resolveLocalFileHref("../../../outside.js", "/home/me/project/docs/nested", "/home/me/project"),
    null,
  );
});

test("does not treat app or external URLs as file links", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(resolveLocalFileHref("/api/files/home/me/project/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("https://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("ftp://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("//example.com/a.ts", "/home/me/project"), null);
});

test("decodes file URL paths once after parsing URL delimiters", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  for (const [href, expected] of [
    ["file:///home/me/project/C%23/report.html", "/home/me/project/C#/report.html"],
    ["file:///home/me/project/report%3F.html", "/home/me/project/report?.html"],
    ["file:///home/me/project/report%2520.html", "/home/me/project/report%20.html"],
    ["file:///home/me/project/report%20one.html?raw=1#L10", "/home/me/project/report one.html"],
    ["file:///C:/Users/me/C%23/report%2520.html", "C:/Users/me/C#/report%20.html"],
    ["file://server/share/C%23/report%2520.html", "//server/share/C#/report%20.html"],
  ]) {
    assert.equal(resolveLocalFileHref(href, "/home/me/project"), expected, href);
  }
});

test("resolves Windows file URLs without a synthetic leading slash", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("file:///C:/Users/me/project/file.txt:10", "C:/Users/me/project"),
    "C:/Users/me/project/file.txt",
  );
});

test("resolves UNC file URLs and backslash UNC paths", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("file://server/share/project/file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
  assert.equal(
    resolveLocalFileHref("\\\\server\\share\\project\\file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
});

test("links inline code only for absolute and virtual code paths", async () => {
  const { indexInlineFileMentions, inlineCodeFilePath } = await loadSubject();
  const cwd = "/dataset/coco_fu/AgentSMarkDatePoolv2";
  const markdown = [
    "`/dataset/coco_fu/AgentSMarkDatePoolv2/.agent/code/home/LitDeepFlow/AIG_X1_U17C2A11_TARGET.md`",
    "`code/home/LitDeepFlow/AGENTS.md`",
    "`AIG_X1_U17C2A11_TARGET.md`",
    "`src/detectprompt.cpp`",
    "`PROMPTDET_X1=1`",
    "`code/home/...`",
    "`code/flyingu/home/LitDeepFlow/export/U17_C2_A11/`",
  ].join("\n");
  const mentions = indexInlineFileMentions(markdown, cwd);

  assert.equal(
    inlineCodeFilePath(
      "/dataset/coco_fu/AgentSMarkDatePoolv2/.agent/code/home/LitDeepFlow/AIG_X1_U17C2A11_TARGET.md",
      cwd,
      mentions,
    ),
    "/dataset/coco_fu/AgentSMarkDatePoolv2/.agent/code/home/LitDeepFlow/AIG_X1_U17C2A11_TARGET.md",
  );
  assert.equal(
    inlineCodeFilePath("code/home/LitDeepFlow/AGENTS.md", cwd, mentions),
    "/dataset/coco_fu/AgentSMarkDatePoolv2/code/home/LitDeepFlow/AGENTS.md",
  );
  assert.equal(
    inlineCodeFilePath("AIG_X1_U17C2A11_TARGET.md", cwd, mentions),
    "/dataset/coco_fu/AgentSMarkDatePoolv2/.agent/code/home/LitDeepFlow/AIG_X1_U17C2A11_TARGET.md",
  );
  assert.equal(inlineCodeFilePath("src/detectprompt.cpp", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("PROMPTDET_X1=1", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("code/home/...", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("code/flyingu/home/LitDeepFlow/export/U17_C2_A11/", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("ea10884", cwd, mentions), null);
});

test("joins short names to the shared code/home directory", async () => {
  const { indexInlineFileMentions, inlineCodeFilePath } = await loadSubject();
  const cwd = "/dataset/coco_fu/AgentSMarkDatePoolv2";
  const markdown = [
    "实际 `code/home/LitDeepFlow/`：",
    "- **`AIG_X1_U17C2A11_TARGET.md`**",
    "- **`AGENTS.md`**",
    "`code/home/LitDeepFlow/export/U17_C2_A11/`",
    "`src/detectprompt.cpp`",
    "`X1_SOTA_hn30_ep24_rope1/`",
  ].join("\n");
  const mentions = indexInlineFileMentions(markdown, cwd);
  const home = `${cwd}/code/home/LitDeepFlow`;

  assert.equal(
    inlineCodeFilePath("AIG_X1_U17C2A11_TARGET.md", cwd, mentions),
    `${home}/AIG_X1_U17C2A11_TARGET.md`,
  );
  assert.equal(inlineCodeFilePath("AGENTS.md", cwd, mentions), `${home}/AGENTS.md`);
  assert.equal(inlineCodeFilePath("code/home/LitDeepFlow/", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("src/detectprompt.cpp", cwd, mentions), null);
  assert.equal(inlineCodeFilePath("X1_SOTA_hn30_ep24_rope1/", cwd, mentions), null);
});

test("does not join a short name when code directories do not share a folder under code/home", async () => {
  const { indexInlineFileMentions, inlineCodeFilePath } = await loadSubject();
  const cwd = "/dataset/coco_fu/AgentSMarkDatePoolv2";
  const unrelated = "`code/home/LitDeepFlow/` `code/home/other/` `AGENTS.md`";
  const onlyHome = "`code/home/` `AGENTS.md`";

  assert.equal(inlineCodeFilePath("AGENTS.md", cwd, indexInlineFileMentions(unrelated, cwd)), null);
  assert.equal(inlineCodeFilePath("AGENTS.md", cwd, indexInlineFileMentions(onlyHome, cwd)), null);
});

test("leaves a bare filename unlinked when two directories use it", async () => {
  const { indexInlineFileMentions, inlineCodeFilePath } = await loadSubject();
  const cwd = "/dataset/coco_fu/AgentSMarkDatePoolv2";
  const markdown = "`code/home/LitDeepFlow/AGENTS.md` `code/home/other/AGENTS.md` `AGENTS.md`";
  const mentions = indexInlineFileMentions(markdown, cwd);

  assert.equal(inlineCodeFilePath("AGENTS.md", cwd, mentions), null);
  assert.equal(
    inlineCodeFilePath("code/home/LitDeepFlow/AGENTS.md", cwd, mentions),
    "/dataset/coco_fu/AgentSMarkDatePoolv2/code/home/LitDeepFlow/AGENTS.md",
  );
});

test("reads the PDF page fragment from markdown links", async () => {
  const { parsePdfPageFragment } = await loadSubject();

  assert.equal(parsePdfPageFragment("/api/files/report.pdf?type=read#page=12"), 12);
  assert.equal(parsePdfPageFragment("file:///home/me/report.pdf#page=7"), 7);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#PAGE=3"), 3);
});

test("ignores fragments that are not a PDF page selector", async () => {
  const { parsePdfPageFragment } = await loadSubject();

  assert.equal(parsePdfPageFragment(undefined), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf"), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#L42"), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#page=0"), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#page=-1"), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#page=abc"), null);
  assert.equal(parsePdfPageFragment("/home/me/report.pdf#page=12&zoom=100"), null);
});
