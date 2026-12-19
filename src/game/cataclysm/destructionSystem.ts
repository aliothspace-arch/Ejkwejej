/**
 * Hyperrealistic Real-Time Destruction Simulator for Umbra.
 * Manages persistent terrain craters, progressive building collapse (cabins, chapel, gate, cemetery),
 * real-time streamed tree snapping/toppling, multi-material fractured rigid-body debris pools,
 * roaring volumetric fires, billowing under-lit pyroclastic smoke plumes, and swirling embers.
 */

import * as THREE from 'three';
import type { CircleCollider, ObbCollider } from '../types';
import {
  clearCraters,
  computeBlastDamage,
  getActiveCraters,
  getCraterHeightDelta,
  registerCrater,
  stepDebrisBody,
  type DebrisBodyState,
  type MeteorTierSpec,
} from './cataclysmMath';
import {
  buildBentRoofPlateGeo,
  buildFracturedStoneGeo,
  buildJaggedTreeStumpGeo,
  buildRuinedBuildingShell,
  buildShardGeo,
  buildSplinteredTimberGeo,
  buildBrokenTreeTrunkGeo,
  buildVolcanicEjectaGeo,
  createCharredStoneTextures,
  createCharredWoodTextures,
  createMagmaCrustTextures,
} from './debrisGeometries';
import { createCataclysmVfxTextures, type CataclysmVfxTextures } from './vfxTextures';
import type { ChunkVegetationResult, DestructibleTreeRecord } from '../world/vegetationSystem';
import type { WorldCollisionIndex } from '../world/worldCollision';

export interface DestructibleBuilding {
  id: string;
  label: string;
  x: number;
  z: number;
  rotY: number;
  width: number;
  depth: number;
  wallHeight: number;
  root: THREE.Object3D;
  /** Optional extra colliders to clear when collapsed; otherwise area OBB sweep is used. */
  extraCircles?: CircleCollider[];
  extraObbs?: ObbCollider[];
  damage: number; // 0..1
  destroyed: boolean;
  ruinGroup: THREE.Group | null;
  ruinDisposables: THREE.BufferGeometry[];
}

export interface DestructionSystemDeps {
  getGroundHeight: (x: number, z: number) => number;
  collision: WorldCollisionIndex;
  getActiveChunks: () => Array<{ key: string; cx: number; cz: number; veg: ChunkVegetationResult }>;
  syncCraters: (
    craters: ReturnType<typeof getActiveCraters>,
    nowSec: number
  ) => void;
  onBlastCarImpulse?: (x: number, y: number, z: number, radius: number, power: number) => void;
  onBuildingDestroyed?: (id: string) => void;
}

interface DebrisInstancePool {
  mesh: THREE.InstancedMesh;
  bodies: DebrisBodyState[];
  scales: Float32Array;
  ages: Float32Array;
  maxAges: Float32Array;
  burning: Uint8Array;
  activeCount: number;
  cursor: number;
  capacity: number;
  burnSmokeTimer: Float32Array;
}

interface FireRecord {
  active: boolean;
  x: number;
  y: number;
  z: number;
  scale: number;
  age: number;
  maxAge: number;
  phase: number;
  intensity: number;
}

interface SmokeRecord {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  growRate: number;
  age: number;
  maxAge: number;
  phase: number;
  heat: number;
}

interface EmberRecord {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  size: number;
  phase: number;
}

interface StumpRecord {
  active: boolean;
  x: number;
  y: number;
  z: number;
  rot: number;
  sc: number;
  burnTimer: number;
}

// Module-scope zero-GC scratch helpers
const _m4 = new THREE.Matrix4();
const _zeroM4 = new THREE.Matrix4().makeScale(0, 0, 0);
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _eul = new THREE.Euler();
const _scl = new THREE.Vector3();
const _col = new THREE.Color();

const FIRE_VERT = /* glsl */ `
  attribute vec4 aFireData; // x=phase, y=life01, z=intensity, w=seed
  varying vec2 vUv;
  varying vec4 vFireData;
  void main() {
    vUv = uv;
    vFireData = aFireData;
    // Camera-facing cylindrical billboard keeping flames upright while facing viewer
    vec3 worldCenter = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vec3 scaleXYZ = vec3(
      length(instanceMatrix[0].xyz),
      length(instanceMatrix[1].xyz),
      length(instanceMatrix[2].xyz)
    );
    vec3 toCam = cameraPosition - worldCenter;
    toCam.y = 0.0;
    float lenXZ = length(toCam);
    vec3 fwd = lenXZ > 0.001 ? toCam / lenXZ : vec3(0.0, 0.0, 1.0);
    vec3 right = vec3(fwd.z, 0.0, -fwd.x);
    vec3 up = vec3(0.0, 1.0, 0.0);
    vec3 wp = worldCenter + right * (position.x * scaleXYZ.x) + up * ((position.y + 0.42) * scaleXYZ.y);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const FIRE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform sampler2D uFlameTex;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  varying vec4 vFireData;

  void main() {
    float phase = vFireData.x;
    float life01 = vFireData.y;
    float intensity = vFireData.z;
    float seed = vFireData.w;
    if (intensity <= 0.005 || life01 >= 1.0) discard;

    // Randomize horizontal flip, vertical aspect squash & gentle wind lean per flame instance
    float flip = fract(seed * 1.73) > 0.5 ? -1.0 : 1.0;
    vec2 uv = vUv;
    uv.x = (uv.x - 0.5) * flip + 0.5;
    float lean = (fract(seed * 3.11) - 0.5) * 0.22 * uv.y;
    uv.x += lean;

    float t = uTime * (1.15 + fract(phase) * 0.65) + phase * 9.0;
    // Domain-warp flame UVs using pre-baked seamless turbulence atlas (fast & richly curled!)
    vec4 n1 = texture2D(uNoiseTex, vec2(uv.x * 1.05 + phase * 3.1, uv.y * 0.72 - t * 0.68));
    vec4 n2 = texture2D(uNoiseTex, vec2(uv.x * 2.15 - n1.r * 0.32, uv.y * 1.45 - t * 1.24));
    vec2 warp = vec2(
      (n1.r - 0.5) * (0.14 + uv.y * 0.28) + (n2.b - 0.5) * 0.14 * uv.y,
      (n1.g - 0.5) * 0.10 + (n2.r - 0.5) * 0.08
    );
    vec2 wuv = clamp(uv + warp, vec2(0.0), vec2(1.0));
    vec4 fl = texture2D(uFlameTex, wuv);

    // Erode upper licks dynamically for curling tendrils & detached flame wisps
    float lick = smoothstep(0.14, 0.78, fl.r * (0.68 + n2.g * 0.68) - uv.y * 0.22);
    float core = clamp(fl.g * (0.78 + n1.b * 0.42) * smoothstep(0.58, 0.05, uv.y), 0.0, 1.0);
    float borderFade = smoothstep(0.0, 0.09, vUv.x) * smoothstep(1.0, 0.91, vUv.x) * smoothstep(0.0, 0.08, vUv.y) * smoothstep(0.98, 0.74, vUv.y);
    float fadeOut = 1.0 - smoothstep(0.70, 1.0, life01);
    float alpha = clamp(fl.a * lick * borderFade * fadeOut * intensity * 1.08, 0.0, 0.92);
    if (alpha < 0.035) discard;

    // Cinematic blackbody temperature ramp: smoky dark crimson tips -> rich molten orange -> tight warm amber base
    float temp = clamp(lick * 0.52 + core * 0.68 - uv.y * 0.38, 0.0, 1.25);
    vec3 sootEdge = vec3(0.06, 0.018, 0.012);
    vec3 crimson = vec3(0.68, 0.08, 0.015);
    vec3 molten = vec3(1.42, 0.36, 0.035);
    vec3 amber = vec3(2.05, 1.02, 0.24);
    vec3 col = mix(sootEdge, crimson, smoothstep(0.05, 0.32, temp));
    col = mix(col, molten, smoothstep(0.28, 0.68, temp));
    col = mix(col, amber, smoothstep(0.68, 1.08, temp));

    gl_FragColor = vec4(col, alpha);
  }
`;

