/* =================================================================
   360 Video Compression & Viewport Quality Analyzer  —  app.js
   - Dual Three.js 360 viewports (original vs compressed) sharing view dir
   - In-browser compression simulation (QP-scaled block downsample)
   - Live PSNR / WS-PSNR / Viewport-PSNR / SSIM on a downsampled buffer
   - Jet-colormap distortion heatmap + 2D ERP minimap w/ viewport box
   - Chart.js rolling time-series of quality metrics
   ================================================================= */
'use strict';

// ---------- canvas resolutions ----------
const ERP_W = 1024, ERP_H = 512;   // full-res display textures
const DS_W = 256,  DS_H = 128;     // downsampled working buffer (report: 256x128)

// ---------- shared state ----------
const state = {
  mode: 'simulator',
  codec: 'h265',
  qp: 28,
  fov: 90,
  playing: true,
  lon: 0, lat: 0,          // view direction (deg) = yaw / pitch
  dragging: false,
  px: 0, py: 0,
  t: 0,                    // animation clock (s)
  loadedMetrics: null,     // metrics.json frames[] if provided
  hasCompVideo: false,
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const srcCanvas = $('srcCanvas');  srcCanvas.width = ERP_W;  srcCanvas.height = ERP_H;
const compFull  = $('compFull');   compFull.width  = ERP_W;  compFull.height  = ERP_H;
const heatCanvas = $('heatCanvas');
const mapCanvas  = $('mapCanvas');
const srcVideo   = $('srcVideo');
const compVideoEl = $('compVideoEl');

const srcCtx  = srcCanvas.getContext('2d', { willReadFrequently: true });
const compCtx = compFull.getContext('2d', { willReadFrequently: true });
const heatCtx = heatCanvas.getContext('2d');
const mapCtx  = mapCanvas.getContext('2d');

// small offscreen buffers for downsample/metrics
const dsOrig = makeCanvas(DS_W, DS_H), dsComp = makeCanvas(DS_W, DS_H);
const dsOrigCtx = dsOrig.getContext('2d', { willReadFrequently: true });
const dsCompCtx = dsComp.getContext('2d', { willReadFrequently: true });

function makeCanvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

// precompute WS cos-latitude weights for the DS buffer
const wsWeights = new Float32Array(DS_H);
let wsWeightSum = 0;
for (let y = 0; y < DS_H; y++) {
  const theta = (y - (DS_H - 1) / 2) * (Math.PI / DS_H);
  wsWeights[y] = Math.cos(theta);
  wsWeightSum += wsWeights[y] * DS_W;
}

// =================================================================
//  THREE.JS  — two inside-out spheres sharing the view direction
// =================================================================
function makeViewport(el, canvas) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
  } catch (err) {
    console.error('WebGL unavailable for viewport:', err.message);
    el.innerHTML = '<div style="display:grid;place-items:center;height:100%;color:#8a96b4;font-size:13px">WebGL unavailable</div>';
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  el.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(state.fov, 2, 0.1, 1100);

  const geo = new THREE.SphereGeometry(500, 60, 40);
  geo.scale(-1, 1, 1); // view from inside
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  const mesh = new THREE.Mesh(geo, mat);
  scene.add(mesh);

  return { el, renderer, scene, camera, tex };
}

const vpOrig = makeViewport($('viewOrig'), srcCanvas);
const vpComp = makeViewport($('viewComp'), compFull);

function resizeRenderers() {
  for (const vp of [vpOrig, vpComp]) {
    if (!vp) continue;
    const w = vp.el.clientWidth, h = vp.el.clientHeight;
    if (w === 0 || h === 0) continue;
    vp.renderer.setSize(w, h, false);
    vp.camera.aspect = w / h;
    vp.camera.updateProjectionMatrix();
  }
}
window.addEventListener('resize', resizeRenderers);

