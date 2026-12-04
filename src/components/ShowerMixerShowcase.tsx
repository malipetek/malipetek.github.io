import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

type CameraPreset = 'hero' | 'controls' | 'internals' | 'outlets';

const PRESETS: Record<CameraPreset, { label: string; pos: [number, number, number]; target: [number, number, number] }> = {
  hero: { label: 'Hero 3/4', pos: [0.42, 0.14, 0.68], target: [0, 0.02, 0] },
  controls: { label: 'Front Controls', pos: [0.02, -0.18, 0.36], target: [0, -0.20, 0.04] },
  internals: { label: 'Tank Internals', pos: [0.08, 0.04, 0.48], target: [0, 0.02, 0.02] },
  outlets: { label: 'Bottom G1/2 Ports', pos: [0.16, -0.32, 0.38], target: [0, -0.22, 0.0] },
};

const STAGES = [
  {
    id: 1,
    tag: '01 / CAPTURE',
    title: 'Cold Pipe Slug Captured — Zero Cold Shock',
    waterPct: 42,
    tempC: 15.0,
    flowLpm: 0.0,
    wasteL: 0.0,
    color: '#2563eb',
    summary:
      'When you open the shower valve, the initial 2.5–3.0 L of standing 15 °C cold water from the hot pipe enters the bottom of the 5 L flat-oval tank and compresses the nitrogen cushion behind the EPDM bladder. The balanced Ø18 mm (180 N) wax spool keeps the shower head closed — zero cold shock, zero water down the drain.',
  },
  {
    id: 2,
    tag: '02 / MIXING',
    title: '65 °C Buoyant Plume Mixes via Vortex Baffles',
    waterPct: 78,
    tempC: 37.3,
    flowLpm: 0.0,
    wasteL: 0.0,
    color: '#f59e0b',
    summary:
      'Unmixed 65 °C boiler water enters at the bottom and naturally rises by buoyancy through the cold slug. Tie-stay baffles with 4 stamped vortex tabs spin up mixing so OpenFOAM 2-phase VOF CFD measures just -0.8 to +1.3 °C vertical stratification (σ = 3.0 °C).',
  },
  {
    id: 3,
    tag: '03 / RELEASE',
    title: '38 °C Reached — Perforated Standpipe Delivers Smooth Flow',
    waterPct: 92,
    tempC: 38.0,
    flowLpm: 13.8,
    wasteL: 0.0,
    color: '#10b981',
    summary:
      'At 34–40 °C, the submerged wax actuator opens the balanced 2-land spool into a standard off-the-shelf EN 1111 thermostatic cartridge downstream. Outgoing water is drawn 150 mm above the inlet through a 24-hole perforated standpipe, cutting hot/cold patch ripple by 14.9× (to ±0.35 °C).',
  },
  {
    id: 4,
    tag: '04 / OVERFLOW',
    title: 'Auto Cold-Purge (Only If Pipe Slug > 5 L)',
    waterPct: 98,
    tempC: 24.0,
    flowLpm: 4.8,
    wasteL: 1.9,
    color: '#06b6d4',
    summary:
      'If a distant boiler has an 8–10 L cold pipe run and the tank fills 100% before reaching 38 °C, inlet ΔP drops below 0.22 bar. A zero-electronics differential-pressure cartridge cracks open to bleed cold excess until hot water arrives, then locks shut mechanically at 38 °C.',
  },
  {
    id: 5,
    tag: '05 / ECO-FINISH',
    title: '30 s Warm Final Rinse Auto-Empties Tank (Zero Stagnation)',
    waterPct: 2,
    tempC: 38.0,
    flowLpm: 9.5,
    wasteL: 0.0,
    color: '#ea580c',
    summary:
      'Flipping the handle to FINISH shuts off wall mains while the compressed nitrogen cushion pushes the remaining ~4.7 L of warm 38 °C tank water through your shower head for a 30-second final rinse — leaving 0.06 L residual (zero Legionella stagnation, 0.0 L shutdown waste).',
  },
];