const SMOKE_VERT = /* glsl */ `
  attribute vec4 aSmokeData; // x=phase, y=life01, z=heat, w=opacity
  varying vec2 vUv;
  varying vec4 vSmokeData;
  void main() {
    vUv = uv;
    vSmokeData = aSmokeData;
    vec3 worldCenter = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float sc = length(instanceMatrix[0].xyz);
    vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    float ang = aSmokeData.x * 6.28318 + aSmokeData.y * 0.9;
    float c = cos(ang), s = sin(ang);
    vec2 lp = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * sc;
    vec3 wp = worldCenter + right * lp.x + up * lp.y;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const SMOKE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform sampler2D uSmokeTex;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  varying vec4 vSmokeData;

  void main() {
    float phase = vSmokeData.x;
    float life = vSmokeData.y;
    float heat = vSmokeData.z;
    float op = vSmokeData.w;
    if (op <= 0.004 || life >= 1.0) discard;

    // Subtle internal drift on pre-baked normal-mapped cauliflower smoke puff
    vec2 turb = texture2D(uNoiseTex, vUv * 0.85 + vec2(phase * 2.7, -uTime * 0.055)).rg - 0.5;
    vec4 puff = texture2D(uSmokeTex, clamp(vUv + turb * 0.085 * (0.3 + life * 0.8), vec2(0.0), vec2(1.0)));

    float env = smoothstep(0.0, 0.14, life) * (1.0 - smoothstep(0.58, 1.0, life));
    float density = puff.r * smoothstep(0.05, 0.65, puff.r + (1.0 - life) * 0.2);
    float alpha = clamp(density * env * op * 0.92, 0.0, 0.94);
    if (alpha < 0.015) discard;

    // Reconstruct pseudo-normal & cavity AO for true directional self-shadowing
    vec2 nxy = puff.gb * 2.0 - 1.0;
    float nz = sqrt(max(0.05, 1.0 - dot(nxy, nxy)));
    vec3 nrm = normalize(vec3(nxy.x, nxy.y, nz));
    float ao = puff.a;

    // Cool moonlight rim from upper-left + blazing orange-red fire scatter from BELOW!
    float moonWrap = clamp(dot(nrm, normalize(vec3(-0.35, 0.82, 0.45))) * 0.5 + 0.5, 0.0, 1.0);
    float fireUnder = clamp(dot(nrm, normalize(vec3(0.0, -0.92, 0.35))) * 0.6 + 0.4, 0.0, 1.0);
    float creviceGlow = pow(clamp(1.0 - ao, 0.0, 1.0), 1.45);
    float heatFade = heat * (1.0 - smoothstep(0.10, 0.72, life));

    vec3 sootDark = vec3(0.018, 0.018, 0.024);
    vec3 sootRim = vec3(0.085, 0.098, 0.128);
    vec3 col = mix(sootDark, sootRim, moonWrap * ao * 0.85);
    // Internal fiery subsurface scattering peeking through shadowed cauliflower creases
    vec3 emberSub = mix(vec3(1.15, 0.18, 0.02), vec3(1.95, 0.62, 0.10), creviceGlow);
    col += emberSub * heatFade * (fireUnder * 0.62 + creviceGlow * 0.95);

    gl_FragColor = vec4(col, alpha);
  }
`;

const EMBER_VERT = /* glsl */ `
  attribute float aEmberAlpha;
  attribute float aEmberSize;
  varying float vAlpha;
  void main() {
    vAlpha = aEmberAlpha;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    // Crisp incandescent needle sparks (never oversized snowballs!)
    gl_PointSize = clamp(aEmberSize * (115.0 / max(1.0, -mvPos.z)), 1.2, 6.2);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const EMBER_FRAG = /* glsl */ `
  varying float vAlpha;
  void main() {
    if (vAlpha <= 0.01) discard;
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    // Slight vertical streak silhouette for velocity-dragged glowing sparks
    float d = length(vec2(p.x * 1.9, p.y * 0.78));
    if (d > 1.0) discard;
    float core = exp(-d * d * 6.5);
    vec3 col = mix(vec3(1.85, 0.32, 0.04), vec3(3.1, 1.85, 0.75), core);
    gl_FragColor = vec4(col, core * vAlpha);
  }
