// Run: node scripts/check-desk-window-portal.cjs
// The window's view as a portal: painted in a far and a near layer with landscape to spare
// round the pane, and looked up by screen position so the slanted overview doesn't squash it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const THREE = require('three');

const viewSource = fs.readFileSync(path.join(__dirname, '../src/features/desk3d/textures/windowView.js'), 'utf8');
const roomSource = fs.readFileSync(path.join(__dirname, '../src/features/desk3d/scene/room.js'), 'utf8');

// A canvas that counts what's drawn on it and checks every coordinate is finite
function recorder() {
  const calls = [];
  let depth = 0;
  const ctx = new Proxy({ canvas: {} }, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'save') return () => { depth++; calls.push(['save']); };
      if (key === 'restore') return () => { assert.ok(depth > 0, 'restore without save'); depth--; calls.push(['restore']); };
      return (...args) => {
        args.filter((v) => typeof v === 'number').forEach((v) => assert.ok(Number.isFinite(v), `finite ${String(key)}`));
        calls.push([key, ...args]);
        if (String(key).startsWith('create')) return { addColorStop() {} };
      };
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  return { ctx, calls, depth: () => depth };
}
const scratch = recorder();
const { drawWindowView } = vm.runInNewContext(viewSource.replace(/export /g, '') + '; ({ drawWindowView })', {
  document: { createElement: () => ({ getContext: () => scratch.ctx }) },
});
const drawn = (calls) => calls.filter(([k]) => ['fill', 'stroke', 'fillRect', 'drawImage'].includes(k)).length;

for (const time of ['morning', 'day', 'evening', 'night']) {
  for (const rain of [0, 0.8]) {
    const opts = { t: 9, time, rain, margin: [0.25, 0.2] };
    const all = recorder();
    const far = recorder();
    const near = recorder();
    drawWindowView(all.ctx, 1500, 1120, opts);
    scratch.calls.length = 0;
    drawWindowView(far.ctx, 1500, 1120, { ...opts, front: near.ctx });
    if (rain) {
      const sources = scratch.calls.filter(([key]) => key === 'drawImage').map(([, canvas]) => canvas);
      assert.deepEqual(sources, [far.ctx.canvas, near.ctx.canvas], 'rain refracts both real layers once');
    }
    [all, far, near].forEach((r) => assert.equal(r.depth(), 0, `${time}: canvas state balanced`));
    // the pane sits inside the margin: everything is shifted in by the margin's width
    const shift = far.calls.find(([k]) => k === 'translate');
    assert.deepEqual(shift.slice(1).map((v) => Math.round(v)), [250, 160], `${time}: painted ${0.25} and ${0.2} of the pane in from the canvas edge`);
    // the two layers split the painting between them rather than each doing it all
    assert.ok(drawn(far.calls) > 0 && drawn(near.calls) > 0, `${time}: both layers paint something`);
    assert.ok(drawn(far.calls) < drawn(all.calls) && drawn(near.calls) < drawn(all.calls), `${time}: neither layer paints the whole view`);
    // the near layer starts from a clear canvas, so the far one shows through it
    assert.equal(near.calls[1]?.[0], 'clearRect', `${time}: the near layer clears its canvas first`);
    assert.ok(!far.calls.some(([k]) => k === 'clearRect'), `${time}: the far layer is opaque`);
  }
}