export default function ShowerMixerShowcase({
  modelUrl = '/projects/recovery-shower-mixer/shower_mixer.glb',
  compact = false,
}: {
  modelUrl?: string;
  compact?: boolean;
}) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const tankMeshesRef = useRef<THREE.Mesh[]>([]);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const autoRotateRef = useRef<boolean>(true);

  const [xray, setXray] = useState<boolean>(true);
  const [autoRotate, setAutoRotate] = useState<boolean>(true);
  const [preset, setPreset] = useState<CameraPreset>('hero');
  const [loading, setLoading] = useState<boolean>(true);
  const [stageIdx, setStageIdx] = useState<number>(1);

  useEffect(() => {
    autoRotateRef.current = autoRotate;
    if (controlsRef.current) controlsRef.current.autoRotate = autoRotate;
  }, [autoRotate]);

  useEffect(() => {
    for (const mesh of tankMeshesRef.current) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial || m instanceof THREE.MeshPhysicalMaterial) {
          m.transparent = xray;
          m.opacity = xray ? 0.22 : 1.0;
          m.depthWrite = !xray;
          m.needsUpdate = true;
        }
      }
    }
  }, [xray]);

  useEffect(() => {
    const el = mountRef.current;
    if (!el) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0f131a');

    const width = el.clientWidth || 720;
    const height = el.clientHeight || (compact ? 380 : 460);

    const camera = new THREE.PerspectiveCamera(36, width / height, 0.01, 20);
    camera.position.set(...PRESETS.hero.pos);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.25;
    el.innerHTML = '';
    el.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.target.set(...PRESETS.hero.target);
    controls.minDistance = 0.22;
    controls.maxDistance = 1.8;
    controls.autoRotate = autoRotateRef.current;
    controls.autoRotateSpeed = 1.1;
    controlsRef.current = controls;

    // Studio 3-point + hemisphere lighting so brushed 316L, chrome, copper & teal standpipe pop
    scene.add(new THREE.HemisphereLight(0xf0f6ff, 0x1e293b, 1.35));

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 2.4);
    keyLight.position.set(1.5, 2.2, 2.0);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 1.8);
    rimLight.position.set(-1.8, 1.0, -1.4);
    scene.add(rimLight);

    const fillLight = new THREE.DirectionalLight(0xffffff, 1.2);
    fillLight.position.set(0.0, -0.8, 1.8);
    scene.add(fillLight);

    // Subtle studio floor grid
    const grid = new THREE.GridHelper(1.2, 16, 0x334155, 0x1e293b);
    grid.position.y = -0.29;
    scene.add(grid);

    const loader = new GLTFLoader();
    loader.load(
      modelUrl,
      (gltf) => {
        const root = gltf.scene;
        const tanks: THREE.Mesh[] = [];
        root.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            const m = node as THREE.Mesh;
            if (m.name.toLowerCase().includes('tank')) {
              tanks.push(m);
              const mats = Array.isArray(m.material) ? m.material : [m.material];
              for (const mat of mats) {
                if (mat instanceof THREE.MeshStandardMaterial) {
                  mat.transparent = true;
                  mat.opacity = 0.22;
                  mat.depthWrite = false;
                }
              }
            }
          }
        });
        tankMeshesRef.current = tanks;
        scene.add(root);
        setLoading(false);
      },
      undefined,
      () => setLoading(false),
    );

    const onResize = () => {
      if (!mountRef.current) return;
      const w = mountRef.current.clientWidth || 720;
      const h = mountRef.current.clientHeight || (compact ? 380 : 460);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      controls.dispose();
      renderer.dispose();
    };
  }, [modelUrl, compact]);

  const applyPreset = (key: CameraPreset) => {
    setPreset(key);
    setAutoRotate(false);
    if (key === 'internals') setXray(true);
    const p = PRESETS[key];
    if (cameraRef.current && controlsRef.current) {
      cameraRef.current.position.set(...p.pos);
      controlsRef.current.target.set(...p.target);
      controlsRef.current.update();
    }
  };

  const activeStage = STAGES[stageIdx];

  return (
    <div style={{ margin: '2rem 0', fontFamily: 'var(--font-body, system-ui, sans-serif)' }}>
      {/* Interactive 3D CAD Viewport */}
      <div
        style={{
          border: '1px solid var(--rule, rgba(148,163,184,0.28))',
          borderRadius: '10px',
          overflow: 'hidden',
          background: '#0f131a',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            padding: '0.65rem 0.9rem',
            borderBottom: '1px solid rgba(148,163,184,0.2)',
            background: '#141923',
            color: '#e2e8f0',
            fontFamily: 'var(--font-mono, ui-monospace, monospace)',
            fontSize: '12px',
          }}
        >
          <span style={{ letterSpacing: '0.06em', textTransform: 'uppercase' }}>
            Interactive 3D CAD · Drag to orbit · Scroll to zoom
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
            <button
              type="button"
              onClick={() => setXray((v) => !v)}
              style={{
                padding: '0.3rem 0.65rem',
                borderRadius: '6px',
                border: '1px solid rgba(148,163,184,0.35)',
                background: xray ? '#0ea5e9' : 'transparent',
                color: xray ? '#0b1120' : '#e2e8f0',
                fontWeight: 600,
                cursor: 'pointer',
                fontSize: '11px',
              }}
            >
              {xray ? 'X-Ray Tank: ON' : 'Solid 316L Shell'}
            </button>
            <button
              type="button"
              onClick={() => setAutoRotate((v) => !v)}
              style={{
                padding: '0.3rem 0.65rem',
                borderRadius: '6px',
                border: '1px solid rgba(148,163,184,0.35)',
                background: autoRotate ? 'rgba(249,115,22,0.22)' : 'transparent',
                color: '#e2e8f0',
                cursor: 'pointer',
                fontSize: '11px',
              }}
            >
              {autoRotate ? 'Spin: ON' : 'Spin: OFF'}
            </button>
          </div>
        </div>

        <div style={{ position: 'relative', width: '100%', height: compact ? '380px' : '460px' }}>
          <div ref={mountRef} style={{ width: '100%', height: '100%' }} />
          {loading && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#94a3b8',
                fontFamily: 'var(--font-mono, monospace)',
                fontSize: '13px',
                pointerEvents: 'none',
              }}
            >
              Loading 3D CAD assembly (800 KB GLB)...
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            padding: '0.6rem 0.9rem',
            borderTop: '1px solid rgba(148,163,184,0.2)',
            background: '#141923',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
            {(Object.keys(PRESETS) as CameraPreset[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => applyPreset(k)}
                style={{
                  padding: '0.28rem 0.6rem',
                  borderRadius: '5px',
                  border: '1px solid rgba(148,163,184,0.3)',
                  background: preset === k ? '#e2e8f0' : 'transparent',
                  color: preset === k ? '#0f172a' : '#cbd5e1',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: '11px',
                  cursor: 'pointer',
                }}
              >
                {PRESETS[k].label}
              </button>
            ))}
          </div>
          <span
            style={{
              color: '#94a3b8',
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: '11px',
            }}
          >
            Teal: Perforated Exit Standpipe · Copper: Wax Valve · Blue: Vortex Baffles
          </span>
        </div>
      </div>

      {/* Interactive 5-Stage Physics Visualizer */}
      {!compact && (
        <div
          style={{
            marginTop: '1.5rem',
            border: '1px solid var(--rule, rgba(148,163,184,0.28))',
            borderRadius: '10px',
            padding: '1.1rem',
            background: 'rgba(15, 19, 26, 0.04)',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.4rem',
              marginBottom: '1rem',
            }}
          >
            {STAGES.map((st, idx) => (
              <button
                key={st.id}
                type="button"
                onClick={() => setStageIdx(idx)}
                style={{
                  padding: '0.35rem 0.7rem',
                  borderRadius: '6px',
                  border: '1px solid var(--rule, rgba(148,163,184,0.35))',
                  background: stageIdx === idx ? st.color : 'transparent',
                  color: stageIdx === idx ? '#ffffff' : 'inherit',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: '11px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {st.tag}
              </button>
            ))}
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(170px, 210px) 1fr',
              gap: '1.25rem',
              alignItems: 'center',
            }}
          >
            {/* Live Tank Cross-Section SVG */}
            <svg viewBox="0 0 180 230" style={{ width: '100%', maxWidth: '200px', height: 'auto', display: 'block', margin: '0 auto' }}>
              {/* 316L flat-oval shell */}
              <rect x="26" y="14" width="128" height="176" rx="34" fill="#111827" stroke="#64748b" strokeWidth="4" />
              {/* Nitrogen gas cushion */}
              <text x="90" y="38" textAnchor="middle" fill="#94a3b8" fontSize="9" fontFamily="monospace">
                N2 CUSHION
              </text>
              {/* Animated liquid column */}
              <clipPath id="tankClip">
                <rect x="30" y="18" width="120" height="168" rx="30" />
              </clipPath>
              <g clipPath="url(#tankClip)">
                <rect
                  x="30"
                  y={186 - activeStage.waterPct * 1.45}
                  width="120"
                  height={activeStage.waterPct * 1.45}
                  fill={activeStage.color}
                  opacity="0.72"
                  style={{ transition: 'all 0.45s ease' }}
                />
                {/* EPDM diaphragm line */}
                <rect
                  x="30"
                  y={182 - activeStage.waterPct * 1.45}
                  width="120"
                  height="6"
                  fill="#0f172a"
                  stroke="#e2e8f0"
                  strokeWidth="1"
                  style={{ transition: 'all 0.45s ease' }}
                />
                {/* Two tie-stay baffles */}
                <rect x="64" y="64" width="4" height="108" fill="#cbd5e1" opacity="0.7" />
                <rect x="112" y="64" width="4" height="108" fill="#cbd5e1" opacity="0.7" />
                {/* Internal perforated exit standpipe */}
                <rect x="86" y="88" width="8" height="100" rx="3" fill="#14b8a6" />
                <circle cx="90" cy="100" r="1.5" fill="#0f172a" />
                <circle cx="90" cy="112" r="1.5" fill="#0f172a" />
                <circle cx="90" cy="124" r="1.5" fill="#0f172a" />
                {/* Copper wax bulb */}
                <rect x="84" y="160" width="12" height="26" rx="4" fill="#d97706" />
              </g>
              {/* Brass manifold bar */}
              <rect x="20" y="192" width="140" height="22" rx="6" fill="#94a3b8" stroke="#475569" strokeWidth="2" />
              <circle cx="90" cy="203" r="8" fill="#1e293b" stroke="#f87171" strokeWidth="2" />
              <text x="90" y="206" textAnchor="middle" fill="#ffffff" fontSize="6" fontFamily="monospace">
                38°
              </text>
            </svg>

            <div>
              <h3 style={{ margin: '0 0 0.45rem', fontSize: '1.15rem' }}>{activeStage.title}</h3>
              <p style={{ margin: '0 0 0.9rem', fontSize: '0.95rem', lineHeight: 1.55, opacity: 0.88 }}>
                {activeStage.summary}
              </p>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                  gap: '0.5rem',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: '12px',
                }}
              >
                <div style={{ padding: '0.45rem 0.55rem', border: '1px solid var(--rule, rgba(148,163,184,0.28))', borderRadius: '6px' }}>
                  <div style={{ fontSize: '10px', opacity: 0.65 }}>TANK TEMP</div>
                  <strong>{activeStage.tempC.toFixed(1)} °C</strong>
                </div>
                <div style={{ padding: '0.45rem 0.55rem', border: '1px solid var(--rule, rgba(148,163,184,0.28))', borderRadius: '6px' }}>
                  <div style={{ fontSize: '10px', opacity: 0.65 }}>FILL LEVEL</div>
                  <strong>{activeStage.waterPct}%</strong>
                </div>
                <div style={{ padding: '0.45rem 0.55rem', border: '1px solid var(--rule, rgba(148,163,184,0.28))', borderRadius: '6px' }}>
                  <div style={{ fontSize: '10px', opacity: 0.65 }}>OUTLET FLOW</div>
                  <strong>{activeStage.flowLpm.toFixed(1)} L/m</strong>
                </div>
                <div style={{ padding: '0.45rem 0.55rem', border: '1px solid var(--rule, rgba(148,163,184,0.28))', borderRadius: '6px' }}>
                  <div style={{ fontSize: '10px', opacity: 0.65 }}>WATER WASTED</div>
                  <strong>{activeStage.wasteL.toFixed(1)} L</strong>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
