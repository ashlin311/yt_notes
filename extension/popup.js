/**
 * popup.js — Controls the extension popup UI.
 * Injects content.js into MAIN world to extract transcript,
 * then messages background.js to call Groq and get notes.
 */

"use strict";

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const generateBtn  = document.getElementById("generate-btn");
const copyBtn      = document.getElementById("copy-btn");
const downloadBtn  = document.getElementById("download-btn");
const loading      = document.getElementById("loading");
const loadingText  = document.getElementById("loading-text");
const loadingSteps = document.getElementById("loading-steps");
const errorBox     = document.getElementById("error-box");
const errorText    = document.getElementById("error-text");
const notesContainer = document.getElementById("notes-container");
const notesOutput  = document.getElementById("notes-output");
const notYt        = document.getElementById("not-yt");
const actionBar    = document.getElementById("action-bar");
const videoInfo    = document.getElementById("video-info");
const videoTitle   = document.getElementById("video-title");
const optionsBtn   = document.getElementById("options-btn");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let currentNotes = "";
let currentTabId = null;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const isYouTubeWatch = tab?.url?.includes("youtube.com/watch");

  if (!isYouTubeWatch) {
    notYt.classList.add("visible");
    return;
  }

  // Show action bar + video info
  currentTabId = tab.id;
  actionBar.style.display = "flex";
  videoInfo.classList.add("visible");
  videoTitle.textContent = tab.title?.replace(" - YouTube", "").trim() || "YouTube Video";

  generateBtn.addEventListener("click", onGenerateClick);
  copyBtn.addEventListener("click", onCopyClick);
  downloadBtn.addEventListener("click", onDownloadClick);
});

// ---------------------------------------------------------------------------
// Generate handler
// ---------------------------------------------------------------------------
async function onGenerateClick() {
  resetUI();
  setLoading(true, "Extracting transcript…");

  // Step 1: Inject into MAIN world to read ytInitialPlayerResponse
  let transcriptResult;
  try {
    const [injectionResult] = await chrome.scripting.executeScript({
      target: { tabId: currentTabId },
      world: "MAIN",
      func: contentScriptFunc
    });
    transcriptResult = injectionResult?.result;
  } catch (err) {
    showError(`Could not access page content. Try refreshing the YouTube page.<br/><small>${err.message}</small>`);
    return;
  }

  // Step 2: Validate transcript result
  if (!transcriptResult) {
    showError("Failed to read page data. Please refresh the YouTube page and try again.");
    return;
  }

  if (transcriptResult.error) {
    showError(friendlyTranscriptError(transcriptResult));
    return;
  }

  // Step 3: Send transcript to background for Groq processing
  // Wake the service worker first to avoid "channel closed" on cold start
  setLoading(true, "Generating notes with AI…", "This may take 10–30 seconds for longer videos.");

  let notesResult;
  try {
    // Ping to ensure service worker is alive before sending the heavy message
    await chrome.runtime.sendMessage({ action: "ping" }).catch(() => {});
    notesResult = await chrome.runtime.sendMessage({
      action: "generateNotes",
      transcript: transcriptResult.transcript
    });
  } catch (err) {
    // If the service worker was terminated mid-flight, give a clear message
    const isChannelError = err.message?.includes("message channel closed") ||
                           err.message?.includes("receiving end does not exist");
    if (isChannelError) {
      showError("The extension was reloaded mid-request. Please try again.");
    } else {
      showError(`Extension error: ${err.message}`);
    }
    return;
  }

  setLoading(false);

  if (notesResult?.error) {
    showError(friendlyGroqError(notesResult));
    return;
  }

  if (!notesResult?.notes) {
    showError("Received an empty response from the AI. Please try again.");
    return;
  }

  // Step 4: Render notes
  currentNotes = notesResult.notes;
  renderNotes(currentNotes);
}

