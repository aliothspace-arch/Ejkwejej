/**
 * Cinematic "God of Destruction" Meteor & Cataclysm Explosion VFX Orchestrator for Umbra.
 * Completely eliminates primitive white sphere blobs and smooth torus balloons in favor of:
 *   1. Charge Ritual: dual counter-rotating arcane ground reticle, caster sigil beneath monk,
 *      feathered volumetric Fresnel plasma pillar, tearing abyssal sky rift, and forked ritual lightning.
 *   2. Orbital Descent: sculpted obsidian lava-cracked asteroid bolide + curved ionized bow-shock shell
 *      + swirling ablation plasma tail + dark condensation/ash contrail + flanking satellite meteors.
 *   3. Multi-Stage Detonation:
 *      - Crisp Fresnel supersonic Mach-stem shock dome + horizontal Wilson condensation & ground blast rings
 *      - Choreographed 180-puff normal-mapped VOLUMETRIC CAULIFLOWER MUSHROOM CLOUD (toroidal vortex stem,
 *        curling cap, base surge dust skirt) with realistic internal blackbody-to-soot self-shadowing
 *      - Branching volcanic ash lightning bolts crackling through the rising smoke column
 *      - 160 velocity-aligned ballistic incandescent spark streak ribbons arcing across the night sky
 *      - Blazing dynamic PointLight & brief hitstop/seismic shake.
 * Zero per-meteor or per-explosion ShaderMaterial allocations -> buttery smooth on mobile WebGL.
 */

import * as THREE from 'three';
import {
  chargeToTier,
  consumeCataclysmLaunch,
  createCataclysmChargeState,
  pressCataclysmButton,
  releaseCataclysmButton,
  stepCataclysmCharge,
  type MeteorTierSpec,
} from './cataclysmMath';
import { buildVolcanicEjectaGeo, createMagmaCrustTextures } from './debrisGeometries';
import type { DestructionSystem } from './destructionSystem';

export interface MeteorSystemCallbacks {
  getGroundHeight: (x: number, z: number) => number;
  getPlayerAim: () => { px: number; pz: number; yaw: number; pitch: number };
  onLaunchAudio: (tier: number, descentSec: number) => void;
  onChargeAudio: (charge01: number, tier: number, active: boolean) => void;
  onImpactEffects: (tier: MeteorTierSpec, distance: number) => void;
}

interface ActiveMeteor {
  group: THREE.Group;
  rock: THREE.Mesh;
  bowShock: THREE.Mesh;
  tail: THREE.Mesh;
  startX: number;
  startY: number;
  startZ: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  age: number;
  delay: number;
  duration: number;
  scale: number;
  tier: MeteorTierSpec;
  isPrimary: boolean;
  impacted: boolean;
  spinAxis: THREE.Vector3;
}

interface ActiveShockwave {
  group: THREE.Group;
  dome: THREE.Mesh;
  domeMat: THREE.ShaderMaterial;
  wilsonRing: THREE.Mesh;
  wilsonMat: THREE.ShaderMaterial;
  groundWave: THREE.Mesh;
  waveMat: THREE.ShaderMaterial;
  x: number;
  y: number;
  z: number;
  age: number;
  maxAge: number;
  maxRadius: number;
  tier: MeteorTierSpec;
  flashPulse: number;
}

interface PlumePuff {
  active: boolean;
  kind: 'stem' | 'cap' | 'skirt' | 'core';
  originX: number;
  originY: number;
  originZ: number;
  angle: number;
  vortexPhase: number;
  radiusBase: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  sizeStart: number;
  sizeEnd: number;
  age: number;
  maxAge: number;
  seed: number;
  heatInit: number;
  opacity: number;
  rotSpeed: number;
}

interface SparkStreak {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  heat: number;
  thickness: number;
}

interface LightningBolt {
  active: boolean;
  age: number;
  maxAge: number;
  segments: Float32Array; // 2*3 floats per segment
  segCount: number;
  intensity: number;
}

const RETICLE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const RETICLE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uCharge;
  uniform float uOpacity;
  varying vec2 vUv;

  void main() {
    if (uOpacity <= 0.01) discard;
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    if (r > 1.0) discard;
    float a = atan(p.y, p.x);

    float outerRing = exp(-pow((r - 0.93) / 0.022, 2.0));
    float secondRing = exp(-pow((r - 0.82) / 0.014, 2.0));
    float midRing = exp(-pow((r - 0.58) / 0.020, 2.0));
    float innerRing = exp(-pow((r - 0.25) / 0.022, 2.0));

    float rot1 = a + uTime * (0.85 + uCharge * 2.4);
    float rot2 = a - uTime * (1.35 + uCharge * 3.1);
    float ticks = smoothstep(0.60, 0.94, cos(rot1 * 18.0)) * smoothstep(0.82, 0.85, r) * (1.0 - smoothstep(0.90, 0.92, r));
    float arcs = smoothstep(0.32, 0.88, sin(rot2 * 3.0)) * smoothstep(0.42, 0.45, r) * (1.0 - smoothstep(0.49, 0.52, r));
    // Geometric hexagram inscribed inside the ritual circle
    float hex = 1.0 - smoothstep(0.012, 0.036, abs(cos(mod(rot1 + 1.04719, 2.09439) - 1.04719) * r - 0.36));
    hex *= step(r, 0.72) * (0.45 + uCharge * 0.55);
    float runes = smoothstep(0.42, 0.96, sin(rot1 * 24.0 + sin(rot2 * 8.0))) * secondRing * 0.95;
    float centerGlow = exp(-r * r * 7.5) * (0.28 + uCharge * 0.72);
    float fissure = pow(max(0.0, 1.0 - abs(sin(a * 7.0 + r * 6.0 - uTime * 0.9)) * 6.0), 2.5) * (1.0 - r) * uCharge;

    float mask = clamp(outerRing + secondRing * 0.7 + midRing * 0.85 + innerRing + ticks * 0.9 + arcs * 0.85 + hex * 0.75 + runes + centerGlow + fissure * 0.95, 0.0, 1.0);
    if (mask < 0.02) discard;

    vec3 cLow = vec3(1.55, 0.42, 0.06);
    vec3 cMid = vec3(2.15, 0.16, 0.04);
    vec3 cHigh = vec3(2.85, 1.85, 0.72);
    vec3 col = mix(cLow, cMid, smoothstep(0.15, 0.65, uCharge));
    col = mix(col, cHigh, smoothstep(0.65, 1.0, uCharge) * (centerGlow + hex * 0.65 + outerRing * 0.4));

    gl_FragColor = vec4(col, mask * uOpacity);
  }
`;

const PLASMA_CONE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uOpacity;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  void main() {
    float y = vUv.y;
    vec2 nuv = vec2(vUv.x * 2.2, y * 1.6 - uTime * 3.8);
    float n1 = texture2D(uNoiseTex, nuv).r;
    float n2 = texture2D(uNoiseTex, nuv * 2.1 + vec2(0.3, -uTime * 2.4)).g;
    float streak = smoothstep(0.18, 0.92, n1 * 0.52 + n2 * 0.48);
    float fade = (1.0 - smoothstep(0.0, 1.0, y)) * smoothstep(0.0, 0.08, y);
    vec3 hot = vec3(2.4, 1.55, 0.65);
    vec3 mid = vec3(1.75, 0.42, 0.04);
    vec3 tail = vec3(0.45, 0.07, 0.02);
    vec3 col = mix(hot, mid, smoothstep(0.0, 0.36, y));
    col = mix(col, tail, smoothstep(0.36, 0.92, y));
    float alpha = fade * (0.28 + streak * 0.72) * uOpacity;
    if (alpha < 0.02) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

const SHOCKWAVE_FRAG = /* glsl */ `
  uniform float uOpacity;
  uniform vec3 uColor;
  varying vec2 vUv;
  void main() {
    float r = length(vUv * 2.0 - 1.0);
    if (r > 1.0) discard;
    float ring = exp(-pow((r - 0.87) / 0.085, 2.0));
    float innerRipple = exp(-pow((r - 0.64) / 0.055, 2.0)) * 0.38;
    float softInner = (1.0 - smoothstep(0.0, 0.86, r)) * 0.09;
    float a = (ring + innerRipple + softInner) * uOpacity;
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColor, a);
  }