// update both cameras to look at the shared (lon,lat) direction
function updateCameras() {
  const phi   = THREE.MathUtils.degToRad(90 - state.lat);
  const theta = THREE.MathUtils.degToRad(state.lon);
  const tx = 500 * Math.sin(phi) * Math.cos(theta);
  const ty = 500 * Math.cos(phi);
  const tz = 500 * Math.sin(phi) * Math.sin(theta);
  for (const vp of [vpOrig, vpComp]) {
    if (!vp) continue;
    vp.camera.fov = state.fov;
    vp.camera.updateProjectionMatrix();
    vp.camera.lookAt(tx, ty, tz);
  }
}

// ---------- shared drag-to-look on both viewports ----------
function attachLook(el) {
  el.addEventListener('pointerdown', (e) => {
    state.dragging = true; state.px = e.clientX; state.py = e.clientY;
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!state.dragging) return;
    state.lon -= (e.clientX - state.px) * 0.18;
    state.lat += (e.clientY - state.py) * 0.18;
    state.lat = Math.max(-85, Math.min(85, state.lat));
    if (state.lon > 180) state.lon -= 360;
    if (state.lon < -180) state.lon += 360;
    state.px = e.clientX; state.py = e.clientY;
  });
  const stop = () => { state.dragging = false; };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointerleave', stop);
}
attachLook($('viewOrig'));
attachLook($('viewComp'));

// =================================================================
//  SYNTHETIC ERP TEST PATTERN  (animated, drawn into srcCanvas)
// =================================================================
const landmarks = [
  { lon: -120, lat:  20, c: '#ff5d73', label: 'A' },
  { lon:  -40, lat: -30, c: '#5be0a0', label: 'B' },
  { lon:   30, lat:  45, c: '#5b8cff', label: 'C' },
  { lon:  110, lat: -10, c: '#ffd24a', label: 'D' },
  { lon:  165, lat:  15, c: '#c78bff', label: 'E' },
];

function erpX(lon) { return ((lon + 180) / 360) * ERP_W; }
function erpY(lat) { return ((90 - lat) / 180) * ERP_H; }

function drawSynthetic(ctx, t) {
  // sky-to-ground vertical gradient
  const g = ctx.createLinearGradient(0, 0, 0, ERP_H);
  g.addColorStop(0.0, '#0a1430');
  g.addColorStop(0.5, '#13325e');
  g.addColorStop(0.5, '#0e3b2e');
  g.addColorStop(1.0, '#06140e');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, ERP_W, ERP_H);

  // equatorial high-frequency checkerboard band (stresses WS weighting)
  const band = 70, cy = ERP_H / 2, cs = 16;
  for (let y = cy - band; y < cy + band; y += cs) {
    for (let x = 0; x < ERP_W; x += cs) {
      if (((x / cs) + (Math.floor((y - (cy - band)) / cs))) % 2 === 0) {
        ctx.fillStyle = 'rgba(255,255,255,0.16)';
        ctx.fillRect(x, y, cs, cs);
      }
    }
  }

  // longitude / latitude grid
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.lineWidth = 1;
  for (let lon = -180; lon <= 180; lon += 30) {
    const x = erpX(lon); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, ERP_H); ctx.stroke();
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const y = erpY(lat); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(ERP_W, y); ctx.stroke();
  }

  // moving "sun" — orbits in longitude
  const sunLon = ((t * 30 + 180) % 360) - 180;
  const sx = erpX(sunLon), sy = erpY(35);
  const sun = ctx.createRadialGradient(sx, sy, 4, sx, sy, 60);
  sun.addColorStop(0, '#fff7d6'); sun.addColorStop(1, 'rgba(255,210,74,0)');
  ctx.fillStyle = sun; ctx.beginPath(); ctx.arc(sx, sy, 60, 0, Math.PI * 2); ctx.fill();

  // colored landmark blocks (gently pulsing)
  for (const m of landmarks) {
    const s = 46 + Math.sin(t * 2 + m.lon) * 6;
    const x = erpX(m.lon), y = erpY(m.lat);
    ctx.fillStyle = m.c;
    ctx.fillRect(x - s / 2, y - s / 2, s, s);
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.font = 'bold 22px Segoe UI';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(m.label, x, y);
  }

  // polar caps (will be de-weighted by WS-PSNR)
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.fillRect(0, 0, ERP_W, 40);
  ctx.fillRect(0, ERP_H - 40, ERP_W, 40);
}

