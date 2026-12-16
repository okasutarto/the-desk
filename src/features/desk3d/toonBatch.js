import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

function shadowGeometry(source, simplify) {
  if (simplify && source instanceof RoundedBoxGeometry) {
    source.computeBoundingBox();
    const size = source.boundingBox.getSize(new THREE.Vector3());
    const center = source.boundingBox.getCenter(new THREE.Vector3());
    const box = new THREE.BoxGeometry(size.x, size.y, size.z);
    box.translate(center.x, center.y, center.z);
    box.deleteAttribute("normal");
    box.deleteAttribute("uv");
    return box;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", source.attributes.position);
  const grid = source.userData.shadowGrid;
  if (grid) {
    const { cols, rows } = grid;
    const index = [];
    for (const offset of [0, (cols + 1) * (rows + 1)]) {
      for (let j = 0; j < rows; j += 2) {
        for (let i = 0; i < cols; i += 2) {
          const a = offset + j * (cols + 1) + i;
          const b = a + Math.min(2, cols - i);
          const c = a + Math.min(2, rows - j) * (cols + 1);
          const d = c + b - a;
          if (offset === 0) index.push(a, c, b, b, c, d);
          else index.push(a, b, c, b, d, c);
        }
      }
    }
    geometry.setIndex(index);
  } else if (source.index) geometry.setIndex(source.index);
  else geometry.setIndex(Array.from({ length: source.attributes.position.count }, (_, i) => i));
  return geometry;
}

// One native draw per kind of opaque toon part, in both colour and shadow passes: the plain
// ones, and those printed with a texture many of them share (the shelf's grain, say). A kind is
// its texture, toon ramp and whether it receives shadows; its casters also share one shadow
// draw. A texture worn by only a few parts isn't worth a batch of its own. Colours travel as
// vertex colours over the same texture, so every part looks exactly as it does on its own.
// Original meshes remain in the hierarchy for animation, outlines and ray picking (layer 2).
// Outlines are batched the same way, one draw per line weight (see createOutlineBatch).
const MIN_SHARED = 4;

// Parts with a face lying on another part's face, facing the same way (a plank flush with the
// shelf's side, a panel laid over the wall), show whichever of the two is drawn last. Batched,
// that order would change, so those parts are drawn on their own. (Plain parts have always been
// batched together, flush or not, and look no different for it: only pairs with a printed part
// count.) Each pair is compared in one part's own frame, where both line up exactly when they're
// square to each other; parts at any other angle can't share such a face.
const EPS = 1e-4;
function sharesFace(a, b) {
  const span = ["x", "y", "z"].map((k) => Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]));
  if (span.some((size) => size < -EPS)) return false;
  return ["x", "y", "z"].some((k, n) => span.every((size, m) => m === n || size > EPS) &&
    (Math.abs(a.min[k] - b.min[k]) < EPS || Math.abs(a.max[k] - b.max[k]) < EPS));
}
function findFlush(scene) {
  scene.updateMatrixWorld(true);
  const parts = [];
  scene.traverse((object) => {
    const materials = [].concat(object.material);
    if (!object.isMesh || object.isBatchedMesh || materials.some((m) => m.isShaderMaterial || m.transparent)) return;
    if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
    parts.push({ object, printed: materials.some((m) => m.map), world: new THREE.Box3().setFromObject(object), inverse: object.matrixWorld.clone().invert() });
  });
  const flush = new Set();
  const relative = new THREE.Matrix4();
  const local = new THREE.Box3();
  const square = (e) => [0, 4, 8].every((c) => {
    const len = Math.hypot(e[c], e[c + 1], e[c + 2]);
    return Math.max(Math.abs(e[c]), Math.abs(e[c + 1]), Math.abs(e[c + 2])) > len * (1 - EPS);
  });
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      if (!parts[i].printed && !parts[j].printed) continue;
      // (most pairs are nowhere near each other)
      if (!parts[i].world.intersectsBox(parts[j].world)) continue;
      relative.multiplyMatrices(parts[i].inverse, parts[j].object.matrixWorld);
      if (!square(relative.elements)) continue;
      local.copy(parts[j].object.geometry.boundingBox).applyMatrix4(relative);
      if (sharesFace(parts[i].object.geometry.boundingBox, local)) flush.add(parts[i].object).add(parts[j].object);
    }
  }
  return flush;
}

