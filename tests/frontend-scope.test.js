'use strict';
// 前端作用域一致性：ProductionState IIFE 内部函数在 IIFE 外必须经 DS. 调用。
// 2026-12-08 教训：对话页代码裸调 makeApi/apiFetch → ReferenceError，
// 大脑会话面板全黑、消息发不出去，而后端接口一直正常。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const lines = html.split('\n');
const start = lines.findIndex((l) => l.includes('var ProductionState = (function'));
const end = lines.findIndex((l) => l.includes('var DS = ProductionState'));
assert.ok(start > 0 && end > start, 'ProductionState boundaries found');

const inside = lines.slice(start, end).join('\n');
const internalFns = new Set([...inside.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
// IIFE 外另有同名全局定义的函数不算内部函数
const outside = lines.slice(end).join('\n');
const outsideDefs = new Set([...outside.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));

test('no bare calls to ProductionState internals outside the IIFE', () => {
  const bad = [];
  lines.forEach((line, i) => {
    if (i <= end) return;
    for (const fn of internalFns) {
      if (outsideDefs.has(fn)) continue;
      const re = new RegExp('(^|[^._\\w$])' + fn + '\\s*\\(');
      if (re.test(line) && !line.includes('function ' + fn)) bad.push((i + 1) + ': ' + fn);
    }
  });
  assert.deepStrictEqual(bad, [], 'bare internal calls: ' + bad.join(', '));
});
