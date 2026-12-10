/**
 * Chart.js Integration & Visualizations
 * High-performance RAF rendering & Full Session Zoom/Pan
 */
import { CONFIG } from './config.js?v=20261110-ui';
import { calcAccelMagnitude, calcGyroMagnitude } from './utils.js?v=20261110-ui';

// Marks local maxima at or above the threshold dataset so impacts stay visible at any zoom level.
function peakRadius(thresholdDatasetIndex) {
  return (ctx) => {
    const data = ctx.dataset.data;
    const i = ctx.dataIndex;
    const v = data[i];
    const limit = ctx.chart.data.datasets[thresholdDatasetIndex]?.data[i];
    if (!Number.isFinite(v) || !Number.isFinite(limit) || v < limit) return 0;
    const prev = i > 0 ? data[i - 1] : -Infinity;
    const next = i < data.length - 1 ? data[i + 1] : -Infinity;
    return v > prev && v >= next ? 5 : 0;
  };
}

export class ChartManager {
  constructor() {
    this.charts = null;
    this.userNavigated = false;
    this.isSessionMode = false; // true = viewing entire match session, false = live streaming
    this.dirty = false;
    this.rafId = null;
    this.lastUpdateAt = 0;
    this.isMobileViewport = window.matchMedia('(max-width: 767px)').matches;
    this.rotationEnabled = true;

    this.startRafLoop();
  }

  // With rotation alerts disabled, the rotation magnitude and its threshold are dropped from the charts.
  setRotationEnabled(enabled) {
    this.rotationEnabled = enabled;
    this.applyRotationVisibility();
    if (this.charts) for (const chart of Object.values(this.charts)) chart.update('none');
  }

  applyRotationVisibility() {
    if (!this.charts) return;
    const rotationDatasets = [[this.charts.accel, [5, 6]], [this.charts.gyro, [0, 4]]];
    for (const [chart, indexes] of rotationDatasets) {
      for (const i of indexes) {
        const dataset = chart.data.datasets[i];
        if (!dataset) continue;
        dataset.hidden = !this.rotationEnabled;
        dataset.omitFromLegend = !this.rotationEnabled;
      }
    }
    const rotationAxis = this.charts.accel.options.scales.yRotation;
    if (rotationAxis) rotationAxis.display = this.rotationEnabled;
  }

  startRafLoop() {
    const renderLoop = (timestamp) => {
      const updateInterval = this.isMobileViewport
        ? CONFIG.MOBILE_CHART_UPDATE_INTERVAL_MS
        : CONFIG.CHART_UPDATE_INTERVAL_MS;
      if (this.dirty && this.charts && timestamp - this.lastUpdateAt >= updateInterval) {
        this.flushChartUpdates();
        this.dirty = false;
        this.lastUpdateAt = timestamp;
      }
      this.rafId = requestAnimationFrame(renderLoop);
    };
    this.rafId = requestAnimationFrame(renderLoop);
  }