export function createToonBatch(scene, renderer, track) {
  if (!renderer.capabilities.isWebGL2 || !renderer.extensions.has("WEBGL_multi_draw")) return () => {};
  const kinds = new Map();
  const flush = findFlush(scene);
  scene.traverse((object) => {
    const m = object.material;
    if (!object.isMesh || flush.has(object) || object.isSkinnedMesh || object.isInstancedMesh || object.renderOrder !== 0 ||
      !(m?.isMeshToonMaterial || m?.isMeshPhongMaterial || m?.isMeshBasicMaterial) ||
      m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile || object.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender ||
      !m.colorWrite || !m.visible || m.envMap || (m.bumpMap && m.isMeshToonMaterial) || m.specularMap || !m.fog || m.blending !== THREE.NormalBlending || m.side !== THREE.FrontSide || m.shadowSide !== null || m.transparent ||
      m.opacity !== 1 || !m.depthWrite || !m.depthTest || m.vertexColors || m.emissiveMap || m.normalMap ||
      m.alphaTest || m.alphaMap || m.displacementMap || m.lightMap || m.aoMap || m.wireframe || m.flatShading || m.polygonOffset ||
      ((m.map || m.bumpMap) && !object.geometry.attributes.uv) ||
      object.customDepthMaterial || object.customDistanceMaterial || !object.geometry.attributes.normal || object.geometry.morphAttributes.position?.length) return;
    // Brushed metal and bumped leather can share a draw when they use the
    // very same material, including its current finish and specular settings.
    const shared = m.isMeshPhongMaterial || m.bumpMap ? m : null;
    const key = shared ? `shared:${m.id}|${object.receiveShadow}` : `${m.type}|${m.map?.uuid}|${m.gradientMap?.uuid}|${object.receiveShadow}`;
    if (!kinds.has(key)) kinds.set(key, { shared, basic: m.isMeshBasicMaterial, map: m.map, gradient: m.gradientMap, receive: object.receiveShadow, objects: [] });
    kinds.get(key).objects.push(object);
  });
  const selected = [...kinds.values()]
    .filter((kind) => (!kind.map && !kind.shared && !kind.basic) || kind.objects.length >= MIN_SHARED);
  const covered = new Set(selected.flatMap((kind) => kind.objects));
  const extra = [];
  scene.traverse((o) => {
    if (o.isMesh && !covered.has(o) && o.castShadow && !o.isInstancedMesh && !o.isSkinnedMesh &&
      !o.isBatchedMesh && !o.geometry.morphAttributes.position && o.geometry.drawRange.count === Infinity &&
      o.onBeforeShadow === THREE.Object3D.prototype.onBeforeShadow && plainShadow(o)) extra.push(o);
  });
  const updates = selected.map((kind) => createBatch(scene, track, kind));
  if (extra.length >= MIN_SHARED) updates.push(batchExtraShadows(scene, track, extra));
  const inks = new Map();
  scene.traverse((object) => {
    const m = object.material;
    if (!object.isMesh || object.isInstancedMesh || object.renderOrder !== 0 || !m?.isShaderMaterial || !m.uniforms?.thickness || !m.uniforms?.resolution || !object.geometry.attributes.normal) return;
    // (cards and bubbles drawn over everything take their outlines along; see renderFrame)
    for (let parent = object.parent; parent; parent = parent.parent) if (parent.material?.depthTest === false) return;
    if (!inks.has(m)) inks.set(m, []);
    inks.get(m).push(object);
  });
  inks.forEach((hulls, ink) => updates.push(createOutlineBatch(scene, track, ink, hulls)));
  // This update precedes both renderer passes. The renderer would otherwise
  // walk the same world matrices again for the room and once more for overlays.
  if (updates.length) scene.matrixWorldAutoUpdate = false;
  return () => {
    if (!updates.length) return;
    scene.updateMatrixWorld();
    updates.forEach((update) => update());
  };
}

