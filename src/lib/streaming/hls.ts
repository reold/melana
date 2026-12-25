import Hls from "hls.js";
import {
  extractUpstreamUrl,
  isProxiedStreamUrl,
  proxiedManifestUrl,
} from "./client";

export interface HlsQuality {
  /** hls.js level index */
  id: number;
  label: string;
  height: number;
  bitrate: number;
}

export type HlsQualitySelection = "auto" | number;

export interface HlsAttachOptions {
  /**
   * "lowest" starts pinned to the lowest advertised rendition (hls.js
   * path; avoids an ABR up-switch while the proxy path warms up).
   * Native playback always starts on "auto" — the browser's own ABR
   * is good there — and reports that via onQualityChange.
   */
  initialQuality?: HlsQualitySelection | "lowest";
  onQualitiesChange?: (qualities: HlsQuality[]) => void;
  onQualityChange?: (quality: HlsQualitySelection) => void;
  onFatalError?: (message: string) => void;
}

export interface HlsAttachment {
  destroy(): void;
  setQuality(quality: HlsQualitySelection): void;
}

/**
 * Human quality label. Letterboxed renditions report heights like
 * 266/534/800 for what viewers know as 360p/720p/1080p, so classify
 * by width when it is known.
 */
function qualityLabelFor(width: number, height: number, index: number): string {
  if (width >= 3840 || height >= 2160) return "4K";
  if (width >= 2560) return "1440p";
  if (width >= 1920) return "1080p";
  if (width >= 1280) return "720p";
  if (width >= 854) return "480p";
  if (width >= 640) return "360p";
  if (height > 0) return `${height}p`;
  return `Quality ${index + 1}`;
}

function qualityLabel(level: any, index: number): string {
  return qualityLabelFor(
    Number.isFinite(level?.width) ? level.width : 0,
    Number.isFinite(level?.height) ? level.height : 0,
    index,
  );
}

/** Drop duplicate-height renditions (e.g. two 4K variants), keeping the highest bitrate. */
function dedupeQualities(qualities: HlsQuality[]): HlsQuality[] {
  const byLabel = new Map<string, HlsQuality>();
  for (const quality of qualities) {
    const existing = byLabel.get(quality.label);
    if (!existing || quality.bitrate > existing.bitrate) {
      byLabel.set(quality.label, quality);
    }
  }
  return [...byLabel.values()];
}

export interface MasterVariant {
  /** Playlist URI exactly as written in the master manifest. */
  uri: string;
  height: number;
  width: number;
  bandwidth: number;
}

/**
 * Parse the variant list out of a master playlist. Native HLS (iOS)
 * exposes no level API, so this is how the quality picker learns the
 * renditions there; selecting one loads that variant playlist directly.
 * Returns [] for media playlists (single rendition, nothing to pick).
 */
export function parseMasterVariants(manifestText: string): MasterVariant[] {
  const lines = manifestText.split(/\r?\n/);
  const variants: MasterVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = line.slice("#EXT-X-STREAM-INF:".length);
    const resolution = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bandwidth = attrs.match(/BANDWIDTH=(\d+)/i);
    // The variant URI is the next non-empty, non-tag line.
    let uri = "";
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (!next.startsWith("#")) uri = next;
      break;
    }
    if (!uri) continue;
    variants.push({
      uri,
      width: resolution ? Number(resolution[1]) : 0,
      height: resolution ? Number(resolution[2]) : 0,
      bandwidth: bandwidth ? Number(bandwidth[1]) : 0,
    });
  }
  return variants;
}

function variantQualities(variants: MasterVariant[]): HlsQuality[] {
  return variants.map((variant, id) => ({
    id,
    label:
      variant.width > 0 || variant.height > 0
        ? qualityLabelFor(variant.width, variant.height, id)
        : variant.bandwidth > 0
          ? `${Math.round(variant.bandwidth / 1000)} kbps`
          : `Quality ${id + 1}`,
    height: variant.height,
    bitrate: variant.bandwidth,
  }));
}

