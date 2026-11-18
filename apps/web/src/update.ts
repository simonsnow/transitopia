// Reloads the page onto a new deploy of the site (apps/web/README.md#updates).

/** This build's id (vite.config.ts), also in the deployed /version.json; absent in development. */
const BUILD = import.meta.env.VITE_BUILD_ID;

/** How often an open page asks whether a new build is out, while visible (ms). */
const CHECK_EVERY_MS = 10 * 60_000;
/** The least time between two checks, however often the page comes back into view (ms). */
const MIN_CHECK_GAP_MS = 60_000;
/** With a new build out, reload once nobody has touched the page for this long (ms). */
const IDLE_MS = 2 * 60_000;

/** sessionStorage: the build a reload was made for, so a stale cached page can't loop. */
const RELOADED_FOR = "transitopia:update-reloaded-for";
/** sessionStorage: set just before an update reload, read once by the next page load. */
const UPDATE_RELOAD = "transitopia:update-reload";

function session(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * Was this page load an update reload? Read once: what the page asked to resume (`resume` from
 * onUpdateReload's callbacks), or undefined after any other load.
 */
export const resumedAfterUpdate: Record<string, unknown> | undefined = (() => {
  try {
    const s = session();
    const raw = s?.getItem(UPDATE_RELOAD);
    if (raw == null) return undefined;
    s?.removeItem(UPDATE_RELOAD);
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
})();

const beforeReload = new Set<() => Record<string, unknown> | undefined>();

/**
 * Called just before an update reload: return what the new page should resume that the URL doesn't
 * keep (read back from `resumedAfterUpdate`). Returns the unsubscribe.
 */
export function onUpdateReload(
  fn: () => Record<string, unknown> | undefined,
): () => void {
  beforeReload.add(fn);
  return () => beforeReload.delete(fn);
}

/** Reload onto `build`, at most once per build per tab; false when it won't. */
function reload(build: string): boolean {
  const s = session();
  try {
    if (!s || s.getItem(RELOADED_FOR) === build) return false;
    s.setItem(RELOADED_FOR, build);
    const resume: Record<string, unknown> = {};
    for (const fn of beforeReload) Object.assign(resume, fn());
    s.setItem(UPDATE_RELOAD, JSON.stringify(resume));
  } catch {
    // Without sessionStorage there's no loop guard: don't reload.
    return false;
  }
  location.reload();
  return true;
}

/** Admin pages hold forms: they're never reloaded under the user. */
const reloadable = () => !location.pathname.startsWith("/admin");

/** Start checking for new builds (production only). */
export function startUpdateChecks(): void {
  if (!BUILD) return;
  let newer: string | undefined;
  let lastCheck = performance.now();
  let lastInput = performance.now();

  const check = async (): Promise<void> => {
    lastCheck = performance.now();
    try {
      const res = await fetch("/version.json", { cache: "no-store" });
      if (!res.ok) return;
      const { build } = (await res.json()) as { build?: unknown };
      if (typeof build === "string" && build !== BUILD) newer = build;
    } catch {
      // Offline or mid-deploy: try again next time.
    }
  };

  for (const type of ["pointerdown", "keydown", "wheel"])
    addEventListener(type, () => (lastInput = performance.now()), {
      capture: true,
      passive: true,
    });

  // Coming back to the page: check, and reload straight away (before they start using it again).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (performance.now() - lastCheck < MIN_CHECK_GAP_MS && !newer) return;
    void check().then(() => {
      if (newer && reloadable()) reload(newer);
    });
  });

  // Left open (following a vehicle with the screen awake): reload once it's idle.
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    const now = performance.now();
    if (newer) {
      if (now - lastInput >= IDLE_MS && reloadable()) reload(newer);
    } else if (now - lastCheck >= CHECK_EVERY_MS) void check();
  }, 30_000);

  // A lazy chunk of the old build is gone after a deploy: reload onto the new one.
  addEventListener("vite:preloadError", (e) => {
    if (reload(newer ?? `preload:${BUILD}`)) e.preventDefault();
  });
}
