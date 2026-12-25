/**
 * Chromecast (Google Cast CAF sender) support.
 *
 * Uses the Default Media Receiver (CC1AD845), which plays HLS + MP4 and
 * WebVTT text tracks. The receiver can NOT fetch the exact URL the
 * browser plays (verified 2026-12-25, Ramayana via MeowTV/Solara):
 * providers disguise MPEG-TS segments as image/png, image/jpeg or
 * audio/ogg on extensionless fast-proxy URLs. hls.js ignores that; the
 * receiver loads, then drops to a black screen. Cast URLs therefore go
 * through the main proxy in cast mode (see getCastPlaybackUrl): paths
 * end in .m3u8/.ts/.mp4 and the proxy serves video/MP2T. Codecs on the
 * tested sources are receiver-safe (H.264 + AAC-LC); HEVC sources will
 * still fail on pre-Ultra Chromecasts.
 *
 * Limits:
 * - Sender SDK exists only in Chrome/Edge (desktop + Android). iOS
 *   Safari has no Cast sender; the button stays hidden there (AirPlay
 *   is a separate, native iOS path).
 * - Subtitles: only WebVTT tracks are passed to the receiver; SRT
 *   tracks are skipped (CAF default receiver doesn't render SRT), and
 *   OpenSubtitles tracks are not cast (they're fetched as text locally,
 *   no public URL). Subtitle delay does not apply on the receiver.
 * - The receiver fetches through the same proxies, so Render free-tier
 *   spin-down / proxy rate limits affect cast startup the same way.
 */

const CAST_SDK_URL =
  "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
const DEFAULT_RECEIVER_APP_ID = "CC1AD845";

export interface CastMediaRequest {
  /** Publicly reachable proxied stream URL (hls manifest or mp4). */
  url: string;
  contentType: string;
  title: string;
  subtitle?: string;
  posterUrl?: string | null;
  /** Seconds to start at (local playback position). */
  startTime: number;
  /** Optional WebVTT subtitle track (public proxied URL). */
  subtitleTrack?: { url: string; label: string } | null;
}

export type CastState = "unavailable" | "available" | "connecting" | "casting";

type StateListener = (state: CastState) => void;

let sdkPromise: Promise<boolean> | null = null;
let state: CastState = "unavailable";
const listeners = new Set<StateListener>();

function setState(next: CastState) {
  if (state === next) return;
  state = next;
  for (const listener of listeners) listener(state);
}

export function onCastStateChange(listener: StateListener): () => void {
  listeners.add(listener);
  listener(state);
  return () => listeners.delete(listener);
}

function castContext(): any | null {
  const cast = (window as any).cast;
  return cast?.framework?.CastContext?.getInstance?.() ?? null;
}

/**
 * Lazily load the Cast sender SDK. Resolves true only when the Cast
 * framework is actually usable in this browser — callers must not show
 * a cast button otherwise (no fake UI).
 */
export function initCast(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    // The SDK calls this global once loaded; isAvailable=false on
    // browsers/platforms without Cast support.
    (window as any).__onGCastApiAvailable = (isAvailable: boolean) => {
      if (!isAvailable) return done(false);
      try {
        const context = castContext();
        if (!context) return done(false);
        context.setOptions({
          receiverApplicationId: DEFAULT_RECEIVER_APP_ID,
          autoJoinPolicy: (window as any).chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
        });
        context.addEventListener(
          (window as any).cast.framework.CastContextEventType.SESSION_STATE_CHANGED,
          (event: any) => {
            const SessionState = (window as any).cast.framework.SessionState;
            if (
              event.sessionState === SessionState.SESSION_STARTED ||
              event.sessionState === SessionState.SESSION_RESUMED
            ) {
              setState("casting");
            } else if (
              event.sessionState === SessionState.SESSION_STARTING
            ) {
              setState("connecting");
            } else if (
              event.sessionState === SessionState.SESSION_ENDED ||
              event.sessionState === SessionState.SESSION_START_FAILED
            ) {
              setState("available");
            }
          },
        );
        setState("available");
        done(true);
      } catch {
        done(false);
      }
    };

    const script = document.createElement("script");
    script.src = CAST_SDK_URL;
    script.async = true;
    script.onerror = () => done(false);
    document.head.appendChild(script);
    // Don't hang forever on browsers that silently ignore the SDK.
    setTimeout(() => done(false), 8000);
  });

  return sdkPromise;
}

/**
 * Probe the HLS manifest once: segment format (fMP4 vs TS) plus the
 * segment URLs around the start position, so they can be warmed in
 * the proxy cache while the device picker is open. Receiver startup
 * otherwise serialises picker -> manifest (500KB on long titles) ->
 * first segment through the Render proxy (buffered whole, seconds),
 * all on the blue-icon screen. Follows one master->variant hop
 * (lowest variant for the probe; receiver picks its own). Any failure
 * means TS with no warming, the provider norm.
 */
