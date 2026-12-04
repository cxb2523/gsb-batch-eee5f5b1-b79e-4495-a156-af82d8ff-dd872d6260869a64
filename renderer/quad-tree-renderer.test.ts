import { mat4, vec3, vec4 } from 'gl-matrix';

import { Camera, Geometry, Gpu, Mesh } from '../graphics';
import { createMockGpu } from '../graphics/gpu.mock';
import { OceanField } from '../ocean';
import { registerWorkerGlobals } from '../utils';
import {
  QuadTreeOceanRenderer,
  defaultSettings,
} from './quad-tree-renderer';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface DrawnTile {
  cx: number;
  cz: number;
  scale: number;
}

interface GpuSpy {
  gpu: Gpu;
  creates: { mesh: Mesh; type: number; alive: boolean }[];
  destroys: { mesh: Mesh; type: number; alive: boolean }[];
  tiles: DrawnTile[];
  draws: number;
  errors: string[];
}

// Wraps a real (mock) Gpu and records geometry lifecycle + drawn tiles.
const createGpuSpy = (): GpuSpy => {
  const gpu = createMockGpu();
  const spy: GpuSpy = {
    gpu,
    creates: [],
    destroys: [],
    tiles: [],
    draws: 0,
    errors: [],
  };
  let scale = 0;

  const createGeometry = gpu.createGeometry.bind(gpu);
  gpu.createGeometry = (mesh: Mesh, type?: number) => {
    const geometry = createGeometry(mesh, type);
    const record = { mesh, type, alive: true, geometry };
    spy.creates.push(record);
    return geometry;
  };
  const destroyGeometry = gpu.destroyGeometry.bind(gpu);
  gpu.destroyGeometry = (geometry: Geometry) => {
    const record = spy.creates.find((c) => (c as any).geometry === geometry);
    if (!record) {
      spy.errors.push('destroyGeometry: unknown geometry');
    } else if (!record.alive) {
      spy.errors.push('destroyGeometry: double destroy');
    } else {
      record.alive = false;
      spy.destroys.push(record);
    }
    destroyGeometry(geometry);
  };
  const setProgramVariable = gpu.setProgramVariable.bind(gpu);
  gpu.setProgramVariable = (
    program: any,
    name: string,
    type: any,
    value: any
  ) => {
    if (name === 'scale') {
      scale = value;
    }
    if (name === 'worldMat') {
      spy.tiles.push({ cx: value[12], cz: value[14], scale });
    }
    setProgramVariable(program, name, type, value);
  };
  const drawGeometry = gpu.drawGeometry.bind(gpu);
  gpu.drawGeometry = (geometry: Geometry) => {
    spy.draws++;
    drawGeometry(geometry);
  };
  return spy;
};

const createOceanFieldMock = (): OceanField =>
  ({
    dataMaps: [null, null, null, null, null, null],
    params: {
      cascades: [
        { size: 100.0, croppiness: 1.0 },
        { size: 200.0, croppiness: 1.0 },
        { size: 400.0, croppiness: 1.0 },
      ],
      foamSpreading: 1.0,
      foamContrast: 1.0,
    },
  } as unknown as OceanField);

const meshResolution = (mesh: Mesh) =>
  Math.round(Math.sqrt(mesh.vertexData.length / 3 / 4)) + 1;

