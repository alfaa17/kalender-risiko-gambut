const DEFAULT_CSV_PATH = './data/sabangau_sample.csv';
const VARIABLES = ['Water Table', 'Soil Moisture', 'Temperature', 'Rainfall'];

const RISK_META = {
  Rendah: {
    bg: 'bg-emerald-400',
    badge: 'bg-emerald-100 text-emerald-800',
    text: 'text-emerald-700',
    action: 'Lakukan pemantauan rutin harian pada sekat kanal dan pastikan sensor lapangan berfungsi normal.'
  },
  Sedang: {
    bg: 'bg-amber-300',
    badge: 'bg-amber-100 text-amber-800',
    text: 'text-amber-700',
    action: 'Tingkatkan frekuensi patroli darat dan periksa kondisi sekat kanal untuk menahan laju penurunan muka air tanah.'
  },
  Tinggi: {
    bg: 'bg-orange-400',
    badge: 'bg-orange-100 text-orange-800',
    text: 'text-orange-700',
    action: 'Siagakan regu pemadam (Manggala Agni/MPA), aktifkan pembasahan lahan (rewetting), dan larang pembakaran di sekitar konsesi.'
  },
  Ekstrem: {
    bg: 'bg-rose-600 text-white',
    badge: 'bg-rose-100 text-rose-800',
    text: 'text-rose-700',
    action: 'Tetapkan status siaga darurat kebakaran, mobilisasi penuh pompa air serta patroli 24 jam, dan koordinasi langsung dengan BPBD setempat.'
  }
};

let state = {
  raw: [],
  imputedLinear: {},
  imputedMA: {},
  dailyRecords: [],
  projections: [],
  evalSeed: 42,
  selectedIndex: 0,
  imputationChart: null,
  projectionChart: null
};

// --- Utilitas Parsing Angka (Koma -> Titik) ---
function parseIndoFloat(val) {
  if (val === null || val === undefined) return NaN;
  const cleaned = String(val).trim().replace(',', '.');
  if (cleaned === '') return NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

// --- PRNG Deterministik (Mulberry32) untuk Reproduksibilitas W3 ---
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- W2: Metode Imputasi 1 — Interpolasi Linier ---
function imputeLinear(arr) {
  const res = arr.slice();
  const n = res.length;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(res[i])) {
      let l = i - 1;
      while (l >= 0 && Number.isNaN(res[l])) l--;
      let r = i + 1;
      while (r < n && Number.isNaN(res[r])) r++;
      if (l >= 0 && r < n) {
        res[i] = res[l] + ((res[r] - res[l]) * (i - l)) / (r - l);
      } else if (l >= 0) {
        res[i] = res[l];
      } else if (r < n) {
        res[i] = res[r];
      } else {
        res[i] = 0;
      }
    }
  }
  return res;
}

// --- W2: Metode Imputasi 2 — Moving Average (Terpusat, radius=3 / 7 hari) ---
function imputeMovingAverage(arr, radius = 3) {
  const res = arr.slice();
  const n = res.length;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(res[i])) {
      const vals = [];
      for (let d = 1; d < n; d++) {
        if (i - d >= 0 && !Number.isNaN(arr[i - d])) vals.push(arr[i - d]);
        if (i + d < n && !Number.isNaN(arr[i + d])) vals.push(arr[i + d]);
        if (d >= radius && vals.length >= 2) break;
      }
      res[i] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    }
  }
  return res;
}