function createShadows(track, casters) {
  const shadowMaterial = track(new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
  const shadowVertices = casters.reduce((n, entry) => n + entry.shadow.attributes.position.count, 0);
  const shadowIndices = casters.reduce((n, entry) => n + entry.shadow.index.count, 0);
  const shadows = track(new THREE.BatchedMesh(casters.length, shadowVertices, shadowIndices, shadowMaterial));
  shadows.castShadow = true;
  shadows.frustumCulled = shadows.sortObjects = false;
  shadows.raycast = () => {};
  const prepareShadow = shadows.onBeforeRender;
  shadows.onBeforeShadow = (renderer, object, camera, shadowCamera, geometry, material) => {
    shadows.geometry.setDrawRange(0, Infinity);
    prepareShadow.call(shadows, renderer, null, shadowCamera, geometry, material);
  };
  // r161 sends the multi-draw list even for a zero drawRange. Clear its
  // count for the colour pass. Each shadow camera rebuilds it above.
  shadows.onBeforeRender = () => { shadows._multiDrawCount = 0; };
  return shadows;
}

// Printed labels, flush panels and leather keep their own colour materials.
// Their opaque depth passes only need positions, regardless of the texture.
function plainShadow(o) {
  const m = o.material;
  return (m?.isMeshToonMaterial || m?.isMeshBasicMaterial || m?.isMeshPhongMaterial) &&
    m.side === THREE.FrontSide && m.shadowSide === null && !m.transparent && !m.alphaTest &&
    !m.displacementMap && !m.wireframe && !m.clipShadows && !o.customDepthMaterial && !o.customDistanceMaterial;
}

function clearRangesOnUpload(batch) {
  for (const attribute of Object.values(batch.geometry.attributes)) {
    attribute?.onUpload(() => attribute.clearUpdateRanges());
  }
}

function uploadSlice(batch, id, start, name, source, invalidateBounds = false) {
  const target = batch.geometry.attributes[name];
  if (!target || !source) return;
  const offset = start * target.itemSize;
  const length = source.count * target.itemSize;
  const data = source.array.length === length ? source.array : source.array.subarray(0, length);
  target.array.set(data, offset);
  target.addUpdateRange(offset, length);
  target.needsUpdate = true;
  if (invalidateBounds) {
    const bound = batch._bounds?.[id];
    if (bound) bound.boxInitialized = bound.sphereInitialized = false;
    batch._visibilityChanged = true;
  }
}

function batchExtraShadows(scene, track, objects) {
  let vertexStart = 0;
  const entries = objects.map((object) => {
    const shadow = shadowGeometry(object.geometry, false);
    const start = vertexStart;
    vertexStart += shadow.attributes.position.count;
    return {
      object, source: object.geometry, shadow, start,
      version: object.geometry.attributes.position.version, matrix: new THREE.Matrix4(),
    };
  });
  const batch = createShadows(track, entries);
  entries.forEach((e) => { e.id = batch.addGeometry(e.shadow); });
  clearRangesOnUpload(batch);
  scene.add(batch);
  return () => {
    for (const e of entries) {
      const o = e.object;
      o.castShadow = o.geometry !== e.source || !plainShadow(o);
      let visible = !o.castShadow && o.material.visible && o.layers.isEnabled(0);
      for (let p = o; p && visible; p = p.parent) visible = p.visible;
      if (visible !== e.visible) {
        batch.setVisibleAt(e.id, visible);
        e.visible = visible;
      }
      if (!visible) continue;
      if (!e.matrix.equals(o.matrixWorld)) {
        e.matrix.copy(o.matrixWorld);
        batch.setMatrixAt(e.id, e.matrix);
      }
      if (e.version !== e.source.attributes.position.version) {
        uploadSlice(batch, e.id, e.start, "position", e.source.attributes.position, true);
        e.version = e.source.attributes.position.version;
      }
    }
  };
}

// A part's glow is additive in linear colour, independent of the diffuse
// texture. Keep it separate so a glow tween never changes draw membership.
function batchGlow(shader) {
  shader.vertexShader = `attribute vec3 partGlow;
varying vec3 vPartGlow;
${shader.vertexShader}`.replace("#include <color_vertex>", "#include <color_vertex>\nvPartGlow = partGlow;");
  shader.fragmentShader = `varying vec3 vPartGlow;
${shader.fragmentShader}`.replace("vec3 totalEmissiveRadiance = emissive;", "vec3 totalEmissiveRadiance = vPartGlow;");
}

function createBatch(scene, track, { shared, basic, map, gradient, receive, objects }) {
  const lit = !basic && !shared;
  const glow = new THREE.Color();
  const entries = objects.map((object) => {
    const source = object.geometry;
    const m = object.material;
    const count = source.attributes.position.count;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", source.attributes.position);
    geometry.setAttribute("normal", source.attributes.normal);
    if (map || shared?.bumpMap) geometry.setAttribute("uv", source.attributes.uv);
    const color = new THREE.Color();
    if (!shared) {
      color.copy(m.color);
      const colors = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
      for (let i = 0; i < count; i++) colors.setXYZ(i, color.r, color.g, color.b);
      geometry.setAttribute("color", colors);
    }
    const entryGlow = new THREE.Color(0);
    if (lit) {
      entryGlow.copy(m.emissive).multiplyScalar(m.emissiveIntensity);
      const glows = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
      if (entryGlow.r !== 0 || entryGlow.g !== 0 || entryGlow.b !== 0) {
        for (let i = 0; i < count; i++) glows.setXYZ(i, entryGlow.r, entryGlow.g, entryGlow.b);
      }
      geometry.setAttribute("partGlow", glows);
    }
    if (source.index) geometry.setIndex(source.index);
    else geometry.setIndex(Array.from({ length: count }, (_, i) => i));
    // (printed parts keep their exact shadow; plain rounded boxes cast a plain box's)
    const cast = object.castShadow;
    const shadow = cast ? shadowGeometry(source, lit && !map) : null;
    return { object, source, geometry, cast, shadow, positionVersion: source.attributes.position.version, normalVersion: source.attributes.normal.version, color, glow: entryGlow, matrix: new THREE.Matrix4(), visible: null };
  });
  const material = shared || track(basic ? new THREE.MeshBasicMaterial({ map, vertexColors: true }) :
    new THREE.MeshToonMaterial({ gradientMap: gradient, map, vertexColors: true }));
  if (lit) material.onBeforeCompile = batchGlow;
  const vertices = entries.reduce((n, entry) => n + entry.geometry.attributes.position.count, 0);
  const indices = entries.reduce((n, entry) => n + entry.geometry.index.count, 0);
  const batch = track(new THREE.BatchedMesh(entries.length, vertices, indices, material));
  batch.receiveShadow = receive;
  // Its parts move, so the batch as a whole is never culled; each part still is, by its own bounds
  batch.frustumCulled = false;
  batch.raycast = () => {};
  // Where two parts of one material lie exactly on top of each other, whichever is drawn last
  // shows. The batch draws its parts in the renderer's own order (material, then depth from the
  // front, then creation) so the same one shows as when each part was drawn on its own.
  const byStart = new Map();
  const projection = new THREE.Matrix4();
  const origin = new THREE.Vector3();
  batch.sortObjects = true;
  batch.customSort = (list, camera) => {
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    list.forEach((item) => (item.z = origin.setFromMatrixPosition(byStart.get(item.start).matrixWorld).applyMatrix4(projection).z));
    list.sort((a, b) => {
      const p = byStart.get(a.start), q = byStart.get(b.start);
      return p.material.id - q.material.id || a.z - b.z || p.id - q.id;
    });
  };
  // Reuse the sorted ranges only for an unchanged camera and unchanged
  // membership, transforms, material order and bounds.
  const previous = new THREE.Matrix4();
  const view = new THREE.Matrix4();
  const prepare = batch.onBeforeRender;
  let dirty = true;
  batch.onBeforeRender = function (renderer, scene, camera, geometry, material) {
    view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (!dirty && previous.equals(view)) return;
    prepare.call(this, renderer, scene, camera, geometry, material);
    previous.copy(view);
    dirty = false;
  };
  const casters = entries.filter((entry) => entry.cast);
  let shadows = null;
  if (casters.length) {
    shadows = createShadows(track, casters);
  }
  let vertexStart = 0;
  let shadowStart = 0;
  entries.forEach((entry) => {
    entry.start = vertexStart;
    vertexStart += entry.geometry.attributes.position.count;
    entry.id = batch.addGeometry(entry.geometry);
    // (three keeps each part's place in the batch's buffers private; it never moves)
    byStart.set(batch._drawRanges[entry.id].start, entry.object);
    if (entry.cast) {
      entry.shadowStart = shadowStart;
      shadowStart += entry.shadow.attributes.position.count;
      entry.shadowId = shadows.addGeometry(entry.shadow);
    }
  });
  clearRangesOnUpload(batch);
  if (shadows) clearRangesOnUpload(shadows);
  scene.add(batch);
  if (shadows) scene.add(shadows);
  // A tint change does not move vertices. Upload only its attribute slice,
  // retaining the local copy for a later geometry refresh (e.g. flexing paper).
  function paint(entry, name, value) {
    const local = entry.geometry.attributes[name];
    for (let i = 0; i < local.count; i++) local.setXYZ(i, value.r, value.g, value.b);
    uploadSlice(batch, entry.id, entry.start, name, local);
  }
  return () => {
    entries.forEach((entry) => {
      const { object, geometry, id } = entry;
      const m = object.material;
      const supported = (shared ? m === shared :
        (basic ? m.isMeshBasicMaterial : m.isMeshToonMaterial && m.gradientMap === gradient) &&
        m.map === map && !m.emissiveMap && !m.bumpMap && !m.vertexColors) &&
        !m.transparent && m.opacity === 1 && object.castShadow === entry.cast && object.receiveShadow === receive;
      if (entry.material !== m) {
        entry.material = m;
        dirty = true;
      }
      object.layers.enable(2);
      if (supported) object.layers.disable(0);
      else object.layers.enable(0);
      let visible = m.visible && supported;
      for (let parent = object; parent && visible; parent = parent.parent) visible = parent.visible;
      if (visible !== entry.visible) {
        dirty = true;
        batch.setVisibleAt(id, visible);
        if (entry.cast) shadows.setVisibleAt(entry.shadowId, visible);
        entry.visible = visible;
      }
      if (!supported) return;
      if (!entry.matrix.equals(object.matrixWorld)) {
        dirty = true;
        entry.matrix.copy(object.matrixWorld);
        batch.setMatrixAt(id, entry.matrix);
        if (entry.cast) shadows.setMatrixAt(entry.shadowId, entry.matrix);
      }
      if (!shared && !entry.color.equals(m.color)) paint(entry, "color", entry.color.copy(m.color));
      if (lit) {
        glow.copy(m.emissive).multiplyScalar(m.emissiveIntensity);
        if (!entry.glow.equals(glow)) paint(entry, "partGlow", entry.glow.copy(glow));
      }
      const source = object.geometry.attributes;
      if (object.geometry !== entry.source) {
        dirty = true;
        entry.source = object.geometry;
        geometry.setAttribute("position", source.position);
        geometry.setAttribute("normal", source.normal);
        batch.setGeometryAt(id, geometry);
        if (entry.cast) {
          const next = shadowGeometry(object.geometry, lit && !map);
          shadows.setGeometryAt(entry.shadowId, next);
          entry.shadow.dispose();
          entry.shadow = next;
        }
        entry.positionVersion = source.position.version;
        entry.normalVersion = source.normal.version;
      } else {
        if (source.position.version !== entry.positionVersion) {
          dirty = true;
          uploadSlice(batch, id, entry.start, "position", source.position, true);
          if (entry.cast) {
            if (entry.shadow.attributes.position === source.position) {
              uploadSlice(shadows, entry.shadowId, entry.shadowStart, "position", source.position, true);
            } else {
              const next = shadowGeometry(object.geometry, lit && !map);
              shadows.setGeometryAt(entry.shadowId, next);
              entry.shadow.dispose();
              entry.shadow = next;
            }
          }
          entry.positionVersion = source.position.version;
        }
        if (source.normal.version !== entry.normalVersion) {
          uploadSlice(batch, id, entry.start, "normal", source.normal);
          entry.normalVersion = source.normal.version;
        }
      }
    });
  };
}

// Every prop's ink hull of one line weight in one draw. The batch shares the weight's uniforms
// (its width, the screen size, its colour), so it draws exactly what each hull would. Hulls are
// all the same black, so the order they're drawn in can't change a pixel.
function createOutlineBatch(scene, track, ink, hulls) {
  let vertexStart = 0;
  const entries = hulls.map((hull) => {
    const source = hull.geometry;
    const start = vertexStart;
    vertexStart += source.attributes.position.count;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", source.attributes.position);
    geometry.setAttribute("normal", source.attributes.normal);
    if (source.index) geometry.setIndex(source.index);
    else geometry.setIndex(Array.from({ length: source.attributes.position.count }, (_, i) => i));
    return { hull, source, geometry, start, positionVersion: source.attributes.position.version, normalVersion: source.attributes.normal.version, matrix: new THREE.Matrix4(), visible: null };
  });
  const material = track(new THREE.ShaderMaterial({ uniforms: ink.uniforms, vertexShader: ink.vertexShader, fragmentShader: ink.fragmentShader, side: ink.side }));
  const vertices = entries.reduce((n, entry) => n + entry.geometry.attributes.position.count, 0);
  const indices = entries.reduce((n, entry) => n + entry.geometry.index.count, 0);
  const batch = track(new THREE.BatchedMesh(entries.length, vertices, indices, material));
  // (each hull is culled by its own bounds, as the parts are; the line it adds is a few pixels)
  batch.frustumCulled = batch.sortObjects = false;
  batch.raycast = () => {};
  entries.forEach((entry) => (entry.id = batch.addGeometry(entry.geometry)));
  clearRangesOnUpload(batch);
  scene.add(batch);
  return () => {
    entries.forEach((entry) => {
      const { hull, id } = entry;
      const supported = hull.material === ink && hull.geometry === entry.source;
      if (supported) hull.layers.disable(0);
      else hull.layers.enable(0);
      let visible = supported;
      for (let parent = hull; parent && visible; parent = parent.parent) visible = parent.visible;
      if (visible !== entry.visible) {
        batch.setVisibleAt(id, visible);
        entry.visible = visible;
      }
      if (!visible) return;
      if (!entry.matrix.equals(hull.matrixWorld)) {
        entry.matrix.copy(hull.matrixWorld);
        batch.setMatrixAt(id, entry.matrix);
      }
      const source = hull.geometry.attributes;
      if (source.position.version !== entry.positionVersion) {
        uploadSlice(batch, id, entry.start, "position", source.position, true);
        entry.positionVersion = source.position.version;
      }
      if (source.normal.version !== entry.normalVersion) {
        uploadSlice(batch, id, entry.start, "normal", source.normal);
        entry.normalVersion = source.normal.version;
      }
    });
  };
}
