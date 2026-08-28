/**
 * options.js — Options page controller.
 * Saves/loads Groq API key from chrome.storage.local.
 */

"use strict";

const apiKeyInput = document.getElementById("api-key-input");
const saveBtn = document.getElementById("save-btn");
const statusMsg = document.getElementById("status-msg");
const toggleVis = document.getElementById("toggle-vis");

// ---------------------------------------------------------------------------
// Load saved key on open
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  const { groqApiKey } = await chrome.storage.local.get("groqApiKey");
  if (groqApiKey) {
    apiKeyInput.value = groqApiKey;
  }

  saveBtn.addEventListener("click", saveKey);
  toggleVis.addEventListener("click", toggleVisibility);

  // Save on Enter
  apiKeyInput.addEventListener("keydown", e => {
    if (e.key === "Enter") saveKey();
  });
});

// ---------------------------------------------------------------------------
// Save handler
// ---------------------------------------------------------------------------
async function saveKey() {
  const key = apiKeyInput.value.trim();

  if (!key) {
    showStatus("Please enter your Groq API key.", "error");
    return;
  }

  if (!key.startsWith("gsk_")) {
    showStatus(`Key should start with "gsk_" — double-check it.`, "error");
    return;
  }

  try {
    await chrome.storage.local.set({ groqApiKey: key });
    showStatus("✅ API key saved!", "success");
    saveBtn.textContent = "✅ Saved!";
    saveBtn.classList.add("saved");
    setTimeout(() => {
      saveBtn.innerHTML = "💾 Save API Key";
      saveBtn.classList.remove("saved");
    }, 2000);
  } catch (err) {
    showStatus(`Error saving key: ${err.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// Toggle password visibility
// ---------------------------------------------------------------------------
function toggleVisibility() {
  const isHidden = apiKeyInput.type === "password";
  apiKeyInput.type = isHidden ? "text" : "password";
  toggleVis.textContent = isHidden ? "🙈" : "👁️";
}

// ---------------------------------------------------------------------------
// Status message
// ---------------------------------------------------------------------------
let statusTimer = null;

function showStatus(msg, type = "success") {
  if (statusTimer) clearTimeout(statusTimer);
  statusMsg.textContent = msg;
  statusMsg.className = type;
  statusTimer = setTimeout(() => {
    statusMsg.textContent = "";
    statusMsg.className = "";
  }, 4000);
}
