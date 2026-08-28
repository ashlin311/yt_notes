/**
 * popup.js — Controls the extension popup UI.
 * Injects DOM scraper into YouTube tab to extract transcript,
 * then messages background.js to call Groq and get notes.
 */

"use strict";

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const generateBtn = document.getElementById("generate-btn");
const copyBtn = document.getElementById("copy-btn");
const downloadBtn = document.getElementById("download-btn");
const loading = document.getElementById("loading");
const loadingText = document.getElementById("loading-text");
const loadingSteps = document.getElementById("loading-steps");
const errorBox = document.getElementById("error-box");
const errorText = document.getElementById("error-text");
const notesContainer = document.getElementById("notes-container");
const notesOutput = document.getElementById("notes-output");
const notYt = document.getElementById("not-yt");
const actionBar = document.getElementById("action-bar");
const videoInfo = document.getElementById("video-info");
const videoTitle = document.getElementById("video-title");
const optionsBtn = document.getElementById("options-btn");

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

  // Step 1: Inject scrapeTranscript to read rendered transcript from the page DOM
  let transcriptResult;
  try {
    const [injectionResult] = await chrome.scripting.executeScript({
      target: { tabId: currentTabId },
      func: scrapeTranscript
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
    await chrome.runtime.sendMessage({ action: "ping" }).catch(() => { });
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
// DOM Scraping Transcript Extractor
// Supports both classic ytd-transcript-segment-renderer and modern transcript-segment-view-model
// ---------------------------------------------------------------------------
function scrapeTranscript() {
  function findButton() {
    return (
      document.querySelector('ytd-video-description-transcript-section-renderer button[aria-label="Show transcript"]') ||
      document.querySelector('button[aria-label="Show transcript"]') ||
      document.querySelector('ytd-button-renderer[aria-label="Show transcript"] button') ||
      Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim().toLowerCase() === "show transcript")
    );
  }

  function readSegments() {
    // 1. Try modern transcript-segment-view-model
    let els = document.querySelectorAll('transcript-segment-view-model');
    if (els.length > 0) {
      const results = Array.from(els).map(el => {
        const time = el.querySelector('.ytwTranscriptSegmentViewModelTimestamp, [class*="Timestamp"], [class*="timestamp"]')?.textContent.trim() || '';
        const text = el.querySelector('.ytAttributedStringHost, [class*="Segment"], [class*="text"]')?.textContent.trim() || '';
        return { time, text };
      }).filter(s => s.text);
      if (results.length > 0) return results;
    }

    // 2. Try classic ytd-transcript-segment-renderer
    els = document.querySelectorAll('ytd-transcript-segment-renderer');
    if (els.length > 0) {
      const results = Array.from(els).map(el => {
        const time = el.querySelector('.segment-timestamp, #timestamp, [class*="timestamp"]')?.textContent.trim() || '';
        const text = el.querySelector('.segment-text, #text, [class*="segment-text"]')?.textContent.trim() || '';
        return { time, text };
      }).filter(s => s.text);
      if (results.length > 0) return results;
    }

    // 3. Try generic transcript container segment items
    const panel = document.querySelector('ytd-engagement-panel-section-list-renderer[target-id*="transcript"], ytd-transcript-renderer, ytd-transcript-search-panel-renderer');
    if (panel) {
      const items = panel.querySelectorAll('[role="button"], [class*="segment"], [class*="Segment"]');
      if (items.length > 0) {
        const results = Array.from(items).map(el => {
          const time = el.querySelector('[class*="time"], [class*="Time"]')?.textContent.trim() || '';
          const text = el.querySelector('[class*="text"], [class*="Text"], [class*="String"]')?.textContent.trim() || el.textContent.trim();
          return { time, text };
        }).filter(s => s.text && s.text.length > 1);
        if (results.length > 0) return results;
      }
    }

    return [];
  }

  function waitFor(getValue, timeoutMs, isReady = v => v && v.length > 0) {
    return new Promise(resolve => {
      const check = () => {
        const v = getValue();
        if (isReady(v)) { observer.disconnect(); resolve(v); }
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true });
      check();
      setTimeout(() => { observer.disconnect(); resolve(getValue()); }, timeoutMs);
    });
  }

  return (async () => {
    let segments = readSegments(); // panel may already be open from a prior click
    if (!segments.length) {
      const btn = findButton();
      if (!btn) {
        return { error: "no_transcript_button", message: "No 'Show transcript' button found — this video may not have captions." };
      }
      btn.click();
      segments = await waitFor(readSegments, 6000);
    }

    if (!segments.length) {
      return { error: "empty_transcript", message: "Transcript panel opened but no segments were found. YouTube's DOM structure may have changed — check selectors." };
    }

    // Strip timestamps, remove consecutive duplicate phrases, and combine into clean text
    const cleanWords = segments
      .map(s => s.text.trim())
      .filter((text, idx, arr) => text && text !== arr[idx - 1]);

    const transcript = cleanWords.join(" ");
    return { transcript };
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
    case "no_transcript_button":
      return "No 'Show transcript' button found on this page. This video may not have captions available.";
    case "empty_transcript":
      return `Transcript panel opened but no segments were found. (${message})`;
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
      return `<strong>Groq Rate Limit:</strong> ${message || "Please wait a moment and try again."}`;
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
