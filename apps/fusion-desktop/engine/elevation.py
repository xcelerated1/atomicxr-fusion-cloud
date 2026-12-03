"""Display-only elevation color range. Original GeoTIFF cells and measurement ranges stay untouched.

GDAL color-relief: https://gdal.org/en/stable/programs/gdaldem.html#color-relief
NumPy percentile: https://numpy.org/doc/stable/reference/generated/numpy.percentile.html
"""
import math
import os
import subprocess
import sys

import numpy as np
import rasterio
from osgeo import gdal
from rasterio.enums import Resampling

gdal.UseExceptions()
RECIPE = "percentile-2-98-v1"


def display_range(filename):
    with rasterio.open(filename) as image:
        scale = max(1.0, max(image.width, image.height) / 1024.0)
        width, height = max(1, round(image.width / scale)), max(1, round(image.height / scale))
        sample = image.read(1, out_shape=(height, width), masked=True, resampling=Resampling.nearest)
        values = sample.compressed().astype("float64")
        values = values[np.isfinite(values)]
    if not values.size:
        raise ValueError("Elevation has no finite, valid cells for its color scale")
    low, high = (float(value) for value in np.percentile(values, [2, 98], method="linear"))
    if high <= low:
        padding = max(0.01, abs(low) * 1e-6)
        low, high = low - padding, high + padding
    return {"min": low, "max": high, "recipe": RECIPE, "lowerPercentile": 2, "upperPercentile": 98,
            "sampleValidPixels": int(values.size), "sampleWidth": width, "sampleHeight": height}


def colorize(filename, work, odm_root):
    color_range = display_range(filename)
    source = gdal.Open(filename)
    minimum, maximum, _, _ = source.GetRasterBand(1).ComputeStatistics(False)
    if not math.isfinite(minimum) or not math.isfinite(maximum):
        raise ValueError("Elevation has no verified finite measurement range")
    # Keep ODM's existing Viridis palette and its hillshade, changing only the color scale endpoints.
    palette_path = os.path.join(odm_root, "opendm", "tiles", "color_relief.txt")
    stops = []
    with open(palette_path, encoding="utf8") as palette:
        for line in palette:
            parts = line.split()
            if parts and parts[0].endswith("%"):
                fraction = float(parts[0][:-1]) / 100.0
                stops.append((fraction, [int(value) for value in parts[1:4]]))
    if len(stops) < 2 or stops[0][0] != 0 or stops[-1][0] != 1:
        raise ValueError("The pinned engine's elevation palette is unavailable")
    low, high = color_range["min"], color_range["max"]
    rows = []
    if minimum < low:
        rows.append((minimum, stops[0][1]))
    rows.extend((low + fraction * (high - low), color) for fraction, color in stops)
    if maximum > high:
        rows.append((maximum, stops[-1][1]))
    palette = os.path.join(work, "colors.txt")
    with open(palette, "w", encoding="ascii") as output:
        for value, color in rows:
            output.write("%.17g %d %d %d 255\n" % (value, *color))
        output.write("nv 0 0 0 0\n")
    colored, shade, merged = (os.path.join(work, name + ".tif") for name in ["color", "shade", "merged"])
    rendered = gdal.DEMProcessing(colored, source, "color-relief", colorFilename=palette, addAlpha=True, creationOptions=["ALPHA=YES"])
    if rendered is None:
        raise RuntimeError("Elevation color rendering failed")
    rendered = None
    rendered = gdal.DEMProcessing(shade, source, "hillshade", zFactor=1.0, scale=1.0, azimuth=315.0, altitude=45.0)
    if rendered is None:
        raise RuntimeError("Elevation hillshade rendering failed")
    rendered, source = None, None
    merge = os.path.join(odm_root, "opendm", "tiles", "hsv_merge.py")
    subprocess.run([sys.executable, merge, colored, shade, merged], check=True)
    if not os.path.isfile(merged):
        raise RuntimeError("Elevation colored hillshade did not finish")
    return merged, color_range