async function probeManifest(
  url: string,
  startTime: number,
): Promise<{ fmp4: boolean; warmUrls: string[] }> {
  try {
    const fetchText = async (u: string) => {
      const res = await fetch(u);
      if (!res.ok) throw new Error(String(res.status));
      return res.text();
    };
    let text = await fetchText(url);
    let base = url;
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const variant = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      if (variant) {
        base = new URL(variant, url).href;
        text = await fetchText(base);
      }
    }
    const fmp4 = /#EXT-X-MAP/.test(text) || /\.(m4s|mp4)(\?|$)/im.test(text);
    // Segments at/after the start position: parse EXTINF durations.
    const warmUrls: string[] = [];
    let elapsed = 0;
    let pendingDuration = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("#EXTINF:")) {
        pendingDuration = parseFloat(line.slice(8)) || 0;
      } else if (line && !line.startsWith("#")) {
        if (elapsed + pendingDuration > startTime && warmUrls.length < 3) {
          warmUrls.push(new URL(line, base).href);
        }
        elapsed += pendingDuration;
        pendingDuration = 0;
        if (warmUrls.length >= 3) break;
      }
    }
    return { fmp4, warmUrls };
  } catch {
    return { fmp4: false, warmUrls: [] };
  }
}

/** Open the device picker and load media on the chosen receiver. */
export async function castMedia(request: CastMediaRequest): Promise<void> {
  const context = castContext();
  const chromeCast = (window as any).chrome?.cast;
  if (!context || !chromeCast) throw new Error("Cast is not available in this browser.");

  setState("connecting");
  // Probe + warm the proxy cache while the picker is open, so the
  // receiver's manifest/segment fetches hit cache instead of paying
  // Render + upstream latency on the blue-icon screen.
  const probePromise = /mpegurl/i.test(request.contentType)
    ? probeManifest(request.url, Math.max(0, request.startTime || 0)).then(
        (probe) => {
          for (const warmUrl of probe.warmUrls) {
            void fetch(warmUrl).then((r) => r.arrayBuffer()).catch(() => {});
          }
          return probe;
        },
      )
    : null;
  try {
    await context.requestSession();
    const session = context.getCurrentSession();
    if (!session) throw new Error("No Cast session was started.");

    const mediaInfo = new chromeCast.media.MediaInfo(request.url, request.contentType);
    mediaInfo.streamType = chromeCast.media.StreamType.BUFFERED;
    if (/mpegurl/i.test(request.contentType)) {
      // Without an explicit segment format the receiver guesses, and
      // TS-segment HLS (every current provider) stalls on a black
      // screen. Probe the manifest: fMP4 only when it says so.
      const fmp4 = (await probePromise)?.fmp4 ?? false;
      mediaInfo.hlsSegmentFormat = fmp4
        ? chromeCast.media.HlsSegmentFormat.FMP4
        : chromeCast.media.HlsSegmentFormat.TS;
      mediaInfo.hlsVideoSegmentFormat = fmp4
        ? chromeCast.media.HlsVideoSegmentFormat.FMP4
        : chromeCast.media.HlsVideoSegmentFormat.MPEG2_TS;
    }

    const metadata = new chromeCast.media.MovieMediaMetadata();
    metadata.title = request.title;
    if (request.subtitle) metadata.subtitle = request.subtitle;
    if (request.posterUrl) {
      metadata.images = [new chromeCast.Image(request.posterUrl)];
    }
    mediaInfo.metadata = metadata;

    if (request.subtitleTrack) {
      const track = new chromeCast.media.Track(1, chromeCast.media.TrackType.TEXT);
      track.trackContentId = request.subtitleTrack.url;
      track.trackContentType = "text/vtt";
      track.subtype = chromeCast.media.TextTrackType.SUBTITLES;
      track.name = request.subtitleTrack.label;
      mediaInfo.tracks = [track];
    }

    const loadRequest = new chromeCast.media.LoadRequest(mediaInfo);
    loadRequest.autoplay = true;
    loadRequest.currentTime = Math.max(0, request.startTime || 0);
    if (request.subtitleTrack) loadRequest.activeTrackIds = [1];

    await session.loadMedia(loadRequest);
    setState("casting");
  } catch (error) {
    if (state === "connecting") setState("available");
    throw error;
  }
}

/** Current receiver playback position in seconds, or null if not casting. */
export function castCurrentTime(): number | null {
  const session = castContext()?.getCurrentSession?.();
  const media = session?.getMediaSession?.();
  if (!media) return null;
  try {
    const time = media.getEstimatedTime();
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

export function castPlay(): void {
  const media = castContext()?.getCurrentSession?.()?.getMediaSession?.();
  media?.play?.(new (window as any).chrome.cast.media.PlayRequest());
}

export function castPause(): void {
  const media = castContext()?.getCurrentSession?.()?.getMediaSession?.();
  media?.pause?.(new (window as any).chrome.cast.media.PauseRequest());
}

export function castSeek(seconds: number): void {
  const media = castContext()?.getCurrentSession?.()?.getMediaSession?.();
  if (!media) return;
  const request = new (window as any).chrome.cast.media.SeekRequest();
  request.currentTime = Math.max(0, seconds);
  media.seek(request);
}

/** Stop casting; returns the receiver position so local playback can resume there. */
export function stopCasting(): number | null {
  const position = castCurrentTime();
  const context = castContext();
  try {
    context?.endCurrentSession?.(true);
  } catch {}
  setState("available");
  return position;
}
