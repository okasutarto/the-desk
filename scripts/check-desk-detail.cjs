// Run: node scripts/check-desk-detail.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const THREE = require('three');
const read = name => fs.readFileSync(path.join(__dirname, '../src/features/desk3d/scene', name + '.js'), 'utf8');
const scene = new THREE.Scene();
const runtime = {
  options: {}, keyboard: { MAT_TOP: 0 },
  core: {
    scene, track: v => v, toon: color => new THREE.MeshToonMaterial({ color }),
    mesh: (g, m, options) => Object.assign(new THREE.Mesh(g, m), { hull: options?.hull }),
    register() {}, noRaycast() {},
  },
};
const cat = read('cat');
const belly = vm.runInNewContext(cat.slice(cat.indexOf('  const STRIPE ='), cat.indexOf('  catBody.add(belly)')) + '; belly', {
  THREE, runtime, fur: runtime.core.toon(0xffffff), furDark: runtime.core.toon(0x333333), furStriped: runtime.core.toon(0xffffff),
});
assert.equal(belly.geometry.attributes.color.count, 129 * 81, 'preserve the full tabby grid');
assert.ok(belly.hull.index.count < belly.geometry.index.count / 3);
for (const g of [belly.geometry, belly.hull]) g.computeBoundingBox();
assert.ok(belly.geometry.boundingBox.equals(belly.hull.boundingBox), 'ink retains the same silhouette extents');

const mouse = vm.runInNewContext(read('mouse').replace(/^import .*;$/gm, '').replace('export function', 'function') + '; createMouse(runtime).mouse', {
  THREE, runtime, DEVICE_FINISHES: { mouse: { finishes: {} } },
});
mouse.position.setScalar(0);
mouse.rotation.set(0, 0, 0);
for (const part of mouse.children) if (part.userData.scale) part.scale.copy(part.userData.scale).multiplyScalar(1.25);
assert.ok(mouse.userData.pickBox.containsBox(new THREE.Box3().setFromObject(mouse, true)), 'include the animated tail');
const shell = mouse.getObjectByName('mouse-shell').geometry;
shell.computeBoundingBox();
assert.equal(shell.boundingBox.max.z - shell.boundingBox.min.z, 1.25);
assert.ok([...shell.attributes.normal.array].every(Number.isFinite));
console.log('Cat markings, ink extents, mouse dimensions and animated picking bounds passed.');
