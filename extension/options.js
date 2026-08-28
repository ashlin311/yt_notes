/**
 * options.js — Options page controller.
 * Saves/loads Groq API key and model selection from chrome.storage.local.
 */

"use strict";

const apiKeyInput = document.getElementById("api-key-input");
const modelSelect = document.getElementById("model-select");
const saveBtn = document.getElementById("save-btn");
const statusMsg = document.getElementById("status-msg");
const toggleVis = document.getElementById("toggle-vis");

// ---------------------------------------------------------------------------
// Load saved settings on open
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  const { groqApiKey, groqModel } = await chrome.storage.local.get(["groqApiKey", "groqModel"]);
  if (groqApiKey) {
    apiKeyInput.value = groqApiKey;
    refreshModelList(groqApiKey, groqModel || "auto");
  }
  if (groqModel) {
    modelSelect.value = groqModel;
  }

  saveBtn.addEventListener("click", saveSettings);
  toggleVis.addEventListener("click", toggleVisibility);

  // Save on Enter
  apiKeyInput.addEventListener("keydown", e => {
    if (e.key === "Enter") saveSettings();
  });
});

// ---------------------------------------------------------------------------
// Fetch available models for this key
// ---------------------------------------------------------------------------
async function refreshModelList(apiKey, currentSelected) {
  try {
    const res = await chrome.runtime.sendMessage({
      action: "getAvailableModels",
      apiKey: apiKey
    });

    if (res?.models && Array.isArray(res.models) && res.models.length > 0) {
      // Keep "auto" option at top
      modelSelect.innerHTML = `<option value="auto">✨ Auto-detect active model (Recommended)</option>`;
      res.models.forEach(modelId => {
        const opt = document.createElement("option");
        opt.value = modelId;
        opt.textContent = modelId;
        modelSelect.appendChild(opt);
      });
      if (currentSelected) {
        modelSelect.value = currentSelected;
      }
    }
  } catch (e) {
    // Ignore, fallback options remain
  }
}

// ---------------------------------------------------------------------------
// Save handler
// ---------------------------------------------------------------------------
async function saveSettings() {
  const key = apiKeyInput.value.trim();
  const selectedModel = modelSelect.value || "auto";

  if (!key) {
    showStatus("Please enter your Groq API key.", "error");
    return;
  }

  if (!key.startsWith("gsk_")) {
    showStatus(`Key should start with "gsk_" — double-check it.`, "error");
    return;
  }

  try {
    await chrome.storage.local.set({
      groqApiKey: key,
      groqModel: selectedModel
    });

    // Refresh model list with newly saved key
    await refreshModelList(key, selectedModel);

    showStatus("✅ Settings saved successfully!", "success");
    saveBtn.textContent = "✅ Saved!";
    saveBtn.classList.add("saved");
    setTimeout(() => {
      saveBtn.innerHTML = "💾 Save Settings";
      saveBtn.classList.remove("saved");
    }, 2000);
  } catch (err) {
    showStatus(`Error saving settings: ${err.message}`, "error");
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
