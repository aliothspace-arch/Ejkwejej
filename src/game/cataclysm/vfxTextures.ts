/**
 * Procedural high-detail VFX textures for Umbra's Cataclysm ("God of Destruction") system.
 * Generates seamless noise atlases, normal-mapped cauliflower pyroclastic smoke puffs,
 * and asymmetric domain-warped flame tongue sprites entirely in memory (zero network 404s).
 */

import * as THREE from 'three';

function hash2Periodic(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

function tileNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2Periodic(ix, iy, period, seed);
  const b = hash2Periodic(ix + 1, iy, period, seed);
  const c = hash2Periodic(ix, iy + 1, period, seed);
  const d = hash2Periodic(ix + 1, iy + 1, period, seed);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

function tileFbm(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += amp * tileNoise(u, v, p, seed + i * 17.3);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function tileRidged(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.55;
  let norm = 0;
  let p = basePeriod;
  for (let i = 0; i < octaves; i++) {
    const n = tileNoise(u, v, p, seed + i * 29.1);
    const r = 1.0 - Math.abs(n * 2.0 - 1.0);
    sum += amp * r * r;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

export interface CataclysmVfxTextures {
  /** R=curling FBM, G=ridged plasma, B=fine flame wisp, A=cellular grain */
  noiseAtlas: THREE.DataTexture;
  /** R=cauliflower density/alpha, G=normalX (0..1), B=normalY (0..1), A=cavity AO */
  smokePuff: THREE.DataTexture;
  /** R=outer fiery wispy mask, G=inner hot core mask, B=curl striations, A=alpha */
  flameWisp: THREE.DataTexture;
  dispose: () => void;
}

export function createCataclysmVfxTextures(): CataclysmVfxTextures {
  const size = 256;

  // 1. Tileable multi-channel turbulence atlas (4x faster & far sharper than per-pixel shader FBM)
  const noiseData = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const wx = u + (tileFbm(u, v, 4, 3, 1.7) - 0.5) * 0.22;
      const wy = v + (tileFbm(u + 0.37, v + 0.61, 4, 3, 9.2) - 0.5) * 0.22;
      const fbm = tileFbm(wx, wy, 4, 5, 3.1);
      const ridge = tileRidged(wx, wy, 5, 4, 14.7);
      const wisp = tileFbm(u * 1.0, v * 2.0, 6, 4, 28.4);
      const grain = tileRidged(u, v, 10, 3, 41.9);
      const i = (y * size + x) * 4;
      noiseData[i] = Math.round(Math.max(0, Math.min(1, fbm)) * 255);
      noiseData[i + 1] = Math.round(Math.max(0, Math.min(1, ridge)) * 255);
      noiseData[i + 2] = Math.round(Math.max(0, Math.min(1, wisp)) * 255);
      noiseData[i + 3] = Math.round(Math.max(0, Math.min(1, grain)) * 255);
    }
  }
  const noiseAtlas = new THREE.DataTexture(noiseData, size, size, THREE.RGBAFormat);
  noiseAtlas.wrapS = noiseAtlas.wrapT = THREE.RepeatWrapping;
  noiseAtlas.magFilter = THREE.LinearFilter;
  noiseAtlas.minFilter = THREE.LinearMipmapLinearFilter;
  noiseAtlas.generateMipmaps = true;
  noiseAtlas.needsUpdate = true;

  // 2. Sculpted normal-mapped cauliflower pyroclastic smoke puff
  // Generate multi-lobe volumetric heightfield first, then derive pseudo-normals & cavity AO
  const puffSize = 256;
  const lobes: Array<{ x: number; y: number; r: number; w: number }> = [
    { x: 0.0, y: 0.02, r: 0.52, w: 1.0 },
    { x: -0.26, y: 0.14, r: 0.34, w: 0.85 },
    { x: 0.25, y: 0.16, r: 0.33, w: 0.82 },
    { x: -0.32, y: -0.14, r: 0.31, w: 0.72 },
    { x: 0.31, y: -0.12, r: 0.30, w: 0.75 },
    { x: 0.02, y: 0.30, r: 0.30, w: 0.88 },
    { x: -0.06, y: -0.28, r: 0.34, w: 0.68 },
    { x: -0.15, y: 0.34, r: 0.22, w: 0.65 },
    { x: 0.18, y: 0.33, r: 0.23, w: 0.66 },
    { x: 0.08, y: -0.06, r: 0.38, w: 0.90 },
  ];
  const heightField = new Float32Array(puffSize * puffSize);
  for (let y = 0; y < puffSize; y++) {
    const py = (y / (puffSize - 1)) * 2 - 1;
    const v = y / puffSize;
    for (let x = 0; x < puffSize; x++) {
      const px = (x / (puffSize - 1)) * 2 - 1;
      const u = x / puffSize;
      // Domain warp lobes with crisp turbulent curls so edges look photographic
      const warpX = (tileFbm(u, v, 4, 4, 5.5) - 0.5) * 0.26;
      const warpY = (tileFbm(u + 0.5, v + 0.2, 4, 4, 12.9) - 0.5) * 0.26;
      const qx = px + warpX;
      const qy = py + warpY;

      let h = 0;
      for (let k = 0; k < lobes.length; k++) {
        const l = lobes[k];
        const d = Math.hypot(qx - l.x, qy - l.y) / l.r;
        if (d < 1.0) {
          const dome = Math.sqrt(Math.max(0, 1.0 - d * d)) * l.w;
          if (dome > h) h = dome;
          else h = Math.min(1.15, h + dome * 0.18);
        }
      }
      const billow = tileRidged(u + warpX * 0.35, v + warpY * 0.35, 5, 4, 21.3);
      const radialFade = smoothstep(0.98, 0.42, Math.hypot(px, py));
      heightField[y * puffSize + x] = Math.max(0, (h * (0.72 + billow * 0.48) - 0.08) * radialFade);
    }
  }

  const smokeData = new Uint8Array(puffSize * puffSize * 4);
  const eps = 2;
  for (let y = 0; y < puffSize; y++) {
    for (let x = 0; x < puffSize; x++) {
      const h = heightField[y * puffSize + x];
      const xm = Math.max(0, x - eps);
      const xp = Math.min(puffSize - 1, x + eps);
      const ym = Math.max(0, y - eps);
      const yp = Math.min(puffSize - 1, y + eps);
      const dx = (heightField[y * puffSize + xm] - heightField[y * puffSize + xp]) * 3.8;
      const dy = (heightField[ym * puffSize + x] - heightField[yp * puffSize + x]) * 3.8;
      const len = Math.hypot(dx, dy, 1.0);
      const nx = (dx / len) * 0.5 + 0.5;
      const ny = (dy / len) * 0.5 + 0.5;
      // Local cavity AO: creases where neighbor average exceeds center are darker
      const avg =
        (heightField[y * puffSize + xm] +
          heightField[y * puffSize + xp] +
          heightField[ym * puffSize + x] +
          heightField[yp * puffSize + x]) *
        0.25;
      const ao = Math.max(0, Math.min(1, 0.65 + (h - avg) * 2.8 + h * 0.25));
      const density = smoothstep(0.02, 0.36, h);

      const i = (y * puffSize + x) * 4;
      smokeData[i] = Math.round(density * 255);
      smokeData[i + 1] = Math.round(nx * 255);
      smokeData[i + 2] = Math.round(ny * 255);
      smokeData[i + 3] = Math.round(ao * 255);
    }
  }
  const smokePuff = new THREE.DataTexture(smokeData, puffSize, puffSize, THREE.RGBAFormat);
  smokePuff.wrapS = smokePuff.wrapT = THREE.ClampToEdgeWrapping;
  smokePuff.magFilter = THREE.LinearFilter;
  smokePuff.minFilter = THREE.LinearMipmapLinearFilter;
  smokePuff.generateMipmaps = true;
  smokePuff.needsUpdate = true;

  // 3. Asymmetric swirling organic flame tongue texture (zero geometric triangle!)
  const flameData = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / (size - 1); // 0 bottom -> 1 top
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      const px = (u - 0.5) * 2.0;

      // S-curve organic lick + strong vertical shear
      const curl = Math.sin(v * 5.2) * 0.16 * v + (tileFbm(u, v * 1.4, 4, 4, 6.8) - 0.5) * 0.52 * (0.3 + v * 0.85);
      const ax = Math.abs(px + curl);
      const bodyW = (0.68 - Math.pow(v, 0.72) * 0.54) * (0.65 + tileFbm(u, v, 5, 3, 19.4) * 0.72);
      const wispNoise = tileRidged(u + curl * 0.5, v * 1.6, 5, 4, 33.1);

      const envVert = smoothstep(0.0, 0.16, v) * smoothstep(0.96, 0.24, v - (wispNoise - 0.45) * 0.34);
      const outerBody = (1.0 - smoothstep(bodyW * 0.18, bodyW, ax)) * envVert;
      // Detached curling tendrils near upper flame
      const tendril =
        smoothstep(0.45, 0.85, wispNoise) *
        smoothstep(0.28, 0.72, v) *
        smoothstep(0.98, 0.62, v) *
        smoothstep(0.85, 0.15, Math.abs(px + curl * 1.25));
      const outer = Math.max(0, Math.min(1, outerBody * (0.55 + wispNoise * 0.65) + tendril * 0.68));
      const core = Math.max(0, Math.min(1, outer * smoothstep(0.55, 0.06, v) * (1.0 - smoothstep(0.05, 0.38, ax))));
      const alpha = Math.max(0, Math.min(1, smoothstep(0.08, 0.58, outer) * smoothstep(0.0, 0.08, u) * smoothstep(1.0, 0.92, u) * smoothstep(0.0, 0.06, v) * smoothstep(0.98, 0.78, v)));

      const i = (y * size + x) * 4;
      flameData[i] = Math.round(outer * 255);
      flameData[i + 1] = Math.round(core * 255);
      flameData[i + 2] = Math.round(wispNoise * 255);
      flameData[i + 3] = Math.round(alpha * 255);
    }
  }
  const flameWisp = new THREE.DataTexture(flameData, size, size, THREE.RGBAFormat);
  flameWisp.wrapS = flameWisp.wrapT = THREE.ClampToEdgeWrapping;
  flameWisp.magFilter = THREE.LinearFilter;
  flameWisp.minFilter = THREE.LinearMipmapLinearFilter;
  flameWisp.generateMipmaps = true;
  flameWisp.needsUpdate = true;

  return {
    noiseAtlas,
    smokePuff,
    flameWisp,
    dispose: () => {
      noiseAtlas.dispose();
      smokePuff.dispose();
      flameWisp.dispose();
    },
  };
}
