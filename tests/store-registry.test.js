'use strict';
// 存储注册一致性：代码里用到的每个 store 名字都必须在 FILES 注册。
// 2026-12-08 教训：brain/relay 未注册 → 文件存储 resolveFile 返回 undefined →
// 许愿消息全丢、接力标记静默失败，而内存存储的测试全过。静态检查堵死这一类。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('every store name used in server.js is registered in FILES', () => {
  const filesBlock = src.match(/const FILES = \{([\s\S]*?)\};/);
  assert.ok(filesBlock, 'FILES block found');
  const registered = new Set([...filesBlock[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]));
  const used = new Set([...src.matchAll(/store\.(?:load|save|exists|remove)\('([a-z]+)/g)].map((m) => m[1]));
  for (const name of used) {
    assert.ok(registered.has(name), `store name "${name}" is used but not registered in FILES`);
  }
});

test('every FILES entry has a seed or is a legacy section file', () => {
  const seedsBlock = src.match(/const SEEDS = \{([\s\S]*?)\};/);
  assert.ok(seedsBlock, 'SEEDS block found');
  const seeded = new Set([...seedsBlock[1].matchAll(/(\w+):/g)].map((m) => m[1]));
  const filesBlock = src.match(/const FILES = \{([\s\S]*?)\};/);
  const registered = [...filesBlock[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
  const legacy = new Set(['video', 'image', 'canvas', 'projects']);
  for (const name of registered) {
    assert.ok(seeded.has(name) || legacy.has(name), `FILES entry "${name}" has no seed`);
  }
});