// ---------------------------------------------------------------------------
// Content script function (serialised and injected into MAIN world)
// Must be entirely self-contained — no references to outer scope.
// ---------------------------------------------------------------------------
function contentScriptFunc() {
  function decodeHTMLEntities(str) {
    return str
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(parseInt(c, 10)));
  }

  function formatTime(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function parseTimedText(xmlString) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlString, "text/xml");
    const textNodes = doc.querySelectorAll("text");
    const segments = [];
    textNodes.forEach(node => {
      const start = parseFloat(node.getAttribute("start") || "0");
      const text = decodeHTMLEntities(node.textContent).trim();
      if (text) segments.push({ start, text });
    });
    return segments;
  }

  return (async function () {
    // Guard against SPA navigation staleness: compare videoId in URL vs playerResponse
    const urlVideoId = new URLSearchParams(location.search).get("v");
    let playerResponse = window.ytInitialPlayerResponse;

    // If playerResponse videoId doesn't match the current URL, YouTube's SPA router
    // hasn't refreshed it yet. Poll briefly for the updated value.
    if (urlVideoId && playerResponse?.videoDetails?.videoId !== urlVideoId) {
      playerResponse = await new Promise(resolve => {
        const maxWait = 5000; // ms
        const interval = 200;
        let elapsed = 0;
        const timer = setInterval(() => {
          elapsed += interval;
          const fresh = window.ytInitialPlayerResponse;
          if (fresh?.videoDetails?.videoId === urlVideoId || elapsed >= maxWait) {
            clearInterval(timer);
            resolve(fresh);
          }
        }, interval);
      });
    }

    if (!playerResponse) {
      return { error: "no_transcript", message: "ytInitialPlayerResponse not found. Try refreshing the page." };
    }

    const captions = playerResponse?.captions?.playerCaptionsTracklistRenderer;
    if (!captions || !Array.isArray(captions.captionTracks) || captions.captionTracks.length === 0) {
      return { error: "no_transcript", message: "No caption tracks found for this video." };
    }

    const tracks = captions.captionTracks;
    const preferred = tracks.find(t => t.languageCode === "en") || tracks[0];

    if (!preferred?.baseUrl) {
      return { error: "no_transcript", message: "Caption URL is missing." };
    }

    let xmlText;
    try {
      const res = await fetch(preferred.baseUrl);
      if (!res.ok) return { error: "fetch_failed", message: `HTTP ${res.status}` };
      xmlText = await res.text();
    } catch (e) {
      return { error: "fetch_failed", message: e.message };
    }

    const segments = parseTimedText(xmlText);
    if (!segments.length) {
      return { error: "no_transcript", message: "Caption file appears to be empty." };
    }

    const transcript = segments.map(s => `[${formatTime(s.start)}] ${s.text}`).join("\n");
    return { transcript, language: preferred.languageCode };
  })();
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------
function renderNotes(markdown) {
  notesOutput.innerHTML = marked.parse(markdown);
  notesContainer.classList.add("visible");
  copyBtn.classList.add("visible");
  downloadBtn.classList.add("visible");
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------
async function onCopyClick() {
  if (!currentNotes) return;
  try {
    await navigator.clipboard.writeText(currentNotes);
    copyBtn.textContent = "✅";
    copyBtn.classList.add("copied");
    setTimeout(() => {
      copyBtn.textContent = "📋";
      copyBtn.classList.remove("copied");
    }, 1500);
  } catch (e) {
    showError("Clipboard access denied.");
  }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------
function onDownloadClick() {
  if (!currentNotes) return;
  const blob = new Blob([currentNotes], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `yt-notes-${Date.now()}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function setLoading(show, text = "", steps = "") {
  generateBtn.disabled = show;
  if (show) {
    loading.classList.add("visible");
    loadingText.textContent = text;
    loadingSteps.textContent = steps;
  } else {
    loading.classList.remove("visible");
  }
}

function showError(htmlMessage) {
  setLoading(false);
  errorText.innerHTML = htmlMessage;
  errorBox.classList.add("visible");
  generateBtn.disabled = false;
}

function resetUI() {
  errorBox.classList.remove("visible");
  notesContainer.classList.remove("visible");
  copyBtn.classList.remove("visible");
  downloadBtn.classList.remove("visible");
  currentNotes = "";
  notesOutput.innerHTML = "";
}

function friendlyTranscriptError({ error, message }) {
  switch (error) {
    case "no_transcript":
      return "This video has no captions available. Try a video with auto-generated or manually-added subtitles.";
    case "fetch_failed":
      return `Could not download the caption file. ${message}`;
    case "parse_failed":
      return `Could not read caption data. ${message}`;
    default:
      return message || "Unknown error extracting transcript.";
  }
}

function friendlyGroqError({ error, message }) {
  switch (error) {
    case "missing_key":
      return `No Groq API key set. <a id="open-options">Open Options →</a> to add your key.`;
    case "invalid_key":
      return `Invalid Groq API key. <a id="open-options">Open Options →</a> to update it.`;
    case "rate_limit":
      return "Groq rate limit reached. Please wait a moment and try again.";
    case "network_error":
      return "Network error — check your internet connection and try again.";
    case "api_error":
      return `Groq API error: ${message}`;
    default:
      return message || "An unexpected error occurred. Please try again.";
  }
}

// Delegate "open options" link clicks inside error box
errorBox.addEventListener("click", e => {
  if (e.target.id === "open-options") chrome.runtime.openOptionsPage();
});
