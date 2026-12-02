(function () {
  var boundaryInput = document.getElementById("boundary");
  var namesInput = document.getElementById("names");
  var dropzone = document.getElementById("dropzone");
  var fileMeta = document.getElementById("file-meta");
  var extractButton = document.getElementById("extract");
  var sampleButton = document.getElementById("sample");
  var downloadButton = document.getElementById("download");
  var statusEl = document.getElementById("status");
  var summaryEl = document.getElementById("summary");
  var mapEl = document.getElementById("map");

  var fileAreas = [];
  var sampleArea = null;
  var lastResult = null;
  var map = null;
  var boundaryLayer = null;
  var resultLayer = null;

  var COLORS = { school: "#1f7a4d", care: "#b86a12", health: "#9d3b3b" };

  function setStatus(text, isError, busy) {
    statusEl.textContent = text || "";
    statusEl.classList.toggle("error", !!isError);
    statusEl.classList.toggle("busy", !!busy);
  }

  function selectedCategories() {
    return Array.prototype.map.call(
      document.querySelectorAll('input[name="category"]:checked'),
      function (input) { return input.value; }
    );
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function colorOf(categories) {
    var list = String(categories || "").split(";").filter(Boolean);
    if (list.length > 1) return "#2c4c7c";
    return COLORS[list[0]] || "#555";
  }

  function typedNames() {
    return Extractor.splitNames(namesInput.value);
  }

  function localAreas() {
    var areas = fileAreas.slice();
    if (sampleArea) areas.push(sampleArea);
    return areas;
  }

  function hasInput() {
    return typedNames().length > 0 || localAreas().length > 0;
  }

  function combineAreas(areas) {
    var coordinates = [];
    areas.forEach(function (area) {
      coordinates = coordinates.concat(area.boundary.coordinates);
    });
    return { type: "MultiPolygon", coordinates: coordinates };
  }

  function initMap() {
    if (typeof L === "undefined") {
      mapEl.textContent = "The map failed to load. Extraction still works, and you can download the file.";
      return;
    }
    map = L.map(mapEl, { scrollWheelZoom: true, preferCanvas: true }).setView([49.5, 12], 4);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap",
    }).addTo(map);
    setTimeout(function () { map.invalidateSize(); }, 150);
  }

  function showBoundary(multi) {
    if (!map || !multi || !multi.coordinates.length) return;
    if (boundaryLayer) boundaryLayer.remove();
    boundaryLayer = L.geoJSON(
      { type: "Feature", properties: {}, geometry: multi },
      { style: { color: "#1c1915", weight: 2, fillColor: "#1c1915", fillOpacity: 0.04, dashArray: "6 5" } }
    ).addTo(map);
    if (boundaryLayer.getBounds().isValid()) {
      map.fitBounds(boundaryLayer.getBounds(), { padding: [24, 24] });
    }
  }

  function refreshReady() {
    var names = typedNames();
    var local = localAreas();
    extractButton.disabled = names.length > 10 || local.length > 10 || names.length + local.length === 0 || names.length + local.length > 10;
    if (!local.length) {
      fileMeta.textContent = "";
      return;
    }
    var polygons = local.reduce(function (sum, area) { return sum + area.boundary.coordinates.length; }, 0);
    fileMeta.textContent = local.map(function (area) { return area.name; }).join(", ") +
      " · " + polygons + (polygons === 1 ? " polygon" : " polygons");
    showBoundary(combineAreas(local));
  }

  function clearResult() {
    lastResult = null;
    downloadButton.hidden = true;
    summaryEl.hidden = true;
    summaryEl.innerHTML = "";
    if (resultLayer) {
      resultLayer.remove();
      resultLayer = null;
    }
  }

  function renderResult(result) {
    lastResult = result;
    var stats = result.stats;
    var rows = [
      ["Building footprints", stats.buildings],
      ["Schools and kindergartens", stats.byCategory.school],
      ["Care homes / senior housing", stats.byCategory.care],
      ["Hospitals and doctors", stats.byCategory.health],
    ];
    if (stats.areas && stats.areas.length > 1) rows.unshift(["Areas", stats.areas.length]);
    if (stats.siteOutlines) rows.push(["Site outlines, no building mapped", stats.siteOutlines]);
    if (stats.unmatchedNodes) rows.push(["Facility points with no nearby building", stats.unmatchedNodes]);
    if (stats.skippedLarge) rows.push(["Oversized areas left out", stats.skippedLarge]);
    summaryEl.innerHTML = rows.map(function (row) {
      return "<span>" + escapeHtml(row[0]) + "</span><strong>" + row[1] + "</strong>";
    }).join("");
    summaryEl.hidden = false;
    downloadButton.hidden = false;

    if (!map) return;
    if (resultLayer) resultLayer.remove();
    resultLayer = L.geoJSON(result.geojson, {
      style: function (feature) {
        var props = feature.properties || {};
        var outline = props.geometry_kind === "site_outline";
        return {
          color: outline ? "#6d655b" : colorOf(props.categories),
          weight: 1.5,
          fillColor: colorOf(props.categories),
          fillOpacity: outline ? 0.12 : 0.5,
          dashArray: outline ? "4 3" : null,
        };
      },
      onEachFeature: function (feature, layer) {
        var props = feature.properties || {};
        var kind = props.geometry_kind === "site_outline" ? "Site outline" : "Building footprint";
        var areaLine = props.areas ? "<br>" + escapeHtml(props.areas) : "";
        layer.bindPopup(
          "<strong>" + escapeHtml(props.name || "Unnamed") + "</strong><br>" +
          escapeHtml(props.category_labels || "") + "<br>" +
          escapeHtml(kind) + areaLine + "<br>" +
          '<a href="' + escapeHtml(props.osm_url) + '" target="_blank" rel="noopener">Open in OpenStreetMap</a>'
        );
      },
    }).addTo(map);
    var bounds = resultLayer.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [24, 24] });
    else if (boundaryLayer && boundaryLayer.getBounds().isValid()) {
      map.fitBounds(boundaryLayer.getBounds(), { padding: [24, 24] });
    }
    var noun = stats.total === 1 ? "feature" : "features";
    setStatus(stats.total + " " + noun + " ready to download.");
  }

  async function loadFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    clearResult();
    if (files.length > 10) {
      boundaryInput.value = "";
      setStatus("Use at most 10 boundary files.", true);
      refreshReady();
      return;
    }
    setStatus("Reading " + files.length + (files.length === 1 ? " file…" : " files…"), false, true);
    extractButton.disabled = true;
    var loaded = [];
    var errors = [];
    for (var i = 0; i < files.length; i++) {
      try {
        loaded.push({ name: files[i].name, boundary: await Extractor.parseBoundaryFile(files[i]) });
      } catch (err) {
        errors.push(files[i].name + ": " + (err.message || "Could not read this file."));
      }
    }
    fileAreas = loaded;
    sampleArea = null;
    refreshReady();
    if (errors.length) setStatus(errors.join(" "), true);
    else if (loaded.length) setStatus(loaded.length + (loaded.length === 1 ? " boundary ready." : " boundaries ready."));
    else setStatus("No boundary could be read.", true);
  }

  namesInput.addEventListener("input", function () {
    clearResult();
    var names = typedNames();
    if (names.length > 10) setStatus("Use at most 10 place names.", true);
    else if (names.length + localAreas().length > 10) setStatus("Use at most 10 names and files in one run.", true);
    else setStatus("");
    refreshReady();
  });

  boundaryInput.addEventListener("change", function () {
    if (boundaryInput.files && boundaryInput.files.length) loadFiles(boundaryInput.files);
  });

  ["dragenter", "dragover"].forEach(function (type) {
    dropzone.addEventListener(type, function (event) {
      event.preventDefault();
      dropzone.classList.add("drag");
    });
  });
  ["dragleave", "drop"].forEach(function (type) {
    dropzone.addEventListener(type, function (event) {
      event.preventDefault();
      dropzone.classList.remove("drag");
    });
  });
  dropzone.addEventListener("drop", function (event) {
    var files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) loadFiles(files);
  });

  sampleButton.addEventListener("click", function () {
    clearResult();
    fileAreas = [];
    boundaryInput.value = "";
    sampleArea = { name: "Sample area, Vienna", boundary: Extractor.SAMPLE_BOUNDARY };
    refreshReady();
    setStatus("Sample boundary ready. Add names or extract footprints.");
  });

  extractButton.addEventListener("click", async function () {
    var categories = selectedCategories();
    if (!categories.length) {
      setStatus("Choose at least one category.", true);
      return;
    }
    var names = typedNames();
    var local = localAreas();
    if (names.length > 10) {
      setStatus("Use at most 10 place names.", true);
      return;
    }
    if (local.length > 10 || names.length + local.length > 10) {
      setStatus("Use at most 10 names and files in one run.", true);
      return;
    }
    if (!names.length && !local.length) {
      setStatus("Enter up to 10 place names, or upload up to 10 boundary files.", true);
      return;
    }

    extractButton.disabled = true;
    downloadButton.hidden = true;
    setStatus("Starting…", false, true);
    try {
      var named = [];
      if (names.length) named = await Extractor.boundariesFromNames(names, function (text) { setStatus(text, false, true); });
      var areas = local.concat(named);
      showBoundary(combineAreas(areas));
      var foundNote = named.map(function (area) { return area.name + " → " + area.found; }).join("; ");
      if (foundNote) setStatus("Found " + foundNote, false, true);
      var result = await Extractor.extractAreas(areas, categories, function (text) {
        setStatus(text, false, true);
      });
      renderResult(result);
      if (!result.stats.total) setStatus("No matching footprints were found inside these areas.");
    } catch (err) {
      setStatus(err.message || "The query failed.", true);
    } finally {
      refreshReady();
    }
  });

  downloadButton.addEventListener("click", function () {
    if (!lastResult) return;
    var blob = new Blob([JSON.stringify(lastResult.geojson, null, 2)], { type: "application/geo+json" });
    var link = document.createElement("a");
    var url = URL.createObjectURL(blob);
    link.href = url;
    link.download = "social_infra_buildings.geojson";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  document.querySelectorAll('input[name="category"]').forEach(function (input) {
    input.addEventListener("change", function () {
      if (lastResult) setStatus("Categories changed. Extract again to refresh the file.");
    });
  });

  initMap();
  refreshReady();
  window.addEventListener("resize", function () {
    if (map) map.invalidateSize();
  });
})();