// =================================================================
//  COMPRESSION SIMULATION  (QP-scaled block downsample)
// =================================================================
// map QP(0..51) + codec to an integer block factor; H.265 ~ more efficient
function blockFactor() {
  const eff = state.codec === 'h265' ? 0.62 : 0.85; // HEVC keeps more detail per QP
  return Math.max(1, Math.round((state.qp / 3) * eff));
}
// QP-scaled quantization step (color banding) — the dominant visible artifact
function quantStep() {
  const eff = state.codec === 'h265' ? 0.7 : 1.0;
  return Math.max(1, Math.round((state.qp / 2.5) * eff));
}

function simulateCompression() {
  const f = blockFactor();
  const lw = Math.max(2, Math.round(ERP_W / f));
  const lh = Math.max(2, Math.round(ERP_H / f));
  // 1. downscale (smooth) -> coarse-block representation
  const tmp = makeCanvas(lw, lh);
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(srcCanvas, 0, 0, lw, lh);

  // 2. quantize colour channels (simulates transform-coefficient quantization)
  const step = quantStep();
  if (step > 1) {
    const id = tctx.getImageData(0, 0, lw, lh);
    const d = id.data, h = step / 2;
    for (let i = 0; i < d.length; i += 4) {
      d[i]     = Math.min(255, Math.round((d[i]     + h) / step) * step);
      d[i + 1] = Math.min(255, Math.round((d[i + 1] + h) / step) * step);
      d[i + 2] = Math.min(255, Math.round((d[i + 2] + h) / step) * step);
    }
    tctx.putImageData(id, 0, 0);
  }

  // 3. upscale with nearest-neighbour -> blocky reconstruction
  compCtx.imageSmoothingEnabled = false;
  compCtx.clearRect(0, 0, ERP_W, ERP_H);
  compCtx.drawImage(tmp, 0, 0, lw, lh, 0, 0, ERP_W, ERP_H);
}

// =================================================================
//  METRICS  — computed on the 256x128 downsampled buffers
// =================================================================
function computeMetrics() {
  dsOrigCtx.imageSmoothingEnabled = true; dsCompCtx.imageSmoothingEnabled = true;
  dsOrigCtx.drawImage(srcCanvas, 0, 0, DS_W, DS_H);
  dsCompCtx.drawImage(state.hasCompVideo ? compVideoEl : compFull, 0, 0, DS_W, DS_H);

  const a = dsOrigCtx.getImageData(0, 0, DS_W, DS_H).data;
  const b = dsCompCtx.getImageData(0, 0, DS_W, DS_H).data;

  let sse = 0, wsse = 0;
  // viewport bounding box in DS coords
  const vb = viewportBox();
  let vSse = 0, vN = 0;

  // SSIM (global luminance means/vars/cov)
  let muA = 0, muB = 0;
  const N = DS_W * DS_H;

  for (let y = 0; y < DS_H; y++) {
    const w = wsWeights[y];
    for (let x = 0; x < DS_W; x++) {
      const i = (y * DS_W + x) * 4;
      const dr = a[i] - b[i], dg = a[i + 1] - b[i + 1], db = a[i + 2] - b[i + 2];
      const e = dr * dr + dg * dg + db * db;     // summed over 3 channels
      sse += e;
      wsse += e * w;
      const la = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
      const lb = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
      muA += la; muB += lb;
      if (inBox(x, y, vb)) { vSse += e; vN++; }
    }
  }

  const mse = sse / (N * 3);
  const wmse = wsse / (wsWeightSum * 3);
  const vmse = vN ? vSse / (vN * 3) : mse;

  // second SSIM pass for variance/covariance on luminance
  muA /= N; muB /= N;
  let vA = 0, vB = 0, cov = 0;
  for (let y = 0; y < DS_H; y++) {
    for (let x = 0; x < DS_W; x++) {
      const i = (y * DS_W + x) * 4;
      const la = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
      const lb = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
      vA += (la - muA) ** 2; vB += (lb - muB) ** 2; cov += (la - muA) * (lb - muB);
    }
  }
  vA /= N; vB /= N; cov /= N;
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
  const ssim = ((2 * muA * muB + C1) * (2 * cov + C2)) /
               ((muA * muA + muB * muB + C1) * (vA + vB + C2));

  return {
    psnr:  toPSNR(mse),
    wspsnr: toPSNR(wmse),
    vpsnr: toPSNR(vmse),
    ssim: Math.max(0, Math.min(1, ssim)),
  };
}

