/**
 * Lightweight HDR post-processing pipeline for UMBRA:
 * Half-float EffectComposer -> RenderPass -> GTAOPass (opaque-only, distance-culled contact AO!)
 * -> 0.33x selective UnrealBloomPass
 * -> single-pass film finish (perceptual FXAA-lite edge AA, micro-sharpen, halation, split tint,
 *    lens vignette, film grain, unified AgX tone mapping + sRGB encoding).
 * Eliminates the 3 full-res HalfFloat SMAAPass passes to drastically reduce mobile TBDR bandwidth.
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { VolumetricFogPass, type VolumetricFogUpdateParams } from './atmosphere/volumetricFogPass';

/**
 * GTAOPass extension that hides transparent & alpha-tested meshes during the normal/depth G-buffer
 * render and skips distant terrain chunks outside the contact-AO radius (~92m).
 */
class OpaqueOnlyGTAOPass extends GTAOPass {
  private readonly _aoHidden: THREE.Object3D[] = [];
  private readonly _aoSkipCache: THREE.Object3D[] = [];
  private _cacheValid = false;
  private _terrainGroup: THREE.Object3D | null = null;

  public invalidateCache(): void {
    this._cacheValid = false;
    this._terrainGroup = null;
  }

  private rebuildSkipCache(): void {
    const cache = this._aoSkipCache;
    cache.length = 0;
    this.scene.traverse((obj) => {
      if ((obj as THREE.Sprite).isSprite) {
        cache.push(obj);
        return;
      }
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        if (mesh.userData?.skipAO) {
          cache.push(obj);
          return;
        }
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (!mat || Array.isArray(mat)) return;
        const isCutout = (mat as THREE.MeshStandardMaterial).alphaTest > 0;
        const isTransparent = mat.transparent && !isCutout;
        const isSky = mat.side === THREE.BackSide && !mat.depthWrite;
        // Skipping alpha-tested dense foliage/grass cuts G-buffer overdraw dramatically and prevents noisy blade halos
        if (isCutout || isTransparent || !mat.depthWrite || isSky) {
          cache.push(obj);
        }
      }
    });
    this._terrainGroup = this.scene.getObjectByName('TerrainGroup') ?? null;
    this._cacheValid = true;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
    maskActive = false
  ): void {
    if (!this._cacheValid) {
      this.rebuildSkipCache();
    }
    const cache = this._aoSkipCache;
    const hidden = this._aoHidden;
    hidden.length = 0;
    for (let i = 0; i < cache.length; i++) {
      const obj = cache[i];
      if (!obj.visible) continue;
      obj.visible = false;
      hidden.push(obj);
    }
    // Distance-cull far terrain chunks (>92m) — GTAO radius is 0.62m so distant chunks contribute zero visible AO
    const tg = this._terrainGroup;
    if (tg && tg.children.length > 0) {
      const cx = this.camera.position.x;
      const cz = this.camera.position.z;
      const kids = tg.children;
      for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (!ch.visible) continue;
        const r = ch.userData?.aoCullRadius as number | undefined;
        if (r === undefined) continue;
        const dx = (ch.userData.aoCullX as number) - cx;
        const dz = (ch.userData.aoCullZ as number) - cz;
        const maxD = 92 + r;
        if (dx * dx + dz * dz > maxD * maxD) {
          ch.visible = false;
          hidden.push(ch);
        }
      }
    }
    try {
      super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    } finally {
      for (let i = 0; i < hidden.length; i++) {
        hidden[i].visible = true;
      }
      hidden.length = 0;
    }
  }
}

