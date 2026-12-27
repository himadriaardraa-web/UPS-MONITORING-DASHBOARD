# UPS Downtime Detection & Behaviour Analysis Dashboard

Ready-to-use web dashboard implementing the exact interface and detection pipeline described in:

> **Low-Cost IoT-Based Downtime Detection For UPS and Behaviour Analysis**  
> Sannidhya Gupta, Prakash Nayak, Sachin Chaudhari — *IIIT-Hyderabad (COMSNETS 2026)*

## What's Included

1. **Updates Dashboard (`Fig. 7`)**
   - Header with **`Updates of each location`**, **`Auto-refreshing every 5s`**, and live **`Last refresh`** IST clock.
   - Multi-device status cards (`Device #1` – `Device #4`) displaying:
     - `LAST ENTRY AT:` (IST timestamp)
     - `Input Current (RMS)` & `Output Current (RMS)`
     - `Last power outage` (`Outage start time` / `Outage end time`)
     - `Working status:` (`Working properly` in green / `Fault detected` in red)
     - `* All timestamps are in IST`
   - Clicking any card jumps directly to its waveform in the Visualisation Dashboard.

2. **Visualisation Dashboard (`Fig. 8`)**
   - Top control bar with `Device` selector, `Latest Data`, `Start Date` / `Start Time`, `End Date` / `End Time`, `Start:` / `End:` readout, `Submit`, `Clear`, and `View Past Outages`.
   - Interactive HiDPI `<canvas>` chart plotting **Input Current** (green) and **Output Current** (blue) with colour-coded shaded regions:
     - **Outage** (pink/red)
     - **Stabilisation** (amber/yellow)
     - **Battery Charging** (green)
   - Floating hover tooltips showing IST timestamp, exact `Input Current`, `Output Current`, and state label.
   - Drag-to-zoom, scroll-wheel zoom, double-click reset, and clickable legend items to toggle any series or region band.

3. **Outage Detection & Region Labelling Pipeline (`Section IV-D`)**
   - 3 s uniform resampling, rolling baseline `B(t)` (`N_hist = 100`), frozen `B_outage`.
   - Onset threshold `I(t) <= 0.10 × B(t)`, deep-outage extension `I(t) <= 0.05 × B_outage`.
   - Forward 4-minute charging search (`N_taper = 20`, start `>= 1.50 × B_outage`, monotonically non-increasing taper).
   - Automatic classification of **Pattern 1** (surge + charging), **Pattern 2** (smooth recovery), and **Pattern 3** (no charging — **Fault detected**).

4. **Ready for Real Hardware & Local Files**
   - Click **Data Source** in the top-right bar to:
     - **Inject live Pattern 1 / 2 / 3 outage events** and watch real-time detection
     - **Connect ThingSpeak** channels (`Channel ID`, `Read API Key`, field mapping)
     - **Import CSV / JSON** logs (`timestamp, input_current, output_current`)
     - **Export** current device CSV or Events DB JSON

## Quick Start

### Option 1 — Instant (No install required)
Double-click **`index.html`** to open the dashboard directly in any modern browser. It works fully offline with realistic pre-loaded data matching Figures 7, 8, and 9.

### Option 2 — With Optional Python + SQLite Backend (`Fig. 5`)
```powershell
python backend/server.py
```
Then open `http://localhost:8080`. The backend exposes:
- `GET /api/health`
- `GET /api/updates`
- `GET /api/series?device=1&start=...&end=...`
- `GET /api/outages?device=1`
- `POST /api/ingest` (accepts ESP32 bulk JSON uploads)
- `POST /api/sync-thingspeak` (mirrors ThingSpeak into SQLite `Local DB` + `Events DB`)

## Deploy to GitHub & GitHub Pages

This project requires **no build step** (`index.html`, `styles.css`, and `js/*.js` are pure static assets) and includes `.nojekyll`, `.gitignore`, and `.github/workflows/pages.yml` ready for GitHub Pages.

```powershell
# 1. Inside this folder, add your GitHub repository remote
git remote add origin https://github.com/<your-username>/<your-repo>.git

# 2. Push the ready-to-use commit
git push -u origin main
```

To enable live hosting on GitHub Pages:
1. Open your repository on GitHub → **Settings** → **Pages**.
2. Under **Build and deployment → Source**, choose **GitHub Actions** (or **Deploy from a branch** → `main` / `/ (root)`).
3. Your dashboard will be live at `https://<your-username>.github.io/<your-repo>/`.

## Repository Structure

```text
ups-monitoring-dashboard/
├── index.html                    # Main static entry point (Updates + Visualisation views)
├── styles.css                    # Light-mode responsive UI matching Fig. 7 & Fig. 8
├── js/
│   ├── detector.js               # Section IV-D outage detection & region labelling
│   ├── data.js                   # Multi-device dataset, ThingSpeak & CSV/JSON parsers
│   ├── chart.js                  # Interactive HiDPI canvas chart with tooltips & zoom
│   └── app.js                    # Dashboard controller & 5 s auto-refresh loop
├── backend/
│   └── server.py                 # Optional zero-dependency Python + SQLite server
├── .github/workflows/pages.yml   # Automated GitHub Pages deployment
├── .gitignore
├── .nojekyll
└── README.md
```
