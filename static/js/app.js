/**
 * Main Application Orchestrator
 */
import { CONFIG } from './config.js?v=20261210-ui';
import { api } from './api.js?v=20261210-ui';
import { state } from './state.js?v=20261210-ui';
import { wsClient } from './websocket.js?v=20261210-ui';
import { ChartManager } from './charts.js?v=20261210-accelcenter';
import { ModalView } from './views/modalView.js?v=20261210-ui';
import { DashboardView } from './views/dashboardView.js?v=20261210-ui';
import { PlayerView } from './views/playerView.js?v=20261210-full-live';
import { progressBar, sessionLoader } from './utils.js?v=20261210-ui';

class App {
  constructor() {
    this.chartManager = new ChartManager();
    this.modalView = new ModalView();
    this.pendingDashboardUpdates = new Map();
    this.dashboardUpdateTimer = null;

    this.dashboardView = new DashboardView(
      (deviceId) => this.showPlayerView(deviceId),
      (deviceId) => this.modalView.showLabelModal(deviceId, 'edit'),
      () => this.modalView.showSessionModal(),
      () => this.modalView.showEndSessionModal(),
      (sessionId) => this.switchSession(sessionId),
      () => this.renameSelectedSession(),
      () => this.deleteSelectedSession(),
      (version) => this.modalView.showFirmwareModal(version)
    );

    this.playerView = new PlayerView(
      this.chartManager,
      () => this.showDashboardView(),
      (deviceId) => this.modalView.showLabelModal(deviceId, 'edit'),
      (sessionId) => this.switchSession(sessionId)
    );

    // Global elements
    this.serverDot = document.getElementById('conn-dot');
    this.serverText = document.getElementById('conn-text');
    this.usbSatelliteStatus = document.getElementById('usb-satellite-status');
    this.footerVersion = document.getElementById('footer-version');
    this.footerAuthor = document.getElementById('footer-author');
    this.updateStatus = document.getElementById('update-status');
    this.systemStatsBtn = document.getElementById('system-stats-btn');
    this.systemHostname = document.getElementById('system-hostname');
    this.systemCpu = document.getElementById('system-cpu');
    this.systemCpuBar = document.getElementById('system-cpu-bar');
    this.systemMemory = document.getElementById('system-memory');
    this.systemMemoryBar = document.getElementById('system-memory-bar');
    this.systemDisk = document.getElementById('system-disk');
    this.systemUptime = document.getElementById('system-uptime');
    this.systemStatsError = document.getElementById('system-stats-error');
    this.systemShutdownBtn = document.getElementById('system-shutdown-btn');

    this.init();
  }

  initSystemControls() {
    this.systemStatsBtn?.addEventListener('click', async () => {
      this.modalView.showSystemModal();
      await this.refreshSystemStats();
    });
    this.systemShutdownBtn?.addEventListener('click', () => this.shutdownSystem());
    this.initGlobalThresholdControls();
  }

