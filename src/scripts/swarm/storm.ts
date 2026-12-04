/* ————————————————————————————————————————————————
   THE EYE OF THE STORM — the hero's 3D plate.

   A tempest of code-writing agent bots (three.js, InstancedMesh)
   turning around the portrait, which sits in the calm eye as a
   round medallion with an engraved instrument frame. The vellum
   sheet itself stays a 2D canvas behind the WebGL layer
   (paper.ts); the renderer is transparent, so the storm is
   drawn ON the sheet, in its own pens.

   The stack below (the river, the cover spread, the tail) is
   never touched: the animation lives and dies inside the hero
   block, pauses offscreen and on hidden tabs, and disposes on
   pagehide. Reduced motion gets one finished still, no loop.

   Bots: small engraved automatons — rounded terminal bodies,
   antenna, two stylus arms, a screen face showing a code glyph —
   rendered as three instanced meshes sharing one matrix buffer
   (ink hull, paper body, screen). They WRITE: every bot trails
   real code tokens (atlas.ts) that spiral along the storm and
   dry away. The Leonardo frame — armillary hairlines, the
   storm's axis, a horizon — turns slowly around the eye.
—————————————————————————————————————————————— */

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { PAPERS, drawPaper, type PaperPal } from './paper';
import { makeNoise } from './noise';
import {
  buildCodeAtlas, buildScreenAtlas, pickToken,
  CODE_COLS, CODE_ROWS, SCREEN_COLS,
} from './atlas';

const TAU = Math.PI * 2;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (t: number) => t * t * (3 - 2 * t);

/* ————— the storm's own geometry (world units; the eye is the origin) ————— */

const EYE_TOP = 2.2;       // the eyewall's crest above the disk
const EYE_BOT = -1.6;      // the disk's underside
const EYE_BAND_R = 2.0;    // tightest orbit, at the avatar's own band
const CORE_R = 2.75;       // the calm eye: no bot crosses into the medallion
const BUILD_MS = 4.2;      // seconds the storm takes to organise
/** Seen from above, a hurricane: bots live on a flat spiral disk from
    the eyewall out to OUTER_R, densest near the wall. */
const EYE_R = 2.95;
const OUTER_R = 9.6;

/** The funnel: tight at the eye's band, wide at the lip, less wide below. */
function funnelR(y: number): number {
  const up = y - 0.9, dn = -y - 0.9;
  return (
    EYE_BAND_R +
    1.06 * Math.pow(up > 0 ? up : 0, 1.22) +
    0.58 * Math.pow(dn > 0 ? dn : 0, 1.15)
  );
}

/* A lookup for the hot path: two pow() per bot per frame is real
   money at 1900 bots, and a millimetre of funnel buys nothing. */
const FUNNEL_N = 512;
const FUNNEL_Y0 = EYE_BOT - 0.8;
const FUNNEL_DY = (EYE_TOP + 1.0 - FUNNEL_Y0) / (FUNNEL_N - 1);
const FUNNEL = new Float32Array(FUNNEL_N);
for (let i = 0; i < FUNNEL_N; i++) FUNNEL[i] = funnelR(FUNNEL_Y0 + i * FUNNEL_DY);

function funnelFast(y: number): number {
  const f = (y - FUNNEL_Y0) / FUNNEL_DY;
  if (f <= 0) return FUNNEL[0];
  if (f >= FUNNEL_N - 1) return FUNNEL[FUNNEL_N - 1];
  const i = f | 0;
  return FUNNEL[i] + (FUNNEL[i + 1] - FUNNEL[i]) * (f - i);
}

/* ————— 3D palettes: light is the sheet by daylight, dark by candlelight ————— */

interface Pal3 {
  fog: number;
  body: number;       // paper faces of the bots
  hull: number;       // the ink hairline edges
  ring: number;       // armillary / construction ink
  ambient: number; ambientI: number;
  sun: number; sunI: number;
  avatarPaper: THREE.Vector3; // duotone ends (raw sRGB)
  avatarInk: THREE.Vector3;
  dot: number; dotRim: number;
  bolt: number;
  label: string;
  flash: string;
}

const PALS: Record<'light' | 'dark', Pal3> = {
  light: {
    fog: 0xf4ecdb,
    body: 0xf7f1e2,
    hull: 0x2b2318,
    ring: 0x2b2318,
    ambient: 0xfff3dd, ambientI: 0.95,
    sun: 0xfff0d6, sunI: 1.35,
    avatarPaper: new THREE.Vector3(0.957, 0.937, 0.867), // #f4efdb
    avatarInk: new THREE.Vector3(0.145, 0.11, 0.07),     // #251c12
    dot: 0x2f8f4e, dotRim: 0xf2ead7,
    bolt: 0x9c3d2b,
    label: '#2b2318',
    flash: 'rgba(255,246,222,0.5)',
  },
  dark: {
    fog: 0x241c11,
    body: 0xcfc2a6,      // pale bone bots
    hull: 0x14100a,
    ring: 0xd8cdb2,
    ambient: 0xcaa47c, ambientI: 0.62,
    sun: 0xffd9a6, sunI: 1.05,
    // by candlelight the portrait keeps its own light and shade (never a
    // negative): highlights warm bone, shadows deep umber
    avatarPaper: new THREE.Vector3(0.86, 0.79, 0.66),
    avatarInk: new THREE.Vector3(0.09, 0.065, 0.04),
    dot: 0x63c184, dotRim: 0x241b0e,
    bolt: 0xd99a76,
    label: '#d8cdb2',
    flash: 'rgba(255,232,196,0.5)',
  },
};

/* ————— the engine ————— */

export class Storm {
  private el: HTMLElement;
  private groundC!: HTMLCanvasElement;
  private stormC!: HTMLCanvasElement;
  private medalEl!: HTMLElement;
  private flashEl!: HTMLElement;
  private agentsEl?: HTMLElement;
  private phaseEl?: HTMLElement;
  private linesEl?: HTMLElement;
  private figEl?: HTMLElement;
  private metricsEl?: HTMLElement;
  private coordsEl?: HTMLElement;
  private copyEl!: HTMLElement;
  private marginaliaEl!: HTMLElement;

  private reduced: boolean;
  private theme: 'light' | 'dark' =
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  private pal: PaperPal = PAPERS[this.theme];
  private pal3: Pal3 = PALS[this.theme];

  /* sizing */
  private w = 0; private h = 0; private W = 0; private H = 0;
  private dpr = 1;
  private narrow = false;      // mobile-ish composition
  private heroDocTop = 0;
  private pxPerWorld = 80;
  private excl = { x: 0, y: 0, w: 0, h: 0, on: false };

  /* three */
  private renderer!: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera!: THREE.PerspectiveCamera;
  private sun!: THREE.DirectionalLight;
  private amb!: THREE.AmbientLight;

  private botsMesh?: THREE.InstancedMesh;
  private hullMesh?: THREE.InstancedMesh;
  private screenMesh?: THREE.InstancedMesh;
  private glyphMesh?: THREE.InstancedMesh;
  private glyphTex?: THREE.CanvasTexture;
  private screenTex?: THREE.CanvasTexture;
  private bodyUniforms = { uPaper: { value: new THREE.Color() } };
  private screenUniforms = { uPaper: { value: new THREE.Color() } };

  private avatarRoot = new THREE.Group();
  private medal = new THREE.Group();
  private labelMesh?: THREE.Mesh;
  private labelTex?: THREE.CanvasTexture;
  private labelCanvas?: HTMLCanvasElement;
  private swarmMesh?: THREE.Mesh;
  private swarmTex?: THREE.CanvasTexture;
  private swarmCanvas?: HTMLCanvasElement;
  private dotMesh?: THREE.Mesh;
  private armillary: { group: THREE.Group; rate: number; tilt: number; k: number }[] = [];
  private construction = new THREE.Group();
  private boltLine?: THREE.Line;
  private boltMat?: THREE.LineBasicMaterial;
  private ringMats: THREE.LineBasicMaterial[] = [];
  private avatarMat?: THREE.ShaderMaterial;
  private avatarReady = false;
  private avatarFailed = false;
  private dotRimMesh?: THREE.Mesh;
  private liveEase = 0;
  private live = false;

  /* bots (typed state) */
  private n = 0;
  private th!: Float32Array; private r!: Float32Array; private y!: Float32Array;
  private vr!: Float32Array; private vy!: Float32Array;
  private homeY!: Float32Array; private homeR!: Float32Array; private phase0!: Float32Array;
  private emitAt!: Float32Array; private sizeV!: Float32Array;
  private pen!: Uint8Array; private scrim!: Float32Array;
  private screenGlyph!: Float32Array;

  /* glyphs (ring buffer) */
  private M = 0; private gHead = 0; private gLive = 0;
  private gTh!: Float32Array; private gR!: Float32Array; private gY!: Float32Array;
  private gAge!: Float32Array; private gLife!: Float32Array; private gScale!: Float32Array;
  private gGlyph!: Float32Array; private gFade!: Float32Array; private gPh!: Float32Array;

  /* interaction */
  private ptrX = -1; private ptrY = -1; private ptrNdc = new THREE.Vector2(-2, -2);
  private ptrSeen = false; private ptrIn = false;
  private yawE = 0; private pitchE = 0;
  private gust = new THREE.Vector3(0, 999, 0); private gustOn = false;
  /** The storm's own plane, tilted and slowly precessing, so its near
      edge sometimes sweeps up close past the camera. */
  private stormRoot = new THREE.Group();
  private rootInv = new THREE.Matrix4();
  private camLocal = new THREE.Matrix4();
  private gustLocal = new THREE.Vector3();
  private medalCx = 0; private medalCy = 0; private medalPx = 0;
  /* separation (bots keep their distance) */
  private sx!: Float32Array; private sy!: Float32Array; private sz!: Float32Array;
  private cellHead!: Int32Array; private cellNext!: Int32Array;
  /* near orbits: a few bots ride their own large inclined circle around
     the eye, a circle that passes just in front of the lens once a lap */
  private orbOn!: Uint8Array; private orbU!: Float32Array; private orbV!: Float32Array;
  private orbR!: Float32Array; private orbPh!: Float32Array; private orbW!: Float32Array;
  private orbReady = false;
  private ray = new THREE.Raycaster();
  private gustPlane = new THREE.Plane();
  private viewProj = new THREE.Matrix4();
  private viewInv = new THREE.Matrix4();
  private tmpDir = new THREE.Vector3();
  private tmpHit = new THREE.Vector3();

  /* clocks / phases */
  private simT = 0;
  private raf = 0; private running = false;
  private visible = true;
  private surgeT0 = -99; private surgeScheduled = false;
  private boltT0 = -99; private nextBolt = 5.5;
  private flashEnv = 0;
  private lines = 0;
  private windSum = 0;
  private jsMs = 0; private renderMs = 0; private fps = 0; private frames = 0; private fpsT = 0;