/**
 * Attach a unified `/sources` HLS playlist to a `<video>` element with
 * cross-browser support. The per-stream `origin` is forwarded to the
 * manifest proxy so the upstream receives the correct Referer/Origin header.
 *
 * For mp4 streams hls.js is NOT needed – the browser plays the file
 * natively via `video.src = fastProxiedUrl(url, origin)`. This helper
 * should only be called for `type === "hls"` streams (see watch page).
 *
 * Playback intentionally begins on the lowest level rather than immediately
 * using hls.js ABR. Slow proxy starts otherwise cause competing rendition
 * requests and browser-aborted fragments. Users can opt into Auto from the
 * quality control once playback is stable.
 */
export function attachHls(
  video: HTMLVideoElement,
  playlistUrl: string,
  origin: string | null | undefined,
  options: HlsAttachOptions = {},
): HlsAttachment | null {
  let upstreamForProxy: string;
  if (isProxiedStreamUrl(playlistUrl)) {
    upstreamForProxy = extractUpstreamUrl(playlistUrl) || playlistUrl;
  } else {
    upstreamForProxy = playlistUrl;
  }
  // Backward compat: if origin is passed as boolean (legacy noReferrer),
  // coerce to appropriate string handling – string will be used, true => no
  // origin, false => VIDCORE_ORIGIN via buildProxyUrl overload.
  const originParam =
    typeof origin === "string" ? origin : (origin as unknown as boolean);
  const sourceUrl = proxiedManifestUrl(
    upstreamForProxy,
    originParam as string,
  );

  // iOS Safari 17+ exposes ManagedMediaSource, so Hls.isSupported() is
  // true and hls.js takes the MSE path — which fails to decode these
  // single-variant TS playlists on iPhone (fatal MEDIA_ERROR, verified
  // 2026-12-23, iPhone 15 / iOS 27: "cannot decode the selected stream
  // format" on MeowTV H.264+AAC TS). Native HLS decodes them fine.
  // Prefer native HLS on Apple touch devices whenever available.
  const isAppleTouch =
    typeof navigator !== "undefined" &&
    (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  const canNativeHls = !!video.canPlayType("application/vnd.apple.mpegurl");

  if (canNativeHls && (isAppleTouch || !Hls.isSupported())) {
    // Native HLS gives no manifest timeout control: a dead playlist
    // usually errors fast, but a hung one (e.g. a redirect loop behind
    // the proxy) can sit silent forever. Watchdog: if nothing is
    // playable shortly after load, fail over to the next option.
    // 15s leaves room for a cold proxy start.
    let settled = false;
    let watchdog: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      fail("This option didn't load. Try another playback option.");
    }, 15_000);
    const clearWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = null;
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      options.onFatalError?.(message);
    };
    const onError = () =>
      fail("This option can't play in your browser. Try another playback option.");
    const onReady = () => clearWatchdog();
    video.addEventListener("error", onError);
    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("canplay", onReady);
    video.src = sourceUrl;
    video.load();

    // Quality picker on native playback: fetch the (proxied) master
    // manifest once and list its variants. Best-effort — if the fetch
    // fails or the playlist is a single rendition, the picker simply
    // stays on Auto. Playback itself never waits on this.
    let variants: MasterVariant[] = [];
    let nativeQuality: HlsQualitySelection = "auto";
    options.onQualityChange?.("auto");
    const variantController = new AbortController();
    void fetch(sourceUrl, { signal: variantController.signal })
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
      .then((text) => {
        if (settled) return;
        variants = parseMasterVariants(text);
        if (variants.length > 1) {
          options.onQualitiesChange?.(dedupeQualities(variantQualities(variants)));
        }
      })
      .catch(() => {});

    const loadPreservingPosition = (url: string) => {
      const position = video.currentTime;
      const wasPlaying = !video.paused && !video.ended;
      const restore = () => {
        video.removeEventListener("loadedmetadata", restore);
        if (position > 0 && Number.isFinite(video.duration)) {
          try {
            video.currentTime = Math.min(position, Math.max(0, video.duration - 0.5));
          } catch {}
        }
        if (wasPlaying) void video.play().catch(() => {});
      };
      video.addEventListener("loadedmetadata", restore);
      video.src = url;
      video.load();
    };

    return {
      setQuality(quality) {
        if (quality === nativeQuality) return;
        if (quality === "auto") {
          nativeQuality = "auto";
          options.onQualityChange?.("auto");
          loadPreservingPosition(sourceUrl);
          return;
        }
        const variant = variants[quality];
        if (!variant) return;
        nativeQuality = quality;
        options.onQualityChange?.(quality);
        // Resolve the variant against the upstream master, then send
        // it back through the manifest proxy so its segments get the
        // same rewriting as master playback.
        const upstreamVariant = isProxiedStreamUrl(variant.uri)
          ? extractUpstreamUrl(variant.uri) || variant.uri
          : new URL(variant.uri, upstreamForProxy).href;
        loadPreservingPosition(
          proxiedManifestUrl(upstreamVariant, originParam as string),
        );
      },
      destroy() {
        settled = true;
        variantController.abort();
        clearWatchdog();
        video.removeEventListener("error", onError);
        video.removeEventListener("loadedmetadata", onReady);
        video.removeEventListener("canplay", onReady);
        video.removeAttribute("src");
        video.load();
      },
    };
  }
  if (!Hls.isSupported()) return null;

  // Fast failover (2026-12-24): dead first options (404 manifest,
  // redirect loops) used to burn hls.js manifest retries + timeouts
  // and then our own startLoad retries before advancing. Manifest and
  // level playlists now get exactly one attempt with a short timeout;
  // the error handler below advances immediately. Fragment loads keep
  // a couple of quick retries — a single dropped segment mid-playback
  // should not throw away a working option. No preflight fetch: it
  // would double manifest traffic through the proxy for the same
  // signal the loader error already gives us.
  const noRetry = { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 };
  const hls = new Hls({
    startLevel: 0,
    startPosition: 0,
    startFragPrefetch: true,
    // Auto after a manual lowest pin otherwise inherits the 500kbps
    // default estimate and stays at the bottom rendition.
    abrEwmaDefaultEstimate: 4_000_000,
    maxBufferLength: 12,
    maxMaxBufferLength: 120,
    highBufferWatchdogPeriod: 1.5,
    debug: false,
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 8_000,
        maxLoadTimeMs: 12_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      },
    },
    playlistLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 8_000,
        maxLoadTimeMs: 12_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      },
    },
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 10_000,
        maxLoadTimeMs: 20_000,
        timeoutRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1_500 },
        errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2_000 },
      },
    },
    keyLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 8_000,
        maxLoadTimeMs: 12_000,
        timeoutRetry: noRetry,
        errorRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1_500 },
      },
    },
  });

  let selectedQuality: HlsQualitySelection =
    options.initialQuality === "lowest" || options.initialQuality === undefined
      ? 0
      : options.initialQuality;
  let networkRecoveryAttempts = 0;
  let mediaRecoveryAttempts = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  // True once media is actually flowing. Before that, load errors mean
  // this option is dead and we advance at once; after that, transient
  // drops get the recovery attempts below instead.
  let started = false;
  let fatalFired = false;
  const fireFatal = (message: string) => {
    if (fatalFired || destroyed) return;
    fatalFired = true;
    if (recoveryTimer) clearTimeout(recoveryTimer);
    recoveryTimer = null;
    try {
      hls.stopLoad();
    } catch {}
    options.onFatalError?.(message);
  };

  const setQuality = (quality: HlsQualitySelection) => {
    selectedQuality = quality;
    if (quality === "auto") {
      // -1 hands level choice back to hls.js ABR.
      hls.currentLevel = -1;
      hls.nextLevel = -1;
      hls.loadLevel = -1;
    } else if (hls.levels.length > quality) {
      if (started) {
        // Smooth switch at the next fragment. currentLevel flushes
        // the buffer and re-downloads the current segment through
        // the slow proxy — with 10-18s segments that stalls for
        // tens of seconds and reads as "quality change broken".
        hls.nextLevel = quality;
        hls.loadLevel = quality;
      } else {
        hls.currentLevel = quality;
        hls.nextLevel = quality;
        hls.loadLevel = quality;
      }
    }
    options.onQualityChange?.(selectedQuality);
  };

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    const qualities = hls.levels.map((level: any, id: number) => ({
      id,
      label: qualityLabel(level, id),
      height: Number.isFinite(level.height) ? level.height : 0,
      bitrate: Number.isFinite(level.bitrate) ? level.bitrate : 0,
    }));
    options.onQualitiesChange?.(dedupeQualities(qualities));

    // "lowest" (or a stale index after changing servers) resolves to
    // the lowest-height rendition — level order is not guaranteed
    // ascending — instead of creating competing level loads.
    if (options.initialQuality === "lowest" || options.initialQuality === undefined) {
      let lowest = 0;
      hls.levels.forEach((level: any, id: number) => {
        const height = Number.isFinite(level.height) && level.height > 0 ? level.height : Infinity;
        const best = hls.levels[lowest] as any;
        const bestHeight =
          Number.isFinite(best?.height) && best.height > 0 ? best.height : Infinity;
        if (height < bestHeight) lowest = id;
      });
      selectedQuality = lowest;
    } else if (typeof selectedQuality === "number" && !hls.levels[selectedQuality]) {
      selectedQuality = 0;
    }
    setQuality(selectedQuality);
  });

  hls.on(Hls.Events.LEVEL_SWITCHED, (_event: unknown, data: any) => {
    // Keep the UI truthful when Auto is enabled.
    if (selectedQuality === "auto" && typeof data?.level === "number") {
      options.onQualityChange?.("auto");
    }
  });

  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    started = true;
  });
  const markStarted = () => {
    started = true;
  };
  video.addEventListener("canplay", markStarted);

  hls.on(Hls.Events.ERROR, (_event: unknown, data: any) => {
    if (destroyed || fatalFired) return;
    const details: string = data?.details ?? "";

    // Manifest / level playlist failures before playback starts: this
    // option is dead (404, redirect loop, unparseable). Advance now —
    // no retries, fatal flag or not. Once playing, a level error can
    // be a single bad rendition, so it falls through to recovery.
    const playlistFailure =
      details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
      details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
      details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR ||
      details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR ||
      details === Hls.ErrorDetails.LEVEL_LOAD_ERROR ||
      details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT ||
      details === Hls.ErrorDetails.LEVEL_PARSING_ERROR ||
      details === Hls.ErrorDetails.LEVEL_EMPTY_ERROR ||
      details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR ||
      details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT;
    if (playlistFailure && !started) {
      fireFatal("This option didn't load. Try another playback option.");
      return;
    }
    if (!data.fatal || recoveryTimer) return;

    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      // Fatal network error before anything played (e.g. first segment
      // 404 after its quick retries): advance immediately rather than
      // restarting the load against a dead option.
      if (!started) {
        fireFatal("This option didn't load. Try another playback option.");
        return;
      }
      // Mid-playback drop: bounded startLoad recovery. Do not call
      // startLoad repeatedly in the error callback — it creates a
      // request storm against the edge proxy when a fragment stalls.
      if (networkRecoveryAttempts >= 2) {
        fireFatal("Playback kept dropping. Check your connection and try again.");
        return;
      }
      const delay = networkRecoveryAttempts === 0 ? 500 : 1_500;
      networkRecoveryAttempts += 1;
      hls.stopLoad();
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        if (!destroyed && !fatalFired) hls.startLoad();
      }, delay);
      return;
    }

    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      if (mediaRecoveryAttempts >= 1) {
        fireFatal("This option can't play in your browser. Try another playback option.");
        return;
      }
      mediaRecoveryAttempts += 1;
      hls.recoverMediaError();
      return;
    }

    fireFatal("This video couldn't be loaded. Try another playback option.");
  });

  // Keep the previous playback behaviour: begin when the browser has enough
  // media, but never force playback again after a user pause.
  let shouldAutoPlay = true;
  const tryPlay = () => {
    if (!shouldAutoPlay || !video.paused) return;
    void video.play().catch(() => {});
  };
  const stopAutoPlay = () => {
    shouldAutoPlay = false;
  };
  hls.on(Hls.Events.MANIFEST_PARSED, tryPlay);
  hls.on(Hls.Events.LEVEL_LOADED, tryPlay);
  const onCanPlay = () => tryPlay();
  video.addEventListener("canplay", onCanPlay, { once: true });
  video.addEventListener("canplaythrough", onCanPlay, { once: true });
  video.addEventListener("play", stopAutoPlay, { once: true });
  video.addEventListener("pause", stopAutoPlay, { once: true });

  hls.attachMedia(video);
  hls.loadSource(sourceUrl);
  hls.startLoad(0);

  return {
    setQuality,
    destroy() {
      destroyed = true;
      video.removeEventListener("canplay", markStarted);
      if (recoveryTimer) clearTimeout(recoveryTimer);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("canplaythrough", onCanPlay);
      video.removeEventListener("play", stopAutoPlay);
      video.removeEventListener("pause", stopAutoPlay);
      hls.destroy();
    },
  };
}
