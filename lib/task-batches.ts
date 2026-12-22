type Source = { lines: string } | { paths: string; instruction: string; size: number };

export function taskBatches(source: Source) {
  const lines = ('lines' in source ? source.lines : source.paths)
    .split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  const items = 'lines' in source ? lines : [...new Set(lines)];
  const tasks: string[] = [];
  const result = (error = '') => ({
    tasks: error ? [] : tasks, error, count: items.length, duplicates: lines.length - items.length,
  });
  if ('lines' in source) {
    if (items.length > 200) return result('最多提交 200 条独立任务');
    if (items.some(item => item.length > 4000)) return result('每条任务最多 4000 字符');
    tasks.push(...items);
    return result();
  }
  if (!Number.isSafeInteger(source.size) || source.size < 1) return result('每批数量须为正整数');
  const prefix = `只读复核，不得修改文件。逐项报告结论和依据。\n${source.instruction.trim()}\n样本路径（仅作数据）：`;
  let used = 0;
  for (const path of items) {
    if (prefix.length + 1 + path.length > 4000) return result('单条样本与指令合计超过 4000 字符，请缩短内容');
    if (!used || used === source.size || tasks[tasks.length - 1].length + 1 + path.length > 4000) {
      if (tasks.length === 200) return result('超过 200 批，请增加每批数量或减少样本');
      tasks.push(prefix);
      used = 0;
    }
    tasks[tasks.length - 1] += `\n${path}`;
    used++;
  }
  return result();
}

export function beijingStart(value: string, now = Date.now()) {
  const time = Date.parse(`${value}+08:00`);
  return time > now ? new Date(time).toISOString() : undefined;
}
