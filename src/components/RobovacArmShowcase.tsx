import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

// Robovac V7 "thin" arm — the unfold, played on the CAD model itself.
//
// Geometry: the SolidCraft GLB of the stowed design (every body at the stow
// pose, CAD mm under the GLB root). Motion: tools/arm_v7_thin_sim.py in the
// robovac repo (timeline, gear ratios, torque, nearest gaps). Each body moves
// by F_link(pose) · spin · F_link(stow)⁻¹, so what moves on screen is the CAD.
// Port of robovac/sim_web/src/arm.js into a self-contained React island.

type Vec3 = [number, number, number];
type Sample = {
  t: number;
  phase: string;
  yaw: number;
  sh: number;
  el: number;
  jaw_dx?: number;
  payload_g?: number;
  tau_sh_0: number;
  tau_el_0: number;
  tau_sh_200: number;
  tau_el_200: number;
  gap_mm: number;
  gap_pair?: [string, string];
  tip: Vec3;
  idx?: number;
};
type Phase = { name: string; var: string; from: number; to: number; t0: number; t1: number; title: string; text: string; deg_per_s: number };
type BodyRec = {
  frame: 'W' | 'T' | 'S' | 'E';
  part: string;
  name?: string;
  gear?: { axis: string; cx?: number; cy?: number; cz?: number; k_yaw?: number; k_jaw?: number; k_sh?: number; k_el?: number };
  slide?: { k_jaw: number };
};
type SimData = {
  glb: string;
  frames: { yaw_xy: [number, number]; tt_top: number; sh_z: number; l1: number };
  stow: { yaw: number; sh: number; el: number; jaw_dx?: number };
  ratios: { shoulder: number; elbow: number; yaw?: number };
  jaw_closed_gap?: number;
  available_Nm: { shoulder: number; elbow: number };
  bodies: Record<string, BodyRec>;
  phases: Phase[];
  samples: Sample[];
};
type ViewName = 'robot' | 'side' | 'shoulder' | 'elbow' | 'gripper';

const PHASE_COL: Record<string, string> = {
  yaw: '#5aa9e6',
  elbow_up: '#b07de8',
  shoulder: '#e3b341',
  elbow_down: '#59c07a',
  grip_open: '#e07a5f',
  grip_close: '#d9534f',
  lift_200g: '#4ea8de',
};
const VIEWS: { key: ViewName; label: string }[] = [
  { key: 'robot', label: 'Whole robot' },
  { key: 'side', label: 'Side' },
  { key: 'shoulder', label: 'Shoulder gears' },
  { key: 'elbow', label: 'Elbow gears' },
  { key: 'gripper', label: 'Gripper' },
];
const XRAY_RE =
  /DrivePlate|ShoulderFrame|ShoulderBracket|UpperArmPlate|ForearmPlate|^28BYJ|StowRest|Standoff|ShoulderStop|Turntable|YawMotorPlate|DeckPlate|Chassis|GripperCover|GripperBackGuide|GripperMountPlate|^MG90SBody/;

// gear cluster centres and outboard axis, in their link frame (CAD mm)
const CLUSTER: Record<string, { frame: 'W' | 'T' | 'S' | 'E'; c: Vec3; out: Vec3; dist: number }> = {
  shoulder: { frame: 'T', c: [-34, -40, 21.5], out: [-1, 0, 0], dist: 0.24 },
  elbow: { frame: 'S', c: [-24, 62, 0], out: [-1, 0, 0], dist: 0.27 },
  gripper: { frame: 'E', c: [45.5, 132, 8], out: [0.4, 0.3, 0.85], dist: 0.17 },
};

const DEG = Math.PI / 180;
const T = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);
const Rx = (a: number) => new THREE.Matrix4().makeRotationX(a * DEG);
const Rz = (a: number) => new THREE.Matrix4().makeRotationZ(a * DEG);
// CAD (mm, z up) -> three (m, y up), as the GLB root does
const cad2w = (p: ArrayLike<number>) => new THREE.Vector3(p[0], p[2], -p[1]).multiplyScalar(0.001);
const dir2w = (v: ArrayLike<number>) => new THREE.Vector3(v[0], v[2], -v[1]);

