/**
 * UPS Monitoring Dashboard Application Controller
 * Ties together:
 *  - Updates Dashboard (Fig. 7) with 5 s auto-refresh
 *  - Visualisation Dashboard (Fig. 8) with range picker, legend toggles & hover tooltips
 *  - Past Outages Modal ("View Past Outages") with one-click event plotting
 *  - ThingSpeak Cloud Sync, CSV/JSON import/export & optional Python SQLite backend
 */
(function () {
  'use strict';

  const D = window.UPSDetector;
  const Data = window.UPSData;

  const state = {
    view: 'updates',
    devices: Data.createDemoDataset(),
    selectedDeviceId: '2', // Default Device 2 matches Fig. 8 showcase
    currentStart: null,
    currentEnd: null,
    liveTickEnabled: true,
    usingBackend: false,
    usingThingSpeak: false,
    lastRefreshTs: Date.now()
  };

  // DOM refs
  const els = {
    tabUpdates: document.getElementById('tab-updates'),
    tabVis: document.getElementById('tab-visualisation'),
    viewUpdates: document.getElementById('view-updates'),
    viewVis: document.getElementById('view-visualisation'),
    modePill: document.getElementById('mode-pill'),
    modeLabel: document.getElementById('mode-label'),
    refreshPulse: document.getElementById('refresh-pulse'),
    lastRefreshTime: document.getElementById('last-refresh-time'),
    btnManualRefresh: document.getElementById('btn-manual-refresh'),
    cardsGrid: document.getElementById('device-cards-grid'),

    // Vis controls
    form: document.getElementById('vis-filter-form'),
    selectDevice: document.getElementById('select-device'),
    btnLatest: document.getElementById('btn-latest-data'),
    startDate: document.getElementById('start-date'),
    startTime: document.getElementById('start-time'),
    endDate: document.getElementById('end-date'),
    endTime: document.getElementById('end-time'),
    summaryStart: document.getElementById('summary-start'),
    summaryEnd: document.getElementById('summary-end'),
    btnClear: document.getElementById('btn-clear'),
    btnPastOutages: document.getElementById('btn-past-outages'),
    btnEmptyLatest: document.getElementById('btn-empty-latest'),
    btnResetZoom: document.getElementById('btn-reset-zoom'),
    chartSubtitle: document.getElementById('chart-subtitle'),
    chartEventPill: document.getElementById('chart-event-pill'),

    // Past outages modal
    dialogOutages: document.getElementById('dialog-outages'),
    outageFilterDevice: document.getElementById('outage-filter-device'),
    outageFilterPattern: document.getElementById('outage-filter-pattern'),
    outageCountSummary: document.getElementById('outage-count-summary'),
    outagesTableBody: document.getElementById('outages-table-body'),

    // Settings modal
    btnOpenSettings: document.getElementById('btn-open-settings'),
    dialogSettings: document.getElementById('dialog-settings'),
    simDevice: document.getElementById('sim-device'),
    simPattern: document.getElementById('sim-pattern'),
    btnInjectOutage: document.getElementById('btn-inject-outage'),
    tsDevice: document.getElementById('ts-device'),
    tsChannel: document.getElementById('ts-channel'),
    tsApiKey: document.getElementById('ts-apikey'),
    tsResults: document.getElementById('ts-results'),
    tsFieldIn: document.getElementById('ts-field-in'),
    tsFieldOut: document.getElementById('ts-field-out'),
    btnSyncTs: document.getElementById('btn-sync-ts'),
    tsStatus: document.getElementById('ts-status'),
    importDevice: document.getElementById('import-device'),
    importFile: document.getElementById('import-file'),
    importStatus: document.getElementById('import-status'),
    btnExportCsv: document.getElementById('btn-export-csv'),
    btnExportEvents: document.getElementById('btn-export-events'),
    btnResetDemo: document.getElementById('btn-reset-demo')
  };

  let chart = null;
  let refreshTimer = null;

  // ==================== INITIALIZATION ====================
  function init() {
    populateDeviceSelects();

    chart = new window.UPSChart(
      document.getElementById('ups-chart'),
      document.getElementById('chart-tooltip'),
      document.getElementById('chart-empty'),
      (isZoomed) => {
        els.btnResetZoom.hidden = !isZoomed;
      }
    );

    bindEvents();
    renderUpdatesDashboard();
    loadShowcaseOrLatest(state.selectedDeviceId);

    // Check if optional local Python SQLite backend is running on same origin
    probeBackend();

    // Auto-refresh every 5 s (Section IV-C)
    refreshTimer = setInterval(onAutoRefreshTick, 5000);

    // Restore hash view if present
    if (window.location.hash === '#visualisation') {
      switchView('visualisation');
    }
  }

  function populateDeviceSelects() {
    const ids = Object.keys(state.devices);
    const makeOpts = (includeAll) => {
      let html = includeAll ? '<option value="all">All Devices</option>' : '';
      for (const id of ids) {
        const dev = state.devices[id];
        html += `<option value="${id}">${dev.shortLabel}</option>`;
      }
      return html;
    };

    els.selectDevice.innerHTML = makeOpts(false);
    els.selectDevice.value = state.selectedDeviceId;
    els.outageFilterDevice.innerHTML = makeOpts(true);
    els.simDevice.innerHTML = makeOpts(false);
    els.tsDevice.innerHTML = makeOpts(false);
    els.importDevice.innerHTML = makeOpts(false);
  }

  async function probeBackend() {
    if (window.location.protocol === 'file:') return;
    const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!isLocal) return;
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.status === 'ok') {
        const upRes = await fetch('/api/updates', { cache: 'no-store' });
        if (!upRes.ok) return;
        const payload = await upRes.json();
        if (Array.isArray(payload.devices) && payload.devices.length > 0) {
          state.usingBackend = true;
          state.liveTickEnabled = false;
          els.modePill.classList.add('is-backend');
          els.modeLabel.textContent = 'Backend DB';
          for (const info of payload.devices) {
            const dev = state.devices[String(info.id)];
            if (dev) dev.backendSnapshot = info;
          }
          renderUpdatesDashboard();
        }
      }
    } catch (_) {
      // Static hosting without Python backend: stay seamlessly in client mode
    }
  }

  async function refreshFromBackend() {
    try {
      const res = await fetch('/api/updates', { cache: 'no-store' });
      if (!res.ok) return;
      const payload = await res.json();
      if (!Array.isArray(payload.devices)) return;

      for (const info of payload.devices) {
        const dev = state.devices[String(info.id)];
        if (!dev) continue;
        dev.backendSnapshot = info;
      }
      renderUpdatesDashboard();
    } catch (_) {
      // Ignore transient network hiccups
    }
  }

  // ==================== VIEW SWITCHING ====================
  function switchView(viewName) {
    state.view = viewName;
    const isUpdates = viewName === 'updates';

    els.tabUpdates.classList.toggle('active', isUpdates);
    els.tabUpdates.setAttribute('aria-selected', String(isUpdates));
    els.viewUpdates.classList.toggle('active', isUpdates);
    els.viewUpdates.hidden = !isUpdates;

    els.tabVis.classList.toggle('active', !isUpdates);
    els.tabVis.setAttribute('aria-selected', String(!isUpdates));
    els.viewVis.classList.toggle('active', !isUpdates);
    els.viewVis.hidden = isUpdates;

    window.history.replaceState(null, '', isUpdates ? '#updates' : '#visualisation');
    window.scrollTo({ top: 0, behavior: 'auto' });

    if (!isUpdates && chart) {
      requestAnimationFrame(() => chart.resize());
    }
  }

  // ==================== UPDATES DASHBOARD (Fig. 7) ====================
  function onAutoRefreshTick() {
    state.lastRefreshTs = Date.now();
    pulseRefreshDot();

    if (state.usingBackend) {
      refreshFromBackend();
      return;
    }

    if (state.liveTickEnabled) {
      // Subtle real-time update on demo devices so values stay live every 5 s
      for (const id of Object.keys(state.devices)) {
        const dev = state.devices[id];
        if (dev.source === 'demo') {
          Data.appendLiveTick(dev);
        }
      }
    }
    renderUpdatesDashboard();
  }

  function pulseRefreshDot() {
    els.refreshPulse.classList.remove('is-pulsing');
    void els.refreshPulse.offsetWidth;
    els.refreshPulse.classList.add('is-pulsing');
    els.lastRefreshTime.textContent = D.formatClockIST(state.lastRefreshTs);
  }

  function renderUpdatesDashboard() {
    els.lastRefreshTime.textContent = D.formatClockIST(state.lastRefreshTs);
    const ids = Object.keys(state.devices);
    const html = ids.map((id) => buildDeviceCardHTML(state.devices[id])).join('');
    els.cardsGrid.innerHTML = html;

    els.cardsGrid.querySelectorAll('.device-card').forEach((card) => {
      const openDevice = () => {
        const devId = card.dataset.deviceId;
        state.selectedDeviceId = devId;
        els.selectDevice.value = devId;
        loadLatestOutageWindow(devId);
        switchView('visualisation');
      };
      card.addEventListener('click', openDevice);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDevice();
        }
      });
    });
  }

  function buildDeviceCardHTML(dev) {
    const snap = dev.backendSnapshot;
    const latest = snap
      ? { t: snap.last_timestamp, input: snap.input_current, output: snap.output_current }
      : (dev.samples[dev.samples.length - 1] || { t: Date.now(), input: 0, output: 0 });

    const lastOutage = snap && snap.last_outage
      ? { startTime: snap.last_outage.start_time, endTime: snap.last_outage.end_time }
      : (dev.events.length ? dev.events[dev.events.length - 1] : null);

    const isFault = snap ? Boolean(snap.has_fault) : Boolean(dev.hasFault);
    const inputIsZero = latest.input <= 0.15;

    return `
      <article class="device-card ${isFault ? 'is-fault' : ''}" data-device-id="${dev.id}" tabindex="0" role="button" aria-label="Open visualisation for ${dev.label}">
        <div class="device-card-head">
          <h2 class="device-name">${dev.label}</h2>
          <div class="device-last-entry">
            <span class="entry-label">Last entry at:</span>
            <span class="entry-time">${D.formatISTDateTime(latest.t)}</span>
          </div>
        </div>

        <div class="device-currents">
          <div class="current-metric">
            <span class="current-label">Input Current (RMS)</span>
            <span class="current-value ${inputIsZero ? 'is-outage' : ''}">${latest.input.toFixed(2)}<span class="current-unit">A</span></span>
          </div>
          <div class="current-metric">
            <span class="current-label">Output Current (RMS)</span>
            <span class="current-value">${latest.output.toFixed(2)}<span class="current-unit">A</span></span>
          </div>
        </div>

        <div class="device-status-box">
          <div class="outage-info">
            <div class="status-box-title">Last power outage</div>
            <div class="outage-row">
              <span class="outage-key">Outage start time:</span>
              <span class="outage-val">${lastOutage ? D.formatISTDateTime(lastOutage.startTime) : 'None recorded'}</span>
            </div>
            <div class="outage-row">
              <span class="outage-key">Outage end time:</span>
              <span class="outage-val">${lastOutage ? D.formatISTDateTime(lastOutage.endTime) : '—'}</span>
            </div>
          </div>

          <div class="working-status">
            <span class="working-label">Working status:</span>
            <span class="working-text ${isFault ? 'is-fault' : 'is-ok'}">
              ${isFault ? 'Fault detected' : 'Working properly'}
            </span>
          </div>
        </div>

        <div class="device-card-footer">
          <span class="ist-note">* All timestamps are in IST</span>
          <span class="card-plot-hint">Inspect waveform &rarr;</span>
        </div>
      </article>
    `;
  }

  // ==================== VISUALISATION DASHBOARD (Fig. 8) ====================
  function loadShowcaseOrLatest(deviceId) {
    const dev = state.devices[deviceId];
    if (!dev) return;
    if (dev.showcaseWindow) {
      applyRangeAndPlot(deviceId, dev.showcaseWindow.start, dev.showcaseWindow.end);
    } else {
      loadLatestOutageWindow(deviceId);
    }
  }

  function loadLatestOutageWindow(deviceId) {
    const dev = state.devices[deviceId];
    if (!dev || dev.samples.length === 0) return;

    const latestEvt = dev.events.length ? dev.events[dev.events.length - 1] : null;
    if (latestEvt) {
      const padBefore = 4 * 60 * 1000;
      const padAfter = (latestEvt.chargingEnd ? Math.max(latestEvt.chargingEnd, latestEvt.endTime) - latestEvt.startTime : 5 * 60 * 1000) + 4 * 60 * 1000;
      applyRangeAndPlot(deviceId, latestEvt.startTime - padBefore, latestEvt.startTime + padAfter);
    } else {
      const end = dev.samples[dev.samples.length - 1].t;
      const start = Math.max(dev.samples[0].t, end - 12 * 60 * 1000);
      applyRangeAndPlot(deviceId, start, end);
    }
  }

  function applyRangeAndPlot(deviceId, startMs, endMs) {
    const dev = state.devices[deviceId];
    if (!dev) return;

    state.selectedDeviceId = deviceId;
    state.currentStart = startMs;
    state.currentEnd = endMs;
    els.selectDevice.value = deviceId;

    // Populate date & time inputs in IST
    const sParts = D.toISTInputParts(startMs);
    const eParts = D.toISTInputParts(endMs);
    els.startDate.value = sParts.date;
    els.startTime.value = sParts.time;
    els.endDate.value = eParts.date;
    els.endTime.value = eParts.time;

    updateSummaryReadout(startMs, endMs);

    const filteredSamples = dev.samples.filter((s) => s.t >= startMs && s.t <= endMs);
    const filteredRegions = dev.regions.filter((r) => r.end >= startMs && r.start <= endMs);

    chart.setData(filteredSamples, filteredRegions, startMs, endMs);

    // Status subtitle + event pattern badge
    const inRangeEvents = dev.events.filter((e) => e.endTime >= startMs && e.startTime <= endMs);
    els.chartSubtitle.textContent = `${dev.label} (${dev.location}) · ${dev.connectivity} · ${filteredSamples.length.toLocaleString()} samples (3 s interval)`;

    if (inRangeEvents.length > 0) {
      const ev = inRangeEvents[inRangeEvents.length - 1];
      els.chartEventPill.hidden = false;
      els.chartEventPill.textContent = ev.patternLabel;
      els.chartEventPill.classList.toggle('is-fault', Boolean(ev.abnormal));
    } else {
      els.chartEventPill.hidden = true;
    }
  }

  function updateSummaryReadout(startMs, endMs) {
    els.summaryStart.textContent = Number.isFinite(startMs) ? D.formatISTDateTime(startMs) : '—';
    els.summaryEnd.textContent = Number.isFinite(endMs) ? D.formatISTDateTime(endMs) : '—';
  }

  function handleFormSubmit(e) {
    e.preventDefault();
    const deviceId = els.selectDevice.value;
    const startMs = D.parseISTInputs(els.startDate.value, els.startTime.value || '00:00');
    const endMs = D.parseISTInputs(els.endDate.value, els.endTime.value || '23:59');

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      loadLatestOutageWindow(deviceId);
      return;
    }
    if (endMs <= startMs) {
      // Allow same-day single-minute mistake by expanding slightly
      applyRangeAndPlot(deviceId, startMs, startMs + 10 * 60 * 1000);
      return;
    }
    applyRangeAndPlot(deviceId, startMs, endMs);
  }

  function handleClear() {
    els.startDate.value = '';
    els.startTime.value = '';
    els.endDate.value = '';
    els.endTime.value = '';
    updateSummaryReadout(NaN, NaN);
    loadLatestOutageWindow(els.selectDevice.value);
  }

  // ==================== PAST OUTAGES MODAL ====================
  function openPastOutagesModal() {
    els.outageFilterDevice.value = state.selectedDeviceId;
    els.outageFilterPattern.value = 'all';
    renderPastOutagesTable();
    els.dialogOutages.showModal();
  }

  function renderPastOutagesTable() {
    const devFilter = els.outageFilterDevice.value;
    const patFilter = els.outageFilterPattern.value;
    const rows = [];

    for (const id of Object.keys(state.devices)) {
      if (devFilter !== 'all' && devFilter !== id) continue;
      const dev = state.devices[id];
      for (const ev of dev.events) {
        if (patFilter === 'healthy' && ev.abnormal) continue;
        if (patFilter === 'fault' && !ev.abnormal) continue;
        rows.push({ dev, ev });
      }
    }

    rows.sort((a, b) => b.ev.startTime - a.ev.startTime);

    const faultCount = rows.filter((r) => r.ev.abnormal).length;
    els.outageCountSummary.textContent = `${rows.length} event${rows.length === 1 ? '' : 's'} (${faultCount} abnormal)`;

    if (rows.length === 0) {
      els.outagesTableBody.innerHTML = '<tr><td colspan="7" class="empty-cell">No outage events match the selected filter.</td></tr>';
      return;
    }

    els.outagesTableBody.innerHTML = rows.map(({ dev, ev }) => {
      const badgeClass = ev.abnormal ? 'is-p3' : (ev.pattern === 'pattern2' ? 'is-p2' : 'is-p1');
      return `
        <tr>
          <td><strong>${dev.shortLabel}</strong></td>
          <td>${D.formatISTDateTime(ev.startTime)}</td>
          <td>${D.formatISTDateTime(ev.endTime)}</td>
          <td>${D.formatDuration(ev.durationSec)}</td>
          <td>${ev.baseline.toFixed(2)} A</td>
          <td><span class="pattern-badge ${badgeClass}">${ev.patternLabel}</span></td>
          <td>
            <button class="btn btn-outline-primary btn-sm btn-plot-event"
              type="button"
              data-device-id="${dev.id}"
              data-start="${ev.startTime}"
              data-end="${ev.chargingEnd || ev.endTime}">
              Plot
            </button>
          </td>
        </tr>
      `;
    }).join('');

    els.outagesTableBody.querySelectorAll('.btn-plot-event').forEach((btn) => {
      btn.addEventListener('click', () => {
        const devId = btn.dataset.deviceId;
        const evStart = Number(btn.dataset.start);
        const evEnd = Number(btn.dataset.end);
        const padBefore = 4 * 60 * 1000;
        const padAfter = 3 * 60 * 1000;
        els.dialogOutages.close();
        applyRangeAndPlot(devId, evStart - padBefore, evEnd + padAfter);
        switchView('visualisation');
      });
    });
  }

  // ==================== DATA SOURCE, THINGSPEAK & IMPORT ====================
  function setFeedback(el, msg, type) {
    el.textContent = msg;
    el.className = 'inline-feedback' + (type ? ` is-${type}` : '');
  }

  function handleInjectOutage() {
    const devId = els.simDevice.value;
    const pattern = els.simPattern.value;
    const dev = state.devices[devId];
    if (!dev) return;

    const evt = Data.injectOutageEvent(dev, pattern);
    state.lastRefreshTs = Date.now();
    renderUpdatesDashboard();

    if (evt) {
      els.dialogSettings.close();
      applyRangeAndPlot(devId, evt.startTime - 4 * 60 * 1000, (evt.chargingEnd || evt.endTime) + 3 * 60 * 1000);
      switchView('visualisation');
    }
  }

  async function handleThingSpeakSync() {
    const devId = els.tsDevice.value;
    const channel = els.tsChannel.value.trim();
    const apiKey = els.tsApiKey.value.trim();
    const results = Math.min(8000, Math.max(50, Number(els.tsResults.value) || 1500));
    const fieldIn = els.tsFieldIn.value;
    const fieldOut = els.tsFieldOut.value;

    if (!channel || !/^\d+$/.test(channel)) {
      setFeedback(els.tsStatus, 'Enter a valid numeric ThingSpeak Channel ID.', 'err');
      return;
    }

    setFeedback(els.tsStatus, 'Fetching ThingSpeak feed...', '');
    const params = new URLSearchParams({ results: String(results) });
    if (apiKey) params.set('api_key', apiKey);
    const url = `https://api.thingspeak.com/channels/${channel}/feeds.json?${params.toString()}`;

    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const raw = Data.parseThingSpeakFeeds(json, fieldIn, fieldOut);
      if (raw.length === 0) throw new Error('Channel returned 0 valid numeric readings.');

      loadSeriesIntoDevice(devId, raw, 'thingspeak', `ThingSpeak #${channel}`);
      state.usingThingSpeak = true;
      els.modePill.className = 'mode-pill is-thingspeak';
      els.modeLabel.textContent = 'ThingSpeak';

      const dev = state.devices[devId];
      setFeedback(
        els.tsStatus,
        `Loaded ${dev.samples.length.toLocaleString()} samples · Detected ${dev.events.length} outage event(s).`,
        'ok'
      );
    } catch (err) {
      setFeedback(els.tsStatus, `Sync failed: ${err.message}`, 'err');
    }
  }

  function handleImportFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const devId = els.importDevice.value;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = Data.parseUploadedSeries(String(reader.result || ''), file.name);
        loadSeriesIntoDevice(devId, raw, 'imported', file.name);
        const dev = state.devices[devId];
        setFeedback(
          els.importStatus,
          `Imported ${dev.samples.length.toLocaleString()} resampled points from ${file.name} · Found ${dev.events.length} outage(s).`,
          'ok'
        );
      } catch (err) {
        setFeedback(els.importStatus, `Import error: ${err.message}`, 'err');
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  }

  function loadSeriesIntoDevice(devId, raw, sourceType, sourceLabel) {
    const dev = state.devices[devId];
    if (!dev) return;

    const analysed = D.detectOutagesAndLabel(raw, { deviceId: devId, resample: true });
    dev.raw = raw;
    dev.samples = analysed.samples;
    dev.events = analysed.events;
    dev.regions = analysed.regions;
    dev.hasFault = analysed.hasFault;
    dev.source = sourceType;
    dev.connectivity = sourceLabel;
    dev.showcaseWindow = null;

    const latest = analysed.samples[analysed.samples.length - 1];
    if (latest) {
      dev.baseIn = latest.input;
      dev.baseOut = latest.output;
    }

    state.lastRefreshTs = Date.now();
    renderUpdatesDashboard();
    loadLatestOutageWindow(devId);
  }

  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ==================== EVENT BINDING ====================
  function bindEvents() {
    els.tabUpdates.addEventListener('click', () => switchView('updates'));
    els.tabVis.addEventListener('click', () => switchView('visualisation'));

    els.btnManualRefresh.addEventListener('click', onAutoRefreshTick);

    // Vis controls
    els.form.addEventListener('submit', handleFormSubmit);
    els.selectDevice.addEventListener('change', () => {
      loadShowcaseOrLatest(els.selectDevice.value);
    });
    els.btnLatest.addEventListener('click', () => loadLatestOutageWindow(els.selectDevice.value));
    els.btnEmptyLatest.addEventListener('click', () => loadLatestOutageWindow(els.selectDevice.value));
    els.btnClear.addEventListener('click', handleClear);
    els.btnResetZoom.addEventListener('click', () => chart.resetZoom());
    els.btnPastOutages.addEventListener('click', openPastOutagesModal);

    // Live Start/End preview when editing date/time inputs
    [els.startDate, els.startTime, els.endDate, els.endTime].forEach((input) => {
      input.addEventListener('input', () => {
        const s = D.parseISTInputs(els.startDate.value, els.startTime.value || '00:00');
        const e = D.parseISTInputs(els.endDate.value, els.endTime.value || '23:59');
        updateSummaryReadout(s, e);
      });
    });

    // Legend toggles
    document.querySelectorAll('.legend-item[data-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.toggle;
        const active = btn.classList.toggle('active');
        chart.setVisibility(key, active);
      });
    });

    // Modal close buttons & light-dismiss backdrop click
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlg = document.getElementById(btn.dataset.close);
        if (dlg) dlg.close();
      });
    });
    [els.dialogOutages, els.dialogSettings].forEach((dlg) => {
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) dlg.close();
      });
    });

    // Past outages filters
    els.outageFilterDevice.addEventListener('change', renderPastOutagesTable);
    els.outageFilterPattern.addEventListener('change', renderPastOutagesTable);

    // Settings dialog actions
    els.btnOpenSettings.addEventListener('click', () => {
      els.simDevice.value = state.selectedDeviceId;
      els.tsDevice.value = state.selectedDeviceId;
      els.importDevice.value = state.selectedDeviceId;
      els.dialogSettings.showModal();
    });
    els.btnInjectOutage.addEventListener('click', handleInjectOutage);
    els.btnSyncTs.addEventListener('click', handleThingSpeakSync);
    els.importFile.addEventListener('change', handleImportFile);

    els.btnExportCsv.addEventListener('click', () => {
      const dev = state.devices[state.selectedDeviceId];
      if (!dev) return;
      triggerDownload(`ups-device-${dev.id}-data.csv`, Data.serializeToCSV(dev.samples), 'text/csv;charset=utf-8');
    });

    els.btnExportEvents.addEventListener('click', () => {
      const allEvents = [];
      for (const id of Object.keys(state.devices)) {
        for (const ev of state.devices[id].events) allEvents.push(ev);
      }
      allEvents.sort((a, b) => b.startTime - a.startTime);
      triggerDownload('ups-events-db.json', JSON.stringify(allEvents, null, 2), 'application/json');
    });

    els.btnResetDemo.addEventListener('click', () => {
      state.devices = Data.createDemoDataset();
      state.usingThingSpeak = false;
      state.lastRefreshTs = Date.now();
      els.modePill.className = 'mode-pill';
      els.modeLabel.textContent = 'Live Demo';
      setFeedback(els.tsStatus, '', '');
      setFeedback(els.importStatus, '', '');
      renderUpdatesDashboard();
      loadShowcaseOrLatest(state.selectedDeviceId);
      els.dialogSettings.close();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
