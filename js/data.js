/**
 * Realistic multi-device UPS dataset matching the COMSNETS 2026 paper:
 * - 4 deployed campus UPS locations (20 Sep – 19 Oct 2025, 3 s interval)
 * - Exact Fig. 7 card values for Device #1 & Device #3
 * - Exact Fig. 8 showcase outage for Device #2 (18 Sept 2025, 22:05–22:15)
 * - All 3 observed patterns from Fig. 9 (Pattern 1 surge, Pattern 2 smooth, Pattern 3 fault)
 * - Live streaming tick generator + ThingSpeak / CSV / JSON importers
 */
(function (global) {
  'use strict';

  const STEP = 3000; // 3 seconds

  // Deterministic PRNG so initial dataset is crisp and reproducible
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function ist(isoNoOffset) {
    return Date.parse(`${isoNoOffset}+05:30`);
  }

  function round2(v) {
    return Math.round(v * 100) / 100;
  }

  /**
   * Generates one realistic window of 3 s samples containing a single event
   * (Pattern 1, Pattern 2, or Pattern 3) surrounded by stable normal operation.
   */
  function buildEventWindow(cfg) {
    const rand = mulberry32(cfg.seed);
    const startT = cfg.windowStart;
    const endT = cfg.windowEnd;
    const samples = [];

    const outageStart = cfg.outageStart;
    const outageEnd = cfg.outageEnd;
    const stabSec = cfg.stabSec ?? 36;
    const chargeSec = cfg.chargeSec ?? 114;

    const stabEnd = outageEnd + stabSec * 1000;
    const chargeEnd = stabEnd + chargeSec * 1000;
    const baseIn = cfg.baseIn;
    const baseOut = cfg.baseOut;

    for (let t = startT; t <= endT; t += STEP) {
      const noiseIn = (rand() - 0.5) * (cfg.noiseIn ?? 0.06);
      const noiseOut = (rand() - 0.5) * (cfg.noiseOut ?? 0.04);
      let input = baseIn + noiseIn;
      let output = baseOut + noiseOut;

      if (t >= outageStart && t <= outageEnd) {
        // Region B: Outage — input collapses near 0 A, output stays flat on battery
        input = 0.0;
        output = baseOut + (rand() - 0.5) * 0.03;
      } else if (cfg.pattern === 'pattern1') {
        if (t > outageEnd && t < stabEnd) {
          // Regions C-D: Stabilisation walk-in + short pre-charge spike
          const frac = (t - outageEnd) / Math.max(STEP, stabEnd - outageEnd);
          input = baseIn * (0.28 + frac * 0.92) + noiseIn;
          if (frac > 0.72 && frac < 0.86) {
            input = cfg.peakIn * 0.88;
          }
          output = baseOut + noiseOut;
        } else if (t >= stabEnd && t <= chargeEnd) {
          // Region E: Bulk-to-taper charging (monotonically decreasing from peak to float)
          const frac = (t - stabEnd) / Math.max(STEP, chargeEnd - stabEnd);
          const curve = Math.pow(1 - frac, 1.35);
          input = baseIn + (cfg.peakIn - baseIn) * curve + (rand() - 0.5) * 0.025;
          output = baseOut + noiseOut;
        }
      } else if (cfg.pattern === 'pattern2') {
        if (t > outageEnd && t < stabEnd) {
          // Smooth rectifier ramp without spike
          const frac = (t - outageEnd) / Math.max(STEP, stabEnd - outageEnd);
          input = baseIn * (0.35 + frac * 1.15) + noiseIn * 0.5;
          output = baseOut + noiseOut;
        } else if (t >= stabEnd && t <= chargeEnd) {
          // Gentle taper charging
          const frac = (t - stabEnd) / Math.max(STEP, chargeEnd - stabEnd);
          const curve = Math.pow(1 - frac, 1.15);
          input = baseIn + (cfg.peakIn - baseIn) * curve + (rand() - 0.5) * 0.02;
          output = baseOut + noiseOut;
        }
      } else if (cfg.pattern === 'pattern3') {
        // Malfunctioning UPS: jumps right back to normal load with NO stabilisation or charging
        if (t > outageEnd && t <= outageEnd + 6000) {
          input = baseIn * 0.78 + noiseIn;
        } else {
          input = baseIn + noiseIn;
        }
        output = baseOut + noiseOut;
      }

      samples.push({
        t,
        input: Math.max(0, round2(input)),
        output: Math.max(0, round2(output))
      });
    }

    return samples;
  }

  /**
   * Concatenates multiple non-overlapping event windows cleanly in chronological order.
   */
  function mergeWindows(windows) {
    const all = [];
    for (const w of windows) {
      for (const s of w) all.push(s);
    }
    all.sort((a, b) => a.t - b.t);
    const dedup = [];
    for (const s of all) {
      if (dedup.length === 0 || dedup[dedup.length - 1].t !== s.t) {
        dedup.push(s);
      }
    }
    return dedup;
  }

  const DEVICE_META = [
    {
      id: '1',
      label: 'Device #1',
      shortLabel: 'Device 1',
      location: 'Academic Block A — Lab UPS',
      connectivity: 'Wi-Fi',
      baseIn: 2.03,
      baseOut: 3.27
    },
    {
      id: '2',
      label: 'Device #2',
      shortLabel: 'Device 2',
      location: 'Remote Hostel Block — GSM UPS',
      connectivity: 'GSM (SIM800L)',
      baseIn: 3.42,
      baseOut: 3.42
    },
    {
      id: '3',
      label: 'Device #3',
      shortLabel: 'Device 3',
      location: 'Workshop Wing — Faulty UPS',
      connectivity: 'Wi-Fi',
      baseIn: 4.52,
      baseOut: 12.18
    },
    {
      id: '4',
      label: 'Device #4',
      shortLabel: 'Device 4',
      location: 'Campus Server Room UPS',
      connectivity: 'Wi-Fi',
      baseIn: 6.15,
      baseOut: 5.88
    }
  ];

  function createDemoDataset() {
    const devices = {};

    // Device #1 — Matches Fig. 7: last entry 19 Oct 2025, 00:53:59, I_in 2.03 A, I_out 3.27 A
    // Last outage: 18 Oct 2025, 18:59:33 -> 19:00:24 (Working properly)
    const d1Raw = mergeWindows([
      buildEventWindow({
        seed: 101,
        windowStart: ist('2025-10-12T10:00:00'),
        windowEnd: ist('2025-10-12T10:15:00'),
        outageStart: ist('2025-10-12T10:06:15'),
        outageEnd: ist('2025-10-12T10:07:45'),
        pattern: 'pattern2',
        baseIn: 2.08,
        baseOut: 3.24,
        peakIn: 4.15,
        stabSec: 33,
        chargeSec: 120
      }),
      buildEventWindow({
        seed: 102,
        windowStart: ist('2025-10-15T14:20:00'),
        windowEnd: ist('2025-10-15T14:35:00'),
        outageStart: ist('2025-10-15T14:26:00'),
        outageEnd: ist('2025-10-15T14:28:12'),
        pattern: 'pattern1',
        baseIn: 2.05,
        baseOut: 3.29,
        peakIn: 5.60,
        stabSec: 36,
        chargeSec: 132
      }),
      buildEventWindow({
        seed: 103,
        windowStart: ist('2025-10-18T18:53:00'),
        windowEnd: ist('2025-10-18T19:09:00'),
        outageStart: ist('2025-10-18T18:59:33'),
        outageEnd: ist('2025-10-18T19:00:24'),
        pattern: 'pattern1',
        baseIn: 2.03,
        baseOut: 3.27,
        peakIn: 5.35,
        stabSec: 33,
        chargeSec: 126
      }),
      // Fresh normal tail ending exactly at 19 Oct 2025, 00:53:59
      buildTail(ist('2025-10-19T00:48:02'), ist('2025-10-19T00:53:59'), 2.03, 3.27, 104)
    ]);
    // Pin exact final sample from Fig. 7
    d1Raw[d1Raw.length - 1] = { t: ist('2025-10-19T00:53:59'), input: 2.03, output: 3.27 };

    // Device #2 — Matches Fig. 8 showcase (18 Sept 2025, 22:05–22:15, I_in=0.00 A, I_out=3.42 A at 22:08:06)
    const d2Raw = mergeWindows([
      buildEventWindow({
        seed: 201,
        windowStart: ist('2025-09-18T22:00:00'),
        windowEnd: ist('2025-09-18T22:15:30'),
        outageStart: ist('2025-09-18T22:05:54'),
        outageEnd: ist('2025-09-18T22:08:42'),
        pattern: 'pattern1',
        baseIn: 3.42,
        baseOut: 3.42,
        peakIn: 9.85,
        stabSec: 36,
        chargeSec: 138
      }),
      buildEventWindow({
        seed: 202,
        windowStart: ist('2025-10-08T07:10:00'),
        windowEnd: ist('2025-10-08T07:25:00'),
        outageStart: ist('2025-10-08T07:16:12'),
        outageEnd: ist('2025-10-08T07:18:09'),
        pattern: 'pattern2',
        baseIn: 3.35,
        baseOut: 3.38,
        peakIn: 6.10,
        stabSec: 30,
        chargeSec: 114
      }),
      buildEventWindow({
        seed: 203,
        windowStart: ist('2025-10-18T21:10:00'),
        windowEnd: ist('2025-10-18T21:24:00'),
        outageStart: ist('2025-10-18T21:15:48'),
        outageEnd: ist('2025-10-18T21:17:30'),
        pattern: 'pattern1',
        baseIn: 3.40,
        baseOut: 3.44,
        peakIn: 9.10,
        stabSec: 39,
        chargeSec: 132
      }),
      buildTail(ist('2025-10-19T00:48:00'), ist('2025-10-19T00:53:57'), 3.41, 3.42, 204)
    ]);

    // Device #3 — Matches Fig. 7: last entry 19 Oct 2025, 00:53:59, I_in 4.52 A, I_out 12.18 A
    // Last outage: 18 Oct 2025, 18:59:30 -> 19:01:40 (Fault detected — Pattern 3, no charging!)
    const d3Raw = mergeWindows([
      buildEventWindow({
        seed: 301,
        windowStart: ist('2025-10-10T11:30:00'),
        windowEnd: ist('2025-10-10T11:46:00'),
        outageStart: ist('2025-10-10T11:36:18'),
        outageEnd: ist('2025-10-10T11:38:45'),
        pattern: 'pattern3',
        baseIn: 4.60,
        baseOut: 12.05,
        peakIn: 4.80
      }),
      buildEventWindow({
        seed: 302,
        windowStart: ist('2025-10-16T16:00:00'),
        windowEnd: ist('2025-10-16T16:16:00'),
        outageStart: ist('2025-10-16T16:06:15'),
        outageEnd: ist('2025-10-16T16:08:27'),
        pattern: 'pattern3',
        baseIn: 4.48,
        baseOut: 12.12,
        peakIn: 4.70
      }),
      buildEventWindow({
        seed: 303,
        windowStart: ist('2025-10-18T18:53:00'),
        windowEnd: ist('2025-10-18T19:10:00'),
        outageStart: ist('2025-10-18T18:59:30'),
        outageEnd: ist('2025-10-18T19:01:40'),
        pattern: 'pattern3',
        baseIn: 4.52,
        baseOut: 12.18,
        peakIn: 4.65
      }),
      buildTail(ist('2025-10-19T00:48:02'), ist('2025-10-19T00:53:59'), 4.52, 12.18, 304)
    ]);
    d3Raw[d3Raw.length - 1] = { t: ist('2025-10-19T00:53:59'), input: 4.52, output: 12.18 };

    // Device #4 — Healthy Server Room UPS (Pattern 2 + Pattern 1)
    const d4Raw = mergeWindows([
      buildEventWindow({
        seed: 401,
        windowStart: ist('2025-10-14T02:15:00'),
        windowEnd: ist('2025-10-14T02:30:00'),
        outageStart: ist('2025-10-14T02:21:00'),
        outageEnd: ist('2025-10-14T02:23:06'),
        pattern: 'pattern2',
        baseIn: 6.10,
        baseOut: 5.92,
        peakIn: 10.60,
        stabSec: 33,
        chargeSec: 129
      }),
      buildEventWindow({
        seed: 402,
        windowStart: ist('2025-10-18T23:00:00'),
        windowEnd: ist('2025-10-18T23:16:00'),
        outageStart: ist('2025-10-18T23:06:12'),
        outageEnd: ist('2025-10-18T23:07:39'),
        pattern: 'pattern1',
        baseIn: 6.15,
        baseOut: 5.88,
        peakIn: 14.20,
        stabSec: 36,
        chargeSec: 138
      }),
      buildTail(ist('2025-10-19T00:48:00'), ist('2025-10-19T00:53:57'), 6.15, 5.88, 404)
    ]);
    d4Raw[d4Raw.length - 1] = { t: ist('2025-10-19T00:53:57'), input: 6.15, output: 5.88 };

    const rawById = { '1': d1Raw, '2': d2Raw, '3': d3Raw, '4': d4Raw };

    for (const meta of DEVICE_META) {
      const analysed = global.UPSDetector.detectOutagesAndLabel(rawById[meta.id], {
        deviceId: meta.id,
        resample: false
      });
      devices[meta.id] = {
        ...meta,
        source: 'demo',
        raw: rawById[meta.id],
        samples: analysed.samples,
        events: analysed.events,
        regions: analysed.regions,
        hasFault: analysed.hasFault,
        showcaseWindow: meta.id === '2'
          ? { start: ist('2025-09-18T22:05:00'), end: ist('2025-09-18T22:15:00') }
          : null
      };
    }

    return devices;
  }

  function buildTail(startT, endT, baseIn, baseOut, seed) {
    const rand = mulberry32(seed);
    const out = [];
    for (let t = startT; t <= endT; t += STEP) {
      out.push({
        t,
        input: Math.max(0, round2(baseIn + (rand() - 0.5) * 0.06)),
        output: Math.max(0, round2(baseOut + (rand() - 0.5) * 0.04))
      });
    }
    return out;
  }

  /**
   * Appends one live simulated 3 s tick per device for the 5 s Updates auto-refresh.
   */
  function appendLiveTick(device) {
    const last = device.raw[device.raw.length - 1];
    if (!last) return;
    const nextT = last.t + 5000;
    const jitterIn = (Math.random() - 0.5) * 0.05;
    const jitterOut = (Math.random() - 0.5) * 0.04;
    const sample = {
      t: nextT,
      input: Math.max(0, round2(device.baseIn + jitterIn)),
      output: Math.max(0, round2(device.baseOut + jitterOut))
    };
    device.raw.push(sample);
    device.samples.push({ ...sample, label: 'normal' });
  }

  /**
   * Injects a full outage event right after the device's last timestamp
   * and re-runs the automatic detection pipeline.
   */
  function injectOutageEvent(device, pattern) {
    const last = device.raw[device.raw.length - 1];
    const startT = (last ? last.t : Date.now()) + STEP;
    const baseIn = device.baseIn;
    const baseOut = device.baseOut;

    const eventSamples = buildEventWindow({
      seed: Math.floor(Math.random() * 100000),
      windowStart: startT,
      windowEnd: startT + 11 * 60 * 1000,
      outageStart: startT + 5 * 60 * 1000 + 30000,
      outageEnd: startT + 6 * 60 * 1000 + 42000,
      pattern,
      baseIn,
      baseOut,
      peakIn: pattern === 'pattern1' ? baseIn * 2.7 : baseIn * 1.85,
      stabSec: 36,
      chargeSec: 126
    });

    device.raw = mergeWindows([device.raw, eventSamples]);
    const analysed = global.UPSDetector.detectOutagesAndLabel(device.raw, {
      deviceId: device.id,
      resample: false
    });
    device.samples = analysed.samples;
    device.events = analysed.events;
    device.regions = analysed.regions;
    device.hasFault = analysed.hasFault;
    return analysed.events[analysed.events.length - 1];
  }

  /**
   * Parses ThingSpeak feeds JSON into [{t, input, output}]
   */
  function parseThingSpeakFeeds(json, fieldIn, fieldOut) {
    const feeds = Array.isArray(json.feeds) ? json.feeds : [];
    const out = [];
    for (const f of feeds) {
      const t = Date.parse(f.created_at);
      const inp = parseFloat(f[fieldIn]);
      const outp = parseFloat(f[fieldOut]);
      if (Number.isFinite(t) && Number.isFinite(inp)) {
        out.push({
          t,
          input: Math.max(0, round2(inp)),
          output: Number.isFinite(outp) ? Math.max(0, round2(outp)) : 0
        });
      }
    }
    return out;
  }

  /**
   * Parses CSV or JSON file content into [{t, input, output}]
   */
  function parseUploadedSeries(text, filename) {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('File is empty.');

    if (filename.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed.feeds)) {
        return parseThingSpeakFeeds(parsed, 'field1', 'field2');
      }
      const arr = Array.isArray(parsed) ? parsed : (parsed.data || parsed.readings || []);
      return arr
        .map((row) => {
          const ts = row.timestamp ?? row.created_at ?? row.time ?? row.t;
          const t = typeof ts === 'number' ? ts : Date.parse(ts);
          const input = parseFloat(row.input_current ?? row.input ?? row.field1 ?? row.I_in);
          const output = parseFloat(row.output_current ?? row.output ?? row.field2 ?? row.I_out ?? 0);
          return Number.isFinite(t) && Number.isFinite(input)
            ? { t, input: Math.max(0, round2(input)), output: Number.isFinite(output) ? Math.max(0, round2(output)) : 0 }
            : null;
        })
        .filter(Boolean);
    }

    // CSV parsing
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) throw new Error('CSV must include a header row and data rows.');
    const headers = lines[0].split(',').map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ''));

    const idxTime = headers.findIndex((h) => /time|date|created|timestamp|^t$/.test(h));
    const idxIn = headers.findIndex((h) => /input|field1|i_in|^in$/.test(h));
    const idxOut = headers.findIndex((h) => /output|field2|i_out|^out$/.test(h));

    const tCol = idxTime >= 0 ? idxTime : 0;
    const inCol = idxIn >= 0 ? idxIn : 1;
    const outCol = idxOut >= 0 ? idxOut : 2;

    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
      if (cols.length < 2) continue;
      let t = Number(cols[tCol]);
      if (!Number.isFinite(t)) t = Date.parse(cols[tCol]);
      const input = parseFloat(cols[inCol]);
      const output = parseFloat(cols[outCol] ?? '0');
      if (Number.isFinite(t) && Number.isFinite(input)) {
        out.push({
          t,
          input: Math.max(0, round2(input)),
          output: Number.isFinite(output) ? Math.max(0, round2(output)) : 0
        });
      }
    }
    if (out.length === 0) throw new Error('No valid numeric rows found in CSV.');
    return out;
  }

  /**
   * Serializes a device series to CSV for local backup / download.
   */
  function serializeToCSV(samples) {
    const lines = ['timestamp_ist,timestamp_iso,input_current_a,output_current_a,label'];
    for (const s of samples) {
      lines.push(
        `"${global.UPSDetector.formatISTDateTime(s.t)}",${new Date(s.t).toISOString()},${s.input.toFixed(2)},${s.output.toFixed(2)},${s.label || 'normal'}`
      );
    }
    return lines.join('\n');
  }

  global.UPSData = {
    DEVICE_META,
    createDemoDataset,
    appendLiveTick,
    injectOutageEvent,
    parseThingSpeakFeeds,
    parseUploadedSeries,
    serializeToCSV
  };
})(window);