type Readout = {
  t: number;
  tEnd: number;
  playing: boolean;
  phaseIdx: number;
  start: boolean;
  done: boolean;
  yaw: number;
  sh: number;
  el: number;
  jawGap: number;
  tipZ: number;
  mYaw: number;
  mSh: number;
  mEl: number;
  tauSh: number;
  tauEl: number;
  tauSh200: number;
  tauEl200: number;
  gap: number;
  gapPair: string;
};

const mono = 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)';
const panelBg = '#141923';
const line = 'rgba(148,163,184,0.22)';

export default function RobovacArmShowcase({
  base = '/projects/robovac/',
  height = 480,
}: {
  base?: string;
  height?: number;
}) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const segsRef = useRef<HTMLDivElement | null>(null);
  const api = useRef<{
    D?: SimData;
    state: { t: number; playing: boolean; speed: number; xray: boolean };
    setView?: (v: ViewName) => void;
    setXray?: (on: boolean) => void;
  }>({ state: { t: 0, playing: false, speed: 4, xray: false } });

  const [loading, setLoading] = useState<string | null>('Loading the CAD model (1.6 MB)…');
  const [phases, setPhases] = useState<Phase[]>([]);
  const [view, setViewState] = useState<ViewName>('robot');
  const [xray, setXrayState] = useState(false);
  const [speed, setSpeed] = useState(4);
  const [r, setR] = useState<Readout | null>(null);
  const [ratios, setRatios] = useState<SimData['ratios'] | null>(null);
  const [avail, setAvail] = useState<SimData['available_Nm'] | null>(null);

  useEffect(() => {
    const el = mountRef.current;
    if (!el) return;
    let disposed = false;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    el.innerHTML = '';
    el.appendChild(renderer.domElement);
    renderer.domElement.style.display = 'block';

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#12151a');
    const camera = new THREE.PerspectiveCamera(35, 1, 0.005, 20);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.08;
    controls.maxDistance = 2.5;
    scene.add(new THREE.HemisphereLight('#dfe8f5', '#30343a', 1.6));
    const sun = new THREE.DirectionalLight('#ffffff', 2.2);
    sun.position.set(0.6, 1.2, 0.8);
    scene.add(sun);
    const fill = new THREE.DirectionalLight('#9fc3ff', 0.7);
    fill.position.set(-0.8, 0.4, -0.6);
    scene.add(fill);
    scene.add(new THREE.GridHelper(0.8, 16, '#2b333d', '#20262e'));

    const resize = () => {
      const w = el.clientWidth || 720;
      const h = el.clientHeight || height;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    // ---- kinematics (CAD mm) ----
    let D: SimData;
    const frames = (p: { yaw: number; sh: number; el: number }) => {
      const f = D.frames;
      const W = new THREE.Matrix4();
      const Tm = T(f.yaw_xy[0], f.yaw_xy[1], f.tt_top).multiply(Rz(p.yaw));
      const S = Tm.clone().multiply(T(0, 0, f.sh_z)).multiply(Rx(p.sh));
      const E = S.clone().multiply(T(0, f.l1, 0)).multiply(Rx(p.el));
      return { W, T: Tm, S, E } as Record<'W' | 'T' | 'S' | 'E', THREE.Matrix4>;
    };
    let F0inv: Record<string, THREE.Matrix4> = {};
    const bodies: { obj: THREE.Object3D; rec: BodyRec; base: THREE.Matrix4; mats: THREE.MeshStandardMaterial[] }[] = [];
    const st = api.current.state;

    const at = (t: number): Sample => {
      const s = D.samples;
      let lo = 0;
      let hi = s.length - 1;
      if (t <= s[0].t) return { ...s[0], idx: 0 };
      if (t >= s[hi].t) return { ...s[hi], idx: hi };
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (s[m].t <= t) lo = m;
        else hi = m;
      }
      const a = s[lo];
      const b = s[hi];
      const u = (t - a.t) / Math.max(1e-9, b.t - a.t);
      const o: any = { ...(u < 0.5 ? a : b) };
      for (const k of ['yaw', 'sh', 'el', 'jaw_dx', 'tau_sh_0', 'tau_el_0', 'tau_sh_200', 'tau_el_200', 'gap_mm'] as const)
        o[k] = ((a as any)[k] ?? 0) + (((b as any)[k] ?? 0) - ((a as any)[k] ?? 0)) * u;
      o.tip = a.tip.map((v, i) => v + (b.tip[i] - v) * u);
      o.idx = lo;
      return o;
    };
    const tEnd = () => D.samples[D.samples.length - 1].t;

    const setXray = (on: boolean) => {
      st.xray = on;
      setXrayState(on);
      for (const b of bodies) {
        const see = on && XRAY_RE.test(b.obj.name);
        for (const m of b.mats) {
          m.transparent = see || m.userData.opacity0 < 1;
          m.opacity = see ? 0.16 : m.userData.opacity0;
          m.depthWrite = !see;
          m.needsUpdate = true;
        }
      }
    };

    let follow: { name: string; last: THREE.Vector3 } | null = null;
    const clusterWorld = (name: string, p: Sample) => {
      const k = CLUSTER[name];
      const F = frames(p)[k.frame];
      const c = new THREE.Vector3(...k.c).applyMatrix4(F);
      const o = new THREE.Vector3(...k.out).transformDirection(F);
      return { c: cad2w([c.x, c.y, c.z]), o: dir2w([o.x, o.y, o.z]).normalize() };
    };
    const setView = (name: ViewName) => {
      setViewState(name);
      follow = null;
      const p = at(st.t);
      if (name === 'robot') {
        controls.target.copy(cad2w([0, 150, 120]));
        camera.position.copy(cad2w([560, 640, 400]));
        setXray(false);
      } else if (name === 'side') {
        controls.target.copy(cad2w([0, 140, 110]));
        camera.position.copy(cad2w([720, 140, 150]));
        setXray(false);
      } else {
        const { c, o } = clusterWorld(name, p);
        controls.target.copy(c);
        camera.position.copy(c.clone().addScaledVector(o, CLUSTER[name].dist).add(new THREE.Vector3(0, 0.03, 0)));
        follow = { name, last: c.clone() };
        setXray(true);
      }
      controls.update();
    };
    api.current.setView = setView;
    api.current.setXray = setXray;

    // jaw tip trail
    const trailGeo = new THREE.BufferGeometry();
    const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: '#ffd166' }));
    scene.add(trail);
    const tipDot = new THREE.Mesh(new THREE.SphereGeometry(0.004, 16, 12), new THREE.MeshBasicMaterial({ color: '#ffd166' }));
    scene.add(tipDot);

    let lastHi: typeof bodies = [];
    const apply = (p: Sample) => {
      const F = frames(p);
      const ds = p.sh - D.stow.sh;
      const de = p.el - D.stow.el;
      const dy = p.yaw - D.stow.yaw;
      const dj = (p.jaw_dx ?? 0) - (D.stow.jaw_dx ?? 0);
      for (const b of bodies) {
        const fr = b.rec.frame;
        const m = F[fr].clone();
        const g = b.rec.gear;
        if (g) {
          if (g.axis === 'Z') {
            const spin = (g.k_yaw || 0) * dy + (g.k_jaw || 0) * dj;
            if (spin) m.multiply(T(g.cx!, g.cy!, 0)).multiply(Rz(spin)).multiply(T(-g.cx!, -g.cy!, 0));
          } else if (g.k_sh || g.k_el) {
            const spin = (g.k_sh || 0) * ds + (g.k_el || 0) * de;
            m.multiply(T(0, g.cy!, g.cz!)).multiply(Rx(spin)).multiply(T(0, -g.cy!, -g.cz!));
          }
        }
        if (b.rec.slide && dj) m.multiply(T(b.rec.slide.k_jaw * dj, 0, 0));
        m.multiply(F0inv[fr]).multiply(b.base);
        b.obj.matrix.copy(m);
        b.obj.matrixWorldNeedsUpdate = true;
      }
      const pair = D.samples[p.idx ?? 0].gap_pair || [];
      const hit = bodies.filter((b) =>
        pair.some((n) => b.rec.part === n || (n.startsWith(b.rec.part) && /^(Shoulder|Elbow)Motor/.test(n))),
      );
      for (const b of lastHi) for (const m of b.mats) m.emissive?.set('#000000');
      if (p.gap_mm < 3) for (const b of hit) for (const m of b.mats) m.emissive?.set('#b34d00');
      lastHi = hit;
      const upto = D.samples.slice(0, (p.idx ?? 0) + 1).map((s) => cad2w(s.tip));
      upto.push(cad2w(p.tip));
      trailGeo.setFromPoints(upto);
      tipDot.position.copy(cad2w(p.tip));
    };

    const readout = (p: Sample): Readout => {
      const i = Math.max(0, D.phases.findIndex((x) => x.name === p.phase));
      const end = tEnd();
      const loaded = (p.payload_g ?? 0) > 0;
      return {
        t: st.t,
        tEnd: end,
        playing: st.playing,
        phaseIdx: i,
        start: st.t <= 1e-6,
        done: st.t >= end - 1e-6,
        yaw: p.yaw,
        sh: p.sh,
        el: p.el,
        jawGap: (D.jaw_closed_gap ?? 1) + 2 * (p.jaw_dx ?? 0),
        tipZ: p.tip[2],
        mYaw: (Math.abs(p.yaw - D.stow.yaw) * (D.ratios.yaw ?? 4)) / 360,
        mSh: (Math.abs(p.sh - D.stow.sh) * D.ratios.shoulder) / 360,
        mEl: (Math.abs(p.el - D.stow.el) * D.ratios.elbow) / 360,
        tauSh: Math.abs(loaded ? p.tau_sh_200 : p.tau_sh_0),
        tauEl: Math.abs(loaded ? p.tau_el_200 : p.tau_el_0),
        tauSh200: Math.abs(p.tau_sh_200),
        tauEl200: Math.abs(p.tau_el_200),
        gap: p.gap_mm,
        gapPair: (D.samples[p.idx ?? 0].gap_pair || []).join(' ↔ '),
      };
    };

    const load = async () => {
      const res = await fetch(base + 'arm_v7_thin_sim.json');
      if (!res.ok) throw new Error(`sim data ${res.status}`);
      D = await res.json();
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.loadAsync(base + D.glb);
      if (disposed) return;
      const root = gltf.scene.children[0];
      scene.add(gltf.scene);
      const f0 = frames(D.stow);
      F0inv = Object.fromEntries(Object.entries(f0).map(([k, m]) => [k, m.clone().invert()]));
      // GLTFLoader sanitises node names (spaces -> _), so look bodies up the same way
      const byName: Record<string, BodyRec> = Object.fromEntries(
        Object.entries(D.bodies).map(([n, rec]) => [THREE.PropertyBinding.sanitizeNodeName(n), { ...rec, name: n }]),
      );
      for (const obj of [...root.children]) {
        const rec = byName[obj.name];
        if (!rec) continue;
        obj.matrixAutoUpdate = false;
        const mats: THREE.MeshStandardMaterial[] = [];
        obj.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh) {
            const mat = (mesh.material as THREE.MeshStandardMaterial).clone();
            mat.userData.opacity0 = mat.opacity;
            mesh.material = mat;
            mats.push(mat);
          }
        });
        bodies.push({ obj, rec, base: obj.matrix.clone(), mats });
      }
      setPhases(D.phases);
      setRatios(D.ratios);
      setAvail(D.available_Nm);
      api.current.D = D;
      setView('robot');
      // start partway into the unfold when idle so the first frame reads as an arm, then autoplay once visible
      setLoading(null);
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting) && st.t === 0) {
            st.playing = true;
            io.disconnect();
          }
        },
        { threshold: 0.4 },
      );
      io.observe(el);
    };

    let raf = 0;
    let prev = performance.now();
    let lastUi = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - prev) / 1000);
      prev = now;
      if (D && bodies.length) {
        if (st.playing) {
          st.t += dt * st.speed;
          if (st.t >= tEnd()) {
            st.t = tEnd();
            st.playing = false;
          }
        }
        const p = at(st.t);
        apply(p);
        if (follow) {
          const { c } = clusterWorld(follow.name, p);
          const d = c.clone().sub(follow.last);
          camera.position.add(d);
          controls.target.add(d);
          follow.last.copy(c);
        }
        if (now - lastUi > 66) {
          lastUi = now;
          setR(readout(p));
        }
      }
      controls.update();
      renderer.render(scene, camera);
    };
    raf = requestAnimationFrame(frame);

    load().catch((e) => {
      console.error(e);
      setLoading('Could not load the model: ' + e.message);
    });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
    };
  }, [base, height]);

  // timeline scrubbing
  const seek = (clientX: number) => {
    const segs = segsRef.current;
    const D = api.current.D;
    if (!segs || !D) return;
    const rect = segs.getBoundingClientRect();
    const u = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    api.current.state.t = u * D.samples[D.samples.length - 1].t;
  };
  const dragging = useRef(false);

  const togglePlay = () => {
    const s = api.current.state;
    const D = api.current.D;
    if (!D) return;
    if (s.t >= D.samples[D.samples.length - 1].t) s.t = 0;
    s.playing = !s.playing;
  };
  const restart = () => {
    api.current.state.t = 0;
    api.current.state.playing = false;
  };
  const pickSpeed = (v: number) => {
    api.current.state.speed = v;
    setSpeed(v);
  };

  const ph = r && phases[r.phaseIdx];
  const btn = (on: boolean): React.CSSProperties => ({
    padding: '0.3rem 0.62rem',
    borderRadius: '6px',
    border: `1px solid ${on ? '#2c5b7d' : 'rgba(148,163,184,0.3)'}`,
    background: on ? '#1d3a52' : 'transparent',
    color: '#e2e8f0',
    fontFamily: mono,
    fontSize: '11px',
    cursor: 'pointer',
  });
  const fmt = (v: number, d = 1) => (Math.abs(v) < 0.05 && d === 1 ? 0 : v).toFixed(d);

  const Bar = ({ need, alt, avail: a, label }: { need: number; alt: number; avail: number; label: string }) => {
    const frac = Math.min(1, need / a);
    const fa = Math.min(1, alt / a);
    const col = frac < 0.7 ? '#3f9a5e' : frac < 1 ? '#b8892b' : '#c0503c';
    return (
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: '#cbd5e1' }}>
          <span>{label}</span>
          <span>
            <b style={{ color: '#e2e8f0' }}>{need.toFixed(3)}</b>
            <span style={{ color: '#8b97a6' }}> / {a.toFixed(3)} N·m</span>
          </span>
        </div>
        <div
          style={{
            position: 'relative',
            height: '14px',
            background: '#0f1217',
            border: `1px solid ${line}`,
            borderRadius: '4px',
            margin: '3px 0 7px',
            overflow: 'hidden',
          }}
        >
          <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${frac * 100}%`, background: col }} />
          <div
            title="with 200 g in the jaws"
            style={{ position: 'absolute', top: 0, bottom: 0, width: '2px', left: `calc(${fa * 100}% - 1px)`, background: '#fff', opacity: 0.85 }}
          />
          <div style={{ position: 'absolute', right: '6px', top: 0, fontSize: '10px', lineHeight: '14px', color: '#e9eef4' }}>
            {Math.round(frac * 100)} %
          </div>
        </div>
      </div>
    );
  };

  const stat = (k: string, v: string) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.6rem', padding: '1px 0' }}>
      <span style={{ color: '#8b97a6' }}>{k}</span>
      <b style={{ color: '#e2e8f0', fontVariantNumeric: 'tabular-nums' }}>{v}</b>
    </div>
  );

  return (
    <div style={{ margin: '2rem 0', fontFamily: 'var(--font-body, system-ui, sans-serif)' }}>
      <div style={{ border: `1px solid var(--rule, ${line})`, borderRadius: '10px', overflow: 'hidden', background: '#12151a' }}>
        {/* header */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            padding: '0.6rem 0.9rem',
            borderBottom: `1px solid ${line}`,
            background: panelBg,
            color: '#e2e8f0',
            fontFamily: mono,
            fontSize: '11.5px',
          }}
        >
          <span style={{ letterSpacing: '0.06em', textTransform: 'uppercase' }}>
            Arm V7 · CAD unfold simulation · drag to orbit
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
            {VIEWS.map((v) => (
              <button key={v.key} type="button" style={btn(view === v.key)} onClick={() => api.current.setView?.(v.key)}>
                {v.label}
              </button>
            ))}
            <button type="button" style={btn(xray)} onClick={() => api.current.setXray?.(!xray)}>
              {xray ? 'X-ray: on' : 'X-ray: off'}
            </button>
          </div>
        </div>

        {/* viewport */}
        <div style={{ position: 'relative', width: '100%', height: `${height}px` }}>
          <div ref={mountRef} style={{ position: 'absolute', inset: 0 }} />
          {loading && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#94a3b8',
                fontFamily: mono,
                fontSize: '13px',
                pointerEvents: 'none',
              }}
            >
              {loading}
            </div>
          )}
          {r && (
            <div
              style={{
                position: 'absolute',
                left: '14px',
                top: '12px',
                maxWidth: 'min(460px, calc(100% - 28px))',
                background: 'rgba(18,21,26,.84)',
                border: `1px solid ${line}`,
                borderRadius: '10px',
                padding: '9px 13px',
                pointerEvents: 'none',
                color: '#d7dde5',
              }}
            >
              <div style={{ color: '#8b97a6', fontSize: '10.5px', letterSpacing: '.08em', textTransform: 'uppercase', fontFamily: mono }}>
                {r.done
                  ? 'Done'
                  : r.start
                    ? 'Stowed'
                    : `Step ${r.phaseIdx + 1} of ${phases.length} · ${ph?.var} ${ph?.deg_per_s.toFixed(1)}°/s`}
              </div>
              <div style={{ fontSize: '18px', fontWeight: 650, margin: '2px 0 3px' }}>
                {r.done ? '200 g lifted' : r.start ? 'Folded for driving' : ph?.title}
              </div>
              <div style={{ fontSize: '13px', lineHeight: 1.45, color: '#bfc8d3' }}>
                {r.done
                  ? `Jaws ${fmt(r.tipZ, 1)} mm off the floor with a 200 g payload.`
                  : r.start
                    ? 'Arm folded flat on the robot, 48.6 mm above the deck, gripper on its rest pad.'
                    : ph?.text}
              </div>
            </div>
          )}
        </div>

        {/* timeline */}
        <div style={{ padding: '0.6rem 0.9rem 0.5rem', borderTop: `1px solid ${line}`, background: panelBg, color: '#e2e8f0' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.4rem', marginBottom: '0.45rem' }}>
            <button type="button" style={{ ...btn(true), minWidth: '78px', fontSize: '12px' }} onClick={togglePlay}>
              {r?.playing ? '❚❚ Pause' : '▶ Play'}
            </button>
            <button type="button" style={btn(false)} onClick={restart}>
              ⟲ Stowed
            </button>
            <span style={{ color: '#8b97a6', fontFamily: mono, fontSize: '11px', marginLeft: '0.3rem' }}>speed</span>
            {[1, 4, 10].map((v) => (
              <button key={v} type="button" style={btn(speed === v)} onClick={() => pickSpeed(v)}>
                {v}×
              </button>
            ))}
            <span style={{ marginLeft: 'auto', color: '#8b97a6', fontFamily: mono, fontSize: '11px', fontVariantNumeric: 'tabular-nums' }}>
              {r ? `${r.t.toFixed(1)} s / ${r.tEnd.toFixed(1)} s real time` : ''}
            </span>
          </div>
          <div
            ref={segsRef}
            onPointerDown={(e) => {
              dragging.current = true;
              (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
              seek(e.clientX);
            }}
            onPointerMove={(e) => dragging.current && seek(e.clientX)}
            onPointerUp={() => (dragging.current = false)}
            style={{ position: 'relative', height: '22px', display: 'flex', borderRadius: '5px', overflow: 'hidden', cursor: 'pointer', touchAction: 'none' }}
          >
            {phases.map((p, i) => (
              <div
                key={p.name}
                title={p.title}
                style={{
                  flex: String(p.t1 - p.t0),
                  background: PHASE_COL[p.name] ?? '#64748b',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '10.5px',
                  color: '#10141a',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  borderRight: '1px solid rgba(0,0,0,.35)',
                }}
              >
                {i + 1}. {p.title}
              </div>
            ))}
            {r && (
              <div
                style={{
                  position: 'absolute',
                  top: '-3px',
                  bottom: '-3px',
                  width: '3px',
                  left: `calc(${((r.t / r.tEnd) * 100).toFixed(2)}% - 1px)`,
                  background: '#fff',
                  borderRadius: '2px',
                  boxShadow: '0 0 6px #000',
                  pointerEvents: 'none',
                }}
              />
            )}
          </div>
        </div>

        {/* readouts */}
        {r && ratios && avail && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '0.9rem 1.2rem',
              padding: '0.75rem 0.9rem 0.85rem',
              borderTop: `1px solid ${line}`,
              background: panelBg,
              fontSize: '12px',
              fontFamily: mono,
            }}
          >
            <div>
              <div style={{ color: '#8b97a6', fontSize: '10px', letterSpacing: '.08em', marginBottom: '4px' }}>JOINTS</div>
              {stat('Yaw', `${fmt(r.yaw)}°`)}
              {stat('Shoulder', `${fmt(r.sh)}°`)}
              {stat('Elbow', `${fmt(r.el)}°`)}
              {stat('Jaw opening', `${r.jawGap.toFixed(1)} mm`)}
              {stat('Jaw tip height', `${fmt(r.tipZ, 0)} mm`)}
            </div>
            <div>
              <div style={{ color: '#8b97a6', fontSize: '10px', letterSpacing: '.08em', marginBottom: '4px' }}>
                MOTOR TURNS SINCE STOWED
              </div>
              {stat(`Yaw (${(ratios.yaw ?? 4).toFixed(1)}:1)`, r.mYaw.toFixed(2))}
              {stat(`Shoulder (${ratios.shoulder.toFixed(1)}:1)`, r.mSh.toFixed(2))}
              {stat(`Elbow (${ratios.elbow.toFixed(1)}:1)`, r.mEl.toFixed(2))}
              <div style={{ color: '#8b97a6', fontSize: '10.5px', marginTop: '4px', lineHeight: 1.4 }}>
                28BYJ-48 steppers at 15 rpm.
              </div>
            </div>
            <div>
              <div style={{ color: '#8b97a6', fontSize: '10px', letterSpacing: '.08em', marginBottom: '4px' }}>TORQUE NEEDED / AVAILABLE</div>
              <Bar label="Shoulder" need={r.tauSh} alt={r.tauSh200} avail={avail.shoulder} />
              <Bar label="Elbow" need={r.tauEl} alt={r.tauEl200} avail={avail.elbow} />
              <div style={{ color: '#8b97a6', fontSize: '10.5px', lineHeight: 1.4 }}>White tick: with 200 g in the jaws.</div>
            </div>
            <div>
              <div style={{ color: '#8b97a6', fontSize: '10px', letterSpacing: '.08em', marginBottom: '4px' }}>NEAREST SWING-PAST GAP</div>
              <div
                style={{
                  fontSize: '20px',
                  fontWeight: 700,
                  color: r.gap < 0 ? '#e2735c' : r.gap < 2 ? '#e3b341' : '#59c07a',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {r.gap.toFixed(1)} mm
              </div>
              <div style={{ color: '#8b97a6', fontSize: '10.5px', lineHeight: 1.4, wordBreak: 'break-word' }}>{r.gapPair}</div>
              <div style={{ color: '#8b97a6', fontSize: '10.5px', lineHeight: 1.4, marginTop: '3px' }}>
                Parts under 3 mm apart glow orange.
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
