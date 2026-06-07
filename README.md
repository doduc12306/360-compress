# 360° Video Compression and Viewport Playback Analyzer

This project provides an end-to-end framework to compress 360° Equirectangular Projection (ERP) videos, compute spherical quality metrics (WS-PSNR, PSNR, SSIM, and 2D difference heatmaps), and visualize them in a web-based, viewport-driven interactive demonstration dashboard.

---

## Project Structure

```
├── backend/
│   ├── compress_360.py          # Script to compress ERP video using FFmpeg
│   └── calculate_distortion.py  # Script to calculate WS-PSNR and visual heatmaps
├── frontend/
│   ├── index.html               # Main dashboard HTML page
│   ├── style.css                # Custom CSS styling (glassmorphic dark theme)
│   └── app.js                   # Interactive logic (Three.js 360 player, Chart.js)
├── requirements.txt            # Python dependencies
└── README.md                   # Setup and usage guide
```

---

## Technical Background: WS-PSNR

Equirectangular Projection (ERP) is the standard format for storing and processing 360° video. However, ERP stretches spherical coordinates onto a 2D plane, causing severe stretching and oversampling near the poles (latitude $\theta \approx \pm 90^\circ$).

### The Problem with standard PSNR
Using standard Peak Signal-to-Noise Ratio (PSNR) on ERP frames assigns equal weight to all pixels. This over-represents quality loss near the poles, distorting the true spherical quality assessment.

### Weighted-to-Spherically-Uniform PSNR (WS-PSNR)
To solve this, WS-PSNR applies a weight factor based on the pixel's latitude position on the sphere to compute the Weighted Mean Squared Error (WMSE):

$$w(x, y) = \cos\left(\left(y - \frac{H - 1}{2}\right) \frac{\pi}{H}\right)$$

Where:
- $H$ is the image height.
- $y$ is the vertical pixel coordinate ($0 \le y < H$).
- $w(x, y)$ scales from $1.0$ at the equator ($y = H/2$) to $0.0$ at the poles ($y = 0$ or $y = H-1$).

The Weighted MSE (WMSE) is defined as:

$$\text{WMSE} = \frac{\sum_{x=0}^{W-1} \sum_{y=0}^{H-1} w(x, y) \cdot [I(x,y) - \hat{I}(x,y)]^2}{\sum_{x=0}^{W-1} \sum_{y=0}^{H-1} w(x, y)}$$

And the WS-PSNR is:

$$\text{WS-PSNR} = 10 \log_{10}\left(\frac{MAX_I^2}{\text{WMSE}}\right)$$

### Viewport PSNR (V-PSNR)
In practical streaming, the user only looks at a specific fraction of the sphere called the **Viewport** (e.g. $90^\circ \times 90^\circ$ FOV). Viewport PSNR computes standard/weighted quality strictly within the bounding box of pixels projected into the user's active viewport frustum, offering a direct measurement of user Quality of Experience (QoE).

---

## Installation & Setup

### 1. Prerequisites
- **Python 3.8+**
- **FFmpeg**: Must be installed and added to your system's PATH.
  - *Verify installation:* Open a terminal and run `ffmpeg -version`.

### 2. Backend Setup
Install the Python packages:
```bash
pip install -r requirements.txt
```

### 3. Frontend Setup
Since the frontend uses vanilla HTML/CSS/JS, no build steps or package managers (npm) are needed!
To bypass local file CORS constraints in web browsers, run Python's built-in lightweight web server from the project root:
```bash
python -m http.server 8000
```
Then, open [http://localhost:8000/frontend/](http://localhost:8000/frontend/) in your web browser.


---

## Running the Pipelines (Reproduction Guide)

### Step 1: Compress the 360° Video
Run `compress_360.py` to compress your equirectangular video file at different quality levels:
```bash
# High Quality compression (Low CRF, e.g. 18)
python backend/compress_360.py --input sample.mp4 --output backend/data/compressed_high.mp4 --crf 18 --preset medium

# Low Quality compression (High CRF, e.g. 38)
python backend/compress_360.py --input sample.mp4 --output backend/data/compressed_low.mp4 --crf 38 --preset medium
```

### Step 2: Calculate Distortion Maps and Metrics
Calculate frame-by-frame distortion maps and generate the metrics JSON file:
```bash
python backend/calculate_distortion.py --original sample.mp4 --compressed backend/data/compressed_low.mp4 --output_dir backend/data/output_low/
```
This script yields:
1. `distortion_heatmap.mp4`: A visual difference/MSE video map where higher error color shifts from blue -> green -> red.
2. `metrics.json`: Temporal metrics containing Frame Number, Time, standard PSNR, SSIM, and WS-PSNR.

### Step 3: Run Live Demo
Copy the generated outputs (`compressed_low.mp4`, `distortion_heatmap.mp4`, and `metrics.json`) into the frontend's public assets folder, or load them directly through the interactive file selection inputs in the Live Demo dashboard interface.
