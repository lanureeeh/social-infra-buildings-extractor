#!/usr/bin/env python3
"""
Merge all building GeoJSON files from a folder into one FeatureCollection.

Usage:
  python merge_geojsons.py /path/to/geojson/folder
  python merge_geojsons.py /path/to/folder -o merged_buildings.geojson
"""

import argparse
import json
from pathlib import Path


def merge_geojsons(folder: Path, output_path: Path | None = None) -> str:
    """
    Read all .geojson files from folder and merge features into one FeatureCollection.
    Skips a file named like the output to avoid re-merging.
    Returns the merged GeoJSON string.
    """
    folder = Path(folder)
    if not folder.is_dir():
        raise NotADirectoryError(f"Not a directory: {folder}")

    all_features = []
    sources = []
    skip_names = set()
    if output_path:
        skip_names.add(Path(output_path).name)

    for path in sorted(folder.glob("*.geojson")):
        if path.name in skip_names or path.name.startswith("merged"):
            continue

        with open(path, encoding="utf-8") as f:
            data = json.load(f)

        n_before = len(all_features)
        if "features" in data:
            for feature in data["features"]:
                props = feature.setdefault("properties", {})
                props.setdefault("source_file", path.stem)
                all_features.append(feature)
        elif data.get("type") == "Feature":
            props = data.setdefault("properties", {})
            props.setdefault("source_file", path.stem)
            all_features.append(data)
        elif data.get("type") in ("Polygon", "MultiPolygon"):
            all_features.append({
                "type": "Feature",
                "properties": {"source_file": path.stem},
                "geometry": data,
            })

        if len(all_features) > n_before:
            sources.append(path.stem)

    fc = {
        "type": "FeatureCollection",
        "features": all_features,
    }
    if sources:
        fc["properties"] = {"merged_from": sources, "building_count": len(all_features)}

    geojson_str = json.dumps(fc, indent=2, ensure_ascii=False)

    if output_path:
        output_path = Path(output_path)
        output_path.write_text(geojson_str, encoding="utf-8")
        print(f"Merged {len(all_features)} building(s) from {len(sources)} file(s)")
        print(f"→ Saved to {output_path}")

    return geojson_str


def main():
    parser = argparse.ArgumentParser(
        description="Merge all building GeoJSON files from a folder into one FeatureCollection"
    )
    parser.add_argument(
        "folder",
        type=Path,
        help="Folder containing .geojson files",
    )
    parser.add_argument(
        "-o", "--output",
        type=Path,
        default=None,
        help="Output file (default: folder/merged.geojson)",
    )
    args = parser.parse_args()

    output = args.output or args.folder / "merged.geojson"
    merge_geojsons(args.folder, output)


if __name__ == "__main__":
    main()