// --- W3: Evaluasi Imputasi (Random Masking ~10% + RMSE & MAPE) ---
function evaluateImputation(arr, seed) {
  const validIdx = [];
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isNaN(arr[i])) validIdx.push(i);
  }
  const rng = mulberry32(seed);
  const shuffled = validIdx.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const kMask = Math.max(1, Math.round(validIdx.length * 0.1));
  const maskIdx = shuffled.slice(0, kMask);

  const masked = arr.slice();
  maskIdx.forEach((idx) => (masked[idx] = NaN));

  const predLin = imputeLinear(masked);
  const predMA = imputeMovingAverage(masked, 3);

  function calcMetrics(pred) {
    let sqErr = 0;
    let apeSum = 0;
    let apeCount = 0;
    maskIdx.forEach((idx) => {
      const actual = arr[idx];
      const est = pred[idx];
      sqErr += (actual - est) ** 2;
      if (Math.abs(actual) > 1e-9) {
        apeSum += Math.abs((actual - est) / actual) * 100;
        apeCount++;
      }
    });
    return {
      rmse: Math.sqrt(sqErr / maskIdx.length),
      mape: apeCount > 0 ? apeSum / apeCount : null
    };
  }

  return {
    maskedCount: kMask,
    linear: calcMetrics(predLin),
    ma: calcMetrics(predMA)
  };
}

// --- W4: Proyeksi h=4 (Regresi Linier dari N titik terakhir) ---
function projectWaterTable(wtSeries, windowN = 14, horizon = 4) {
  const n = wtSeries.length;
  const N = Math.min(windowN, n);
  const start = n - N;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (let i = start; i < n; i++) {
    const x = i + 1;
    const y = wtSeries[i];
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }
  const slope = (N * sumXY - sumX * sumY) / (N * sumXX - sumX * sumX || 1);
  const intercept = (sumY - slope * sumX) / N;

  const lastSM = state.imputedLinear['Soil Moisture'][n - 1];
  const lastTemp = state.imputedLinear['Temperature'][n - 1];
  const lastRf = 0; // asumsi konservatif tanpa hujan untuk peringatan dini

  const results = [];
  for (let h = 1; h <= horizon; h++) {
    const day = n + h;
    const predWT = slope * day + intercept;
    const risk = classifyRisk(predWT, lastSM, lastTemp, lastRf);
    results.push({
      day,
      isProjection: true,
      hasMissing: false,
      wt: predWT,
      sm: lastSM,
      temp: lastTemp,
      rf: lastRf,
      score: risk.score,
      riskClass: risk.riskClass
    });
  }
  return { slope, intercept, results };
}

// --- W5: Klasifikasi Risiko Transparan (0–300, Ambang PP 57/2016 -0,4 m) ---
function classifyRisk(wt, sm, temp, rf) {
  const sWT = wt >= -0.4 ? 0 : Math.min(180, ((-0.4 - wt) / 0.65) * 180);
  const sSM = sm >= 60 ? 0 : Math.min(70, ((60 - sm) / 45) * 70);
  const sTemp = temp <= 30 ? 0 : Math.min(50, ((temp - 30) / 6.5) * 50);
  const sRf = rf > 0 ? -Math.min(30, (rf / 0.05) * 30) : 0;

  const score = Math.max(0, Math.min(300, sWT + sSM + sTemp + sRf));
  let riskClass = 'Rendah';
  if (score > 225) riskClass = 'Ekstrem';
  else if (score > 150) riskClass = 'Tinggi';
  else if (score > 75) riskClass = 'Sedang';

  return { score, riskClass };
}

// --- Proses Dataset Utama ---
function processDataset(rows) {
  const cleaned = rows
    .filter((r) => r['day-'] !== undefined && String(r['day-']).trim() !== '')
    .map((r, idx) => ({
      day: parseInt(r['day-'], 10) || idx + 1,
      'Water Table': parseIndoFloat(r['Water Table']),
      'Soil Moisture': parseIndoFloat(r['Soil Moisture']),
      Temperature: parseIndoFloat(r['Temperature']),
      Rainfall: parseIndoFloat(r['Rainfall'])
    }));

  state.raw = cleaned;
  VARIABLES.forEach((v) => {
    const arr = cleaned.map((r) => r[v]);
    state.imputedLinear[v] = imputeLinear(arr);
    state.imputedMA[v] = imputeMovingAverage(arr, 3);
  });

  rebuildRecords();
  renderAll();
}

