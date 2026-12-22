import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = name => readFile(new URL(`./${name}.tsx`, import.meta.url), 'utf8');

test('new, transient and saved main sessions share the Swarm toolbar and real RPC id', async () => {
  const shell = await source('AppShell');
  assert.match(shell, /const swarmAllowed = selectedSession\?\.relation\?\.kind !== "subagent";/);
  assert.equal(shell.match(/<SwarmControl\b/g)?.length, 1);
  assert.match(shell, /swarmDraftSession.key === newSessionDraftKey && swarmDraftSession.admin === adminName/);
  assert.match(shell, /swarmControl=\{swarmAllowed \? \(ensureNewSession\) => \([\s\S]*?sessionId=\{swarmSessionId\}\s+ensureNewSession=\{ensureNewSession\}/);
  const control = await source('SwarmControl');
  assert.match(control, /sessionId\?\?await ensureNewSession\(\)/);
  assert.match(control, /if\(!sessionId\)onReady\(id\)/);
  assert.match(control, /detail\?\.sessionId===sessionId[^\n]+onDispatch\(sessionId\)/);
  assert.match(shell, /handleSwarmDispatch[\s\S]*?activeNewSessionDraftKeyRef.current !== newSessionDraftKey[\s\S]*?rekeyDraft\(newSessionDraftKey, id\)[\s\S]*?handleSessionCreated\(/);
  const chat = await source('ChatWindow');
  assert.match(chat, /swarmControl=\{swarmControl\?\.\(ensureNewSession\)\}/);
  assert.match(chat, /swarmSessionId=\{swarmSessionId\}/);
  assert.match(chat, /data-swarm-host=\{swarmSessionId\}/);
});

test('new chat retains Extra alongside Ultra and Swarm', async () => {
  const chat = await source('ChatWindow');
  assert.match(chat, /extraOn=\{extraOn\}[^]*?onExtraToggle=\{\(on\) => \{ void toggleExtra\(on\); \}\}/);
  assert.match(await source('ChatInput'), /\{onExtraToggle && \([^]*?\{onUltraToggle && \([^]*?\{swarmControl\}/);
});

test('Swarm inserts verbatim and sits between Ultra and the model picker', async () => {
  const shell = await source('AppShell');
  assert.match(shell, /onInsert=\{\(text: string\) => chatInputRef.current\?\.insertText\(text, \{ verbatim: true \}\)\}/);
  const input = await source('ChatInput');
  assert.match(input, /const sep = !verbatim &&/);
  assert.match(input, /t\("chat.ultra"\)\}\s*<\/button>\s*\)\}\s*\{swarmControl\}\s*\{\/\* Model selector/);
});

test('session mentions use row metadata without opening history and preserve image mentions', async () => {
  const sidebar = await source('SessionSidebar');
  assert.match(sidebar, /\{pairLabel \?\? "MS"\}\s*<\/button>\s*\) : null\}\s*\{onSessionMention && !session.transient/);
  assert.match(sidebar, /onSessionMention && !session.transient/);
  assert.match(sidebar, /event.stopPropagation\(\);\s*onSessionMention\(session.id, title\);\s*\}\}/);
  const shell = await source('AppShell');
  assert.match(shell, /onSessionMention=\{showChat \? handleSessionMention : undefined\}/);
  const handler = shell.match(/const handleSessionMention = useCallback\([\s\S]*?\n  \},/)[0];
  assert.ok(handler.includes('chatInputRef.current?.insertText(`@session:${id} ${title'));
  assert.doesNotMatch(handler, /fetch\(|handleOpenSession|onSelectSession|sendMessage/);
  assert.match(shell, /onAtMention=\{showChat \? handleAtMention : undefined\}/);
});
