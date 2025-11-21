// index.js - full server file with network info, AI call, debug endpoints
require("dotenv").config();
const express = require("express");
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const path = require("path");
const axios = require("axios");
const multer = require("multer");
const fs = require("fs");
const os = require("os");

const upload = multer(); // memory storage
const app = express();
const PORT = process.env.PORT || 3000;

let lastScreenshotBuffer = null;
let lastScreenshotTs = null;

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// ----------------- Network helpers -----------------
function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal) {
        results.push({ iface: name, address: net.address });
      }
    }
  }
  return results;
}
function buildAccessibleUrls(port = PORT) {
  const addrs = getLocalIPv4Addresses();
  const urls = addrs.map(a => `http://${a.address}:${port}/`);
  urls.unshift(`http://localhost:${port}/`);
  return [...new Set(urls)];
}

// ----------------- Basic routes -----------------
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "screen.html"));
});

app.get("/screen.jpg", async (req, res) => {
  try {
    const ts = req.query.ts || Date.now().toString();
    const raw = await screenshot({ format: "jpg" });
    const optimized = await sharp(raw)
      .resize({ width: 1400, withoutEnlargement: true })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
    lastScreenshotBuffer = optimized;
    lastScreenshotTs = ts;
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "no-store");
    res.send(optimized);
  } catch (err) {
    console.error("screenshot error:", err);
    res.status(500).send("Error taking screenshot");
  }
});

// Expose accessible URLs to client
app.get("/info", (req, res) => {
  try {
    const urls = buildAccessibleUrls();
    res.json({ urls, port: PORT });
  } catch (e) {
    res.status(500).json({ error: "Failed to get info", detail: String(e) });
  }
});

// Serve saved debug raw model if exists
app.get("/debug-raw-model.json", (req, res) => {
  const p = path.join(__dirname, "debug-raw-model.json");
  if (fs.existsSync(p)) {
    res.sendFile(p);
  } else {
    res.status(404).json({ error: "debug-raw-model.json not found" });
  }
});

