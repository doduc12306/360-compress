#!/usr/bin/env python3
import argparse
import json
import os
import sys
import time
import cv2
import numpy as np
from tqdm import tqdm

def calculate_ssim(img1, img2):
    """Calculates Structural Similarity Index (SSIM) between two images."""
    C1 = (0.01 * 255)**2
    C2 = (0.03 * 255)**2
    
    img1 = img1.astype(np.float64)
    img2 = img2.astype(np.float64)
    
    # Mean
    mu1 = cv2.GaussianBlur(img1, (11, 11), 1.5)
    mu2 = cv2.GaussianBlur(img2, (11, 11), 1.5)
    
    mu1_sq = mu1**2
    mu2_sq = mu2**2
    mu1_mu2 = mu1 * mu2
    
    # Variance and Covariance
    sigma1_sq = cv2.GaussianBlur(img1**2, (11, 11), 1.5) - mu1_sq
    sigma2_sq = cv2.GaussianBlur(img2**2, (11, 11), 1.5) - mu2_sq
    sigma12 = cv2.GaussianBlur(img1 * img2, (11, 11), 1.5) - mu1_mu2
    
    num = (2 * mu1_mu2 + C1) * (2 * sigma12 + C2)
    den = (mu1_sq + mu2_sq + C1) * (sigma1_sq + sigma2_sq + C2)
    
    ssim_map = num / den
    return np.mean(ssim_map)

def generate_ws_weights(height, width):
    """Generates the cos-latitude spherical weights for an ERP image size."""
    weights = np.zeros((height, width), dtype=np.float64)
    for y in range(height):
        # Latitude theta in radians ranging from -pi/2 (bottom) to +pi/2 (top)
        theta = (y - (height - 1) / 2.0) * (np.pi / height)
        weights[y, :] = np.cos(theta)
    return weights

