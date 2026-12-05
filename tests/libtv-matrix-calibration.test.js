// LibTV 网页实测校准（2026-12-05，实际拉线）：连接矩阵/分支标签/合成续接断言
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 300, height: 200 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}
const ok = (s, t) => S.validateConnectionTypes(node('a', s), node('b', t)).ok;
const branch = (s, t) => S.validateConnectionTypes(node('a', s), node('b', t)).branch;

test('libtv calibration: rejected pairs stay rejected', () => {
  assert.equal(ok('audio', 'image'), false, '音频->图片 ✗');
  assert.equal(ok('audio', 'text'), false, '音频->文本 ✗');
  assert.equal(ok('video', 'image'), false, '视频->图片 ✗');
  assert.equal(ok('image', 'audio'), true, '图片->音频 ✓（2026-12-05 用户裁定跟 LibTV 一样能连）');
  for (const t of ['video', 'text', 'image', 'audio', 'storyboard']) {
    assert.equal(ok('compose', t), false, '合成->' + t + ' ✗');
  }
  assert.equal(ok('storyboard', 'audio'), false, '分镜->音频 ✗');
  assert.equal(ok('account', 'storyboard'), false, '账号->分镜 ✗');
});

test('libtv final calibration: storyboard upstream is text/image/audio; video->storyboard rejected', () => {
  assert.equal(ok('text', 'storyboard'), true, '文本->分镜 ✓');
  assert.equal(ok('image', 'storyboard'), true, '图片->分镜 ✓');
  assert.equal(ok('audio', 'storyboard'), true, '音频->分镜 ✓');
  assert.equal(ok('video', 'storyboard'), false, '视频->分镜 ✗（最终实测 9 次全拒+菜单禁用）');
  assert.equal(branch('image', 'storyboard'), '参考定镜');
  assert.equal(branch('audio', 'storyboard'), '台词定镜');
  const ups = S.upstreamTypes(node('sb', 'storyboard'));
  for (const t of ['text', 'image', 'audio', 'upload']) {
    assert.ok(ups.includes(t), '分镜上游含 ' + t);
  }
  assert.ok(!ups.includes('video'), '分镜上游不含视频');
  // 分镜产出保留（我方分镜是产出镜头的节点，LibTV 脚本只进不出）
  assert.equal(ok('storyboard', 'image'), true);
  assert.equal(ok('storyboard', 'video'), true);
  assert.equal(ok('storyboard', 'text'), true);
});

test('libtv calibration: video->audio kept as extract-track; compose->compose film continuation', () => {
  assert.equal(ok('video', 'audio'), true, '视频->音频 ✓');
  assert.equal(branch('video', 'audio'), '提取音轨');
  assert.equal(ok('compose', 'compose'), true, '合成->合成 ✓');
  assert.equal(branch('compose', 'compose'), '成片续接');
  const bad = S.validateConnectionTypes(node('a', 'compose'), node('b', 'video'));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /成片续接/);
  const badSb = S.validateConnectionTypes(node('a', 'account'), node('b', 'storyboard'));
  assert.match(badSb.reason, /分镜上游只能是文本\/图片\/音频/);
});

test('libtv calibration: upload media kinds feed storyboard like their media type', () => {
  const upImg = node('u1', 'upload', { content: JSON.stringify({ mediaType: 'image' }) });
  const upVid = node('u2', 'upload', { content: JSON.stringify({ mediaType: 'video' }) });
  const upAud = node('u3', 'upload', { content: JSON.stringify({ mediaType: 'audio' }) });
  for (const u of [upImg, upAud]) {
    assert.equal(S.validateConnectionTypes(u, node('sb', 'storyboard')).ok, true, u.id + '->分镜 ✓');
  }
  assert.equal(S.validateConnectionTypes(upVid, node('sb', 'storyboard')).ok, false, '视频素材->分镜 ✗');
  assert.equal(S.validateConnectionTypes(upImg, node('a', 'audio')).ok, true, '图片素材->音频 ✓（用户裁定能连）');
});

test('libtv calibration: compose segments include upstream finished film', () => {
  const canvas = {
    nodes: [
      node('v1', 'video', { status: 'success', result: '/api/outputs/v1.mp4', durationSec: 5 }),
      node('c1', 'compose', { status: 'success', result: '/api/outputs/film1.mp4', content: JSON.stringify({ totalDuration: 12 }) }),
      node('c2', 'compose', { content: JSON.stringify({ segmentOrder: ['c1', 'v1'] }) }),
    ],
    edges: [
      { id: 'e1', source: 'v1', target: 'c2' },
      { id: 'e2', source: 'c1', target: 'c2' },
    ],
  };
  const got = S.collectComposeSegments(canvas, canvas.nodes[2]);
  assert.deepEqual(got.segments.map((s) => s.nodeId), ['c1', 'v1'], '上游成片按 segmentOrder 成段');
  assert.equal(got.segments[0].source, '/api/outputs/film1.mp4');
  assert.deepEqual(got.missing, []);
});

test('libtv calibration: matrix and branch labels consistent for new pairs', () => {
  assert.ok(S.CONNECTION_MATRIX.image.includes('storyboard'));
  assert.ok(S.CONNECTION_MATRIX.audio.includes('storyboard'));
  assert.ok(!S.CONNECTION_MATRIX.video.includes('storyboard'), '视频->分镜已撤销');
  assert.ok(!S.UPLOAD_DOWNSTREAM.video.includes('storyboard'), '视频素材->分镜已撤销');
  assert.deepEqual(S.CONNECTION_MATRIX.compose, ['compose']);
  assert.ok(S.CONNECTION_MATRIX.image.includes('audio'), '图片->音频已进矩阵（用户裁定）');
  assert.equal(S.branchLabel('image', 'audio'), '图片参考配乐');
  assert.equal(S.branchLabel('compose', 'compose'), '成片续接');
  assert.equal(S.branchLabel('image', 'storyboard'), '参考定镜');
});
