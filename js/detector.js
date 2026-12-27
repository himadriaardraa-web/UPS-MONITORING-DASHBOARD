/**
 * UPS Outage Detection & Region Labelling Pipeline
 * Exact implementation of Section IV-D ("Outage Detection and Region Labelling")
 * and Section IV-B ("Calibration") from:
 * "Low-Cost IoT-Based Downtime Detection For UPS and Behaviour Analysis"
 * (COMSNETS 2026 — IIIT-Hyderabad)
 */
(function (global) {
  'use strict';

  const SAMPLE_INTERVAL_MS = 3000; // 3 s uniform grid
  const N_HIST = 100;             // ~5 min rolling baseline window
  const N_TAPER = 20;             // ~1 min sliding taper detection window
  const ONSET_RATIO = 0.10;       // I(t) <= 0.10 * B(t)
  const DEEP_OUTAGE_RATIO = 0.05; // I(t) <= 0.05 * B_outage
  const CHARGE_START_RATIO = 1.50;// I(t) >= 1.50 * B_outage
  const MAX_SEARCH_SAMPLES = 80;  // 4 min search limit (80 * 3 s = 240 s)
  const CHARGE_END_RATIO = 1.12;  // Taper concludes when back near float load

  // IST formatters (Asia/Kolkata, UTC+05:30)
  const IST_TZ = 'Asia/Kolkata';

  const istDateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  const istShortTime12 = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TZ,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });

  const istTime24 = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  const istDateISO = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  const istTimeHM = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  /**
   * Formats epoch ms as "19 Oct 2025, 00:53:59" (IST), matching Fig. 7.
   */
  function formatISTDateTime(tsMs) {
    if (!Number.isFinite(tsMs)) return '—';
    const parts = istDateTimeFormatter.formatToParts(new Date(tsMs));
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hour = map.hour === '24' ? '00' : map.hour;
    return `${map.day} ${map.month} ${map.year}, ${hour}:${map.minute}:${map.second}`;
  }

  /**
   * Formats epoch ms as "18 Sept 2025, 22:08:06" style for tooltip.
   */
  function formatTooltipIST(tsMs) {
    if (!Number.isFinite(tsMs)) return '—';
    return formatISTDateTime(tsMs).replace(' Sep ', ' Sept ');
  }

  /**
   * Formats epoch ms as "10:05 pm" (IST), matching Fig. 8 X-axis.
   */
  function formatAxisTime(tsMs, includeDate) {
    const t = istShortTime12.format(new Date(tsMs)).toLowerCase();
    if (!includeDate) return t;
    const parts = istDateTimeFormatter.formatToParts(new Date(tsMs));
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.day} ${map.month} ${t}`;
  }

  /**
   * Formats epoch ms as HH:mm:ss (IST), matching Fig. 7 "Last refresh".
   */
  function formatClockIST(tsMs) {
    const raw = istTime24.format(new Date(tsMs));
    return raw.startsWith('24:') ? '00:' + raw.slice(3) : raw;
  }

  /**
   * Formats epoch ms into YYYY-MM-DD and HH:mm strings in IST for <input>.
   */
  function toISTInputParts(tsMs) {
    const d = new Date(tsMs);
    let time = istTimeHM.format(d);
    if (time.startsWith('24:')) time = '00:' + time.slice(3);
    return {
      date: istDateISO.format(d),
      time
    };
  }

  /**
   * Parses date ("YYYY-MM-DD") and time ("HH:mm") as IST (+05:30) epoch ms.
   */
  function parseISTInputs(dateStr, timeStr) {
    if (!dateStr) return NaN;
    const t = timeStr && /^\d{2}:\d{2}(:\d{2})?$/.test(timeStr)
      ? (timeStr.length === 5 ? timeStr + ':00' : timeStr)
      : '00:00:00';
    return Date.parse(`${dateStr}T${t}+05:30`);
  }

  /**
   * Formats duration in seconds as "51s", "2m 10s", "1h 04m".
   */
  function formatDuration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return remS > 0 ? `${m}m ${String(remS).padStart(2, '0')}s` : `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${String(remM).padStart(2, '0')}m`;
  }

  /**
   * Linear calibration model (Section IV-B): I_cal = alpha * V_raw + beta
   */
  function calibrateCurrent(vRaw, alpha, beta) {
    return Math.max(0, alpha * vRaw + beta);
  }

  /**
   * Resample raw readings [{t, input, output}] onto a uniform 3 s grid (forward-filled).
   */
  function resample3s(rawSamples, maxGapPoints = 400) {
    if (!rawSamples || rawSamples.length === 0) return [];
    const sorted = rawSamples.slice().sort((a, b) => a.t - b.t);
    const out = [];

    let startT = sorted[0].t;
    let last = sorted[0];

    for (let i = 0; i < sorted.length; i++) {
      const next = sorted[i];
      if (i === 0) {
        out.push({ t: startT, input: next.input, output: next.output, label: 'normal' });
        last = next;
        continue;
      }

      const gapMs = next.t - last.t;
      const steps = Math.floor(gapMs / SAMPLE_INTERVAL_MS);

      if (steps <= 1) {
        // Snap closely spaced readings directly without dropping events
        out.push({ t: next.t, input: next.input, output: next.output, label: 'normal' });
        last = next;
      } else if (steps <= maxGapPoints) {
        // Forward-fill missing 3 s slots
        for (let k = 1; k < steps; k++) {
          out.push({
            t: last.t + k * SAMPLE_INTERVAL_MS,
            input: last.input,
            output: last.output,
            label: 'normal'
          });
        }
        out.push({ t: next.t, input: next.input, output: next.output, label: 'normal' });
        last = next;
      } else {
        // Very large disconnection gap: keep both endpoints without exploding memory
        out.push({ t: next.t, input: next.input, output: next.output, label: 'normal' });
        last = next;
      }
    }
    return out;
  }

  /**
   * Checks whether a sliding window of input currents shows a monotonically
   * non-increasing taper (with tiny tolerance for realistic sensor jitter).
   */
  function isNonIncreasingWindow(samples, startIdx, length, tolerance) {
    if (startIdx + length > samples.length) return false;
    let nonIncreasingSteps = 0;
    const totalSteps = length - 1;
    const first = samples[startIdx].input;
    const last = samples[startIdx + length - 1].input;

    if (last > first - 0.15) return false; // Must show genuine downward taper

    for (let k = 0; k < totalSteps; k++) {
      const curr = samples[startIdx + k].input;
      const next = samples[startIdx + k + 1].input;
      if (next <= curr + tolerance) {
        nonIncreasingSteps++;
      } else if (next - curr > tolerance * 3.5) {
        return false;
      }
    }
    return nonIncreasingSteps >= Math.floor(totalSteps * 0.85);
  }

  /**
   * Runs the full Section IV-D pipeline on a device's sorted 3 s series.
   * Assigns one of: 'normal' | 'outage' | 'stabilisation' | 'charging'
   * and returns { samples, events, regions, hasFault }.
   */
  function detectOutagesAndLabel(rawSamples, options = {}) {
    const deviceId = options.deviceId || '1';
    const shouldResample = options.resample !== false;
    const samples = shouldResample
      ? resample3s(rawSamples)
      : rawSamples.map((s) => ({ t: s.t, input: s.input, output: s.output, label: 'normal' }));

    const events = [];
    const n = samples.length;
    if (n === 0) {
      return { samples, events, regions: [], hasFault: false };
    }

    // Track rolling baseline B(t) over previous N_HIST normal samples
    const history = [];
    let historySum = 0;
    let i = 0;

    // Seed initial baseline using median/mean of opening samples if short
    const minHist = Math.min(20, n);

    while (i < n) {
      const cur = samples[i];
      const baseline = history.length >= minHist ? historySum / history.length : null;

      // Step 1: Outage onset: I(t) <= 0.10 * B(t)
      if (baseline !== null && baseline > 0.35 && cur.input <= ONSET_RATIO * baseline) {
        const bOutage = baseline;
        const onsetIdx = i;
        const deepThresh = DEEP_OUTAGE_RATIO * bOutage;

        // Step 2: Extend outage region while I(t) <= 0.05 * B_outage
        let j = i;
        while (j < n && samples[j].input <= Math.max(deepThresh, 0.05)) {
          samples[j].label = 'outage';
          j++;
        }
        // Guarantee at least the onset sample is marked outage
        if (j === onsetIdx) {
          samples[onsetIdx].label = 'outage';
          j = onsetIdx + 1;
        }
        const outageEndIdx = j - 1;

        // Step 3: Search forward up to 4 min (MAX_SEARCH_SAMPLES) for charging taper
        const chargeStartThresh = CHARGE_START_RATIO * bOutage;
        const searchLimit = Math.min(n - 1, outageEndIdx + MAX_SEARCH_SAMPLES);
        let chargeStartIdx = -1;
        let peakCurrent = 0;

        for (let k = outageEndIdx + 1; k <= searchLimit; k++) {
          const val = samples[k].input;
          if (val > peakCurrent) peakCurrent = val;

          if (val >= chargeStartThresh) {
            const winLen = Math.min(N_TAPER, n - k);
            // Allow matching near tail of short recordings
            if (winLen >= 6) {
              const tol = Math.max(0.08, bOutage * 0.035);
              if (isNonIncreasingWindow(samples, k, winLen, tol)) {
                chargeStartIdx = k;
                break;
              }
            }
          }
        }

        const eventId = `evt-${deviceId}-${samples[onsetIdx].t}`;

        if (chargeStartIdx !== -1) {
          // Label stabilisation region (outage end -> charging start)
          const stabStartIdx = outageEndIdx + 1;
          const stabEndIdx = chargeStartIdx - 1;
          let maxStabCurrent = 0;
          for (let k = stabStartIdx; k <= stabEndIdx; k++) {
            samples[k].label = 'stabilisation';
            if (samples[k].input > maxStabCurrent) maxStabCurrent = samples[k].input;
          }

          // Label charging region from chargeStartIdx through the bulk-to-taper tail
          let chargeEndIdx = Math.min(n - 1, chargeStartIdx + N_TAPER - 1);
          const taperStop = Math.max(bOutage * CHARGE_END_RATIO, bOutage + 0.25);
          for (let k = chargeStartIdx; k < n && k < chargeStartIdx + 160; k++) {
            samples[k].label = 'charging';
            if (samples[k].input > peakCurrent) peakCurrent = samples[k].input;
            chargeEndIdx = k;
            if (k >= chargeStartIdx + 8 && samples[k].input <= taperStop) {
              break;
            }
          }

          // Distinguish Pattern 1 (pronounced walk-in surge peak during/before charging) vs Pattern 2 (smooth recovery)
          const hasSurgePeak = peakCurrent >= bOutage * 2.15 || maxStabCurrent > peakCurrent * 1.08;
          const pattern = hasSurgePeak ? 'pattern1' : 'pattern2';
          const patternLabel = hasSurgePeak
            ? 'Pattern 1 — Surge & Charging'
            : 'Pattern 2 — Smooth Recovery';

          events.push({
            id: eventId,
            deviceId: String(deviceId),
            startTime: samples[onsetIdx].t,
            endTime: samples[outageEndIdx].t,
            durationSec: Math.max(3, (samples[outageEndIdx].t - samples[onsetIdx].t) / 1000 + 3),
            stabilisationStart: stabStartIdx <= stabEndIdx ? samples[stabStartIdx].t : null,
            stabilisationEnd: stabStartIdx <= stabEndIdx ? samples[stabEndIdx].t : null,
            chargingStart: samples[chargeStartIdx].t,
            chargingEnd: samples[chargeEndIdx].t,
            baseline: Number(bOutage.toFixed(2)),
            peakCurrent: Number(peakCurrent.toFixed(2)),
            avgOutputCurrent: Number(averageOutput(samples, onsetIdx, outageEndIdx).toFixed(2)),
            pattern,
            patternLabel,
            abnormal: false,
            incomplete: false
          });

          // Advance cursor past recovery window so baseline isn't polluted by charging surge
          i = chargeEndIdx + 1;
          continue;
        } else {
          // Check if the recording simply ended within the 4 min window (live ongoing outage/stabilisation)
          const samplesAfterOutage = n - 1 - outageEndIdx;
          const stillInOutage = outageEndIdx === n - 1;
          const incomplete = stillInOutage || samplesAfterOutage < 12;

          events.push({
            id: eventId,
            deviceId: String(deviceId),
            startTime: samples[onsetIdx].t,
            endTime: samples[outageEndIdx].t,
            durationSec: Math.max(3, (samples[outageEndIdx].t - samples[onsetIdx].t) / 1000 + 3),
            stabilisationStart: null,
            stabilisationEnd: null,
            chargingStart: null,
            chargingEnd: null,
            baseline: Number(bOutage.toFixed(2)),
            peakCurrent: Number(peakCurrent.toFixed(2)),
            avgOutputCurrent: Number(averageOutput(samples, onsetIdx, outageEndIdx).toFixed(2)),
            pattern: incomplete ? 'ongoing' : 'pattern3',
            patternLabel: incomplete
              ? 'Ongoing Outage / Awaiting Recovery'
              : 'Pattern 3 — No Charging (Fault)',
            abnormal: !incomplete,
            incomplete
          });

          i = outageEndIdx + 1;
          continue;
        }
      }

      // Normal sample: update rolling baseline window N_HIST
      if (cur.input > 0.2) {
        history.push(cur.input);
        historySum += cur.input;
        if (history.length > N_HIST) {
          historySum -= history.shift();
        }
      }
      i++;
    }

    // Build contiguous labelled region segments for fast canvas rendering
    const regions = [];
    let regStart = -1;
    let regLabel = 'normal';
    for (let k = 0; k < n; k++) {
      const lbl = samples[k].label;
      if (lbl !== regLabel) {
        if (regLabel !== 'normal' && regStart !== -1) {
          regions.push({
            label: regLabel,
            start: samples[regStart].t,
            end: samples[k].t
          });
        }
        regLabel = lbl;
        regStart = lbl !== 'normal' ? k : -1;
      }
    }
    if (regLabel !== 'normal' && regStart !== -1) {
      regions.push({
        label: regLabel,
        start: samples[regStart].t,
        end: samples[n - 1].t
      });
    }

    // Device flagged faulty if its most recent completed outage was abnormal (Pattern 3)
    const completedEvents = events.filter((e) => !e.incomplete);
    const lastCompleted = completedEvents.length ? completedEvents[completedEvents.length - 1] : null;
    const hasFault = Boolean(lastCompleted && lastCompleted.abnormal);

    return { samples, events, regions, hasFault };
  }

  function averageOutput(samples, startIdx, endIdx) {
    let sum = 0;
    let count = 0;
    for (let k = startIdx; k <= endIdx; k++) {
      sum += samples[k].output;
      count++;
    }
    return count > 0 ? sum / count : 0;
  }

  global.UPSDetector = {
    SAMPLE_INTERVAL_MS,
    N_HIST,
    N_TAPER,
    ONSET_RATIO,
    DEEP_OUTAGE_RATIO,
    CHARGE_START_RATIO,
    MAX_SEARCH_SAMPLES,
    calibrateCurrent,
    resample3s,
    detectOutagesAndLabel,
    formatISTDateTime,
    formatTooltipIST,
    formatAxisTime,
    formatClockIST,
    toISTInputParts,
    parseISTInputs,
    formatDuration
  };
})(window);