const CinematicFinishShader = {
  name: 'UmbraCinematicFinish',
  uniforms: {
    tDiffuse: { value: null },
    toneMappingExposure: { value: 1.0 },
    uResolution: { value: new THREE.Vector2(1280, 720) },
    uTime: { value: 0.0 },
    uLightningLift: { value: 0.0 },
    uVignetteStrength: { value: 0.34 },
    uGrainStrength: { value: 0.022 },
    uHalationStrength: { value: 0.0 },
    uSharpenStrength: { value: 0.12 },
  },
  vertexShader: /* glsl */ `
    precision highp float;
    uniform mat4 modelViewMatrix;
    uniform mat4 projectionMatrix;
    attribute vec3 position;
    attribute vec2 uv;
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uLightningLift;
    uniform float uVignetteStrength;
    uniform float uGrainStrength;
    uniform float uHalationStrength;
    uniform float uSharpenStrength;
    #include <tonemapping_pars_fragment>
    #include <colorspace_pars_fragment>
    varying vec2 vUv;

    float filmHash(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    float perceptualLuma(vec3 c) {
      float l = dot(max(c, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
      return l / (1.0 + l);
    }

    vec3 halationTap(vec2 uv) {
      vec3 c = max(texture2D(tDiffuse, uv).rgb, vec3(0.0));
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      float mask = smoothstep(1.02, 2.25, l);
      return c * mask;
    }

    void main() {
      vec2 texelStep = 1.0 / max(uResolution, vec2(2.0));
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 col = max(texel.rgb, vec3(0.0));

      // Single-pass neighbor taps shared between perceptual FXAA-lite edge AA and micro-sharpen
      vec3 n = max(texture2D(tDiffuse, vUv + vec2(0.0, texelStep.y)).rgb, vec3(0.0));
      vec3 s = max(texture2D(tDiffuse, vUv - vec2(0.0, texelStep.y)).rgb, vec3(0.0));
      vec3 e = max(texture2D(tDiffuse, vUv + vec2(texelStep.x, 0.0)).rgb, vec3(0.0));
      vec3 w = max(texture2D(tDiffuse, vUv - vec2(texelStep.x, 0.0)).rgb, vec3(0.0));
      vec3 avgCross = (n + s + e + w) * 0.25;

      float lM = perceptualLuma(col);
      float lN = perceptualLuma(n);
      float lS = perceptualLuma(s);
      float lE = perceptualLuma(e);
      float lW = perceptualLuma(w);
      float lMin = min(lM, min(min(lN, lS), min(lE, lW)));
      float lMax = max(lM, max(max(lN, lS), max(lE, lW)));
      float contrast = lMax - lMin;

      // Perceptual FXAA-lite strictly along high-contrast edges (iron railings, branches, silhouettes)
      if (contrast > max(0.045, lMax * 0.14)) {
        float dirH = abs((lW + lE) - 2.0 * lM);
        float dirV = abs((lN + lS) - 2.0 * lM);
        vec2 blendDir = dirH > dirV ? vec2(0.0, texelStep.y) : vec2(texelStep.x, 0.0);
        float edgeBlend = smoothstep(0.045, 0.28, contrast) * 0.58;
        vec3 along = 0.5 * (
          max(texture2D(tDiffuse, vUv + blendDir).rgb, vec3(0.0)) +
          max(texture2D(tDiffuse, vUv - blendDir).rgb, vec3(0.0))
        );
        col = mix(col, mix(along, avgCross, 0.35), edgeBlend);
      } else if (uSharpenStrength > 0.005) {
        // Gentle optical micro-sharpen on interior surfaces (brick mortar & bark grain)
        vec3 detail = clamp(col - avgCross, vec3(-0.22), vec3(0.22));
        col = max(col + detail * uSharpenStrength, vec3(0.0));
      }

      // Authentic celluloid warm halation bleed strictly around intense HDR flames, flares & lanterns
      if (uHalationStrength > 0.005) {
        vec2 hr = texelStep * 4.5;
        vec3 hSum =
          halationTap(vUv + vec2( hr.x,  hr.y)) +
          halationTap(vUv + vec2(-hr.x,  hr.y)) +
          halationTap(vUv + vec2( hr.x, -hr.y)) +
          halationTap(vUv + vec2(-hr.x, -hr.y));
        col += (hSum * 0.25) * vec3(1.0, 0.34, 0.14) * uHalationStrength;
      }

      // Delicate filmic split-toning in linear HDR: cool slate-blue shadows, warm amber highlights
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float shadowMask = 1.0 - smoothstep(0.02, 0.28, lum);
      float highlightMask = smoothstep(0.55, 1.85, lum);
      col *= mix(vec3(1.0), vec3(0.95, 0.985, 1.06), shadowMask * 0.35);
      col *= mix(vec3(1.0), vec3(1.045, 1.01, 0.96), highlightMask * 0.26);

      // Subtle atmospheric lift during lightning strikes (never blows out highlights)
      col += vec3(0.012, 0.018, 0.032) * clamp(uLightningLift, 0.0, 1.0);

      // Soft optical lens vignette framing the forest horizon without darkening gameplay readability
      vec2 centered = vUv - 0.5;
      float distSq = dot(centered * vec2(1.08, 0.96), centered * vec2(1.08, 0.96));
      float vig = 1.0 - smoothstep(0.18, 0.76, distSq) * uVignetteStrength;
      col *= vig;

      // Ultra-fine animated analog grain (stronger subtly in deep shadows, near-zero on bright sky)
      float g = filmHash(gl_FragCoord.xy + fract(uTime * 13.37) * 197.0) - 0.5;
      float gMask = mix(1.0, 0.35, smoothstep(0.08, 0.65, lum));
      col += g * uGrainStrength * gMask * (0.04 + lum * 0.14);

      gl_FragColor = vec4(max(col, vec3(0.0)), texel.a);
      #ifdef LINEAR_TONE_MAPPING
        gl_FragColor.rgb = LinearToneMapping(gl_FragColor.rgb);
      #elif defined(REINHARD_TONE_MAPPING)
        gl_FragColor.rgb = ReinhardToneMapping(gl_FragColor.rgb);
      #elif defined(CINEON_TONE_MAPPING)
        gl_FragColor.rgb = CineonToneMapping(gl_FragColor.rgb);
      #elif defined(ACES_FILMIC_TONE_MAPPING)
        gl_FragColor.rgb = ACESFilmicToneMapping(gl_FragColor.rgb);
      #elif defined(AGX_TONE_MAPPING)
        gl_FragColor.rgb = AgXToneMapping(gl_FragColor.rgb);
      #elif defined(NEUTRAL_TONE_MAPPING)
        gl_FragColor.rgb = NeutralToneMapping(gl_FragColor.rgb);
      #elif defined(CUSTOM_TONE_MAPPING)
        gl_FragColor.rgb = CustomToneMapping(gl_FragColor.rgb);
      #endif
      #ifdef SRGB_TRANSFER
        gl_FragColor = sRGBTransferOETF(gl_FragColor);
      #endif
    }
  `,
};

