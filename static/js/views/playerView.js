/**
 * Player Detail View (Second Page)
 */
import { CONFIG } from '../config.js?v=20261110-ui';
import { api } from '../api.js?v=20261110-ui';
import { state } from '../state.js?v=20261110-ui';
import {
  fmt,
  calcAccelMagnitude,
  calcGyroMagnitude,
  getThresholdGauge,
  getDeviceDisplayName,
  getDeviceThreshold,
  getDeviceRotationThreshold,
  formatDateTime,
  getBatteryStatus,
  getRssiStatus,
  getDeviceLinkState,
  escapeHtml,
  progressBar,
  sessionLoader,
} from '../utils.js?v=20261110-ui';

export class PlayerView {
  constructor(chartManager, onBack, onEditLabel, onSelectSession) {
    this.chartManager = chartManager;
    this.onBack = onBack;
    this.onEditLabel = onEditLabel;
    this.onSelectSession = onSelectSession;

    this.container = document.getElementById('detail-view');
    
    // Header & Player elements
    this.backBtn = document.getElementById('back-btn');
    this.playerTitle = document.getElementById('detail-player-name');
    this.playerMac = document.getElementById('detail-player-mac');
    this.playerStatusDot = document.getElementById('detail-status-dot');
    this.playerStatusText = document.getElementById('detail-status-text');
    this.rssiIcon = document.getElementById('detail-rssi-icon');
    this.rssiLabel = document.getElementById('detail-rssi-label');
    this.rssiBadge = document.getElementById('detail-rssi-badge');
    this.editLabelBtn = document.getElementById('edit-label-btn');

    // Session Switcher & Historical Replay
    //this.playerSessionSelect = document.getElementById('player-session-select');
    this.historyBanner = document.getElementById('player-history-banner');
    this.historySessionName = document.getElementById('history-session-name');
    this.historySessionDate = document.getElementById('history-session-date');
    this.returnLiveBtn = document.getElementById('return-live-btn');

    // Threshold & Impact elements
    this.thresholdInput = document.getElementById('threshold-input');
    this.rotationThresholdInput = document.getElementById('rotation-threshold-input');
    this.thresholdRange = document.getElementById('threshold-range');
    this.rotationThresholdRange = document.getElementById('rotation-threshold-range');
    // Slider position while dragging, before it is saved.
    this.thresholdDraft = { impact: null, rotation: null };
    this.impactGaugeValue = document.getElementById('impact-gauge-value');
    this.rotationGaugeValue = document.getElementById('rotation-gauge-value');
    this.impactGaugeBar = document.getElementById('impact-gauge-bar');
    this.rotationGaugeBar = document.getElementById('rotation-gauge-bar');
    this.impactResetBtn = document.getElementById('impact-reset-btn');
    this.impactBanner = document.getElementById('impact-banner');
    this.impactBannerValue = document.getElementById('impact-banner-value');
    this.rotationBanner = document.getElementById('rotation-banner');
    this.rotationBannerValue = document.getElementById('rotation-banner-value');
    this.thresholdError = document.getElementById('threshold-error');

    // KPI Cards
    this.kpiLiveG = document.getElementById('player-kpi-live-g');
    this.kpiMaxG = document.getElementById('player-kpi-max-g');
    this.kpiTemp = document.getElementById('player-kpi-temp');
    this.kpiBattery = document.getElementById('player-kpi-battery');

    // Toolbars & Zoom Controls
    this.realtimeToggle = document.getElementById('realtime-toggle');
    this.showAllBtn = document.getElementById('show-all-btn');
    this.followLiveBtn = document.getElementById('follow-live-btn');
    this.resetZoomBtn = document.getElementById('reset-zoom-btn');
    this.gyroToggle = document.getElementById('gyro-chart-toggle');
    this.tempToggle = document.getElementById('temp-chart-toggle');
    this.gyroChartCard = document.getElementById('gyro-chart-card');
    this.tempChartCard = document.getElementById('temp-chart-card');

    this.chartManager.setOnUserNavigated((userNavigated) => {
      if (!state.isViewingHistorical() && state.realtimeEnabled) {
        this.followLiveBtn?.classList.toggle('hidden', !userNavigated);
      }
    });

    this.initEvents();
  }

