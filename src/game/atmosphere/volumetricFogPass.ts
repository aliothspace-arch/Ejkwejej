/**
 * True Depth-Aware Screen-Space Volumetric Valley Fog Pass (`VolumetricFogPass`).
 *
 * Eliminates ALL hard billboard intersection cuts against stone pillars, low stone walls,
 * iron fence bars, cabins, hypercar, tombstones, tree trunks, and sloped terrain!
 *
 * How it works:
 *  - Reads full-resolution (1:1) exact scene DepthTexture from EffectComposer's readBuffer
 *    (zero extra scene render passes, zero WebGL feedback loops).
 *  - Reconstructs exact 3D world-space ray endpoints for every single pixel (so thin 3 cm
 *    iron fence bars stay razor-sharp in front while distant amber-lantern & cool-slate mist
 *    glows softly behind every gap).
 *  - Performs a jittered (Interleaved Gradient Noise) exponential-spacing raymarch through
 *    a true 3D height-stratified, wind-drifted valley fog density field:
 *      * Real baked 128x128 valley heightfield (`groundHeightAt`) for terrain-hugging cold air
 *      * Natural pooling in cemetery hollow, northern crypt ruins, and dead swamp basin
 *      * Exact oriented cabin-interior exclusion so fog stays outdoors behind doorways/walls
 *      * Beer-Lambert transmittance + energy-conserving physical in-scattering (cool slate night,
 *        subtle Mie moon/sun phase, tactical flashlight cone, top 8 practical lanterns/flare,
 *        compressed lightning flash — zero glare/bloom starbursts!).
 */

import * as THREE from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { CABIN_DIM, CABIN_SPECS } from '../physics';
import { getSharedNoiseTexture } from '../utils/noiseTexture';
import type { LocalRainLightCandidate } from './rainMath';

const MAX_FOG_LIGHTS = 8;
const HEIGHTMAP_SPAN = 720; // [-360..+360] meters
const HEIGHTMAP_HALF = HEIGHTMAP_SPAN * 0.5;
const HEIGHTMAP_MIN_Y = -10;
const HEIGHTMAP_RANGE_Y = 64; // [-10..+54] meters

export interface VolumetricFogUpdateParams {
  time: number;
  camera: THREE.PerspectiveCamera;
  fogTint: THREE.Color;
  fogDensity: number; // 0..1 from WeatherSystem
  rainIntensity: number;
  windX: number;
  windZ: number;
  gustTurbulence: number;
  flash: number;
  flashlightOn: boolean;
  flashlightPos: THREE.Vector3;
  flashlightDir: THREE.Vector3;
  sunDir: THREE.Vector3;
  moonDir: THREE.Vector3;
  localLights: ReadonlyArray<LocalRainLightCandidate>;
}

/**
 * Bakes a compact 128x128 bilinear-filterable RGBA8 heightfield covering the playable valley
 * so screen-space raymarching hugs every hill, hollow, ditch, ravine, and basin identically on
 * desktop, iOS Safari, and Android Chrome (no float-linear extension required).
 */