`;

// Razor-thin Fresnel supersonic Mach-stem shock dome (never an opaque white ball!)
const DOME_VERT = /* glsl */ `
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vViewDir = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const DOME_FRAG = /* glsl */ `
  uniform float uOpacity;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  void main() {
    if (uOpacity <= 0.005) discard;
    float ndv = abs(dot(normalize(vNormalW), normalize(vViewDir)));
    // Razor-thin glassy Mach-stem condensation shell with crisp amber shock edge (never a thick white band!)
    float rim = pow(clamp(1.0 - ndv, 0.0, 1.0), 6.2);
    float innerEdge = exp(-pow((ndv - 0.14) / 0.045, 2.0)) * 0.34;
    vec3 col = mix(vec3(1.65, 0.56, 0.16), vec3(1.45, 1.38, 1.28), rim);
    float a = (rim * 0.68 + innerEdge) * uOpacity;
    if (a < 0.01) discard;
    gl_FragColor = vec4(col, a);
  }
`;

const RIFT_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uOpen;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  void main() {
    if (uOpen <= 0.01) discard;
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    if (r > 1.0) discard;
    float a = atan(p.y, p.x);
    float n = texture2D(uNoiseTex, vec2(a * 0.45 + uTime * 0.14, r * 1.15 - uTime * 0.28)).g;
    float swirl = sin(a * 5.0 + r * 9.0 - uTime * 4.5 + n * 4.0) * 0.5 + 0.5;
    float ring = exp(-pow((r - 0.52 * uOpen) / 0.13, 2.0));
    float voidCore = smoothstep(0.32 * uOpen, 0.06 * uOpen, r);
    float corona = (ring * (0.55 + swirl * 0.55) + n * 0.35 * (1.0 - r)) * uOpen;
    vec3 col = mix(vec3(1.9, 0.18, 0.04), vec3(2.8, 1.55, 0.52), ring * swirl * 0.72);
    // Dark abyssal tear right at the center surrounded by burning plasma!
    col = mix(col, vec3(0.02, 0.01, 0.02), voidCore * 0.92);
    float alpha = clamp((corona + voidCore * 0.75) * (1.0 - smoothstep(0.68, 1.0, r)), 0.0, 0.95);
    gl_FragColor = vec4(col, alpha);
  }
`;

const BEACON_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vViewDir = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const BEACON_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uCharge;
  uniform float uOpacity;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;

  void main() {
    if (uOpacity <= 0.01) discard;
    float edge = pow(abs(dot(normalize(vNormalW), normalize(vViewDir))), 2.6);
    float h = vUv.y;
    vec4 n = texture2D(uNoiseTex, vec2(vUv.x * 2.5 + h * 0.8, h * 3.2 - uTime * (1.2 + uCharge * 1.6)));
    float filaments = pow(n.g, 1.6) * edge;
    float coreBeam = pow(edge, 2.0) * (0.38 + 0.62 * n.r);
    float bottomFlare = exp(-h * 11.5) * 0.82;
    float verticalFade = smoothstep(0.0, 0.025, h) * (1.0 - smoothstep(0.55, 1.0, h));

    vec3 rimCol = mix(vec3(1.15, 0.16, 0.03), vec3(1.85, 0.09, 0.02), uCharge);
    vec3 coreCol = mix(vec3(1.95, 0.72, 0.14), vec3(2.55, 1.35, 0.38), uCharge);
    vec3 col = mix(rimCol, coreCol, clamp(coreBeam * 0.8 + bottomFlare * 0.45, 0.0, 1.0));

    float alpha = (coreBeam * 0.36 + filaments * 0.48 + bottomFlare * edge * 0.62) * verticalFade * uOpacity;
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

// Volumetric Normal-Mapped Cauliflower Mushroom Cloud Puff Shader
const PLUME_VERT = /* glsl */ `
  attribute vec4 aPlumeData; // x=seed, y=life01, z=heat, w=opacity
  varying vec2 vUv;
  varying vec4 vPlumeData;
  void main() {
    vUv = uv;
    vPlumeData = aPlumeData;
    vec3 worldCenter = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float sc = length(instanceMatrix[0].xyz);
    vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    float ang = aPlumeData.x * 6.28318 + aPlumeData.y * 1.15 * (fract(aPlumeData.x * 7.3) > 0.5 ? 1.0 : -1.0);
    float c = cos(ang), s = sin(ang);
    vec2 lp = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * sc;
    vec3 wp = worldCenter + right * lp.x + up * lp.y;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const PLUME_FRAG = /* glsl */ `
  uniform float uTime;
  uniform sampler2D uSmokeTex;
  uniform sampler2D uNoiseTex;
  varying vec2 vUv;
  varying vec4 vPlumeData;

  void main() {
    float seed = vPlumeData.x;
    float life = vPlumeData.y;
    float heat = vPlumeData.z;
    float op = vPlumeData.w;
    if (op <= 0.005 || life >= 1.0) discard;

    // Animated billowing distortion over our pre-baked normal-mapped cauliflower cloud!
    vec2 drift = texture2D(uNoiseTex, vUv * 1.15 + vec2(seed * 3.7, -uTime * 0.14)).rg - 0.5;
    vec4 puff = texture2D(uSmokeTex, clamp(vUv + drift * (0.065 + life * 0.09), vec2(0.0), vec2(1.0)));
    float ridge = texture2D(uNoiseTex, vUv * 2.1 + vec2(seed * 1.9, uTime * 0.08)).g;

    float env = smoothstep(0.0, 0.09, life) * (1.0 - smoothstep(0.58, 1.0, life));
    // Softer outer erosion so overlapping cauliflower puffs merge into one roaring superheated ash column
    float softEdge = smoothstep(0.06, 0.58, puff.r + (1.0 - life) * 0.22);
    float alpha = clamp(puff.r * softEdge * env * op * 0.94, 0.0, 0.96);
    if (alpha < 0.02) discard;

    // Reconstruct normal from baked heightfield for dramatic 3D volumetric cauliflower shading
    vec2 nxy = puff.gb * 2.0 - 1.0;
    float nz = sqrt(max(0.04, 1.0 - dot(nxy, nxy)));
    vec3 nrm = normalize(vec3(nxy.x, nxy.y, nz));
    float ao = puff.a;

    // Cool moonlight rim on outer tops vs fierce volcanic core glow inside deep folds!
    float moon = clamp(dot(nrm, normalize(vec3(-0.32, 0.86, 0.40))) * 0.5 + 0.5, 0.0, 1.0);
    float underGlow = clamp(dot(nrm, normalize(vec3(0.0, -0.90, 0.40))) * 0.55 + 0.45, 0.0, 1.0);
    float crease = pow(clamp(1.0 - ao, 0.0, 1.0), 1.45);

    // Rich charcoal soot exterior contrasting against blazing magma veins peeking through cracks!
    vec3 sootDeep = vec3(0.010, 0.010, 0.014);
    vec3 sootMid = vec3(0.068, 0.076, 0.104);
    vec3 ashBase = mix(sootDeep, sootMid, moon * ao);

    // Blackbody volcanic fire ramps inside deep pockets based on puff heat (0..1)
    float localHeat = clamp(heat * (0.42 + crease * 1.15 + ridge * 0.42 + underGlow * 0.34), 0.0, 1.55);
    vec3 darkRed = vec3(0.55, 0.05, 0.01);
    vec3 molten = vec3(1.68, 0.36, 0.03);
    vec3 gold = vec3(2.85, 1.52, 0.42);

    vec3 fireCol = mix(ashBase, darkRed, smoothstep(0.18, 0.46, localHeat));
    fireCol = mix(fireCol, molten, smoothstep(0.46, 0.80, localHeat));
    fireCol = mix(fireCol, gold, smoothstep(0.80, 1.24, localHeat));

    // Older or outer edges roll as heavy pitch-black volcanic soot backlit by internal fire fissures!
    float sootShell = (1.0 - smoothstep(0.32, 0.88, heat)) * ao * 0.72;
    vec3 col = mix(fireCol, ashBase, sootShell * (1.0 - crease * 0.68));

    gl_FragColor = vec4(col, alpha);
  }
`;

// Velocity-aligned incandescent spark streaks (shooting ribbons, never blurry dots!)
const SPARK_VERT = /* glsl */ `
  attribute float aSparkHeat;
  varying vec2 vUv;
  varying float vHeat;
  void main() {
    vUv = uv;
    vHeat = aSparkHeat;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`;

const SPARK_FRAG = /* glsl */ `
  varying vec2 vUv;
  varying float vHeat;
  void main() {
    if (vHeat <= 0.01) discard;
    float edgeX = 1.0 - abs(vUv.x * 2.0 - 1.0);
    float edgeY = smoothstep(0.0, 0.12, vUv.y) * smoothstep(1.0, 0.55, vUv.y);
    float core = pow(edgeX, 2.2) * edgeY;
    if (core < 0.02) discard;
    vec3 col = mix(vec3(1.85, 0.32, 0.03), vec3(3.15, 2.05, 0.85), pow(core, 1.4) * vHeat);
    gl_FragColor = vec4(col, core * min(1.0, vHeat * 1.4));
  }
`;

// Camera-billboarded glowing plasma lightning ribbon shader (zero 1px CAD lines!)
const BOLT_RIBBON_VERT = /* glsl */ `
  attribute vec3 aBoltA;
  attribute vec3 aBoltB;
  attribute vec2 aBoltMeta; // x=alpha, y=halfWidth
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    vUv = uv;
    vAlpha = aBoltMeta.x;
    if (aBoltMeta.x <= 0.005) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
    vec3 segPos = mix(aBoltA, aBoltB, uv.y);
    vec3 segDir = aBoltB - aBoltA;
    float segLen = max(0.001, length(segDir));
    segDir /= segLen;
    vec3 toCam = normalize(cameraPosition - segPos);
    vec3 side = cross(segDir, toCam);
    float sLen = length(side);
    side = sLen > 0.001 ? side / sLen : vec3(1.0, 0.0, 0.0);
    // Extend ends slightly past segment joints so consecutive ribbons seamlessly fuse with zero cracks
    vec3 wp = segPos + side * (position.x * 2.0 * aBoltMeta.y) + segDir * ((uv.y - 0.5) * aBoltMeta.y * 0.7);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const BOLT_RIBBON_FRAG = /* glsl */ `
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    if (vAlpha <= 0.005) discard;
    float d = abs(vUv.x * 2.0 - 1.0);
    float core = exp(-d * d * 24.0);
    float halo = exp(-d * d * 3.8) * 0.65;
    float intensity = (core * 1.45 + halo * 0.85) * vAlpha;
    if (intensity < 0.01) discard;
    // White-gold ionized core surrounded by fiery volcanic crimson-amber corona
    vec3 haloCol = vec3(1.85, 0.36, 0.06);
    vec3 coreCol = vec3(2.95, 2.55, 1.85);
    vec3 col = mix(haloCol, coreCol, clamp(core * 1.15, 0.0, 1.0));
    gl_FragColor = vec4(col, min(1.0, intensity));
  }
