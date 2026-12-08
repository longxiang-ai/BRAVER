/* BRAVER project page.
 *
 * RGBA results ship as one H.264 strip per clip: [RGB input | foreground color | alpha],
 * each tile square. One shared WebGL context recombines foreground and alpha in the
 * browser and copies the result into ordinary 2D canvases, so the same decoded frame can
 * be shown over any number of backgrounds without extra decoders or WebGL contexts.
 */
(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  // Media keep their file names across rebuilds; the build stamps this version so a
  // browser never reuses a stale cached copy of a URL built here at run time.
  const ASSET_V = document.documentElement.dataset.assetV || "";
  const withV = url => (ASSET_V ? `${url}?v=${ASSET_V}` : url);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const hexToRgb = hex => {
    const n = parseInt(hex.replace("#", ""), 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  };

  /* ---------- shared compositor ---------- */

  const VERT = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      vUv.y = 1.0 - vUv.y;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }`;

  const FRAG = `
    precision mediump float;
    varying vec2 vUv;
    uniform sampler2D uVideo;
    uniform sampler2D uImage;
    uniform int uMode;       // 0 composite, 1 alpha, 2 input
    uniform int uBg;         // 0 color, 1 checker, 2 gradient, 3 image
    uniform vec3 uColorA;
    uniform vec3 uColorB;
    uniform float uTile;     // texels per tile, for edge clamping
    uniform float uPixels;   // target width in CSS px, for the checker pattern
    uniform float uSplit;    // left of this x the RGB input is shown; 0 disables

    vec3 tile(float index) {
      float pad = 0.75 / uTile;
      float x = (clamp(vUv.x, pad, 1.0 - pad) + index) / 3.0;
      return texture2D(uVideo, vec2(x, vUv.y)).rgb;
    }

    void main() {
      if (uMode == 2 || vUv.x < uSplit) { gl_FragColor = vec4(tile(0.0), 1.0); return; }
      // Remove codec noise at the two ends of the alpha range.
      float a = clamp((tile(2.0).r - 0.03) / 0.94, 0.0, 1.0);
      if (uMode == 1) { gl_FragColor = vec4(vec3(a), 1.0); return; }
      vec3 fg = tile(1.0);
      vec3 bg = uColorA;
      if (uBg == 1) {
        vec2 cell = floor(vUv * uPixels / 16.0);
        bg = mod(cell.x + cell.y, 2.0) < 0.5 ? vec3(0.93) : vec3(0.80);
      } else if (uBg == 2) {
        bg = mix(uColorA, uColorB, clamp(vUv.y * 0.85 + vUv.x * 0.15, 0.0, 1.0));
      } else if (uBg == 3) {
        bg = texture2D(uImage, vUv).rgb;
      }
      gl_FragColor = vec4(fg * a + bg * (1.0 - a), 1.0);
    }`;

  const MODES = { composite: 0, alpha: 1, input: 2 };
  const BGS = { color: 0, checker: 1, gradient: 2, image: 3 };
  const MAX_SIZE = 960;

  const compositor = (() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = MAX_SIZE;
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false });
    if (!gl) return null;

    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      return shader;
    };
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const pos = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    const u = {};
    for (const name of ["uVideo", "uImage", "uMode", "uBg", "uColorA", "uColorB", "uTile", "uPixels", "uSplit"]) {
      u[name] = gl.getUniformLocation(program, name);
    }
    gl.uniform1i(u.uVideo, 0);
    gl.uniform1i(u.uImage, 1);

    const makeTexture = () => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return texture;
    };
    gl.activeTexture(gl.TEXTURE1);
    const imageTexture = makeTexture();
    gl.activeTexture(gl.TEXTURE0);

    return {
      createTexture: makeTexture,
      /** Copy the current video frame into a texture. Returns false while no frame is decodable. */
      upload(texture, video) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
          return true;
        } catch (error) {
          return false; // not decodable yet, or blocked when the page is opened from file://
        }
      },
      setImage(image) {
        // Cover-fit into a square so the shader can sample it directly.
        const size = 1024;
        const scratch = Object.assign(document.createElement("canvas"), { width: size, height: size });
        const scale = Math.max(size / image.width, size / image.height);
        const w = image.width * scale, h = image.height * scale;
        scratch.getContext("2d").drawImage(image, (size - w) / 2, (size - h) / 2, w, h);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, imageTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scratch);
        gl.activeTexture(gl.TEXTURE0);
      },
      /** Render one view of a strip texture into a 2D canvas. */
      draw(target, texture, tileSize, view) {
        const css = target.clientWidth || target.width;
        const size = clamp(Math.round(css * Math.min(devicePixelRatio || 1, 2)), 160, MAX_SIZE);
        if (target.width !== size) target.width = target.height = size;
        gl.viewport(0, 0, size, size);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1i(u.uMode, MODES[view.mode] ?? 0);
        gl.uniform1i(u.uBg, BGS[view.bg] ?? 0);
        gl.uniform3fv(u.uColorA, view.a || [1, 1, 1]);
        gl.uniform3fv(u.uColorB, view.b || [1, 1, 1]);
        gl.uniform1f(u.uTile, tileSize);
        gl.uniform1f(u.uPixels, css);
        gl.uniform1f(u.uSplit, view.split || 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        // WebGL's origin is bottom-left, so the rendered square sits at the bottom of the buffer.
        target.getContext("2d").drawImage(canvas, 0, MAX_SIZE - size, size, size, 0, 0, size, size);
        target.classList.add("live");
      },
    };
  })();

  /** A strip video plus the canvases that show views of it. */
  class Strip {
    constructor(views) {
      this.views = views;                 // () => [{ canvas, mode, bg, a, b, split }]
      this.video = Object.assign(document.createElement("video"), { muted: true, loop: true, playsInline: true, preload: "auto" });
      this.video.setAttribute("playsinline", "");
      this.video.setAttribute("muted", "");
      this.texture = compositor ? compositor.createTexture() : null;
      this.hasFrame = false;
      this.wantsPlay = !reducedMotion;
      this.visible = false;
      this.lastTime = -1;
      this.onFrame = null;
      this.tick = this.tick.bind(this);
      this.video.addEventListener("loadeddata", () => this.refresh());
      this.video.addEventListener("seeked", () => this.refresh());
    }
    load(src) {
      if (this.src === src) return;
      this.src = src;
      this.hasFrame = false;
      this.lastTime = -1;
      this.video.src = src;
      this.sync();
    }
    setVisible(visible) { this.visible = visible; this.sync(); }
    setPlaying(playing) { this.wantsPlay = playing; this.sync(); }
    sync() {
      if (!this.src) return;
      cancelAnimationFrame(this.raf);
      if (this.visible && this.wantsPlay) {
        this.video.play().catch(() => {});
        this.raf = requestAnimationFrame(this.tick);
      } else {
        this.video.pause();
      }
    }
    tick() {
      if (this.video.currentTime !== this.lastTime) this.refresh();
      if (this.visible && this.wantsPlay) this.raf = requestAnimationFrame(this.tick);
    }
    /** Upload the current frame and repaint every view. */
    refresh() {
      if (!compositor || this.video.readyState < 2) return;
      if (!compositor.upload(this.texture, this.video)) return;
      this.hasFrame = true;
      this.lastTime = this.video.currentTime;
      this.paint();
      this.onFrame?.();
    }
    /** Repaint from the frame already uploaded (background or divider changed). */
    paint() {
      if (!compositor || !this.hasFrame) return;
      const tile = this.video.videoWidth / 3;
      for (const view of this.views()) {
        if (view.canvas.offsetParent !== null) compositor.draw(view.canvas, this.texture, tile, view);
      }
    }
  }

  /* ---------- visibility ---------- */

  const watchers = new Map();
  const observer = "IntersectionObserver" in window
    ? new IntersectionObserver(entries => {
        for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting);
      }, { rootMargin: "160px" })
    : null;
  const watch = (element, callback) => {
    if (!observer) { callback(true); return; }
    watchers.set(element, callback);
    observer.observe(element);
  };

  const viewOf = canvas => ({
    canvas,
    mode: canvas.dataset.view || canvas.dataset.source || "composite",
    bg: canvas.dataset.bg || "color",
    a: canvas.dataset.a ? hexToRgb(canvas.dataset.a) : undefined,
    b: canvas.dataset.b ? hexToRgb(canvas.dataset.b) : undefined,
  });

  /* ---------- hero: drifting bands and the preview strip ---------- */

  const hero = $(".hero");
  if (hero) {
    const bands = $(".hero-bands", hero);
    const bandVideos = $$(".hero-band-video", hero);
    const preview = $("[data-preview]", hero);
    const toggle = $("[data-preview-toggle]", hero);
    const strip = preview && compositor ? new Strip(() => $$("canvas", preview).map(viewOf)) : null;
    let playing = !reducedMotion;
    let visible = false;

    const apply = () => {
      const run = playing && visible && !document.hidden;
      bands.classList.toggle("paused", !run);
      for (const video of bandVideos) { if (run) video.play().catch(() => {}); else video.pause(); }
      strip?.setVisible(visible && !document.hidden);
      strip?.setPlaying(playing);
      if (toggle) {
        toggle.textContent = playing ? "Pause" : "Play";
        toggle.setAttribute("aria-label", `${toggle.textContent} the preview and background clips`);
      }
    };
    strip?.load(preview.dataset.src);
    toggle?.addEventListener("click", () => { playing = !playing; apply(); });
    document.addEventListener("visibilitychange", apply);
    watch(hero, isVisible => { visible = isVisible; apply(); });
    addEventListener("resize", () => strip?.paint());
  }

  /* ---------- top bar ---------- */

  const nav = $("#site-nav");
  const menu = $(".menu");
  if (nav) {
    const links = $$("a", nav);
    const sections = links.map(link => $(link.getAttribute("href"))).filter(Boolean);
    const mark = () => {
      const line = scrollY + 140;
      let current = null;
      for (const section of sections) if (section.offsetTop <= line) current = section;
      for (const link of links) {
        const active = current && link.getAttribute("href") === `#${current.id}`;
        if (active) link.setAttribute("aria-current", "true"); else link.removeAttribute("aria-current");
      }
    };
    addEventListener("scroll", mark, { passive: true });
    mark();
    menu?.addEventListener("click", () => {
      const open = nav.classList.toggle("open");
      menu.setAttribute("aria-expanded", String(open));
    });
    nav.addEventListener("click", event => {
      if (event.target.closest("a")) { nav.classList.remove("open"); menu?.setAttribute("aria-expanded", "false"); }
    });
  }

  /* ---------- plain clips ---------- */

  for (const video of $$("video[data-autoplay]")) {
    watch(video, visible => {
      if (visible && !reducedMotion) video.play().catch(() => {}); else video.pause();
    });
  }

  /* ---------- posters: fetched as they come near, not all at load ---------- */
  // A browser fetches every poster at load, even with preload="none"; below-the-fold clips
  // therefore carry data-poster, which becomes the poster about a screen and a half early.
  const showPoster = video => {
    if (video.dataset.poster && !video.getAttribute("poster")) video.poster = video.dataset.poster;
  };
  const posterObserver = "IntersectionObserver" in window
    ? new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          showPoster(entry.target);
          posterObserver.unobserve(entry.target);
        }
      }, { rootMargin: "1400px 0px" })
    : null;
  for (const video of $$("video[data-poster]")) {
    if (posterObserver) posterObserver.observe(video); else showPoster(video);
  }

  /* ---------- tab groups ---------- */

  const tabs = (buttons, onSelect) => {
    const select = (button, focus) => {
      for (const other of buttons) {
        other.setAttribute("aria-selected", String(other === button));
        other.tabIndex = other === button ? 0 : -1;
      }
      if (focus) button.focus();
      onSelect(button);
    };
    buttons.forEach((button, index) => {
      button.addEventListener("click", () => select(button));
      button.addEventListener("keydown", event => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        select(buttons[(index + step + buttons.length) % buttons.length], true);
      });
    });
  };

  tabs($$(".category-list [data-category]"), button => {
    for (const panel of $$("[data-panel]")) panel.hidden = panel.dataset.panel !== button.dataset.category;
  });
  tabs($$("[data-gallery]"), button => {
    for (const panel of $$("[data-gallery-panel]")) panel.hidden = panel.dataset.galleryPanel !== button.dataset.gallery;
  });

  /* ---------- result tiles: scene / checkerboard / alpha ---------- */

  const viewButtons = $$("[data-asset-view]");
  for (const button of viewButtons) {
    button.addEventListener("click", () => {
      const view = button.dataset.assetView;
      for (const other of viewButtons) other.setAttribute("aria-pressed", String(other === button));
      for (const video of $$("video[data-asset]")) {
        const base = `static/media/gallery/${video.dataset.asset}/`;
        const playing = !video.paused;
        const time = video.currentTime;
        delete video.dataset.poster;      // the view chosen here wins over a lazy poster still pending
        if (view === "scene") video.poster = withV(`${base}poster.jpg`); else video.removeAttribute("poster");
        video.src = withV(`${base}${view}.mp4`);
        // Keep every tile at the same moment of its clip when the view changes.
        video.addEventListener("loadedmetadata", () => { try { video.currentTime = time; } catch {} }, { once: true });
        if (playing) video.play().catch(() => {});
      }
    });
  }

  /* ---------- panels: reveal the rest ---------- */

  const panelMore = $("[data-panel-more]");
  if (panelMore) {
    panelMore.addEventListener("click", () => {
      $("[data-panel-grid]").classList.add("expanded");
      panelMore.remove();
    });
  }

  /* ---------- reuse band filter ---------- */

  const reuseButtons = $$("[data-reuse-filter]");
  for (const button of reuseButtons) {
    button.addEventListener("click", () => {
      for (const other of reuseButtons) other.classList.toggle("on", other === button);
      const want = button.dataset.reuseFilter;
      for (const tile of $$(".reuse-tile")) {
        tile.hidden = want !== "all" && tile.dataset.group !== want;
      }
    });
  }

  /* ---------- video viewer ---------- */

  const viewer = $("[data-viewer]");
  if (viewer && compositor) {
    const FRAMES = 49;
    const grid = $("[data-layer-grid]", viewer);
    const cells = $$(".layer-cell", grid);
    const splitViews = $$(".split-view", grid);
    const sourceCanvases = $$("canvas[data-source]", viewer);
    const customCanvas = $("canvas[data-custom]", grid);
    const seek = $("#frame-seek", viewer);
    const frameLabel = $("[data-frame-label]", viewer);
    const toggle = $("[data-toggle]", viewer);
    let split = 0.5;
    let customBg = { bg: "color", a: hexToRgb(customCanvas.dataset.a) };

    const strip = new Strip(() => [
      ...sourceCanvases.map(viewOf),
      ...splitViews.map(view => {
        const canvas = $("canvas", view);
        const base = canvas === customCanvas ? { canvas, mode: "composite", ...customBg } : viewOf(canvas);
        return { ...base, split };
      }),
    ]);
    const video = strip.video;
    const fps = () => (video.duration ? FRAMES / video.duration : 294 / 31);
    const frameNow = () => clamp(Math.floor(video.currentTime * fps() + 1e-3) + 1, 1, FRAMES);
    const showFrame = () => {
      const frame = frameNow();
      seek.value = String(frame);
      frameLabel.textContent = `F${frame} / ${FRAMES}`;
    };
    strip.onFrame = showFrame;

    const setPlaying = playing => {
      strip.setPlaying(playing);
      toggle.textContent = playing ? "Pause" : "Resume";
      toggle.setAttribute("aria-label", playing ? "Pause the clip" : "Resume the clip");
    };
    const goToFrame = frame => {
      setPlaying(false);
      video.currentTime = (clamp(frame, 1, FRAMES) - 0.5) / fps();
    };

    tabs($$("[data-case]", viewer), button => {
      $("[data-viewer-title]", viewer).textContent = button.dataset.title;
      strip.load(withV(`static/media/v2v/${button.dataset.case}.mp4`));
    });

    for (const button of $$("[data-layer]", viewer)) {
      button.addEventListener("click", () => {
        for (const other of $$("[data-layer]", viewer)) other.classList.toggle("active", other === button);
        const layer = button.dataset.layer;
        for (const cell of cells) cell.hidden = layer !== "all" && cell.dataset.cell !== layer;
        grid.classList.toggle("single", layer !== "all");
        strip.paint();
      });
    }

    const setSplit = value => {
      split = clamp(value, 0, 1);
      grid.style.setProperty("--split", String(split));
      for (const view of splitViews) view.setAttribute("aria-valuenow", String(Math.round(split * 100)));
      strip.paint();
    };
    for (const view of splitViews) {
      const move = event => {
        const rect = view.getBoundingClientRect();
        setSplit((event.clientX - rect.left) / rect.width);
      };
      view.addEventListener("pointerdown", event => { view.setPointerCapture(event.pointerId); move(event); });
      view.addEventListener("pointermove", event => { if (view.hasPointerCapture(event.pointerId)) move(event); });
      view.addEventListener("keydown", event => {
        const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key];
        if (step) { event.preventDefault(); setSplit(split + step); }
        else if (event.key === "Home") { event.preventDefault(); setSplit(0); }
        else if (event.key === "End") { event.preventDefault(); setSplit(1); }
      });
    }

    $("[data-replay]", viewer).addEventListener("click", () => { video.currentTime = 0; setPlaying(true); });
    for (const button of $$("[data-step]", viewer)) {
      button.addEventListener("click", () => goToFrame(frameNow() + Number(button.dataset.step)));
    }
    seek.addEventListener("input", () => goToFrame(Number(seek.value)));
    $("[data-speed]", viewer).addEventListener("change", event => { video.playbackRate = Number(event.target.value); });
    video.addEventListener("loadedmetadata", () => { video.playbackRate = Number($("[data-speed]", viewer).value); });
    toggle.addEventListener("click", () => setPlaying(!strip.wantsPlay));
    if (reducedMotion) setPlaying(false);

    const chip = $("[data-custom-chip]", viewer);
    $("[data-custom-color]", viewer).addEventListener("input", event => {
      customBg = { bg: "color", a: hexToRgb(event.target.value) };
      chip.style.background = event.target.value;
      strip.paint();
    });
    $("[data-custom-image]", viewer).addEventListener("change", event => {
      const file = event.target.files?.[0];
      if (!file) return;
      const image = new Image();
      image.onload = () => {
        compositor.setImage(image);
        customBg = { bg: "image" };
        chip.style.background = `center / cover url("${image.src}")`;
        strip.paint();
      };
      image.src = URL.createObjectURL(file); // stays in the browser; nothing is uploaded
    });

    // Load the first clip only when the viewer approaches the viewport.
    let started = false;
    watch(viewer, visible => {
      if (visible && !started) {
        started = true;
        strip.load(withV(`static/media/v2v/${$("[data-case][aria-selected=true]", viewer).dataset.case}.mp4`));
      }
      strip.setVisible(visible);
    });
    addEventListener("resize", () => strip.paint());
  }

  /* ---------- lightbox ---------- */

  const lightbox = $("#lightbox");
  if (lightbox && lightbox.showModal) {
    const image = $("#lightbox-image");
    const level = $("#zoom-level");
    let zoom = 1;
    const setZoom = value => {
      zoom = clamp(value, 0.5, 4);
      image.style.width = `${zoom * 100}%`;
      level.textContent = `${Math.round(zoom * 100)}%`;
    };
    for (const button of $$(".image-zoom")) {
      button.addEventListener("click", () => {
        image.src = button.dataset.zoom;
        image.alt = $("img", button)?.alt || "";
        $("#lightbox-caption").textContent = button.dataset.caption || "";
        setZoom(1);
        lightbox.showModal();
        document.body.classList.add("dialog-open");
      });
    }
    $("#zoom-in").addEventListener("click", () => setZoom(zoom + 0.5));
    $("#zoom-out").addEventListener("click", () => setZoom(zoom - 0.5));
    $("#close-lightbox").addEventListener("click", () => lightbox.close());
    lightbox.addEventListener("click", event => { if (event.target === lightbox) lightbox.close(); });
    lightbox.addEventListener("close", () => document.body.classList.remove("dialog-open"));
  }

  /* ---------- charts ---------- */

  const METHODS = ["MatAnyone", "MatAnyone 2", "SAM2Matting", "VideoMaMa", "BRAVER"];
  const BAR_CHARTS = {
    lead: [
      { title: "Alpha error", sub: "Mean absolute difference of alpha (MAD)", better: "lower", digits: 2,
        values: [106.436, 97.344, 83.738, 106.723, 27.677],
        note: "<strong>66.9% lower</strong> than the best baseline, SAM2Matting." },
      { title: "Background leakage", sub: "Background carried into new composites", better: "lower", digits: 2,
        values: [17.82, 18.31, 8.30, 16.88, 2.86],
        note: "<strong>65.5% lower</strong> than the best baseline, SAM2Matting." },
    ],
  };

  const element = (tag, className, html) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };
  const legend = items => {
    const list = element("ul", "legend");
    for (const [label, color] of items) list.append(element("li", "", `<i style="background:${color}"></i>${label}`));
    return list;
  };

  for (const [group, charts] of Object.entries(BAR_CHARTS)) {
    const host = $(`[data-charts="${group}"]`);
    if (!host) continue;
    for (const chart of charts) {
      const card = element("div", "chart-card");
      const arrow = chart.better === "lower" ? "↓ Lower is better" : "↑ Higher is better";
      card.append(element("h4", "", chart.title),
        element("p", "chart-sub", `${chart.sub} <span class="badge">${arrow}</span>`),
        legend([["Baselines", "var(--series-base)"], ["BRAVER", "var(--series-ours)"]]));
      const bars = element("div", "bars");
      const max = Math.max(...chart.values);
      chart.values.forEach((value, index) => {
        const row = element("div", `bar-row${METHODS[index] === "BRAVER" ? " is-ours" : ""}`);
        row.tabIndex = 0;
        row.dataset.tip = `${METHODS[index]} · ${chart.title}: ${value.toFixed(chart.digits)}`;
        row.append(element("span", "bar-name", METHODS[index]),
          element("span", "bar-track", `<span class="bar-fill" style="width:${(value / max * 100).toFixed(2)}%"></span>`),
          element("span", "bar-value", value.toFixed(chart.digits)));
        bars.append(row);
      });
      card.append(bars, element("p", "chart-note", chart.note));
      host.append(card);
    }
  }

  const tip = $(".chart-tip");
  if (tip) {
    const show = (target, x, y) => {
      tip.textContent = target.dataset.tip;
      tip.hidden = false;
      const box = tip.getBoundingClientRect();
      tip.style.left = `${clamp(x + 14, 8, innerWidth - box.width - 8)}px`;
      tip.style.top = `${clamp(y + 16, 8, innerHeight - box.height - 8)}px`;
    };
    const hide = () => { tip.hidden = true; };
    document.addEventListener("pointermove", event => {
      const target = event.target.closest?.("[data-tip]");
      if (target) show(target, event.clientX, event.clientY); else hide();
    });
    document.addEventListener("focusin", event => {
      const target = event.target.closest?.("[data-tip]");
      if (!target) return;
      const box = target.getBoundingClientRect();
      show(target, box.left + 20, box.bottom - 10);
    });
    document.addEventListener("focusout", hide);
    addEventListener("scroll", hide, { passive: true });
  }

  /* ---------- BibTeX copy ---------- */

  for (const button of $$("[data-copy]")) {
    button.addEventListener("click", async () => {
      const source = $(button.dataset.copy);
      try {
        await navigator.clipboard.writeText(source.textContent);
        const label = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = label; }, 1600);
      } catch (error) {
        const range = document.createRange();
        range.selectNodeContents(source);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }
    });
  }
})();