function rebuildRecords() {
  const method = document.getElementById('filterImputasi').value;
  const src = method === 'ma' ? state.imputedMA : state.imputedLinear;
  const projWindow = parseInt(document.getElementById('projWindowSelect').value, 10) || 14;

  state.dailyRecords = state.raw.map((r, i) => {
    const wt = src['Water Table'][i];
    const sm = src['Soil Moisture'][i];
    const temp = src['Temperature'][i];
    const rf = src['Rainfall'][i];
    const hasMissing = VARIABLES.some((v) => Number.isNaN(r[v]));
    const { score, riskClass } = classifyRisk(wt, sm, temp, rf);
    return {
      day: r.day,
      isProjection: false,
      hasMissing,
      wt, sm, temp, rf,
      score, riskClass
    };
  });

  const proj = projectWaterTable(state.imputedLinear['Water Table'], projWindow, 4);
  state.projections = proj.results;
}

// --- Render KPI ---
function renderKPIs() {
  const counts = { Rendah: 0, Sedang: 0, Tinggi: 0, Ekstrem: 0 };
  let missingDays = 0;
  state.dailyRecords.forEach((d) => {
    counts[d.riskClass]++;
    if (d.hasMissing) missingDays++;
  });
  document.getElementById('kpiTotal').textContent = `${state.dailyRecords.length} Hari`;
  document.getElementById('kpiMissing').textContent = `${missingDays} hari dengan data hilang`;
  document.getElementById('kpiRendah').textContent = counts.Rendah;
  document.getElementById('kpiSedang').textContent = counts.Sedang;
  document.getElementById('kpiTinggi').textContent = counts.Tinggi;
  document.getElementById('kpiEkstrem').textContent = counts.Ekstrem;
}

// --- Render Heatmap Kalender (Konsep NIM 5) ---
function renderHeatmap() {
  const container = document.getElementById('heatmapContainer');
  const filterKelas = document.getElementById('filterKelas').value;
  const allDays = [...state.dailyRecords, ...state.projections];
  container.innerHTML = '';

  // Kelompokkan per blok 28 hari (4 minggu) agar rapi seperti kalender bulanan
  const blockSize = 28;
  for (let start = 0; start < allDays.length; start += blockSize) {
    const slice = allDays.slice(start, start + blockSize);
    const blockNum = Math.floor(start / blockSize) + 1;
    const firstDay = slice[0].day;
    const lastDay = slice[slice.length - 1].day;

    const wrapper = document.createElement('div');
    wrapper.className = 'border border-slate-100 rounded-lg p-3 bg-slate-50/50';
    wrapper.innerHTML = `
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-semibold text-slate-700">Periode ${blockNum} (Hari ${firstDay}–${lastDay})</span>
        <span class="text-[11px] text-slate-400">7 kolom = 1 minggu</span>
      </div>
      <div class="grid grid-cols-7 gap-1.5"></div>
    `;
    const grid = wrapper.querySelector('.grid');

    slice.forEach((item, offset) => {
      const globalIdx = start + offset;
      const meta = RISK_META[item.riskClass];
      const dimmed = filterKelas !== 'ALL' && item.riskClass !== filterKelas ? 'opacity-20' : '';
      const imputedRing = item.hasMissing ? 'border-2 border-dashed border-slate-900' : 'border border-black/5';
      const projRing = item.isProjection ? 'ring-2 ring-indigo-600' : '';
      const activeCls = globalIdx === state.selectedIndex ? 'active-cell' : '';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `heatmap-cell h-9 sm:h-10 rounded text-[11px] font-medium flex flex-col items-center justify-center ${meta.bg} ${imputedRing} ${projRing} ${dimmed} ${activeCls}`;
      btn.title = `Hari ${item.day}: ${item.riskClass} (Skor ${item.score.toFixed(1)})`;
      btn.innerHTML = `<span>${item.isProjection ? 'P+' + (item.day - state.dailyRecords.length) : item.day}</span>`;
      btn.addEventListener('click', () => {
        state.selectedIndex = globalIdx;
        renderHeatmap();
        renderDetailPanel(item);
      });
      grid.appendChild(btn);
    });

    container.appendChild(wrapper);
  }

  const current = allDays[state.selectedIndex] || allDays[0];
  if (current) renderDetailPanel(current);
}

