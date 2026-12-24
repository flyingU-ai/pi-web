import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function render(props) {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false, ...props,
    })),
  );
}

test("renders the Ultra toggle beside Plan and Extra and can be pressed", () => {
  const html = render({
    planOn: false,
    onPlanToggle() {},
    onPlanAdd: async () => null,
    onPlanRemove() {},
    onExtraToggle() {},
    onUltraToggle() {},
    ultraOn: true,
    ultraAvailable: true,
    ultraLimits: { maxConcurrent: 3, localMaxConcurrent: 1, maxSubagents: 6, maxDepth: 1, tokenBudget: 2_000_000, subagentMaxTurns: 20 },
  });
  assert.match(html, /aria-pressed="true"[^>]*title="[^"]*concurrency 3[^"]*max 6 subagents[^"]*depth 1[^"]*2\.0M tokens/);
  assert.match(html, />Ultra<\/button>/);
  assert.match(html, />Plan<\/button>/);
  assert.match(html, />Extra<\/button>/);
});

test("Ultra toggle is disabled when built-in subagents are unavailable", () => {
  const html = render({
    onUltraToggle() {},
    ultraAvailable: false,
    ultraOn: false,
  });
  assert.match(html, /disabled=""/);
  assert.match(html, />Ultra<\/button>/);
});