  initEvents() {
    this.backBtn?.addEventListener('click', () => {
      if (this.onBack) this.onBack();
    });

    this.editLabelBtn?.addEventListener('click', () => {
      if (state.currentDeviceId && this.onEditLabel) {
        this.onEditLabel(state.currentDeviceId);
      }
    });

    // this.playerSessionSelect?.addEventListener('change', (e) => {
    //   const sessId = Number(e.target.value);
    //   if (sessId) {
    //     // Triggers 'selected_session_changed', which reopens this view via app.js — don't fetch twice.
    //     state.setSelectedSessionId(sessId);
    //   }
    // });

    this.returnLiveBtn?.addEventListener('click', () => {
      state.setSelectedSessionId(null);
    });

    this.realtimeToggle?.addEventListener('change', (e) => {
      state.realtimeEnabled = e.target.checked;
      if (state.realtimeEnabled) {
        this.rebuildAll();
      }
    });

    this.showAllBtn?.addEventListener('click', () => this.showEntireSession());

    this.followLiveBtn?.addEventListener('click', () => {
      this.chartManager.followLive();
      this.followLiveBtn?.classList.add('hidden');
    });

    this.resetZoomBtn?.addEventListener('click', () => {
      this.chartManager.resetZoom();
      this.followLiveBtn?.classList.add('hidden');
    });

    this.gyroToggle?.addEventListener('change', (e) => {
      this.gyroChartCard?.classList.toggle('hidden', !e.target.checked);
      if (e.target.checked) this.chartManager.resize();
    });

    this.tempToggle?.addEventListener('change', (e) => {
      this.tempChartCard?.classList.toggle('hidden', !e.target.checked);
      if (e.target.checked) this.chartManager.resize();
    });

    this.impactResetBtn?.addEventListener('click', () => this.handleResetImpact());

    this.thresholdInput?.addEventListener('change', () => this.handleThresholdChange(false));
    this.rotationThresholdInput?.addEventListener('change', () => this.handleThresholdChange(true));
    for (const input of [this.thresholdInput, this.rotationThresholdInput]) {
      input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
      });
    }

    for (const [range, input, isRotation] of [
      [this.thresholdRange, this.thresholdInput, false],
      [this.rotationThresholdRange, this.rotationThresholdInput, true],
    ]) {
      const kind = isRotation ? 'rotation' : 'impact';
      range?.addEventListener('input', () => {
        this.thresholdDraft[kind] = Number(range.value);
        if (input) input.value = range.value;
        this.renderThresholdGauges();
      });
      range?.addEventListener('change', () => {
        if (input) input.value = range.value;
        this.handleThresholdChange(isRotation);
      });
    }
  }

  async handleThresholdChange(isRotation) {
    const deviceId = state.currentDeviceId;
    const input = isRotation ? this.rotationThresholdInput : this.thresholdInput;
    const dev = state.getCurrentDevice();
    if (!deviceId || !input || !dev) return;

    const value = Number(input.value);
    const max = isRotation ? CONFIG.MAX_ROTATION_THRESHOLD : CONFIG.MAX_IMPACT_THRESHOLD;
    const previous = isRotation ? getDeviceRotationThreshold(dev) : getDeviceThreshold(dev);
    const kind = isRotation ? 'rotation' : 'impact';
    const range = isRotation ? this.rotationThresholdRange : this.thresholdRange;

    if (input.value === '' || !Number.isFinite(value) || value <= 0 || value > max) {
      input.value = previous;
      this.thresholdDraft[kind] = null;
      this.renderThresholdGauges();
      this.showThresholdError(`Le seuil doit être compris entre 0 et ${max} ${isRotation ? '°/s' : 'g'}`);
      return;
    }

    input.disabled = true;
    if (range) range.disabled = true;
    try {
      await api.updateGlobalThresholds({ [isRotation ? 'rotation_threshold' : 'impact_threshold']: value });
      this.showThresholdError('');
      if (isRotation) dev.rotation_threshold = value;
      else dev.impact_threshold = value;
      this.thresholdDraft[kind] = null;
      this.renderImpactState();
      this.renderThresholdGauges();
      // Live charts follow the websocket broadcast; archived ones must be redrawn here.
      if (state.isViewingHistorical()) this.rebuildCharts();
    } catch (err) {
      input.value = previous;
      this.thresholdDraft[kind] = null;
      this.renderThresholdGauges();
      this.showThresholdError(err.message);
    } finally {
      input.disabled = false;
      if (range) range.disabled = false;
    }
  }

  showThresholdError(message) {
    if (!this.thresholdError) return;
    this.thresholdError.textContent = message;
    this.thresholdError.classList.toggle('hidden', !message);
  }

  renderThresholdGauges() {
    const dev = state.getCurrentDevice();
    if (!dev) return;

    const isHistorical = state.isViewingHistorical();
    const threshold = this.thresholdDraft.impact ?? getDeviceThreshold(dev);
    const rotationThreshold = this.thresholdDraft.rotation ?? getDeviceRotationThreshold(dev);

    let accel = dev.aX !== undefined ? calcAccelMagnitude(dev.aX, dev.aY, dev.aZ) : 0;
    let rotation = calcGyroMagnitude(dev.gX, dev.gY, dev.gZ);
    let accelLatched = Boolean(dev.impact_alert);
    let rotationLatched = Boolean(dev.rotation_alert);

    if (isHistorical) {
      // Archived match: show the peak reached during the session.
      accel = 0;
      rotation = 0;
      accelLatched = false;
      rotationLatched = false;
      for (const item of state.currentDeviceLog) {
        if (item.type === 'imu') {
          accel = Math.max(accel, calcAccelMagnitude(item.aX, item.aY, item.aZ));
          rotation = Math.max(rotation, calcGyroMagnitude(item.gX, item.gY, item.gZ));
        } else if (item.type === 'impact') {
          accel = Math.max(accel, Number(item.impact_value) || 0);
        } else if (item.type === 'rotation') {
          rotation = Math.max(rotation, Number(item.rotation_value) || 0);
        }
      }
    }

    const render = (valueEl, barEl, input, range, value, limit, digits, latched) => {
      if (valueEl) valueEl.textContent = fmt(value, digits);
      if (barEl) {
        // The bar spans the slider's scale; the slider thumb marks the threshold.
        const scale = Number(range?.max) || limit;
        barEl.className = `threshold-bar threshold-bar-lg threshold-${getThresholdGauge(value, limit, latched).level}`;
        const fill = barEl.firstElementChild;
        if (fill) fill.style.width = `${Math.max(0, Math.min(1, value / scale)) * 100}%`;
      }
      if (range && Number(range.value) !== limit) range.value = limit;
      // Don't overwrite a value being typed.
      if (input && document.activeElement !== input && Number(input.value) !== limit) {
        input.value = limit;
      }
    };
    render(this.impactGaugeValue, this.impactGaugeBar, this.thresholdInput, this.thresholdRange, accel, threshold, 2, accelLatched);
    render(this.rotationGaugeValue, this.rotationGaugeBar, this.rotationThresholdInput, this.rotationThresholdRange, rotation, rotationThreshold, 0, rotationLatched);
  }

  async handleResetImpact() {
    if (!state.currentDeviceId) return;
    this.impactResetBtn.disabled = true;

    try {
      await api.resetDeviceImpact(state.currentDeviceId);
      const dev = state.getCurrentDevice();
      if (dev) {
        dev.impact_alert = false;
        dev.impact_value = undefined;
      }
      this.thresholdError?.classList.add('hidden');
      this.renderImpactState();
    } catch (err) {
      if (this.thresholdError) {
        this.thresholdError.textContent = err.message;
        this.thresholdError.classList.remove('hidden');
      }
    } finally {
      this.impactResetBtn.disabled = false;
    }
  }

  async showEntireSession() {
    const deviceId = state.currentDeviceId;
    const sessionId = state.selectedSessionId ?? state.activeSession?.id;

    // The live chart intentionally keeps a bounded rolling window. Load the
    // persisted match log before showing everything so earlier points remain available.
    if (deviceId && sessionId !== null) {
      try {
        const history = await api.fetchDeviceLog(deviceId, sessionId);
        const isStillViewingSession = state.selectedSessionId === sessionId
          || (state.selectedSessionId === null && state.activeSession?.id === sessionId);
        if (deviceId !== state.currentDeviceId || !isStillViewingSession) return;
        state.currentDeviceLog = Array.isArray(history)
          ? history.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
          : [];
        this.rebuildAll();
      } catch (err) {
        console.error('Failed to reload the complete match log:', err);
      }
    }

    this.chartManager.showEntireSession();
    if (!state.isViewingHistorical()) {
      this.followLiveBtn?.classList.remove('hidden');
    }
  }

  renderSessionOptions() {
    // if (!this.playerSessionSelect) return;
    // const sessions = state.sessions || [];
    // const currentId = state.selectedSessionId || state.activeSession?.id;

    // this.playerSessionSelect.innerHTML = sessions.map((s) => {
    //   const isLive = Boolean(s.is_active);
    //   const isSelected = s.id === currentId;
    //   const dateLabel = formatDateTime(s.start_time);
    //   const badge = isLive ? '🔴 En direct' : '📅 Passé';
    //   return `
    //     <option value="${s.id}" ${isSelected ? 'selected' : ''}>
    //       ${badge} : ${escapeHtml(s.name)} (${dateLabel})
    //     </option>
    //   `;
    // }).join('');
  }

  updateHistoricalSessionBanner() {
    const isHistorical = state.isViewingHistorical();
    const currentSession = state.getSelectedSession();
    if (!this.historyBanner) return;

    this.historyBanner.classList.toggle('hidden', !isHistorical);
    if (isHistorical && currentSession) {
      if (this.historySessionName) this.historySessionName.textContent = currentSession.name;
      if (this.historySessionDate) this.historySessionDate.textContent = formatDateTime(currentSession.start_time);
    }
  }

  async open(deviceId, sessionId = null) {
    if (sessionId !== null) {
      state.setSelectedSessionId(sessionId);
    }
    const currentSessionId = state.selectedSessionId;
    const isHistorical = state.isViewingHistorical();
    const currentSession = state.getSelectedSession();
    const playerName = getDeviceDisplayName(state.devices.get(deviceId));
    const loadLabel = currentSession
      ? `Chargement de « ${currentSession.name} » — ${playerName}...`
      : `Chargement des données de ${playerName}...`;

    state.setCurrentDevice(deviceId, []);
    this.chartManager.clear();
    
    this.renderSessionOptions();
    this.renderHeader();
    
    this.updateHistoricalSessionBanner();
    if (this.showAllBtn) {
      const showAllLabel = isHistorical ? 'Tout le match' : 'Tout le Live';
      this.showAllBtn.title = `Afficher l'intégralité ${isHistorical ? 'du match' : 'du Live'} sur le graphique`;
      const label = this.showAllBtn.querySelector('span');
      if (label) label.textContent = showAllLabel;
    }
    
    if (this.realtimeToggle) {
      this.realtimeToggle.checked = !isHistorical;
      this.realtimeToggle.disabled = isHistorical;
      state.realtimeEnabled = !isHistorical;
    }

    this.container?.classList.remove('hidden');

    // Without an active match, the device state comes directly from the WebSocket.
    if (!currentSessionId) {
      this.rebuildAll();
      return;
    }

    progressBar.start();
    sessionLoader.show(loadLabel);
    sessionLoader.update(15);
    progressBar.set(35);
    sessionLoader.update(35, `${loadLabel} Récupération du journal...`);

    try {
      const history = await api.fetchDeviceLog(deviceId, currentSessionId);
      progressBar.set(70);
      sessionLoader.update(70, `${loadLabel} Construction des graphiques...`);
      // Stored in arrival order: a backfilled sample replayed after a reconnect can be
      // interleaved with newer live samples, so re-sort chronologically before use.
      const sorted = Array.isArray(history) ? history : [];
      sorted.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
      state.currentDeviceLog = sorted;
      this.rebuildAll();
      progressBar.complete();
      sessionLoader.hide();
    } catch (err) {
      console.error('Failed to load player history for session:', err);
      progressBar.complete();
      sessionLoader.hide();
    }
  }

  rebuildAll() {
    this.renderHeader();
    this.renderKpis();
    this.renderImpactState();
    this.renderThresholdGauges();
    this.rebuildCharts();
  }

  rebuildCharts() {
    const dev = state.getCurrentDevice();
    const threshold = getDeviceThreshold(dev);
    const rotationThreshold = getDeviceRotationThreshold(dev);
    const isHistorical = state.isViewingHistorical();
    this.chartManager.rotationEnabled = state.isRotationEnabled();
    this.chartManager.loadFullSession(state.currentDeviceLog, threshold, rotationThreshold, isHistorical);
  }

  // Hides every rotation element (gauge, banner, chart series) when rotation alerts are off for all players.
  applyRotationVisibility() {
    const enabled = state.isRotationEnabled();
    this.rotationGaugeBar?.closest('.threshold-gauge')?.classList.toggle('hidden', !enabled);
    this.chartManager.setRotationEnabled(enabled);
    this.renderImpactState();
  }

  renderHeader() {
    const dev = state.getCurrentDevice();
    if (!dev) return;

    const displayName = getDeviceDisplayName(dev);
    const isHistorical = state.isViewingHistorical();
    const link = getDeviceLinkState(dev);

    if (this.playerTitle) this.playerTitle.textContent = displayName;
    if (this.playerMac) this.playerMac.textContent = dev.device_id;

    if (this.playerStatusDot) {
      this.playerStatusDot.className = `status-dot ${isHistorical ? 'dot-offline' : link.dotClass}`;
    }
    if (this.playerStatusText) {
      const label = isHistorical ? 'Archivé' : link.label;
      this.playerStatusText.innerHTML = isHistorical
        ? label
        : `<i data-lucide="${link.icon}" class="${link.spin ? 'icon-spin' : ''}" style="width:14px;height:14px;"></i> ${label}`;
      this.playerStatusText.className = `status-text ${isHistorical ? 'text-offline' : link.textClass}`;
      if (window.lucide) window.lucide.createIcons();
    }

    const rssi = getRssiStatus(dev.rssi);
    if (this.rssiBadge) {
      this.rssiBadge.className = `rssi-badge rssi-${rssi.level}`;
      this.rssiBadge.title = `Signal BLE : ${rssi.text}`;
    }
    if (this.rssiIcon) this.rssiIcon.style.color = rssi.color;
    if (this.rssiLabel) this.rssiLabel.textContent = rssi.text;
  }

  renderKpis() {
    const dev = state.getCurrentDevice();
    if (!dev) return;

    const isHistorical = state.isViewingHistorical();
    const logs = state.currentDeviceLog;
    const threshold = getDeviceThreshold(dev);

    let mag = 0;
    let maxG = 0;
    let temp = dev.temp;
    let batteryPct = dev.battery_percentage;
    let batteryV = dev.battery_voltage;
    let batteryCharging = dev.battery_charging;

    if (isHistorical && logs.length > 0) {
      // Calculate metrics from this specific historical session's data
      for (const item of logs) {
        if (item.type === 'imu') {
          const m = calcAccelMagnitude(item.aX, item.aY, item.aZ);
          if (m > maxG) maxG = m;
          mag = m;
          if (item.temp !== undefined) temp = item.temp;
        } else if (item.type === 'impact') {
          const impVal = Number(item.impact_value) || 0;
          if (impVal > maxG) maxG = impVal;
        } else if (item.type === 'battery') {
          if (item.percentage !== undefined) batteryPct = item.percentage;
          if (item.voltage !== undefined) batteryV = item.voltage;
          if (item.charging !== undefined) batteryCharging = item.charging;
        }
      }
    } else {
      // Live session values
      mag = dev.aX !== undefined ? calcAccelMagnitude(dev.aX, dev.aY, dev.aZ) : 0;
      maxG = Math.max(state.getMaxG(dev.device_id), mag);
    }

    const battery = getBatteryStatus(batteryPct, batteryCharging);

    if (this.kpiLiveG) {
      const gLabel = isHistorical ? 'Dernier pic accel.' : 'Pic accélération |a| (50 ms)';
      const labelEl = this.kpiLiveG.closest('.kpi-content')?.querySelector('.kpi-label');
      if (labelEl) labelEl.textContent = gLabel;

      this.kpiLiveG.textContent = mag > 0 ? `${fmt(mag, 2)} g` : '-- g';
      this.kpiLiveG.className = `kpi-value font-mono ${mag >= threshold ? 'text-danger pulse-danger' : mag >= threshold * 0.7 ? 'text-warning' : 'text-accent'}`;
    }

    if (this.kpiMaxG) {
      this.kpiMaxG.textContent = `${fmt(maxG, 2)} g`;
    }

    if (this.kpiTemp) {
      this.kpiTemp.textContent = temp !== undefined ? `${fmt(temp, 1)} °C` : '-- °C';
    }

    if (this.kpiBattery) {
      this.kpiBattery.innerHTML = `
        <span style="color: ${battery.color}">${battery.text}</span>
        ${battery.charging ? '<small class="battery-charging-label">En charge</small>' : ''}
        ${batteryV !== undefined ? `<small class="kpi-subval">(${fmt(batteryV, 2)}V)</small>` : ''}
      `;
    }
  }

  renderImpactState() {
    const dev = state.getCurrentDevice();
    const isHistorical = state.isViewingHistorical();
    const logs = state.currentDeviceLog;
    const threshold = getDeviceThreshold(dev);

    let hasAlert = Boolean(dev?.impact_alert);
    let peakImpact = dev?.impact_value || 0;

    if (isHistorical) {
      hasAlert = false;
      peakImpact = 0;
      for (const item of logs) {
        if (item.type === 'impact') {
          hasAlert = true;
          const v = Number(item.impact_value) || 0;
          if (v > peakImpact) peakImpact = v;
        } else if (item.type === 'imu') {
          const m = calcAccelMagnitude(item.aX, item.aY, item.aZ);
          if (m >= threshold) {
            hasAlert = true;
            if (m > peakImpact) peakImpact = m;
          }
        }
      }
    }

    if (this.impactBanner) {
      this.impactBanner.classList.toggle('hidden', !hasAlert);
      if (hasAlert && this.impactBannerValue) {
        this.impactBannerValue.textContent = fmt(peakImpact, 2);
      }
    }

    const rotationThreshold = getDeviceRotationThreshold(dev);
    let hasRotationAlert = Boolean(dev?.rotation_alert);
    let peakRotation = dev?.rotation_value || 0;
    if (isHistorical) {
      hasRotationAlert = false;
      peakRotation = 0;
      for (const item of logs) {
        if (item.type === 'rotation') {
          hasRotationAlert = true;
          peakRotation = Math.max(peakRotation, Number(item.rotation_value) || 0);
        } else if (item.type === 'imu') {
          const rotation = Math.sqrt(item.gX ** 2 + item.gY ** 2 + item.gZ ** 2);
          if (rotation >= rotationThreshold) {
            hasRotationAlert = true;
            peakRotation = Math.max(peakRotation, rotation);
          }
        }
      }
    }
    if (this.rotationBanner) {
      const showRotationBanner = hasRotationAlert && state.isRotationEnabled();
      this.rotationBanner.classList.toggle('hidden', !showRotationBanner);
      if (showRotationBanner && this.rotationBannerValue) {
        this.rotationBannerValue.textContent = fmt(peakRotation, 1);
      }
    }
  }

  handleLiveMessage(msg) {
    if (msg.device_id !== state.currentDeviceId) return;

    // IMU packets arrive much more often than header values change. Rebuilding the
    // header (and its icon) for every packet overwhelms mobile browsers.
    if (msg.type !== 'imu' && msg.type !== 'battery' && msg.type !== 'impact' && msg.type !== 'rotation') {
      this.renderHeader();
    }
    this.renderKpis();
    this.renderImpactState();
    this.renderThresholdGauges();

    if (!state.realtimeEnabled) return;

    // Stream to charts via high-performance RAF buffer. Backfilled (historical) samples
    // arrive out of chronological order relative to live points, so they're excluded here;
    // they're still stored in the log/DB and show up when a full session is (re)loaded.
    if (msg.type === 'imu' && !msg.historical) {
      const dev = state.getCurrentDevice();
      this.chartManager.feedImuData(msg, getDeviceThreshold(dev), getDeviceRotationThreshold(dev));
    } else if (msg.type === 'threshold') {
      this.chartManager.updateThreshold(msg.impact_threshold);
    } else if (msg.type === 'rotation_threshold') {
      this.chartManager.updateRotationThreshold(msg.rotation_threshold);
    }
  }

  hide() {
    this.container?.classList.add('hidden');
    state.currentDeviceId = null;
    this.chartManager.clear();
  }
}
