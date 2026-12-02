#!/usr/bin/env python3
"""
Extract social-infrastructure building footprints inside named places
or uploaded boundaries.

Uses the same extractor as the website (extract.js). Up to 10 place
names or boundary files in one run. GeoJSON, KML, GPX, and WKT are
read here. For zipped Shapefiles and KMZ, use the website.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent

NODE_SCRIPT = r"""
const fs = require("fs");
const E = require(process.env.EXTRACTOR);
const spec = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const out = process.argv[2];
(async () => {
  const areas = [];
  for (const file of spec.files) {
    areas.push({ name: file.name, boundary: E.boundaryFromText(file.name, file.text) });
  }
  if (spec.names.length) {
    const named = await E.boundariesFromNames(spec.names, (msg) => console.error(msg));
    named.forEach((area) => areas.push(area));
  }
  const result = await E.extractAreas(areas, spec.categories, (msg) => console.error(msg));
  fs.writeFileSync(out, JSON.stringify(result.geojson, null, 2));
  const s = result.stats;
  console.error(
    s.buildings + " building footprint(s), " +
    s.siteOutlines + " site outline(s) from " +
    (s.areas || []).length + " area(s) -> " + out
  );
})().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
"""


def main():
    parser = argparse.ArgumentParser(
        description="Download social-infrastructure building footprints for place names or boundary files",
    )
    parser.add_argument(
        "boundaries",
        nargs="*",
        type=Path,
        help="Up to 10 boundary files (GeoJSON, KML, GPX, or WKT)",
    )
    parser.add_argument(
        "-t",
        "--territories",
        help='Up to 10 place names, separated by semicolons (e.g. "Vienna;Graz")',
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=Path("social_infra_buildings.geojson"),
        help="Output GeoJSON (default: social_infra_buildings.geojson)",
    )
    parser.add_argument(
        "--categories",
        default="school,care,health",
        help="Comma-separated: school, care, health (default: all three)",
    )
    args = parser.parse_args()

    names = [part.strip() for part in (args.territories or "").split(";") if part.strip()]
    files = list(args.boundaries)
    if len(names) > 10:
        parser.error("Use at most 10 place names")
    if len(files) > 10:
        parser.error("Use at most 10 boundary files")
    if len(names) + len(files) > 10:
        parser.error("Use at most 10 names and files in one run")
    if not names and not files:
        parser.error("Provide place names with -t, or at least one boundary file")
    for path in files:
        if not path.is_file():
            parser.error(f"Boundary file not found: {path}")

    allowed = {"school", "care", "health"}
    categories = [part.strip() for part in args.categories.split(",") if part.strip()]
    unknown = [part for part in categories if part not in allowed]
    if unknown or not categories:
        parser.error("Categories must be chosen from: school, care, health")

    node = shutil.which("node")
    if not node:
        print("Node.js is required to run this command. You can also use index.html.", file=sys.stderr)
        sys.exit(1)

    payload = {
        "categories": categories,
        "names": names,
        "files": [{"name": path.name, "text": path.read_text(encoding="utf-8")} for path in files],
    }
    env = os.environ.copy()
    env["EXTRACTOR"] = str(ROOT / "extract.js")
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as handle:
        json.dump(payload, handle)
        spec_path = handle.name
    try:
        completed = subprocess.run(
            [node, "-e", NODE_SCRIPT, spec_path, str(args.output)],
            cwd=ROOT,
            env=env,
        )
    finally:
        Path(spec_path).unlink(missing_ok=True)
    sys.exit(completed.returncode)


if __name__ == "__main__":
    main()
