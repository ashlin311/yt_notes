/**
 * content.js — Executed in MAIN world via chrome.scripting.executeScript.
 * Reads ytInitialPlayerResponse from page context, picks best caption track,
 * fetches & parses the caption XML, returns transcript text + segments.
 *
 * Returns: { transcript: string, segments: [{start, text}] }
 *       or { error: "no_transcript" | "fetch_failed" | "parse_failed", message: string }
 */
(async function extractTranscript() {
  // 1. Read page-context variable
  const playerResponse = window.ytInitialPlayerResponse;
  if (!playerResponse) {
    return { error: "no_transcript", message: "ytInitialPlayerResponse not found on this page." };
  }

  // 2. Locate caption tracks
  const captions = playerResponse?.captions?.playerCaptionsTracklistRenderer;
  if (!captions || !Array.isArray(captions.captionTracks) || captions.captionTracks.length === 0) {
    return { error: "no_transcript", message: "No caption tracks available for this video." };
  }

  // 3. Pick best track: prefer English, fall back to first
  const tracks = captions.captionTracks;
  const preferred = tracks.find(t => t.languageCode === "en") || tracks[0];

  if (!preferred?.baseUrl) {
    return { error: "no_transcript", message: "Caption track URL is missing." };
  }

  // 4. Fetch caption data (XML format from YouTube's timedtext endpoint)
  let xmlText;
  try {
    const res = await fetch(preferred.baseUrl);
    if (!res.ok) {
      return { error: "fetch_failed", message: `Fetch failed: HTTP ${res.status}` };
    }
    xmlText = await res.text();
  } catch (err) {
    return { error: "fetch_failed", message: `Network error fetching captions: ${err.message}` };
  }

  // 5. Parse XML: <text start="..." dur="...">...</text>
  let segments;
  try {
    segments = parseTimedText(xmlText);
  } catch (err) {
    return { error: "parse_failed", message: `Failed to parse caption XML: ${err.message}` };
  }

  if (!segments || segments.length === 0) {
    return { error: "no_transcript", message: "Caption file was empty." };
  }

  // 6. Build plain-text transcript with timestamp markers
  const transcript = segments
    .map(s => `[${formatTime(s.start)}] ${s.text}`)
    .join("\n");

  return { transcript, segments, language: preferred.languageCode };
})();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseTimedText(xmlString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, "text/xml");

  const textNodes = doc.querySelectorAll("text");
  if (!textNodes.length) return [];

  const segments = [];
  textNodes.forEach(node => {
    const start = parseFloat(node.getAttribute("start") || "0");
    // Decode HTML entities and strip tags
    const raw = node.textContent;
    const text = decodeHTMLEntities(raw).trim();
    if (text) {
      segments.push({ start, text });
    }
  });

  return segments;
}

function decodeHTMLEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