export function bakeTerrainHeightMap(
  groundHeightAt: (x: number, z: number) => number,
  size = 128
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let iz = 0; iz < size; iz++) {
    const wz = (iz / (size - 1)) * HEIGHTMAP_SPAN - HEIGHTMAP_HALF;
    for (let ix = 0; ix < size; ix++) {
      const wx = (ix / (size - 1)) * HEIGHTMAP_SPAN - HEIGHTMAP_HALF;
      const y = groundHeightAt(wx, wz);
      const enc = Math.max(0, Math.min(255, Math.round(((y - HEIGHTMAP_MIN_Y) / HEIGHTMAP_RANGE_Y) * 255)));
      const idx = (iz * size + ix) * 4;
      data[idx] = enc;
      data[idx + 1] = enc;
      data[idx + 2] = enc;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const VolumetricFogShader = {
  name: 'UmbraVolumetricFogPass',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.DepthTexture | null },
    uHeightMap: { value: null as THREE.Texture | null },
    uNoiseTex: { value: null as THREE.Texture | null },
    uInvProj: { value: new THREE.Matrix4() },
    uCamWorld: { value: new THREE.Matrix4() },
    uCamPos: { value: new THREE.Vector3() },
    uTime: { value: 0 },
    uFogTint: { value: new THREE.Color(0x0b121c) },
    uFogDensity: { value: 0.5 },
    uRainIntensity: { value: 0.0 },
    uGustTurb: { value: 0.2 },
    uWindDir: { value: new THREE.Vector2(-0.88, -0.47) },
    uFlash: { value: 0.0 },
    uFlashPos: { value: new THREE.Vector3() },
    uFlashDir: { value: new THREE.Vector3(0, 0, -1) },
    uFlashOn: { value: 0.0 },
    uFlashCos: { value: Math.cos(Math.PI / 5.2) },
    uSunDir: { value: new THREE.Vector3(0.3, 0.5, -0.8) },
    uMoonDir: { value: new THREE.Vector3(-0.4, 0.6, -0.6) },
    uLightPos: { value: Array.from({ length: MAX_FOG_LIGHTS }, () => new THREE.Vector4(0, -100, 0, 1)) },
    uLightCol: { value: Array.from({ length: MAX_FOG_LIGHTS }, () => new THREE.Vector4(0, 0, 0, 0)) },
    uCabinCenter: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, 0, 0, 0)) },
    uCabinBasis: { value: Array.from({ length: 4 }, () => new THREE.Vector4(1, 0, 3.8, 3.3)) },
    uSteps: { value: 8 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;

    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform sampler2D uHeightMap;
    uniform sampler2D uNoiseTex;
    uniform mat4 uInvProj;
    uniform mat4 uCamWorld;
    uniform vec3 uCamPos;
    uniform float uTime;
    uniform vec3 uFogTint;
    uniform float uFogDensity;
    uniform float uRainIntensity;
    uniform float uGustTurb;
    uniform vec2 uWindDir;
    uniform float uFlash;
    uniform vec3 uFlashPos;
    uniform vec3 uFlashDir;
    uniform float uFlashOn;
    uniform float uFlashCos;
    uniform vec3 uSunDir;
    uniform vec3 uMoonDir;
    uniform vec4 uLightPos[${MAX_FOG_LIGHTS}];
    uniform vec4 uLightCol[${MAX_FOG_LIGHTS}];
    uniform vec4 uCabinCenter[4];
    uniform vec4 uCabinBasis[4];
    uniform int uSteps;

    varying vec2 vUv;

    float ign(vec2 p) {
      return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
    }

    float phaseHG(float cosTheta, float g) {
      float g2 = g * g;
      return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(0.08, 1.0 + g2 - 2.0 * g * cosTheta), 1.5));
    }

    float sampleGroundY(vec2 xz) {
      vec2 hUv = clamp((xz + ${HEIGHTMAP_HALF.toFixed(1)}) / ${HEIGHTMAP_SPAN.toFixed(1)}, 0.0, 1.0);
      return texture2D(uHeightMap, hUv).r * ${HEIGHTMAP_RANGE_Y.toFixed(1)} + (${HEIGHTMAP_MIN_Y.toFixed(1)});
    }

    float sampleCabinKeepout(vec3 p) {
      float keep = 1.0;
      for (int i = 0; i < 4; i++) {
        vec4 cc = uCabinCenter[i];
        vec4 cb = uCabinBasis[i];
        vec2 d = p.xz - cc.xy;
        float lx = d.x * cb.x - d.y * cb.y - cc.z;
        float lz = d.x * cb.y + d.y * cb.x;
        float insideXZ = (1.0 - smoothstep(cb.z - 0.55, cb.z + 0.35, abs(lx)))
                       * (1.0 - smoothstep(cb.w - 0.55, cb.w + 0.35, abs(lz)));
        float insideY = smoothstep(cc.w - 0.3, cc.w + 0.2, p.y) * (1.0 - smoothstep(cc.w + 3.4, cc.w + 4.4, p.y));
        keep *= (1.0 - insideXZ * insideY * 0.92);
      }
      return keep;
    }

    float evalFogDensity(vec3 p, vec2 wDir, float baseSigma) {
      float gy = sampleGroundY(p.xz);
      float h = max(0.0, p.y - gy);
      // Skip evaluation high in the night sky so sky/moon/clouds stay razor clean
      if (h > 11.5) return 0.0;

      // Two-scale cold-air stratification: dense ankle-to-waist blanket + soft mid-canopy veil
      float lowBlanket = exp(-h * 0.72);
      float midVeil = exp(-h * 0.23) * 0.42;
      float vertProfile = lowBlanket + midVeil;

      // Natural basin pooling (cemetery hollow, northern crypt ruins, dead swamp)
      vec2 dCem = p.xz - vec2(-28.0, 4.0);
      vec2 dCrypt = p.xz - vec2(-18.0, -248.0);
      vec2 dSwamp = p.xz - vec2(-168.0, 150.0);
      float basin = 0.52
        + exp(-dot(dCem, dCem) / 2600.0) * 0.78
        + exp(-dot(dCrypt, dCrypt) / 3600.0) * 0.72
        + exp(-dot(dSwamp, dSwamp) / 5600.0) * 0.98;

      // Smooth wind-drifted volumetric noise (replaces flat intersecting fog cards completely!)
      float driftSpeed = 0.018 + uGustTurb * 0.022;
      vec2 uvA = p.xz * 0.0095 - wDir * (uTime * driftSpeed) + vec2(p.y * 0.012, -p.y * 0.009);
      vec2 uvB = p.xz * 0.022 - wDir * (uTime * driftSpeed * 1.65) + vec2(0.37, -0.61);
      float nA = texture2D(uNoiseTex, uvA).r;
      float nB = texture2D(uNoiseTex, uvB).g;
      float billow = mix(0.45, 1.55, nA * 0.62 + nB * 0.38);

      // Subtle low-lying wind shear modulation during active rainstorms
      float stormWisp = 1.0;
      if (uRainIntensity > 0.12 && h < 2.2) {
        float w = texture2D(uNoiseTex, p.xz * 0.032 - wDir * (uTime * 0.065)).b;
        stormWisp = 1.0 + uRainIntensity * uGustTurb * (w - 0.35) * 0.38 * (1.0 - smoothstep(0.4, 2.2, h));
      }

      float keep = sampleCabinKeepout(p);
      return max(0.0, baseSigma * vertProfile * basin * billow * stormWisp * keep);
    }

    vec3 evalStepScatter(vec3 p, vec3 rd, float sunVis, float moonVis, float mieSun, float mieMoon) {
      vec3 amb = uFogTint * (0.92 + mieMoon * 0.58 + mieSun * 0.54);
      // Subtle grounded night aerial scatter floor matching approved valley fog mood
      amb += vec3(0.014, 0.022, 0.036) * (0.65 + moonVis * 0.45);
      // Filmically compressed cool lightning bank reveal
      amb += vec3(0.14, 0.21, 0.34) * (uFlash / (1.0 + uFlash * 0.85)) * 0.62;

      vec3 loc = vec3(0.0);
      // Mounted tactical flashlight / headlight true 3D volumetric cone shaft
      if (uFlashOn > 0.05) {
        vec3 toP = p - uFlashPos;
        float fDist = length(toP);
        if (fDist < 38.0) {
          vec3 fDir = toP / max(fDist, 0.001);
          float cone = smoothstep(uFlashCos - 0.14, uFlashCos + 0.12, dot(fDir, uFlashDir));
          float att = 1.0 / (1.0 + fDist * fDist * 0.042);
          float fwd = 0.55 + 0.95 * phaseHG(dot(rd, fDir), 0.52);
          loc += vec3(0.72, 0.60, 0.40) * cone * att * fwd * 0.46 * uFlashOn;
        }
      }

      // Practical point lights (oil lanterns on gate pillars, chapel, well, braziers, crimson flare)
      for (int i = 0; i < ${MAX_FOG_LIGHTS}; i++) {
        vec4 lp = uLightPos[i];
        vec4 lc = uLightCol[i];
        if (lc.w > 0.01) {
          vec3 d = p - lp.xyz;
          float dist = length(d);
          float nd = dist * lp.w;
          if (nd < 1.35) {
            float fall = clamp(1.0 - nd * 0.74, 0.0, 1.0);
            fall = (fall * fall) / (1.0 + dist * dist * 0.18);
            // Very soft wrap tint around lanterns (no bloom/starburst glare!)
            loc += lc.rgb * (fall * 0.19);
          }
        }
      }

      vec3 total = amb + loc;
      return total / (vec3(1.0) + total * 0.72);
    }

    void main() {
      vec4 sceneCol = texture2D(tDiffuse, vUv);
      float rawDepth = texture2D(tDepth, vUv).x;

      float d = clamp(uFogDensity, 0.0, 1.0);
      if (d < 0.02) {
        gl_FragColor = sceneCol;
        return;
      }

      // Reconstruct exact 1:1 world-space ray endpoint from full-res opaque scene depth
      vec4 clipPos = vec4(vUv * 2.0 - 1.0, rawDepth * 2.0 - 1.0, 1.0);
      vec4 viewPosH = uInvProj * clipPos;
      vec3 viewPos = viewPosH.xyz / max(viewPosH.w, 1e-6);
      vec3 worldHit = (uCamWorld * vec4(viewPos, 1.0)).xyz;
      vec3 toHit = worldHit - uCamPos;
      float sceneDist = length(toHit);
      vec3 rd = toHit / max(sceneDist, 1e-4);

      bool isSky = rawDepth >= 0.9999;
      float maxDist = isSky ? 105.0 : min(sceneDist, 105.0);
      float nearStart = 1.6;
      if (maxDist <= nearStart + 0.04) {
        gl_FragColor = sceneCol;
        return;
      }
      float nearFade = smoothstep(0.0, 1.2, maxDist - nearStart);

      // Keep high night sky crisp (avoid washing out moon/clouds/lightning)
      float skyClear = isSky ? (1.0 - smoothstep(0.06, 0.24, rd.y)) : 1.0;
      if (skyClear < 0.01) {
        gl_FragColor = sceneCol;
        return;
      }

      float baseSigma = (0.005 + d * 0.028) * skyClear;
      vec2 wDir = normalize(uWindDir + vec2(0.0001));
      float sunVis = smoothstep(-0.04, 0.22, uSunDir.y);
      float moonVis = smoothstep(-0.04, 0.2, uMoonDir.y);
      float mieSun = phaseHG(dot(rd, uSunDir), 0.58) * sunVis;
      float mieMoon = phaseHG(dot(rd, uMoonDir), 0.54) * moonVis;

      float rayLen = maxDist - nearStart;
      // Spatially static IGN eliminates banding without temporal salt-and-pepper fizz on thin bars
      float jitter = ign(gl_FragCoord.xy);
      float stepsF = float(uSteps);

      float transmittance = 1.0;
      vec3 accumScatter = vec3(0.0);
      float prevT = nearStart;

      for (int i = 0; i < 12; i++) {
        if (i >= uSteps) break;
        float uEnd = (float(i) + 1.0) / stepsF;
        float uSample = (float(i) + jitter) / stepsF;
        // Exponential step spacing concentrates precision in 2..30m around pillars, gates & cabins
        float tEnd = nearStart + pow(uEnd, 1.55) * rayLen;
        float t = nearStart + pow(uSample, 1.55) * rayLen;
        float dt = max(0.0, tEnd - prevT);
        prevT = tEnd;

        vec3 p = uCamPos + rd * t;
        float sigma = evalFogDensity(p, wDir, baseSigma);
        if (sigma > 0.0002) {
          float stepT = exp(-sigma * dt);
          vec3 col = evalStepScatter(p, rd, sunVis, moonVis, mieSun, mieMoon);
          // Exact energy-conserving integration over the slab [prevT, tEnd]
          accumScatter += transmittance * (1.0 - stepT) * col;
          transmittance *= stepT;
          if (transmittance < 0.22) break;
        }
      }

      // Smooth clamp keeps deep forest silhouettes & mood legible (never whiteout blocks!)
      float minTrans = mix(0.62, 0.34, d);
      float finalT = mix(1.0, max(transmittance, minTrans), nearFade);
      float blendAmt = (1.0 - transmittance) > 1e-4 ? (1.0 - finalT) / (1.0 - transmittance) : 0.0;
      vec3 outRgb = sceneCol.rgb * finalT + accumScatter * blendAmt;
      gl_FragColor = vec4(max(outRgb, vec3(0.0)), sceneCol.a);
    }
  `,
};

export class VolumetricFogPass extends ShaderPass {
  private readonly heightMapTex: THREE.DataTexture;
  private readonly lightPosArr: THREE.Vector4[];
  private readonly lightColArr: THREE.Vector4[];
  private activeCamera: THREE.PerspectiveCamera | null = null;

  constructor(groundHeightAt: (x: number, z: number) => number, highQuality: boolean) {
    super(VolumetricFogShader);
    this.heightMapTex = bakeTerrainHeightMap(groundHeightAt, 128);
    this.uniforms.uHeightMap.value = this.heightMapTex;
    this.uniforms.uNoiseTex.value = getSharedNoiseTexture();
    this.uniforms.uSteps.value = highQuality ? 10 : 7;

    this.lightPosArr = this.uniforms.uLightPos.value as THREE.Vector4[];
    this.lightColArr = this.uniforms.uLightCol.value as THREE.Vector4[];

    // Upload the 4 static cabin interior keep-out boxes once
    const cabinCenters = this.uniforms.uCabinCenter.value as THREE.Vector4[];
    const cabinBases = this.uniforms.uCabinBasis.value as THREE.Vector4[];
    for (let i = 0; i < Math.min(4, CABIN_SPECS.length); i++) {
      const c = CABIN_SPECS[i];
      const floorY = groundHeightAt(c.x, c.z) + CABIN_DIM.floorY;
      cabinCenters[i].set(c.x, c.z, CABIN_DIM.centerX, floorY);
      cabinBases[i].set(Math.cos(c.rotY), Math.sin(c.rotY), CABIN_DIM.halfW, CABIN_DIM.halfD);
    }
  }

  public setQuality(highQuality: boolean): void {
    this.uniforms.uSteps.value = highQuality ? 10 : 7;
  }

  public update(params: VolumetricFogUpdateParams): void {
    const u = this.uniforms;
    this.activeCamera = params.camera;
    u.uTime.value = params.time;
    u.uInvProj.value.copy(params.camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(params.camera.matrixWorld);
    u.uCamPos.value.copy(params.camera.position);
    u.uFogTint.value.copy(params.fogTint);
    u.uFogDensity.value = params.fogDensity;
    u.uRainIntensity.value = params.rainIntensity;
    u.uGustTurb.value = params.gustTurbulence;
    const wMag = Math.max(0.001, Math.hypot(params.windX, params.windZ));
    u.uWindDir.value.set(params.windX / wMag, params.windZ / wMag);
    u.uFlash.value = params.flash;
    u.uFlashPos.value.copy(params.flashlightPos);
    u.uFlashDir.value.copy(params.flashlightDir).normalize();
    u.uFlashOn.value = params.flashlightOn ? 1.0 : 0.0;
    u.uSunDir.value.copy(params.sunDir);
    u.uMoonDir.value.copy(params.moonDir);

    const nLights = Math.min(MAX_FOG_LIGHTS, params.localLights.length);
    for (let i = 0; i < MAX_FOG_LIGHTS; i++) {
      if (i < nLights) {
        const l = params.localLights[i];
        this.lightPosArr[i].set(l.x, l.y, l.z, 1 / Math.max(1, l.range));
        this.lightColArr[i].set(l.r * l.intensity, l.g * l.intensity, l.b * l.intensity, 1.0);
      } else {
        this.lightColArr[i].set(0, 0, 0, 0);
      }
    }
  }

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
    maskActive = false
  ): void {
    // Sync camera matrices at exact render time (updateAtmosphere runs before updateCameraRig!)
    // so raymarched fog stays 0-frame locked to stone pillars, walls & thin iron fence bars.
    if (this.activeCamera) {
      this.uniforms.uInvProj.value.copy(this.activeCamera.projectionMatrixInverse);
      this.uniforms.uCamWorld.value.copy(this.activeCamera.matrixWorld);
      this.uniforms.uCamPos.value.copy(this.activeCamera.position);
    }
    // Bind the exact readBuffer depthTexture every frame -> guaranteed zero WebGL feedback loops!
    this.uniforms.tDepth.value = readBuffer.depthTexture;
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }

  override dispose(): void {
    this.heightMapTex.dispose();
    super.dispose();
  }
}
