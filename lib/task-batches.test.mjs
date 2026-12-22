import test from 'node:test';
import assert from 'node:assert/strict';
import { taskBatches, beijingStart } from './task-batches.ts';

const batch = (paths, size = 2) => taskBatches({ paths, size, instruction: '检查字段' });

test('清单按首次出现顺序去重，保留路径内部空格', () => {
  const result = batch(' a b \r\n\nb\na b\nc');
  assert.equal(result.duplicates, 1);
  assert.equal(result.count, 3);
  assert.equal(result.tasks.length, 2);
  assert.match(result.tasks[0], /\na b\nb$/);
  assert.match(result.tasks[1], /\nc$/);
  for (const task of result.tasks) assert.match(task, /只读复核.*\n检查字段/);
});

test('计入提示文本，满 4000 字符自动换批，超长不部分提交', () => {
  const path = 'x'.repeat(4001 - batch('x').tasks[0].length);
  const result = batch(`${path}\ny`);
  assert.equal(result.tasks[0].length, 4000);
  assert.equal(result.tasks.length, 2);
  assert.deepEqual(batch(`y\n${path}x`).tasks, []);
});

test('限制 200 批并拒绝无效批量', () => {
  const paths = Array.from({ length: 200 }, (_, i) => i).join('\n');
  assert.equal(batch(paths, 1).tasks.length, 200);
  assert.match(batch(paths + '\nx', 1).error, /200/);
  for (const size of [0, -1, 1.5, NaN]) assert.ok(batch(paths, size).error);
});

test('独立任务保留重复行，不添加提示', () => {
  assert.deepEqual(taskBatches({ lines: ' a\n\na ' }).tasks, ['a', 'a']);
  assert.ok(taskBatches({ lines: 'a\n'.repeat(201) }).error);
  assert.ok(taskBatches({ lines: 'a'.repeat(4001) }).error);
});

test('北京时间跨日，拒绝过期及空值', () => {
  const value = '2030-01-01T01:30';
  const iso = '2029-12-31T17:30:00.000Z';
  assert.equal(beijingStart(value, 0), iso);
  assert.equal(beijingStart(value, Date.parse(iso)), undefined);
  assert.equal(beijingStart('', 0), undefined);
});