  private noise = makeNoise(11);
  private io?: IntersectionObserver; private mo?: MutationObserver; private ro?: ResizeObserver;
  private disposed = false;
  private lastCoordWrite = 0;
  private resizeTimer = 0;

  constructor(el: HTMLElement) {
    this.el = el;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
    this.groundC = q<HTMLCanvasElement>('.hero-ground');
    this.stormC = q<HTMLCanvasElement>('.hero-storm');
    this.medalEl = q('.hero-medal');
    this.flashEl = q('.hero-flash');
    this.agentsEl = q('[data-hero-agents]');
    this.phaseEl = q('[data-hero-phase]');
    this.linesEl = q('[data-hero-lines]');
    this.figEl = q('[data-hero-fig]');
    this.metricsEl = q('[data-hero-metrics]');
    this.coordsEl = q('[data-hero-coords]');
    this.marginaliaEl = q('.hero-marginalia');
    this.copyEl = q('.hero-copy');

    // A handhold for verifying the plate from the console.
    (window as unknown as Record<string, unknown>).__heroStorm = this;

    this.grade();
    try {
      this.measure();
      this.spawn();
      this.buildScene();
      this.buildPaper();
    } catch (err) {
      // No WebGL: the vellum, the HTML medallion and the copy stay as
      // the plate — the page never breaks on a missing context.
      console.info('[hero] no WebGL, keeping the still sheet', err);
      this.renderer = undefined as unknown as THREE.WebGLRenderer;
      return;
    }
    this.wire();

    if (this.reduced) {
      if (this.phaseEl) this.phaseEl.textContent = 'storm: still · reduced motion';
      if (this.agentsEl) this.agentsEl.textContent = `agents: ${this.n}`;
      this.still();
    } else {
      this.start();
    }
  }

  /* ————— device grade: how many agents, how big a trail budget ————— */

  private grade() {
    const lowCore = (navigator.hardwareConcurrency || 8) <= 4;
    this.narrow = window.innerWidth < 760 || matchMedia('(pointer: coarse)').matches;
    this.n = this.narrow || lowCore ? 700 : 1400;
    this.M = this.narrow || lowCore ? 4000 : 8000;
  }

  /* ————— sizing ————— */

  private measure() {
    const rect = this.el.getBoundingClientRect();
    this.w = rect.width; this.h = rect.height;
    this.narrow = this.w < 760;
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    if (this.w * this.dpr > 2800) this.dpr = 2800 / this.w;
    this.W = Math.round(this.w * this.dpr);
    this.H = Math.round(this.h * this.dpr);
    this.heroDocTop = rect.top + window.scrollY;
    this.groundC.width = this.W;
    this.groundC.height = this.H;

    if (this.renderer) {
      this.renderer.setPixelRatio(this.dpr);
      this.renderer.setSize(this.w, this.h, false);
    }
    this.layoutCamera();
    this.measureExcl();
    this.placeMedal();
  }

  private layoutCamera() {
    this.orbReady = false;
    if (!this.camera) return;
    const fov = this.narrow ? 46 : 42;
    const R0 = this.narrow ? 21 : 17.5;
    this.camera.fov = fov;
    this.camera.aspect = this.w / Math.max(1, this.h);
    this.camera.updateProjectionMatrix();
    const halfW = Math.tan((fov / 2) * (Math.PI / 180)) * R0 * this.camera.aspect;
    // Desktop: the eye sits right of centre (~57%), above the fold, with
    // the copy clear at bottom-left. Mobile: the eye rides high, copy below.
    const lx = this.narrow ? 0 : -clamp(halfW * 0.17, 0.8, 2.2);
    // looking down into the eye; on a phone, aim below it so the eye
    // rides in the top half above the copy
    const lz = this.narrow ? 4.2 : 0.6;
    this.lookAt = new THREE.Vector3(lx, 0, lz);
    this.R0 = R0;
    this.baseEl = this.narrow ? 1.0 : 0.88;
    // the ink wash starts just past the eye, never on it
    if (this.scene.fog) {
      this.scene.fog.near = R0 + 0.5;
      this.scene.fog.far = R0 + 17;
    }
    // pose the camera NOW, so the medallion's screen position and
    // scale (projected right below) are true even before the first
    // RAF tick — a slow first frame must not move the eye
    this.updateCamera(0, 0);
    // world→pixel at the eye, for the medallion's on-screen size
    this.camera.updateMatrixWorld();
    const a = new THREE.Vector3(0, 0, 0).project(this.camera);
    const b = new THREE.Vector3(1, 0, 0).project(this.camera);
    this.pxPerWorld = Math.max(4, Math.hypot((b.x - a.x) * this.w, (b.y - a.y) * this.h) * 0.5);

    const targetPx = clamp(this.h * (this.narrow ? 0.15 : 0.175), 92, 170);
    const s = targetPx / (2 * this.pxPerWorld);
    this.medal.scale.setScalar(s);
    if (this.labelMesh) {
      const lw = Math.min(230, this.w * 0.42) / this.pxPerWorld;
      const lh = lw * (72 / 560);
      this.labelMesh.scale.set(lw, lh, 1);
      this.labelMesh.position.set(0, -(s + lh * 0.7), 0.22);
    }
    if (this.swarmMesh) {
      const lw = Math.min(106, this.w * 0.22) / this.pxPerWorld;
      const lh = lw * (56 / 240);
      this.swarmMesh.scale.set(lw, lh, 1);
      this.swarmMesh.position.set(0, s + lh * 1.1 + 0.16, 0.22);
    }
  }
  private lookAt = new THREE.Vector3(0, 0.12, 0);
  private R0 = 13.6;
  private baseEl = 0.26;

  /** The copy block is a quiet zone: anything drawn behind it washes out. */
  private measureExcl() {
    const hr = this.el.getBoundingClientRect();
    const cr = this.copyEl.getBoundingClientRect();
    const pad = 42;
    this.excl = {
      x: cr.left - hr.left - pad, y: cr.top - hr.top - pad,
      w: cr.width + pad * 2, h: cr.height + pad * 2,
      on: true,
    };
  }

  /** The HTML medallion sits exactly where the 3D one will appear. */
  private placeMedal() {
    if (!this.camera) return;
    this.camera.updateMatrixWorld();
    const p = new THREE.Vector3(0, 0, 0).project(this.camera);
    const x = (p.x * 0.5 + 0.5) * this.w;
    const y = (0.5 - p.y * 0.5) * this.h;
    this.medalEl.style.left = `${x.toFixed(1)}px`;
    this.medalEl.style.top = `${y.toFixed(1)}px`;
  }

  private buildPaper() {
    const ctx = this.groundC.getContext('2d')!;
    drawPaper(ctx, this.W, this.H, this.pal);
  }

  /* ————— spawn the swarm ————— */

