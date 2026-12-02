# Social infrastructure buildings

Give up to 10 place names, or up to 10 boundary files, and download OpenStreetMap building footprints inside those areas for:

- schools and kindergartens
- care homes / senior housing
- hospitals and doctors

## Website

This folder is a static site. To publish it from this repository:

1. On GitHub, open **Settings → Pages**.
2. Under **Build and deployment**, choose **Deploy from a branch**.
3. Select branch `main` and folder `/ (root)`, then save.
4. Open `https://lanureeeh.github.io/social-infra-buildings-extractor/`.

To try it locally, serve the folder over HTTP. Opening `index.html` as a file will not work, because the browser blocks the request to OpenStreetMap.

```bash
python3 -m http.server 8080
```

Then open http://localhost:8080.

Place names are separated by semicolons or new lines. One run accepts 10 names, 10 files, or a mix that totals 10. Boundary files can be GeoJSON, KML, KMZ, GPX, WKT, or a zipped Shapefile (`.shp`, `.shx`, `.dbf`, and `.prj` when you have one). Coordinates must be WGS84 longitude and latitude. The download is one GeoJSON file. Each feature has an `areas` property naming the place or file it came from.

A footprint is a building tagged as the facility, a building inside a mapped site, or the building nearest a facility point. When OpenStreetMap has a site but no building, the site outline is included and marked `geometry_kind: "site_outline"`.

## Command line

Place names, boundary files, or both (10 in total):

```bash
python3 osm_downloader.py -t "Vienna;Graz" -o social_infra_buildings.geojson
python3 osm_downloader.py boundary.geojson other.kml -o social_infra_buildings.geojson
python3 osm_downloader.py -t "Leopoldstadt, Vienna" district.geojson --categories school,health
```