export const testQuadTreeRendererGeometryLifecycle = async () => {
  registerWorkerGlobals();
  const spy = createGpuSpy();
  const renderer = new QuadTreeOceanRenderer(spy.gpu);
  const oceanField = createOceanFieldMock();
  const camera = new Camera(45.0, 4.0 / 3.0, 0.5, 4000.0);
  camera.lookAt(vec3.fromValues(0, 10, -50), vec3.fromValues(0, 0, 100));

  const failures: string[] = [];
  const expect = (cond: boolean, label: string) => {
    if (!cond) {
      failures.push(label);
    }
  };

  // No tiles may be drawn before the first geometry is ready
  renderer.render(camera, oceanField, null);
  expect(spy.draws === 0, 'tiles drawn before geometry was ready');

  await sleep(300);
  expect(spy.creates.length === 1, 'initial geometry not created exactly once');
  expect(
    spy.creates[0].type === WebGL2RenderingContext.TRIANGLES &&
      meshResolution(spy.creates[0].mesh) === defaultSettings.tileResolution,
    'initial geometry does not match default settings'
  );
  expect(spy.destroys.length === 0, 'geometry destroyed before replacement');

  renderer.render(camera, oceanField, null);
  expect(spy.draws > 0, 'no tiles drawn once geometry is ready');

  // Changing tileResolution must rebuild the mesh
  renderer.setSettings({ tileResolution: 64 });
  await sleep(300);
  expect(spy.creates.length === 2, 'tileResolution change did not rebuild');
  expect(
    spy.destroys.length === 1,
    'superseded geometry not destroyed exactly once'
  );
  expect(
    meshResolution(spy.creates[1].mesh) === 64,
    'rebuilt mesh has wrong resolution'
  );

  // Toggling wired at the same resolution must rebuild the mesh as lines
  renderer.setSettings({ wired: true });
  await sleep(300);
  expect(spy.creates.length === 3, 'wired toggle did not rebuild');
  expect(spy.destroys.length === 2, 'replacement not destroyed exactly once');
  expect(
    spy.creates[2].type === WebGL2RenderingContext.LINES,
    'wired geometry is not LINES'
  );
  expect(
    spy.creates[2].mesh.indexData.length === (64 - 1) * (64 - 1) * 4,
    'wired mesh keeps stale triangle index data'
  );

  // Toggling back must restore triangles
  renderer.setSettings({ wired: false });
  await sleep(300);
  expect(
    spy.creates.length === 4 &&
      spy.creates[3].type === WebGL2RenderingContext.TRIANGLES &&
      spy.creates[3].mesh.indexData.length === (64 - 1) * (64 - 1) * 6,
    'triangle mesh not restored'
  );

  // A burst of changes collapses into a single rebuild with final settings
  renderer.setSettings({ tileResolution: 32 });
  renderer.setSettings({ tileResolution: 256 });
  renderer.setSettings({ tileResolution: 32, wired: true });
  await sleep(300);
  expect(spy.creates.length === 5, 'settings burst caused multiple rebuilds');
  expect(
    meshResolution(spy.creates[4].mesh) === 32 &&
      spy.creates[4].type === WebGL2RenderingContext.LINES,
    'final geometry does not match final settings'
  );

  // A stale in-flight response must not override newer settings
  renderer.setSettings({ tileResolution: 128, wired: false });
  await sleep(30);
  renderer.setSettings({ tileResolution: 96 });
  await sleep(400);
  const last = spy.creates[spy.creates.length - 1];
  expect(
    meshResolution(last.mesh) === 96 &&
      last.type === WebGL2RenderingContext.TRIANGLES,
    'stale worker response overrode newer settings'
  );

  // Lifecycle invariants: every superseded geometry destroyed exactly once,
  // exactly one live geometry left
  expect(spy.errors.length === 0, `lifecycle errors: ${spy.errors.join('; ')}`);
  expect(
    spy.destroys.length === spy.creates.length - 1,
    `unbalanced create/destroy: ${spy.creates.length} creates, ${spy.destroys.length} destroys`
  );
  expect(
    spy.creates.filter((c) => c.alive).length === 1,
    'more than one live geometry (leak)'
  );

  if (failures.length) {
    console.warn('testQuadTreeRendererGeometryLifecycle: FAILED: ', failures);
    return;
  }
  console.log('testQuadTreeRendererGeometryLifecycle: Test passed!');
};