function renderDetailPanel(item) {
  const meta = RISK_META[item.riskClass];
  document.getElementById('detailDayTitle').textContent = item.isProjection
    ? `Proyeksi Hari ke-${item.day} (h+${item.day - state.dailyRecords.length})`
    : `Pengamatan Hari ke-${item.day}`;

  const badge = document.getElementById('detailBadge');
  badge.textContent = item.riskClass;
  badge.className = `px-2.5 py-1 rounded-full text-xs font-semibold ${meta.badge}`;

  document.getElementById('detailScore').textContent = `${item.score.toFixed(1)} / 300`;
  document.getElementById('detailWT').textContent = `${item.wt.toFixed(4)} m`;
  document.getElementById('detailThreshold').textContent =
    item.wt < -0.4 ? `Di bawah ambang (${(item.wt + 0.4).toFixed(3)} m)` : 'Aman (≥ -0,4 m)';
  document.getElementById('detailSM').textContent = `${item.sm.toFixed(2)} %`;
  document.getElementById('detailTemp').textContent = `${item.temp.toFixed(1)} °C`;
  document.getElementById('detailRf').textContent = `${item.rf.toFixed(4)}`;
  document.getElementById('detailStatus').textContent = item.isProjection
    ? 'Hasil Proyeksi Regresi Linier'
    : item.hasMissing
      ? 'Mengandung Nilai Imputasi'
      : 'Data Sensor Asli';
  document.getElementById('detailAction').textContent = meta.action;
}

// --- Render Grafik Imputasi (W1–W2) ---
function renderImputationChart() {
  const variable = document.getElementById('varSelect').value;
  const labels = state.raw.map((r) => `H-${r.day}`);
  const rawArr = state.raw.map((r) => (Number.isNaN(r[variable]) ? null : r[variable]));
  const linArr = state.imputedLinear[variable];
  const maArr = state.imputedMA[variable];

  // Tandai titik missing saja pada dataset khusus agar sangat jelas
  const missingLinPoints = state.raw.map((r, i) => (Number.isNaN(r[variable]) ? linArr[i] : null));
  const missingMAPoints = state.raw.map((r, i) => (Number.isNaN(r[variable]) ? maArr[i] : null));
  const missingDays = state.raw.filter((r) => Number.isNaN(r[variable])).map((r) => r.day);

  document.getElementById('missingInfoBox').innerHTML =
    missingDays.length > 0
      ? `<strong>Titik data hilang pada ${variable}:</strong> Hari ke-${missingDays.join(', ')} (${missingDays.length} titik). Lingkaran merah = hasil Interpolasi Linier; segitiga biru = hasil Moving Average.`
      : `Tidak ada data hilang pada variabel ${variable}.`;

  const ctx = document.getElementById('imputationChart');
  if (state.imputationChart) state.imputationChart.destroy();

  state.imputationChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Data Asli',
          data: rawArr,
          borderColor: '#334155',
          backgroundColor: '#334155',
          borderWidth: 1.8,
          pointRadius: 1.5,
          spanGaps: false
        },
        {
          label: 'Interpolasi Linier (Titik Hilang)',
          data: missingLinPoints,
          borderColor: '#e11d48',
          backgroundColor: '#e11d48',
          pointRadius: 6,
          showLine: false
        },
        {
          label: 'Moving Average (Titik Hilang)',
          data: missingMAPoints,
          borderColor: '#2563eb',
          backgroundColor: '#2563eb',
          pointStyle: 'triangle',
          pointRadius: 6,
          showLine: false
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11 } } } },
      scales: { x: { ticks: { maxTicksLimit: 12, font: { size: 10 } } } }
    }
  });
}

