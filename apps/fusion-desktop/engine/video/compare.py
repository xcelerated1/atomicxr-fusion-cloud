"""Before/after stabilization evidence (FUSION Video Studio). Run with OpenDroneMap's Python (has OpenCV + numpy).

    python compare.py <before.mp4> <after.mp4> <outDir>

Writes compare.json (shake metrics, same measurement for both), compare.jpg (4 before/after frame pairs) and
thumb.jpg (a frame of the stabilized clip). Shake = how far the camera path jumps around its own ~0.5 s smoothed
path (feature tracking at 960 px width): lower is steadier. Numbers are evidence; a person still watches it.
"""
import json
import os
import sys

import cv2
import numpy as np

before, after, out = sys.argv[1:4]
W = 960


def analyse(src, max_frames=2400):
    cap = cv2.VideoCapture(src)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30
    n_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    ok, f = cap.read()
    if not ok:
        raise SystemExit(f"can't read {src}")
    h = int(f.shape[0] * W / f.shape[1])
    prev = cv2.cvtColor(cv2.resize(f, (W, h)), cv2.COLOR_BGR2GRAY)
    picks = {int(i * max(1, min(n_total, max_frames) - 1) / 3) for i in range(4)}
    frames = {0: cv2.resize(f, (W, h))}
    moves = []
    n = 1
    while n < max_frames:
        ok, f = cap.read()
        if not ok:
            break
        small = cv2.resize(f, (W, h))
        if n in picks:
            frames[n] = small
        g = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        pts = cv2.goodFeaturesToTrack(prev, 300, 0.01, 12)
        dx = dy = da = 0.0
        if pts is not None and len(pts) >= 12:
            nxt, st, _ = cv2.calcOpticalFlowPyrLK(prev, g, pts, None)
            good = st.reshape(-1) == 1
            if good.sum() >= 12:
                m, _ = cv2.estimateAffinePartial2D(pts[good], nxt[good])
                if m is not None:
                    dx, dy, da = m[0, 2], m[1, 2], np.degrees(np.arctan2(m[1, 0], m[0, 0]))
        moves.append((dx, dy, da))
        prev = g
        n += 1
    cap.release()
    mv = np.array(moves) if moves else np.zeros((1, 3))
    traj = np.cumsum(mv, axis=0)
    k = max(3, int(round(fps / 2)) | 1)
    pad = np.pad(traj, ((k // 2, k // 2), (0, 0)), mode="edge")
    smooth = np.stack([np.convolve(pad[:, i], np.ones(k) / k, mode="valid") for i in range(3)], axis=1)
    jit = traj - smooth
    return {
        "frames": int(n),
        "fps": round(float(fps), 2),
        "shakePxRms": round(float(np.sqrt((jit[:, :2] ** 2).sum(axis=1).mean())), 3),
        "shakeDegRms": round(float(np.sqrt((jit[:, 2] ** 2).mean())), 4),
    }, frames


b, bf = analyse(before)
a, af = analyse(after)
res = {"before": b, "after": a}
if b["shakePxRms"] > 0:
    res["shakeChangePct"] = round(100 * (a["shakePxRms"] / b["shakePxRms"] - 1), 1)
    res["verdict"] = "steadier" if a["shakePxRms"] < b["shakePxRms"] * 0.9 else "worse" if a["shakePxRms"] > b["shakePxRms"] * 1.1 or a["shakeDegRms"] > b["shakeDegRms"] * 1.5 else "about the same"
os.makedirs(out, exist_ok=True)
rows = []
for i, key in enumerate(sorted(bf)[:4]):
    x = bf[key]
    y = af.get(key) if key in af else list(af.values())[min(i, len(af) - 1)]
    y = cv2.resize(y, (x.shape[1], x.shape[0]))
    for img, label in ((x, "ORIGINAL"), (y, "STABILIZED")):
        cv2.rectangle(img, (0, 0), (190, 30), (0, 0, 0), -1)
        cv2.putText(img, label, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)
    rows.append(np.hstack([x, y]))
sheet = np.vstack(rows)
cv2.imwrite(os.path.join(out, "compare.jpg"), cv2.resize(sheet, (sheet.shape[1] // 2, sheet.shape[0] // 2)), [cv2.IMWRITE_JPEG_QUALITY, 80])
first = list(af.values())[min(1, len(af) - 1)]
cv2.imwrite(os.path.join(out, "thumb.jpg"), cv2.resize(first, (640, int(first.shape[0] * 640 / first.shape[1]))), [cv2.IMWRITE_JPEG_QUALITY, 80])
json.dump(res, open(os.path.join(out, "compare.json"), "w"), indent=1)
print(json.dumps(res))