  createChart(ctx, datasetsConfig, yAxisLabel = '', secondaryYAxisLabel = '', yAxisOptions = {}) {
    return new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: datasetsConfig.map((cfg) => ({
          label: cfg.label,
          data: [],
          hidden: Boolean(cfg.hidden),
          borderColor: cfg.color,
          backgroundColor: cfg.bgColor || 'transparent',
          borderWidth: cfg.borderWidth || 2,
          borderDash: cfg.borderDash || [],
          pointRadius: cfg.peakThresholdIndex === undefined ? 0 : peakRadius(cfg.peakThresholdIndex),
          pointStyle: 'circle',
          pointBackgroundColor: cfg.color,
          pointBorderColor: '#ef4444',
          pointBorderWidth: 2,
          pointHoverRadius: 4,
          tension: 0.1,
          spanGaps: true,
          yAxisID: cfg.yAxisID || 'y',
        })),
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: 'index',
          intersect: false,
        },
        scales: {
          x: {
            display: true,
            ticks: {
              color: CONFIG.COLORS.textMuted,
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 12,
              font: { family: '-apple-system, system-ui, sans-serif', size: 11 },
            },
            grid: { color: 'rgba(255, 255, 255, 0.06)' },
          },
          y: {
            display: true,
            ...yAxisOptions,
            title: yAxisLabel ? { display: true, text: yAxisLabel, color: CONFIG.COLORS.textMuted } : { display: false },
            ticks: {
              color: CONFIG.COLORS.textMuted,
              font: { family: '-apple-system, system-ui, sans-serif', size: 11 },
            },
            grid: { color: 'rgba(255, 255, 255, 0.06)' },
          },
          ...(secondaryYAxisLabel ? {
            yRotation: {
              display: true,
              position: 'right',
              min: 0,
              suggestedMax: 1000,
              title: { display: true, text: secondaryYAxisLabel, color: CONFIG.COLORS.textMuted },
              ticks: {
                color: CONFIG.COLORS.textMuted,
                font: { family: '-apple-system, system-ui, sans-serif', size: 11 },
              },
              grid: { drawOnChartArea: false },
            },
          } : {}),
        },
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: {
              color: CONFIG.COLORS.textMain,
              boxWidth: 12,
              usePointStyle: true,
              pointStyle: 'circle',
              filter: (item, data) => !data.datasets[item.datasetIndex]?.omitFromLegend,
              font: { family: '-apple-system, system-ui, sans-serif', size: 12 },
            },
          },
          tooltip: {
            backgroundColor: 'rgba(15, 23, 42, 0.92)',
            titleColor: '#f8fafc',
            bodyColor: '#cbd5e1',
            borderColor: 'rgba(255, 255, 255, 0.1)',
            borderWidth: 1,
            padding: 8,
            cornerRadius: 8,
          },
          zoom: {
            pan: {
              enabled: true,
              mode: 'x',
              onPanStart: () => {
                this.userNavigated = true;
                this.onUserNavigatedCallback?.(true);
              },
            },
            zoom: {
              wheel: { enabled: true },
              pinch: { enabled: true },
              mode: 'x',
              onZoomStart: () => {
                this.userNavigated = true;
                this.onUserNavigatedCallback?.(true);
              },
            },
          },
        },
      },
    });
  }

  initCharts(accelCanvas, gyroCanvas, tempCanvas) {
    if (this.charts) return this.charts;

    const accelDatasets = [
      { label: '|a| (pic 50 ms)', color: '#ffffff', borderWidth: 2.2, peakThresholdIndex: 4 },
      { label: 'aX', color: CONFIG.COLORS.chartAx, hidden: true, borderWidth: 1.5 },
      { label: 'aY', color: CONFIG.COLORS.chartAy, hidden: true, borderWidth: 1.5 },
      { label: 'aZ', color: CONFIG.COLORS.chartAz, hidden: true, borderWidth: 1.5 },
      { label: 'Seuil commotion', color: CONFIG.COLORS.chartThreshold, borderWidth: 1.8, borderDash: [6, 4] },
      { label: '|ω|', color: '#f59e0b', borderWidth: 2.2, yAxisID: 'yRotation', peakThresholdIndex: 6 },
      { label: 'Seuil rotation', color: '#f59e0b', borderWidth: 1.8, borderDash: [6, 4], yAxisID: 'yRotation' },
    ];

    const gyroDatasets = [
      { label: '|ω|', color: '#ffffff', borderWidth: 2.2, peakThresholdIndex: 4 },
      { label: 'gX', color: CONFIG.COLORS.chartGyroX, borderWidth: 1.8 },
      { label: 'gY', color: CONFIG.COLORS.chartGyroY, borderWidth: 1.8 },
      { label: 'gZ', color: CONFIG.COLORS.chartGyroZ, borderWidth: 1.8 },
      { label: 'Seuil rotation', color: CONFIG.COLORS.chartThreshold, borderWidth: 1.8, borderDash: [6, 4] },
    ];

    const tempDatasets = [
      { label: 'Température (°C)', color: CONFIG.COLORS.chartTemp, borderWidth: 1.8, bgColor: 'rgba(245, 158, 11, 0.08)' },
    ];

    this.charts = {
      accel: this.createChart(accelCanvas, accelDatasets, 'Pic accélération (g)', 'Vitesse angulaire (°/s)', { min: 0, suggestedMax: 15 }),
      gyro: this.createChart(gyroCanvas, gyroDatasets, 'Vitesse angulaire (dps)', '', { min: 0, suggestedMax: 1000 }),
      temp: this.createChart(tempCanvas, tempDatasets, 'Température (°C)'),
    };
    this.applyRotationVisibility();

    return this.charts;
  }

  setOnUserNavigated(cb) {
    this.onUserNavigatedCallback = cb;
  }

  /**
   * Loads a full match session into the charts in a single high-speed pass.
   * Resets scales to show the entire session timeline from start to finish.
   */
  loadFullSession(logs, currentThreshold, currentRotationThreshold, isHistorical = true) {
    if (!this.charts) return;

    this.isSessionMode = isHistorical;
    this.userNavigated = false;
    this.onUserNavigatedCallback?.(false);

    const labels = [];
    const accelData = { mag: [], ax: [], ay: [], az: [], threshold: [], rotation: [], rotationThreshold: [] };
    const gyroData = { mag: [], gx: [], gy: [], gz: [], threshold: [] };
    const tempData = [];

    const threshold = currentThreshold ?? CONFIG.DEFAULT_IMPACT_THRESHOLD;
    const rotationThreshold = currentRotationThreshold ?? CONFIG.DEFAULT_ROTATION_THRESHOLD;

    // Logs are stored in arrival order, not recording order: a backfilled (historical)
    // sample replayed after a reconnect carries an older timestamp than the live samples
    // it's interleaved with, so the timeline must be re-sorted before charting it.
    // Decimate very large sessions so charts stay fast to draw. Each bucket keeps its
    // accel and rotation maxima (not just the first sample) so peaks are never dropped.
    const allImuLogs = logs.filter((msg) => msg.type === 'imu').sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    const step = Math.max(1, Math.ceil(allImuLogs.length / CONFIG.MAX_SESSION_RENDER_POINTS));
    const imuLogs = [];
    if (step === 1) {
      imuLogs.push(...allImuLogs);
    } else {
      for (let start = 0; start < allImuLogs.length; start += step) {
        const end = Math.min(start + step, allImuLogs.length);
        let maxA = start;
        let maxG = start;
        let bestA = -Infinity;
        let bestG = -Infinity;
        for (let j = start; j < end; j++) {
          const m = allImuLogs[j];
          const a = calcAccelMagnitude(m.aX, m.aY, m.aZ);
          const g = calcGyroMagnitude(m.gX, m.gY, m.gZ);
          if (a > bestA) { bestA = a; maxA = j; }
          if (g > bestG) { bestG = g; maxG = j; }
        }
        for (const idx of new Set([maxA, maxG].sort((x, y) => x - y))) imuLogs.push(allImuLogs[idx]);
      }
    }

    for (let i = 0; i < imuLogs.length; i++) {
      const msg = imuLogs[i];
      const t = new Date((msg.timestamp ?? Date.now() / 1000) * 1000).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      const mag = calcAccelMagnitude(msg.aX, msg.aY, msg.aZ);

      labels.push(t);
      accelData.mag.push(mag);
      accelData.ax.push(msg.aX);
      accelData.ay.push(msg.aY);
      accelData.az.push(msg.aZ);
      accelData.threshold.push(threshold);
      accelData.rotation.push(calcGyroMagnitude(msg.gX, msg.gY, msg.gZ));
      accelData.rotationThreshold.push(rotationThreshold);

      gyroData.gx.push(msg.gX);
      gyroData.gy.push(msg.gY);
      gyroData.gz.push(msg.gZ);
      gyroData.mag.push(calcGyroMagnitude(msg.gX, msg.gY, msg.gZ));
      gyroData.threshold.push(rotationThreshold);

      tempData.push(msg.temp);
    }

    // Populate Accel Chart
    const cAccel = this.charts.accel;
    cAccel.data.labels = labels;
    cAccel.data.datasets[0].data = accelData.mag;
    cAccel.data.datasets[1].data = accelData.ax;
    cAccel.data.datasets[2].data = accelData.ay;
    cAccel.data.datasets[3].data = accelData.az;
    cAccel.data.datasets[4].data = accelData.threshold;
    cAccel.data.datasets[5].data = accelData.rotation;
    cAccel.data.datasets[6].data = accelData.rotationThreshold;

    // Populate Gyro Chart
    const cGyro = this.charts.gyro;
    cGyro.data.labels = [...labels];
    cGyro.data.datasets[0].data = gyroData.mag;
    cGyro.data.datasets[1].data = gyroData.gx;
    cGyro.data.datasets[2].data = gyroData.gy;
    cGyro.data.datasets[3].data = gyroData.gz;
    cGyro.data.datasets[4].data = gyroData.threshold;

    // Populate Temp Chart
    const cTemp = this.charts.temp;
    cTemp.data.labels = [...labels];
    cTemp.data.datasets[0].data = tempData;

    this.applyRotationVisibility();

    // Show entire match timeline without cropping
    for (const chart of Object.values(this.charts)) {
      if (chart.resetZoom) chart.resetZoom();
      delete chart.options.scales.x.min;
      delete chart.options.scales.x.max;
      chart.update('none');
    }
  }

  applyLiveWindow(chart) {
    const labels = chart.data.labels;
    const x = chart.options.scales.x;
    const visiblePoints = this.isMobileViewport
      ? CONFIG.MOBILE_VISIBLE_POINTS
      : CONFIG.DEFAULT_VISIBLE_POINTS;
    if (labels.length <= visiblePoints) {
      delete x.min;
      delete x.max;
      return;
    }
    // Timestamps repeat for several IMU packets within the same second. Category
    // scale bounds must use their indices, otherwise Chart.js can resolve a label
    // to an earlier duplicate and leave the live view stuck in the past.
    x.min = labels.length - visiblePoints;
    x.max = labels.length - 1;
  }

  pushPoint(chart, timeLabel, values) {
    if (!chart) return;
    chart.data.labels.push(timeLabel);
    values.forEach((v, idx) => {
      if (chart.data.datasets[idx]) {
        chart.data.datasets[idx].data.push(v);
      }
    });

    const maxLimit = this.isSessionMode
      ? CONFIG.MAX_SESSION_CHART_POINTS
      : this.isMobileViewport
        ? CONFIG.MAX_MOBILE_LIVE_CHART_POINTS
        : CONFIG.MAX_LIVE_CHART_POINTS;
    if (chart.data.labels.length > maxLimit) {
      chart.data.labels.shift();
      chart.data.datasets.forEach((d) => d.data.shift());
    }

    if (!this.userNavigated && !this.isSessionMode) {
      this.applyLiveWindow(chart);
    }
  }

  feedImuData(msg, currentThreshold, currentRotationThreshold) {
    if (!this.charts || msg.type !== 'imu') return;
    const t = new Date((msg.timestamp ?? Date.now() / 1000) * 1000).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const mag = calcAccelMagnitude(msg.aX, msg.aY, msg.aZ);
    const threshold = currentThreshold ?? CONFIG.DEFAULT_IMPACT_THRESHOLD;
    const rotationThreshold = currentRotationThreshold ?? CONFIG.DEFAULT_ROTATION_THRESHOLD;

    const rotation = calcGyroMagnitude(msg.gX, msg.gY, msg.gZ);
    this.pushPoint(this.charts.accel, t, [mag, msg.aX, msg.aY, msg.aZ, threshold, rotation, rotationThreshold]);
    this.pushPoint(this.charts.gyro, t, [rotation, msg.gX, msg.gY, msg.gZ, rotationThreshold]);
    this.pushPoint(this.charts.temp, t, [msg.temp]);

    this.dirty = true;
  }

  flushChartUpdates() {
    if (!this.charts) return;
    for (const chart of Object.values(this.charts)) {
      if (chart.canvas && chart.canvas.offsetParent !== null) {
        chart.update('none');
      }
    }
  }

  updateThreshold(threshold) {
    if (!this.charts?.accel) return;
    const thresholdDataset = this.charts.accel.data.datasets[4];
    if (thresholdDataset) {
      thresholdDataset.data = thresholdDataset.data.map(() => threshold);
      this.charts.accel.update('none');
    }
  }

  updateRotationThreshold(threshold) {
    if (!this.charts) return;
    const chartsWithRotationThreshold = [
      [this.charts.accel, 6],
      [this.charts.gyro, 4],
    ];
    for (const [chart, datasetIndex] of chartsWithRotationThreshold) {
      const thresholdDataset = chart?.data.datasets[datasetIndex];
      if (thresholdDataset) {
        thresholdDataset.data = thresholdDataset.data.map(() => threshold);
        chart.update('none');
      }
    }
  }

  showEntireSession() {
    if (!this.charts) return;
    this.userNavigated = true;
    for (const chart of Object.values(this.charts)) {
      if (chart.resetZoom) chart.resetZoom();
      delete chart.options.scales.x.min;
      delete chart.options.scales.x.max;
      chart.update('none');
    }
    this.onUserNavigatedCallback?.(true);
  }

  followLive() {
    if (!this.charts) return;
    this.userNavigated = false;
    this.isSessionMode = false;
    for (const chart of Object.values(this.charts)) {
      if (chart.resetZoom) chart.resetZoom();
      this.applyLiveWindow(chart);
      chart.update('none');
    }
    this.onUserNavigatedCallback?.(false);
  }

  resetZoom() {
    if (!this.charts) return;
    for (const chart of Object.values(this.charts)) {
      if (chart.resetZoom) chart.resetZoom();
      if (!this.isSessionMode && !this.userNavigated) {
        this.applyLiveWindow(chart);
      } else {
        delete chart.options.scales.x.min;
        delete chart.options.scales.x.max;
      }
      chart.update('none');
    }
    this.userNavigated = false;
    this.onUserNavigatedCallback?.(false);
  }

  clear() {
    if (!this.charts) return;
    this.userNavigated = false;
    this.dirty = false;
    for (const chart of Object.values(this.charts)) {
      if (chart.resetZoom) chart.resetZoom();
      chart.data.labels = [];
      chart.data.datasets.forEach((d) => (d.data = []));
      delete chart.options.scales.x.min;
      delete chart.options.scales.x.max;
      chart.update('none');
    }
    this.onUserNavigatedCallback?.(false);
  }

  resize() {
    if (!this.charts) return;
    for (const chart of Object.values(this.charts)) {
      chart.resize();
    }
  }
}
