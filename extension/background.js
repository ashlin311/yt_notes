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
// llama-3.3-70b-versatile: higher quality notes, confirmed active on Groq free tier as of 2026-08
// Free-tier: ~30 RPM, 6,000 TPM — switch to "llama-3.1-8b-instant" if you hit rate limits frequently
const GROQ_MODEL = "llama-3.3-70b-versatile";
const CHUNK_CHARS = 10000; // Reduced slightly (~2,500 tokens input) to fit within 70b's tighter TPM limits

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
});

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------
async function handleGenerateNotes(transcript) {
  // 1. Validate API key
  const { groqApiKey } = await chrome.storage.local.get("groqApiKey");
  if (!groqApiKey || groqApiKey.trim() === "") {
    return { error: "missing_key", message: "No Groq API key set. Please add it in the extension Options." };
  }
  const apiKey = groqApiKey.trim();

  // 2. Chunk the transcript
  const chunks = chunkTranscript(transcript, CHUNK_CHARS);

  try {
    let finalNotes;

    if (chunks.length === 1) {
      // Single-pass for short transcripts
      finalNotes = await extractNotesFromChunk(apiKey, chunks[0], 1, 1);
    } else {
      // Multi-pass: extract notes from each chunk, then merge
      const chunkNotes = [];
      for (let i = 0; i < chunks.length; i++) {
        const notes = await extractNotesFromChunk(apiKey, chunks[i], i + 1, chunks.length);
        chunkNotes.push(notes);
      }
      finalNotes = await mergeNotes(apiKey, chunkNotes);
    }

    return { notes: finalNotes };
  } catch (err) {
    return classifyGroqError(err);
  }
}

// ---------------------------------------------------------------------------
// Groq API calls
// ---------------------------------------------------------------------------

async function extractNotesFromChunk(apiKey, chunkText, chunkNum, totalChunks) {
  const isMultiChunk = totalChunks > 1;
  const systemPrompt = isMultiChunk
    ? `You are a precise note-taking assistant. You will receive part ${chunkNum} of ${totalChunks} of a YouTube video transcript. Extract the key points, insights, and important information from this section as structured bullet points. Use Markdown formatting. Be concise. Do NOT include filler phrases or summaries of what you're doing.`
    : `You are a precise note-taking assistant. You will receive the full transcript of a YouTube video. Extract the key points, insights, and important information as structured notes. Use Markdown with headers and bullet points. Be concise and organized. Do NOT include filler phrases.`;

  const userPrompt = `Here is the transcript${isMultiChunk ? ` (part ${chunkNum}/${totalChunks})` : ""}:\n\n${chunkText}`;

  return await callGroq(apiKey, systemPrompt, userPrompt);
}

async function mergeNotes(apiKey, chunkNotesArray) {
  const systemPrompt = `You are a precise note-taking assistant. You will receive structured notes extracted from different sections of the same YouTube video. Combine them into one coherent, de-duplicated set of notes. Merge related points, remove redundancy, and organize under clear Markdown headers. Do NOT add new information. Do NOT summarize your own actions.`;

  const combined = chunkNotesArray
    .map((notes, i) => `--- Section ${i + 1} ---\n${notes}`)
    .join("\n\n");

  const userPrompt = `Combine the following section notes into one unified set of notes:\n\n${combined}`;

  return await callGroq(apiKey, systemPrompt, userPrompt);
}

async function callGroq(apiKey, systemPrompt, userPrompt) {
  let response;
  try {
    response = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        temperature: 0.3,
        max_tokens: 2048
      })
    });
  } catch (networkErr) {
    const err = new Error(networkErr.message);
    err.type = "network_error";
    throw err;
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = new Error(body?.error?.message || `HTTP ${response.status}`);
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
// Chunking
// ---------------------------------------------------------------------------

/**
 * Splits transcript at sentence/paragraph boundaries to stay under maxChars.
 * Preserves timestamp context at the start of each chunk.
 */
function chunkTranscript(text, maxChars) {
  if (text.length <= maxChars) return [text];

  const chunks = [];
  // Split on newlines (each line is a timestamped segment)
  const lines = text.split("\n");

  let current = "";
  for (const line of lines) {
    if (current.length + line.length + 1 > maxChars && current.length > 0) {
      chunks.push(current.trim());
      current = "";
    }
    current += (current ? "\n" : "") + line;
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks;
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

function classifyGroqError(err) {
  const type = err.type || "unexpected";
  const messages = {
    network_error: "Network error — check your internet connection and try again.",
    rate_limit: "Groq rate limit reached. Please wait a moment and try again.",
    api_error: `Groq API error: ${err.message}`,
    missing_key: err.message,
    unexpected: `Unexpected error: ${err.message}`
  };

  // Detect invalid/expired key from API message
  if (type === "api_error" && err.status === 401) {
    return { error: "invalid_key", message: "Invalid Groq API key. Please update it in Options." };
  }

  return { error: type, message: messages[type] || err.message };
}
