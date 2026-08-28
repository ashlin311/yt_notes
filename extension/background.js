/**
 * background.js — MV3 Service Worker
 * Handles all Groq API communication, chunking, and merging.
 *
 * Message in:  { action: "generateNotes", transcript: string }
 * Message out: { notes: string } | { error: string, message: string }
 */

// ---------------------------------------------------------------------------
// Configuration constants
// ---------------------------------------------------------------------------
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const DEFAULT_FALLBACK_MODEL = "llama-3.1-8b-instant";
// Sized to ~800 tokens to stay well under free-tier TPM quotas
const CHUNK_CHARS = 3500;

// ---------------------------------------------------------------------------
// Message listener
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // Keep-alive ping — ensures SW is awake before heavy message is sent
  if (message.action === "ping") {
    sendResponse({ status: "alive" });
    return false;
  }

  if (message.action === "generateNotes") {
    handleGenerateNotes(message.transcript)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: "unexpected", message: err.message }));
    return true; // keep channel open for async response
  }

  if (message.action === "getAvailableModels") {
    fetchAvailableModels(message.apiKey)
      .then(models => sendResponse({ models }))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }
});

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

async function fetchAvailableModels(apiKey) {
  try {
    const res = await fetch(GROQ_MODELS_URL, {
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      }
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = data?.data || [];
    // Filter to usable text completion models (exclude whisper, guard, vision-only, embed)
    return list
      .map(m => m.id)
      .filter(id => !id.includes("whisper") && !id.includes("guard") && !id.includes("embed"));
  } catch (e) {
    return [];
  }
}

async function resolveModel(apiKey, userConfiguredModel) {
  if (userConfiguredModel && userConfiguredModel.trim() !== "auto") {
    return userConfiguredModel.trim();
  }

  // Fetch available models from user's account
  const available = await fetchAvailableModels(apiKey);
  if (available.length > 0) {
    // Prioritize high-TPM fast models for reliable free-tier batching
    const priority = [
      "llama-3.1-8b-instant",
      "llama-3.2-3b-preview",
      "llama-3.2-1b-preview",
      "llama-3.3-70b-versatile",
      "qwen/qwen3.8-27b",
      "mixtral-8x7b-32768",
      "gemma2-9b-it"
    ];
    for (const p of priority) {
      if (available.includes(p)) return p;
    }
    return available[0];
  }

  return DEFAULT_FALLBACK_MODEL;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------
async function handleGenerateNotes(transcript) {
  // 1. Validate API key
  const { groqApiKey, groqModel } = await chrome.storage.local.get(["groqApiKey", "groqModel"]);
  if (!groqApiKey || groqApiKey.trim() === "") {
    return { error: "missing_key", message: "No Groq API key set. Please add it in the extension Options." };
  }
  const apiKey = groqApiKey.trim();

  // 2. Resolve working model
  const activeModel = await resolveModel(apiKey, groqModel);

  // 3. Chunk the transcript safely
  const chunks = chunkTranscript(transcript, CHUNK_CHARS);

  try {
    let finalNotes;

    if (chunks.length === 1) {
      // Single-pass for short transcripts
      finalNotes = await extractNotesFromChunk(apiKey, activeModel, chunks[0], 1, 1);
    } else {
      // Multi-pass: extract notes from each chunk sequentially with pacing
      const chunkNotes = [];
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 1500)); // pace requests to prevent bursting TPM
        const notes = await extractNotesFromChunk(apiKey, activeModel, chunks[i], i + 1, chunks.length);
        chunkNotes.push(notes);
      }
      await new Promise(r => setTimeout(r, 1500));
      finalNotes = await mergeNotes(apiKey, activeModel, chunkNotes);
    }

    return { notes: finalNotes };
  } catch (err) {
    return classifyGroqError(err);
  }
}

// ---------------------------------------------------------------------------
// Groq API calls with auto-retry
// ---------------------------------------------------------------------------