export const testQuadTreeRendererCulling = async () => {
  registerWorkerGlobals();
  const spy = createGpuSpy();
  const renderer = new QuadTreeOceanRenderer(spy.gpu);
  const oceanField = createOceanFieldMock();
  const { minWaterLevel, maxWaterLevel, size } = defaultSettings;

  const failures: string[] = [];
  const expect = (cond: boolean, label: string) => {
    if (!cond) {
      failures.push(label);
    }
  };

  // wait for the initial geometry
  await sleep(300);

  // independent reference: frustum planes from the view-projection matrix
  const referencePlanes = (camera: Camera): vec4[] => {
    const vp = mat4.multiply(
      mat4.create(),
      camera.projection,
      camera.view
    ) as number[];
    const planes: vec4[] = [];
    const combos = [
      [3, 0, 1],
      [3, 0, -1],
      [3, 1, 1],
      [3, 1, -1],
      [3, 2, 1],
      [3, 2, -1],
    ];
    for (const [a, b, s] of combos) {
      planes.push(
        vec4.fromValues(
          vp[a + 0 * 4] + s * vp[b + 0 * 4],
          vp[a + 1 * 4] + s * vp[b + 1 * 4],
          vp[a + 2 * 4] + s * vp[b + 2 * 4],
          vp[a + 3 * 4] + s * vp[b + 3 * 4]
        )
      );
    }
    return planes;
  };

  const tileFullyOutside = (tile: DrawnTile, planes: vec4[]): boolean => {
    const { minWaterLevel: y0, maxWaterLevel: y1 } = defaultSettings;
    const x0 = tile.cx - tile.scale / 2;
    const x1 = tile.cx + tile.scale / 2;
    const z0 = tile.cz - tile.scale / 2;
    const z1 = tile.cz + tile.scale / 2;
    for (const plane of planes) {
      let allOutside = true;
      for (const x of [x0, x1])
        for (const y of [y0, y1])
          for (const z of [z0, z1]) {
            if (plane[0] * x + plane[1] * y + plane[2] * z + plane[3] > -1e-3) {
              allOutside = false;
            }
          }
      if (allOutside) {
        return true;
      }
    }
    return false;
  };

  const pointInFrustum = (camera: Camera, p: vec3): boolean => {
    const vp = mat4.multiply(mat4.create(), camera.projection, camera.view);
    const q = vec4.transformMat4(
      vec4.create(),
      vec4.fromValues(p[0], p[1], p[2], 1.0),
      vp
    );
    return (
      Math.abs(q[0]) <= q[3] && Math.abs(q[1]) <= q[3] && Math.abs(q[2]) <= q[3]
    );
  };

  const poses = [
    {
      name: 'horizon',
      eye: vec3.fromValues(0, 10, -50),
      at: vec3.fromValues(0, 0, 100),
      fov: 45.0,
      expectTiles: true,
    },
    {
      name: 'top-down',
      eye: vec3.fromValues(100, 500, 100),
      at: vec3.fromValues(100, 0, 99),
      fov: 60.0,
      expectTiles: true,
    },
    {
      name: 'low-grazing',
      eye: vec3.fromValues(-1000, 3, -1000),
      at: vec3.fromValues(0, 0, 0),
      fov: 50.0,
      expectTiles: true,
    },
    {
      name: 'sky-only',
      eye: vec3.fromValues(0, 50, 0),
      at: vec3.fromValues(0, 500, -10),
      fov: 45.0,
      expectTiles: false,
    },
  ];

  for (const pose of poses) {
    const camera = new Camera(pose.fov, 4.0 / 3.0, 0.5, 4000.0);
    camera.lookAt(pose.eye, pose.at);
    spy.tiles.length = 0;
    renderer.render(camera, oceanField, null);
    const tiles = [...spy.tiles];
    const planes = referencePlanes(camera);

    expect(
      tiles.length > 0 === pose.expectTiles,
      `[${pose.name}] unexpected tile count ${tiles.length}`
    );

    const outside = tiles.filter((t) => tileFullyOutside(t, planes));
    expect(
      outside.length === 0,
      `[${pose.name}] ${outside.length} fully-outside tiles sent to draw`
    );

    // tiles must not overlap
    let overlaps = 0;
    for (let i = 0; i < tiles.length; i++) {
      for (let j = i + 1; j < tiles.length; j++) {
        const a = tiles[i];
        const b = tiles[j];
        const ox =
          Math.min(a.cx + a.scale / 2, b.cx + b.scale / 2) -
          Math.max(a.cx - a.scale / 2, b.cx - b.scale / 2);
        const oz =
          Math.min(a.cz + a.scale / 2, b.cz + b.scale / 2) -
          Math.max(a.cz - a.scale / 2, b.cz - b.scale / 2);
        if (ox > 1e-3 && oz > 1e-3) {
          overlaps++;
        }
      }
    }
    expect(overlaps === 0, `[${pose.name}] ${overlaps} overlapping tiles`);

    // every visible water-level point inside the root region must be tiled
    if (pose.expectTiles) {
      let seed = 7;
      const rand = () =>
        (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      let visible = 0;
      let uncovered = 0;
      for (let s = 0; s < 4000; s++) {
        const x = pose.eye[0] + (rand() - 0.5) * size;
        const z = pose.eye[2] + (rand() - 0.5) * size;
        if (!pointInFrustum(camera, vec3.fromValues(x, 0, z))) {
          continue;
        }
        visible++;
        const covered = tiles.some(
          (t) =>
            x >= t.cx - t.scale / 2 - 1e-3 &&
            x <= t.cx + t.scale / 2 + 1e-3 &&
            z >= t.cz - t.scale / 2 - 1e-3 &&
            z <= t.cz + t.scale / 2 + 1e-3
        );
        if (!covered) {
          uncovered++;
        }
      }
      expect(
        visible > 0 && uncovered === 0,
        `[${pose.name}] ${uncovered}/${visible} visible samples not covered by tiles`
      );
    }
  }

  // the frustum must follow the camera object, including projection params
  const wide = new Camera(100.0, 2.0, 0.5, 4000.0);
  wide.lookAt(vec3.fromValues(0, 10, -50), vec3.fromValues(0, 0, 100));
  renderer.render(wide, oceanField, null);
  const narrow = new Camera(15.0, 0.5, 1.0, 1500.0);
  narrow.lookAt(vec3.fromValues(0, 10, -50), vec3.fromValues(0, 0, 100));
  spy.tiles.length = 0;
  renderer.render(narrow, oceanField, null);
  const narrowPlanes = referencePlanes(narrow);
  const strays = spy.tiles.filter((t) => tileFullyOutside(t, narrowPlanes));
  expect(
    strays.length === 0,
    `frustum did not follow new camera object: ${strays.length} stray tiles`
  );

  if (failures.length) {
    console.warn('testQuadTreeRendererCulling: FAILED: ', failures);
    return;
  }
  console.log('testQuadTreeRendererCulling: Test passed!');
};