// --- Render Tabel Data (W1) ---
function renderDataTable() {
  const onlyMissing = document.getElementById('onlyMissingToggle').checked;
  const tbody = document.getElementById('dataTableBody');
  tbody.innerHTML = '';

  state.raw.forEach((r, i) => {
    const rec = state.dailyRecords[i];
    if (onlyMissing && !rec.hasMissing) return;

    const tr = document.createElement('tr');
    tr.className = rec.hasMissing ? 'bg-amber-50/70' : 'hover:bg-slate-50';
    const fmt = (val, dec = 3) => (Number.isNaN(val) ? '<span class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-semibold">MISSING</span>' : val.toFixed(dec));

    tr.innerHTML = `
      <td class="px-3 py-2 font-medium">${r.day}</td>
      <td class="px-3 py-2">${fmt(r['Water Table'], 4)}</td>
      <td class="px-3 py-2">${state.imputedLinear['Water Table'][i].toFixed(4)}</td>
      <td class="px-3 py-2">${state.imputedMA['Water Table'][i].toFixed(4)}</td>
      <td class="px-3 py-2">${fmt(r['Soil Moisture'], 2)}</td>
      <td class="px-3 py-2">${fmt(r['Temperature'], 1)}</td>
      <td class="px-3 py-2">${fmt(r['Rainfall'], 4)}</td>
      <td class="px-3 py-2"><span class="px-2 py-0.5 rounded-full text-[11px] font-medium ${RISK_META[rec.riskClass].badge}">${rec.riskClass}</span></td>
    `;
    tbody.appendChild(tr);
  });
}

