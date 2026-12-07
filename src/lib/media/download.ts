import type { Message } from "@/types";
import { loadMediaBlob, MediaResponseError } from "./blob-cache";
import { mediaFilename } from "./filename";
import { isEmbeddedApp } from "@/lib/mobile-app";

/**
 * Save a chat attachment to the agent's machine.
 *
 * The obvious `<a href={media_url} download>` doesn't work for either kind
 * of media we have: browsers ignore `download` on a cross-origin href (so
 * a `chat-media` bucket URL would just navigate), and inbound media lives
 * behind an auth-gated proxy with no filename in its path. Fetching the
 * bytes ourselves solves both — we get a real `Blob` (already cached by
 * `loadMediaBlob` if the thumbnail or lightbox pulled it) and full control
 * over the filename.
 *
 * Throws so the caller can toast; the only silent path is the new-tab
 * fallback below.
 */
export async function downloadMediaMessage(message: Message): Promise<void> {
  const url = message.media_url;
  if (!url) throw new Error("This message has no attachment.");

  // The Android wrapper's WebView ignores blob: downloads entirely.
  if (isEmbeddedApp()) return openMediaInExternalBrowser(message);

  let blob: Blob;
  try {
    blob = await loadMediaBlob(url);
  } catch (error) {
    // A refused *response* is a real failure — inbound media Meta has
    // expired 401s here, and quietly opening a tab onto that error would
    // hide it. Let the caller toast instead.
    if (error instanceof MediaResponseError) throw error;
    // A fetch that never completed is the other case: a bucket with a
    // stricter CORS policy than ours can block the XHR while the browser
    // is still perfectly able to navigate to the object. Handing the URL
    // to a new tab gets the agent to the file, visibly.
    if (openInNewTab(url)) return;
    throw error;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    clickAnchor({
      href: objectUrl,
      download: mediaFilename(message, blob.type),
    });
  } finally {
    // Revoking in the same tick can cancel the download in Safari; a beat
    // later the browser has taken its own reference to the bytes.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

function openInNewTab(url: string): boolean {
  if (typeof document === "undefined") return false;
  clickAnchor({ href: url, target: "_blank" });
  return true;
}

/**
 * Programmatic anchor click. An anchor is used rather than `window.open`
 * because it isn't subject to the popup blocker, and because `download`
 * only exists on anchors.
 */
function clickAnchor(attrs: {
  href: string;
  download?: string;
  target?: string;
}): void {
  const a = document.createElement("a");
  a.href = attrs.href;
  if (attrs.download) a.download = attrs.download;
  if (attrs.target) {
    a.target = attrs.target;
    a.rel = "noopener noreferrer";
  }
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ------------------------------------------------------------
// Android app (Capacitor wrapper)
// ------------------------------------------------------------

/** The slice of @capacitor/browser the APK registers that we use. */
interface CapacitorBrowserPlugin {
  open(options: { url: string }): Promise<void>;
}

type CapacitorWindow = Window & {
  Capacitor?: { Plugins?: { Browser?: CapacitorBrowserPlugin } };
};

/**
 * Open a chat attachment outside the app's WebView, which has no
 * DownloadListener (blob: downloads and target=_blank links do nothing
 * there). The Chrome Custom Tab the Browser plugin opens doesn't share
 * the WebView's session, so the server first issues a temporary
 * (~10 min) link that works without one.
 *
 * Throws so the caller can toast.
 */
export async function openMediaInExternalBrowser(
  message: Message,
): Promise<void> {
  const res = await fetch("/api/whatsapp/media/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messageId: message.id }),
  });
  if (!res.ok) throw new Error(`Media link failed (${res.status})`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !url) throw new Error("Media link missing.");

  const browser = (window as CapacitorWindow).Capacitor?.Plugins?.Browser;
  if (browser) {
    await browser.open({ url });
    return;
  }
  // Older APK without the plugin: let the system pick a browser.
  if (!window.open(url, "_system")) throw new Error("Could not open link.");
}
