import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = name => readFile(new URL(`./${name}.tsx`, import.meta.url), 'utf8');

test('only persistent main sessions mount one toolbar SwarmControl', async () => {
  const shell = await source('AppShell');
  assert.match(shell, /import \{ SwarmControl \} from "\.\/SwarmControl"/);
  assert.match(shell, /const swarmSession = selectedSession && !selectedSession.transient && selectedSession.relation\?\.kind !== "subagent"/);
  assert.equal(shell.match(/<SwarmControl\b/g)?.length, 1);
  assert.match(shell, /swarmSession && \(\s*<SwarmControl\s+key=\{swarmSession.id\}\s+sessionId=\{swarmSession.id\}\s+onOpen=\{handleOpenSession\}/);
  assert.doesNotMatch(shell, /SessionTasks|swarmDraft|swarmNonce|onSwarm/);
});

test('Swarm inserts verbatim and sits between Ultra and the model picker', async () => {
  const shell = await source('AppShell');
  assert.match(shell, /onInsert=\{\(text: string\) => chatInputRef.current\?\.insertText\(text, \{ verbatim: true \}\)\}/);
  const input = await source('ChatInput');
  assert.match(input, /const sep = !verbatim &&/);
  assert.match(input, /t\("chat.ultra"\)\}\s*<\/button>\s*\)\}\s*\{swarmControl\}\s*\{\/\* Model selector/);
  assert.match(await source('ChatWindow'), /swarmControl=\{swarmControl\}/);
  assert.match(shell, /<ChatWindow\s[^]*?swarmControl=\{swarmSession/);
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