`;

const MAX_PLUME = 180;
const MAX_SPARKS = 160;
const MAX_BOLTS = 10;
const SEGS_PER_BOLT = 18;
const MAX_BOLT_SEGS = MAX_BOLTS * SEGS_PER_BOLT;

const _zeroM4 = new THREE.Matrix4().makeScale(0, 0, 0);
const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scl = new THREE.Vector3();
const _vDir = new THREE.Vector3();
const _upY = new THREE.Vector3(0, 1, 0);
const _camRight = new THREE.Vector3();

export class MeteorSystem {
  public readonly group = new THREE.Group();
  public readonly meteorLight: THREE.PointLight;
  public readonly chargeState = createCataclysmChargeState();

  private readonly destruction: DestructionSystem;
  private readonly callbacks: MeteorSystemCallbacks;
  private readonly activeMeteors: ActiveMeteor[] = [];
  private readonly activeShockwaves: ActiveShockwave[] = [];

  // Shared visuals for charging ritual
  private readonly reticleMesh: THREE.Mesh;
  private readonly reticleMat: THREE.ShaderMaterial;
  private readonly casterSigilMesh: THREE.Mesh;
  private readonly casterSigilMat: THREE.ShaderMaterial;
  private readonly skyRiftMesh: THREE.Mesh;
  private readonly skyRiftMat: THREE.ShaderMaterial;
  private readonly beaconMesh: THREE.Mesh;
  private readonly beaconMat: THREE.ShaderMaterial;

  // Shared asteroid/cone/ring geometries & plasma materials
  private readonly asteroidGeo: THREE.BufferGeometry;
  private readonly asteroidMat: THREE.MeshStandardMaterial;
  private readonly bowShockGeo: THREE.BufferGeometry;
  private readonly tailGeo: THREE.BufferGeometry;
  private readonly sharedBowShockMat: THREE.ShaderMaterial;
  private readonly sharedTailMat: THREE.ShaderMaterial;
  private readonly domeGeo: THREE.BufferGeometry;
  private readonly waveGeo: THREE.BufferGeometry;
  private readonly magmaTex: { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture };

  // Instanced volumetric cauliflower mushroom cloud pool
  private readonly plumeMesh: THREE.InstancedMesh;
  private readonly plumeAttr: THREE.InstancedBufferAttribute;
  private readonly plumeMat: THREE.ShaderMaterial;
  private readonly plumes: PlumePuff[] = [];
  private plumeCursor = 0;

  // Velocity-aligned incandescent spark streak ribbons
  private readonly sparkMesh: THREE.InstancedMesh;
  private readonly sparkHeatAttr: THREE.InstancedBufferAttribute;
  private readonly sparks: SparkStreak[] = [];
  private sparkCursor = 0;
  private holdElapsed = 0;

  // Volumetric glowing plasma lightning ribbons (forked main trunk + secondary branches)
  private readonly boltRibbonMesh: THREE.InstancedMesh;
  private readonly boltAttrA: THREE.InstancedBufferAttribute;
  private readonly boltAttrB: THREE.InstancedBufferAttribute;
  private readonly boltAttrMeta: THREE.InstancedBufferAttribute;
  private readonly bolts: LightningBolt[] = [];
  private ritualBoltTimer = 0;

  private readonly disposables: Array<{ dispose: () => void }> = [];

  private time = 0;
  private targetX = 0;
  private targetY = 0;
  private targetZ = 0;
  private lightIntensity = 0;
  private skyGlowIntensity = 0;
  private castReleaseBurst = 0;
  private meteorEmberTimer = 0;

  constructor(destruction: DestructionSystem, callbacks: MeteorSystemCallbacks) {
    this.destruction = destruction;
    this.callbacks = callbacks;
    this.group.name = 'CataclysmMeteorSystem';

    const noiseTex = destruction.vfxTextures.noiseAtlas;
    const smokeTex = destruction.vfxTextures.smokePuff;

    this.magmaTex = createMagmaCrustTextures();
    this.disposables.push(this.magmaTex.map, this.magmaTex.emissiveMap);

    // Dynamic blazing illumination light following meteor descent and explosion core
    this.meteorLight = new THREE.PointLight(0xff7224, 0, 140, 1.35);
    this.group.add(this.meteorLight);

    // Dual counter-rotating runic target reticle
    const retGeo = new THREE.PlaneGeometry(2, 2);
    retGeo.rotateX(-Math.PI / 2);
    this.reticleMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uCharge: { value: 0 },
        uOpacity: { value: 0 },
      },
      vertexShader: RETICLE_VERT,
      fragmentShader: RETICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.reticleMesh = new THREE.Mesh(retGeo, this.reticleMat);
    this.reticleMesh.visible = false;
    this.reticleMesh.renderOrder = 10;
    this.group.add(this.reticleMesh);

    // Ground caster sigil beneath the monk's feet
    this.casterSigilMat = this.reticleMat.clone();
    this.casterSigilMesh = new THREE.Mesh(retGeo, this.casterSigilMat);
    this.casterSigilMesh.visible = false;
    this.casterSigilMesh.scale.setScalar(2.65);
    this.casterSigilMesh.renderOrder = 9;
    this.group.add(this.casterSigilMesh);

    // Volumetric feathered Fresnel plasma pillar piercing sky over target
    const bGeo = new THREE.CylinderGeometry(1.15, 3.8, 120, 28, 12, true);
    bGeo.translate(0, 60, 0);
    this.beaconMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uCharge: { value: 0 },
        uOpacity: { value: 0 },
        uNoiseTex: { value: noiseTex },
      },
      vertexShader: BEACON_VERT,
      fragmentShader: BEACON_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.beaconMesh = new THREE.Mesh(bGeo, this.beaconMat);
    this.beaconMesh.visible = false;
    this.beaconMesh.renderOrder = 11;
    this.group.add(this.beaconMesh);

    // Overhead abyssal burning sky rift portal
    const riftGeo = new THREE.PlaneGeometry(58, 58);
    riftGeo.rotateX(Math.PI / 2);
    this.skyRiftMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uOpen: { value: 0 },
        uNoiseTex: { value: noiseTex },
      },
      vertexShader: RETICLE_VERT,
      fragmentShader: RIFT_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    this.skyRiftMesh = new THREE.Mesh(riftGeo, this.skyRiftMat);
    this.skyRiftMesh.visible = false;
    this.skyRiftMesh.renderOrder = 13;
    this.group.add(this.skyRiftMesh);

    // Sculpted obsidian asteroid & shared plasma bow-shock / wake materials
    this.asteroidGeo = buildVolcanicEjectaGeo(777);
    this.asteroidMat = new THREE.MeshStandardMaterial({
      map: this.magmaTex.map,
      emissiveMap: this.magmaTex.emissiveMap,
      emissive: new THREE.Color(0xff420a),
      emissiveIntensity: 2.35,
      roughness: 0.90,
      metalness: 0.14,
    });
    this.bowShockGeo = new THREE.ConeGeometry(1.48, 3.6, 22, 1, true);
    this.bowShockGeo.rotateX(Math.PI);
    this.tailGeo = new THREE.CylinderGeometry(0.18, 2.55, 38, 18, 1, true);
    this.tailGeo.translate(0, 19, 0);
    this.sharedBowShockMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uOpacity: { value: 0.95 }, uNoiseTex: { value: noiseTex } },
      vertexShader: RETICLE_VERT,
      fragmentShader: PLASMA_CONE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.sharedTailMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uOpacity: { value: 0.88 }, uNoiseTex: { value: noiseTex } },
      vertexShader: RETICLE_VERT,
      fragmentShader: PLASMA_CONE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.domeGeo = new THREE.SphereGeometry(1, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.56);
    this.waveGeo = new THREE.PlaneGeometry(2, 2);
    this.waveGeo.rotateX(-Math.PI / 2);

    // Volumetric cauliflower mushroom cloud pool
    const plumeGeo = new THREE.PlaneGeometry(1, 1);
    const plumeData = new Float32Array(MAX_PLUME * 4);
    this.plumeAttr = new THREE.InstancedBufferAttribute(plumeData, 4);
    plumeGeo.setAttribute('aPlumeData', this.plumeAttr);
    this.plumeMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSmokeTex: { value: smokeTex },
        uNoiseTex: { value: noiseTex },
      },
      vertexShader: PLUME_VERT,
      fragmentShader: PLUME_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    this.plumeMesh = new THREE.InstancedMesh(plumeGeo, this.plumeMat, MAX_PLUME);
    this.plumeMesh.frustumCulled = false;
    this.plumeMesh.renderOrder = 15;
    for (let i = 0; i < MAX_PLUME; i++) {
      this.plumeMesh.setMatrixAt(i, _zeroM4);
      this.plumes.push({
        active: false, kind: 'cap',
        originX: 0, originY: 0, originZ: 0, angle: 0, vortexPhase: 0, radiusBase: 1,
        x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0,
        sizeStart: 1, sizeEnd: 4, age: 0, maxAge: 1, seed: Math.random(),
        heatInit: 0.5, opacity: 0.9, rotSpeed: 0.5,
      });
    }
    this.plumeMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.plumeMesh);

    // Velocity-stretched glowing spark ribbons
    const sparkGeo = new THREE.PlaneGeometry(0.14, 1.0);
    const sparkHeat = new Float32Array(MAX_SPARKS);
    this.sparkHeatAttr = new THREE.InstancedBufferAttribute(sparkHeat, 1);
    sparkGeo.setAttribute('aSparkHeat', this.sparkHeatAttr);
    const sparkMat = new THREE.ShaderMaterial({
      vertexShader: SPARK_VERT,
      fragmentShader: SPARK_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.sparkMesh = new THREE.InstancedMesh(sparkGeo, sparkMat, MAX_SPARKS);
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 17;
    for (let i = 0; i < MAX_SPARKS; i++) {
      this.sparkMesh.setMatrixAt(i, _zeroM4);
      this.sparks.push({ active: false, x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, age: 0, maxAge: 1, heat: 0, thickness: 1 });
    }
    this.sparkMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.sparkMesh);

    // Volumetric camera-billboarded plasma lightning ribbons
    const boltGeo = new THREE.PlaneGeometry(1.0, 1.0);
    this.boltAttrA = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOLT_SEGS * 3), 3);
    this.boltAttrB = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOLT_SEGS * 3), 3);
    this.boltAttrMeta = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOLT_SEGS * 2), 2);
    boltGeo.setAttribute('aBoltA', this.boltAttrA);
    boltGeo.setAttribute('aBoltB', this.boltAttrB);
    boltGeo.setAttribute('aBoltMeta', this.boltAttrMeta);
    const boltRibbonMat = new THREE.ShaderMaterial({
      vertexShader: BOLT_RIBBON_VERT,
      fragmentShader: BOLT_RIBBON_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.boltRibbonMesh = new THREE.InstancedMesh(boltGeo, boltRibbonMat, MAX_BOLT_SEGS);
    this.boltRibbonMesh.frustumCulled = false;
    this.boltRibbonMesh.renderOrder = 18;
    for (let i = 0; i < MAX_BOLTS; i++) {
      this.bolts.push({
        active: false, age: 0, maxAge: 0.2,
        segments: new Float32Array(SEGS_PER_BOLT * 6),
        segCount: 0, intensity: 0,
      });
    }
    this.group.add(this.boltRibbonMesh);

    this.disposables.push(
      retGeo, this.reticleMat, this.casterSigilMat, bGeo, this.beaconMat, riftGeo, this.skyRiftMat,
      this.asteroidGeo, this.asteroidMat, this.bowShockGeo, this.tailGeo,
      this.sharedBowShockMat, this.sharedTailMat,
      this.domeGeo, this.waveGeo,
      plumeGeo, this.plumeMat,
      sparkGeo, sparkMat,
      boltGeo, boltRibbonMat
    );
  }

  public onButtonDown(): boolean {
    const accepted = pressCataclysmButton(this.chargeState);
    if (accepted) {
      this.holdElapsed = 0;
      this.updateAimTarget();
      const spec = chargeToTier(this.chargeState.charge);
      this.callbacks.onChargeAudio(this.chargeState.charge, spec.tier, true);
    }
    return accepted;
  }

  public onButtonUp(): void {
    const launchNow = releaseCataclysmButton(this.chargeState, this.holdElapsed);
    this.holdElapsed = 0;
    if (launchNow) {
      this.launchStrike();
    }
  }

  public getChargeHudState(): {
    active: boolean;
    charge: number;
    tier: number;
    tierLabel: string;
    countdownRatio: number;
    cooldownRatio: number;
    castPoseCharge: number;
    castPoseRelease: number;
  } {
    const spec = chargeToTier(this.chargeState.charge);
    return {
      active: this.chargeState.active,
      charge: this.chargeState.charge,
      tier: this.chargeState.active ? spec.tier : 0,
      tierLabel: this.chargeState.active ? spec.label : '',
      countdownRatio: this.chargeState.active ? Math.max(0, Math.min(1, this.chargeState.countdown / 1.35)) : 0,
      cooldownRatio: Math.max(0, Math.min(1, this.chargeState.cooldown / 1.1)),
      castPoseCharge: this.chargeState.active ? this.chargeState.charge : 0,
      castPoseRelease: this.castReleaseBurst,
    };
  }

  public getSkyGlow(): number {
    return this.skyGlowIntensity;
  }

  public getActiveCount(): { meteors: number; explosions: number } {
    return { meteors: this.activeMeteors.length, explosions: this.activeShockwaves.length };
  }

  /** Launches the charged primary meteor bolide + Tier 2+ flanking satellite cluster. */
  public launchStrike(overrideTier?: MeteorTierSpec): void {
    const tier = overrideTier ?? consumeCataclysmLaunch(this.chargeState);
    this.updateAimTarget();
    this.castReleaseBurst = 1.0;
    this.callbacks.onChargeAudio(0, 0, false);
    this.callbacks.onLaunchAudio(tier.tier, tier.descentDuration);

    const aim = this.callbacks.getPlayerAim();
    const fwdX = -Math.sin(aim.yaw);
    const fwdZ = -Math.cos(aim.yaw);
    const rightX = Math.cos(aim.yaw);
    const rightZ = -Math.sin(aim.yaw);
    const backX = fwdX * 32 + rightX * 56;
    const backZ = fwdZ * 32 + rightZ * 56;

    this.spawnMeteor(
      this.targetX + backX,
      this.targetY + 92,
      this.targetZ + backZ,
      this.targetX,
      this.targetY,
      this.targetZ,
      tier,
      tier.meteorScale * 0.78,
      0,
      tier.descentDuration,
      true
    );

    // Flanking orbital satellite meteor cluster kept cleanly inside the forward blast zone
    for (let i = 0; i < tier.satelliteCount; i++) {
      const a = (i / Math.max(1, tier.satelliteCount)) * Math.PI * 2 + Math.random() * 0.4;
      const spread = tier.craterRadius * (0.48 + Math.random() * 0.52);
      let sx = this.targetX + Math.cos(a) * spread;
      let sz = this.targetZ + Math.sin(a) * spread;
      // Guarantee satellites never detonate directly on top of or behind the player lens
      const dxP = sx - aim.px;
      const dzP = sz - aim.pz;
      const distP = Math.hypot(dxP, dzP);
      const minSafe = 22 + tier.tier * 2.2;
      if (distP < minSafe) {
        const push = distP > 0.1 ? minSafe / distP : 1;
        sx = aim.px + (distP > 0.1 ? dxP * push : fwdX * minSafe);
        sz = aim.pz + (distP > 0.1 ? dzP * push : fwdZ * minSafe);
      }
      const sy = this.callbacks.getGroundHeight(sx, sz);
      const satTier = chargeToTier(Math.max(0.05, (tier.tier - 2) / 5));
      this.spawnMeteor(
        sx + backX * (0.85 + Math.random() * 0.25),
        sy + 95 + Math.random() * 18,
        sz + backZ * (0.85 + Math.random() * 0.25),
        sx, sy, sz,
        satTier,
        tier.meteorScale * (0.28 + Math.random() * 0.14),
        0.16 + i * 0.12,
        tier.descentDuration * (0.88 + Math.random() * 0.16),
        false
      );
    }
  }

  private spawnMeteor(
    startX: number, startY: number, startZ: number,
    targetX: number, targetY: number, targetZ: number,
    tier: MeteorTierSpec,
    scale: number,
    delay: number,
    duration: number,
    isPrimary: boolean
  ): void {
    const group = new THREE.Group();
    const rock = new THREE.Mesh(this.asteroidGeo, this.asteroidMat);
    rock.scale.setScalar(scale * 1.15);
    group.add(rock);

    const bowShock = new THREE.Mesh(this.bowShockGeo, this.sharedBowShockMat);
    bowShock.scale.setScalar(scale * 0.85);
    bowShock.position.y = -scale * 0.65;
    group.add(bowShock);

    const tail = new THREE.Mesh(this.tailGeo, this.sharedTailMat);
    tail.scale.set(scale * 0.65, Math.max(1.0, scale * 0.85), scale * 0.65);
    group.add(tail);

    group.position.set(startX, startY, startZ);
    group.visible = delay <= 0;
    this.group.add(group);

    this.activeMeteors.push({
      group, rock, bowShock, tail,
      startX, startY, startZ, targetX, targetY, targetZ,
      age: 0, delay, duration, scale, tier, isPrimary, impacted: false,
      spinAxis: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(),
    });
  }

  private spawnPlumePuff(p: Omit<PlumePuff, 'active' | 'age'>): void {
    const idx = this.plumeCursor;
    this.plumeCursor = (this.plumeCursor + 1) % MAX_PLUME;
    const slot = this.plumes[idx];
    slot.active = true;
    slot.kind = p.kind;
    slot.originX = p.originX;
    slot.originY = p.originY;
    slot.originZ = p.originZ;
    slot.angle = p.angle;
    slot.vortexPhase = p.vortexPhase;
    slot.radiusBase = p.radiusBase;
    slot.x = p.x;
    slot.y = p.y;
    slot.z = p.z;
    slot.vx = p.vx;
    slot.vy = p.vy;
    slot.vz = p.vz;
    slot.sizeStart = p.sizeStart;
    slot.sizeEnd = p.sizeEnd;
    slot.age = 0;
    slot.maxAge = p.maxAge;
    slot.seed = p.seed;
    slot.heatInit = p.heatInit;
    slot.opacity = p.opacity;
    slot.rotSpeed = p.rotSpeed;
  }

  private spawnSpark(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    maxAge: number, heat: number, thickness: number
  ): void {
    const idx = this.sparkCursor;
    this.sparkCursor = (this.sparkCursor + 1) % MAX_SPARKS;
    const sp = this.sparks[idx];
    sp.active = true;
    sp.x = x; sp.y = y; sp.z = z;
    sp.vx = vx; sp.vy = vy; sp.vz = vz;
    sp.age = 0; sp.maxAge = maxAge;
    sp.heat = heat; sp.thickness = thickness;
  }

  private spawnLightningBolt(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    jitter: number, maxAge: number
  ): void {
    const slot = this.bolts.find((b) => !b.active) ?? this.bolts[0];
    slot.active = true;
    slot.age = 0;
    slot.maxAge = maxAge;
    slot.intensity = 1;
    let cx = x0, cy = y0, cz = z0;
    const trunkSteps = 12;
    let si = 0;
    let fork1X = cx, fork1Y = cy, fork1Z = cz;
    let fork2X = cx, fork2Y = cy, fork2Z = cz;
    for (let i = 1; i <= trunkSteps; i++) {
      const t = i / trunkSteps;
      const env = Math.sin(t * Math.PI);
      const nx = x0 + (x1 - x0) * t + (Math.random() - 0.5) * jitter * env;
      const ny = y0 + (y1 - y0) * t + (Math.random() - 0.5) * jitter * env * 0.45;
      const nz = z0 + (z1 - z0) * t + (Math.random() - 0.5) * jitter * env;
      slot.segments[si++] = cx;
      slot.segments[si++] = cy;
      slot.segments[si++] = cz;
      slot.segments[si++] = nx;
      slot.segments[si++] = ny;
      slot.segments[si++] = nz;
      if (i === 4) { fork1X = nx; fork1Y = ny; fork1Z = nz; }
      if (i === 7) { fork2X = nx; fork2Y = ny; fork2Z = nz; }
      cx = nx; cy = ny; cz = nz;
    }
    // Fork 1 (3 jagged sub-branch segments)
    let bx = fork1X, by = fork1Y, bz = fork1Z;
    const fdx1 = (Math.random() - 0.5) * jitter * 1.45;
    const fdy1 = (y1 - y0) * 0.22;
    const fdz1 = (Math.random() - 0.5) * jitter * 1.45;
    for (let i = 1; i <= 3; i++) {
      const nx = bx + fdx1 * 0.35 + (Math.random() - 0.5) * jitter * 0.42;
      const ny = by + fdy1 * 0.35;
      const nz = bz + fdz1 * 0.35 + (Math.random() - 0.5) * jitter * 0.42;
      slot.segments[si++] = bx; slot.segments[si++] = by; slot.segments[si++] = bz;
      slot.segments[si++] = nx; slot.segments[si++] = ny; slot.segments[si++] = nz;
      bx = nx; by = ny; bz = nz;
    }
    // Fork 2 (3 jagged sub-branch segments)
    bx = fork2X; by = fork2Y; bz = fork2Z;
    const fdx2 = (Math.random() - 0.5) * jitter * 1.25;
    const fdy2 = (y1 - y0) * 0.20;
    const fdz2 = (Math.random() - 0.5) * jitter * 1.25;
    for (let i = 1; i <= 3; i++) {
      const nx = bx + fdx2 * 0.35 + (Math.random() - 0.5) * jitter * 0.35;
      const ny = by + fdy2 * 0.35;
      const nz = bz + fdz2 * 0.35 + (Math.random() - 0.5) * jitter * 0.35;
      slot.segments[si++] = bx; slot.segments[si++] = by; slot.segments[si++] = bz;
      slot.segments[si++] = nx; slot.segments[si++] = ny; slot.segments[si++] = nz;
      bx = nx; by = ny; bz = nz;
    }
    slot.segCount = SEGS_PER_BOLT;
  }

  private spawnExplosion(x: number, y: number, z: number, tier: MeteorTierSpec, isPrimary: boolean): void {
    // 1. Crisp supersonic Mach-stem shock dome + Wilson condensation ring + ground blast wave
    const group = new THREE.Group();
    group.position.set(x, y, z);

    const domeMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: isPrimary ? 0.92 : 0.65 } },
      vertexShader: DOME_VERT,
      fragmentShader: DOME_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const dome = new THREE.Mesh(this.domeGeo, domeMat);
    dome.renderOrder = 16;
    group.add(dome);

    const wilsonMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0.72 }, uColor: { value: new THREE.Color(1.4, 1.32, 1.24) } },
      vertexShader: RETICLE_VERT,
      fragmentShader: SHOCKWAVE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const wilsonRing = new THREE.Mesh(this.waveGeo, wilsonMat);
    wilsonRing.position.y = 4.0;
    wilsonRing.renderOrder = 17;
    group.add(wilsonRing);

    const waveMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0.85 }, uColor: { value: new THREE.Color(1.85, 0.76, 0.22) } },
      vertexShader: RETICLE_VERT,
      fragmentShader: SHOCKWAVE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const groundWave = new THREE.Mesh(this.waveGeo, waveMat);
    groundWave.position.y = 0.75;
    groundWave.renderOrder = 16;
    group.add(groundWave);

    this.group.add(group);
    this.activeShockwaves.push({
      group, dome, domeMat, wilsonRing, wilsonMat, groundWave, waveMat,
      x, y, z, age: 0, maxAge: 2.2 + tier.tier * 0.25, maxRadius: tier.fireballRadius, tier,
      flashPulse: isPrimary ? 1.0 : 0.45,
    });

    // 2. Choreographed VOLUMETRIC CAULIFLOWER MUSHROOM CLOUD (NO sphere blob, NO smooth donut!)
    const R = tier.fireballRadius;
    const scaleFactor = isPrimary ? 1.0 : 0.55;
    const coreCount = Math.round((isPrimary ? 14 : 6) * (0.7 + tier.tier * 0.14));
    const capCount = Math.round((isPrimary ? 34 : 12) * (0.75 + tier.tier * 0.15));
    const stemCount = Math.round((isPrimary ? 20 : 6) * (0.75 + tier.tier * 0.12));
    const skirtCount = Math.round((isPrimary ? 22 : 8) * (0.75 + tier.tier * 0.12));

    // Incandescent churning core puffs (bright gold/amber fissures through rolling dark creases)
    for (let i = 0; i < coreCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * R * 0.45;
      this.spawnPlumePuff({
        kind: 'core',
        originX: x, originY: y, originZ: z,
        angle: a, vortexPhase: Math.random(), radiusBase: rr,
        x: x + Math.cos(a) * rr,
        y: y + 1.2 + Math.random() * R * 0.55,
        z: z + Math.sin(a) * rr,
        vx: Math.cos(a) * (2.5 + Math.random() * 5.0),
        vy: 5.0 + Math.random() * 9.5,
        vz: Math.sin(a) * (2.5 + Math.random() * 5.0),
        sizeStart: R * (0.55 + Math.random() * 0.35) * scaleFactor,
        sizeEnd: R * (1.25 + Math.random() * 0.55) * scaleFactor,
        maxAge: 2.8 + Math.random() * 2.1,
        seed: Math.random(),
        heatInit: 0.92 + Math.random() * 0.25,
        opacity: 0.96,
        rotSpeed: (Math.random() - 0.5) * 0.9,
      });
    }

    // Rising toroidal mushroom cap puffs (curl outward & downward around vortex rim!)
    for (let i = 0; i < capCount; i++) {
      const a = (i / Math.max(1, capCount)) * Math.PI * 2 + (Math.random() - 0.5) * 0.32;
      const ringR = R * (0.55 + Math.random() * 0.65);
      this.spawnPlumePuff({
        kind: 'cap',
        originX: x, originY: y, originZ: z,
        angle: a, vortexPhase: Math.random() * 0.4, radiusBase: ringR,
        x: x + Math.cos(a) * ringR * 0.35,
        y: y + 1.8 + Math.random() * 2.8,
        z: z + Math.sin(a) * ringR * 0.35,
        vx: Math.cos(a) * (6.5 + Math.random() * 6.5) * scaleFactor,
        vy: (10.5 + Math.random() * 7.5) * scaleFactor,
        vz: Math.sin(a) * (6.5 + Math.random() * 6.5) * scaleFactor,
        sizeStart: R * (0.48 + Math.random() * 0.28) * scaleFactor,
        sizeEnd: R * (1.45 + Math.random() * 0.65) * scaleFactor,
        maxAge: 4.5 + Math.random() * 2.8,
        seed: Math.random(),
        heatInit: 0.45 + Math.random() * 0.52,
        opacity: 0.94,
        rotSpeed: (Math.random() - 0.5) * 1.1,
      });
    }

    // Swirling volcanic ash stem column beneath the cap
    for (let i = 0; i < stemCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * R * 0.34;
      this.spawnPlumePuff({
        kind: 'stem',
        originX: x, originY: y, originZ: z,
        angle: a, vortexPhase: i / Math.max(1, stemCount), radiusBase: rr,
        x: x + Math.cos(a) * rr,
        y: y + 0.8 + (i / Math.max(1, stemCount)) * 4.5,
        z: z + Math.sin(a) * rr,
        vx: Math.cos(a) * 1.5,
        vy: (6.5 + Math.random() * 6.5) * scaleFactor,
        vz: Math.sin(a) * 1.5,
        sizeStart: R * (0.42 + Math.random() * 0.22) * scaleFactor,
        sizeEnd: R * (1.05 + Math.random() * 0.42) * scaleFactor,
        maxAge: 4.8 + Math.random() * 2.8,
        seed: Math.random(),
        heatInit: 0.32 + Math.random() * 0.48,
        opacity: 0.92,
        rotSpeed: (Math.random() - 0.5) * 0.8,
      });
    }

    // Supersonic base surge dust collar skimming radially outward over the crater!
    for (let i = 0; i < skirtCount; i++) {
      const a = (i / Math.max(1, skirtCount)) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const spd = (14 + Math.random() * 11) * scaleFactor;
      this.spawnPlumePuff({
        kind: 'skirt',
        originX: x, originY: y, originZ: z,
        angle: a, vortexPhase: Math.random(), radiusBase: R * 0.45,
        x: x + Math.cos(a) * R * 0.35,
        y: y + 0.8 + Math.random() * 1.4,
        z: z + Math.sin(a) * R * 0.35,
        vx: Math.cos(a) * spd,
        vy: 1.6 + Math.random() * 2.6,
        vz: Math.sin(a) * spd,
        sizeStart: R * (0.36 + Math.random() * 0.20) * scaleFactor,
        sizeEnd: R * (1.15 + Math.random() * 0.45) * scaleFactor,
        maxAge: 2.6 + Math.random() * 1.8,
        seed: Math.random(),
        heatInit: 0.14 + Math.random() * 0.28,
        opacity: 0.78,
        rotSpeed: (Math.random() - 0.5) * 0.6,
      });
    }

    // 3. Velocity-stretched incandescent spark streak shower arcing across the dark sky!
    const sparkN = isPrimary ? 56 + tier.tier * 14 : 18;
    for (let i = 0; i < sparkN; i++) {
      const a = Math.random() * Math.PI * 2;
      const elev = 0.28 + Math.random() * 1.05;
      const spd = (14 + Math.random() * 26) * (0.7 + tier.tier * 0.1);
      this.spawnSpark(
        x + Math.cos(a) * 1.5,
        y + 1.2 + Math.random() * 2.2,
        z + Math.sin(a) * 1.5,
        Math.cos(a) * Math.cos(elev) * spd,
        Math.sin(elev) * spd,
        Math.sin(a) * Math.cos(elev) * spd,
        1.15 + Math.random() * 1.65,
        0.85 + Math.random() * 0.4,
        0.9 + Math.random() * 1.2
      );
    }

    // 4. Branching volcanic ash lightning bolts inside the rising eruption plume!
    const boltN = isPrimary ? 3 + Math.min(3, tier.tier) : 1;
    for (let i = 0; i < boltN; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = R * (0.5 + Math.random() * 0.9);
      this.spawnLightningBolt(
        x + (Math.random() - 0.5) * R * 0.4,
        y + 3 + Math.random() * R * 0.6,
        z + (Math.random() - 0.5) * R * 0.4,
        x + Math.cos(a) * rr,
        y + 10 + Math.random() * R * 1.8,
        z + Math.sin(a) * rr,
        5.5 + tier.tier * 1.4,
        0.24 + Math.random() * 0.26
      );
    }
  }

  private updateAimTarget(): void {
    const aim = this.callbacks.getPlayerAim();
    const fwdX = -Math.sin(aim.yaw);
    const fwdZ = -Math.cos(aim.yaw);
    const dist = Math.max(20, Math.min(58, 34 + aim.pitch * 36));
    this.targetX = aim.px + fwdX * dist;
    this.targetZ = aim.pz + fwdZ * dist;
    this.targetY = this.callbacks.getGroundHeight(this.targetX, this.targetZ);
  }

  public update(dt: number): void {
    this.time += dt;
    this.castReleaseBurst = Math.max(0, this.castReleaseBurst - dt * 2.2);
    this.skyGlowIntensity = Math.max(0, this.skyGlowIntensity - dt * 0.36);
    this.lightIntensity = Math.max(0, this.lightIntensity - dt * 42);

    this.plumeMat.uniforms.uTime.value = this.time;

    if (this.chargeState.holding) {
      this.holdElapsed += dt;
    }
    const autoLaunch = stepCataclysmCharge(this.chargeState, dt);
    if (autoLaunch) {
      this.holdElapsed = 0;
      this.launchStrike();
    }

    // 1. Ritual charge visuals + forked crimson lightning from sky rift to target reticle
    if (this.chargeState.active) {
      this.updateAimTarget();
      const aim = this.callbacks.getPlayerAim();
      const spec = chargeToTier(this.chargeState.charge);
      this.callbacks.onChargeAudio(this.chargeState.charge, spec.tier, true);

      this.reticleMesh.visible = true;
      this.reticleMesh.position.set(this.targetX, this.targetY + 0.35, this.targetZ);
      this.reticleMesh.scale.setScalar(spec.craterRadius * 1.22);
      this.reticleMat.uniforms.uTime.value = this.time;
      this.reticleMat.uniforms.uCharge.value = this.chargeState.charge;
      this.reticleMat.uniforms.uOpacity.value = 0.88;

      this.casterSigilMesh.visible = true;
      this.casterSigilMesh.position.set(aim.px, this.callbacks.getGroundHeight(aim.px, aim.pz) + 0.08, aim.pz);
      this.casterSigilMat.uniforms.uTime.value = this.time;
      this.casterSigilMat.uniforms.uCharge.value = this.chargeState.charge;
      this.casterSigilMat.uniforms.uOpacity.value = 0.78;

      this.beaconMesh.visible = true;
      this.beaconMesh.position.set(this.targetX, this.targetY, this.targetZ);
      this.beaconMesh.scale.set(0.85 + this.chargeState.charge * 0.75, 1, 0.85 + this.chargeState.charge * 0.75);
      this.beaconMat.uniforms.uTime.value = this.time;
      this.beaconMat.uniforms.uCharge.value = this.chargeState.charge;
      this.beaconMat.uniforms.uOpacity.value = 0.45 + this.chargeState.charge * 0.42;

      this.skyRiftMesh.visible = true;
      this.skyRiftMesh.position.set(this.targetX + 18, this.targetY + 95, this.targetZ - 14);
      this.skyRiftMat.uniforms.uTime.value = this.time;
      this.skyRiftMat.uniforms.uOpen.value = Math.min(1, 0.3 + this.chargeState.charge * 0.8);

      this.skyGlowIntensity = Math.max(this.skyGlowIntensity, 0.16 + this.chargeState.charge * 0.34);

      this.ritualBoltTimer -= dt;
      if (this.ritualBoltTimer <= 0) {
        this.ritualBoltTimer = 0.24 - this.chargeState.charge * 0.14;
        this.spawnLightningBolt(
          this.targetX + 18 + (Math.random() - 0.5) * 18,
          this.targetY + 92,
          this.targetZ - 14 + (Math.random() - 0.5) * 18,
          this.targetX + (Math.random() - 0.5) * spec.craterRadius * 0.65,
          this.targetY + 0.5,
          this.targetZ + (Math.random() - 0.5) * spec.craterRadius * 0.65,
          12.0,
          0.16
        );
      }

      if (Math.random() < dt * (20 + this.chargeState.charge * 36)) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.random() * spec.craterRadius;
        const ex = this.targetX + Math.cos(a) * rr;
        const ez = this.targetZ + Math.sin(a) * rr;
        this.spawnSpark(ex, this.callbacks.getGroundHeight(ex, ez) + 0.2, ez, (Math.random() - 0.5) * 3.0, 12 + Math.random() * 18, (Math.random() - 0.5) * 3.0, 1.15, 0.95, 0.8);
      }
    } else {
      this.reticleMesh.visible = false;
      this.casterSigilMesh.visible = false;
      this.beaconMesh.visible = false;
      if (this.activeMeteors.length === 0) {
        this.skyRiftMesh.visible = false;
      }
    }

    // 2. Descending meteor bolides with blazing plasma wakes & dark smoke contrails
    for (let i = this.activeMeteors.length - 1; i >= 0; i--) {
      const m = this.activeMeteors[i];
      if (m.delay > 0) {
        m.delay -= dt;
        if (m.delay <= 0) m.group.visible = true;
        continue;
      }
      m.age += dt;
      const t = Math.min(1, m.age / m.duration);
      const ease = Math.pow(t, 1.55);
      const px = m.startX + (m.targetX - m.startX) * ease;
      const py = m.startY + (m.targetY - m.startY) * ease;
      const pz = m.startZ + (m.targetZ - m.startZ) * ease;

      m.group.position.set(px, py, pz);
      _vDir.set(m.targetX - m.startX, m.targetY - m.startY, m.targetZ - m.startZ).normalize();
      m.group.quaternion.setFromUnitVectors(_upY.clone().negate(), _vDir);
      m.rock.rotateOnAxis(m.spinAxis, dt * 3.4);

      this.sharedBowShockMat.uniforms.uTime.value = this.time;
      this.sharedTailMat.uniforms.uTime.value = this.time;

      if (m.isPrimary) {
        this.meteorLight.position.set(px, py + 4, pz);
        this.lightIntensity = Math.max(this.lightIntensity, 14 + ease * 28);
        this.skyGlowIntensity = Math.max(this.skyGlowIntensity, 0.28 + ease * 0.36);
      }

      this.meteorEmberTimer -= dt;
      if (this.meteorEmberTimer <= 0) {
        this.meteorEmberTimer = 0.02;
        this.spawnSpark(
          px + (Math.random() - 0.5) * m.scale * 1.4,
          py + (Math.random() - 0.5) * m.scale * 1.4,
          pz + (Math.random() - 0.5) * m.scale * 1.4,
          -_vDir.x * (12 + Math.random() * 14) + (Math.random() - 0.5) * 9,
          -_vDir.y * (12 + Math.random() * 14) + (Math.random() - 0.5) * 9,
          -_vDir.z * (12 + Math.random() * 14) + (Math.random() - 0.5) * 9,
          0.75 + Math.random() * 0.55,
          1.1,
          1.1
        );
        this.destruction.spawnSmoke(
          px - _vDir.x * m.scale * 2.8,
          py - _vDir.y * m.scale * 2.8,
          pz - _vDir.z * m.scale * 2.8,
          (Math.random() - 0.5) * 2.4,
          1.4 + Math.random() * 2.0,
          (Math.random() - 0.5) * 2.4,
          m.scale * 2.4,
          3.8,
          5.2,
          0.95
        );
      }

      if (t >= 1 && !m.impacted) {
        m.impacted = true;
        this.group.remove(m.group);
        this.activeMeteors.splice(i, 1);

        const gy = this.callbacks.getGroundHeight(m.targetX, m.targetZ);
        this.destruction.detonate(m.targetX, m.targetZ, m.tier);
        this.spawnExplosion(m.targetX, gy, m.targetZ, m.tier, m.isPrimary);

        const aim = this.callbacks.getPlayerAim();
        const dist = Math.hypot(m.targetX - aim.px, m.targetZ - aim.pz);
        this.meteorLight.position.set(m.targetX, gy + 7, m.targetZ);
        this.lightIntensity = Math.max(this.lightIntensity, 28 + m.tier.tier * 12);
        this.skyGlowIntensity = Math.min(0.92, 0.52 + m.tier.tier * 0.08);
        this.callbacks.onImpactEffects(m.tier, dist);
      }
    }

    // 3. Step supersonic shock domes, Wilson condensation rings & ground blast skirts
    for (let i = this.activeShockwaves.length - 1; i >= 0; i--) {
      const sw = this.activeShockwaves[i];
      sw.age += dt;
      const t = Math.min(1, sw.age / sw.maxAge);
      if (t >= 1) {
        this.group.remove(sw.group);
        sw.domeMat.dispose();
        sw.wilsonMat.dispose();
        sw.waveMat.dispose();
        this.activeShockwaves.splice(i, 1);
        continue;
      }
      const domeR = sw.maxRadius * (0.35 + Math.pow(t, 0.42) * 3.1);
      sw.dome.scale.set(domeR, domeR * 0.72, domeR);
      sw.domeMat.uniforms.uOpacity.value = (1.0 - smoothstep01(0.0, 0.34, t)) * sw.flashPulse * 0.92;

      const waveR = sw.maxRadius * (0.45 + Math.pow(t, 0.48) * 4.2);
      sw.groundWave.scale.setScalar(waveR);
      sw.waveMat.uniforms.uOpacity.value = (1.0 - smoothstep01(0.0, 0.56, t)) * 0.85;

      const wilsonR = sw.maxRadius * (0.55 + Math.pow(t, 0.54) * 3.4);
      sw.wilsonRing.scale.setScalar(wilsonR);
      sw.wilsonRing.position.y = 3.2 + t * 14.5;
      sw.wilsonMat.uniforms.uOpacity.value = (1.0 - smoothstep01(0.0, 0.48, t)) * 0.72;
    }

    // 4. Step volumetric cauliflower mushroom cloud puffs (true toroidal fluid motion!)
    const plumeData = this.plumeAttr.array as Float32Array;
    let plumeDirty = false;
    for (let i = 0; i < MAX_PLUME; i++) {
      const p = this.plumes[i];
      if (!p.active) continue;
      plumeDirty = true;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.active = false;
        this.plumeMesh.setMatrixAt(i, _zeroM4);
        plumeData[i * 4 + 3] = 0;
        continue;
      }
      const t = p.age / p.maxAge;
      const drag = Math.exp(-dt * (p.kind === 'skirt' ? 1.9 : 1.05));
      p.vx *= drag;
      p.vz *= drag;
      p.vy *= p.kind === 'skirt' ? Math.exp(-dt * 1.4) : Math.exp(-dt * 0.48);

      // Toroidal curling motion on mushroom cap puffs (rise inside, roll down outside rim!)
      if (p.kind === 'cap') {
        const curlAngle = t * Math.PI * 1.15;
        const radialPush = Math.sin(curlAngle) * 5.2;
        p.vx += Math.cos(p.angle) * radialPush * dt;
        p.vz += Math.sin(p.angle) * radialPush * dt;
        p.vy += (Math.cos(curlAngle) * 4.5 + 1.2) * dt;
      } else if (p.kind === 'core') {
        p.vy += 1.6 * dt;
      } else if (p.kind === 'stem') {
        p.vy += 2.2 * dt;
      }

      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;

      const sz = p.sizeStart + (p.sizeEnd - p.sizeStart) * Math.pow(t, 0.55);
      _pos.set(p.x, p.y, p.z);
      _quat.identity();
      _scl.set(sz, sz, sz);
      _m4.compose(_pos, _quat, _scl);
      this.plumeMesh.setMatrixAt(i, _m4);

      const cool = p.kind === 'core' ? Math.pow(1 - t, 0.9) : p.kind === 'cap' ? Math.pow(1 - t, 1.35) : Math.pow(1 - t, 1.55);
      plumeData[i * 4] = p.seed;
      plumeData[i * 4 + 1] = t;
      plumeData[i * 4 + 2] = p.heatInit * cool;
      plumeData[i * 4 + 3] = p.opacity;
    }
    if (plumeDirty) {
      this.plumeMesh.instanceMatrix.needsUpdate = true;
      this.plumeAttr.needsUpdate = true;
    }

    // 5. Step velocity-aligned incandescent spark streak ribbons
    const sparkHeat = this.sparkHeatAttr.array as Float32Array;
    let sparkDirty = false;
    for (let i = 0; i < MAX_SPARKS; i++) {
      const sp = this.sparks[i];
      if (!sp.active) continue;
      sparkDirty = true;
      sp.age += dt;
      if (sp.age >= sp.maxAge) {
        sp.active = false;
        this.sparkMesh.setMatrixAt(i, _zeroM4);
        sparkHeat[i] = 0;
        continue;
      }
      const t = sp.age / sp.maxAge;
      sp.vy -= 14.5 * dt;
      sp.vx *= Math.exp(-dt * 0.55);
      sp.vz *= Math.exp(-dt * 0.55);
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.z += sp.vz * dt;

      const spd = Math.hypot(sp.vx, sp.vy, sp.vz);
      const streakLen = Math.max(0.45, Math.min(3.8, spd * 0.14));
      _pos.set(sp.x, sp.y, sp.z);
      if (spd > 0.1) {
        _vDir.set(sp.vx / spd, sp.vy / spd, sp.vz / spd);
        _quat.setFromUnitVectors(_upY, _vDir);
      } else {
        _quat.identity();
      }
      _scl.set(sp.thickness, streakLen, sp.thickness);
      _m4.compose(_pos, _quat, _scl);
      this.sparkMesh.setMatrixAt(i, _m4);
      sparkHeat[i] = sp.heat * (1.0 - t * t);
    }
    if (sparkDirty) {
      this.sparkMesh.instanceMatrix.needsUpdate = true;
      this.sparkHeatAttr.needsUpdate = true;
    }

    // 6. Step crackling volumetric plasma lightning ribbons (thick glowing trunk + tapered forks)
    const arrA = this.boltAttrA.array as Float32Array;
    const arrB = this.boltAttrB.array as Float32Array;
    const arrMeta = this.boltAttrMeta.array as Float32Array;
    let anyBolt = false;
    for (let i = 0; i < MAX_BOLTS; i++) {
      const b = this.bolts[i];
      const segStart = i * SEGS_PER_BOLT;
      if (!b.active) {
        for (let s = 0; s < SEGS_PER_BOLT; s++) {
          arrMeta[(segStart + s) * 2] = 0;
        }
        continue;
      }
      b.age += dt;
      if (b.age >= b.maxAge) {
        b.active = false;
        for (let s = 0; s < SEGS_PER_BOLT; s++) {
          arrMeta[(segStart + s) * 2] = 0;
        }
        continue;
      }
      anyBolt = true;
      const lifeFade = Math.pow(1 - b.age / b.maxAge, 0.72);
      const flicker = 0.68 + 0.32 * Math.sin(this.time * 82.0 + i * 11.0);
      const alpha = lifeFade * flicker;
      for (let s = 0; s < SEGS_PER_BOLT; s++) {
        const gi = segStart + s;
        const si = s * 6;
        arrA[gi * 3] = b.segments[si];
        arrA[gi * 3 + 1] = b.segments[si + 1];
        arrA[gi * 3 + 2] = b.segments[si + 2];
        arrB[gi * 3] = b.segments[si + 3];
        arrB[gi * 3 + 1] = b.segments[si + 4];
        arrB[gi * 3 + 2] = b.segments[si + 5];
        const isBranch = s >= 12;
        arrMeta[gi * 2] = isBranch ? alpha * 0.78 : alpha;
        arrMeta[gi * 2 + 1] = isBranch ? 0.18 : 0.42;
      }
    }
    this.boltRibbonMesh.visible = anyBolt;
    this.boltAttrA.needsUpdate = true;
    this.boltAttrB.needsUpdate = true;
    this.boltAttrMeta.needsUpdate = true;

    this.meteorLight.intensity = this.lightIntensity;
    void _camRight;
  }

  public reset(): void {
    this.chargeState.active = false;
    this.chargeState.holding = false;
    this.chargeState.charge = 0;
    this.chargeState.countdown = 0;
    this.chargeState.cooldown = 0;
    this.castReleaseBurst = 0;
    this.skyGlowIntensity = 0;
    this.lightIntensity = 0;
    this.meteorLight.intensity = 0;
    this.reticleMesh.visible = false;
    this.casterSigilMesh.visible = false;
    this.beaconMesh.visible = false;
    this.skyRiftMesh.visible = false;
    this.boltRibbonMesh.visible = false;

    for (const m of this.activeMeteors) this.group.remove(m.group);
    this.activeMeteors.length = 0;

    for (const sw of this.activeShockwaves) {
      this.group.remove(sw.group);
      sw.domeMat.dispose();
      sw.wilsonMat.dispose();
      sw.waveMat.dispose();
    }
    this.activeShockwaves.length = 0;

    for (let i = 0; i < MAX_PLUME; i++) {
      this.plumes[i].active = false;
      this.plumeMesh.setMatrixAt(i, _zeroM4);
    }
    this.plumeMesh.instanceMatrix.needsUpdate = true;
    (this.plumeAttr.array as Float32Array).fill(0);
    this.plumeAttr.needsUpdate = true;

    for (let i = 0; i < MAX_SPARKS; i++) {
      this.sparks[i].active = false;
      this.sparkMesh.setMatrixAt(i, _zeroM4);
    }
    this.sparkMesh.instanceMatrix.needsUpdate = true;
    (this.sparkHeatAttr.array as Float32Array).fill(0);
    this.sparkHeatAttr.needsUpdate = true;

    for (let i = 0; i < MAX_BOLTS; i++) this.bolts[i].active = false;
    (this.boltAttrMeta.array as Float32Array).fill(0);
    this.boltAttrMeta.needsUpdate = true;
  }

  public dispose(): void {
    this.reset();
    this.plumeMesh.dispose();
    this.sparkMesh.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

function smoothstep01(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}