  private spawn() {
    const n = this.n;
    this.th = new Float32Array(n); this.r = new Float32Array(n);
    this.y = new Float32Array(n); this.vr = new Float32Array(n);
    this.vy = new Float32Array(n); this.homeY = new Float32Array(n); this.homeR = new Float32Array(n);
    this.orbOn = new Uint8Array(n); this.orbU = new Float32Array(n * 3);
    this.orbV = new Float32Array(n * 3); this.orbR = new Float32Array(n);
    this.orbPh = new Float32Array(n); this.orbW = new Float32Array(n);
    // about one bot in forty keeps a near orbit
    const nOrb = Math.max(6, Math.round(n * 0.018));
    for (let k = 0; k < nOrb; k++) this.orbOn[(k * 40 + 7) % n] = 1;
    this.orbReady = false;
    this.phase0 = new Float32Array(n); this.emitAt = new Float32Array(n);
    this.sizeV = new Float32Array(n); this.pen = new Uint8Array(n);
    this.scrim = new Float32Array(n); this.screenGlyph = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.th[i] = Math.random() * TAU;
      // home heights: most of the flock crowds the eye's own band, a
      // quarter rides the wide lip, the rest sweep the floor — so the
      // top of the storm stays a swirl with air in it, not a wall
      // a disk: densest at the eyewall, thinning toward the rim; the
      // wall itself towers a little, the outer bands lie flat
      const hr = Math.random() < 0.12
        ? OUTER_R + Math.random() * 5.5
        : EYE_R + 0.25 + Math.pow(Math.random(), 1.7) * (OUTER_R - EYE_R);
      const wall = Math.exp(-Math.pow((hr - EYE_R) / 1.6, 2));
      const yy = (Math.random() - 0.5) * (0.5 + 2.6 * wall) + 0.5 * wall;
      this.homeR[i] = hr;
      this.y[i] = yy; this.homeY[i] = yy;
      this.r[i] = hr * (1.25 + Math.random() * 0.35);
      this.phase0[i] = Math.random();
      this.emitAt[i] = Math.random() * 0.6;
      this.sizeV[i] = 0.72 + Math.random() * 0.42;
      this.pen[i] = Math.random() < 0.15 ? 1 : 0;
      this.screenGlyph[i] = (Math.random() * 6) | 0;
    }
    // glyphs
    const M = this.M;
    this.gTh = new Float32Array(M); this.gR = new Float32Array(M);
    this.gY = new Float32Array(M); this.gAge = new Float32Array(M);
    this.gLife = new Float32Array(M); this.gScale = new Float32Array(M);
    this.gGlyph = new Float32Array(M); this.gFade = new Float32Array(M);
    this.gPh = new Float32Array(M);
  }

  /* ————— the scene ————— */

  private buildScene() {
    // ?hero-debug-gl=1: keep the drawing buffer so verification can
    // readPixels (a debug flag on purpose — it costs a little speed)
    const debugGL = new URLSearchParams(location.search).has('hero-debug-gl');
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.stormC,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: debugGL,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setSize(this.w, this.h, false);

    this.scene.fog = new THREE.Fog(this.pal3.fog, 13.2, 30);

    this.camera = new THREE.PerspectiveCamera(42, this.w / Math.max(1, this.h), 0.1, 70);
    this.updateCamera(0, 0);
    this.layoutCamera();

    this.amb = new THREE.AmbientLight(this.pal3.ambient, this.pal3.ambientI);
    this.sun = new THREE.DirectionalLight(this.pal3.sun, this.pal3.sunI);
    this.sun.position.set(3.5, 7, 9);
    this.scene.add(this.amb, this.sun);

    this.flashEl.style.background =
      `radial-gradient(60% 50% at 50% 42%, ${this.pal3.flash}, transparent 78%)`;

    this.buildBots();
    this.buildGlyphs();
    this.buildAvatar();
    this.buildArmillary();
    this.buildConstruction();
    this.buildBolt();
    // scene exists: place the eye, size the medallion, aim the wash
    this.layoutCamera();
    this.placeMedal();
  }

  /** The automatons: one merged body geometry, three instanced meshes
      (ink hull, paper body, screen face) sharing one matrix buffer. */
  private buildBots() {
    // RoundedBoxGeometry is non-indexed, the primitives are indexed:
    // flatten them all so mergeGeometries accepts them.
    const flat = (g: THREE.BufferGeometry) => (g.index ? g.toNonIndexed() : g);
    const body = flat(new RoundedBoxGeometry(0.36, 0.27, 0.24, 2, 0.05));
    const antenna = flat(new THREE.CylinderGeometry(0.011, 0.011, 0.13, 6));
    antenna.translate(0, 0.20, 0);
    const tip = flat(new THREE.SphereGeometry(0.028, 8, 6));
    tip.translate(0, 0.27, 0);
    const armL = flat(new THREE.BoxGeometry(0.155, 0.02, 0.02));
    armL.rotateY(-0.55); armL.rotateX(0.38); armL.translate(-0.19, -0.04, 0.05);
    const armR = flat(new THREE.BoxGeometry(0.155, 0.02, 0.02));
    armR.rotateY(0.55); armR.rotateX(0.38); armR.translate(0.19, -0.04, 0.05);
    const geom = mergeGeometries([body, antenna, tip, armL, armR])!;
    // small instruments in a big storm, not toys
    geom.scale(0.72, 0.72, 0.72);

    const paper = new THREE.Color(this.pal3.fog);
    this.bodyUniforms.uPaper.value.copy(paper);

    // the paper body — matte lambert, washed toward vellum behind the copy
    const bodyMat = new THREE.MeshLambertMaterial({ color: this.pal3.body });
    bodyMat.onBeforeCompile = (shader) => {
      shader.uniforms.uPaper = this.bodyUniforms.uPaper;
      shader.vertexShader =
        'attribute float aScrim;\nvarying float vScrim;\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n\tvScrim = aScrim;',
        );
      shader.fragmentShader =
        'varying float vScrim;\nuniform vec3 uPaper;\n' +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n\tdiffuseColor.rgb = mix(diffuseColor.rgb, uPaper, vScrim * 0.86);',
        );
    };

    // the ink hull: same geometry inflated, back faces only — an
    // engraved silhouette around every automaton
    const hullGeom = geom.clone().scale(1.08, 1.13, 1.08);
    const hullMat = new THREE.MeshBasicMaterial({
      color: this.pal3.hull, side: THREE.BackSide, fog: true,
    });

    // the screen face: a little plate with a code glyph, sampling the
    // screen atlas with a per-instance UV offset
    this.screenTex = new THREE.CanvasTexture(buildScreenAtlas(this.pal).canvas);
    this.screenTex.colorSpace = THREE.SRGBColorSpace;
    this.screenTex.anisotropy = 4;
    this.screenUniforms.uPaper.value.copy(paper);
    const screenMat = new THREE.MeshBasicMaterial({
      map: this.screenTex, alphaTest: 0.05, fog: true,
    });
    screenMat.onBeforeCompile = (shader) => {
      shader.uniforms.uPaper = this.screenUniforms.uPaper;
      shader.uniforms.uCols = { value: SCREEN_COLS };
      shader.uniforms.uRows = { value: 1 };
      shader.vertexShader =
        'attribute float aScrim;\nattribute float aGlyph;\n' +
        'varying float vScrim;\nuniform float uCols;\nuniform float uRows;\n' +
        shader.vertexShader
          .replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\n\tvScrim = aScrim;',
          )
          .replace(
            '#include <uv_vertex>',
            '#include <uv_vertex>\n' +
            '\tvMapUv = (vMapUv + vec2(mod(aGlyph, uCols), floor(aGlyph / uCols))) / vec2(uCols, uRows);',
          );
      shader.fragmentShader =
        'varying float vScrim;\nuniform vec3 uPaper;\n' +
        shader.fragmentShader.replace(
          '#include <map_fragment>',
          '#include <map_fragment>\n' +
          '\tdiffuseColor.rgb = mix(diffuseColor.rgb, uPaper, vScrim);\n' +
          '\tdiffuseColor.a *= (1.0 - vScrim);',
        );
    };

    const screenGeom = new THREE.PlaneGeometry(0.25, 0.17);
    screenGeom.translate(0, 0.005, 0.124);

    const n = this.n;
    this.botsMesh = new THREE.InstancedMesh(geom, bodyMat, n);
    this.hullMesh = new THREE.InstancedMesh(hullGeom, hullMat, n);
    this.screenMesh = new THREE.InstancedMesh(screenGeom, screenMat, n);

    // one matrix buffer for all three, one wash buffer for body+screen
    const matrices = new Float32Array(n * 16);
    for (let i = 0; i < n * 16; i += 16) matrices[i + 15] = 1;
    const mAttr = new THREE.InstancedBufferAttribute(matrices, 16);
    mAttr.setUsage(THREE.DynamicDrawUsage);
    this.botsMesh.instanceMatrix = mAttr;
    this.hullMesh.instanceMatrix = mAttr;
    this.screenMesh.instanceMatrix = mAttr;

    const scrimAttr = new THREE.InstancedBufferAttribute(this.scrim, 1);
    scrimAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('aScrim', scrimAttr);
    screenGeom.setAttribute('aScrim', new THREE.InstancedBufferAttribute(this.scrim, 1));
    screenGeom.setAttribute(
      'aGlyph', new THREE.InstancedBufferAttribute(this.screenGlyph, 1),
    );

    // per-bot tint: mostly paper, some sanguine (instanceColor)
    const tints = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      if (this.pen[i]) {
        tints[i * 3] = 0.86; tints[i * 3 + 1] = 0.42; tints[i * 3 + 2] = 0.33;
      } else {
        const k = 0.94 + Math.random() * 0.06;
        tints[i * 3] = k; tints[i * 3 + 1] = k; tints[i * 3 + 2] = k * 0.985;
      }
    }
    this.botsMesh.instanceColor = new THREE.InstancedBufferAttribute(tints, 3);
    // screens of sanguine bots show the glyph in chalk-red too
    const stints = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      if (this.pen[i]) { stints[i * 3] = 1.75; stints[i * 3 + 1] = 0.55; stints[i * 3 + 2] = 0.42; }
      else { stints[i * 3] = stints[i * 3 + 1] = stints[i * 3 + 2] = 1; }
    }
    this.screenMesh.instanceColor = new THREE.InstancedBufferAttribute(stints, 3);

    if (!this.stormRoot.parent) this.scene.add(this.stormRoot);
    for (const m of [this.botsMesh, this.hullMesh, this.screenMesh]) {
      m.frustumCulled = false;
      this.stormRoot.add(m);
    }
  }

  /** The written code: a fixed ring of billboarded token quads. */
  private buildGlyphs() {
    this.glyphTex = new THREE.CanvasTexture(buildCodeAtlas(this.pal).canvas);
    this.glyphTex.colorSpace = THREE.SRGBColorSpace;
    this.glyphTex.anisotropy = 4;
    const mat = new THREE.MeshBasicMaterial({
      map: this.glyphTex, transparent: true, depthWrite: false,
      fog: true, alphaTest: 0.012,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uCols = { value: CODE_COLS };
      shader.uniforms.uRows = { value: CODE_ROWS };
      shader.vertexShader =
        'attribute float aGlyph;\nattribute float aFade;\nvarying float vFade;\n' +
        'uniform float uCols;\nuniform float uRows;\n' +
        shader.vertexShader
          .replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\n\tvFade = aFade;',
          )
          .replace(
            '#include <uv_vertex>',
            '#include <uv_vertex>\n' +
            '\tvMapUv = (vMapUv + vec2(mod(aGlyph, uCols), floor(aGlyph / uCols))) / vec2(uCols, uRows);',
          );
      shader.fragmentShader =
        'varying float vFade;\n' +
        shader.fragmentShader.replace(
          '#include <map_fragment>',
          '#include <map_fragment>\n\tdiffuseColor.a *= vFade;',
        );
    };
    const g = new THREE.PlaneGeometry(1, 0.5);
    const M = this.M;
    this.glyphMesh = new THREE.InstancedMesh(g, mat, M);
    this.glyphMesh.frustumCulled = false;
    this.glyphMesh.renderOrder = 2;
    const matrices = new Float32Array(M * 16);
    for (let i = 15; i < M * 16; i += 16) matrices[i] = 1;
    const mAttr = new THREE.InstancedBufferAttribute(matrices, 16);
    mAttr.setUsage(THREE.DynamicDrawUsage);
    this.glyphMesh.instanceMatrix = mAttr;
    g.setAttribute('aGlyph', new THREE.InstancedBufferAttribute(this.gGlyph, 1));
    const fadeAttr = new THREE.InstancedBufferAttribute(this.gFade, 1);
    fadeAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aFade', fadeAttr);
    if (!this.stormRoot.parent) this.scene.add(this.stormRoot);
    this.stormRoot.add(this.glyphMesh);
  }

  /* ————— the avatar: the calm eye ————— */

  private buildAvatar() {
    this.avatarRoot.position.set(0, 0, 0);
    this.scene.add(this.avatarRoot);
    this.avatarRoot.add(this.medal);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: null },
        uPaper: { value: this.pal3.avatarPaper },
        uInk: { value: this.pal3.avatarInk },
        uReady: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uMap;
        uniform vec3 uPaper; uniform vec3 uInk;
        uniform float uReady;
        void main() {
          // the photo as it is: no duotone, no tint
          vec4 tex = texture2D(uMap, vUv);
          vec2 p = vUv - 0.5;
          float rr = length(p) * 2.0;
          float alpha = tex.a * uReady * (1.0 - smoothstep(0.94, 1.0, rr));
          if (alpha < 0.5) discard;
          gl_FragColor = vec4(tex.rgb, 1.0);
          #include <colorspace_fragment>
        }`,
      transparent: false,
      side: THREE.DoubleSide,
    });
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -2;
    this.avatarMat = mat;

    const disc = new THREE.Mesh(new THREE.CircleGeometry(1, 72), mat);
    disc.renderOrder = 1;
    this.medal.add(disc);

    new THREE.TextureLoader().load(
      '/me.webp',
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 4;
        mat.uniforms.uMap.value = tex;
        mat.uniforms.uReady.value = 1;
        this.avatarReady = true;
        if (this.reduced && !this.disposed) this.still(); // re-hold the still, face in place
        this.maybeLive();
      },
      undefined,
      () => {
        // the portrait never arrived: the storm goes live around the
        // HTML medallion instead, which simply stays where it is
        this.avatarFailed = true;
        this.maybeLive();
      },
    );

    // engraved instrument frame: double hairline + tick ring
    const frameMat = new THREE.LineBasicMaterial({
      color: this.pal3.ring, transparent: true, opacity: 0.9, depthWrite: false,
    });
    this.ringMats.push(frameMat);
    const circle = (radius: number, opacity: number, matOverride?: THREE.LineBasicMaterial) => {
      const pts: THREE.Vector3[] = [];
      for (let k = 0; k <= 110; k++) {
        const a = (k / 110) * TAU;
        pts.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0.002));
      }
      const m = matOverride ?? new THREE.LineBasicMaterial({
        color: this.pal3.ring, transparent: true, opacity, depthWrite: false,
      });
      if (!matOverride) this.ringMats.push(m);
      return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), m);
    };
    this.medal.add(circle(1.07, 0.85));
    this.medal.add(circle(1.18, 0.55));

    // tick marks: 48, every 8th longer — a bezel's engraving
    const tickPts: THREE.Vector3[] = [];
    for (let k = 0; k < 48; k++) {
      const a = (k / 48) * TAU;
      const long = k % 8 === 0;
      const r0 = long ? 1.09 : 1.10, r1 = long ? 1.165 : 1.145;
      tickPts.push(
        new THREE.Vector3(Math.cos(a) * r0, Math.sin(a) * r0, 0.002),
        new THREE.Vector3(Math.cos(a) * r1, Math.sin(a) * r1, 0.002),
      );
    }
    const ticks = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(tickPts), frameMat,
    );
    this.medal.add(ticks);

    // the online presence dot, riding the rim at four o'clock
    const dotRim = new THREE.Mesh(
      new THREE.CircleGeometry(0.115, 24),
      new THREE.MeshBasicMaterial({ color: this.pal3.dotRim, fog: true }),
    );
    dotRim.position.set(0.72, -0.72, 0.004);
    const dot = new THREE.Mesh(
      new THREE.CircleGeometry(0.068, 24),
      new THREE.MeshBasicMaterial({ color: this.pal3.dot, fog: true }),
    );
    dot.position.set(0.72, -0.72, 0.006);
    this.dotMesh = dot;
    this.dotRimMesh = dotRim;
    this.medal.add(dotRim, dot);

    // the tiny mono label under the medallion
    this.labelCanvas = document.createElement('canvas');
    this.labelCanvas.width = 560; this.labelCanvas.height = 72;
    this.drawLabel();
    this.labelTex = new THREE.CanvasTexture(this.labelCanvas);
    this.labelTex.colorSpace = THREE.SRGBColorSpace;
    this.labelTex.anisotropy = 4;
    const labelMat = new THREE.MeshBasicMaterial({
      map: this.labelTex, transparent: true, alphaTest: 0.02, depthWrite: false, depthTest: false, fog: true, side: THREE.DoubleSide,
    });
    this.labelMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), labelMat);
    this.labelMesh.renderOrder = 8;
    this.avatarRoot.add(this.labelMesh);

    // a second tiny plate over the medallion, small enough to read as engraving
    this.swarmCanvas = document.createElement('canvas');
    this.swarmCanvas.width = 240; this.swarmCanvas.height = 56;
    this.drawSwarmLabel();
    this.swarmTex = new THREE.CanvasTexture(this.swarmCanvas);
    this.swarmTex.colorSpace = THREE.SRGBColorSpace;
    this.swarmTex.anisotropy = 4;
    const swarmMat = new THREE.MeshBasicMaterial({
      map: this.swarmTex, transparent: true, alphaTest: 0.02, depthWrite: false, depthTest: false, fog: true, side: THREE.DoubleSide,
    });
    this.swarmMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), swarmMat);
    this.swarmMesh.renderOrder = 8;
    this.avatarRoot.add(this.swarmMesh);
  }

  private drawMonoLabel(canvas: HTMLCanvasElement, text: string, px: number, spacing: number) {
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const paper = `#${this.pal3.fog.toString(16).padStart(6, '0')}`;
    const x = 5, y = 5, w = canvas.width - 10, h = canvas.height - 10, r = 10;
    ctx.globalAlpha = 0.78;
    ctx.fillStyle = paper;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.font = `500 ${px}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.letterSpacing = `${spacing}px`;
    ctx.fillStyle = this.pal3.label;
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);
  }

  private drawLabel() {
    this.drawMonoLabel(this.labelCanvas!, 'welcome to acceleration', 27, 2);
  }

  private drawSwarmLabel() {
    this.drawMonoLabel(this.swarmCanvas!, 'swarm', 26, 7);
  }

  /* ————— the Leonardo frame: armillary hairlines around the eye ————— */

  private buildArmillary() {
    const mk = (radius: number, tiltX: number, tiltZ: number, dashed: boolean, opacity: number, rate: number, k: number) => {
      const pts: THREE.Vector3[] = [];
      const seg = 128;
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * TAU;
        pts.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
      }
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      let mat: THREE.LineBasicMaterial | THREE.LineDashedMaterial;
      let obj: THREE.Object3D;
      if (dashed) {
        mat = new THREE.LineDashedMaterial({
          color: this.pal3.ring, transparent: true, opacity,
          dashSize: 0.22, gapSize: 0.16, depthWrite: false,
        });
        const line = new THREE.Line(g, mat);
        line.computeLineDistances();
        obj = line;
      } else {
        mat = new THREE.LineBasicMaterial({
          color: this.pal3.ring, transparent: true, opacity, depthWrite: false,
        });
        obj = new THREE.Line(g, mat);
      }
      this.ringMats.push(mat as THREE.LineBasicMaterial);
      const group = new THREE.Group();
      group.rotation.x = tiltX;
      group.rotation.z = tiltZ;
      group.add(obj);
      this.scene.add(group);
      this.armillary.push({ group, rate, tilt: tiltX, k });
    };
    mk(2.08, 1.12, 0.18, true, 0.34, 0.055, 0);
    mk(2.42, 0.42, 0.62, false, 0.27, -0.036, 1);
    mk(2.66, -0.92, -0.2, false, 0.23, 0.026, 2);
    mk(1.92, 1.52, -0.55, true, 0.3, -0.048, 3);
  }

  /** Construction geometry: the storm's axis, a horizon, faint floor rings. */
  private buildConstruction() {
    const mat = new THREE.LineBasicMaterial({
      color: this.pal3.ring, transparent: true, opacity: 0.2, depthWrite: false,
    });
    const dashedMat = new THREE.LineDashedMaterial({
      color: this.pal3.ring, transparent: true, opacity: 0.2,
      dashSize: 0.3, gapSize: 0.22, depthWrite: false,
    });
    this.ringMats.push(mat, dashedMat);
    const line = (a: THREE.Vector3, b: THREE.Vector3, m: THREE.Material, dashed: boolean) => {
      const g = new THREE.BufferGeometry().setFromPoints([a, b]);
      const seg = new THREE.Line(g, m);
      if (dashed) seg.computeLineDistances();
      this.construction.add(seg);
    };
    // the storm's own axis, drawn through the avatar
    line(new THREE.Vector3(0, EYE_BOT - 0.2, 0), new THREE.Vector3(0, EYE_TOP + 0.5, 0), dashedMat, true);
    // a horizon, well below the eye
    line(new THREE.Vector3(-12, EYE_BOT + 0.12, 0), new THREE.Vector3(12, EYE_BOT + 0.12, 0), mat, false);
    // two faint floor rings + a construction circle at the eye band
    const ring = (radius: number, yy: number, op: number) => {
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= 96; i++) {
        const a = (i / 96) * TAU;
        pts.push(new THREE.Vector3(Math.cos(a) * radius, yy, Math.sin(a) * radius));
      }
      const m = new THREE.LineBasicMaterial({
        color: this.pal3.ring, transparent: true, opacity: op, depthWrite: false,
      });
      this.ringMats.push(m);
      this.construction.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), m));
    };
    ring(4.3, EYE_BOT + 0.4, 0.13);
    ring(6.4, EYE_BOT + 0.55, 0.09);
    ring(3.15, 0.0, 0.07);
    this.construction.renderOrder = 0;
    this.scene.add(this.construction);
  }

  /** The lightning crack: one jagged line, flashed and faded. */
  private buildBolt() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 26), 3));
    this.boltMat = new THREE.LineBasicMaterial({
      color: this.pal3.bolt, transparent: true, opacity: 0, depthWrite: false, fog: false,
    });
    this.boltLine = new THREE.Line(g, this.boltMat);
    this.boltLine.frustumCulled = false;
    this.boltLine.renderOrder = 3;
    this.scene.add(this.boltLine);
  }

  /* ————— wiring ————— */

  private wire() {
    const el = this.el;
    el.addEventListener('pointermove', this.onPtr);
    el.addEventListener('pointerleave', this.onLeave);
    if (!this.reduced) {
      el.addEventListener('click', this.onTap);
      el.addEventListener('keydown', this.onKey);
    } else {
      // one still plate replacing another, no motion between them
      el.addEventListener('click', () => { this.spawn(); this.still(); });
      el.addEventListener('keydown', this.onKeyStill);
    }

    // pause fully offscreen and on hidden tabs
    if (!this.reduced) {
      this.io = new IntersectionObserver((es) => {
        this.visible = es[0].isIntersecting;
        this.sync();
      }, { rootMargin: '120px' });
      this.io.observe(el);
      document.addEventListener('visibilitychange', this.onVis);
    }

    // candlelight: rebuild the pens when the theme turns
    this.mo = new MutationObserver(this.onTheme);
    this.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.ro = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        if (this.disposed) return;
        this.measure();
        this.buildPaper();
        if (this.reduced) this.still();
      }, 220);
    });
    this.ro.observe(el);

    // the mono font swaps in late: redraw the atlases and the label then
    document.fonts?.ready.then(() => {
      if (this.disposed || !this.renderer) return;
      this.screenTex!.image = buildScreenAtlas(this.pal).canvas;
      this.screenTex!.needsUpdate = true;
      this.glyphTex!.image = buildCodeAtlas(this.pal).canvas;
      this.glyphTex!.needsUpdate = true;
      this.drawLabel();
      this.labelTex!.needsUpdate = true;
      this.drawSwarmLabel();
      this.swarmTex!.needsUpdate = true;
      if (this.reduced) this.still();
    });

    // plain MPA navigation (no ClientRouter in Base.astro): tear down on pagehide
    window.addEventListener('pagehide', this.dispose);
  }

  private onPtr = (e: PointerEvent) => {
    const top = this.heroDocTop - window.scrollY;
    this.ptrX = e.clientX;
    this.ptrY = e.clientY - top;
    this.ptrNdc.set(
      (e.clientX / this.w) * 2 - 1,
      -(((e.clientY - top) / this.h) * 2 - 1),
    );
    this.ptrSeen = true;
    this.ptrIn = true;
    this.gustOn = true;
  };

  private onLeave = () => {
    this.ptrIn = false;
    this.gustOn = false;
    this.ptrNdc.set(-2, -2);
  };

  private onTap = () => { this.surge(true); };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.surge(true);
    }
  };

  private onKeyStill = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.spawn();
      this.still();
    }
  };

  private onVis = () => this.sync();

  private onTheme = () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    if (t === this.theme || !this.renderer) return;
    this.theme = t;
    this.pal = PAPERS[t];
    this.pal3 = PALS[t];
    this.buildPaper();
    // atlases in the new pens
    this.screenTex!.image = buildScreenAtlas(this.pal).canvas;
    this.screenTex!.needsUpdate = true;
    this.glyphTex!.image = buildCodeAtlas(this.pal).canvas;
    this.glyphTex!.needsUpdate = true;
    // materials
    (this.botsMesh!.material as THREE.MeshLambertMaterial).color.set(this.pal3.body);
    (this.hullMesh!.material as THREE.MeshBasicMaterial).color.set(this.pal3.hull);
    this.bodyUniforms.uPaper.value.set(this.pal3.fog);
    this.screenUniforms.uPaper.value.set(this.pal3.fog);
    for (const m of this.ringMats) m.color.set(this.pal3.ring);
    if (this.avatarMat) {
      this.avatarMat.uniforms.uPaper.value.copy(this.pal3.avatarPaper);
      this.avatarMat.uniforms.uInk.value.copy(this.pal3.avatarInk);
    }
    (this.dotMesh!.material as THREE.MeshBasicMaterial).color.set(this.pal3.dot);
    (this.dotRimMesh!.material as THREE.MeshBasicMaterial).color.set(this.pal3.dotRim);
    this.boltMat!.color.set(this.pal3.bolt);
    this.drawLabel();
    this.labelTex!.needsUpdate = true;
    this.drawSwarmLabel();
    this.swarmTex!.needsUpdate = true;
    this.amb.color.set(this.pal3.ambient);
    this.amb.intensity = this.pal3.ambientI;
    this.sun.color.set(this.pal3.sun);
    this.sun.intensity = this.pal3.sunI;
    (this.scene.fog as THREE.Fog).color.set(this.pal3.fog);
    this.flashEl.style.background =
      `radial-gradient(60% 50% at 50% 42%, ${this.pal3.flash}, transparent 78%)`;
    if (this.reduced) this.still();
  };

  /* ————— surge & lightning ————— */

  private surge(user: boolean) {
    if (!user && this.simT - this.surgeT0 < 3.2) return;
    this.surgeT0 = this.simT;
    this.surgeScheduled = false;
  }

  private surgeEnv(): number {
    const u = this.simT - this.surgeT0;
    if (u < 0 || u > 2.9) return 0;
    if (u < 0.55) return smooth(u / 0.55);
    if (u < 1.3) return 1;
    return 1 - smooth((u - 1.3) / 1.6);
  }

  /** A crack of sanguine code across the storm + a breath of vellum light. */
  private strike() {
    if (!this.boltLine) return;
    const pos = this.boltLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const a0 = Math.random() * TAU;
    const a1 = a0 + 0.55 + Math.random() * 0.5;
    const y0 = EYE_TOP - 0.4, y1 = 0.85;
    const r0 = funnelR(y0) * 0.8, r1 = 1.62;
    const N = 26;
    for (let i = 0; i < N; i++) {
      const f = i / (N - 1);
      const jagA = (Math.random() - 0.5) * 0.34 * Math.sin(Math.PI * f + 0.15);
      const jagR = (Math.random() - 0.5) * 0.5 * Math.sin(Math.PI * f + 0.15);
      const aa = a0 + (a1 - a0) * f + jagA;
      const rr = r0 + (r1 - r0) * f + jagR;
      const yy = y0 + (y1 - y0) * f + (Math.random() - 0.5) * 0.22 * Math.sin(Math.PI * f);
      arr[i * 3] = Math.cos(aa) * rr;
      arr[i * 3 + 1] = yy;
      arr[i * 3 + 2] = Math.sin(aa) * rr;
    }
    pos.needsUpdate = true;
    this.boltT0 = this.simT;
    // glyphs crackling along the bolt
    for (let i = 0; i < N; i += 1) {
      if (Math.random() < 0.72) {
        this.emit(
          arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2],
          1.05 + Math.random() * 0.5, true,
        );
      }
    }
    // the vellum takes one breath of light
    this.flashEl.style.transition = 'none';
    this.flashEl.style.opacity = '0.34';
    void this.flashEl.offsetHeight;
    this.flashEl.style.transition = 'opacity 300ms ease-out';
    this.flashEl.style.opacity = '0';
    this.nextBolt = this.simT + 6 + Math.random() * 5.5;
  }

  /* ————— glyph emission ————— */

  private emit(x: number, y: number, z: number, scale: number, bolt = false) {
    const i = this.gHead;
    this.gHead = (this.gHead + 1) % this.M;
    if (this.gLife[i] > 0) this.gLive--;
    this.gLife[i] = bolt ? 0.55 + Math.random() * 0.6 : 1.0 + Math.random() * 2.0;
    this.gAge[i] = 0;
    this.gTh[i] = Math.atan2(z, x);
    this.gR[i] = Math.hypot(x, z);
    this.gY[i] = y;
    this.gScale[i] = scale * (0.85 + Math.random() * 0.3);
    this.gGlyph[i] = pickToken(Math.random(), 0.13, bolt);
    this.gPh[i] = Math.random();
    this.gLive++;
    this.lines++;
  }

  /* ————— the loop ————— */

  private sync() {
    const active = this.visible && !document.hidden && !this.reduced;
    if (active && !this.running) {
      this.running = true;
      this.raf = requestAnimationFrame(this.tick);
    } else if (!active && this.running) {
      this.running = false;
      cancelAnimationFrame(this.raf);
    }
  }

  private start() {
    this.running = true;
    this.raf = requestAnimationFrame(this.tick);
    if (this.phaseEl) this.phaseEl.textContent = 'storm: building';
  }

  private lastT = 0;

  private tick = (now: number) => {
    if (!this.running || this.disposed) return;
    const wall = now * 0.001;
    let dt = wall - this.lastT;
    this.lastT = wall;
    if (dt <= 0 || dt > 0.25) dt = 0.016;
    dt = Math.min(dt, 0.05);
    const t0 = performance.now();

    this.simT += dt;
    const env = this.surgeEnv();

    // occasional lightning; a surge throws its own
    if (this.simT > this.nextBolt) this.strike();
    if (env > 0.4 && !this.surgeScheduled && this.simT - this.surgeT0 < 1.2) {
      this.surgeScheduled = true;
      this.strike();
    }
    this.flashEnv = Math.max(0, this.flashEnv - dt * 3.2);
    const boltAge = this.simT - this.boltT0;
    if (this.boltMat) {
      this.boltMat.opacity =
        boltAge < 0.32 ? 0.9 * (1 - boltAge / 0.32) * (boltAge < 0.05 ? boltAge / 0.05 : 1) : 0;
    }

    this.step(dt, env);
    this.updateCamera(dt, wall);
    this.updateWorld(dt, env);
    // per-frame JS cost (simulation only, render priced separately),
    // smoothed, for the verification handle
    const js = performance.now() - t0;
    this.jsMs = this.jsMs ? this.jsMs * 0.92 + js * 0.08 : js;
    const r0 = performance.now();
    this.renderer.render(this.scene, this.camera);
    const rm = performance.now() - r0;
    this.renderMs = this.renderMs ? this.renderMs * 0.92 + rm * 0.08 : rm;
    this.frames++;
    if (wall - this.fpsT >= 1) {
      this.fps = this.frames / (wall - this.fpsT);
      this.frames = 0;
      this.fpsT = wall;
    }

    this.scrollFade();
    this.annotations(now);

    // the storm fades in over its first ~1.2s of life
    if (this.live) this.liveEase = Math.min(1, this.liveEase + dt * 0.9);
    this.stormC.style.opacity = (this.liveEase * this.fadeK()).toFixed(3);

    this.raf = requestAnimationFrame(this.tick);
  };

  /** One simulation step: the vortex itself. */
  private step(dt: number, env: number) {
    const t = this.simT;
    const surgeMul = 1; void env;
    const buildK = t < BUILD_MS ? 0.42 + 0.58 * smooth(t / BUILD_MS) : 1;
    const n = this.n;
    const th = this.th, r = this.r, y = this.y, vr = this.vr, vy = this.vy;
    const homeY = this.homeY, phase = this.phase0, emitAt = this.emitAt;
    const noise = this.noise;
    const ex = this.excl;
    const m = this.viewProj.elements;
    const gust = this.gustOn ? this.gustLocal : null;
    let windSum = 0;

    // projection matrix for the copy-zone wash (computed from the world
    // matrix directly, so it is honest even in the reduced-motion still)
    this.camera.updateMatrixWorld();
    this.viewInv.copy(this.camera.matrixWorld).invert();
    this.viewProj.multiplyMatrices(this.camera.projectionMatrix, this.viewInv);
    // the storm's plane: ~32° of tilt whose axis turns once every ~100s
    const TILT = 0.56, ph = t * 0.063 + 2.2;
    this.stormRoot.rotation.set(TILT * Math.cos(ph), 0, TILT * Math.sin(ph));
    this.stormRoot.updateMatrixWorld(true);
    this.viewProj.multiply(this.stormRoot.matrixWorld);
    this.rootInv.copy(this.stormRoot.matrixWorld).invert();
    this.gustLocal.copy(this.gust).applyMatrix4(this.rootInv);
    // keep the portrait clear: where is the medallion on screen?
    {
      const o = new THREE.Vector3(0, 0, 0).project(this.camera);
      this.medalCx = (o.x * 0.5 + 0.5) * this.w;
      this.medalCy = (0.5 - o.y * 0.5) * this.h;
      this.medalPx = this.medal.scale.x * this.pxPerWorld;
    }
    this.separate(dt);

    for (let i = 0; i < n; i++) {
      const yi = y[i], ri = r[i], ti = th[i];
      const cs = Math.cos(ti), sn = Math.sin(ti);

      // the funnel, this bot's home radius on it (table lookup)
      const R = this.homeR[i];

      // spiral rain bands: faster flow inside the arms
      const arm = 0.5 + 0.5 * Math.cos(3 * ti - 2.4 * Math.log(ri + 0.5) + 0.22 * t);
      const omega = clamp(2.75 / (ri + 0.55), 0.32, 2.15) * (1.12 - 0.4 * arm) * surgeMul;

      // radial breathing + gust noise
      const breath =
        0.7 + 0.3 * Math.sin(t * 0.42 + phase[i] * TAU) +
        0.24 * noise.n2(ri * 0.32, yi * 0.28, t * 0.11 + phase[i] * 3.1);
      // the storm winds in from wide: bots start out past their bands
      let rT = R * (0.9 + 0.12 * breath) * (2 - buildK);

      vr[i] += (rT - ri) * 3.0 * dt;
      vr[i] += noise.n2(ri * 0.5 + 9.7, yi * 0.4, t * 0.33) * 1.9 * dt * surgeMul;
      vr[i] *= Math.exp(-2.1 * dt);
      let nri = ri + vr[i] * dt;
      if (nri < CORE_R) { nri = CORE_R + (CORE_R - nri) * 0.2; vr[i] = Math.abs(vr[i]) * 0.3; }
      r[i] = nri;

      // vertical: a home band plus a slow bob, nudged by turbulence
      const yT = homeY[i] + 0.25 * Math.sin(t * 0.5 + phase[i] * TAU);
      vy[i] += (yT - yi) * 1.7 * dt;
      vy[i] += noise.n2(ri * 0.3 + 27.1, yi * 0.5, t * 0.27 + 5.5) * 1.5 * dt * surgeMul;
      vy[i] *= Math.exp(-1.9 * dt);
      let nyi = yi + vy[i] * dt;
      if (nyi < EYE_BOT - 0.5) { nyi = EYE_BOT - 0.5; vy[i] = 0; }
      else if (nyi > EYE_TOP + 0.7) { nyi = EYE_TOP + 0.7; vy[i] = 0; }
      y[i] = nyi;

      th[i] = ti + omega * dt;
      windSum += omega * nri;

      // the cursor is a gust: bots near it are shoved outward
      if (gust) {
        const px = nri * cs, pz = nri * sn;
        const dx = px - gust.x, dy2 = nyi - gust.y, dz = pz - gust.z;
        const d2 = dx * dx + dy2 * dy2 + dz * dz;
        if (d2 < 4.4) {
          const d = Math.sqrt(d2) + 1e-4;
          const f = (1 - d / 2.1) * 3.4;
          vr[i] += ((dx * cs + dz * sn) / d) * f * dt;
          vy[i] += (dy2 / d) * f * dt;
        }
      }

      // wash out behind the copy block (projected, feathered)
      const x = nri * cs, z = nri * sn;
      let scr = 0;
      if (ex.on) {
        const cw = m[3] * x + m[7] * nyi + m[11] * z + m[15];
        if (cw > 0.05) {
          const cx = (m[0] * x + m[4] * nyi + m[8] * z + m[12]) / cw;
          const cy = (m[1] * x + m[5] * nyi + m[9] * z + m[13]) / cw;
          const px = (cx * 0.5 + 0.5) * this.w;
          const py = (0.5 - cy * 0.5) * this.h;
          const inX = px > ex.x - 70 && px < ex.x + ex.w + 70;
          const inY = py > ex.y - 70 && py < ex.y + ex.h + 70;
          if (inX && inY) {
            const dep = Math.min(
              px - ex.x, ex.x + ex.w - px, py - ex.y, ex.y + ex.h - py,
            );
            scr = clamp((70 - Math.max(0, 90 - dep)) / 70, 0, 1) * 0.92;
          }
        }
      }
      {
        const cw = m[3] * x + m[7] * nyi + m[11] * z + m[15];
        if (cw > 0.05 && cw < m[15]) {
          const qx = ((m[0] * x + m[4] * nyi + m[8] * z + m[12]) / cw * 0.5 + 0.5) * this.w - this.medalCx;
          const qy = (0.5 - (m[1] * x + m[5] * nyi + m[9] * z + m[13]) / cw * 0.5) * this.h - this.medalCy;
          const d = Math.hypot(qx, qy), R = this.medalPx * 1.25 + 26;
          if (d < R) scr = Math.max(scr, clamp((R - d) / 30, 0, 1));
        }
      }
      this.scrim[i] += (scr - this.scrim[i]) * Math.min(1, dt * 7);

      // writing: each bot trails code as it flies
      if (t >= emitAt[i] && this.scrim[i] < 0.4 && !this.orbOn[i]) {
        emitAt[i] = t + ((0.3 + Math.random() * 0.5) * (1.3 - 0.45 * arm)) / surgeMul;
        const fx = -sn, fz = cs;
        this.emit(
          x - fx * 0.26 + (Math.random() - 0.5) * 0.1,
          nyi + (Math.random() - 0.5) * 0.1,
          z - fz * 0.26 + (Math.random() - 0.5) * 0.1,
          0.5 + this.sizeV[i] * 0.22,
        );
      }
    }
    this.windSum = windSum / n;

    // the glyphs already written: they spiral on and dry out
    this.nearOrbits(dt);
    this.stepGlyphs(dt, env);

    // bots' matrices: face the direction of travel, roll slightly
    this.writeBotMatrices();
  }

  private writeBotMatrices() {
    const mesh = this.botsMesh!;
    const arr = mesh.instanceMatrix.array as Float32Array;
    const n = this.n;
    const th = this.th, r = this.r, y = this.y, vr = this.vr, vy = this.vy, sizeV = this.sizeV, phase = this.phase0;
    const t = this.simT;
    // the camera, in the storm's own frame: the bots turn their happy
    // screens toward whoever is watching as they fly
    const cam = new THREE.Vector3().setFromMatrixPosition(this.camera.matrixWorld).applyMatrix4(this.rootInv);
    for (let i = 0; i < n; i++) {
      const ti = th[i], ri = r[i], yi = y[i];
      const cs = Math.cos(ti), sn = Math.sin(ti);
      // tangential + radial + vertical motion → forward
      const omegaR = clamp(2.75 / (ri + 0.55), 0.32, 2.15) * ri; // ~ω·r magnitude
      let fx = -sn * omegaR + vr[i] * cs;
      let fy = vy[i] * 0.95;
      let fz = cs * omegaR + vr[i] * sn;
      const fl = Math.hypot(fx, fy, fz) + 1e-5;
      fx /= fl; fy /= fl; fz /= fl;
      {
        let lx = cam.x - ri * cs, ly = cam.y - yi, lz = cam.z - ri * sn;
        const ll = Math.hypot(lx, ly, lz) + 1e-5;
        lx /= ll; ly /= ll; lz /= ll;
        fx = fx * 0.35 + lx * 0.65; fy = fy * 0.35 + ly * 0.65; fz = fz * 0.35 + lz * 0.65;
        const fl2 = Math.hypot(fx, fy, fz) + 1e-5;
        fx /= fl2; fy /= fl2; fz /= fl2;
      }
      // up: radial outward, blended with the world's up
      let ux = cs * 0.5, uy = 0.865, uz = sn * 0.5;
      const ul = Math.hypot(ux, uy, uz);
      ux /= ul; uy /= ul; uz /= ul;
      // x = up × forward
      let xx = uy * fz - uz * fy;
      let xy = uz * fx - ux * fz;
      let xz = ux * fy - uy * fx;
      const xl = Math.hypot(xx, xy, xz) + 1e-9;
      xx /= xl; xy /= xl; xz /= xl;
      // y = forward × x
      const yx = fy * xz - fz * xy;
      const yy = fz * xx - fx * xz;
      const yz = fx * xy - fy * xx;
      // a small roll, like a machine riding its own gust
      const roll = Math.sin(t * 3.1 + phase[i] * TAU) * 0.22;
      const rc = Math.cos(roll), rs = Math.sin(roll);
      const nxx = xx * rc + yx * rs, nxy = xy * rc + yy * rs, nxz = xz * rc + yz * rs;
      const nyx = yx * rc - xx * rs, nyy = yy * rc - xy * rs, nyz = yz * rc - xz * rs;
      const s = sizeV[i] * (1 - this.scrim[i]);
      const o = i * 16;
      arr[o] = nxx * s; arr[o + 1] = nxy * s; arr[o + 2] = nxz * s; arr[o + 3] = 0;
      arr[o + 4] = nyx * s; arr[o + 5] = nyy * s; arr[o + 6] = nyz * s; arr[o + 7] = 0;
      arr[o + 8] = fx * s; arr[o + 9] = fy * s; arr[o + 10] = fz * s; arr[o + 11] = 0;
      arr[o + 12] = ri * cs; arr[o + 13] = yi; arr[o + 14] = ri * sn; arr[o + 15] = 1;
    }
    mesh.instanceMatrix.needsUpdate = true;
    (this.botsMesh!.geometry.getAttribute('aScrim') as THREE.BufferAttribute).needsUpdate = true;
    (this.screenMesh!.geometry.getAttribute('aScrim') as THREE.BufferAttribute).needsUpdate = true;
    // a few screens retask their glyph each frame, quietly
    const sg = this.screenMesh!.geometry.getAttribute('aGlyph') as THREE.BufferAttribute;
    for (let k = 0; k < 3; k++) {
      const i = (Math.random() * n) | 0;
      this.screenGlyph[i] = (Math.random() * 6) | 0;
    }
    sg.needsUpdate = true;
  }

  /** A few bots ride their own big circles around the eye, each in a
      plane tilted so the circle passes 2–4 units in front of the lens,
      off to the storm's side, heading across the upper frame. They are
      always on that orbit: no scripted swoop, just a lap that comes
      close once every ~25 s. Orbits are set in world space (the camera
      does not precess with the storm) and mapped into the storm's frame. */
  private nearOrbits(dt: number) {
    const n = this.n;
    const th = this.th, r = this.r, y = this.y;
    const U = this.orbU, V = this.orbV;
    if (!this.orbReady) {
      this.orbReady = true;
      const e = this.camera.matrixWorld.elements;
      const cam = new THREE.Vector3(e[12], e[13], e[14]);
      const right = new THREE.Vector3(e[0], e[1], e[2]).normalize();
      const up = new THREE.Vector3(e[4], e[5], e[6]).normalize();
      for (let i = 0; i < n; i++) {
        if (!this.orbOn[i]) continue;
        // the near point: 78–88% of the way from the eye to the lens,
        // nudged to the storm's side and up, clear of portrait and copy
        const side = this.narrow ? (Math.random() < 0.5 ? -1 : 1) : 1;
        const q = cam.clone().multiplyScalar(0.78 + Math.random() * 0.1)
          .addScaledVector(right, side * (this.narrow ? 0.4 + Math.random() * 0.8 : 0.8 + Math.random() * 1.6))
          .addScaledVector(up, (this.narrow ? 0.8 : 0.3) + Math.random() * 1.1);
        const R = q.length();
        const qh = q.clone().divideScalar(R);
        // it crosses the frame sideways, a little up or down
        const tdir = right.clone().multiplyScalar(Math.random() < 0.5 ? 1 : -1)
          .addScaledVector(up, (Math.random() - 0.5) * 0.6);
        tdir.addScaledVector(qh, -tdir.dot(qh)).normalize();
        U[i * 3] = qh.x; U[i * 3 + 1] = qh.y; U[i * 3 + 2] = qh.z;
        V[i * 3] = tdir.x; V[i * 3 + 1] = tdir.y; V[i * 3 + 2] = tdir.z;
        this.orbR[i] = R;
        this.orbPh[i] = Math.random() * Math.PI * 2;
        // about the speed of the storm's own outer band
        this.orbW[i] = (0.2 + Math.random() * 0.08) * (Math.random() < 0.5 ? 1 : 1);
      }
    }
    const inv = this.rootInv.elements;
    for (let i = 0; i < n; i++) {
      if (!this.orbOn[i]) continue;
      this.orbPh[i] += this.orbW[i] * dt;
      const c = Math.cos(this.orbPh[i]), sn = Math.sin(this.orbPh[i]), R = this.orbR[i];
      const o = i * 3;
      const wx = R * (c * U[o] + sn * V[o]);
      const wy = R * (c * U[o + 1] + sn * V[o + 1]);
      const wz = R * (c * U[o + 2] + sn * V[o + 2]);
      // world → the storm's frame
      const x = inv[0] * wx + inv[4] * wy + inv[8] * wz + inv[12];
      const yy = inv[1] * wx + inv[5] * wy + inv[9] * wz + inv[13];
      const z = inv[2] * wx + inv[6] * wy + inv[10] * wz + inv[14];
      r[i] = Math.hypot(x, z); th[i] = Math.atan2(z, x); y[i] = yy;
      this.vr[i] = 0; this.vy[i] = 0;
      // the copy and the portrait stay clean: fade over either
      let scr = 0;
      const m = this.viewProj.elements, ex = this.excl;
      const cw = m[3] * x + m[7] * yy + m[11] * z + m[15];
      if (cw > 0.05) {
        const px = ((m[0] * x + m[4] * yy + m[8] * z + m[12]) / cw * 0.5 + 0.5) * this.w;
        const py = (0.5 - (m[1] * x + m[5] * yy + m[9] * z + m[13]) / cw * 0.5) * this.h;
        // a near bot is big on screen: pad the copy box by its own size
        const pad = clamp(260 / cw, 30, 200);
        if (ex.on && px > ex.x - pad && px < ex.x + ex.w + pad && py > ex.y - pad && py < ex.y + ex.h + pad) scr = 1;
        if (Math.hypot(px - this.medalCx, py - this.medalCy) < this.medalPx * 1.25 + pad && cw < m[15]) scr = 1;
      }
      this.scrim[i] += (scr - this.scrim[i]) * Math.min(1, dt * 6);
      if (scr < 0.5 && Math.random() < dt * 2.5) this.emit(x, yy, z, 0.34 + Math.random() * 0.1);
    }
  }

  /** Bots keep their distance: a spatial hash over the storm's local
      space, and a soft spring between any two closer than SEP — they
      bump and slide off each other, never pass through. */
  private separate(dt: number) {
    const n = this.n;
    if (!this.sx || this.sx.length !== n) {
      this.sx = new Float32Array(n); this.sy = new Float32Array(n); this.sz = new Float32Array(n);
      this.cellNext = new Int32Array(n);
      this.cellHead = new Int32Array(64 * 16 * 64);
    }
    const SEP = 0.46, CS = 0.5, NX = 64, NY = 16, NZ = 64;
    const OX = 16, OY = 4;
    const th = this.th, r = this.r, y = this.y;
    const sx = this.sx, sy = this.sy, sz = this.sz;
    const head = this.cellHead, next = this.cellNext;
    head.fill(-1);
    const cellOf = (x: number, yy: number, z: number) => {
      const cx = ((x + OX) / CS) | 0, cy = ((yy + OY) / CS) | 0, cz = ((z + OX) / CS) | 0;
      if (cx < 0 || cy < 0 || cz < 0 || cx >= NX || cy >= NY || cz >= NZ) return -1;
      return (cy * NZ + cz) * NX + cx;
    };
    for (let i = 0; i < n; i++) {
      const x = r[i] * Math.cos(th[i]), z = r[i] * Math.sin(th[i]);
      sx[i] = x; sy[i] = y[i]; sz[i] = z;
      const c = cellOf(x, y[i], z);
      if (c < 0) { next[i] = -1; continue; }
      next[i] = head[c]; head[c] = i;
    }
    const k = 9 * dt;
    for (let i = 0; i < n; i++) {
      const x = sx[i], yy = sy[i], z = sz[i];
      const cx = ((x + OX) / CS) | 0, cy = ((yy + OY) / CS) | 0, cz = ((z + OX) / CS) | 0;
      let fx = 0, fy = 0, fz = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const gy = cy + dy; if (gy < 0 || gy >= NY) continue;
        for (let dz = -1; dz <= 1; dz++) {
          const gz = cz + dz; if (gz < 0 || gz >= NZ) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const gx = cx + dx; if (gx < 0 || gx >= NX) continue;
            for (let j = head[(gy * NZ + gz) * NX + gx]; j >= 0; j = next[j]) {
              if (j === i) continue;
              const ddx = x - sx[j], ddy = yy - sy[j], ddz = z - sz[j];
              const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
              if (d2 >= SEP * SEP || d2 < 1e-8) continue;
              const d = Math.sqrt(d2), push = (SEP - d) / SEP;
              fx += (ddx / d) * push; fy += (ddy / d) * push; fz += (ddz / d) * push;
            }
          }
        }
      }
      if (fx === 0 && fy === 0 && fz === 0) continue;
      // push → radial, tangential and vertical parts of the bot's own frame
      const ri = r[i] || 1e-3, cs = x / ri, sn = z / ri;
      this.vr[i] += (fx * cs + fz * sn) * k * 6;
      this.vy[i] += fy * k * 6;
      th[i] += ((-fx * sn + fz * cs) * k * 0.9) / ri;
    }
  }

  /** Advect + fade the written glyphs; billboard them to the camera. */
  private stepGlyphs(dt: number, env: number) {
    const M = this.M;
    const mesh = this.glyphMesh!;
    const arr = mesh.instanceMatrix.array as Float32Array;
    this.camLocal.multiplyMatrices(this.rootInv, this.camera.matrixWorld);
    const e = this.camLocal.elements;
    const rx = e[0], ry = e[1], rz = e[2];
    const ux = e[4], uy = e[5], uz = e[6];
    const bx = e[8], by = e[9], bz = e[10];
    const ex = this.excl;
    const m = this.viewProj.elements;
    const surgeMul = 1; void env;
    const t = this.simT;
    let live = 0;
    for (let i = 0; i < M; i++) {
      const life = this.gLife[i];
      if (life <= 0) continue;
      const age = this.gAge[i] + dt;
      if (age >= life) {
        this.gLife[i] = 0; this.gLive--;
        const o = i * 16;
        arr[o] = arr[o + 1] = arr[o + 2] = arr[o + 3] = 0;
        arr[o + 4] = arr[o + 5] = arr[o + 6] = arr[o + 7] = 0;
        arr[o + 8] = arr[o + 9] = arr[o + 10] = arr[o + 11] = 0;
        this.gFade[i] = 0;
        continue;
      }
      this.gAge[i] = age;
      live++;
      // the written line spirals on with the storm that wrote it
      const r = this.gR[i] + 0.065 * dt;
      this.gR[i] = r;
      this.gTh[i] += clamp(2.1 / (r + 0.5), 0.3, 1.7) * 0.8 * surgeMul * dt;
      const yy = this.gY[i] + (0.12 + this.gPh[i] * 0.12) * dt;
      this.gY[i] = yy;
      const ti = this.gTh[i];
      const x = r * Math.cos(ti), z = r * Math.sin(ti);

      // fade in fast, dry out through the second half of its life
      let f = Math.min(age / 0.14, 1) * (1 - clamp((age - life * 0.55) / (life * 0.45), 0, 1));
      // wash behind the copy block
      if (ex.on && f > 0.02) {
        const cw = m[3] * x + m[7] * yy + m[11] * z + m[15];
        if (cw > 0.05) {
          const cx = (m[0] * x + m[4] * yy + m[8] * z + m[12]) / cw;
          const cy = (m[1] * x + m[5] * yy + m[9] * z + m[13]) / cw;
          const px = (cx * 0.5 + 0.5) * this.w;
          const py = (0.5 - cy * 0.5) * this.h;
          if (px > ex.x && px < ex.x + ex.w && py > ex.y && py < ex.y + ex.h) {
            f *= 0.12;
          } else if (
            px > ex.x - 70 && px < ex.x + ex.w + 70 &&
            py > ex.y - 70 && py < ex.y + ex.h + 70
          ) {
            f *= 0.45;
          }
        }
      }
      {
        const cw = m[3] * x + m[7] * yy + m[11] * z + m[15];
        if (cw > 0.05 && cw < m[15] + 1.5) {
          const qx = ((m[0] * x + m[4] * yy + m[8] * z + m[12]) / cw * 0.5 + 0.5) * this.w - this.medalCx;
          const qy = (0.5 - (m[1] * x + m[5] * yy + m[9] * z + m[13]) / cw * 0.5) * this.h - this.medalCy;
          const R = this.medalPx * 1.2 + 18;
          const d = Math.hypot(qx, qy);
          if (d < R) f *= clamp((d - R * 0.8) / (R * 0.2), 0, 1);
        }
      }
      this.gFade[i] = f;
      if (f <= 0.012) {
        const o = i * 16;
        for (let k = 0; k < 12; k++) arr[o + k] = 0;
        continue;
      }
      const s = this.gScale[i] * 0.9;
      const sh = s * 0.5;
      const o = i * 16;
      arr[o] = rx * s; arr[o + 1] = ry * s; arr[o + 2] = rz * s; arr[o + 3] = 0;
      arr[o + 4] = ux * sh; arr[o + 5] = uy * sh; arr[o + 6] = uz * sh; arr[o + 7] = 0;
      arr[o + 8] = bx * s * 0.001; arr[o + 9] = by * s * 0.001; arr[o + 10] = bz * s * 0.001; arr[o + 11] = 0;
      arr[o + 12] = x; arr[o + 13] = yy; arr[o + 14] = z; arr[o + 15] = 1;
    }
    this.gLive = live;
    mesh.instanceMatrix.needsUpdate = true;
    (mesh.geometry.getAttribute('aFade') as THREE.BufferAttribute).needsUpdate = true;
    (mesh.geometry.getAttribute('aGlyph') as THREE.BufferAttribute).needsUpdate = true;
    void t;
  }

  /* ————— camera, frame, garnish ————— */

  private updateCamera(dt: number, wall: number) {
    // eased pointer parallax: a few degrees of orbit and tilt
    const k = 1 - Math.exp(-dt * 3.4);
    const px = this.ptrIn ? clamp(this.ptrNdc.x, -1, 1) : 0;
    const py = this.ptrIn ? clamp(this.ptrNdc.y, -1, 1) : 0;
    this.yawE += (px * 0.085 - this.yawE) * k;
    this.pitchE += (py * 0.05 - this.pitchE) * k;

    const el = this.baseEl + this.pitchE;
    const az = this.yawE;
    const R = this.R0;
    const L = this.lookAt;
    this.camera.position.set(
      L.x + R * Math.cos(el) * Math.sin(az),
      L.y + R * Math.sin(el),
      L.z + R * Math.cos(el) * Math.cos(az),
    );
    this.camera.lookAt(L);
    this.camera.updateMatrixWorld();

    // the pointer's gust centre: where the ray through the cursor
    // crosses the plane of the eye
    if (this.ptrIn && (this.frameTick++ & 1) === 0) {
      this.ray.setFromCamera(this.ptrNdc, this.camera);
      const dir = this.camera.getWorldDirection(this.tmpDir);
      this.gustPlane.setFromNormalAndCoplanarPoint(dir, L);
      const hit = this.ray.ray.intersectPlane(this.gustPlane, this.tmpHit);
      if (hit) this.gust.copy(hit);
    }

    // the medallion always faces the viewer
    this.avatarRoot.quaternion.copy(this.camera.quaternion);
  }
  private frameTick = 0;

  private updateWorld(dt: number, env: number) {
    const t = this.simT;
    // armillary precession
    for (const ring of this.armillary) {
      ring.group.rotation.y += ring.rate * dt * (1 + env * 0.8);
      ring.group.rotation.x = ring.tilt + Math.sin(t * 0.13 + ring.k * 1.7) * 0.07;
    }
    // the presence dot breathes (unless reduced motion)
    if (this.dotMesh && !this.reduced) {
      const s = 1 + Math.sin(t * 2.35) * 0.16;
      this.dotMesh.scale.setScalar(s);
    }
    // one bolt's light touches the whole workshop
    const boltAge = t - this.boltT0;
    const boost = boltAge < 0.32 ? (1 - boltAge / 0.32) * 0.55 : 0;
    this.amb.intensity = this.pal3.ambientI + boost;
    // construction rings turn very slowly, like the plate itself
    this.construction.rotation.y += dt * 0.012;
  }

  /** The sheet recedes as the page scrolls past it, as the old plate
      did — each layer at its own lag, never a hard cut. */
  private scrollFade() {
    const scroll = Math.min(window.scrollY, this.h);
    const prog = clamp((scroll - this.h * 0.12) / (this.h * 0.72), 0, 1);
    const fade = 1 - prog * prog;
    const px = this.yawE * 26, py = this.pitchE * 18;
    this.groundC.style.transform =
      `translate3d(${(px * 0.35).toFixed(1)}px,${(scroll * 0.05 + py * 0.35).toFixed(1)}px,0)`;
    this.groundC.style.opacity = fade.toFixed(3);
    this.stormC.style.transform =
      `translate3d(${px.toFixed(1)}px,${(scroll * 0.14 + py).toFixed(1)}px,0)`;
    if (!this.live) {
      this.medalEl.style.transform =
        `translate(-50%,-50%) translate3d(${(px * 0.3).toFixed(1)}px,${(scroll * 0.2).toFixed(1)}px,0)`;
      this.medalEl.style.opacity = fade.toFixed(3);
    }
    this.marginaliaEl.style.transform =
      `translate3d(${(px * 0.7).toFixed(1)}px,${(scroll * 0.12 + py * 0.7).toFixed(1)}px,0)`;
    this.marginaliaEl.style.opacity = fade.toFixed(3);
    this.copyEl.style.transform =
      `translate3d(${(px * 0.35).toFixed(1)}px,${(scroll * 0.24 + py * 0.35).toFixed(1)}px,0)`;
    this.copyEl.style.opacity = fade.toFixed(3);
  }

  private fadeK() {
    const scroll = Math.min(window.scrollY, this.h);
    const prog = clamp((scroll - this.h * 0.12) / (this.h * 0.72), 0, 1);
    return 1 - prog * prog;
  }

  /* ————— marginalia ————— */

  private annotations(nowMs: number) {
    // wall-clock milliseconds, not frame-count: a throttled tab still
    // gets its marginalia refreshed at reading pace.
    if (nowMs - (this.lastAnn || 0) > 240) {
      this.lastAnn = nowMs;
      const phase = this.phaseEl;
      if (phase) {
        const env = this.surgeEnv();
        const sinceSurge = this.simT - this.surgeT0;
        phase.textContent =
          this.simT < BUILD_MS
            ? 'storm: building'
            : env > 0.5 || sinceSurge < 1.3
              ? 'storm: raging'
              : sinceSurge < 3.1
                ? 'storm: eye'
                : 'storm: raging';
      }
      if (this.linesEl) {
        this.linesEl.textContent = `lines written: ${this.lines.toLocaleString('en-US')}`;
      }
      if (this.metricsEl) {
        const wind = (this.windSum * 4.2 * (1 + this.surgeEnv() * 0.8)).toFixed(1);
        this.metricsEl.textContent = `wind ${wind} m/s · surge ${(1 + 1.45 * this.surgeEnv()).toFixed(2)}×`;
      }
      if (this.agentsEl) this.agentsEl.textContent = `agents: ${this.n}`;
    }
    if (this.coordsEl && this.ptrSeen && nowMs - this.lastCoordWrite > 120) {
      this.lastCoordWrite = nowMs;
      const fx = String(clamp(Math.round(this.ptrX), 0, 9999)).padStart(4, '0');
      const fy = String(clamp(Math.round(this.ptrY), 0, 9999)).padStart(4, '0');
      this.coordsEl.textContent = `x ${fx} · y ${fy}`;
    }
  }
  private lastAnn = 0;

  /* ————— the still plate (reduced motion) ————— */

  private still() {
    if (!this.renderer) return;
    // simulate six seconds of tempest, then hold it: one finished
    // frame with the trails still wet around the eye. Rewinding the
    // clock must also rewind every bot's next line of code.
    this.simT = 0;
    this.gLife.fill(0); this.gAge.fill(0); this.gLive = 0; this.gHead = 0;
    this.lines = 0;
    for (let i = 0; i < this.n; i++) this.emitAt[i] = Math.random() * 0.6;
    const dt = 1 / 48;
    for (let k = 0; k < 300; k++) {
      this.simT = k * dt;
      const env = k > 40 && k < 90 ? smooth((k - 40) / 50) * 0.8 : 0;
      this.step(dt, env);
    }
    this.simT = 6;
    this.updateCamera(0.016, 0);
    this.updateWorld(0.016, 0);
    this.stormC.style.opacity = this.fadeK().toFixed(3);
    this.renderer.render(this.scene, this.camera);
    if (this.linesEl) {
      this.linesEl.textContent = `lines written: ${this.lines.toLocaleString('en-US')}`;
    }
    if (this.metricsEl) this.metricsEl.textContent = 'still plate · one frame, no loop';
    if (this.agentsEl) this.agentsEl.textContent = `agents: ${this.n}`;
    this.maybeLive();
  }

  /* ————— lifecycle ————— */

  /** Go live (fade the sheet's HTML medallion away) once both the
      avatar texture and a first rendered frame exist. */
  private maybeLive() {
    if (this.live || !this.renderer) return;
    if (!this.avatarReady && !this.avatarFailed) return;
    this.live = true;
    // hand the medallion back to CSS so its fade can run cleanly
    this.medalEl.style.opacity = '';
    this.medalEl.style.transform = 'translate(-50%,-50%)';
    this.el.dataset.stormLive = '1';
    if (this.reduced) this.liveEase = 1;
  }

  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.io?.disconnect();
    this.mo?.disconnect();
    this.ro?.disconnect();
    this.el.removeEventListener('pointermove', this.onPtr);
    this.el.removeEventListener('pointerleave', this.onLeave);
    this.el.removeEventListener('click', this.onTap);
    this.el.removeEventListener('keydown', this.onKey);
    this.el.removeEventListener('keydown', this.onKeyStill);
    document.removeEventListener('visibilitychange', this.onVis);
    window.removeEventListener('pagehide', this.dispose);
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer.forceContextLoss?.();
    }
  };

  /** Verification handle, from the console or a Playwright probe. */
  metrics() {
    return {
      bots: this.n,
      glyphCap: this.M,
      liveGlyphs: this.gLive,
      lines: this.lines,
      fps: +this.fps.toFixed(1),
      jsMs: +this.jsMs.toFixed(2),
      renderMs: +this.renderMs.toFixed(2),
      drawCalls: this.renderer ? this.renderer.info.render.calls : 0,
      triangles: this.renderer ? this.renderer.info.render.triangles : 0,
      live: this.live,
      reduced: this.reduced,
    };
  }
}

/* ————— mount ————— */

/* Back/forward cache: pagehide disposed the storm and lost its WebGL
   context, and a restored page runs no scripts. Remount on a restored
   pageshow, on a fresh canvas (a lost context cannot be reused). */
let restoreBound = false;
const onRestore = (e: PageTransitionEvent) => {
  if (!e.persisted) return;
  const el = document.querySelector<HTMLElement>('[data-hero-swarm]');
  if (!el) return;
  const old = el.querySelector<HTMLCanvasElement>('.hero-storm');
  if (old) {
    const fresh = old.cloneNode(false) as HTMLCanvasElement;
    fresh.removeAttribute('style');
    old.replaceWith(fresh);
  }
  delete el.dataset.stormMounted;
  delete el.dataset.stormLive;
  mountHeroStorm();
};

export function mountHeroStorm() {
  if (!restoreBound) {
    restoreBound = true;
    window.addEventListener('pageshow', onRestore);
  }
  const el = document.querySelector<HTMLElement>('[data-hero-swarm]');
  if (!el || el.dataset.stormMounted) return;
  el.dataset.stormMounted = '1';
  // hold the boot until the mono font is in (it draws the code), but
  // never longer than a beat: the vellum and copy are already up.
  const go = () => new Storm(el);
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (fonts?.ready) {
    let started = false;
    const once = () => { if (!started) { started = true; go(); } };
    fonts.ready.then(once);
    setTimeout(once, 350);
  } else {
    go();
  }
}