function toPSNR(mse) { return mse <= 1e-9 ? 100 : 10 * Math.log10((255 * 255) / mse); }

// viewport bounding box in DS coords (with x wraparound flag)
function viewportBox() {
  const aspect = 2; // viewport ~ square-ish; use fov for both extents
  const halfV = state.fov / 2;
  const halfH = Math.min(170, state.fov / 2 * 1.4);
  const y0 = clampY(erpDS_Y(state.lat + halfV));
  const y1 = clampY(erpDS_Y(state.lat - halfV));
  const cx = erpDS_X(state.lon);
  const halfW = (halfH / 360) * DS_W;
  return { yTop: Math.min(y0, y1), yBot: Math.max(y0, y1), cx, halfW };
}
function erpDS_X(lon) { return ((lon + 180) / 360) * DS_W; }
function erpDS_Y(lat) { return ((90 - lat) / 180) * DS_H; }
function clampY(v) { return Math.max(0, Math.min(DS_H - 1, v)); }
function inBox(x, y, vb) {
  if (y < vb.yTop || y > vb.yBot) return false;
  let dx = Math.abs(x - vb.cx);
  dx = Math.min(dx, DS_W - dx); // wrap
  return dx <= vb.halfW;
}

// =================================================================
//  HEATMAP  (Jet colormap on amplified |diff|)
// =================================================================
const heatBuf = heatCtx.createImageData(heatCanvas.width, heatCanvas.height);
function drawHeatmap() {
  // reuse the DS buffers already filled by computeMetrics
  const a = dsOrigCtx.getImageData(0, 0, DS_W, DS_H).data;
  const b = dsCompCtx.getImageData(0, 0, DS_W, DS_H).data;
  const small = makeCanvas(DS_W, DS_H);
  const sctx = small.getContext('2d');
  const img = sctx.createImageData(DS_W, DS_H);
  for (let p = 0; p < DS_W * DS_H; p++) {
    const i = p * 4;
    const d = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
    const v = Math.min(255, d * 8); // amplify x8 (matches backend)
    const [r, gg, bb] = jet(v / 255);
    img.data[i] = r; img.data[i + 1] = gg; img.data[i + 2] = bb; img.data[i + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);
  heatCtx.imageSmoothingEnabled = true;
  heatCtx.drawImage(small, 0, 0, heatCanvas.width, heatCanvas.height);
  drawViewportRect(heatCtx, heatCanvas);
}

// Jet colormap (blue -> cyan -> green -> yellow -> red)
function jet(t) {
  const v = Math.max(0, Math.min(1, t));
  const r = Math.round(255 * clamp01(1.5 - Math.abs(4 * v - 3)));
  const g = Math.round(255 * clamp01(1.5 - Math.abs(4 * v - 2)));
  const b = Math.round(255 * clamp01(1.5 - Math.abs(4 * v - 1)));
  return [r, g, b];
}
function clamp01(x) { return Math.max(0, Math.min(1, x)); }

// =================================================================
//  2D ERP MINIMAP  with viewport box
// =================================================================
function drawMinimap() {
  mapCtx.imageSmoothingEnabled = true;
  mapCtx.drawImage(compFull, 0, 0, mapCanvas.width, mapCanvas.height);
  drawViewportRect(mapCtx, mapCanvas);
}

function drawViewportRect(ctx, canvas) {
  const W = canvas.width, H = canvas.height;
  const halfV = state.fov / 2;
  const halfH = Math.min(170, state.fov / 2 * 1.4);
  const yTop = ((90 - (state.lat + halfV)) / 180) * H;
  const yBot = ((90 - (state.lat - halfV)) / 180) * H;
  const cx = ((state.lon + 180) / 360) * W;
  const halfW = (halfH / 360) * W;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  // draw with horizontal wrap (two rects if crossing seam)
  drawWrapRect(ctx, cx - halfW, yTop, halfW * 2, yBot - yTop, W);
  ctx.setLineDash([]);
}
function drawWrapRect(ctx, x, y, w, h, W) {
  ctx.strokeRect(x, y, w, h);
  if (x < 0) ctx.strokeRect(x + W, y, w, h);
  if (x + w > W) ctx.strokeRect(x - W, y, w, h);
}

// =================================================================
//  CHART.JS  rolling time-series & static Rate-Distortion curve
// =================================================================
const MAXPTS = 80;
const chart = new Chart($('metricChart').getContext('2d'), {
  type: 'line',
  data: {
    labels: [],
    datasets: [
      mkDS('V-PSNR', '#d32f2f'),
      mkDS('WS-PSNR', '#2e7d32'),
      mkDS('PSNR', '#1565c0'),
    ],
  },
  options: {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { intersect: false, mode: 'index' },
    scales: {
      x: { ticks: { color: '#6b7280', maxTicksLimit: 8 }, grid: { color: 'rgba(16,24,40,0.06)' } },
      y: { title: { display: true, text: 'dB', color: '#6b7280' },
           ticks: { color: '#6b7280' }, grid: { color: 'rgba(16,24,40,0.07)' },
           suggestedMin: 20, suggestedMax: 50 },
    },
    plugins: { legend: { labels: { color: '#1b2030', usePointStyle: true, boxWidth: 8 } } },
  },
});

const rdChart = new Chart($('rdChart').getContext('2d'), {
  type: 'line',
  data: {
    datasets: [
      {
        label: 'H.265 (HEVC)',
        data: [
          { x: 1.9, y: 34.1 },
          { x: 3.8, y: 37.5 },
          { x: 8.2, y: 41.2 }
        ],
        borderColor: '#2e7d32',
        backgroundColor: 'rgba(46, 125, 50, 0.1)',
        borderWidth: 2,
        pointRadius: 5,
        pointHoverRadius: 7,
        fill: false,
        tension: 0.2
      },
      {
        label: 'H.264 (AVC)',
        data: [
          { x: 2.8, y: 31.9 },
          { x: 5.9, y: 35.4 },
          { x: 12.5, y: 39.8 }
        ],
        borderColor: '#d32f2f',
        backgroundColor: 'rgba(211, 47, 47, 0.1)',
        borderWidth: 2,
        pointRadius: 5,
        pointHoverRadius: 7,
        fill: false,
        tension: 0.2
      }
    ]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: {
      legend: { labels: { color: '#1b2030', usePointStyle: true, boxWidth: 8 } }
    },
    scales: {
      x: {
        type: 'linear',
        title: { display: true, text: 'Bitrate (Mbps)', color: '#6b7280' },
        ticks: { color: '#6b7280' },
        grid: { color: 'rgba(16,24,40,0.06)' },
        suggestedMin: 0,
        suggestedMax: 14
      },
      y: {
        title: { display: true, text: 'WS-PSNR (dB)', color: '#6b7280' },
        ticks: { color: '#6b7280' },
        grid: { color: 'rgba(16,24,40,0.07)' },
        suggestedMin: 25,
        suggestedMax: 45
      }
    }
  }
});
function mkDS(label, color) {
  return { label, data: [], borderColor: color, backgroundColor: color + '33',
           borderWidth: 2, pointRadius: 0, tension: 0.3, fill: false };
}
let chartTick = 0;
function pushChart(m) {
  chartTick++;
  chart.data.labels.push(chartTick);
  chart.data.datasets[0].data.push(m.vpsnr);
  chart.data.datasets[1].data.push(m.wspsnr);
  chart.data.datasets[2].data.push(m.psnr);
  if (chart.data.labels.length > MAXPTS) {
    chart.data.labels.shift();
    chart.data.datasets.forEach((d) => d.data.shift());
  }
  chart.update();
}

// =================================================================
//  BITRATE / COMPRESSION-RATIO ESTIMATE  (illustrative model)
// =================================================================
function estimateRate() {
  // 4K ERP uncompressed reference ~ 250 Mbps (from report).
  // Bitrate model fits the report's R-D table: ~halves per +6 QP;
  // H.264 needs ~1.55x the bitrate of H.265 at matched QP.
  const REF = 250;
  const b265 = 8.2 * Math.pow(2, (22 - state.qp) / 6);
  const bitrate = Math.max(0.3, b265 * (state.codec === 'h264' ? 1.55 : 1.0));
  const ratio = REF / bitrate;
  return { bitrate, ratio };
}

// =================================================================
//  SOURCE FRAME PRODUCTION per mode
// =================================================================
function drawSourceFrame() {
  if (state.mode === 'simulator') {
    drawSynthetic(srcCtx, state.t);
  } else {
    // upload / results: pull current frame from <video> if ready
    const v = srcVideo;
    if (v.readyState >= 2 && v.videoWidth > 0) {
      srcCtx.drawImage(v, 0, 0, ERP_W, ERP_H);
    }
  }
}

// =================================================================
//  MAIN LOOP
// =================================================================
let last = performance.now();
function loop(now) {
  const dt = (now - last) / 1000; last = now;
  if (state.playing) state.t += dt;

  drawSourceFrame();

  if (state.hasCompVideo) {
    // real compressed video: keep it roughly in sync & draw to compFull
    if (compVideoEl.readyState >= 2) compCtx.drawImage(compVideoEl, 0, 0, ERP_W, ERP_H);
    $('compTag').textContent = 'decoded';
  } else {
    simulateCompression();
    $('compTag').textContent = 'simulated';
  }

  // metrics + visuals throttled to ~12 fps to save CPU
  metricsAccum += dt;
  if (metricsAccum >= 0.08) {
    metricsAccum = 0;
    // sampleLoadedMetrics() also fills the DS buffers (via computeMetrics) so
    // the live heatmap stays valid even when JSON metrics drive the readout.
    const m = state.loadedMetrics ? sampleLoadedMetrics() : computeMetrics();
    drawHeatmap();
    drawMinimap();
    updateReadout(m);
    pushChart(m);
  }

  updateCameras();
  for (const vp of [vpOrig, vpComp]) {
    if (!vp) continue;
    vp.tex.needsUpdate = true;
    vp.renderer.render(vp.scene, vp.camera);
  }

  requestAnimationFrame(loop);
}
let metricsAccum = 0;

function sampleLoadedMetrics() {
  const frames = state.loadedMetrics;
  const t = (state.mode !== 'simulator' && srcVideo.duration) ? srcVideo.currentTime : state.t;
  // nearest frame by time
  let best = frames[0], bd = Infinity;
  for (const fr of frames) {
    const d = Math.abs((fr.time ?? 0) - t);
    if (d < bd) { bd = d; best = fr; }
  }
  return {
    psnr: best.psnr ?? 0,
    wspsnr: best.ws_psnr ?? 0,
    vpsnr: computeMetrics().vpsnr, // viewport still computed live from frames
    ssim: best.ssim ?? 0,
  };
}

function updateReadout(m) {
  $('mVpsnr').textContent  = m.vpsnr.toFixed(2);
  $('mWspsnr').textContent = m.wspsnr.toFixed(2);
  $('mPsnr').textContent   = m.psnr.toFixed(2);
  $('mSsim').textContent   = m.ssim.toFixed(4);
  const r = estimateRate();
  $('mBitrate').textContent = r.bitrate.toFixed(1);
  $('mRatio').textContent   = r.ratio.toFixed(1);
  $('mYaw').textContent   = Math.round(state.lon);
  $('mPitch').textContent = Math.round(state.lat);
}

// =================================================================
//  UI WIRING
// =================================================================
$('qpSlider').addEventListener('input', (e) => { state.qp = +e.target.value; $('qpVal').textContent = state.qp; });
$('fovSlider').addEventListener('input', (e) => { state.fov = +e.target.value; $('fovVal').textContent = state.fov; });

$('codecSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn'); if (!btn) return;
  state.codec = btn.dataset.codec;
  [...$('codecSeg').children].forEach((c) => c.classList.toggle('active', c === btn));
});

