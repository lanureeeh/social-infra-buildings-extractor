/* global shp, JSZip, toGeoJSON */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.Extractor = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var MAX_EXPAND_M2 = 2000000;
  var NEAR_METERS = 35;
  var MINOR_BUILDINGS = {
    roof: 1,
    garage: 1,
    garages: 1,
    carport: 1,
    shed: 1,
    service: 1,
    transformer_tower: 1,
    hut: 1,
    cabin: 1,
    ruins: 1,
    construction: 1,
    greenhouse: 1,
    barn: 1,
    silo: 1,
  };

  var CATEGORIES = [
    {
      id: "school",
      label: "Schools and kindergartens",
      filters: [
        '["amenity"="school"]',
        '["amenity"="kindergarten"]',
        '["building"="school"]',
        '["building"="kindergarten"]',
      ],
    },
    {
      id: "care",
      label: "Care homes / senior housing",
      filters: [
        '["amenity"="nursing_home"]',
        '["building"="nursing_home"]',
        '["residential"="nursing_home"]',
        '["social_facility"~"nursing_home|group_home|assisted_living|sheltered_housing"]',
        '["social_facility:for"~"senior|elderly",i]',
      ],
    },
    {
      id: "health",
      label: "Hospitals and doctors",
      filters: [
        '["amenity"="hospital"]',
        '["amenity"="clinic"]',
        '["amenity"="doctors"]',
        '["building"="hospital"]',
        '["healthcare"~"hospital|clinic|doctor|centre|center"]',
      ],
    },
  ];

  // Prefer the same public endpoint the original CLI used.
  // Keep one mirror only as a fallback when the main server is at capacity.
  var ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter",
  ];

  var SAMPLE_BOUNDARY = {
    type: "MultiPolygon",
    coordinates: [
      [
        [
          [16.348, 48.2065],
          [16.366, 48.2065],
          [16.366, 48.2165],
          [16.348, 48.2165],
          [16.348, 48.2065],
        ],
      ],
    ],
  };

  var TAGS_TO_KEEP = [
    "name",
    "amenity",
    "building",
    "healthcare",
    "social_facility",
    "social_facility:for",
    "residential",
    "operator",
    "addr:street",
    "addr:housenumber",
    "addr:postcode",
    "addr:city",
  ];

  function categoriesFromTags(tags) {
    var amenity = tags.amenity || "";
    var building = tags.building || "";
    var healthcare = tags.healthcare || "";
    var social = tags.social_facility || "";
    var socialFor = String(tags["social_facility:for"] || "");
    var residential = tags.residential || "";
    var cats = [];

    function add(id) {
      if (cats.indexOf(id) === -1) cats.push(id);
    }

    if (
      amenity === "school" ||
      amenity === "kindergarten" ||
      building === "school" ||
      building === "kindergarten"
    ) {
      add("school");
    }
    if (
      amenity === "nursing_home" ||
      building === "nursing_home" ||
      residential === "nursing_home" ||
      /nursing_home|group_home|assisted_living|sheltered_housing/.test(social) ||
      /senior|elderly/i.test(socialFor)
    ) {
      add("care");
    }
    if (
      amenity === "hospital" ||
      amenity === "clinic" ||
      amenity === "doctors" ||
      building === "hospital" ||
      /hospital|clinic|doctor|centre|center/.test(healthcare)
    ) {
      add("health");
    }
    return cats;
  }

  function categoryLabel(id) {
    for (var i = 0; i < CATEGORIES.length; i++) {
      if (CATEGORIES[i].id === id) return CATEGORIES[i].label;
    }
    return id;
  }

  function makeError(message, code) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function ptEq(a, b, tol) {
    return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
  }

  function distanceMeters(a, b) {
    var lat0 = ((a[1] + b[1]) / 2) * Math.PI / 180;
    var x = (a[0] - b[0]) * 111320 * Math.cos(lat0);
    var y = (a[1] - b[1]) * 110540;
    return Math.hypot(x, y);
  }

  function toXY(pt, lat0) {
    var r = lat0 * Math.PI / 180;
    return [pt[0] * 111320 * Math.cos(r), pt[1] * 110540];
  }

  function pointToSegMeters(p, a, b) {
    var lat0 = (a[1] + b[1] + p[1]) / 3;
    var P = toXY(p, lat0);
    var A = toXY(a, lat0);
    var B = toXY(b, lat0);
    var dx = B[0] - A[0];
    var dy = B[1] - A[1];
    var len2 = dx * dx + dy * dy || 1e-9;
    var t = ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(P[0] - (A[0] + t * dx), P[1] - (A[1] + t * dy));
  }

  function pointInRing(pt, ring) {
    var x = pt[0];
    var y = pt[1];
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var xi = ring[i][0];
      var yi = ring[i][1];
      var xj = ring[j][0];
      var yj = ring[j][1];
      if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-15) + xi)) {
        inside = !inside;
      }
    }
    return inside;
  }

  function pointInPolygon(pt, polygon) {
    if (!pointInRing(pt, polygon[0])) return false;
    for (var i = 1; i < polygon.length; i++) {
      if (pointInRing(pt, polygon[i])) return false;
    }
    return true;
  }

  function pointInMulti(pt, multi) {
    for (var i = 0; i < multi.coordinates.length; i++) {
      if (pointInPolygon(pt, multi.coordinates[i])) return true;
    }
    return false;
  }

  function pointToMultiMeters(pt, multi) {
    if (pointInMulti(pt, multi)) return 0;
    var best = Infinity;
    for (var p = 0; p < multi.coordinates.length; p++) {
      var rings = multi.coordinates[p];
      for (var r = 0; r < rings.length; r++) {
        var ring = rings[r];
        for (var i = 0; i < ring.length - 1; i++) {
          best = Math.min(best, pointToSegMeters(pt, ring[i], ring[i + 1]));
        }
      }
    }
    return best;
  }

  function ringArea(ring) {
    if (!ring || ring.length < 4) return 0;
    var lat0 = 0;
    for (var i = 0; i < ring.length; i++) lat0 += ring[i][1];
    lat0 /= ring.length;
    var mx = 111320 * Math.cos(lat0 * Math.PI / 180);
    var my = 110540;
    var sum = 0;
    for (var j = 0; j < ring.length - 1; j++) {
      sum += ring[j][0] * mx * ring[j + 1][1] * my - ring[j + 1][0] * mx * ring[j][1] * my;
    }
    return Math.abs(sum) / 2;
  }

  function multiArea(multi) {
    var area = 0;
    for (var i = 0; i < multi.coordinates.length; i++) {
      var poly = multi.coordinates[i];
      area += ringArea(poly[0]);
      for (var h = 1; h < poly.length; h++) area -= ringArea(poly[h]);
    }
    return Math.max(0, area);
  }

  function centroid(multi) {
    var ring = multi.coordinates[0][0];
    var n = ring.length;
    if (n > 1 && ptEq(ring[0], ring[n - 1], 0)) n -= 1;
    var x = 0;
    var y = 0;
    for (var i = 0; i < n; i++) {
      x += ring[i][0];
      y += ring[i][1];
    }
    return [x / n, y / n];
  }

  function bboxOfRing(ring) {
    var west = Infinity;
    var south = Infinity;
    var east = -Infinity;
    var north = -Infinity;
    for (var i = 0; i < ring.length; i++) {
      west = Math.min(west, ring[i][0]);
      east = Math.max(east, ring[i][0]);
      south = Math.min(south, ring[i][1]);
      north = Math.max(north, ring[i][1]);
    }
    return { west: west, south: south, east: east, north: north };
  }

  function bbox(multi) {
    var box = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
    for (var i = 0; i < multi.coordinates.length; i++) {
      var b = bboxOfRing(multi.coordinates[i][0]);
      box.west = Math.min(box.west, b.west);
      box.south = Math.min(box.south, b.south);
      box.east = Math.max(box.east, b.east);
      box.north = Math.max(box.north, b.north);
    }
    return box;
  }

  function boxesOverlap(a, b) {
    return a.west <= b.east && a.east >= b.west && a.south <= b.north && a.north >= b.south;
  }

  function orient(a, b, c) {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  }

  function segmentsIntersect(a, b, c, d) {
    var o1 = orient(a, b, c);
    var o2 = orient(a, b, d);
    var o3 = orient(c, d, a);
    var o4 = orient(c, d, b);
    return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0);
  }

  function polygonIntersects(pa, pb) {
    if (!boxesOverlap(bboxOfRing(pa[0]), bboxOfRing(pb[0]))) return false;
    var i;
    var j;
    for (i = 0; i < pa[0].length; i++) {
      if (pointInPolygon(pa[0][i], pb)) return true;
    }
    for (i = 0; i < pb[0].length; i++) {
      if (pointInPolygon(pb[0][i], pa)) return true;
    }
    for (i = 0; i < pa[0].length - 1; i++) {
      for (j = 0; j < pb[0].length - 1; j++) {
        if (segmentsIntersect(pa[0][i], pa[0][i + 1], pb[0][j], pb[0][j + 1])) return true;
      }
    }
    return false;
  }

  function geomIntersects(a, b) {
    if (!a || !b || !a.coordinates.length || !b.coordinates.length) return false;
    if (!boxesOverlap(bbox(a), bbox(b))) return false;
    for (var i = 0; i < a.coordinates.length; i++) {
      for (var j = 0; j < b.coordinates.length; j++) {
        if (polygonIntersects(a.coordinates[i], b.coordinates[j])) return true;
      }
    }
    return pointToMultiMeters(centroid(a), b) <= 2;
  }

  function edgeDistanceMeters(pt, multi) {
    var best = Infinity;
    for (var p = 0; p < multi.coordinates.length; p++) {
      var rings = multi.coordinates[p];
      for (var r = 0; r < rings.length; r++) {
        var ring = rings[r];
        for (var i = 0; i < ring.length - 1; i++) {
          best = Math.min(best, pointToSegMeters(pt, ring[i], ring[i + 1]));
        }
      }
    }
    return best;
  }

  function inHole(pt, boundary) {
    for (var i = 0; i < boundary.coordinates.length; i++) {
      var poly = boundary.coordinates[i];
      for (var h = 1; h < poly.length; h++) {
        if (pointInRing(pt, poly[h])) return true;
      }
    }
    return false;
  }

  function strictlyInside(pt, multi) {
    return pointInMulti(pt, multi) && edgeDistanceMeters(pt, multi) > 1.5;
  }

  function pointCovered(pt, boundary) {
    if (inHole(pt, boundary)) return false;
    if (pointInMulti(pt, boundary)) return true;
    return edgeDistanceMeters(pt, boundary) <= 8;
  }

  function coveredBy(geom, boundary) {
    if (!geom || !boundary || !geom.coordinates.length) return false;
    if (!boxesOverlap(bbox(geom), bbox(boundary))) return false;
    if (strictlyInside(centroid(geom), boundary)) return true;
    var i;
    var j;
    var ring;
    for (i = 0; i < geom.coordinates.length; i++) {
      ring = geom.coordinates[i][0];
      for (j = 0; j < ring.length; j++) {
        if (strictlyInside(ring[j], boundary)) return true;
      }
    }
    for (i = 0; i < boundary.coordinates.length; i++) {
      ring = boundary.coordinates[i][0];
      for (j = 0; j < ring.length; j++) {
        if (strictlyInside(ring[j], geom)) return true;
      }
    }
    return false;
  }

  function closeRing(ring) {
    if (!ring.length) return ring;
    var out = ring.slice();
    var a = out[0];
    var b = out[out.length - 1];
    if (a[0] !== b[0] || a[1] !== b[1]) out.push(a.slice());
    return out;
  }

  function perpDistance(p, a, b) {
    var dx = b[0] - a[0];
    var dy = b[1] - a[1];
    var len = Math.hypot(dx, dy) || 1e-12;
    return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / len;
  }

  function douglasPeucker(points, eps) {
    if (points.length < 3) return points.slice();
    var max = 0;
    var index = 0;
    for (var i = 1; i < points.length - 1; i++) {
      var d = perpDistance(points[i], points[0], points[points.length - 1]);
      if (d > max) {
        max = d;
        index = i;
      }
    }
    if (max <= eps) return [points[0], points[points.length - 1]];
    var left = douglasPeucker(points.slice(0, index + 1), eps);
    var right = douglasPeucker(points.slice(index), eps);
    return left.slice(0, -1).concat(right);
  }

  function simplifyRing(ring, maxPoints) {
    var open = ring.slice();
    if (open.length > 1 && ptEq(open[0], open[open.length - 1], 0)) open = open.slice(0, -1);
    if (open.length <= maxPoints) return closeRing(open);
    var lo = 0;
    var hi = 1;
    var best = open;
    for (var i = 0; i < 24; i++) {
      var mid = (lo + hi) / 2;
      var simplified = douglasPeucker(open, mid);
      if (simplified.length > maxPoints) lo = mid;
      else {
        best = simplified;
        hi = mid;
      }
    }
    if (best.length < 3) best = open.slice(0, Math.min(open.length, maxPoints));
    return closeRing(best);
  }

  function coord(pair) {
    if (!pair || pair.length < 2) return null;
    var lon = Number(pair[0]);
    var lat = Number(pair[1]);
    if (!isFinite(lon) || !isFinite(lat)) return null;
    return [lon, lat];
  }

  function assertLonLat(ring) {
    for (var i = 0; i < ring.length; i++) {
      if (Math.abs(ring[i][0]) > 180 || Math.abs(ring[i][1]) > 90) {
        throw makeError(
          "These coordinates are not longitude and latitude. Export the boundary as WGS84 (EPSG:4326) and upload it again.",
          "crs"
        );
      }
    }
  }

  function finishBoundary(polygons) {
    var coordinates = [];
    for (var i = 0; i < polygons.length; i++) {
      var rings = [];
      for (var r = 0; r < polygons[i].length; r++) {
        var ring = [];
        for (var c = 0; c < polygons[i][r].length; c++) {
          var xy = coord(polygons[i][r][c]);
          if (xy) ring.push(xy);
        }
        if (ring.length >= 3 && distanceMeters(ring[0], ring[ring.length - 1]) <= 5) {
          ring = closeRing(ring);
        }
        if (ring.length >= 4) {
          assertLonLat(ring);
          rings.push(ring);
        }
      }
      if (rings.length) coordinates.push(rings);
    }
    if (!coordinates.length) {
      throw makeError("No polygon boundary was found in this file. Upload a polygon or multipolygon.", "input");
    }
    return { type: "MultiPolygon", coordinates: coordinates };
  }

  function lineRing(coords) {
    var ring = [];
    for (var i = 0; i < coords.length; i++) {
      var xy = coord(coords[i]);
      if (xy) ring.push(xy);
    }
    if (ring.length < 4) return null;
    if (distanceMeters(ring[0], ring[ring.length - 1]) > 5) return null;
    return closeRing(ring);
  }

  function geometriesFromObject(input, allowClosedLines, into) {
    if (!input) return;
    if (Array.isArray(input)) {
      for (var i = 0; i < input.length; i++) geometriesFromObject(input[i], allowClosedLines, into);
      return;
    }
    var type = input.type;
    if (type === "FeatureCollection") {
      var features = input.features || [];
      for (var f = 0; f < features.length; f++) geometriesFromObject(features[f], allowClosedLines, into);
      return;
    }
    if (type === "Feature") {
      geometriesFromObject(input.geometry, allowClosedLines, into);
      return;
    }
    if (type === "GeometryCollection") {
      var geoms = input.geometries || [];
      for (var g = 0; g < geoms.length; g++) geometriesFromObject(geoms[g], allowClosedLines, into);
      return;
    }
    if (type === "Polygon" && input.coordinates) into.push(input.coordinates);
    else if (type === "MultiPolygon" && input.coordinates) {
      for (var m = 0; m < input.coordinates.length; m++) into.push(input.coordinates[m]);
    } else if (allowClosedLines && type === "LineString") {
      var ring = lineRing(input.coordinates || []);
      if (ring) into.push([ring]);
    } else if (allowClosedLines && type === "MultiLineString") {
      var lines = input.coordinates || [];
      for (var L = 0; L < lines.length; L++) {
        var closed = lineRing(lines[L]);
        if (closed) into.push([closed]);
      }
    }
  }

  function checkCrs(input) {
    if (!input || !input.crs) return;
    var name = JSON.stringify(input.crs);
    if (/3857|3395|900913/i.test(name)) {
      throw makeError(
        "This file uses a projected coordinate system. Export it as WGS84 (EPSG:4326).",
        "crs"
      );
    }
  }

  function boundaryFromGeoJSON(input) {
    checkCrs(input);
    var polygons = [];
    geometriesFromObject(input, true, polygons);
    return finishBoundary(polygons);
  }

  function parseWktRings(body) {
    var rings = [];
    var depth = 0;
    var start = -1;
    for (var i = 0; i < body.length; i++) {
      var ch = body.charAt(i);
      if (ch === "(") {
        if (depth === 1) start = i + 1;
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 1 && start >= 0) {
          rings.push(parseWktRing(body.slice(start, i)));
          start = -1;
        }
      }
    }
    return rings;
  }

  function parseWktRing(text) {
    var parts = text.replace(/\s+/g, " ").trim().split(",");
    var ring = [];
    for (var i = 0; i < parts.length; i++) {
      var nums = parts[i].trim().split(" ");
      if (nums.length < 2) continue;
      ring.push([Number(nums[0]), Number(nums[1])]);
    }
    return ring;
  }

  function boundaryFromWkt(text) {
    var src = String(text).trim().replace(/^SRID=\d+;/i, "");
    var upper = src.toUpperCase();
    if (upper.indexOf("MULTIPOLYGON") === 0) {
      var body = src.slice(src.indexOf("("));
      var polygons = [];
      var depth = 0;
      var start = -1;
      for (var i = 0; i < body.length; i++) {
        var ch = body.charAt(i);
        if (ch === "(") {
          if (depth === 1) start = i;
          depth++;
        } else if (ch === ")") {
          depth--;
          if (depth === 1 && start >= 0) {
            polygons.push(parseWktRings(body.slice(start, i + 1)));
            start = -1;
          }
        }
      }
      return finishBoundary(polygons);
    }
    if (upper.indexOf("POLYGON") === 0) {
      return finishBoundary([parseWktRings(src.slice(src.indexOf("(")))]);
    }
    throw makeError("WKT must be a POLYGON or MULTIPOLYGON.", "input");
  }

  function kmlCoords(text) {
    var ring = [];
    var parts = text.trim().split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      var bits = parts[i].split(",");
      if (bits.length < 2) continue;
      ring.push([Number(bits[0]), Number(bits[1])]);
    }
    return ring;
  }

  function boundaryFromKml(text) {
    if (typeof DOMParser !== "undefined" && typeof toGeoJSON !== "undefined") {
      var dom = new DOMParser().parseFromString(text, "text/xml");
      if (dom.getElementsByTagName("parsererror").length) {
        throw makeError("This KML file could not be read.", "input");
      }
      return boundaryFromGeoJSON(toGeoJSON.kml(dom));
    }
    var polygons = [];
    var blocks = String(text).split(/<Polygon\b/i).slice(1);
    for (var i = 0; i < blocks.length; i++) {
      var chunk = blocks[i].split(/<\/Polygon>/i)[0];
      var outerMatch = /<outerBoundaryIs\b[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/i.exec(chunk);
      var coordMatch = outerMatch || /<coordinates>([\s\S]*?)<\/coordinates>/i.exec(chunk);
      if (!coordMatch) continue;
      var rings = [kmlCoords(coordMatch[1])];
      var innerRe = /<innerBoundaryIs\b[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/gi;
      var inner;
      while ((inner = innerRe.exec(chunk))) rings.push(kmlCoords(inner[1]));
      polygons.push(rings);
    }
    return finishBoundary(polygons);
  }

  function boundaryFromGpx(text) {
    if (typeof DOMParser !== "undefined" && typeof toGeoJSON !== "undefined") {
      var dom = new DOMParser().parseFromString(text, "text/xml");
      if (dom.getElementsByTagName("parsererror").length) {
        throw makeError("This GPX file could not be read.", "input");
      }
      try {
        return boundaryFromGeoJSON(toGeoJSON.gpx(dom));
      } catch (err) {
        if (err.code === "input") {
          throw makeError("This GPX file has no closed polygon boundary.", "input");
        }
        throw err;
      }
    }
    throw makeError("This GPX file has no closed polygon boundary.", "input");
  }

  function boundaryFromText(filename, text) {
    var name = String(filename || "").toLowerCase();
    var src = String(text || "").replace(/^\uFEFF/, "").trim();
    if (!src) throw makeError("The file is empty.", "input");
    if (name.endsWith(".kml") || /<kml[\s>]/i.test(src) || /<Polygon[\s>]/i.test(src)) {
      return boundaryFromKml(src);
    }
    if (name.endsWith(".gpx") || /<gpx[\s>]/i.test(src)) return boundaryFromGpx(src);
    if (
      name.endsWith(".wkt") ||
      name.endsWith(".txt") ||
      /^(SRID=\d+;)?\s*(MULTI)?POLYGON\b/i.test(src)
    ) {
      return boundaryFromWkt(src);
    }
    try {
      return boundaryFromGeoJSON(JSON.parse(src));
    } catch (err) {
      if (err.code) throw err;
      throw makeError("This file is not valid GeoJSON, KML, GPX, or WKT.", "input");
    }
  }

  function isZip(buf) {
    var bytes = new Uint8Array(buf);
    return bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  }

  async function boundaryFromZip(buf) {
    if (typeof JSZip !== "undefined") {
      try {
        var zip = await JSZip.loadAsync(buf);
        var names = Object.keys(zip.files);
        var kmlName = names.filter(function (n) { return /\.kml$/i.test(n) && !zip.files[n].dir; })[0];
        if (kmlName) return boundaryFromKml(await zip.files[kmlName].async("string"));
        var geoName = names.filter(function (n) {
          return /\.(geojson|json)$/i.test(n) && !zip.files[n].dir;
        })[0];
        if (geoName) return boundaryFromGeoJSON(JSON.parse(await zip.files[geoName].async("string")));
      } catch (err) {
        if (err.code) throw err;
      }
    }
    if (typeof shp !== "function") {
      throw makeError("Shapefile support did not load. Use GeoJSON or KML, or reload the page.", "input");
    }
    try {
      return boundaryFromGeoJSON(await shp(buf));
    } catch (err) {
      if (err.code) throw err;
      throw makeError(
        "Could not read this zip. For a shapefile, zip the .shp, .shx, .dbf, and .prj files together.",
        "input"
      );
    }
  }

  async function parseBoundaryFile(file) {
    if (!file) throw makeError("Choose a boundary file.", "input");
    if (file.size > 30 * 1024 * 1024) throw makeError("This file is larger than 30 MB.", "input");
    var buf = await file.arrayBuffer();
    var name = file.name || "";
    if (/\.(kmz|zip)$/i.test(name) || isZip(buf)) return boundaryFromZip(buf);
    var text = new TextDecoder("utf-8").decode(buf);
    return boundaryFromText(name, text);
  }

  function categoryFilters(categoryIds) {
    var filters = [];
    for (var i = 0; i < CATEGORIES.length; i++) {
      if (categoryIds.indexOf(CATEGORIES[i].id) === -1) continue;
      filters = filters.concat(CATEGORIES[i].filters);
    }
    return filters;
  }

  function facilityLines(filters, where) {
    var lines = [];
    for (var f = 0; f < filters.length; f++) {
      lines.push("  node" + filters[f] + where + ";");
      lines.push("  way" + filters[f] + where + ";");
      lines.push("  relation" + filters[f] + where + ";");
    }
    return lines;
  }

  // Same Overpass pattern as the original CLI: Nominatim place → OSM id → area.
  function buildAreaFacilityQuery(osmType, osmId, categoryIds) {
    var filters = categoryFilters(categoryIds);
    var selector = osmType === "way" ? "way(" + osmId + ")" : "relation(" + osmId + ")";
    return {
      kind: "area",
      query:
        "[out:json][timeout:300];\n" +
        selector + ";\n" +
        "map_to_area -> .searchArea;\n" +
        "(\n" +
        facilityLines(filters, "(area.searchArea)").join("\n") +
        "\n);\nout geom;",
    };
  }

  // Uploaded polygons: query the bbox (cheap), then clip to the polygon in the browser.
  function buildBboxFacilityQuery(boundary, categoryIds) {
    var box = bbox(boundary);
    var where = "(" + box.south + "," + box.west + "," + box.north + "," + box.east + ")";
    return {
      kind: "bbox",
      query:
        "[out:json][timeout:300];\n(\n" +
        facilityLines(categoryFilters(categoryIds), where).join("\n") +
        "\n);\nout geom;",
    };
  }

  function buildFacilityQuery(boundary, categoryIds, osmPlace) {
    if (osmPlace && osmPlace.osmId && (osmPlace.osmType === "relation" || osmPlace.osmType === "way")) {
      return buildAreaFacilityQuery(osmPlace.osmType, osmPlace.osmId, categoryIds);
    }
    return buildBboxFacilityQuery(boundary, categoryIds);
  }

  function chunk(list, size) {
    var out = [];
    for (var i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
  }

  function buildAreaQuery(areas) {
    var wayIds = [];
    var relIds = [];
    for (var i = 0; i < areas.length; i++) {
      if (areas[i].el.type === "relation") relIds.push(areas[i].el.id);
      else wayIds.push(areas[i].el.id);
    }
    var lines = [];
    chunk(wayIds, 60).forEach(function (ids) { lines.push("  way(id:" + ids.join(",") + ");"); });
    chunk(relIds, 30).forEach(function (ids) { lines.push("  relation(id:" + ids.join(",") + ");"); });
    return (
      "[out:json][timeout:300];\n(\n" +
      lines.join("\n") +
      "\n);\nmap_to_area -> .fa;\n(\n  way[\"building\"](area.fa);\n  relation[\"building\"](area.fa);\n);\nout geom;"
    );
  }

  function buildNearQuery(nodes) {
    var ids = nodes.map(function (node) { return node.el.id; });
    var lines = chunk(ids, 80).map(function (part) { return "  node(id:" + part.join(",") + ");"; });
    return "[out:json][timeout:300];\n(\n" + lines.join("\n") + "\n)->.pts;\nway[\"building\"](around.pts:" + NEAR_METERS + ");\nout geom;";
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function overpassOnce(url, query) {
    var res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: new URLSearchParams({ data: query }).toString(),
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(320000) : undefined,
      });
    } catch (err) {
      throw makeError("The OpenStreetMap query service did not respond.", "capacity");
    }
    var text = await res.text();
    if (res.status === 400 || /syntax error|static error/i.test(text)) {
      throw makeError(text.slice(0, 300) || "The boundary query was rejected.", "bad-query");
    }
    if (res.status === 429 || res.status === 504 || res.status === 502 || res.status === 503) {
      throw makeError("The OpenStreetMap query service is busy. Wait a minute and try again.", "capacity");
    }
    if (!res.ok) {
      throw makeError("The OpenStreetMap query service is busy. Wait a minute and try again.", "capacity");
    }
    var data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw makeError(
        /error/i.test(text) ? text.slice(0, 300) : "The OpenStreetMap query service returned an unreadable response.",
        /error/i.test(text) ? "bad-query" : "capacity"
      );
    }
    if (data.remark && /error|timed out/i.test(data.remark) && !(data.elements && data.elements.length)) {
      if (/timed out/i.test(data.remark)) {
        throw makeError("The query timed out. Try a smaller boundary.", "timeout");
      }
      throw makeError(data.remark, /syntax|static|polygon/i.test(data.remark) ? "bad-query" : "capacity");
    }
    return data;
  }

  async function overpass(query) {
    var last;
    for (var i = 0; i < ENDPOINTS.length; i++) {
      try {
        return await overpassOnce(ENDPOINTS[i], query);
      } catch (err) {
        last = err;
        if (err.code === "bad-query" || err.code === "timeout") throw err;
        if (i < ENDPOINTS.length - 1) await wait(1500);
      }
    }
    throw last || makeError("The OpenStreetMap query service is busy. Wait a minute and try again.", "capacity");
  }

  function isRealBuilding(el) {
    var value = el.tags && el.tags.building;
    return !!value && value !== "no" && value !== "part";
  }

  function isMinorBuilding(el) {
    var value = el.tags && el.tags.building;
    return !!MINOR_BUILDINGS[value];
  }

  function stitchWays(ways) {
    var tol = 1e-5;
    if (!ways.length) return { ring: null, unused: [] };
    var ring = ways[0].slice();
    var used = { 0: true };
    var guard = 0;
    while (Object.keys(used).length < ways.length && guard < ways.length + 2) {
      guard++;
      var found = false;
      for (var i = 0; i < ways.length; i++) {
        if (used[i]) continue;
        var w = ways[i];
        if (ptEq(w[0], ring[ring.length - 1], tol)) {
          ring = ring.concat(w.slice(1));
          used[i] = true;
          found = true;
          break;
        }
        if (ptEq(w[w.length - 1], ring[ring.length - 1], tol)) {
          ring = ring.concat(w.slice(0, -1).reverse());
          used[i] = true;
          found = true;
          break;
        }
        if (ptEq(w[w.length - 1], ring[0], tol)) {
          ring = w.slice(0, -1).concat(ring);
          used[i] = true;
          found = true;
          break;
        }
        if (ptEq(w[0], ring[0], tol)) {
          ring = w.slice(1).reverse().concat(ring);
          used[i] = true;
          found = true;
          break;
        }
      }
      if (!found) break;
    }
    var unused = [];
    for (var u = 0; u < ways.length; u++) if (!used[u]) unused.push(ways[u]);
    if (ring.length < 3 || distanceMeters(ring[0], ring[ring.length - 1]) > 3) {
      return { ring: null, unused: unused };
    }
    return { ring: closeRing(ring), unused: unused };
  }

  function stitchAll(ways) {
    var pool = ways.map(function (w) { return w.slice(); });
    var rings = [];
    while (pool.length) {
      var stitched = stitchWays(pool);
      if (!stitched.ring) {
        if (stitched.unused.length === pool.length) break;
        pool = stitched.unused;
        continue;
      }
      rings.push(stitched.ring);
      pool = stitched.unused;
    }
    return rings;
  }

  function elementToMulti(el) {
    if (!el || el.type === "node") return null;
    if (el.type === "way") {
      if (!el.geometry || el.geometry.length < 4) return null;
      var ring = el.geometry.map(function (p) { return [Number(p.lon), Number(p.lat)]; });
      if (distanceMeters(ring[0], ring[ring.length - 1]) > 1) return null;
      return { type: "MultiPolygon", coordinates: [[closeRing(ring)]] };
    }
    var outers = [];
    var inners = [];
    var members = el.members || [];
    for (var i = 0; i < members.length; i++) {
      var member = members[i];
      if (member.type !== "way" || !member.geometry || member.geometry.length < 2) continue;
      var coords = member.geometry.map(function (p) { return [Number(p.lon), Number(p.lat)]; });
      if ((member.role || "") === "inner") inners.push(coords);
      else outers.push(coords);
    }
    var outerRings = stitchAll(outers);
    if (!outerRings.length) return null;
    var remaining = inners.slice();
    var polygons = [];
    for (var o = 0; o < outerRings.length; o++) {
      var holes = [];
      var next = [];
      for (var h = 0; h < remaining.length; h++) {
        var inner = remaining[h];
        if (inner.length && pointInRing(inner[0], outerRings[o])) {
          var hole = stitchAll([inner])[0];
          if (hole) holes.push(hole);
        } else next.push(inner);
      }
      remaining = next;
      polygons.push([outerRings[o]].concat(holes));
    }
    return { type: "MultiPolygon", coordinates: polygons };
  }

  function elementKey(el) {
    return el.type + "/" + el.id;
  }

  function unique(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) if (out.indexOf(list[i]) === -1) out.push(list[i]);
    return out;
  }

  function buildResult(boundary, facilityElements, areaElements, nearElements, categoryIds) {
    var selected = {};
    categoryIds.forEach(function (id) { selected[id] = true; });
    var facilities = [];
    var direct = [];

    (facilityElements || []).forEach(function (el) {
      var cats = categoriesFromTags(el.tags || {}).filter(function (id) { return selected[id]; });
      if (!cats.length) return;
      if (el.type === "node") {
        if (!isFinite(el.lon) || !isFinite(el.lat)) return;
        var point = [Number(el.lon), Number(el.lat)];
        if (!pointCovered(point, boundary)) return;
        facilities.push({ kind: "node", el: el, cats: cats, point: point, id: elementKey(el) });
        return;
      }
      var geom = elementToMulti(el);
      if (!geom || !coveredBy(geom, boundary)) return;
      var rec = {
        kind: isRealBuilding(el) ? "building" : "area",
        el: el,
        cats: cats,
        geom: geom,
        area: multiArea(geom),
        id: elementKey(el),
      };
      facilities.push(rec);
      if (rec.kind === "building") direct.push(rec);
    });

    var areas = facilities.filter(function (f) { return f.kind === "area" && f.area <= MAX_EXPAND_M2; });
    var skippedLarge = facilities.filter(function (f) { return f.kind === "area" && f.area > MAX_EXPAND_M2; }).length;
    var features = new Map();

    function addFeature(el, geom, cats, geometryKind, facilityName, facilityIds) {
      var key = elementKey(el);
      var tags = el.tags || {};
      var prev = features.get(key);
      if (prev) {
        prev.cats = unique(prev.cats.concat(cats));
        prev.facilityIds = unique(prev.facilityIds.concat(facilityIds));
        if (!prev.facilityName && facilityName) prev.facilityName = facilityName;
        if (geometryKind === "building") prev.geometryKind = "building";
        return;
      }
      features.set(key, {
        el: el,
        geom: geom,
        cats: cats.slice(),
        geometryKind: geometryKind,
        name: tags.name || facilityName || "",
        facilityName: facilityName && tags.name && facilityName !== tags.name ? facilityName : "",
        facilityIds: facilityIds.slice(),
      });
    }

    direct.forEach(function (rec) {
      addFeature(rec.el, rec.geom, rec.cats, "building", (rec.el.tags || {}).name || "", [rec.id]);
    });

    (areaElements || []).forEach(function (el) {
      if (!isRealBuilding(el)) return;
      var own = categoriesFromTags(el.tags || {}).filter(function (id) { return selected[id]; });
      if (isMinorBuilding(el) && !own.length) return;
      var geom = elementToMulti(el);
      if (!geom || !coveredBy(geom, boundary)) return;
      var center = centroid(geom);
      var hosts = areas.filter(function (area) {
        return geomIntersects(geom, area.geom) || pointToMultiMeters(center, area.geom) < 40;
      });
      if (!hosts.length) return;
      var cats = unique(hosts.reduce(function (all, host) { return all.concat(host.cats); }, []).concat(own));
      var facilityName = "";
      for (var i = 0; i < hosts.length; i++) {
        if (hosts[i].el.tags && hosts[i].el.tags.name) {
          facilityName = hosts[i].el.tags.name;
          break;
        }
      }
      addFeature(el, geom, cats, "building", facilityName, hosts.map(function (host) { return host.id; }));
    });

    var nearGeoms = [];
    (nearElements || []).forEach(function (el) {
      if (!isRealBuilding(el) || isMinorBuilding(el)) return;
      var geom = elementToMulti(el);
      if (!geom || !coveredBy(geom, boundary)) return;
      nearGeoms.push({ el: el, geom: geom });
    });

    var unmatched = 0;
    facilities.forEach(function (node) {
      if (node.kind !== "node") return;
      var containing = null;
      var best = null;
      var bestD = Infinity;
      for (var i = 0; i < nearGeoms.length; i++) {
        var dist = pointToMultiMeters(node.point, nearGeoms[i].geom);
        if (dist === 0 && !containing) containing = nearGeoms[i];
        if (dist < bestD) {
          bestD = dist;
          best = nearGeoms[i];
        }
      }
      var chosen = containing || (best && bestD <= NEAR_METERS ? best : null);
      if (!chosen) {
        unmatched++;
        return;
      }
      var own = categoriesFromTags(chosen.el.tags || {}).filter(function (id) { return selected[id]; });
      addFeature(
        chosen.el,
        chosen.geom,
        unique(node.cats.concat(own)),
        "building",
        (node.el.tags && node.el.tags.name) || "",
        [node.id]
      );
    });

    var covered = {};
    features.forEach(function (feature) {
      feature.facilityIds.forEach(function (id) { covered[id] = true; });
    });

    var siteOutlines = 0;
    areas.forEach(function (area) {
      if (covered[area.id]) return;
      addFeature(area.el, area.geom, area.cats, "site_outline", (area.el.tags || {}).name || "", [area.id]);
      siteOutlines++;
    });

    var list = Array.from(features.values()).filter(function (feature) { return feature.cats.length; });
    list.sort(function (a, b) {
      var byCat = a.cats[0].localeCompare(b.cats[0]);
      if (byCat) return byCat;
      return String(a.name).localeCompare(String(b.name));
    });

    var byCategory = { school: 0, care: 0, health: 0 };
    var buildings = 0;
    var geoFeatures = list.map(function (feature) {
      if (feature.geometryKind === "building") buildings++;
      feature.cats.forEach(function (id) { byCategory[id] += 1; });
      var tags = feature.el.tags || {};
      var props = {
        osm_type: feature.el.type,
        osm_id: feature.el.id,
        osm_url: "https://www.openstreetmap.org/" + feature.el.type + "/" + feature.el.id,
        categories: feature.cats.join(";"),
        category_labels: feature.cats.map(categoryLabel).join("; "),
        geometry_kind: feature.geometryKind,
        name: feature.name || "",
      };
      if (feature.facilityName) props.facility_name = feature.facilityName;
      TAGS_TO_KEEP.forEach(function (key) {
        if (tags[key]) props[key] = tags[key];
      });
      if (tags.name) props.name = tags.name;
      var geometry = feature.geom.coordinates.length === 1
        ? { type: "Polygon", coordinates: feature.geom.coordinates[0] }
        : feature.geom;
      return {
        type: "Feature",
        id: feature.el.type + "/" + feature.el.id,
        properties: props,
        geometry: geometry,
      };
    });

    return {
      geojson: {
        type: "FeatureCollection",
        properties: {
          source: "OpenStreetMap via Overpass API",
          categories: categoryIds.slice(),
          feature_count: geoFeatures.length,
        },
        features: geoFeatures,
      },
      stats: {
        total: geoFeatures.length,
        buildings: buildings,
        siteOutlines: siteOutlines,
        unmatchedNodes: unmatched,
        skippedLarge: skippedLarge,
        byCategory: byCategory,
      },
    };
  }

  async function extractFootprints(boundary, categoryIds, onStatus, osmPlace) {
    var status = typeof onStatus === "function" ? onStatus : function () {};
    if (!boundary || !boundary.coordinates || !boundary.coordinates.length) {
      throw makeError("Load a polygon boundary first.", "input");
    }
    if (!categoryIds || !categoryIds.length) {
      throw makeError("Choose at least one category.", "input");
    }
    var planned = buildFacilityQuery(boundary, categoryIds, osmPlace || null);
    if (planned.kind === "area") {
      status("Querying OpenStreetMap for facilities in this place…");
    } else {
      status("Querying OpenStreetMap for facilities in the boundary box, then clipping…");
    }
    var facilityData;
    try {
      facilityData = await overpass(planned.query);
    } catch (err) {
      if (err.code !== "bad-query" || !osmPlace) throw err;
      status("Place area query failed. Retrying with the boundary box…");
      facilityData = await overpass(buildBboxFacilityQuery(boundary, categoryIds).query);
    }

    var preview = buildResult(boundary, facilityData.elements || [], [], [], categoryIds);
    var expand = [];
    var nodes = [];
    (facilityData.elements || []).forEach(function (el) {
      var cats = categoriesFromTags(el.tags || {}).filter(function (id) { return categoryIds.indexOf(id) !== -1; });
      if (!cats.length) return;
      if (el.type === "node") {
        if (isFinite(el.lon) && isFinite(el.lat) && pointCovered([Number(el.lon), Number(el.lat)], boundary)) {
          nodes.push({ el: el });
        }
        return;
      }
      if (isRealBuilding(el)) return;
      var geom = elementToMulti(el);
      if (!geom || !coveredBy(geom, boundary)) return;
      if (multiArea(geom) <= MAX_EXPAND_M2) expand.push({ el: el, geom: geom });
    });
    status(
      "Found " + (nodes.length + expand.length + preview.stats.buildings) +
      " facilities. Loading building footprints…"
    );

    var areaElements = [];
    if (expand.length) {
      try {
        var areaData = await overpass(buildAreaQuery(expand));
        areaElements = areaData.elements || [];
      } catch (err) {
        if (err.code === "bad-query") throw err;
        if (err.code === "timeout") throw err;
      }
    }

    var nearElements = [];
    if (nodes.length) {
      try {
        var nearData = await overpass(buildNearQuery(nodes));
        nearElements = nearData.elements || [];
      } catch (err) {
        if (err.code === "bad-query") throw err;
        if (err.code === "timeout") throw err;
      }
    }

    status("Clipping footprints to the boundary…");
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    return buildResult(boundary, facilityData.elements || [], areaElements, nearElements, categoryIds);
  }

  function splitNames(text) {
    var seen = {};
    var names = [];
    String(text || "").split(/[;\n]/).forEach(function (part) {
      var name = part.trim();
      if (!name || seen[name.toLowerCase()]) return;
      seen[name.toLowerCase()] = true;
      names.push(name);
    });
    return names;
  }

  async function boundaryFromName(name) {
    var params = new URLSearchParams({
      q: name,
      format: "json",
      polygon_geojson: "1",
      limit: "5",
    });
    var res;
    try {
      res = await fetch("https://nominatim.openstreetmap.org/search?" + params.toString(), {
        headers: {
          Accept: "application/json",
          "User-Agent": "social-infra-buildings-extractor/1.0 (educational; local and GitHub Pages)",
        },
      });
    } catch (err) {
      throw makeError("Could not look up \"" + name + "\".", "nominatim");
    }
    if (res.status === 429) {
      throw makeError("The place-name service is busy. Wait a minute and try again.", "capacity");
    }
    if (!res.ok) throw makeError("Could not look up \"" + name + "\".", "nominatim");
    var results = await res.json();
    if (!results.length) throw makeError("No place found for \"" + name + "\".", "nominatim");

    // Prefer relations, then ways — same as the original CLI.
    var chosen = null;
    var i;
    for (i = 0; i < results.length; i++) {
      if (results[i].osm_type === "relation") {
        chosen = results[i];
        break;
      }
    }
    if (!chosen) {
      for (i = 0; i < results.length; i++) {
        if (results[i].osm_type === "way") {
          chosen = results[i];
          break;
        }
      }
    }
    if (!chosen) chosen = results[0];

    var boundary = null;
    if (chosen.geojson && (chosen.geojson.type === "Polygon" || chosen.geojson.type === "MultiPolygon")) {
      boundary = boundaryFromGeoJSON(chosen.geojson);
    } else if (chosen.boundingbox && chosen.boundingbox.length >= 4) {
      var south = Number(chosen.boundingbox[0]);
      var north = Number(chosen.boundingbox[1]);
      var west = Number(chosen.boundingbox[2]);
      var east = Number(chosen.boundingbox[3]);
      boundary = boundaryFromGeoJSON({
        type: "Polygon",
        coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
      });
    }
    if (!boundary) throw makeError("No boundary polygon for \"" + name + "\".", "nominatim");
    return {
      name: name,
      found: chosen.display_name || name,
      boundary: boundary,
      osmType: chosen.osm_type || null,
      osmId: chosen.osm_id ? Number(chosen.osm_id) : null,
    };
  }

  async function boundariesFromNames(names, onStatus) {
    var status = typeof onStatus === "function" ? onStatus : function () {};
    names = splitNames(Array.isArray(names) ? names.join("\n") : names);
    if (!names.length) return [];
    if (names.length > 10) throw makeError("Use at most 10 place names.", "input");
    var areas = [];
    for (var i = 0; i < names.length; i++) {
      if (i > 0) await wait(1100);
      status("Looking up " + names[i] + " (" + (i + 1) + " of " + names.length + ")…");
      areas.push(await boundaryFromName(names[i]));
    }
    return areas;
  }

  function mergeExtracts(parts) {
    var byId = new Map();
    var unmatched = 0;
    var skippedLarge = 0;
    var areaNames = [];
    parts.forEach(function (part) {
      unmatched += part.result.stats.unmatchedNodes || 0;
      skippedLarge += part.result.stats.skippedLarge || 0;
      areaNames.push(part.name);
      part.result.geojson.features.forEach(function (feature) {
        var key = feature.id || feature.properties.osm_type + "/" + feature.properties.osm_id;
        var prev = byId.get(key);
        if (!prev) {
          feature.properties.areas = part.name;
          byId.set(key, feature);
          return;
        }
        var areaList = (prev.properties.areas || "").split("; ").concat(part.name).filter(Boolean);
        prev.properties.areas = unique(areaList).join("; ");
        var cats = unique((prev.properties.categories + ";" + feature.properties.categories).split(";").filter(Boolean));
        prev.properties.categories = cats.join(";");
        prev.properties.category_labels = cats.map(categoryLabel).join("; ");
        if (!prev.properties.name && feature.properties.name) prev.properties.name = feature.properties.name;
        if (feature.properties.geometry_kind === "building") prev.properties.geometry_kind = "building";
      });
    });

    var features = Array.from(byId.values());
    var byCategory = { school: 0, care: 0, health: 0 };
    var buildings = 0;
    var siteOutlines = 0;
    features.forEach(function (feature) {
      if (feature.properties.geometry_kind === "building") buildings++;
      else siteOutlines++;
      String(feature.properties.categories || "").split(";").forEach(function (id) {
        if (byCategory[id] != null) byCategory[id]++;
      });
    });
    return {
      geojson: {
        type: "FeatureCollection",
        properties: {
          source: "OpenStreetMap via Overpass API",
          areas: areaNames,
          feature_count: features.length,
        },
        features: features,
      },
      stats: {
        total: features.length,
        buildings: buildings,
        siteOutlines: siteOutlines,
        unmatchedNodes: unmatched,
        skippedLarge: skippedLarge,
        byCategory: byCategory,
        areas: areaNames,
      },
    };
  }

  async function extractAreas(areas, categoryIds, onStatus) {
    var status = typeof onStatus === "function" ? onStatus : function () {};
    if (!areas || !areas.length) {
      throw makeError("Enter up to 10 place names, or upload up to 10 boundary files.", "input");
    }
    if (areas.length > 10) throw makeError("Use at most 10 names or files.", "input");
    var parts = [];
    for (var i = 0; i < areas.length; i++) {
      var area = areas[i];
      var prefix = areas.length > 1 ? "Area " + (i + 1) + " of " + areas.length + ", " + area.name + ". " : "";
      var osmPlace = area.osmType && area.osmId
        ? { osmType: area.osmType, osmId: area.osmId }
        : null;
      var result = await extractFootprints(area.boundary, categoryIds, function (text) {
        status(prefix + text);
      }, osmPlace);
      result.geojson.features.forEach(function (feature) {
        feature.properties.areas = area.name;
      });
      result.stats.areas = [area.name];
      result.geojson.properties.areas = [area.name];
      parts.push({ name: area.name, result: result });
      if (i < areas.length - 1) await wait(1200);
    }
    if (parts.length === 1) return parts[0].result;
    return mergeExtracts(parts);
  }

  return {
    CATEGORIES: CATEGORIES,
    SAMPLE_BOUNDARY: SAMPLE_BOUNDARY,
    categoriesFromTags: categoriesFromTags,
    boundaryFromText: boundaryFromText,
    boundaryFromGeoJSON: boundaryFromGeoJSON,
    parseBoundaryFile: parseBoundaryFile,
    buildFacilityQuery: buildFacilityQuery,
    buildResult: buildResult,
    extractFootprints: extractFootprints,
    splitNames: splitNames,
    boundaryFromName: boundaryFromName,
    boundariesFromNames: boundariesFromNames,
    extractAreas: extractAreas,
    MAX_INPUTS: 10,
  };
});