export class UmbraPostPipeline {
  public readonly composer: EffectComposer;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly renderTarget: THREE.WebGLRenderTarget;
  private readonly depthTex1: THREE.DepthTexture;
  private readonly depthTex2: THREE.DepthTexture;
  private readonly gtaoPass: OpaqueOnlyGTAOPass;
  private readonly fogPass: VolumetricFogPass;
  private readonly bloomPass: UnrealBloomPass;
  private readonly finishPass: ShaderPass;
  private _highQuality: boolean;
  private _outputColorSpace: string | null = null;
  private _toneMapping: THREE.ToneMapping | null = null;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    width: number,
    height: number,
    highQuality: boolean,
    groundHeightAt: (x: number, z: number) => number
  ) {
    this.renderer = renderer;
    this._highQuality = highQuality;
    const w = Math.max(2, width);
    const h = Math.max(2, height);
    const pr = renderer.getPixelRatio();
    const pw = Math.max(2, Math.floor(w * pr));
    const ph = Math.max(2, Math.floor(h * pr));

    // Separate 1:1 full-resolution DepthTextures on both ping-pong targets -> zero feedback loops!
    this.depthTex1 = new THREE.DepthTexture(pw, ph, THREE.UnsignedIntType);
    this.depthTex1.format = THREE.DepthFormat;
    this.depthTex1.minFilter = THREE.NearestFilter;
    this.depthTex1.magFilter = THREE.NearestFilter;

    // Perceptual FXAA-lite in finishPass smooths edges without HalfFloat MSAA or 3-pass SMAA overhead
    this.renderTarget = new THREE.WebGLRenderTarget(pw, ph, {
      type: THREE.HalfFloatType,
      samples: 0,
      depthTexture: this.depthTex1,
    });

    this.composer = new EffectComposer(renderer, this.renderTarget);
    // Ensure renderTarget2 owns its own independent DepthTexture (never shared with renderTarget1!)
    this.depthTex2 = new THREE.DepthTexture(pw, ph, THREE.UnsignedIntType);
    this.depthTex2.format = THREE.DepthFormat;
    this.depthTex2.minFilter = THREE.NearestFilter;
    this.depthTex2.magFilter = THREE.NearestFilter;
    this.composer.renderTarget2.depthTexture = this.depthTex2;
    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);

    const renderPass = new RenderPass(scene, camera);
    this.composer.addPass(renderPass);

    // Full-resolution 1:1 depth-aware raymarched volumetric valley fog (reads RenderPass readBuffer.depthTexture,
    // writes to separate writeBuffer -> zero WebGL feedback loops & zero billboard cuts on pillars/fences/walls!)
    this.fogPass = new VolumetricFogPass(groundHeightAt, highQuality);
    this.composer.addPass(this.fogPass);

    // Subtle opaque-only contact ambient occlusion grounding trunks, boulders, gate plinths, bridges & boots
    const aoScale = highQuality ? 0.42 : 0.35;
    const aoW = Math.max(2, Math.floor(w * aoScale));
    const aoH = Math.max(2, Math.floor(h * aoScale));
    this.gtaoPass = new OpaqueOnlyGTAOPass(scene, camera, aoW, aoH);
    this.gtaoPass.output = GTAOPass.OUTPUT.Default;
    this.gtaoPass.blendIntensity = highQuality ? 0.66 : 0.52;
    this.gtaoPass.updateGtaoMaterial({
      radius: 0.62,
      distanceExponent: 1.5,
      thickness: 1.2,
      scale: 1.0,
      samples: highQuality ? 8 : 6,
      distanceFallOff: 1.0,
    });
    this.gtaoPass.updatePdMaterial({
      lumaPhi: 10.0,
      depthPhi: 2.0,
      normalPhi: 3.0,
      radius: 4.0,
      radiusExponent: 1.0,
      rings: 1.0,
      samples: highQuality ? 6 : 4,
    });
    this.composer.addPass(this.gtaoPass);

    // Selective bloom disabled to eliminate glare flares/starbursts on wet puddles, lanterns & metallic reflections
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(Math.max(2, Math.floor(w * 0.33)), Math.max(2, Math.floor(h * 0.33))),
      0.0,
      0.48,
      4.0
    );
    this.bloomPass.enabled = false;
    this.composer.addPass(this.bloomPass);

    const finishMat = new THREE.RawShaderMaterial({
      name: CinematicFinishShader.name,
      uniforms: THREE.UniformsUtils.clone(CinematicFinishShader.uniforms),
      vertexShader: CinematicFinishShader.vertexShader,
      fragmentShader: CinematicFinishShader.fragmentShader,
    });
    this.finishPass = new ShaderPass(finishMat);
    this.finishPass.uniforms.uResolution.value.set(Math.max(2, Math.floor(w * pr)), Math.max(2, Math.floor(h * pr)));
    this.finishPass.uniforms.uSharpenStrength.value = highQuality ? 0.12 : 0.06;
    this.syncFinishOutputDefines();
    this.composer.addPass(this.finishPass);
  }

  private syncFinishOutputDefines(): void {
    const mat = this.finishPass.material as THREE.ShaderMaterial;
    this.finishPass.uniforms.toneMappingExposure.value = this.renderer.toneMappingExposure;
    if (this._outputColorSpace === this.renderer.outputColorSpace && this._toneMapping === this.renderer.toneMapping) {
      return;
    }
    this._outputColorSpace = this.renderer.outputColorSpace;
    this._toneMapping = this.renderer.toneMapping;
    const defines: Record<string, string> = {};
    if (THREE.ColorManagement.getTransfer(this.renderer.outputColorSpace as THREE.ColorSpace) === THREE.SRGBTransfer) {
      defines.SRGB_TRANSFER = '';
    }
    if (this._toneMapping === THREE.LinearToneMapping) defines.LINEAR_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.ReinhardToneMapping) defines.REINHARD_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.CineonToneMapping) defines.CINEON_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.ACESFilmicToneMapping) defines.ACES_FILMIC_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.AgXToneMapping) defines.AGX_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.NeutralToneMapping) defines.NEUTRAL_TONE_MAPPING = '';
    else if (this._toneMapping === THREE.CustomToneMapping) defines.CUSTOM_TONE_MAPPING = '';
    mat.defines = defines;
    mat.needsUpdate = true;
  }

  public invalidateAOCache(): void {
    this.gtaoPass.invalidateCache();
  }

  public update(time: number, lightningFlash: number): void {
    this.finishPass.uniforms.uTime.value = time;
    this.finishPass.uniforms.uLightningLift.value = lightningFlash;
  }

  public updateFog(params: VolumetricFogUpdateParams): void {
    this.fogPass.update(params);
  }

  public setSize(width: number, height: number, pixelRatio: number): void {
    const w = Math.max(2, width);
    const h = Math.max(2, height);
    const pw = Math.max(2, Math.floor(w * pixelRatio));
    const ph = Math.max(2, Math.floor(h * pixelRatio));
    const aoScale = this._highQuality ? 0.42 : 0.35;
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(w, h);
    this.gtaoPass.setSize(Math.max(2, Math.floor(w * aoScale)), Math.max(2, Math.floor(h * aoScale)));
    const bloomW = Math.max(2, Math.floor(w * 0.33));
    const bloomH = Math.max(2, Math.floor(h * 0.33));
    this.bloomPass.resolution.set(bloomW, bloomH);
    this.bloomPass.setSize(bloomW, bloomH);
    this.finishPass.uniforms.uResolution.value.set(pw, ph);
  }

  public setQuality(highQuality: boolean): void {
    this._highQuality = highQuality;
    this.bloomPass.strength = 0.0;
    this.bloomPass.enabled = false;
    this.fogPass.setQuality(highQuality);
    this.gtaoPass.blendIntensity = highQuality ? 0.66 : 0.52;
    this.gtaoPass.updateGtaoMaterial({ samples: highQuality ? 8 : 6 });
    this.gtaoPass.updatePdMaterial({ rings: 1.0, samples: highQuality ? 6 : 4 });
    this.finishPass.uniforms.uSharpenStrength.value = highQuality ? 0.12 : 0.06;
    this.finishPass.uniforms.uHalationStrength.value = 0.0;
  }

  public render(): void {
    this.syncFinishOutputDefines();
    this.composer.render();
  }

  public dispose(): void {
    // Stock GTAOPass.dispose() omits gtaoMaterial & blendMaterial in r187
    this.gtaoPass.gtaoMaterial?.dispose();
    this.gtaoPass.blendMaterial?.dispose();
    this.gtaoPass.dispose();
    this.fogPass.dispose();
    this.bloomPass.dispose();
    this.finishPass.material.dispose();
    this.depthTex1.dispose();
    this.depthTex2.dispose();
    this.renderTarget.dispose();
    this.composer.dispose();
  }
}