def process_videos(original_path, compressed_path, output_dir, save_heatmap=True):
    # Verify inputs
    if not os.path.exists(original_path):
        print(f"Error: Original video '{original_path}' not found.", file=sys.stderr)
        sys.exit(1)
    if not os.path.exists(compressed_path):
        print(f"Error: Compressed video '{compressed_path}' not found.", file=sys.stderr)
        sys.exit(1)
        
    os.makedirs(output_dir, exist_ok=True)
    
    # Open captures
    cap_orig = cv2.VideoCapture(original_path)
    cap_comp = cv2.VideoCapture(compressed_path)
    
    fps = cap_orig.get(cv2.CAP_PROP_FPS)
    total_frames = int(cap_orig.get(cv2.CAP_PROP_FRAME_COUNT))
    width = int(cap_orig.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap_orig.get(cv2.CAP_PROP_FRAME_HEIGHT))
    
    comp_width = int(cap_comp.get(cv2.CAP_PROP_FRAME_WIDTH))
    comp_height = int(cap_comp.get(cv2.CAP_PROP_FRAME_HEIGHT))
    
    print(f"Original Resolution: {width}x{height} | {total_frames} frames @ {fps:.2f} fps")
    print(f"Compressed Resolution: {comp_width}x{comp_height}")
    
    if width != comp_width or height != comp_height:
        print("Warning: Resolution mismatch. Compressed video will be resized to match original.")
        
    # Generate WS weights
    weights = generate_ws_weights(height, width)
    sum_weights_rgb = np.sum(weights) * 3  # For 3 channels (B, G, R)
    
    # Setup heatmap video writer if requested
    out_heatmap = None
    if save_heatmap:
        # Create output video of the same resolution as original
        # We will write an side-by-side video (Original vs Heatmap Overlay) OR overlay only.
        # Let's write a side-by-side or a simple 50-50 alpha blend overlay.
        # Let's save a side-by-side frame: Width x 2, Height. That way, the user can see compressed on left, heatmap on right.
        heatmap_path = os.path.join(output_dir, "distortion_heatmap.mp4")
        fourcc = cv2.VideoWriter_fourcc(*'mp4v')
        out_heatmap = cv2.VideoWriter(heatmap_path, fourcc, fps, (width * 2, height))
        print(f"Saving distortion heatmap video to: {heatmap_path}")
        
    metrics = []
    
    # Track execution time for latency
    start_time = time.time()
    
    for f_idx in tqdm(range(total_frames), desc="Calculating metrics"):
        ret_orig, frame_orig = cap_orig.read()
        ret_comp, frame_comp = cap_comp.read()
        
        if not ret_orig or not ret_comp:
            break
            
        # Resize compressed frame if mismatch
        if frame_comp.shape != frame_orig.shape:
            frame_comp = cv2.resize(frame_comp, (width, height), interpolation=cv2.INTER_CUBIC)
            
        # 1. Standard PSNR & MSE
        diff = frame_orig.astype(np.float64) - frame_comp.astype(np.float64)
        mse = np.mean(diff ** 2)
        
        if mse == 0:
            psnr = 100.0
        else:
            psnr = 10 * np.log10((255.0 ** 2) / mse)
            
        # 2. SSIM
        ssim = calculate_ssim(frame_orig, frame_comp)
        
        # 3. WS-PSNR
        # Apply cos-latitude weighting across channels
        weighted_diff_sq = (diff ** 2) * weights[:, :, np.newaxis]
        w_mse = np.sum(weighted_diff_sq) / sum_weights_rgb
        
        if w_mse == 0:
            ws_psnr = 100.0
        else:
            ws_psnr = 10 * np.log10((255.0 ** 2) / w_mse)
            
        # Store metrics
        metrics.append({
            "frame": f_idx,
            "time": round(f_idx / fps, 3),
            "psnr": round(psnr, 2),
            "ssim": round(ssim, 4),
            "ws_psnr": round(ws_psnr, 2)
        })
        
        # 4. Generate visual difference heatmap
        if save_heatmap:
            # Absolute difference map
            abs_diff = np.abs(diff)
            # Average difference across channels
            err_map = np.mean(abs_diff, axis=2).astype(np.uint8)
            
            # Amplify the error to make it visible
            # We multiply by a factor (e.g. 5) and clip at 255.
            amplified_err = np.clip(err_map.astype(np.float32) * 8.0, 0, 255).astype(np.uint8)
            
            # Apply COLORMAP_JET (blue for low error, red for high error)
            color_heatmap = cv2.applyColorMap(amplified_err, cv2.COLORMAP_JET)
            
            # Create overlay on compressed frame (70% compressed, 30% heatmap)
            overlay = cv2.addWeighted(frame_comp, 0.6, color_heatmap, 0.4, 0)
            
            # Create side-by-side image: Compressed vs Overlay Heatmap
            sbs_frame = np.hstack((frame_comp, overlay))
            out_heatmap.write(sbs_frame)
            
    # Clean up
    cap_orig.release()
    cap_comp.release()
    if out_heatmap:
        out_heatmap.release()
        
    end_time = time.time()
    total_latency = end_time - start_time
    avg_latency = total_latency / len(metrics) if metrics else 0
    
    # Save metrics JSON
    summary = {
        "global_averages": {
            "psnr": round(float(np.mean([m["psnr"] for m in metrics])), 2),
            "ssim": round(float(np.mean([m["ssim"] for m in metrics])), 4),
            "ws_psnr": round(float(np.mean([m["ws_psnr"] for m in metrics])), 2),
            "processing_latency_sec": round(total_latency, 2),
            "avg_frame_latency_ms": round(avg_latency * 1000, 2)
        },
        "frames": metrics
    }
    
    json_path = os.path.join(output_dir, "metrics.json")
    with open(json_path, "w") as f:
        json.dump(summary, f, indent=2)
        
    print("\n=== Processing Results ===")
    print(f"Average PSNR: {summary['global_averages']['psnr']} dB")
    print(f"Average SSIM: {summary['global_averages']['ssim']}")
    print(f"Average WS-PSNR: {summary['global_averages']['ws_psnr']} dB")
    print(f"Total processing latency: {total_latency:.2f} seconds ({summary['global_averages']['avg_frame_latency_ms']} ms/frame)")
    print(f"Metrics JSON saved to: {json_path}")
    print("==========================")

def main():
    parser = argparse.ArgumentParser(description="Calculate 360° spherical distortion metrics between raw and compressed videos.")
    parser.add_argument("-o", "--original", required=True, help="Path to original 360° video.")
    parser.add_argument("-c", "--compressed", required=True, help="Path to compressed 360° video.")
    parser.add_argument("-d", "--output_dir", default="backend/data/output", help="Directory to save output files (JSON + Heatmap).")
    parser.add_argument("--no_heatmap", action="store_true", help="Disable generating the visual heatmap video.")
    
    args = parser.parse_args()
    process_videos(args.original, args.compressed, args.output_dir, not args.no_heatmap)

if __name__ == "__main__":
    main()