// ----------------- Code extraction helpers -----------------
function extractCodeCandidate(raw) {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim();
  const fence = s.match(/```(?:\w+)?\s*([\s\S]*?)```/);
  if (fence && fence[1]) {
    return fence[1].trim();
  }
  const inlineBacktick = s.match(/`([^`]+)`/);
  if (inlineBacktick && inlineBacktick[1]) {
    const inside = inlineBacktick[1].trim();
    if (isCodeLike(inside)) return inside;
  }
  const lines = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (s.length < 200 && isCodeLike(s)) return s;
  const codeTokenRegex = /\b(console\.log|console\.error|System\.out\.println|print\(|return |=>|function\b|def\b|class\b|public class|#include|std::|cout<<)\b|[;{}()<>=%*+\-\/\[\]]/i;
  const candidates = [];
  for (const line of lines) {
    if (codeTokenRegex.test(line) || /\*\*/.test(line) || /Math\.pow\(/.test(line) || /=>/.test(line)) {
      candidates.push(line);
    }
  }
  if (candidates.length) {
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0];
  }
  const exprMatch = s.match(/([A-Za-z_]\w*\s*\([^)]*\)\s*;?)/);
  if (exprMatch && exprMatch[1] && isCodeLike(exprMatch[1])) return exprMatch[1].trim();
  const simpleExpr = s.match(/(\d+\s*\*\*\s*\d+|Math\.pow\([^)]*\)|\w+\s*=\s*[^;]+;?)/);
  if (simpleExpr && simpleExpr[1]) return simpleExpr[1].trim();
  return null;
}
function isCodeLike(str) {
  if (!str || typeof str !== "string") return false;
  if (/[;{}()<>=%*+\-\/\[\]]/.test(str)) return true;
  if (/\b(console|function|def|return|class|public|import|let|const|var|println|print)\b/i.test(str)) return true;
  if (/\*\*/.test(str) || /Math\.pow\(/.test(str)) return true;
  if (/^\s*\d+\s*\*\*\s*\d+\s*;?\s*$/.test(str)) return true;
  return false;
}

// ----------------- OpenAI image->code call -----------------
async function sendImageToModel(buffer) {
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) throw new Error("OPENAI_API_KEY not set");
  const smallBuf = await sharp(buffer).resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  try { await fs.promises.writeFile(path.join(__dirname, "debug-last-for-model.jpg"), smallBuf); } catch(e){}
  const dataUrl = `data:image/jpeg;base64,${smallBuf.toString("base64")}`;
  const instruction = [
    { role: "system", content: "You are an assistant that extracts programming problems from images and returns only the exact solution code with comments. Include detailed line-by-line comments using // for each important line, explaining why it does what it does in a casual, human way (like explaining to a friend). No extra explanations outside the code. If you cannot find a solvable coding question in the image, reply with exactly: Coding question not found" },
    { role: "user", content: "Below is an image provided as a data URL. Analyze the image for a coding problem or snippet that asks for a solution. If you find a coding problem, return ONLY the solution code in the same programming language as the question, with detailed line-by-line comments using // (casual explanations for each line, like teaching a friend why this line is needed). Do NOT return any explanation, commentary, backticks, or markdown fences outside the code. If multiple code snippets are present, prefer the one that looks like the actual question (e.g., contains 'input', 'output', 'example', or is framed as a 'write a function' / 'given an array' problem). If the image contains only code (no question) try to output a fixed/corrected solution for the code if it seems like a small bug fix (e.g., Console.log vs console.log, 3%3 vs 3**3) — but still return ONLY the corrected code with comments. If the image mentions algorithm names like \"Kadane\", \"Dijkstra\", \"Binary Search\", or similar with an array/input, assume it's asking for the standard implementation (e.g., Kadane for max subarray sum in Java). Return ONLY the complete code in the detected language (prefer Java if int[] style), including main method to run and print result, with line-by-line // comments. No explanations. If you cannot find any coding question or cannot produce a precise solution, return exactly: Coding question not found" },
    { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] }
  ];
  const payload = {
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    messages: instruction,
    max_tokens: 1200,
    temperature: 0.0
  };
  const resp = await axios.post("https://api.openai.com/v1/chat/completions", payload, {
    headers: { "Authorization": `Bearer ${openaiKey}`, "Content-Type": "application/json" },
    timeout: 120000
  });
  const raw = resp.data?.choices?.[0]?.message?.content || "";
  let answer = raw.trim();
  const fenceMatch = answer.match(/```(?:\w+)?\s*([\s\S]*?)```/);
  if (fenceMatch && fenceMatch[1]) {
    answer = fenceMatch[1].trim();
  } else {
    answer = answer.replace(/^\s*answer\s*:?\s*/i, "").trim();
    answer = answer.replace(/^`+/, "").replace(/`+$/, "");
  }
  const nf = /^coding question not found$/i;
  if (!answer || nf.test(answer)) {
    const candidate = extractCodeCandidate(raw);
    if (candidate) {
      return { success: true, answer: candidate, rawModel: raw };
    } else {
      return { success: false, answer: null, rawModel: raw };
    }
  }
  return { success: true, answer, rawModel: raw };
}

// ----------------- Analyze route (robust) -----------------
app.post("/upload-and-analyze", upload.single("file"), async (req, res) => {
  try {
    let buffer = null;
    if (req.file && req.file.buffer) buffer = req.file.buffer;
    else if (req.body?.ts && lastScreenshotBuffer && req.body.ts === lastScreenshotTs) buffer = lastScreenshotBuffer;
    else if (lastScreenshotBuffer) buffer = lastScreenshotBuffer;
    else {
      const raw = await screenshot({ format: "jpg" });
      buffer = await sharp(raw).resize({ width: 1400 }).jpeg({ quality: 85 }).toBuffer();
    }

    // Save the exact image we will send to model (debug)
    try {
      await fs.promises.writeFile(path.join(__dirname, "debug-last-sent.jpg"), buffer);
    } catch (e) { /* ignore */ }

    const result = await sendImageToModel(buffer);

    // Normalize outputs
    let answerStr = null;
    let rawModelStr = null;
    try {
      if (result && result.answer != null) {
        if (typeof result.answer === "string") answerStr = result.answer;
        else answerStr = JSON.stringify(result.answer, null, 2);
      }
    } catch (e) {
      answerStr = String(result.answer);
    }
    try {
      const r = result?.rawModel ?? result?.raw ?? "";
      if (typeof r === "string") rawModelStr = r;
      else rawModelStr = JSON.stringify(r, null, 2);
    } catch (e) {
      rawModelStr = String(result?.rawModel ?? "");
    }

    const MAX_PREVIEW = 40000;
    const rawModelPreview = rawModelStr && rawModelStr.length > MAX_PREVIEW ? rawModelStr.slice(0, MAX_PREVIEW) + "\n\n...(truncated)..." : rawModelStr;

    // Save full rawModel to debug file for inspection (overwrites each run)
    try {
      await fs.promises.writeFile(path.join(__dirname, "debug-raw-model.json"), rawModelStr || "");
    } catch (e) { /* ignore */ }

    if (!answerStr) {
      return res.json({ answer: "Coding question not found", rawModel: rawModelPreview, rawModelFullSaved: true });
    }

    answerStr = answerStr.replace(/^\s*```(?:\w+)?\s*/i, "").replace(/\s*```$/, "").replace(/^\s*answer:?\s*/i, "").trim();

    return res.json({ answer: answerStr, rawModel: rawModelPreview, rawModelFullSaved: true });
  } catch (err) {
    console.error("upload-and-analyze error:", err.response?.data || err.message || err);
    const detail = err.response?.data || err.message || String(err);
    res.status(500).json({ error: "Analyze failed", detail });
  }
});

// Debug endpoint to simulate a server response for frontend testing
app.get("/debug-response", (req, res) => {
  const fakeCode = `// Example JS solution\nconsole.log(3**3); // prints 27\n`;
  const fakeRaw = {
    choices: [
      { message: { content: "```javascript\n" + fakeCode + "\n```" } }
    ],
    model: "debug-model"
  };
  res.json({
    answer: fakeCode,
    rawModel: JSON.stringify(fakeRaw, null, 2)
  });
});

// ----------------- Start server -----------------
app.listen(PORT, () => {
  const addrs = getLocalIPv4Addresses();
  console.log("Server running. Accessible URLs:");
  addrs.forEach(a => {
    console.log(`  → http://${a.address}:${PORT}/  (interface: ${a.iface})`);
  });
  console.log(`  → http://localhost:${PORT}/  (loopback)`);
  console.log("Open one of the above in your browser (or open http://localhost:" + PORT + "/ on this machine).");
});
