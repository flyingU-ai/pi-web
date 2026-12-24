import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const sidebar = await read('./SessionSidebar.tsx');
const hook = await read('../hooks/useAgentSession.ts');

test('same-cwd drafts claim only their real IDs, once, even out of order', () => {
  const start = sidebar.slice(sidebar.indexOf('const startDraft ='), sidebar.indexOf('const handleNewSession ='));
  const handler = sidebar.slice(sidebar.indexOf('const onPromoted ='), sidebar.indexOf('window.addEventListener("pi:session-promoted"'));
  const js = ts.transpile(`${start}\n${handler}`, { target: ts.ScriptTarget.ES2022 });
  const keys = [];
  let assignments = { existing: 'manual' };
  const { startDraft, onPromoted } = Function('useCallback', 'pendingFolders', 'folders', 'onNewSession', 'setFolderAssignments', 'assignSessionFolder',
    `${js}\nreturn {startDraft, onPromoted}`)(fn => fn, { current: new Map() }, [{id:'a'}, {id:'b'}],
    (id, cwd) => keys.push(`new:${id}:${cwd}`), fn => { assignments = fn(assignments); },
    (prev, id, folder) => ({ ...prev, [id]: folder }));
  for (const folder of ['a', 'b', 'a', 'deleted']) startDraft('/shared', folder);
  const promote = (draftKey, sessionId) => onPromoted({ detail: { draftKey, sessionId } });
  promote('new:other:/shared', 'unrelated');
  promote(keys[1], 'real-b');
  promote(keys[0], 'real-a');
  promote(keys[0], 'duplicate');
  promote(keys[2], 'existing');
  promote(keys[3], 'removed');
  assert.deepEqual(assignments, { existing: 'manual', 'real-a': 'a', 'real-b': 'b' });
  assert.match(hook, /CustomEvent\("pi:session-promoted", \{\s*detail: \{ draftKey: provisionalDraftKey, sessionId: sid \}/);
  assert.doesNotMatch(sidebar, /pending\.knownIds/);
});

test('tree rows keep status independent of count and time, dropping units first on narrow rows', () => {
  const row = sidebar.slice(sidebar.indexOf('{isTree && ('), sidebar.indexOf('{/* Collapse toggle'));
  assert.match(row, /RunningSessionIndicator.*UnreadSessionIndicator.*: null\}/);
  assert.match(row, /detailsPending.*messageCount.* msg[\s\S]*formatAbsoluteTime.*formatRelativeTime/);
  assert.match(sidebar, /@container session-row .*205px.*session-msg-unit.*none/);
  assert.match(sidebar, /@container session-row .*175px.*session-row-count.*none/);
});

test('session mentions use row metadata without opening history and preserve image mentions', async () => {
  assert.match(sidebar, /\{pairLabel \?\? "MS"\}\s*<\/button>\s*\) : null\}\s*\{onSessionMention && !session.transient/);
  assert.match(sidebar, /event.stopPropagation\(\);\s*onSessionMention\(session.id, title\);\s*\}\}/);
  const shell = await read('./AppShell.tsx');
  assert.match(shell, /onSessionMention=\{showChat \? handleSessionMention : undefined\}/);
  const handler = shell.match(/const handleSessionMention = useCallback\([\s\S]*?\n  \},/)[0];
  assert.ok(handler.includes('chatInputRef.current?.insertText(`@session:${id} ${title'));
  assert.doesNotMatch(handler, /fetch\(|handleOpenSession|onSelectSession|sendMessage/);
  assert.match(shell, /onAtMention=\{showChat \? handleAtMention : undefined\}/);
});