  initGlobalThresholdControls() {
    this.globalThresholdControls = [
      {
        key: 'impact_threshold',
        input: document.getElementById('global-impact-input'),
        range: document.getElementById('global-impact-range'),
        max: CONFIG.MAX_IMPACT_THRESHOLD,
        unit: 'g',
      },
      {
        key: 'rotation_threshold',
        input: document.getElementById('global-rotation-input'),
        range: document.getElementById('global-rotation-range'),
        max: CONFIG.MAX_ROTATION_THRESHOLD,
        unit: '°/s',
      },
    ];
    for (const control of this.globalThresholdControls) {
      control.range?.addEventListener('input', () => {
        if (control.input) control.input.value = control.range.value;
      });
      control.range?.addEventListener('change', () => this.commitGlobalThreshold(control, control.range.value));
      control.input?.addEventListener('change', () => this.commitGlobalThreshold(control, control.input.value));
      control.input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') control.input.blur();
      });
    }
    const rotationAlertToggle = document.getElementById('global-rotation-alert-toggle');
    rotationAlertToggle?.addEventListener('change', () => this.commitRotationAlert(rotationAlertToggle.checked));
    api.getGlobalThresholds()
      .then((thresholds) => this.renderGlobalThresholds(thresholds))
      .catch((err) => console.error('Failed to load global thresholds:', err));
  }

  async commitRotationAlert(enabled) {
    try {
      const thresholds = await api.updateGlobalThresholds({ rotation_alert_enabled: enabled });
      this.showGlobalThresholdError('');
      this.renderGlobalThresholds(thresholds);
    } catch (err) {
      this.showGlobalThresholdError(err.message);
      this.renderGlobalThresholds(this.globalThresholds);
    }
  }

  async commitGlobalThreshold(control, rawValue) {
    const value = Number(rawValue);
    if (rawValue === '' || !Number.isFinite(value) || value <= 0 || value > control.max) {
      this.showGlobalThresholdError(`Le seuil doit être compris entre 0 et ${control.max} ${control.unit}`);
      this.renderGlobalThresholds(this.globalThresholds);
      return;
    }
    try {
      const thresholds = await api.updateGlobalThresholds({ [control.key]: value });
      this.showGlobalThresholdError('');
      this.renderGlobalThresholds(thresholds);
    } catch (err) {
      this.showGlobalThresholdError(err.message);
      this.renderGlobalThresholds(this.globalThresholds);
    }
  }

  renderGlobalThresholds(thresholds) {
    if (!thresholds) return;
    this.globalThresholds = { ...thresholds };
    state.globalThresholds = { ...thresholds };
    this.playerView?.applyRotationVisibility();
    const rotationAlertEnabled = thresholds.rotation_alert_enabled !== false;
    const toggle = document.getElementById('global-rotation-alert-toggle');
    if (toggle) toggle.checked = rotationAlertEnabled;
    for (const control of this.globalThresholdControls || []) {
      const value = thresholds[control.key];
      if (control.input) control.input.value = value;
      if (control.range) control.range.value = value;
      if (control.key === 'rotation_threshold') {
        // With rotation alerts off, the rotation threshold no longer affects anything.
        if (control.input) control.input.disabled = !rotationAlertEnabled;
        if (control.range) control.range.disabled = !rotationAlertEnabled;
      }
    }
  }

  showGlobalThresholdError(message) {
    const errorEl = document.getElementById('global-thresholds-error');
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.classList.toggle('hidden', !message);
  }

  async init() {
    // 1. Initialize charts with DOM canvas elements
    const accelCanvas = document.getElementById('accelChart');
    const gyroCanvas = document.getElementById('gyroChart');
    const tempCanvas = document.getElementById('tempChart');
    if (accelCanvas && gyroCanvas && tempCanvas) {
      // A chart failure (e.g. library missing) must not prevent the WebSocket connection below.
      try {
        this.chartManager.initCharts(accelCanvas, gyroCanvas, tempCanvas);
      } catch (err) {
        console.error('Failed to initialize charts:', err);
      }
    }

    // 2. Subscribe to state changes
    state.subscribe((event, payload) => this.handleStateEvent(event, payload));
    this.initSystemControls();

    // 3. Load initial data
    await this.loadInitialData();
    await this.loadVersionInfo();

    // 4. Start WebSocket connection
    wsClient.connect();

    // 5. Periodic update check
    this.checkForUpdates();
    setInterval(() => this.checkForUpdates(), CONFIG.UPDATE_CHECK_INTERVAL_MS);

    // 5b. Live match duration ticker (updates the header status card every second)
    setInterval(() => this.dashboardView.tickMatchTimer(), 1000);

    // USB-connected satellites do not advertise their serial presence over the WebSocket.
    await this.refreshUsbSatelliteStatus();
    setInterval(() => this.refreshUsbSatelliteStatus(), 5000);
    setInterval(() => {
      if (this.modalView.isSystemModalOpen()) this.refreshSystemStats();
    }, 5000);

    // 6. Show initial dashboard view
    this.showDashboardView();

    // 7. Initialize Lucide icons
    if (window.lucide) {
      window.lucide.createIcons();
    }
  }

  async refreshUsbSatelliteStatus() {
    if (!this.usbSatelliteStatus) return;

    try {
      const ports = await api.fetchSerialPorts();
      const satellites = ports.filter((port) => port.likely_satellite);
      const count = satellites.length;
      const portNames = satellites.map((port) => port.device).join(', ');

      this.usbSatelliteStatus.classList.toggle('hidden', count === 0);
      this.usbSatelliteStatus.title = count
        ? `${count} satellite${count > 1 ? 's' : ''} connecté${count > 1 ? 's' : ''} en USB : ${portNames}`
        : '';
      this.usbSatelliteStatus.innerHTML = count
        ? `<i data-lucide="usb"></i><span>${count} satellite${count > 1 ? 's' : ''} USB</span>`
        : '';
      if (count && window.lucide) window.lucide.createIcons({ root: this.usbSatelliteStatus });
    } catch (err) {
      console.warn('Failed to refresh USB satellite status:', err);
      this.usbSatelliteStatus.classList.add('hidden');
    }
  }

  formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '--';
    const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
  }

  formatUptime(seconds) {
    if (!Number.isFinite(seconds)) return '--';
    const totalMinutes = Math.floor(seconds / 60);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    return days ? `${days} j ${hours} h` : `${hours} h ${minutes} min`;
  }

  setMeter(bar, percent) {
    if (!bar) return;
    const value = Number.isFinite(percent) ? Math.min(Math.max(percent, 0), 100) : 0;
    bar.style.width = `${value}%`;
    bar.classList.toggle('is-warning', value >= 70 && value < 90);
    bar.classList.toggle('is-danger', value >= 90);
  }

  async refreshSystemStats() {
    try {
      const stats = await api.fetchSystemStats();
      if (this.systemHostname) this.systemHostname.textContent = stats.hostname || '--';
      if (this.systemCpu) {
        this.systemCpu.textContent = stats.cpu_load_percent === null
          ? '--'
          : `${stats.cpu_load_percent}%`;
      }
      this.setMeter(this.systemCpuBar, stats.cpu_load_percent);
      if (this.systemMemory) {
        this.systemMemory.textContent = stats.memory_total_bytes === null
          ? '--'
          : `${this.formatBytes(stats.memory_used_bytes)} / ${this.formatBytes(stats.memory_total_bytes)}`;
      }
      this.setMeter(
        this.systemMemoryBar,
        stats.memory_total_bytes ? (stats.memory_used_bytes / stats.memory_total_bytes) * 100 : null
      );
      if (this.systemDisk) this.systemDisk.textContent = this.formatBytes(stats.disk_free_bytes);
      if (this.systemUptime) this.systemUptime.textContent = this.formatUptime(stats.uptime_seconds);
      this.systemStatsError?.classList.add('hidden');
    } catch (err) {
      console.warn('Failed to fetch Raspberry Pi statistics:', err);
      if (this.systemStatsError) {
        this.systemStatsError.textContent = err.message;
        this.systemStatsError.classList.remove('hidden');
      }
    }
  }

  async shutdownSystem() {
    const confirmed = await this.modalView.confirm({
      eyebrow: 'Système',
      title: 'Éteindre le Raspberry Pi ?',
      message: 'Le dashboard et les satellites seront arrêtés.',
      okLabel: 'Éteindre',
      danger: true,
    });
    if (!confirmed) return;

    if (this.systemShutdownBtn) this.systemShutdownBtn.disabled = true;
    try {
      await api.shutdownSystem();
      if (this.systemShutdownBtn) this.systemShutdownBtn.innerHTML = '<i data-lucide="loader-circle"></i><span>Arrêt en cours</span>';
      if (window.lucide) window.lucide.createIcons({ root: this.systemShutdownBtn });
    } catch (err) {
      this.showSystemError(`Impossible d’éteindre le Raspberry Pi : ${err.message}`);
      if (this.systemShutdownBtn) this.systemShutdownBtn.disabled = false;
    }
  }

  showSystemError(message) {
    if (!this.systemStatsError) return;
    this.systemStatsError.textContent = message;
    this.systemStatsError.classList.remove('hidden');
  }

  handleStateEvent(event, payload) {
    if (event === 'server_status_changed') {
      const isOnline = payload.connected;
      if (this.serverDot) {
        this.serverDot.className = `status-dot ${isOnline ? 'dot-online' : 'dot-offline'}`;
      }
      if (this.serverText) {
        this.serverText.textContent = isOnline ? 'Serveur connecté' : 'Serveur déconnecté';
      }
    } else if (event === 'global_thresholds') {
      this.renderGlobalThresholds(payload.thresholds);
    } else if (event === 'sessions_updated') {
      this.dashboardView.renderSessionSelector();
      if (state.currentDeviceId) {
        this.playerView.renderSessionOptions();
        this.playerView.updateHistoricalSessionBanner();
      }
    } else if (event === 'selected_session_changed') {
      this.dashboardView.renderSessionSelector();
      if (state.currentDeviceId) {
        this.playerView.open(state.currentDeviceId, payload.selectedSessionId);
      }
    } else if (event === 'device_deleted') {
      this.modalView.labelQueue = this.modalView.labelQueue.filter((id) => id !== payload.deviceId);
      if (this.modalView.activeLabelDeviceId === payload.deviceId) {
        this.modalView.hideLabelModal();
      }
      if (state.currentDeviceId === payload.deviceId) {
        this.showDashboardView();
      }
    } else if (event === 'devices_updated') {
      if (!state.currentDeviceId) {
        this.dashboardView.render();
      } else {
        this.playerView.renderThresholdGauges();
      }
    } else if (event === 'firmware_flash') {
      this.modalView.handleFirmwareProgress(payload);
    } else if (event === 'device_sync_completed') {
      if (state.currentDeviceId === payload.deviceId && !state.isViewingHistorical()) {
        this.playerView.rebuildAll();
      }
    } else if (event === 'device_updated') {
      if (!state.currentDeviceId) {
        this.queueDashboardUpdate(payload.deviceId, payload.device);
      }
      // Check if newly discovered satellite needs label prompt
      if (payload.deviceId) {
        this.modalView.queueLabelPrompt(payload.deviceId);
      }
      // If currently viewing this player, feed live message
      if (state.currentDeviceId === payload.deviceId) {
        this.playerView.handleLiveMessage(payload.message);
      }
    }
  }

  queueDashboardUpdate(deviceId, device) {
    this.pendingDashboardUpdates.set(deviceId, device);
    if (this.dashboardUpdateTimer) return;

    this.dashboardUpdateTimer = setTimeout(() => {
      this.dashboardUpdateTimer = null;
      const updates = this.pendingDashboardUpdates;
      this.pendingDashboardUpdates = new Map();
      for (const [updatedDeviceId, updatedDevice] of updates) {
        this.dashboardView.updateDevice(updatedDeviceId, updatedDevice);
      }
    }, CONFIG.DASHBOARD_REFRESH_INTERVAL_MS);
  }

  async switchSession(sessionId) {
    const session = state.sessions.find((s) => s.id === sessionId);
    const isLive = sessionId === null;
    const label = isLive
      ? 'Retour au temps réel...'
      : session ? `Chargement de « ${session.name} »...` : 'Chargement de la session...';

    progressBar.start();
    progressBar.set(30);

    if (isLive) {
      sessionLoader.show(label);
      sessionLoader.update(50, `${label} Récupération des satellites...`);
      try {
        const deviceList = await api.fetchDevices();
        state.setDevices(deviceList);
        state.setSelectedSessionId(null);
        this.dashboardView.render();
      } catch (err) {
        console.error('Failed to load live devices:', err);
      }
      sessionLoader.hide();
    } else if (state.currentDeviceId) {
      // state.setSelectedSessionId below triggers 'selected_session_changed', which reopens the
      // player view for us — avoid fetching the device log twice.
      state.setSelectedSessionId(sessionId);
    } else {
      sessionLoader.show(label);
      sessionLoader.update(25);
      state.setSelectedSessionId(sessionId);
      // Do not leave the current live snapshot visible while the archived match loads.
      state.setDevices([]);
      try {
        sessionLoader.update(50, `${label} Récupération des satellites...`);
        const deviceList = await api.fetchDevices(sessionId);
        if (state.selectedSessionId !== sessionId) return;
        progressBar.set(80);
        sessionLoader.update(85, `${label} Affichage...`);
        state.setDevices(deviceList);
        this.dashboardView.render();
      } catch (err) {
        console.error('Failed to load session devices:', err);
      }
      sessionLoader.hide();
    }
    progressBar.complete();
  }

  async renameSelectedSession() {
    const session = state.getSelectedSession();
    if (!session || !state.isViewingHistorical()) return;

    const name = window.prompt('Nouveau nom du match :', session.name);
    if (name === null) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      window.alert('Le nom du match est requis.');
      return;
    }

    try {
      const updatedSession = await api.updateSession(session.id, { name: trimmedName });
      state.sessions = state.sessions.map((item) => (item.id === updatedSession.id ? { ...item, ...updatedSession } : item));
      state.notify('sessions_updated', { sessions: state.sessions, activeSession: state.activeSession });
    } catch (err) {
      console.error('Failed to rename session:', err);
      window.alert(`Impossible de renommer le match : ${err.message}`);
    }
  }

  async deleteSelectedSession() {
    const session = state.getSelectedSession();
    if (!session || !state.isViewingHistorical()) return;

    const confirmed = window.confirm(
      `Supprimer définitivement « ${session.name} » et toutes ses données ? Cette action est irréversible.`
    );
    if (!confirmed) return;

    try {
      const result = await api.deleteSession(session.id);
      state.handleWebSocketMessage({
        type: 'session_deleted',
        session_id: session.id,
        active_session: result.active_session,
      });
      await this.switchSession(null);
    } catch (err) {
      console.error('Failed to delete session:', err);
      window.alert(`Impossible de supprimer le match : ${err.message}`);
    }
  }

  showDashboardView() {
    this.playerView.hide();
    this.dashboardView.show();
    window.history.replaceState(null, '', window.location.pathname);
  }

  showPlayerView(deviceId) {
    this.dashboardView.hide();
    const sessionId = state.selectedSessionId;
    this.playerView.open(deviceId, sessionId);
    window.history.replaceState(null, '', `?player=${encodeURIComponent(deviceId)}`);
  }

  async loadInitialData() {
    try {
      const [sessions, activeSession, deviceList] = await Promise.all([
        api.fetchSessions().catch(() => []),
        api.fetchActiveSession().catch(() => null),
        api.fetchDevices().catch(() => []),
      ]);
      state.setSessions(sessions, activeSession);
      if (activeSession?.is_active) {
        state.setSelectedSessionId(activeSession.id);
      }
      state.setDevices(deviceList);
      this.dashboardView.render();

      // Check URL params for direct link to player
      const params = new URLSearchParams(window.location.search);
      const playerParam = params.get('player');
      if (playerParam && state.devices.has(playerParam)) {
        this.showPlayerView(playerParam);
      }
    } catch (err) {
      console.error('Failed to load initial data:', err);
    }
  }

  async loadVersionInfo() {
    try {
      const info = await api.fetchVersion();
      if (this.footerVersion) this.footerVersion.textContent = info.version || '--';
      if (this.footerAuthor) this.footerAuthor.textContent = info.author || '--';
    } catch (err) {
      console.error('Failed to load version:', err);
    }
  }

  async checkForUpdates() {
    try {
      const info = await api.checkUpdate();
      if (info.update_available) {
        this.modalView.showUpdateModal(info.current_version, info.latest_version);
        if (this.updateStatus) {
          this.updateStatus.innerHTML = `
            <span class="update-badge">
              <i data-lucide="sparkles"></i> v${info.latest_version} disponible
            </span>
          `;
          if (window.lucide) window.lucide.createIcons();
        }
      } else {
        if (this.updateStatus) this.updateStatus.textContent = info.error ? info.error : '';
      }
    } catch (err) {
      console.error('Failed to check for updates:', err);
    }
  }
}

// Bootstrap application on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  window.app = new App();
});
