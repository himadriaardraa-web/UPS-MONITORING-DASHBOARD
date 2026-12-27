/**
 * High-DPI Interactive Time-Series Chart Renderer (Fig. 8)
 * Renders dual RMS current lines (Input Current green, Output Current blue)
 * over colour-coded labelled regions (Outage, Stabilisation, Battery Charging)
 * with hover tooltips, crosshair dots, drag-to-zoom, wheel zoom, and ResizeObserver.
 */
(function (global) {
  'use strict';

  const REGION_STYLES = {
    outage: { fill: 'rgba(239, 68, 68, 0.20)', stroke: 'rgba(220, 38, 38, 0.32)', label: 'Outage' },
    stabilisation: { fill: 'rgba(245, 158, 11, 0.25)', stroke: 'rgba(217, 119, 6, 0.35)', label: 'Stabilisation' },
    charging: { fill: 'rgba(34, 197, 94, 0.19)', stroke: 'rgba(22, 163, 74, 0.30)', label: 'Battery Charging' }
  };

  class UPSChart {
    constructor(canvas, tooltipEl, emptyEl, onZoomChange) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.tooltip = tooltipEl;
      this.emptyEl = emptyEl;
      this.onZoomChange = onZoomChange || (() => {});

      this.samples = [];
      this.regions = [];
      this.fullStart = 0;
      this.fullEnd = 0;
      this.viewStart = 0;
      this.viewEnd = 0;

      this.visibility = {
        input: true,
        output: true,
        outage: true,
        stabilisation: true,
        charging: true
      };

      this.hoverIdx = -1;
      this.dragStartX = null;
      this.dragCurrentX = null;
      this.isDragging = false;
      this.pad = { top: 20, right: 20, bottom: 44, left: 54 };

      this.width = 0;
      this.height = 0;
      this.dpr = 1;

      this._bindEvents();
      this._resizeObserver = new ResizeObserver(() => this.resize());
      this._resizeObserver.observe(this.canvas.parentElement);
      this.resize();
    }

    setData(samples, regions, rangeStart, rangeEnd) {
      this.samples = samples || [];
      this.regions = regions || [];
      if (this.samples.length > 0) {
        this.fullStart = Number.isFinite(rangeStart) ? rangeStart : this.samples[0].t;
        this.fullEnd = Number.isFinite(rangeEnd) ? rangeEnd : this.samples[this.samples.length - 1].t;
        if (this.fullEnd <= this.fullStart) {
          this.fullEnd = this.fullStart + 60000;
        }
        this.viewStart = this.fullStart;
        this.viewEnd = this.fullEnd;
      } else {
        this.fullStart = this.fullEnd = this.viewStart = this.viewEnd = 0;
      }
      this.hoverIdx = -1;
      this.tooltip.hidden = true;
      this.onZoomChange(false);
      this.draw();
    }

    setVisibility(key, visible) {
      this.visibility[key] = visible;
      this.draw();
    }

    resetZoom() {
      this.viewStart = this.fullStart;
      this.viewEnd = this.fullEnd;
      this.onZoomChange(false);
      this.draw();
    }

    resize() {
      const rect = this.canvas.parentElement.getBoundingClientRect();
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.width = Math.max(200, Math.floor(rect.width));
      this.height = Math.max(200, Math.floor(rect.height));
      this.canvas.width = Math.floor(this.width * this.dpr);
      this.canvas.height = Math.floor(this.height * this.dpr);
      this.canvas.style.width = `${this.width}px`;
      this.canvas.style.height = `${this.height}px`;
      this.draw();
    }

    _plotRect() {
      return {
        left: this.pad.left,
        top: this.pad.top,
        right: this.width - this.pad.right,
        bottom: this.height - this.pad.bottom,
        width: Math.max(10, this.width - this.pad.left - this.pad.right),
        height: Math.max(10, this.height - this.pad.top - this.pad.bottom)
      };
    }

    _getVisibleSamples() {
      const arr = this.samples;
      if (arr.length === 0) return { start: 0, end: -1 };
      const lo = this._lowerBound(arr, this.viewStart);
      const hi = this._upperBound(arr, this.viewEnd);
      return {
        start: Math.max(0, lo - 1),
        end: Math.min(arr.length - 1, hi + 1)
      };
    }

    _lowerBound(arr, target) {
      let l = 0, r = arr.length;
      while (l < r) {
        const m = (l + r) >>> 1;
        if (arr[m].t < target) l = m + 1;
        else r = m;
      }
      return l;
    }

    _upperBound(arr, target) {
      let l = 0, r = arr.length;
      while (l < r) {
        const m = (l + r) >>> 1;
        if (arr[m].t <= target) l = m + 1;
        else r = m;
      }
      return Math.max(0, l - 1);
    }

    _niceTimeStep(spanMs, targetTicks) {
      const rough = spanMs / Math.max(1, targetTicks);
      const candidates = [
        60 * 1000,         // 1 min
        2 * 60 * 1000,     // 2 min
        5 * 60 * 1000,     // 5 min
        10 * 60 * 1000,    // 10 min
        15 * 60 * 1000,    // 15 min
        30 * 60 * 1000,    // 30 min
        60 * 60 * 1000,    // 1 hr
        3 * 60 * 60 * 1000,// 3 hr
        6 * 60 * 60 * 1000,// 6 hr
        12 * 60 * 60 * 1000,// 12 hr
        24 * 60 * 60 * 1000 // 1 day
      ];
      for (const c of candidates) {
        if (c >= rough * 0.85) return c;
      }
      return candidates[candidates.length - 1];
    }

    _niceYMax(maxVal) {
      if (maxVal <= 1) return 2;
      if (maxVal <= 4) return 5;
      if (maxVal <= 6.5) return 7;
      if (maxVal <= 9.5) return 10;
      if (maxVal <= 14.2) return 15;
      if (maxVal <= 19) return 20;
      return Math.ceil(maxVal / 5) * 5;
    }

    draw() {
      const ctx = this.ctx;
      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.clearRect(0, 0, this.width, this.height);

      if (!this.samples || this.samples.length === 0) {
        this.emptyEl.hidden = false;
        ctx.restore();
        return;
      }
      this.emptyEl.hidden = true;

      const p = this._plotRect();
      const span = Math.max(1000, this.viewEnd - this.viewStart);
      const bounds = this._getVisibleSamples();

      // Determine Y max based on visible series
      let rawMax = 0;
      for (let i = bounds.start; i <= bounds.end; i++) {
        const s = this.samples[i];
        if (this.visibility.input && s.input > rawMax) rawMax = s.input;
        if (this.visibility.output && s.output > rawMax) rawMax = s.output;
      }
      const yMax = this._niceYMax(rawMax * 1.12);

      const xOf = (t) => p.left + ((t - this.viewStart) / span) * p.width;
      const yOf = (v) => p.bottom - (Math.max(0, v) / yMax) * p.height;

      // Subtle plot frame background
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(p.left, p.top, p.width, p.height);

      // Clip to plot area for regions and curves
      ctx.save();
      ctx.beginPath();
      ctx.rect(p.left, p.top, p.width, p.height);
      ctx.clip();

      // 1. Draw shaded colour-coded regions behind lines
      for (const reg of this.regions) {
        if (!this.visibility[reg.label]) continue;
        if (reg.end < this.viewStart || reg.start > this.viewEnd) continue;
        const style = REGION_STYLES[reg.label];
        if (!style) continue;

        const rx1 = Math.max(p.left, xOf(reg.start));
        const rx2 = Math.min(p.right, xOf(reg.end));
        const rw = Math.max(2, rx2 - rx1);

        ctx.fillStyle = style.fill;
        ctx.fillRect(rx1, p.top, rw, p.height);

        // Delicate boundary line matching Fig. 8 / Fig. 3
        ctx.strokeStyle = style.stroke;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(rx1, p.top);
        ctx.lineTo(rx1, p.bottom);
        ctx.moveTo(rx2, p.top);
        ctx.lineTo(rx2, p.bottom);
        ctx.stroke();
      }

      // 2. Horizontal gridlines
      const ySteps = yMax <= 7 ? yMax : 5;
      ctx.strokeStyle = '#e5e7eb';
      ctx.lineWidth = 1;
      for (let i = 0; i <= ySteps; i++) {
        const val = (yMax / ySteps) * i;
        const y = Math.round(yOf(val)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(p.left, y);
        ctx.lineTo(p.right, y);
        ctx.stroke();
      }

      // 3. Line series (Output blue first, Input green on top for clarity matching Fig. 8)
      const stride = Math.max(1, Math.floor((bounds.end - bounds.start) / (p.width * 1.5)));

      if (this.visibility.output) {
        this._drawSeries(ctx, bounds.start, bounds.end, stride, xOf, yOf, 'output', '#2563eb', 2.2);
      }
      if (this.visibility.input) {
        this._drawSeries(ctx, bounds.start, bounds.end, stride, xOf, yOf, 'input', '#16a34a', 2.2);
      }

      // 4. Drag-to-zoom selection overlay
      if (this.isDragging && this.dragStartX !== null && this.dragCurrentX !== null) {
        const sx = Math.max(p.left, Math.min(this.dragStartX, this.dragCurrentX));
        const ex = Math.min(p.right, Math.max(this.dragStartX, this.dragCurrentX));
        ctx.fillStyle = 'rgba(37, 99, 235, 0.12)';
        ctx.fillRect(sx, p.top, ex - sx, p.height);
        ctx.strokeStyle = 'rgba(37, 99, 235, 0.6)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx, p.top, ex - sx, p.height);
      }

      // 5. Hover vertical crosshair + active points
      if (this.hoverIdx >= 0 && this.hoverIdx < this.samples.length && !this.isDragging) {
        const pt = this.samples[this.hoverIdx];
        const hx = xOf(pt.t);
        if (hx >= p.left && hx <= p.right) {
          ctx.save();
          ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(hx, p.top);
          ctx.lineTo(hx, p.bottom);
          ctx.stroke();
          ctx.restore();

          if (this.visibility.output) {
            this._drawDot(ctx, hx, yOf(pt.output), '#2563eb');
          }
          if (this.visibility.input) {
            this._drawDot(ctx, hx, yOf(pt.input), '#16a34a');
          }
        }
      }

      ctx.restore(); // end clip

      // Plot outer border
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.strokeRect(p.left + 0.5, p.top + 0.5, p.width - 1, p.height - 1);

      // 6. Y-axis tick labels
      ctx.fillStyle = '#64748b';
      ctx.font = '500 11px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= ySteps; i++) {
        const val = (yMax / ySteps) * i;
        const label = Number.isInteger(val) ? String(val) : val.toFixed(1);
        ctx.fillText(label, p.left - 8, yOf(val));
      }

      // Y-axis title ("Current (A)")
      ctx.save();
      ctx.translate(15, p.top + p.height / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = '#475569';
      ctx.font = '600 12px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Current (A)', 0, 0);
      ctx.restore();

      // 7. X-axis ticks ("10:05 pm", etc. matching Fig. 8 — snap cleanly to avoid duplicate minute labels)
      const targetTicks = Math.max(4, Math.min(10, Math.floor(p.width / 92)));
      const includeDate = span > 18 * 60 * 60 * 1000;
      const tickStepMs = this._niceTimeStep(span, targetTicks);
      const firstTick = Math.ceil(this.viewStart / tickStepMs) * tickStepMs;

      ctx.fillStyle = '#64748b';
      ctx.font = '500 11px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textBaseline = 'top';

      let lastLabel = '';
      for (let t = firstTick; t <= this.viewEnd; t += tickStepMs) {
        const tx = xOf(t);
        if (tx < p.left + 8 || tx > p.right - 8) continue;

        const label = global.UPSDetector.formatAxisTime(t, includeDate);
        if (label === lastLabel) continue;
        lastLabel = label;

        ctx.strokeStyle = '#cbd5e1';
        ctx.beginPath();
        ctx.moveTo(tx, p.bottom);
        ctx.lineTo(tx, p.bottom + 4);
        ctx.stroke();

        ctx.textAlign = tx < p.left + 32 ? 'left' : (tx > p.right - 32 ? 'right' : 'center');
        ctx.fillText(label, tx, p.bottom + 7);
      }

      // X-axis title ("Time")
      ctx.fillStyle = '#475569';
      ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Time', p.left + p.width / 2, p.bottom + 26);

      ctx.restore();
    }

    _drawSeries(ctx, startIdx, endIdx, stride, xOf, yOf, field, color, lineWidth) {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i <= endIdx; i += stride) {
        const s = this.samples[i];
        const x = xOf(s.t);
        const y = yOf(s[field]);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      // Always include final sample point
      if (endIdx >= startIdx) {
        const last = this.samples[endIdx];
        ctx.lineTo(xOf(last.t), yOf(last[field]));
      }
      ctx.stroke();
    }

    _drawDot(ctx, x, y, color) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x, y, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, 3.6, 0, Math.PI * 2);
      ctx.fill();
    }

    _findNearestIndex(timeMs) {
      const arr = this.samples;
      if (arr.length === 0) return -1;
      const idx = this._lowerBound(arr, timeMs);
      if (idx === 0) return 0;
      if (idx >= arr.length) return arr.length - 1;
      return Math.abs(arr[idx].t - timeMs) < Math.abs(arr[idx - 1].t - timeMs) ? idx : idx - 1;
    }

    _updateTooltip(idx, pointerX, pointerY) {
      if (idx < 0 || idx >= this.samples.length) {
        this.tooltip.hidden = true;
        return;
      }
      const pt = this.samples[idx];
      const lbl = pt.label || 'normal';
      const lblText = {
        normal: 'Normal Operation',
        outage: 'Outage',
        stabilisation: 'Stabilisation',
        charging: 'Battery Charging'
      }[lbl] || 'Normal Operation';

      this.tooltip.querySelector('#tooltip-time').textContent = global.UPSDetector.formatTooltipIST(pt.t);
      this.tooltip.querySelector('#tooltip-in-val').textContent = `${pt.input.toFixed(2)} A`;
      this.tooltip.querySelector('#tooltip-out-val').textContent = `${pt.output.toFixed(2)} A`;
      const regEl = this.tooltip.querySelector('#tooltip-region');
      regEl.textContent = lblText;
      regEl.className = `tooltip-region is-${lbl}`;

      this.tooltip.hidden = false;
      const tw = this.tooltip.offsetWidth || 195;
      const th = this.tooltip.offsetHeight || 96;

      let left = pointerX + 16;
      if (left + tw > this.width - 10) {
        left = pointerX - tw - 16;
      }
      let top = pointerY - th / 2;
      top = Math.max(10, Math.min(this.height - th - 10, top));

      this.tooltip.style.left = `${Math.max(8, left)}px`;
      this.tooltip.style.top = `${top}px`;
    }

    _bindEvents() {
      const c = this.canvas;

      c.addEventListener('pointerdown', (e) => {
        if (this.samples.length === 0) return;
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const p = this._plotRect();
        if (x < p.left || x > p.right) return;
        this.isDragging = true;
        this.dragStartX = x;
        this.dragCurrentX = x;
        c.setPointerCapture(e.pointerId);
        this.tooltip.hidden = true;
      });

      c.addEventListener('pointermove', (e) => {
        if (this.samples.length === 0) return;
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const p = this._plotRect();

        if (this.isDragging) {
          this.dragCurrentX = Math.max(p.left, Math.min(p.right, x));
          this.draw();
          return;
        }

        if (x < p.left || x > p.right || y < p.top || y > p.bottom) {
          if (this.hoverIdx !== -1) {
            this.hoverIdx = -1;
            this.tooltip.hidden = true;
            this.draw();
          }
          return;
        }

        const t = this.viewStart + ((x - p.left) / p.width) * (this.viewEnd - this.viewStart);
        const idx = this._findNearestIndex(t);
        if (idx !== this.hoverIdx) {
          this.hoverIdx = idx;
          this.draw();
        }
        this._updateTooltip(idx, x, y);
      });

      c.addEventListener('pointerup', (e) => {
        if (!this.isDragging) return;
        this.isDragging = false;
        const p = this._plotRect();
        const x1 = Math.max(p.left, Math.min(this.dragStartX, this.dragCurrentX));
        const x2 = Math.min(p.right, Math.max(this.dragStartX, this.dragCurrentX));
        if (x2 - x1 > 18) {
          const span = this.viewEnd - this.viewStart;
          const nextStart = this.viewStart + ((x1 - p.left) / p.width) * span;
          const nextEnd = this.viewStart + ((x2 - p.left) / p.width) * span;
          if (nextEnd - nextStart >= 15000) {
            this.viewStart = nextStart;
            this.viewEnd = nextEnd;
            this.onZoomChange(true);
          }
        }
        this.dragStartX = this.dragCurrentX = null;
        if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
        this.draw();
      });

      c.addEventListener('pointerleave', () => {
        if (!this.isDragging) {
          this.hoverIdx = -1;
          this.tooltip.hidden = true;
          this.draw();
        }
      });

      c.addEventListener('dblclick', () => {
        if (this.viewStart !== this.fullStart || this.viewEnd !== this.fullEnd) {
          this.resetZoom();
        }
      });

      c.addEventListener('wheel', (e) => {
        if (this.samples.length === 0) return;
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const p = this._plotRect();
        if (x < p.left || x > p.right) return;
        e.preventDefault();

        const span = this.viewEnd - this.viewStart;
        const fullSpan = Math.max(15000, this.fullEnd - this.fullStart);
        const factor = e.deltaY < 0 ? 0.78 : 1.28;
        const nextSpan = Math.max(30000, Math.min(fullSpan, span * factor));

        const anchorRatio = (x - p.left) / p.width;
        const anchorT = this.viewStart + anchorRatio * span;
        let nextStart = anchorT - anchorRatio * nextSpan;
        let nextEnd = nextStart + nextSpan;

        if (nextStart < this.fullStart) {
          nextStart = this.fullStart;
          nextEnd = Math.min(this.fullEnd, nextStart + nextSpan);
        }
        if (nextEnd > this.fullEnd) {
          nextEnd = this.fullEnd;
          nextStart = Math.max(this.fullStart, nextEnd - nextSpan);
        }

        this.viewStart = nextStart;
        this.viewEnd = nextEnd;
        const zoomed = nextStart > this.fullStart + 100 || nextEnd < this.fullEnd - 100;
        this.onZoomChange(zoomed);
        this.draw();
      }, { passive: false });
    }
  }

  global.UPSChart = UPSChart;
})(window);