`;

export class DestructionSystem {
  public readonly group = new THREE.Group();
  private readonly deps: DestructionSystemDeps;
  private readonly buildings: DestructibleBuilding[] = [];

  private readonly stonePool: DebrisInstancePool;
  private readonly timberPool: DebrisInstancePool;
  private readonly roofPool: DebrisInstancePool;
  private readonly ejectaPool: DebrisInstancePool;
  private readonly shardPool: DebrisInstancePool;
  private readonly trunkPool: DebrisInstancePool;

  private readonly stumpMesh: THREE.InstancedMesh;
  private readonly stumps: StumpRecord[] = [];
  private stumpCursor = 0;

  // Fire, smoke & ember particle pools
  private readonly fireMesh: THREE.InstancedMesh;
  private readonly fireAttr: THREE.InstancedBufferAttribute;
  private readonly fireMat: THREE.ShaderMaterial;
  private readonly fires: FireRecord[] = [];
  private fireCursor = 0;

  private readonly smokeMesh: THREE.InstancedMesh;
  private readonly smokeAttr: THREE.InstancedBufferAttribute;
  private readonly smokeMat: THREE.ShaderMaterial;
  private readonly smokes: SmokeRecord[] = [];
  private smokeCursor = 0;

  private readonly emberPoints: THREE.Points;
  private readonly emberPosAttr: THREE.BufferAttribute;
  private readonly emberAlphaAttr: THREE.BufferAttribute;
  private readonly emberSizeAttr: THREE.BufferAttribute;
  private readonly embers: EmberRecord[] = [];
  private emberCursor = 0;

  private readonly ruinedStoneMat: THREE.MeshStandardMaterial;
  private readonly charredWoodMat: THREE.MeshStandardMaterial;
  private readonly roofMetalMat: THREE.MeshStandardMaterial;
  private readonly ejectaMat: THREE.MeshStandardMaterial;
  private readonly shardMat: THREE.MeshStandardMaterial;
  private readonly emberBedMat: THREE.MeshStandardMaterial;
  private readonly magmaTextures: { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture };
  public readonly vfxTextures: CataclysmVfxTextures;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private simTime = 0;
  private craterSyncTimer = 0;
  private totalTreesDestroyed = 0;
  private totalBuildingsDestroyed = 0;

  constructor(deps: DestructionSystemDeps) {
    this.deps = deps;
    this.group.name = 'CataclysmDestructionSystem';

    this.magmaTextures = createMagmaCrustTextures();
    this.vfxTextures = createCataclysmVfxTextures();
    const stoneTex = createCharredStoneTextures();
    const woodTex = createCharredWoodTextures();
    this.disposables.push(
      this.magmaTextures.map,
      this.magmaTextures.emissiveMap,
      this.vfxTextures,
      stoneTex.map,
      stoneTex.bumpMap,
      woodTex.map,
      woodTex.bumpMap
    );

    // Rich PBR materials with charred ashlar masonry, cracked burnt timber & molten obsidian basalt
    this.ruinedStoneMat = new THREE.MeshStandardMaterial({
      map: stoneTex.map,
      bumpMap: stoneTex.bumpMap,
      bumpScale: 0.12,
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.05,
      color: 0xffffff,
    });
    this.charredWoodMat = new THREE.MeshStandardMaterial({
      map: woodTex.map,
      bumpMap: woodTex.bumpMap,
      bumpScale: 0.09,
      vertexColors: true,
      roughness: 0.90,
      metalness: 0.02,
      color: 0xffffff,
    });
    this.roofMetalMat = new THREE.MeshStandardMaterial({
      map: stoneTex.map,
      vertexColors: true,
      roughness: 0.46,
      metalness: 0.62,
      emissive: new THREE.Color(0x280c03),
      emissiveIntensity: 0.28,
      side: THREE.DoubleSide,
      color: 0xc2b2a4,
    });
    this.ejectaMat = new THREE.MeshStandardMaterial({
      map: this.magmaTextures.map,
      emissiveMap: this.magmaTextures.emissiveMap,
      emissive: new THREE.Color(0xff420a),
      emissiveIntensity: 1.45,
      roughness: 0.92,
      metalness: 0.08,
    });
    this.shardMat = new THREE.MeshStandardMaterial({
      color: 0xbdd6e6,
      roughness: 0.14,
      metalness: 0.85,
      transparent: true,
      opacity: 0.68,
      side: THREE.DoubleSide,
    });
    this.emberBedMat = new THREE.MeshStandardMaterial({
      map: this.magmaTextures.map,
      emissiveMap: this.magmaTextures.emissiveMap,
      emissive: new THREE.Color(0xff3808),
      emissiveIntensity: 1.35,
      roughness: 0.96,
      metalness: 0.0,
    });
    this.disposables.push(
      this.ruinedStoneMat,
      this.charredWoodMat,
      this.roofMetalMat,
      this.ejectaMat,
      this.shardMat,
      this.emberBedMat
    );

    // Build hyperrealistic procedural fractured geometries
    const stoneGeo = buildFracturedStoneGeo(11);
    const timberGeo = buildSplinteredTimberGeo(23);
    const roofGeo = buildBentRoofPlateGeo(37);
    const ejectaGeo = buildVolcanicEjectaGeo(53);
    const shardGeo = buildShardGeo(71);
    const trunkGeo = buildBrokenTreeTrunkGeo(89);
    const stumpGeo = buildJaggedTreeStumpGeo(101);
    this.disposables.push(stoneGeo, timberGeo, roofGeo, ejectaGeo, shardGeo, trunkGeo, stumpGeo);

    this.stonePool = this.createPool(stoneGeo, this.ruinedStoneMat, 220, true);
    this.timberPool = this.createPool(timberGeo, this.charredWoodMat, 240, true);
    this.roofPool = this.createPool(roofGeo, this.roofMetalMat, 64, true);
    this.ejectaPool = this.createPool(ejectaGeo, this.ejectaMat, 120, true);
    this.shardPool = this.createPool(shardGeo, this.shardMat, 96, false);
    this.trunkPool = this.createPool(trunkGeo, this.charredWoodMat, 48, true);

    // Jagged burning stumps anchored at real snapped tree sites
    const stumpCap = 64;
    this.stumpMesh = new THREE.InstancedMesh(stumpGeo, this.charredWoodMat, stumpCap);
    this.stumpMesh.castShadow = true;
    this.stumpMesh.receiveShadow = true;
    this.stumpMesh.frustumCulled = false;
    for (let i = 0; i < stumpCap; i++) {
      this.stumpMesh.setMatrixAt(i, _zeroM4);
      this.stumps.push({ active: false, x: 0, y: 0, z: 0, rot: 0, sc: 1, burnTimer: 0 });
    }
    this.stumpMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.stumpMesh);

    // Volumetric blackbody fire sheet pool
    const fireCap = 200;
    const fireGeo = new THREE.PlaneGeometry(1, 1);
    const fireData = new Float32Array(fireCap * 4);
    this.fireAttr = new THREE.InstancedBufferAttribute(fireData, 4);
    fireGeo.setAttribute('aFireData', this.fireAttr);
    this.fireMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uFlameTex: { value: this.vfxTextures.flameWisp },
        uNoiseTex: { value: this.vfxTextures.noiseAtlas },
      },
      vertexShader: FIRE_VERT,
      fragmentShader: FIRE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    this.fireMesh = new THREE.InstancedMesh(fireGeo, this.fireMat, fireCap);
    this.fireMesh.frustumCulled = false;
    this.fireMesh.renderOrder = 14;
    for (let i = 0; i < fireCap; i++) {
      this.fireMesh.setMatrixAt(i, _zeroM4);
      this.fires.push({ active: false, x: 0, y: 0, z: 0, scale: 1, age: 0, maxAge: 1, phase: Math.random(), intensity: 0 });
    }
    this.fireMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.fireMesh);
    this.disposables.push(fireGeo, this.fireMat);

    // Billowing pyroclastic smoke pool (under-lit by active fire!)
    const smokeCap = 120;
    const smokeGeo = new THREE.PlaneGeometry(1, 1);
    const smokeData = new Float32Array(smokeCap * 4);
    this.smokeAttr = new THREE.InstancedBufferAttribute(smokeData, 4);
    smokeGeo.setAttribute('aSmokeData', this.smokeAttr);
    this.smokeMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSmokeTex: { value: this.vfxTextures.smokePuff },
        uNoiseTex: { value: this.vfxTextures.noiseAtlas },
      },
      vertexShader: SMOKE_VERT,
      fragmentShader: SMOKE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    this.smokeMesh = new THREE.InstancedMesh(smokeGeo, this.smokeMat, smokeCap);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 12;
    for (let i = 0; i < smokeCap; i++) {
      this.smokeMesh.setMatrixAt(i, _zeroM4);
      this.smokes.push({ active: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, size: 1, growRate: 1, age: 0, maxAge: 1, phase: Math.random(), heat: 0 });
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.smokeMesh);
    this.disposables.push(smokeGeo, this.smokeMat);

    // Swirling glowing ember storm points
    const emberCap = 420;
    const emberPos = new Float32Array(emberCap * 3);
    const emberAlpha = new Float32Array(emberCap);
    const emberSize = new Float32Array(emberCap);
    const emberGeo = new THREE.BufferGeometry();
    this.emberPosAttr = new THREE.BufferAttribute(emberPos, 3);
    this.emberAlphaAttr = new THREE.BufferAttribute(emberAlpha, 1);
    this.emberSizeAttr = new THREE.BufferAttribute(emberSize, 1);
    emberGeo.setAttribute('position', this.emberPosAttr);
    emberGeo.setAttribute('aEmberAlpha', this.emberAlphaAttr);
    emberGeo.setAttribute('aEmberSize', this.emberSizeAttr);
    const emberMat = new THREE.ShaderMaterial({
      vertexShader: EMBER_VERT,
      fragmentShader: EMBER_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.emberPoints = new THREE.Points(emberGeo, emberMat);
    this.emberPoints.frustumCulled = false;
    this.emberPoints.renderOrder = 15;
    for (let i = 0; i < emberCap; i++) {
      this.embers.push({ active: false, x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, age: 0, maxAge: 1, size: 1, phase: Math.random() });
    }
    this.group.add(this.emberPoints);
    this.disposables.push(emberGeo, emberMat);
  }

  private createPool(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    capacity: number,
    castShadow: boolean
  ): DebrisInstancePool {
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    const bodies: DebrisBodyState[] = [];
    for (let i = 0; i < capacity; i++) {
      mesh.setMatrixAt(i, _zeroM4);
      bodies.push({
        px: 0, py: -999, pz: 0,
        vx: 0, vy: 0, vz: 0,
        rx: 0, ry: 0, rz: 0,
        avx: 0, avy: 0, avz: 0,
        halfHeight: 0.25, restitution: 0.28, friction: 4.5, drag: 0.22, settled: true,
      });
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.group.add(mesh);
    return {
      mesh,
      bodies,
      scales: new Float32Array(capacity),
      ages: new Float32Array(capacity),
      maxAges: new Float32Array(capacity),
      burning: new Uint8Array(capacity),
      burnSmokeTimer: new Float32Array(capacity),
      activeCount: 0,
      cursor: 0,
      capacity,
    };
  }

  public registerBuilding(spec: Omit<DestructibleBuilding, 'damage' | 'destroyed' | 'ruinGroup' | 'ruinDisposables'>): void {
    this.buildings.push({
      ...spec,
      damage: 0,
      destroyed: false,
      ruinGroup: null,
      ruinDisposables: [],
    });
  }

  public getStats(): {
    craters: number;
    treesDestroyed: number;
    buildingsDestroyed: number;
    activeFires: number;
  } {
    let activeFires = 0;
    for (let i = 0; i < this.fires.length; i++) if (this.fires[i].active) activeFires++;
    return {
      craters: getActiveCraters().length,
      treesDestroyed: this.totalTreesDestroyed,
      buildingsDestroyed: this.totalBuildingsDestroyed,
      activeFires,
    };
  }

  /**
   * Executes a full real-time cataclysmic destruction event at world (x, y, z).
   * Carves crater, fractures buildings, snaps/topples trees, launches physics debris,
   * ignites roaring fires, spawns smoke & embers, and applies car blast impulse.
   */
  public detonate(ix: number, iz: number, tier: MeteorTierSpec): void {
    const seed = Math.random() * 1000;
    // 1. Carve persistent real-time terrain crater
    registerCrater({
      x: ix,
      z: iz,
      radius: tier.craterRadius,
      depth: tier.craterDepth,
      rimHeight: tier.rimHeight,
      createdAt: this.simTime,
      intensity: Math.min(1, 0.72 + tier.tier * 0.08),
      seed,
    });
    this.deps.syncCraters(getActiveCraters(), this.simTime);

    // Re-seat any previously destroyed building ruins firmly into the newly carved crater bowl
    for (const b of this.buildings) {
      if (b.destroyed && b.ruinGroup) {
        b.ruinGroup.position.y = this.deps.getGroundHeight(b.x, b.z) - 0.15;
      }
    }

    const craterFloorY = this.deps.getGroundHeight(ix, iz);

    // 2. Blast radial debris across all material pools (stone, timber, roof, ejecta, glass shards)
    this.spawnBlastDebris(ix, craterFloorY + 0.6, iz, tier);

    // 3. Snap & launch real streamed trees inside blast radius!
    this.destroyTreesInRadius(ix, iz, tier.blastRadius, tier.maxFallenTrees, tier.tier);

    // 4. Progressively damage or completely collapse nearby houses/chapel/gate/structures!
    this.damageBuildingsInRadius(ix, iz, tier.blastRadius * 1.12, tier.structuralDamage, tier.tier);

    // 5. Ignite persistent roaring world fires across crater core, rim & blast field
    const fireN = tier.fireCount;
    for (let i = 0; i < fireN; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.pow(Math.random(), 0.72) * tier.craterRadius * 1.38;
      const fx = ix + Math.cos(a) * rr;
      const fz = iz + Math.sin(a) * rr;
      const fy = this.deps.getGroundHeight(fx, fz);
      const isCore = rr < tier.craterRadius * 0.55;
      this.spawnFire(
        fx,
        fy - 0.12,
        fz,
        (isCore ? 2.2 : 1.3) + Math.random() * (1.2 + tier.tier * 0.38),
        38 + Math.random() * 55,
        isCore ? 1.15 : 0.92
      );
    }

    // 6. Towering billowing pyroclastic smoke plume under-lit by fireball heat
    for (let i = 0; i < tier.smokeCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * tier.craterRadius * 1.1;
      const sx = ix + Math.cos(a) * rr;
      const sz = iz + Math.sin(a) * rr;
      const sy = craterFloorY + 1.5 + Math.random() * 5.0;
      this.spawnSmoke(
        sx, sy, sz,
        Math.cos(a) * (1.4 + Math.random() * 2.6),
        4.2 + Math.random() * (3.5 + tier.tier * 1.1),
        Math.sin(a) * (1.4 + Math.random() * 2.6),
        3.6 + Math.random() * (2.8 + tier.tier * 0.75),
        2.4 + Math.random() * 1.6,
        9 + Math.random() * 11,
        1.25
      );
    }

    // 7. Violent incandescent ember & ash spark fountain
    for (let i = 0; i < tier.emberBurst; i++) {
      const a = Math.random() * Math.PI * 2;
      const speed = 5 + Math.random() * (18 + tier.tier * 6);
      const rr = Math.random() * (tier.craterRadius * 0.65);
      this.spawnEmber(
        ix + Math.cos(a) * rr,
        craterFloorY + 0.5 + Math.random() * 2.5,
        iz + Math.sin(a) * rr,
        Math.cos(a) * speed,
        10 + Math.random() * (24 + tier.tier * 7),
        Math.sin(a) * speed,
        2.2 + Math.random() * 4.5,
        1.1 + Math.random() * 2.6
      );
    }

    // 8. Push physical blast wave into drivable hypercar if inside radius
    this.deps.onBlastCarImpulse?.(ix, craterFloorY, iz, tier.blastRadius * 1.18, tier.tier);
  }

  private spawnPoolBody(
    pool: DebrisInstancePool,
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    scale: number,
    halfHeight: number,
    restitution: number,
    maxAge: number,
    burning: boolean,
    avx = (Math.random() - 0.5) * 11,
    avy = (Math.random() - 0.5) * 11,
    avz = (Math.random() - 0.5) * 11
  ): void {
    const idx = pool.cursor;
    pool.cursor = (pool.cursor + 1) % pool.capacity;
    const b = pool.bodies[idx];
    b.px = px; b.py = py; b.pz = pz;
    b.vx = vx; b.vy = vy; b.vz = vz;
    b.rx = Math.random() * Math.PI * 2;
    b.ry = Math.random() * Math.PI * 2;
    b.rz = Math.random() * Math.PI * 2;
    b.avx = avx; b.avy = avy; b.avz = avz;
    b.halfHeight = halfHeight * scale;
    b.restitution = restitution;
    b.friction = 4.2 + Math.random() * 1.8;
    b.drag = 0.16 + Math.random() * 0.14;
    b.settled = false;
    pool.scales[idx] = scale;
    pool.ages[idx] = 0;
    pool.maxAges[idx] = maxAge;
    pool.burning[idx] = burning ? 1 : 0;
    pool.burnSmokeTimer[idx] = Math.random() * 0.3;
    pool.activeCount = Math.min(pool.capacity, pool.activeCount + 1);
  }

  private spawnBlastDebris(ix: number, iy: number, iz: number, tier: MeteorTierSpec): void {
    const baseSpeed = 9 + tier.tier * 4.2;
    const nStone = Math.floor(tier.debrisCount * 0.36);
    const nTimber = Math.floor(tier.debrisCount * 0.32);
    const nEjecta = Math.floor(tier.debrisCount * 0.24);
    const nRoof = Math.max(4, Math.floor(tier.debrisCount * 0.08));

    for (let i = 0; i < nStone; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = baseSpeed * (0.35 + Math.random() * 0.95);
      const rr = Math.random() * tier.craterRadius * 0.45;
      this.spawnPoolBody(
        this.stonePool,
        ix + Math.cos(a) * rr, iy + 0.4 + Math.random() * 1.6, iz + Math.sin(a) * rr,
        Math.cos(a) * spd, 8 + Math.random() * (14 + tier.tier * 3.5), Math.sin(a) * spd,
        0.55 + Math.random() * (0.95 + tier.tier * 0.16),
        0.26, 0.24, 95, Math.random() < 0.25
      );
    }

    for (let i = 0; i < nTimber; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = baseSpeed * (0.4 + Math.random() * 1.0);
      const rr = Math.random() * tier.craterRadius * 0.5;
      this.spawnPoolBody(
        this.timberPool,
        ix + Math.cos(a) * rr, iy + 0.8 + Math.random() * 1.8, iz + Math.sin(a) * rr,
        Math.cos(a) * spd, 9 + Math.random() * (15 + tier.tier * 3.0), Math.sin(a) * spd,
        0.65 + Math.random() * 0.85,
        0.12, 0.28, 95, Math.random() < 0.55
      );
    }

    for (let i = 0; i < nEjecta; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = baseSpeed * (0.28 + Math.random() * 0.85);
      const rr = Math.random() * tier.craterRadius * 0.35;
      this.spawnPoolBody(
        this.ejectaPool,
        ix + Math.cos(a) * rr, iy + 0.5 + Math.random() * 1.2, iz + Math.sin(a) * rr,
        Math.cos(a) * spd, 12 + Math.random() * (18 + tier.tier * 4.5), Math.sin(a) * spd,
        0.5 + Math.random() * (1.05 + tier.tier * 0.22),
        0.34, 0.2, 85, true
      );
    }

    for (let i = 0; i < nRoof; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = baseSpeed * (0.55 + Math.random() * 0.85);
      this.spawnPoolBody(
        this.roofPool,
        ix, iy + 1.4, iz,
        Math.cos(a) * spd, 10 + Math.random() * 16, Math.sin(a) * spd,
        0.85 + Math.random() * 0.65,
        0.12, 0.22, 95, Math.random() < 0.35
      );
    }
  }

  private hideTreeInMeshes(veg: ChunkVegetationResult, rec: DestructibleTreeRecord): void {
    const tm = veg.treeMeshes;
    if (rec.kind === 'pine') {
      if (tm.pineTrunk) { tm.pineTrunk.setMatrixAt(rec.index, _zeroM4); tm.pineTrunk.instanceMatrix.needsUpdate = true; }
      if (tm.pineFol) { tm.pineFol.setMatrixAt(rec.index, _zeroM4); tm.pineFol.instanceMatrix.needsUpdate = true; }
      if (tm.pineImp) { tm.pineImp.setMatrixAt(rec.index, _zeroM4); tm.pineImp.instanceMatrix.needsUpdate = true; }
    } else if (rec.kind === 'oak') {
      if (tm.oakTrunk) { tm.oakTrunk.setMatrixAt(rec.index, _zeroM4); tm.oakTrunk.instanceMatrix.needsUpdate = true; }
      if (tm.oakFol) { tm.oakFol.setMatrixAt(rec.index, _zeroM4); tm.oakFol.instanceMatrix.needsUpdate = true; }
      if (tm.oakImp) { tm.oakImp.setMatrixAt(rec.index, _zeroM4); tm.oakImp.instanceMatrix.needsUpdate = true; }
    } else {
      if (tm.dead) { tm.dead.setMatrixAt(rec.index, _zeroM4); tm.dead.instanceMatrix.needsUpdate = true; }
    }
  }

  private destroyTreesInRadius(ix: number, iz: number, radius: number, maxTrees: number, tierNum: number): void {
    const chunks = this.deps.getActiveChunks();
    const rSq = radius * radius;
    let felled = 0;

    for (let ci = 0; ci < chunks.length && felled < maxTrees; ci++) {
      const ch = chunks[ci];
      const trees = ch.veg.destructibleTrees;
      for (let ti = 0; ti < trees.length && felled < maxTrees; ti++) {
        const rec = trees[ti];
        if (rec.destroyed) continue;
        const dx = rec.x - ix;
        const dz = rec.z - iz;
        const dSq = dx * dx + dz * dz;
        if (dSq > rSq) continue;

        rec.destroyed = true;
        felled++;
        this.totalTreesDestroyed++;

        // Hide live instanced tree & remove trunk collision immediately
        this.hideTreeInMeshes(ch.veg, rec);
        this.deps.collision.removeChunkCircle(ch.key, rec.collider);

        const dist = Math.sqrt(dSq) || 1;
        const nx = dx / dist;
        const nz = dz / dist;
        const baseY = this.deps.getGroundHeight(rec.x, rec.z);

        // Anchor a jagged splintered burning stump right on the cratered ground
        const sIdx = this.stumpCursor;
        this.stumpCursor = (this.stumpCursor + 1) % this.stumps.length;
        const st = this.stumps[sIdx];
        st.active = true; st.x = rec.x; st.y = baseY; st.z = rec.z;
        st.rot = rec.rot; st.sc = rec.sc; st.burnTimer = 60 + Math.random() * 45;
        _pos.set(rec.x, baseY, rec.z);
        _eul.set(0, rec.rot, 0);
        _quat.setFromEuler(_eul);
        _scl.set(rec.sc, rec.sc, rec.sc);
        _m4.compose(_pos, _quat, _scl);
        this.stumpMesh.setMatrixAt(sIdx, _m4);
        this.stumpMesh.instanceMatrix.needsUpdate = true;

        // Launch fractured burning tree trunk outward with blast momentum!
        const force = (1.0 - dist / radius) * (8 + tierNum * 3.4) + 3.5;
        this.spawnPoolBody(
          this.trunkPool,
          rec.x + nx * 0.4, baseY + 3.2 * rec.sc, rec.z + nz * 0.4,
          nx * force + (Math.random() - 0.5) * 3.0,
          4.5 + force * 0.65,
          nz * force + (Math.random() - 0.5) * 3.0,
          rec.sc * 0.92,
          0.28, 0.2, 120, true,
          (Math.random() - 0.5) * 3.5,
          (Math.random() - 0.5) * 2.5,
          -nz * (2.5 + Math.random() * 2.2)
        );

        // Splintering wood shards & fire on stump
        this.spawnFire(rec.x, baseY + 0.72 * rec.sc, rec.z, 1.35 + rec.sc * 0.5, 42 + Math.random() * 35, 0.95);
        for (let k = 0; k < 2; k++) {
          this.spawnPoolBody(
            this.timberPool,
            rec.x, baseY + 2.2, rec.z,
            nx * (force + 3 + Math.random() * 6) + (Math.random() - 0.5) * 4,
            6 + Math.random() * 8,
            nz * (force + 3 + Math.random() * 6) + (Math.random() - 0.5) * 4,
            0.55 + Math.random() * 0.4,
            0.1, 0.3, 75, true
          );
        }
      }
    }
  }

  private damageBuildingsInRadius(
    ix: number,
    iz: number,
    radius: number,
    damageMult: number,
    tierNum: number
  ): void {
    for (let i = 0; i < this.buildings.length; i++) {
      const b = this.buildings[i];
      if (b.destroyed) continue;
      const dx = b.x - ix;
      const dz = b.z - iz;
      const dist = Math.hypot(dx, dz);
      const effDist = Math.max(0, dist - Math.max(b.width, b.depth) * 0.45);
      const dmg = computeBlastDamage(effDist, radius, damageMult);
      if (dmg <= 0.08) continue;

      b.damage = Math.min(1, b.damage + dmg);
      const by = this.deps.getGroundHeight(b.x, b.z);
      const dirX = dist > 0.1 ? dx / dist : 0;
      const dirZ = dist > 0.1 ? dz / dist : 1;

      // Always blast masonry, shattered glass shards, roof slabs & timbers outward from damaged wall!
      const shardBurst = Math.floor(14 + dmg * 22);
      for (let k = 0; k < shardBurst; k++) {
        const px = b.x + (Math.random() - 0.5) * b.width;
        const py = by + 0.9 + Math.random() * b.wallHeight;
        const pz = b.z + (Math.random() - 0.5) * b.depth;
        const spd = 7 + Math.random() * (14 + tierNum * 3.2);
        const mod = k % 4;
        const pool = mod === 0 ? this.stonePool : mod === 1 ? this.timberPool : mod === 2 ? this.shardPool : this.roofPool;
        this.spawnPoolBody(
          pool,
          px, py, pz,
          dirX * spd + (Math.random() - 0.5) * 9,
          4 + Math.random() * 13,
          dirZ * spd + (Math.random() - 0.5) * 9,
          mod === 2 ? 0.9 + Math.random() * 0.8 : 0.75 + Math.random() * 0.9,
          mod === 2 ? 0.06 : 0.2,
          mod === 2 ? 0.15 : 0.26,
          100,
          mod === 1 && Math.random() < 0.65
        );
      }

      // Ignite roaring fires clinging to damaged facade / eaves
      const facadeFires = b.damage >= 0.7 ? 12 : 6;
      for (let k = 0; k < facadeFires; k++) {
        this.spawnFire(
          b.x + (Math.random() - 0.5) * b.width * 0.92,
          by + 0.4 + Math.random() * (b.wallHeight * (b.damage >= 0.7 ? 0.65 : 0.95)),
          b.z + (Math.random() - 0.5) * b.depth * 0.92,
          1.9 + Math.random() * 2.2,
          55 + Math.random() * 55,
          1.12
        );
      }

      // Full structural collapse! Swap intact house/chapel for hyperrealistic ruined shell & free colliders
      if (b.damage >= 0.7) {
        b.destroyed = true;
        this.totalBuildingsDestroyed++;
        b.root.visible = false;

        // Clear static collision inside building footprint so player walks through ruins!
        this.deps.collision.removeStaticObbsInArea(b.x, b.z, Math.max(b.width, b.depth) * 0.68);
        if (b.extraCircles) {
          for (const c of b.extraCircles) this.deps.collision.removeStaticCircle(c);
        }
        if (b.extraObbs) {
          for (const o of b.extraObbs) this.deps.collision.removeStaticObb(o);
        }

        const shell = buildRuinedBuildingShell(
          b.width,
          b.depth,
          b.wallHeight,
          Math.abs(Math.floor(b.x * 13 + b.z * 7)),
          this.ruinedStoneMat,
          this.charredWoodMat,
          this.emberBedMat
        );
        // Seat ruin firmly onto the blasted ground (with deep -2.2m foundation skirt beneath!)
        const baseY = this.deps.getGroundHeight(b.x, b.z);
        shell.group.position.set(b.x, baseY - 0.15, b.z);
        shell.group.rotation.y = b.rotY;
        this.group.add(shell.group);
        b.ruinGroup = shell.group;
        b.ruinDisposables = shell.disposables;
        this.deps.onBuildingDestroyed?.(b.id);

        // Billowing dark collapse dust & fire smoke
        for (let s = 0; s < 10; s++) {
          this.spawnSmoke(
            b.x + (Math.random() - 0.5) * b.width,
            baseY + 1.8 + Math.random() * 2.5,
            b.z + (Math.random() - 0.5) * b.depth,
            (Math.random() - 0.5) * 3.5,
            3.5 + Math.random() * 4.5,
            (Math.random() - 0.5) * 3.5,
            4.2 + Math.random() * 3.2,
            2.2 + Math.random() * 1.6,
            12 + Math.random() * 10,
            1.15
          );
        }
      }
    }
  }

  public spawnFire(x: number, y: number, z: number, scale: number, maxAge: number, intensity = 1.0): void {
    const idx = this.fireCursor;
    this.fireCursor = (this.fireCursor + 1) % this.fires.length;
    const f = this.fires[idx];
    f.active = true; f.x = x; f.y = y; f.z = z;
    f.scale = scale; f.age = 0; f.maxAge = maxAge; f.intensity = intensity;
  }

  public spawnSmoke(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    size: number, growRate: number, maxAge: number, heat = 0.8
  ): void {
    const idx = this.smokeCursor;
    this.smokeCursor = (this.smokeCursor + 1) % this.smokes.length;
    const s = this.smokes[idx];
    s.active = true; s.x = x; s.y = y; s.z = z;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.size = size; s.growRate = growRate; s.age = 0; s.maxAge = maxAge; s.heat = heat;
  }

  public spawnEmber(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    maxAge: number, size: number
  ): void {
    const idx = this.emberCursor;
    this.emberCursor = (this.emberCursor + 1) % this.embers.length;
    const e = this.embers[idx];
    e.active = true; e.x = x; e.y = y; e.z = z;
    e.vx = vx; e.vy = vy; e.vz = vz;
    e.age = 0; e.maxAge = maxAge; e.size = size;
  }

  public update(dt: number, windX: number, windZ: number): void {
    this.simTime += dt;
    this.fireMat.uniforms.uTime.value = this.simTime;
    this.smokeMat.uniforms.uTime.value = this.simTime;

    // Periodic crater cooling uniform sync (~10 Hz, zero overhead)
    this.craterSyncTimer += dt;
    if (this.craterSyncTimer >= 0.1 && getActiveCraters().length > 0) {
      this.craterSyncTimer = 0;
      this.deps.syncCraters(getActiveCraters(), this.simTime);
    }

    // 1. Step rigid-body debris pools against live cratered ground height
    this.updatePool(this.stonePool, dt);
    this.updatePool(this.timberPool, dt);
    this.updatePool(this.roofPool, dt);
    this.updatePool(this.ejectaPool, dt);
    this.updatePool(this.shardPool, dt);
    this.updatePool(this.trunkPool, dt);

    // 2. Active volumetric world fires spawn rising smoke & updraft embers
    const fireData = this.fireAttr.array as Float32Array;
    let fireDirty = false;
    for (let i = 0; i < this.fires.length; i++) {
      const f = this.fires[i];
      if (!f.active) continue;
      fireDirty = true;
      f.age += dt;
      if (f.age >= f.maxAge) {
        f.active = false;
        this.fireMesh.setMatrixAt(i, _zeroM4);
        fireData[i * 4 + 2] = 0;
        continue;
      }
      const life01 = f.age / f.maxAge;
      const flicker = 0.92 + Math.sin(this.simTime * 11.3 + f.phase * 19.0) * 0.1;
      const sc = f.scale * flicker * (1.0 - Math.max(0, life01 - 0.65) * 1.4);
      _pos.set(f.x, f.y, f.z);
      _quat.identity();
      _scl.set(sc * 0.85, sc * 1.32, sc * 0.85);
      _m4.compose(_pos, _quat, _scl);
      this.fireMesh.setMatrixAt(i, _m4);
      fireData[i * 4] = f.phase;
      fireData[i * 4 + 1] = life01;
      fireData[i * 4 + 2] = f.intensity;
      fireData[i * 4 + 3] = i * 0.37;

      // Occasional smoke puff & ember spark rising off roaring fire
      if (Math.random() < dt * 0.55) {
        this.spawnSmoke(
          f.x + (Math.random() - 0.5) * 0.9,
          f.y + sc * 0.85,
          f.z + (Math.random() - 0.5) * 0.9,
          windX * 0.28 + (Math.random() - 0.5) * 0.7,
          2.2 + Math.random() * 1.8,
          windZ * 0.28 + (Math.random() - 0.5) * 0.7,
          1.8 + sc * 0.65,
          1.4 + Math.random() * 0.9,
          6 + Math.random() * 6,
          0.9 * (1 - life01)
        );
      }
      if (Math.random() < dt * 2.2) {
        this.spawnEmber(
          f.x + (Math.random() - 0.5) * sc * 0.4,
          f.y + sc * 0.5,
          f.z + (Math.random() - 0.5) * sc * 0.4,
          windX * 0.65 + (Math.random() - 0.5) * 2.6,
          3.8 + Math.random() * 5.2,
          windZ * 0.65 + (Math.random() - 0.5) * 2.6,
          1.6 + Math.random() * 2.2,
          0.65 + Math.random() * 1.15
        );
      }
    }
    if (fireDirty) {
      this.fireMesh.instanceMatrix.needsUpdate = true;
      this.fireAttr.needsUpdate = true;
    }

    // 3. Billowing pyroclastic smoke plume update
    const smokeData = this.smokeAttr.array as Float32Array;
    let smokeDirty = false;
    for (let i = 0; i < this.smokes.length; i++) {
      const s = this.smokes[i];
      if (!s.active) continue;
      smokeDirty = true;
      s.age += dt;
      if (s.age >= s.maxAge) {
        s.active = false;
        this.smokeMesh.setMatrixAt(i, _zeroM4);
        smokeData[i * 4 + 3] = 0;
        continue;
      }
      const life01 = s.age / s.maxAge;
      s.vx += (windX * 0.35 - s.vx) * dt * 0.65;
      s.vz += (windZ * 0.35 - s.vz) * dt * 0.65;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;
      s.size += s.growRate * dt * (1.0 - life01 * 0.55);
      _pos.set(s.x, s.y, s.z);
      _quat.identity();
      _scl.set(s.size, s.size, s.size);
      _m4.compose(_pos, _quat, _scl);
      this.smokeMesh.setMatrixAt(i, _m4);
      smokeData[i * 4] = s.phase;
      smokeData[i * 4 + 1] = life01;
      smokeData[i * 4 + 2] = s.heat;
      smokeData[i * 4 + 3] = 0.88;
    }
    if (smokeDirty) {
      this.smokeMesh.instanceMatrix.needsUpdate = true;
      this.smokeAttr.needsUpdate = true;
    }

    // 4. Updraft glowing embers with helical turbulence
    const ep = this.emberPosAttr.array as Float32Array;
    const ea = this.emberAlphaAttr.array as Float32Array;
    const es = this.emberSizeAttr.array as Float32Array;
    let emberDirty = false;
    for (let i = 0; i < this.embers.length; i++) {
      const e = this.embers[i];
      if (!e.active) continue;
      emberDirty = true;
      e.age += dt;
      if (e.age >= e.maxAge) {
        e.active = false;
        ea[i] = 0;
        ep[i * 3 + 1] = -999;
        continue;
      }
      const life01 = e.age / e.maxAge;
      const swirl = Math.sin(this.simTime * 3.8 + e.phase * 14.0) * 4.2;
      e.vx += (windX * 0.55 + swirl - e.vx) * dt * 1.4;
      e.vz += (windZ * 0.55 + Math.cos(this.simTime * 3.1 + e.phase * 11.0) * 4.2 - e.vz) * dt * 1.4;
      e.vy = Math.max(-2.5, e.vy - 4.2 * dt);
      e.x += e.vx * dt;
      e.y += e.vy * dt;
      e.z += e.vz * dt;
      ep[i * 3] = e.x; ep[i * 3 + 1] = e.y; ep[i * 3 + 2] = e.z;
      ea[i] = (1.0 - life01 * life01) * (0.72 + 0.28 * Math.sin(this.simTime * 18.0 + e.phase * 30.0));
      es[i] = e.size * (1.0 - life01 * 0.55);
    }
    if (emberDirty) {
      this.emberPosAttr.needsUpdate = true;
      this.emberAlphaAttr.needsUpdate = true;
      this.emberSizeAttr.needsUpdate = true;
    }

    // Pulse crater magma emissive glow softly
    const glow = 1.9 + Math.sin(this.simTime * 4.2) * 0.45;
    this.ejectaMat.emissiveIntensity = glow;
    this.emberBedMat.emissiveIntensity = glow * 1.15;
  }

  private updatePool(pool: DebrisInstancePool, dt: number): void {
    if (pool.activeCount === 0) return;
    let dirty = false;
    for (let i = 0; i < pool.capacity; i++) {
      const maxA = pool.maxAges[i];
      if (maxA <= 0) continue;
      pool.ages[i] += dt;
      const b = pool.bodies[i];
      if (pool.ages[i] >= maxA) {
        pool.maxAges[i] = 0;
        pool.mesh.setMatrixAt(i, _zeroM4);
        dirty = true;
        continue;
      }
      if (!b.settled) {
        const gy = this.deps.getGroundHeight(b.px, b.pz);
        const bounced = stepDebrisBody(b, dt, gy);
        if (bounced && Math.abs(b.vy) > 1.5) {
          this.spawnSmoke(b.px, gy + 0.25, b.pz, (Math.random() - 0.5) * 1.2, 1.4, (Math.random() - 0.5) * 1.2, 1.1, 1.4, 2.5, 0.25);
        }
        const sc = pool.scales[i];
        _pos.set(b.px, b.py, b.pz);
        _eul.set(b.rx, b.ry, b.rz);
        _quat.setFromEuler(_eul);
        _scl.set(sc, sc, sc);
        _m4.compose(_pos, _quat, _scl);
        pool.mesh.setMatrixAt(i, _m4);
        dirty = true;
      }
      // Trailing fire sparks / smoke wisps from burning flying debris
      if (pool.burning[i] && pool.ages[i] < 18) {
        pool.burnSmokeTimer[i] -= dt;
        if (pool.burnSmokeTimer[i] <= 0) {
          pool.burnSmokeTimer[i] = b.settled ? 0.95 : 0.14;
          if (!b.settled) {
            this.spawnEmber(b.px, b.py, b.pz, (Math.random() - 0.5) * 1.5, 1.8, (Math.random() - 0.5) * 1.5, 0.85, 0.95);
          } else {
            this.spawnSmoke(b.px, b.py + 0.25, b.pz, 0, 1.6, 0, 0.95, 0.8, 3.8, 0.65);
          }
        }
      }
    }
    if (dirty) {
      pool.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Resets craters, restores intact buildings/colliders, clears rubble/fires on restart. */
  public reset(): void {
    clearCraters();
    this.deps.syncCraters(getActiveCraters(), this.simTime);
    this.totalTreesDestroyed = 0;
    this.totalBuildingsDestroyed = 0;

    for (const b of this.buildings) {
      b.damage = 0;
      b.destroyed = false;
      b.root.visible = true;
      if (b.ruinGroup) {
        this.group.remove(b.ruinGroup);
        for (const g of b.ruinDisposables) g.dispose();
        b.ruinGroup = null;
        b.ruinDisposables = [];
      }
    }

    const pools = [this.stonePool, this.timberPool, this.roofPool, this.ejectaPool, this.shardPool, this.trunkPool];
    for (const p of pools) {
      for (let i = 0; i < p.capacity; i++) {
        p.maxAges[i] = 0;
        p.bodies[i].settled = true;
        p.mesh.setMatrixAt(i, _zeroM4);
      }
      p.activeCount = 0;
      p.mesh.instanceMatrix.needsUpdate = true;
    }

    for (let i = 0; i < this.stumps.length; i++) {
      this.stumps[i].active = false;
      this.stumpMesh.setMatrixAt(i, _zeroM4);
    }
    this.stumpMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < this.fires.length; i++) {
      this.fires[i].active = false;
      this.fireMesh.setMatrixAt(i, _zeroM4);
    }
    this.fireMesh.instanceMatrix.needsUpdate = true;
    (this.fireAttr.array as Float32Array).fill(0);
    this.fireAttr.needsUpdate = true;

    for (let i = 0; i < this.smokes.length; i++) {
      this.smokes[i].active = false;
      this.smokeMesh.setMatrixAt(i, _zeroM4);
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    (this.smokeAttr.array as Float32Array).fill(0);
    this.smokeAttr.needsUpdate = true;

    for (let i = 0; i < this.embers.length; i++) this.embers[i].active = false;
    (this.emberAlphaAttr.array as Float32Array).fill(0);
    this.emberAlphaAttr.needsUpdate = true;
  }

  public dispose(): void {
    for (const b of this.buildings) {
      if (b.ruinGroup) {
        for (const g of b.ruinDisposables) g.dispose();
      }
    }
    this.stonePool.mesh.dispose();
    this.timberPool.mesh.dispose();
    this.roofPool.mesh.dispose();
    this.ejectaPool.mesh.dispose();
    this.shardPool.mesh.dispose();
    this.trunkPool.mesh.dispose();
    this.stumpMesh.dispose();
    this.fireMesh.dispose();
    this.smokeMesh.dispose();
    this.emberPoints.geometry.dispose();
    (this.emberPoints.material as THREE.Material).dispose();
    for (const d of this.disposables) d.dispose();
  }
}

export { _col };
