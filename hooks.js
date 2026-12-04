// Runtime hooks: gives srv-main.js the same `window.__srv` interface the old
// patched bundle used to provide (ready / onRaceBoot / onTick / onRender),
// without modifying or replacing any of swervle.com's code.
//
// How: swervle.com's entry script is an ES module. Importing its URL again
// returns the SAME, already-running module instance, whose exports include
// the game's own classes (scene manager, car view, replay simulator,
// renderer...). This file wraps a few of their prototype methods to observe
// the game (each physics tick, each rendered frame, each race boot) and uses
// the classes directly to build ghosts. Values that aren't exported are
// located by reading the entry script's text (which names it imports from
// which of swervle's own chunk files) and importing those chunks the same
// way. Nothing is fetched from anywhere but swervle.com, and only swervle's
// own, already-loaded modules are imported.
//
// Runs in the page's MAIN world at document_start, before srv-main.js.
(function () {
  const srv = (window.__srv = window.__srv || {});
  const TAG = "[Swervle Utils]";

  // ===================================================================
  // 1. DOM-level shims, installed immediately (before the game starts)
  // ===================================================================

  // Pause suppression. The game pauses when the window blurs or pointer
  // lock is lost; our own DOM writes can trigger either mid-race. While
  // window.__srvSuppressPause is set (srv-main.js manages it), those two
  // events are stopped before the game's listeners see them. These listeners
  // are registered at document_start, before the game's, so they run first.
  const origAdd = EventTarget.prototype.addEventListener;
  const stopIfSuppressed = (e) => {
    if (window.__srvSuppressPause) e.stopImmediatePropagation();
  };
  origAdd.call(window, "blur", stopIfSuppressed, true);
  origAdd.call(document, "pointerlockchange", stopIfSuppressed, true);

  // "Don't grab cursor" setting, and no cursor grab while watching a replay.
  const origRequestPointerLock = Element.prototype.requestPointerLock;
  if (origRequestPointerLock) {
    Element.prototype.requestPointerLock = function (...args) {
      if (window.__srvNoPointerLock || window.__srvWatchingReplay) return Promise.resolve();
      return origRequestPointerLock.apply(this, args);
    };
  }

  // Physically held keys (trusted events only), for the restart fix and the
  // replay control lock below.
  const DRIVING_KEYS = new Set([
    "KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Space", "ShiftLeft", "ShiftRight",
  ]);
  const THROTTLE_KEYS = new Set(["KeyW", "ArrowUp"]);
  const held = new Map(); // code -> key
  const synth = (type, code, key) =>
    document.dispatchEvent(new KeyboardEvent(type, { code, key: key ?? "", bubbles: true, cancelable: true }));

  origAdd.call(
    window,
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      // Practice (see srv-main.js): ESC leaves it and R restarts it, without
      // the game's own pause menu / race restart ever seeing the key.
      if (window.__srvPractice === true) {
        if (e.code === "Escape") {
          e.stopImmediatePropagation();
          e.preventDefault();
          if (!e.repeat) srv.endPractice?.();
          return;
        }
        if (e.code === "KeyR") {
          e.stopImmediatePropagation();
          e.preventDefault();
          if (!e.repeat) srv.practiceRetry?.();
          return;
        }
      }
      if (DRIVING_KEYS.has(e.code)) held.set(e.code, e.key);
      // While a replay is being watched and the race is running, keep the
      // player's own car still: throttle is ignored (handbrake is held, below).
      if (window.__srvWatchingReplayActive && THROTTLE_KEYS.has(e.code)) {
        e.stopImmediatePropagation();
        e.preventDefault();
        return;
      }
      if (e.code === "KeyC" && !e.repeat) handleCameraKey(e);
    },
    true
  );
  origAdd.call(
    window,
    "keyup",
    (e) => {
      if (!e.isTrusted) return;
      held.delete(e.code);
    },
    true
  );
  origAdd.call(window, "blur", () => held.clear());

  // Restart fix: an in-place restart makes the game forget keys that are
  // still physically held, so they don't work until re-pressed. Re-send a
  // keydown for each held driving key after the restart.
  function replayHeldKeys() {
    for (const [code, key] of held) synth("keydown", code, key);
  }

  // Replay control lock: hold the handbrake while it's active.
  let handbrakeForced = false;
  function syncControlLock() {
    const want = window.__srvWatchingReplayActive === true;
    if (want === handbrakeForced) return;
    handbrakeForced = want;
    if (want) synth("keydown", "Space", " ");
    else if (!held.has("Space")) synth("keyup", "Space", " ");
  }

  // Camera cycle on C: optionally adds reverse view, optionally removes the
  // free camera. Uses the game's own reverse-view HUD button and its own C
  // handling (lock/free), so nothing internal is touched.
  let cameraLocked = true; // the game starts each race with the camera locked
  let passNextC = false;
  function handleCameraKey(e) {
    if (passNextC) return;
    const reverseOn = window.__srvEnableReverseCam === true;
    const freeOff = window.__srvDisableFreecam === true;
    if (!reverseOn && !freeOff) return; // default behaviour
    const reverseBtn = document.querySelector('button[data-action="reverse-view"]');
    if (reverseOn && !reverseBtn) return;
    const target = e.target;
    if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    e.stopImmediatePropagation();
    e.preventDefault();

    const modes = [{ locked: true, reverse: false }];
    if (reverseOn) modes.push({ locked: true, reverse: true });
    if (!freeOff) modes.push({ locked: false, reverse: false });
    const reverseNow = reverseBtn?.getAttribute("aria-pressed") === "true";
    const idx = modes.findIndex((m) => m.locked === cameraLocked && m.reverse === reverseNow);
    const next = modes[(Math.max(idx, 0) + 1) % modes.length];
    if (reverseBtn && next.reverse !== reverseNow) reverseBtn.click();
    if (next.locked !== cameraLocked) {
      cameraLocked = next.locked;
      passNextC = true;
      try {
        synth("keydown", "KeyC", "c");
        synth("keyup", "KeyC", "c");
      } finally {
        passNextC = false;
      }
    }
  }

  // ===================================================================
  // 2. Find the game's modules
  // ===================================================================

  const domReady = new Promise((resolve) => {
    if (document.readyState !== "loading") resolve();
    else origAdd.call(document, "DOMContentLoaded", () => resolve(), { once: true });
  });

  function entryScriptUrl() {
    const s = [...document.querySelectorAll('script[type="module"][src]')].find((el) =>
      /\/assets\/[^/]+\.js(?:[?#].*)?$/.test(el.src)
    );
    return s?.src ?? null;
  }

  // Reads which local names the entry script exports (and under which name)
  // and which it imports from which chunk file.
  function parseModuleLinks(text) {
    const exportsByLocal = new Map();
    const exp = text.match(/export\{([^}]*)\};?\s*$/);
    if (exp) {
      for (const part of exp[1].split(",")) {
        const m = part.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
        if (m) exportsByLocal.set(m[1], m[2] ?? m[1]);
      }
    }
    const importsByLocal = new Map();
    for (const m of text.matchAll(/import\{([^}]*)\}from"([^"]+)"/g)) {
      for (const part of m[1].split(",")) {
        const p = part.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
        if (p) importsByLocal.set(p[2] ?? p[1], { spec: m[2], name: p[1] });
      }
    }
    return { exportsByLocal, importsByLocal };
  }

  // Locates the names the old patcher used, from the entry script's text.
  function deriveNames(text) {
    const n = {};
    let m = text.match(/new ([\w$]+)\(\{(?:capturePresentationData:!?\w+,)?modifiers:this\.#[\w$]+,presentationRaycastEmulation:/);
    n.RV = m?.[1] ?? null;
    m = text.match(
      /new ([\w$]+)\(\{appearance:([\w$]+),assetInstance:(?:await )?(?:this\.#)?[\w$]+\.instantiate\(([\w$]+)\),definition:([\w$]+),entityId:[^,]+,materialColorOverrides:([\w$]+),materialRegistrar:(?:this\.#)?[\w$]+\.materialRegistrar\}\)/
    );
    n.VD = m?.[1] ?? null;
    n.appearance = m?.[2] ?? null;
    n.carContentId = m?.[3] ?? null;
    n.definition = m?.[4] ?? null;
    n.colorOverrides = m?.[5] ?? null;
    m = text.match(/nameplate==null\?null:new ([\w$]+)\([\w$]+\.nameplate\)/);
    n.Nameplate = m?.[1] ?? null;
    m = text.match(/([\w$]+)\(\{generatorVersion:[\w$]+\.generatorVersion,seed:[\w$]+\.seed\}\)/);
    n.generateTrack = m?.[1] ?? null;
    m = text.match(/=([\w$]+)\([\w$]+\.dailyId,[\w$]+\.track\.revision\.rulesetVersion,\{previewUnreleasedRules:/);
    n.modifiersFor = m?.[1] ?? null;
    m = text.match(/([\w$]+)\(`\/`\)\.filter\(\(\{contentId:[\w$]+\}\)=>[\w$]+===[\w$]+\)/);
    n.assetManifest = m?.[1] ?? null;
    m = text.match(/createGhostRaceLivery\([\w$]+,[\w$]+\)\{[\s\S]{0,400}?import\(`(\.\/[^`]+)`\)/);
    n.liveryChunk = m?.[1] ?? null;
    return n;
  }

  // Finds an exported class by the names of its prototype members.
  function findClass(mods, members) {
    for (const mod of [].concat(mods)) {
      for (const v of Object.values(mod)) {
        if (typeof v !== "function" || !v.prototype) continue;
        const names = new Set(Object.getOwnPropertyNames(v.prototype));
        if (members.every((x) => names.has(x))) return v;
      }
    }
    return null;
  }

  // swervle.com's code is split over many chunk files (the entry script is
  // often just a stub), and the game's classes and the names we need to read
  // out of its source can sit in different chunks. Imports the entry module
  // and the chunks it statically imports, level by level, until the scene
  // class and the source names we look for have all turned up (they're
  // already loaded by the page, so these imports return the running
  // instances). Returns every module and its source text.
  async function loadGameModules(entryUrl) {
    const SCENE = ["consumeSnapshot", "consumeEvents", "viewParent", "materialRegistrar"];
    const modules = []; // [{ url, ns }]
    const texts = new Map(); // url -> source text
    const seen = new Set();
    const load = async (u) => {
      if (seen.has(u)) return null;
      seen.add(u);
      const [ns, text] = await Promise.all([
        import(u).catch((err) => {
          console.warn(TAG, "couldn't import", u, err);
          return null;
        }),
        fetch(u).then((r) => r.text()).catch(() => undefined),
      ]);
      if (!ns) return null;
      modules.push({ url: u, ns });
      if (text !== undefined) texts.set(u, text);
      return u;
    };
    const specsOf = (text, base) =>
      // Static imports only (lazy chunks are left alone: importing one would load it).
      [...new Set([...text.matchAll(/from\s*"(\.\/[^"]+)"/g)].map((m) => new URL(m[1], base).href))];
    const covered = () => {
      if (!findClass(modules.map((m) => m.ns), SCENE)) return false;
      let rv = false, vd = false;
      for (const t of texts.values()) {
        const n = deriveNames(t);
        rv = rv || !!n.RV;
        vd = vd || !!n.VD;
      }
      return rv && vd;
    };

    await load(entryUrl);
    let frontier = [entryUrl];
    for (let depth = 0; depth < 6 && frontier.length; depth++) {
      const deps = [...new Set(frontier.flatMap((u) => (texts.has(u) ? specsOf(texts.get(u), u) : [])))];
      const loaded = await Promise.all(deps.map(load));
      frontier = loaded.filter(Boolean);
      if (depth >= 1 && covered()) break;
    }
    return { modules, texts };
  }

  function wrapMethod(cls, name, after, before) {
    const desc = cls && Object.getOwnPropertyDescriptor(cls.prototype, name);
    if (!desc || typeof desc.value !== "function") return false;
    const orig = desc.value;
    cls.prototype[name] = function (...args) {
      if (before) {
        try {
          before(this, args);
        } catch (err) {
          console.error(TAG, `${name} hook failed`, err);
        }
      }
      const result = orig.apply(this, args);
      if (after) {
        try {
          after(this, args, result);
        } catch (err) {
          console.error(TAG, `${name} hook failed`, err);
        }
      }
      return result;
    };
    return true;
  }

  // ===================================================================
  // 3. Ghost view (mirrors the game's own recorded-rival view: a car view
  //    plus nameplate, see-through, fading when close to your car)
  // ===================================================================

  const GHOST_OPACITY = 0.76;
  const GHOST_OPACITY_NEAR = 0.38;
  const GHOST_NEAR_DISTANCE_SQ = 3.3;
  const lerp = (a, b, t) => a + (b - a) * t;

  function makeGhostViewClass(NameplateClass) {
    return class GhostView {
      constructor({ carView, initialSnapshot, nameplate, parent }) {
        this.carView = carView;
        this.root = carView.root;
        this.snapshot = initialSnapshot;
        this.position = { x: 0, y: 0, z: 0 };
        this.saved = new Map(); // material -> original state
        this.depthMeshes = [];
        this.disposed = false;
        this.isVisible = true;
        this.nameplate = nameplate && NameplateClass ? new NameplateClass(nameplate) : null;
        // The game's own nameplate class isn't always reachable (it isn't
        // always exported), so fall back to a plain HTML label pinned over the car.
        this.label = null;
        if (nameplate && !this.nameplate) {
          const el = document.createElement("div");
          el.className = "srv-nameplate";
          el.textContent = String(nameplate.label ?? nameplate);
          Object.assign(el.style, {
            position: "fixed", left: "0", top: "0", transform: "translate(-50%, -100%)",
            padding: "1px 8px", borderRadius: "999px", background: "rgba(12,14,20,0.72)",
            color: "#fff", font: "700 12px sans-serif", whiteSpace: "nowrap",
            pointerEvents: "none", zIndex: "999995", display: "none",
          });
          document.body.appendChild(el);
          this.label = el;
        }
        try {
          carView.consumeSnapshot(initialSnapshot);
          carView.update(1);
          this.makeTranslucent();
          this.root.name = "swervle-utils-ghost";
          parent.add(this.root);
          if (this.nameplate) parent.add(this.nameplate.root);
        } catch (err) {
          this.nameplate?.dispose();
          this.restoreMaterials();
          carView.dispose();
          throw err;
        }
      }
      consumeSnapshot(s) {
        if (this.disposed) return;
        this.carView.consumeSnapshot(s);
        this.snapshot = s;
      }
      get visible() {
        return this.isVisible;
      }
      setVisible(v) {
        if (this.disposed || this.isVisible === v) return;
        this.isVisible = v;
        this.root.visible = v;
        if (this.nameplate) this.nameplate.root.visible = v;
      }
      update(alpha, selfPosition) {
        if (this.disposed) return;
        const a = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
        this.carView.update(a);
        const c = this.snapshot.vehicle.chassis;
        const prev = c.previousPosition ?? c.position;
        this.position = {
          x: lerp(prev.x, c.position.x, a),
          y: lerp(prev.y, c.position.y, a),
          z: lerp(prev.z, c.position.z, a),
        };
        if (selfPosition) {
          const dx = this.position.x - selfPosition.x;
          const dy = this.position.y - selfPosition.y;
          const dz = this.position.z - selfPosition.z;
          this.setOpacity(dx * dx + dy * dy + dz * dz < GHOST_NEAR_DISTANCE_SQ ? GHOST_OPACITY_NEAR : GHOST_OPACITY);
        }
      }
      updateNameplate(camera) {
        if (this.disposed) return;
        if (this.nameplate) {
          this.nameplate.update(camera.quaternion, camera.position, this.position);
          return;
        }
        if (!this.label) return;
        const ve = camera.matrixWorldInverse?.elements;
        const pe = camera.projectionMatrix?.elements;
        if (!ve || !pe || !this.isVisible) {
          this.label.style.display = "none";
          return;
        }
        const { x, y, z } = this.position;
        const wy = y + 1.6;
        const vx = ve[0] * x + ve[4] * wy + ve[8] * z + ve[12];
        const vy = ve[1] * x + ve[5] * wy + ve[9] * z + ve[13];
        const vz = ve[2] * x + ve[6] * wy + ve[10] * z + ve[14];
        const cx = pe[0] * vx + pe[4] * vy + pe[8] * vz + pe[12];
        const cy = pe[1] * vx + pe[5] * vy + pe[9] * vz + pe[13];
        const cw = pe[3] * vx + pe[7] * vy + pe[11] * vz + pe[15];
        if (cw <= 0.0001) {
          this.label.style.display = "none";
          return;
        }
        this.label.style.display = "block";
        this.label.style.left = `${(cx / cw * 0.5 + 0.5) * window.innerWidth}px`;
        this.label.style.top = `${(1 - (cy / cw * 0.5 + 0.5)) * window.innerHeight}px`;
      }
      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.nameplate?.dispose();
        this.label?.remove();
        this.restoreMaterials();
        this.carView.dispose();
      }
      // A depth-only copy of each mesh is drawn first, then the real mesh
      // only where it's the nearest surface — so a see-through car shows its
      // outer shell instead of its insides.
      makeTranslucent() {
        const meshes = [];
        this.root.traverse((o) => {
          if (o.isMesh) meshes.push(o);
        });
        for (const mesh of meshes) {
          mesh.castShadow = false;
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of mats) {
            if (!this.saved.has(m)) {
              this.saved.set(m, {
                depthFunc: m.depthFunc, depthTest: m.depthTest, depthWrite: m.depthWrite,
                opacity: m.opacity, transparent: m.transparent,
              });
            }
            m.transparent = true;
            m.depthTest = true;
            m.depthWrite = false;
            m.depthFunc = 4; // equal: only where the depth copy below wrote
            m.needsUpdate = true;
          }
          const depthMats = mats.map((m) => {
            const d = m.clone();
            d.colorWrite = false;
            d.blending = 0;
            d.depthTest = true;
            d.depthWrite = true;
            d.depthFunc = 3;
            d.opacity = 1;
            d.transparent = true;
            return d;
          });
          const depthMesh = new mesh.constructor(mesh.geometry, Array.isArray(mesh.material) ? depthMats : depthMats[0]);
          depthMesh.name = `ghost-depth:${mesh.name}`;
          depthMesh.castShadow = false;
          depthMesh.receiveShadow = false;
          depthMesh.renderOrder = -2;
          mesh.renderOrder = -1;
          mesh.add(depthMesh);
          this.depthMeshes.push({ mesh: depthMesh, materials: depthMats });
        }
        this.setOpacity(GHOST_OPACITY);
      }
      setOpacity(f) {
        for (const [m, s] of this.saved) m.opacity = s.opacity * f;
      }
      restoreMaterials() {
        for (const d of this.depthMeshes) {
          d.mesh.removeFromParent();
          for (const m of d.materials) m.dispose();
        }
        this.depthMeshes.length = 0;
        for (const [m, s] of this.saved) Object.assign(m, s, { needsUpdate: true });
        this.saved.clear();
      }
    };
  }

  // ===================================================================
  // 4. Race state, from the game's own per-tick calls
  // ===================================================================

  let activeScene = null; // the scene manager of the current race
  let lastAlpha = 1;
  let lastCamera = null;
  let assetFactory = null;
  const race = { phase: "ready", tick: 0, started: false, nextGateIndex: 0, gateCount: 0, displayTimeMs: null, car: null };

  function resetRaceState() {
    race.phase = "ready";
    race.tick = 0;
    race.started = false;
    race.nextGateIndex = 0;
    race.displayTimeMs = null;
  }

  function carSnapshotOf(snapshot) {
    for (const ent of snapshot?.entities ?? []) {
      const s = ent.snapshot;
      if (s && typeof s.speed === "number" && s.vehicle?.chassis) return s;
    }
    return null;
  }

  function onSceneSnapshot(scene, snapshot) {
    if (scene !== activeScene) return;
    race.car = carSnapshotOf(snapshot) ?? race.car;
  }

  function onSceneEvents(scene, events) {
    if (scene !== activeScene) return;
    if (race.started) race.tick++;
    for (const ev of events ?? []) {
      const p = ev?.payload ?? {};
      switch (ev?.type) {
        case "race-ready":
          if (Number.isFinite(p.gateCount)) race.gateCount = p.gateCount;
          break;
        case "race-countdown-start":
          race.phase = "countdown";
          race.tick = 0;
          race.started = false;
          race.nextGateIndex = 0;
          race.displayTimeMs = null;
          setTimeout(replayHeldKeys, 0);
          break;
        case "race-go":
          race.phase = "racing";
          race.tick = 0;
          race.started = true;
          break;
        case "race-checkpoint":
          if (Number.isFinite(p.nextGateIndex)) race.nextGateIndex = p.nextGateIndex;
          break;
        case "race-finish":
          if (Number.isFinite(p.nextGateIndex)) race.nextGateIndex = p.nextGateIndex;
          race.displayTimeMs = Number.isFinite(p.displayTimeMs) ? p.displayTimeMs : null;
          race.phase = "finished";
          race.started = false;
          break;
        case "race-dnf":
          race.phase = "dnf";
          race.started = false;
          break;
        case "race-invalid":
          race.phase = "invalid";
          race.started = false;
          break;
      }
    }
    syncControlLock();
    const car = race.car;
    try {
      srv.onTick?.({
        tick: race.tick,
        nextGateIndex: race.nextGateIndex,
        gateCount: race.gateCount || (srv.ready?.track?.gates?.length ?? 0),
        speed: car?.speed ?? 0,
        position: car?.vehicle?.chassis?.position ?? null,
        phase: race.phase,
        displayTimeMs: race.displayTimeMs,
        gear: car?.gear ?? 0,
        shiftTimer: car?.shiftTimer ?? 0,
      });
    } catch (err) {
      console.error(TAG, "onTick failed", err);
    }
  }

  // ===================================================================
  // 5. Wire it up
  // ===================================================================

  async function start() {
    await domReady;
    const url = entryScriptUrl();
    if (!url) {
      console.warn(TAG, "couldn't find swervle.com's entry script; in-game features are off");
      return;
    }
    let game;
    try {
      game = await loadGameModules(url);
    } catch (err) {
      console.error(TAG, "couldn't load swervle.com's modules", err);
      return;
    }
    srv.loadPracticeModule = () => loadPracticeModule(game);
    const mods = game.modules.map((m) => m.ns);
    const nsByUrl = new Map(game.modules.map((m) => [m.url, m.ns]));

    // Prototype hooks first (the game only uses these once a race starts).
    const SceneManager = findClass(mods, ["consumeSnapshot", "consumeEvents", "viewParent", "materialRegistrar"]);
    const AssetFactory = findClass(mods, ["instantiate", "preload"]);
    const Renderer = findClass(mods, ["render", "precompile", "setComposerEnabled"]);
    if (!SceneManager || !Renderer) {
      console.warn(TAG, "swervle.com's game classes weren't recognised; in-game features are off");
      return;
    }
    // While a replay is being watched, srv-main.js supplies the replay car's
    // data for the game's engine/surface/landing sounds in place of the player's.
    const AudioEngine = findClass(mods, ["setEngine", "setSurface", "observeContact", "stopVehicle"]);
    for (const name of ["setEngine", "setSurface", "observeContact"]) {
      wrapMethod(AudioEngine, name, null, (_self, args) => {
        if (args[0] == null || typeof srv.audioReplace !== "function") return;
        let replaced;
        try {
          replaced = srv.audioReplace(name, args[0]);
        } catch (err) {
          console.error(TAG, "audio replacement failed", err);
        }
        if (replaced) args[0] = replaced;
      });
    }
    wrapMethod(AssetFactory, "instantiate", null, (self) => {
      assetFactory = self;
    });
    wrapMethod(AssetFactory, "preload", null, (self) => {
      assetFactory = self;
    });
    wrapMethod(SceneManager, "initialize", (self) => {
      activeScene = self;
      resetRaceState();
      cameraLocked = true;
      onRaceBoot(self);
    });
    wrapMethod(SceneManager, "dispose", null, (self) => {
      if (self !== activeScene) return;
      activeScene = null;
      srv.ready = null;
      bootSeq++;
    });
    wrapMethod(SceneManager, "reset", (self) => {
      if (self !== activeScene) return;
      resetRaceState();
      setTimeout(replayHeldKeys, 0);
    });
    // If the race was already set up before these hooks were installed, adopt
    // its scene manager the first time the game uses it.
    const adopt = (self) => {
      if (activeScene) return;
      activeScene = self;
      resetRaceState();
      onRaceBoot(self);
    };
    wrapMethod(SceneManager, "consumeSnapshot", (self, [snap]) => {
      adopt(self);
      onSceneSnapshot(self, snap);
    });
    wrapMethod(SceneManager, "consumeEvents", (self, [events]) => onSceneEvents(self, events));
    wrapMethod(SceneManager, "update", null, (self, [alpha]) => {
      adopt(self);
      if (self === activeScene && Number.isFinite(alpha)) lastAlpha = alpha;
    });
    wrapMethod(SceneManager, "updateHeldCamera", null, (self, [alpha]) => {
      if (self === activeScene && Number.isFinite(alpha)) lastAlpha = alpha;
    });
    wrapMethod(Renderer, "render", null, (_self, [camera]) => {
      if (!camera || !activeScene || !srv.ready) return;
      lastCamera = camera;
      srv.onRender?.({ alpha: lastAlpha, camera });
    });

    // Then everything that needs the game's source text. The names we read out
    // of it can sit in different chunks, so each one is taken from the first
    // chunk whose text matches, and resolved through THAT chunk's own
    // imports/exports. (The car-view group - VD, appearance, definition,
    // colour overrides - always comes from one match, so one chunk.)
    const perModule = [];
    for (const [url, text] of game.texts) perModule.push({ url, links: parseModuleLinks(text), names: deriveNames(text) });
    if (!perModule.length) {
      console.error(TAG, "couldn't read swervle.com's source");
      return;
    }
    const where = (key) => perModule.find((m) => m.names[key]) ?? null;
    const chunkCache = new Map();
    async function resolve(local, home) {
      if (!local || !home) return undefined;
      const exported = home.links.exportsByLocal.get(local);
      if (exported !== undefined) return nsByUrl.get(home.url)?.[exported];
      const imp = home.links.importsByLocal.get(local);
      if (!imp) return undefined;
      const chunkUrl = new URL(imp.spec, home.url).href;
      if (!chunkCache.has(chunkUrl)) chunkCache.set(chunkUrl, import(chunkUrl));
      return (await chunkCache.get(chunkUrl))[imp.name];
    }
    const pick = (key, groupKey = key) => {
      const home = where(groupKey);
      return [home?.names[key] ?? null, home];
    };
    const names = {};
    const homes = {};
    for (const [key, groupKey] of [
      ["RV"], ["VD"], ["appearance", "VD"], ["definition", "VD"], ["colorOverrides", "VD"],
      ["Nameplate"], ["generateTrack"], ["modifiersFor"], ["assetManifest"], ["liveryChunk"],
    ]) {
      const [n, home] = pick(key, groupKey ?? key);
      names[key] = n;
      homes[key] = home;
    }
    const [RV, VD, appearance, definition, colorOverrides, Nameplate, generateTrack, modifiersFor, assetManifest] = await Promise.all(
      ["RV", "VD", "appearance", "definition", "colorOverrides", "Nameplate", "generateTrack", "modifiersFor", "assetManifest"].map(
        (k) => resolve(names[k], homes[k]).catch(() => undefined)
      )
    );
    const missing = Object.entries({ RV, VD, definition })
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length) console.warn(TAG, "some game parts weren't found, ghosts/splits are off:", missing.join(", "));

    // Values that aren't exported anywhere fall back to the exported copies
    // the game uses for other cars (same car, different default palette).
    const exportedObjects = mods.flatMap((m) => Object.values(m)).filter((v) => v && typeof v === "object");
    const fallbackOverrides = exportedObjects.find((v) => {
      const k = Object.keys(v);
      return k.length === 2 && k.includes("Car") && k.includes("Wheel");
    });
    const fallbackAppearance = exportedObjects.find((v) => Array.isArray(v.geometries));

    pieces = {
      RV: RV ?? findClass(mods, ["replayTickCount", "captureFrame", "step"]),
      VD: VD ?? findClass(mods, ["copyInterpolatedChassisQuaternion", "consumeSnapshot", "update"]),
      appearance: appearance ?? fallbackAppearance,
      definition,
      colorOverrides: colorOverrides ?? fallbackOverrides ?? { Car: 0xffffff },
      GhostView: makeGhostViewClass(Nameplate),
      generateTrack,
      modifiersFor,
      liveryChunkUrl: names.liveryChunk && homes.liveryChunk ? new URL(names.liveryChunk, homes.liveryChunk.url).href : null,
      // Used only if the game's own asset factory wasn't seen being used:
      // a separate factory for the same car asset.
      makeAssetFactory:
        AssetFactory && typeof assetManifest === "function" && definition
          ? () => new AssetFactory({ manifest: assetManifest("/").filter((m) => m.contentId === definition.contentId) })
          : null,
    };
    if (activeScene && !srv.ready) onRaceBoot(activeScene);
  }

  // The game's own "practice" (drive on from a point in a replay) lives in a
  // lazily loaded chunk that exports SpectatePracticeV1. It isn't imported
  // anywhere we can see statically, so find it by following the dynamic
  // imports in the chunks we do have, reading (not running) each until one
  // exports it. Cached.
  let practiceModulePromise = null;
  function loadPracticeModule(game) {
    return (practiceModulePromise ??= (async () => {
      const exportsIt = (t) => /export\{[^}]*as SpectatePracticeV1[^}]*\}/.test(t);
      const seen = new Set(game.texts.keys());
      for (const [url, t] of game.texts) if (exportsIt(t)) return import(url);
      let frontier = [...game.texts.entries()];
      for (let depth = 0; depth < 4 && frontier.length; depth++) {
        const urls = new Set();
        for (const [url, t] of frontier) {
          for (const m of t.matchAll(/import\(`(\.\/[^`]+\.js)`\)/g)) {
            const u = new URL(m[1], url).href;
            if (!seen.has(u)) urls.add(u);
          }
        }
        const next = [];
        await Promise.all(
          [...urls].map(async (u) => {
            seen.add(u);
            try {
              next.push([u, await fetch(u).then((r) => r.text())]);
            } catch {}
          })
        );
        for (const [u, t] of next) if (exportsIt(t)) return import(u);
        frontier = next;
      }
      practiceModulePromise = null;
      throw new Error("couldn't find the game's practice module");
    })());
  }

  let pieces = null;
  const trackCache = new Map(); // dailyId/challenge -> Promise<{track, modifiers}>

  // Which race is loaded, from the page path: /daily/<id>, /r/<challenge>, or today.
  function routeManifestUrl() {
    const parts = location.pathname.split("/").filter(Boolean);
    if (parts[0] === "r" && parts[1]) return `/api/v1/challenges/${encodeURIComponent(parts[1])}`;
    if (parts[0] === "daily" && parts[1]) return `/api/v1/daily?date=${encodeURIComponent(parts[1])}`;
    return "/api/v1/daily";
  }

  function loadTrack() {
    const key = routeManifestUrl();
    if (!trackCache.has(key)) {
      trackCache.set(
        key,
        (async () => {
          const res = await fetch(key, { credentials: "include" });
          if (!res.ok) throw new Error(`race manifest: HTTP ${res.status}`);
          const manifest = await res.json();
          const rev = manifest?.track?.revision;
          if (!rev) throw new Error("race manifest has no track revision");
          // The race manifest carries the full track the game itself uses
          // (newer map formats can't be regenerated from a seed at all), so
          // use it directly. Fall back to regenerating from the seed only if
          // the served track lacks what the replay simulator needs.
          let track = manifest.track;
          if (!Array.isArray(track.gates) || !Array.isArray(track.routeLine)) {
            if (!pieces.generateTrack) throw new Error("race manifest has no usable track");
            const generated = pieces.generateTrack({ generatorVersion: rev.generatorVersion, seed: rev.seed });
            if (generated?.revision?.trackDigest !== rev.trackDigest) throw new Error("generated track doesn't match the race");
            track = Object.freeze({
              ...generated,
              revision: Object.freeze({ ...generated.revision, rulesetVersion: rev.rulesetVersion }),
            });
          }
          const modifiers = pieces.modifiersFor
            ? pieces.modifiersFor(manifest.dailyId, rev.rulesetVersion, { previewUnreleasedRules: false })
            : undefined;
          return { track, modifiers, dailyId: manifest.dailyId ?? null };
        })()
      );
      trackCache.get(key).catch(() => trackCache.delete(key));
    }
    return trackCache.get(key);
  }

  let bootSeq = 0;
  async function onRaceBoot(scene) {
    const seq = ++bootSeq;
    srv.ready = null;
    if (!pieces || !pieces.RV || !pieces.VD || !pieces.definition) return;
    let loaded;
    try {
      loaded = await loadTrack();
    } catch (err) {
      console.error(TAG, "couldn't prepare the race for ghosts/splits", err);
      return;
    }
    if (seq !== bootSeq || scene !== activeScene) return; // superseded
    const liveryUrl = pieces.liveryChunkUrl;
    srv.ready = {
      RV: pieces.RV,
      GL: pieces.GhostView,
      VD: pieces.VD,
      appearance: pieces.appearance,
      carDef: pieces.definition.contentId,
      definition: pieces.definition,
      materialColorOverrides: pieces.colorOverrides,
      buildNameplate: ({ displayName }) => (displayName && String(displayName).trim()) || "Racer",
      viewParent: scene.viewParent,
      materialRegistrar: scene.materialRegistrar,
      modifiers: loaded.modifiers,
      track: loaded.track,
      dailyId: loaded.dailyId ?? null,
      get assetFactory() {
        if (!assetFactory && pieces.makeAssetFactory) assetFactory = pieces.makeAssetFactory();
        return assetFactory;
      },
      liveryModuleUrl: liveryUrl,
      loadLiveryModule: () => (liveryUrl ? import(liveryUrl) : Promise.reject(new Error("livery module not found"))),
      get camera() {
        return lastCamera;
      },
    };
    if (!race.gateCount) race.gateCount = loaded.track.gates?.length ?? 0;
    try {
      srv.onRaceBoot?.();
    } catch (err) {
      console.error(TAG, "onRaceBoot failed", err);
    }
  }

  start().catch((err) => console.error(TAG, "startup failed", err));
})();