async function extractNotesFromChunk(apiKey, model, chunkText, chunkNum, totalChunks) {
  const isMultiChunk = totalChunks > 1;
  const systemPrompt = isMultiChunk
    ? `You are a precise note-taking assistant. You will receive part ${chunkNum} of ${totalChunks} of a YouTube video transcript. Extract key takeaways, important points, and notable details as structured Markdown bullet points. Be concise. Do NOT include meta commentary or introductory filler.`
    : `You are a precise note-taking assistant. You will receive the full transcript of a YouTube video. Extract key takeaways, important points, and core concepts as structured Markdown notes with headers and bullet points. Be concise and organized. Do NOT include meta commentary.`;

  const userPrompt = `Transcript${isMultiChunk ? ` (part ${chunkNum}/${totalChunks})` : ""}:\n\n${chunkText}`;

  return await callGroqWithRetry(apiKey, model, systemPrompt, userPrompt);
}

async function mergeNotes(apiKey, model, chunkNotesArray) {
  if (chunkNotesArray.length <= 1) {
    return chunkNotesArray.join("\n\n");
  }

  const combined = chunkNotesArray
    .map((notes, i) => `### Section ${i + 1}\n${notes}`)
    .join("\n\n");

  // If combined notes are small, merge into 1 clean document
  if (combined.length <= 3500) {
    const systemPrompt = `You are a note-taking assistant. Combine and organize these section notes into one unified, structured summary in Markdown format. Remove duplicate points and use clear headers.`;
    const userPrompt = `Section notes:\n\n${combined}`;
    try {
      return await callGroqWithRetry(apiKey, model, systemPrompt, userPrompt);
    } catch (e) {
      return combined;
    }
  }

  return combined;
}

function parseRetryDelay(errorMessage, fallbackMs = 5000) {
  if (!errorMessage) return fallbackMs;
  // Parse Groq format: "Please try again in 4.282499999s"
  const match = errorMessage.match(/try again in ([\d.]+)s/i);
  if (match) {
    const sec = parseFloat(match[1]);
    if (!isNaN(sec) && sec > 0) {
      return Math.ceil(sec * 1000) + 800; // Add 800ms safety buffer
    }
  }
  return fallbackMs;
}

async function callGroqWithRetry(apiKey, model, systemPrompt, userPrompt, maxRetries = 3) {
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callGroq(apiKey, model, systemPrompt, userPrompt);
    } catch (err) {
      lastError = err;
      if (err.type === "rate_limit" && attempt < maxRetries) {
        const waitMs = parseRetryDelay(err.message, (attempt + 1) * 3500);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

async function callGroq(apiKey, model, systemPrompt, userPrompt) {
  let response;
  try {
    response = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        temperature: 0.3,
        max_tokens: 800 // Reduced to 800 to prevent Groq TPM pre-allocation limits
      })
    });
  } catch (networkErr) {
    const err = new Error(networkErr.message);
    err.type = "network_error";
    throw err;
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = new Error(body?.error?.message || `HTTP ${response.status}: ${response.statusText || "Request failed"}`);
    err.status = response.status;
    err.type = response.status === 429 ? "rate_limit" : "api_error";
    throw err;
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;

  if (!content) {
    const err = new Error("Empty response from Groq API.");
    err.type = "api_error";
    throw err;
  }

  return content;
}

// ---------------------------------------------------------------------------
// Word-Boundary Chunking
// ---------------------------------------------------------------------------

function chunkTranscript(text, maxChars = 3500) {
  if (!text || typeof text !== "string") return [];
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks = [];
  const words = trimmed.split(/\s+/);

  let current = "";
  for (const word of words) {
    if (current.length + word.length + 1 > maxChars && current.length > 0) {
      chunks.push(current.trim());
      current = "";
    }
    current += (current ? " " : "") + word;
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks;
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

function classifyGroqError(err) {
  const type = err.type || "unexpected";
  let message = err.message;

  if (err.status === 413) {
    message = "Request too large for Groq API. The chunk size has been reduced — please try again.";
  } else if (type === "api_error" && err.status === 401) {
    return { error: "invalid_key", message: "Invalid Groq API key. Please update it in Options." };
  }

  const messages = {
    network_error: "Network error — check your internet connection and try again.",
    rate_limit: `Groq rate limit: ${err.message}`,
    api_error: message,
    missing_key: err.message,
    unexpected: `Unexpected error: ${message}`
  };

  return { error: type, message: messages[type] || message };
}