$('playPauseBtn').addEventListener('click', () => {
  state.playing = !state.playing;
  $('playPauseBtn').textContent = state.playing ? 'Pause' : 'Play';
  if (state.mode !== 'simulator') {
    state.playing ? srcVideo.play() : srcVideo.pause();
    if (state.hasCompVideo) state.playing ? compVideoEl.play() : compVideoEl.pause();
  }
});

// mode switching
function setActiveMode(mode) {
  state.mode = mode;
  [...$('modeSwitch').children].forEach((c) => c.classList.toggle('active', c.dataset.mode === mode));
  $('uploadGroup').classList.toggle('hidden', mode !== 'upload');
  $('resultsGroup').classList.toggle('hidden', mode !== 'results');
  // codec/qp only meaningful for sim & upload (live simulation)
  $('codecGroup').classList.toggle('hidden', mode === 'results');
  // reset video sources when returning to the synthetic simulator
  if (mode === 'simulator') { state.hasCompVideo = false; state.loadedMetrics = null; }
}
$('modeSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn'); if (!btn) return;
  setActiveMode(btn.dataset.mode);
});

// sample-video selector: pick a bundled 360 clip or the synthetic pattern
$('sampleSelect').addEventListener('change', (e) => {
  const url = e.target.value;
  if (!url) {                       // back to synthetic generator
    state.mode = 'simulator';
    state.hasCompVideo = false; state.loadedMetrics = null;
    srcVideo.removeAttribute('src'); srcVideo.load();
    setActiveMode('simulator');
    return;
  }
  state.mode = 'upload';            // bundled clip -> live in-browser sim
  state.hasCompVideo = false; state.loadedMetrics = null;
  setActiveMode('upload');
  srcVideo.src = url;
  srcVideo.play().catch(() => {});
});

// upload mode: single source video, in-browser compression sim
$('uploadVideo').addEventListener('change', (e) => loadVideoInto(srcVideo, e.target.files[0]));

// results mode: original + compressed video + metrics.json
$('origVideo').addEventListener('change', (e) => loadVideoInto(srcVideo, e.target.files[0]));
$('compVideo').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  state.hasCompVideo = true;
  loadVideoInto(compVideoEl, f);
});
$('metricsJson').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const json = JSON.parse(await f.text());
    state.loadedMetrics = json.frames || null;
    if (json.global_averages) {
      console.log('Loaded metrics averages:', json.global_averages);
    }
  } catch (err) { alert('Invalid metrics.json: ' + err.message); }
});

function loadVideoInto(videoEl, file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  videoEl.src = url;
  videoEl.play().catch(() => {});
}

// =================================================================
//  BOOT
// =================================================================
resizeRenderers();
// run resize again after layout settles (aspect-ratio containers)
setTimeout(resizeRenderers, 60);
requestAnimationFrame(loop);