// The room paints both layers into the one view, and the shader reads it by screen position
assert.match(roomSource, /drawWindowView\(viewFar.ctx, viewW, viewH, .*front: viewNear.ctx/, 'one paint for both layers');
assert.match(roomSource, /replace\("#include <project_vertex>"/, 'the vertex shader works out the portal coordinates');
assert.match(roomSource, /replace\("#include <map_fragment>"/, 'the fragment shader lays the near layer over the far one');
assert.match(roomSource, /mvPosition\.xy - portalCentre/, 'looked up by where each point sits on screen, not on the glass');
assert.match(roomSource, /const portalDepth = new THREE\.Vector2\(([\d.]+), ([\d.]+)\)/, 'each layer has its own depth');
const [, farDepth, nearDepth] = roomSource.match(/const portalDepth = new THREE\.Vector2\(([\d.]+), ([\d.]+)\)/).map(Number);
const [, reachX, reachY] = roomSource.match(/const portalReach = new THREE\.Vector2\(([\d.]+), ([\d.]+)\)/).map(Number);
const [, marginX, marginY] = roomSource.match(/const VIEW_MARGIN = \[([\d.]+), ([\d.]+)\]/).map(Number);
assert.ok(farDepth > nearDepth, 'the far layer slides further behind the frame than the near one');
assert.ok(farDepth * reachX < marginX && farDepth * reachY < marginY, 'the furthest slide stays inside the painted margin');
assert.match(roomSource, /const windowView = portalView;/, 'the room still hands the view on as windowView');

// Run the upload callback across a camera cut and the normal 30 Hz repaint.
// Every corner sampled by the vertex shader must have fresh texels at both depths.
{
  const viewW = 1512, viewH = 1164;
  const GLASS = { x: 2.8, y: 2.425 };
  const portalView = { modelViewMatrix: new THREE.Matrix4(), userData: {} };
  const viewMaterial = {};
  const canvasTexture = () => ({ canvas: {}, ctx: { drawImage() {} }, texture: {} });
  const viewFar = canvasTexture(), viewNear = canvasTexture();
  let draws = 0, uploads = 0;
  const renderer = {
    capabilities: { isWebGL2: true },
    getDrawingBufferSize(size) { size.set(2880, 1800); },
    copyTextureToTexture(offset, patch) {
      uploads++;
      assert.ok(offset.x >= 0 && offset.y >= 0 && offset.x + patch.image.width <= viewW && offset.y + patch.image.height <= viewH);
    },
  };
  const code = roomSource.slice(roomSource.indexOf('  const patch = canvasTexture('), roomSource.indexOf('  runtime.core.redrawers.push'));
  vm.runInNewContext(code, {
    THREE, portalView, viewMaterial, viewFar, viewNear, viewW, viewH, VIEW_PX: 150, GLASS,
    portalReach: new THREE.Vector2(reachX, reachY), portalDepth: new THREE.Vector2(farDepth, nearDepth),
    dayPart: () => 'day', outside: {}, VIEW_MARGIN: [marginX, marginY], easeViewGrade() {},
    drawWindowView() { draws++; }, runtime: { core: { track() {} } },
    canvasTexture() { const patch = canvasTexture(); patch.texture.image = patch.canvas; return patch; },
  });
  const render = () => viewMaterial.onBeforeRender(renderer, null, { top: 6, bottom: -6, zoom: 1 });
  render();
  assert.ok(viewFar.texture.needsUpdate && viewNear.texture.needsUpdate, 'first upload is complete');
  portalView.userData.tex.redraw();
  render();
  assert.equal(uploads, 2);
  render();
  assert.equal(uploads, 2, 'a stationary view reuses its patches between paints');
  for (const angle of [-1.2, -0.7, 0, 0.65, 1.2]) {
    const m = portalView.modelViewMatrix.makeRotationFromEuler(new THREE.Euler(-0.35, angle, 0));
    render();
    const look = new THREE.Vector3(0, 0, -1).transformDirection(m.clone().transpose());
    for (const [layer, depth] of [[viewFar, farDepth], [viewNear, nearDepth]]) {
      const { left, right, bottom, top } = layer.patch;
      for (const x of [-GLASS.x, GLASS.x]) for (const y of [-GLASS.y, GLASS.y]) {
        const point = new THREE.Vector3(x, y, 0).applyMatrix4(m);
        const slide = (v, reach) => THREE.MathUtils.clamp(v / Math.max(-look.z, 0.2), -reach, reach) * depth;
        const u = THREE.MathUtils.clamp(viewW / 2 + 150 * (point.x + 2 * GLASS.x * slide(look.x, reachX)), 0, viewW);
        const v = THREE.MathUtils.clamp(viewH / 2 + 150 * (point.y + 2 * GLASS.y * slide(look.y, reachY)), 0, viewH);
        assert.ok(u >= left && u <= right && v >= bottom && v <= top, 'the patch includes every visible corner');
      }
    }
  }
  assert.equal(draws, 2, 'camera changes reuse the latest painting');
  assert.ok(uploads > 2, 'a camera cut refreshes the newly exposed area');
}

// Painted in the room's calm style and graded to the room's light, least of all by day
assert.match(roomSource, /margin: VIEW_MARGIN, calm: true/, 'the room paints the view in the calm style');
const grades = Object.fromEntries([...roomSource.matchAll(/(morning|day|evening|night): \[new THREE\.Color\("(#[0-9a-f]{6})"\), ([\d.]+), ([\d.]+)\]/g)]
  .map(([, part, , amount, saturation]) => [part, { amount: Number(amount), saturation: Number(saturation) }]));
assert.deepEqual(Object.keys(grades).sort(), ['day', 'evening', 'morning', 'night'], 'a grade for every part of the day');
for (const [part, { amount, saturation }] of Object.entries(grades)) {
  assert.ok(amount > 0 && amount < 1 && saturation > 0.6 && saturation < 1, `${part}: a light grade, not a wash`);
  if (part !== 'day') assert.ok(grades.day.saturation > saturation, `day keeps more colour than ${part}`);
}
assert.match(roomSource, /portalColor = mix\(vec3\(portalLuma\), portalColor, uGradeSaturation\)/, 'the shader desaturates toward luminance');

// The calm style drops the hard offset shadows and the sun's rays
const calm = recorder();
const classic = recorder();
drawWindowView(calm.ctx, 960, 600, { t: 3, time: 'day', calm: true });
drawWindowView(classic.ctx, 960, 600, { t: 3, time: 'day' });
assert.equal(calm.depth(), 0, 'calm: canvas state balanced');
const offsets = (calls) => calls.filter(([k, x, y]) => k === 'translate' && x > 0 && x === y && x < 10).length;
assert.ok(offsets(calm.calls) < offsets(classic.calls), 'calm drops the hard offset shadows');
assert.ok(drawn(calm.calls) < drawn(classic.calls), 'calm paints less: no rays, no shadow copies');

// Static plates (hills, village, near shore) cache across frames and invalidate on mood/rain changes
{
  const plates = [];
  class MockPath2D { moveTo() {} lineTo() {} bezierCurveTo() {} closePath() {} }
  const makeSized = (w, h) => {
    const rec = recorder();
    rec.ctx.canvas.width = w;
    rec.ctx.canvas.height = h;
    return rec;
  };
  const { drawWindowView: cachedDraw } = vm.runInNewContext(viewSource.replace(/export /g, '') + '; ({ drawWindowView })', {
    Path2D: MockPath2D,
    document: { createElement: () => { const p = makeSized(0, 0); plates.push(p); return { get width() { return p.ctx.canvas.width; }, set width(v) { p.ctx.canvas.width = v; }, get height() { return p.ctx.canvas.height; }, set height(v) { p.ctx.canvas.height = v; }, getContext: () => p.ctx }; } },
  });
  const far1 = makeSized(960, 600), near1 = makeSized(960, 600);
  cachedDraw(far1.ctx, 960, 600, { t: 1, time: 'day', calm: true, front: near1.ctx });
  const firstPlateOps = plates.reduce((n, p) => n + p.calls.length, 0);
  assert.ok(firstPlateOps > 100, 'first frame rasterizes static landscape plates');
  const far2 = makeSized(960, 600), near2 = makeSized(960, 600);
  cachedDraw(far2.ctx, 960, 600, { t: 2, time: 'day', calm: true, front: near2.ctx });
  assert.equal(plates.reduce((n, p) => n + p.calls.length, 0), firstPlateOps, 'subsequent frames reuse cached plates without re-stroking');
  cachedDraw(far2.ctx, 960, 600, { t: 3, time: 'night', calm: true, front: near2.ctx });
  assert.ok(plates.reduce((n, p) => n + p.calls.length, 0) > firstPlateOps, 'mood change invalidates static plates');
}


console.log('Window portal: two layers with a margin, split painting, screen-space lookup, slides inside the margin, calm style and grade passed.');