// --- Render Evaluasi Imputasi (W3) ---
function renderEvaluation() {
  const tbody = document.getElementById('evalTableBody');
  tbody.innerHTML = '';

  VARIABLES.forEach((v) => {
    const arr = state.raw.map((r) => r[v]);
    const res = evaluateImputation(arr, state.evalSeed);
    const best = res.linear.rmse <= res.ma.rmse ? 'Interpolasi Linier' : 'Moving Average';
    const fmtMape = (m) => (m === null ? 'N/A' : `${m.toFixed(2)}%`);

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="px-3 py-2.5 font-medium text-slate-900">${v}</td>
      <td class="px-3 py-2.5">${res.linear.rmse.toFixed(5)}</td>
      <td class="px-3 py-2.5">${res.ma.rmse.toFixed(5)}</td>
      <td class="px-3 py-2.5">${fmtMape(res.linear.mape)}</td>
      <td class="px-3 py-2.5">${fmtMape(res.ma.mape)}</td>
      <td class="px-3 py-2.5 font-semibold text-emerald-700">${best}</td>
    `;
    tbody.appendChild(tr);
  });

  document.getElementById('evalSeedNote').textContent =
    `Seed acak aktif: ${state.evalSeed} (10% data diketahui disembunyikan per variabel; MAPE hanya dihitung pada nilai aktual ≠ 0).`;
}

// --- Render Proyeksi h=4 (W4) ---
function renderProjection() {
  const windowN = parseInt(document.getElementById('projWindowSelect').value, 10) || 14;
  const wtSeries = state.imputedLinear['Water Table'];
  const n = wtSeries.length;
  const histStart = Math.max(0, n - Math.max(windowN, 20));

  const labels = [];
  const histData = [];
  const projData = [];

  for (let i = histStart; i < n; i++) {
    labels.push(`H-${state.raw[i].day}`);
    histData.push(wtSeries[i]);
    projData.push(i === n - 1 ? wtSeries[i] : null);
  }
  state.projections.forEach((p) => {
    labels.push(`H-${p.day} (P)`);
    histData.push(null);
    projData.push(p.wt);
  });

  const ctx = document.getElementById('projectionChart');
  if (state.projectionChart) state.projectionChart.destroy();

  state.projectionChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Muka Air Tanah Historis (Imputasi Linier)',
          data: histData,
          borderColor: '#0f172a',
          borderWidth: 2,
          pointRadius: 2
        },
        {
          label: `Proyeksi Regresi Linier (N=${windowN}, h=4)`,
          data: projData,
          borderColor: '#4f46e5',
          backgroundColor: '#4f46e5',
          borderDash: [5, 4],
          borderWidth: 2.2,
          pointRadius: 4
        },
        {
          label: 'Ambang Kritis PP 57/2016 (-0,4 m)',
          data: labels.map(() => -0.4),
          borderColor: '#e11d48',
          borderDash: [3, 3],
          borderWidth: 1.5,
          pointRadius: 0
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11 } } } }
    }
  });

  const cards = document.getElementById('projectionCards');
  cards.innerHTML = '';
  state.projections.forEach((p, idx) => {
    const meta = RISK_META[p.riskClass];
    const div = document.createElement('div');
    div.className = 'border border-slate-200 rounded-lg p-3 bg-slate-50';
    div.innerHTML = `
      <p class="text-[11px] text-slate-500">Langkah h+${idx + 1} (Hari ${p.day})</p>
      <p class="text-base font-semibold text-slate-900 mt-0.5">${p.wt.toFixed(4)} m</p>
      <span class="inline-block mt-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold ${meta.badge}">
        ${p.riskClass} (${p.score.toFixed(1)})
      </span>
    `;
    cards.appendChild(div);
  });
}

// --- Bonus: Ekspor CSV ---
function exportProcessedCSV() {
  const header = ['day', 'WT_imputasi', 'SM_imputasi', 'Temp_imputasi', 'Rainfall_imputasi', 'Skor_Risiko', 'Kelas_Risiko', 'Tipe'];
  const all = [...state.dailyRecords, ...state.projections];
  const lines = [header.join(',')];
  all.forEach((d) => {
    lines.push([
      d.day,
      d.wt.toFixed(5),
      d.sm.toFixed(3),
      d.temp.toFixed(2),
      d.rf.toFixed(5),
      d.score.toFixed(2),
      d.riskClass,
      d.isProjection ? 'Proyeksi' : d.hasMissing ? 'Imputasi' : 'Asli'
    ].join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'hasil_risiko_gambut_sabangau.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// --- Render Semua Komponen ---
function renderAll() {
  renderKPIs();
  renderHeatmap();
  renderImputationChart();
  renderDataTable();
  renderEvaluation();
  renderProjection();
}

// --- Event Listeners ---
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.remove('border-slate-900', 'text-slate-900');
      b.classList.add('border-transparent', 'text-slate-500');
    });
    btn.classList.add('border-slate-900', 'text-slate-900');
    btn.classList.remove('border-transparent', 'text-slate-500');

    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    document.getElementById(`tab-${target}`).classList.remove('hidden');
  });
});

document.getElementById('filterImputasi').addEventListener('change', () => {
  rebuildRecords();
  renderKPIs();
  renderHeatmap();
  renderDataTable();
});
document.getElementById('filterKelas').addEventListener('change', renderHeatmap);
document.getElementById('varSelect').addEventListener('change', renderImputationChart);
document.getElementById('onlyMissingToggle').addEventListener('change', renderDataTable);
document.getElementById('projWindowSelect').addEventListener('change', () => {
  rebuildRecords();
  renderHeatmap();
  renderProjection();
});
document.getElementById('btnResample').addEventListener('click', () => {
  state.evalSeed = Math.floor(Math.random() * 10000);
  renderEvaluation();
});
document.getElementById('btnExportCsv').addEventListener('click', exportProcessedCSV);

document.getElementById('csvUpload').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  Papa.parse(file, {
    header: true,
    skipEmptyLines: true,
    complete: (res) => processDataset(res.data)
  });
});

// --- Muat Dataset Bawaan ---
Papa.parse(DEFAULT_CSV_PATH, {
  download: true,
  header: true,
  skipEmptyLines: true,
  complete: (res) => processDataset(res.data),
  error: (err) => {
    alert('Gagal memuat data/sabangau_sample.csv. Pastikan dibuka lewat server lokal (Live Server) atau Vercel.');
    console.error(err);
  }
});