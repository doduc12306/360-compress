#!/usr/bin/env python3
import argparse
import subprocess
import shutil
import sys
import os

def check_ffmpeg():
    """Checks if FFmpeg is installed and accessible in the system path."""
    if shutil.which("ffmpeg") is None:
        print("Error: FFmpeg was not found on your system PATH.", file=sys.stderr)
        print("Please install FFmpeg and make sure it can be run from the command line.", file=sys.stderr)
        sys.exit(1)

def run_command(cmd):
    """Runs a system command and prints output."""
    print(f"Running command: {' '.join(cmd)}")
    try:
        process = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True
        )
        for line in process.stdout:
            print(line, end="")
        process.wait()
        if process.returncode != 0:
            raise subprocess.CalledProcessError(process.returncode, cmd)
    except Exception as e:
        print(f"\nExecution error: {e}", file=sys.stderr)
        sys.exit(1)

def main():
    parser = argparse.ArgumentParser(description="Encode and compress 360° equirectangular videos using FFmpeg.")
    parser.add_argument("-i", "--input", required=True, help="Path to the original 360° input video file.")
    parser.add_argument("-o", "--output", required=True, help="Path to write the compressed 360° output video file.")
    parser.add_argument("-c", "--codec", default="libx264", choices=["libx264", "libx265", "libaom-av1"],
                        help="Video codec to use. Choices: libx264 (H.264), libx265 (H.265/HEVC), libaom-av1 (AV1).")
    parser.add_argument("--crf", type=int, default=23, help="Constant Rate Factor (CRF). Lower is better quality (typical range: 18-35).")
    parser.add_argument("--bitrate", default=None, help="Target average bitrate (e.g., '5M', '800k'). Overrides CRF if specified.")
    parser.add_argument("--preset", default="medium", choices=["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"],
                        help="FFmpeg encoding preset. Controls trade-off between encoding speed and compression efficiency.")
    parser.add_argument("--resolution", default=None, help="Change resolution (e.g. '1920x1080', '3840x2160'). Format: WxH.")
    
    args = parser.parse_args()

    # Check input existence
    if not os.path.exists(args.input):
        print(f"Error: Input video '{args.input}' does not exist.", file=sys.stderr)
        sys.exit(1)

    # Check FFmpeg
    check_ffmpeg()

    # Make output directory if not exists
    output_dir = os.path.dirname(args.output)
    if output_dir and not os.path.exists(output_dir):
        os.makedirs(output_dir, exist_ok=True)

    # Build FFmpeg command
    cmd = ["ffmpeg", "-y", "-i", args.input]

    # Add video coding params
    cmd += ["-c:v", args.codec]
    
    if args.bitrate:
        cmd += ["-b:v", args.bitrate]
    else:
        cmd += ["-crf", str(args.crf)]

    cmd += ["-preset", args.preset]

    # Set pixel format (standard yuv420p for wide compatibility with web browsers)
    cmd += ["-pix_fmt", "yuv420p"]

    # Optional resolution change
    if args.resolution:
        w, h = args.resolution.lower().split("x")
        cmd += ["-vf", f"scale={w}:{h}"]

    # Keep audio by copying it, or disable if no audio
    cmd += ["-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]

    cmd.append(args.output)

    print(f"=== Compressing 360° Video ===")
    print(f"Input: {args.input}")
    print(f"Output: {args.output}")
    print(f"Codec: {args.codec} (Preset: {args.preset})")
    if args.bitrate:
        print(f"Target Bitrate: {args.bitrate}")
    else:
        print(f"Quality (CRF): {args.crf}")
    print(f"==============================")

    run_command(cmd)
    
    print("\nCompression complete!")

if __name__ == "__main__":
    main()
