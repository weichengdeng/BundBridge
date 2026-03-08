/* ── State ── */
const state = {
  config: { devices: {} },
  log: [],          // { ts, type, alias, data }
  ports: [],        // last fetched port list
  autoTimer: null,
  countdown: null,
  nextAt: 0,
  prevStats: {}     // alias -> { rx, tx } for delta display
};

/* ── Helpers ── */
const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function ts(date) {
  const d = date || new Date();
  return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
}

function fileTs() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function download(filename, content, mime) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  Object.assign(document.createElement("a"), { href: url, download: filename }).click();
  URL.revokeObjectURL(url);
}

/* ── Auth / API ── */
function getToken() { return localStorage.getItem("baudbridge.token") || ""; }
function setToken(v) { localStorage.setItem("baudbridge.token", v); }

async function api(path, opts = {}) {
  const headers = { "content-type": "application/json", ...(opts.headers || {}) };
  const tok = getToken();
  if (tok) headers.authorization = `Bearer ${tok}`;
  const res = await fetch(path, { ...opts, headers });
  const body = await res.json();
  if (!res.ok || body.ok === false) throw body;
  return body;
}

/* ── Log ── */
const MAX_LOG = 2000;
const SERIAL_TYPES = new Set(["tx", "rx"]);

function getLogContainer(type) {
  return SERIAL_TYPES.has(type) ? $("serialLogEntries") : $("sysLogEntries");
}

function addLog(type, alias, data) {
  const entry = { ts: new Date(), type, alias: alias || "", data: String(data ?? "") };
  state.log.push(entry);
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
  renderLogEntry(entry);
  $("logCount").textContent = `${state.log.length} 条`;
  if ($("autoScroll").checked) {
    const el = getLogContainer(type);
    el.scrollTop = el.scrollHeight;
  }
}

function renderLogEntry(e) {
  const wrap = getLogContainer(e.type);
  const div = document.createElement("div");
  div.className = "log-entry";
  div.dataset.ts = String(e.ts.getTime());  // used by sync scroll

  const tagMeta = {
    tx:  { cls: "tag-tx",  txt: "TX",  style: "",                         dataStyle: "" },
    rx:  { cls: "tag-rx",  txt: "RX",  style: "",                         dataStyle: "" },
    sys: { cls: "tag-sys", txt: "SYS", style: "",                         dataStyle: "" },
    err: { cls: "tag-err", txt: "ERR", style: "",                         dataStyle: "" },
    ai:  { cls: "",        txt: "AI",  style: ' style="background:#2d1b69;color:#c4b5fd;"', dataStyle: ' style="color:#ddd6fe;"' },
  }[e.type] || { cls: "tag-sys", txt: "LOG", style: "", dataStyle: "" };

  div.innerHTML =
    `<span class="log-ts">${ts(e.ts)}</span>` +
    `<span class="log-tag ${tagMeta.cls}"${tagMeta.style}>${tagMeta.txt}</span>` +
    (e.alias ? `<span class="log-alias">${esc(e.alias)}</span>` : "") +
    `<span class="log-data"${tagMeta.dataStyle}>${esc(e.data)}</span>`;
  wrap.appendChild(div);
}

/* ── Export ── */
function exportJSON() {
  const rows = state.log.map(e => ({ timestamp: e.ts.toISOString(), type: e.type, alias: e.alias, data: e.data }));
  download(`baudbridge-${fileTs()}.json`, JSON.stringify(rows, null, 2), "application/json");
  addLog("sys", "", `已导出 ${rows.length} 条日志 (JSON)`);
}

function exportCSV() {
  const header = ["timestamp", "type", "alias", "data"];
  const rows = state.log.map(e => [e.ts.toISOString(), e.type, e.alias, e.data]);
  const csv = [header, ...rows]
    .map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(","))
    .join("\r\n");
  download(`baudbridge-${fileTs()}.csv`, csv, "text/csv;charset=utf-8");
  addLog("sys", "", `已导出 ${state.log.length} 条日志 (CSV)`);
}

/* ── Ports ── */
function hasDeviceInfo(p) {
  return !!(p.manufacturer || p.vendorId || p.productId || p.serialNumber || p.pnpId);
}

function renderPorts() {
  const hideBlank = $("hideBlankPorts").checked;
  const visible = hideBlank ? state.ports.filter(hasDeviceInfo) : state.ports;
  const total = state.ports.length;
  $("portsCount").textContent = hideBlank
    ? `${visible.length} / ${total} 个`
    : `${total} 个端口`;

  const list = $("portsList");
  if (!total) {
    list.innerHTML = '<div class="text-muted">未发现串口设备</div>';
    return;
  }
  if (!visible.length) {
    list.innerHTML = '<div class="text-muted">所有端口均无设备信息（已隐藏）</div>';
    return;
  }
  list.innerHTML = visible.map(p => {
    const meta = [p.manufacturer, p.vendorId ? `VID:${p.vendorId}` : "", p.productId ? `PID:${p.productId}` : ""]
      .filter(Boolean).join(" · ") || "无设备信息";
    return `<div class="port-item"><span class="port-path">${esc(p.path)}</span><span class="port-meta">${esc(meta)}</span></div>`;
  }).join("");
}

async function loadPorts() {
  try {
    const { data } = await api("/api/ports");
    state.ports = data.ports || [];
    renderPorts();
  } catch (e) {
    addLog("err", "", `加载端口失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
}

/* ── Config ── */
async function loadConfig() {
  try {
    const { data } = await api("/api/config");
    state.config = data.config;
    renderConfigTable();
  } catch (e) {
    addLog("err", "", `加载配置失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
}

function renderConfigTable() {
  const tbody = $("configBody");
  tbody.innerHTML = "";
  Object.entries(state.config.devices || {}).forEach(([alias, cfg]) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input data-k="alias" value="${esc(alias)}" style="width:100px;" /></td>
      <td><input data-k="port" value="${esc(cfg.port || "")}" style="width:130px;" placeholder="/dev/ttyUSB0" /></td>
      <td><input data-k="baudrate" value="${cfg.baudrate || 9600}" type="number" style="width:90px;" /></td>
      <td>
        <select data-k="read_mode" style="width:80px;">
          <option value="line"  ${cfg.read_mode === "line"  ? "selected" : ""}>line</option>
          <option value="bytes" ${cfg.read_mode === "bytes" ? "selected" : ""}>bytes</option>
        </select>
      </td>
      <td>
        <select data-k="encoding" style="width:85px;">
          <option value="utf8"   ${cfg.encoding === "utf8"   ? "selected" : ""}>utf8</option>
          <option value="ascii"  ${cfg.encoding === "ascii"  ? "selected" : ""}>ascii</option>
          <option value="latin1" ${cfg.encoding === "latin1" ? "selected" : ""}>latin1</option>
          <option value="hex"    ${cfg.encoding === "hex"    ? "selected" : ""}>hex</option>
          <option value="base64" ${cfg.encoding === "base64" ? "selected" : ""}>base64</option>
        </select>
      </td>
      <td><button data-act="remove" class="danger sm">删除</button></td>
    `;
    tr.querySelector('[data-act="remove"]').addEventListener("click", () => {
      delete state.config.devices[alias];
      renderConfigTable();
    });
    tbody.appendChild(tr);
  });
}

function tableToConfig() {
  const devices = {};
  document.querySelectorAll("#configTable tbody tr").forEach(tr => {
    const get = k => tr.querySelector(`[data-k="${k}"]`).value;
    const alias = get("alias").trim();
    if (!alias) return;
    devices[alias] = {
      port: get("port").trim(),
      baudrate: Number(get("baudrate") || 9600),
      bytesize: 8, parity: "none", stopbits: 1,
      rtscts: false, dsrdtr: false, xonxoff: false,
      encoding: get("encoding") || "utf8",
      newline: "\n",
      read_mode: get("read_mode") || "line",
      read_timeout_ms: 3000,
      max_buffer_bytes: 1048576
    };
  });
  return { ...state.config, devices };
}

/* ── Runtime devices ── */
async function loadDevices() {
  try {
    const { data } = await api("/api/devices");
    renderRuntimeTable(data.devices || []);
    $("lastRefresh").textContent = `更新于 ${new Date().toTimeString().slice(0, 8)}`;
    setConnStatus(true);
  } catch (e) {
    setConnStatus(false);
    addLog("err", "", `刷新设备失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
}

function setConnStatus(ok) {
  $("connDot").className = "conn-dot " + (ok ? "ok" : "bad");
  $("connLabel").textContent = ok ? "已连接" : "连接失败";
}

function fmtBytes(n) {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function renderRuntimeTable(devices) {
  const tbody = $("runtimeBody");
  if (!devices.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:20px;">无设备</td></tr>';
    return;
  }
  tbody.innerHTML = devices.map(d => {
    const prev = state.prevStats[d.alias] || {};
    const rxDelta = d.rx_bytes != null && prev.rx != null ? `+${fmtBytes(d.rx_bytes - prev.rx)}` : "";
    const txDelta = d.tx_bytes != null && prev.tx != null ? `+${fmtBytes(d.tx_bytes - prev.tx)}` : "";
    const badge = d.open
      ? `<span class="badge badge-open"><span class="badge-dot"></span>OPEN</span>`
      : `<span class="badge badge-closed"><span class="badge-dot"></span>CLOSED</span>`;
    const rxtx = (d.rx_bytes != null)
      ? `<span class="mono">${fmtBytes(d.rx_bytes)} / ${fmtBytes(d.tx_bytes)}</span>`
      : `<span class="text-muted">—</span>`;
    if (d.rx_bytes != null) state.prevStats[d.alias] = { rx: d.rx_bytes, tx: d.tx_bytes };
    return `
      <tr>
        <td style="font-weight:600;">${esc(d.alias)}</td>
        <td class="mono">${esc(d.port || "—")}</td>
        <td class="mono">${d.baudrate || "—"}</td>
        <td>${badge}</td>
        <td>${rxtx}</td>
      </tr>`;
  }).join("");
}

/* ── Auto-refresh ── */
function startAuto() {
  stopAuto();
  const ms = parseInt($("refreshMs").value, 10) || 5000;
  state.nextAt = Date.now() + ms;
  state.autoTimer = setInterval(async () => {
    await loadDevices();
    state.nextAt = Date.now() + ms;
  }, ms);

  // countdown ticker
  state.countdown = setInterval(() => {
    const rem = Math.max(0, Math.ceil((state.nextAt - Date.now()) / 1000));
    $("nextRefresh").textContent = `${rem}s 后刷新`;
  }, 500);

  addLog("sys", "", `自动刷新已启动 (每 ${ms / 1000}s)`);
}

function stopAuto() {
  if (state.autoTimer) { clearInterval(state.autoTimer); state.autoTimer = null; }
  if (state.countdown) { clearInterval(state.countdown); state.countdown = null; }
  $("nextRefresh").textContent = "";
}

/* ── Full reload ── */
async function reloadAll() {
  const btn = $("reloadAll");
  btn.disabled = true;
  btn.classList.add("pulsing");
  try {
    await Promise.all([loadPorts(), loadConfig(), loadDevices()]);
  } finally {
    btn.disabled = false;
    btn.classList.remove("pulsing");
  }
}

/* ── Event wiring ── */
$("saveToken").addEventListener("click", () => {
  setToken($("token").value.trim());
  addLog("sys", "", "Token 已保存");
});

$("reloadAll").addEventListener("click", async () => {
  await reloadAll();
  addLog("sys", "", "全部数据已刷新");
});

$("autoToggle").addEventListener("change", e => {
  if (e.target.checked) startAuto();
  else { stopAuto(); addLog("sys", "", "自动刷新已停止"); }
});

$("refreshMs").addEventListener("change", () => {
  if ($("autoToggle").checked) startAuto();
});

$("addDevice").addEventListener("click", () => {
  let alias = "device", idx = 1;
  while (state.config.devices[alias]) alias = `device${++idx}`;
  state.config.devices[alias] = {
    port: "", baudrate: 9600, bytesize: 8, parity: "none", stopbits: 1,
    rtscts: false, dsrdtr: false, xonxoff: false, encoding: "utf8",
    newline: "\n", read_mode: "line", read_timeout_ms: 3000, max_buffer_bytes: 1048576
  };
  renderConfigTable();
});

$("saveConfig").addEventListener("click", async () => {
  try {
    const config = tableToConfig();
    const result = await api("/api/config", {
      method: "PUT",
      body: JSON.stringify({ config, force_reopen: false })
    });
    state.config = result.data.config;
    renderConfigTable();
    await loadDevices();
    addLog("sys", "", `配置已保存至 ${result.data.saved_to}`);
  } catch (e) {
    addLog("err", "", `保存配置失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("openBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  try {
    const r = await api(`/api/devices/${encodeURIComponent(alias)}/open`, { method: "POST", body: "{}" });
    await loadDevices();
    addLog("sys", alias, `已打开: ${r.text}`);
  } catch (e) {
    addLog("err", alias, `打开失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("closeBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  try {
    const r = await api(`/api/devices/${encodeURIComponent(alias)}/close`, { method: "POST", body: "{}" });
    await loadDevices();
    addLog("sys", alias, `已关闭: ${r.text}`);
  } catch (e) {
    addLog("err", alias, `关闭失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("statusBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  try {
    const { data } = await api(`/api/devices/${encodeURIComponent(alias)}/status`);
    const s = data.status;
    const stats = s.stats || {};
    addLog("sys", alias,
      `open=${s.open}  port=${s.port || "—"}  ` +
      `RX=${fmtBytes(stats.received_bytes)}  TX=${fmtBytes(stats.sent_bytes)}  ` +
      `pending=${fmtBytes(stats.pending_bytes)}  dropped=${fmtBytes(stats.dropped_bytes)}  ` +
      `reconnects=${stats.reconnect_attempts || 0}` +
      (s.last_error ? `  err=${s.last_error}` : "")
    );
  } catch (e) {
    addLog("err", alias, `Status 失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("tailBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  try {
    const { data } = await api(`/api/devices/${encodeURIComponent(alias)}/tail?max_bytes=4096`);
    if (data.bytes === 0) {
      addLog("sys", alias, "(缓冲区为空)");
    } else {
      addLog("rx", alias, `[tail ${fmtBytes(data.bytes)}] ${data.text}`);
    }
  } catch (e) {
    addLog("err", alias, `Tail 失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("writeBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  const data = $("writeData").value;
  const appendNl = $("writeNewline").checked;
  try {
    await api(`/api/devices/${encodeURIComponent(alias)}/write`, {
      method: "POST",
      body: JSON.stringify({ data, append_newline: appendNl })
    });
    addLog("tx", alias, data + (appendNl ? "\\n" : ""));
  } catch (e) {
    addLog("err", alias, `写入失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("requestBtn").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) return;
  const req  = $("requestData").value;
  const delim = $("expectDelimiter").value || "\n";
  const timeout = parseInt($("timeoutMs").value, 10) || 3000;
  try {
    addLog("tx", alias, req);
    const { data } = await api(`/api/devices/${encodeURIComponent(alias)}/request`, {
      method: "POST",
      body: JSON.stringify({
        request: req,
        expect: { type: "delimiter", delimiter: delim },
        append_newline: true,
        timeout_ms: timeout
      })
    });
    addLog("rx", alias, data.response);
  } catch (e) {
    addLog("err", alias, `Request 失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("clearLog").addEventListener("click", () => {
  state.log = [];
  $("serialLogEntries").innerHTML = "";
  $("sysLogEntries").innerHTML = "";
  $("logCount").textContent = "0 条";
});

$("hideBlankPorts").addEventListener("change", renderPorts);

$("exportJson").addEventListener("click", exportJSON);
$("exportCsv").addEventListener("click", exportCSV);

/* ── Sync scroll ── */
let _syncLock = false;

function getTopTs(container) {
  const cRect = container.getBoundingClientRect();
  for (const el of container.querySelectorAll(".log-entry[data-ts]")) {
    if (el.getBoundingClientRect().bottom > cRect.top + 2) {
      return parseInt(el.dataset.ts, 10);
    }
  }
  return null;
}

function scrollToNearestTs(container, targetTs) {
  let best = null, bestDiff = Infinity;
  for (const el of container.querySelectorAll(".log-entry[data-ts]")) {
    const diff = Math.abs(parseInt(el.dataset.ts, 10) - targetTs);
    if (diff < bestDiff) { bestDiff = diff; best = el; }
  }
  if (best) best.scrollIntoView({ block: "start", behavior: "instant" });
}

function initSyncScroll() {
  const serial = $("serialLogEntries");
  const sys    = $("sysLogEntries");
  const makeHandler = (from, to) => () => {
    if (!$("syncScroll").checked || _syncLock) return;
    const topTs = getTopTs(from);
    if (topTs == null) return;
    _syncLock = true;
    scrollToNearestTs(to, topTs);
    setTimeout(() => { _syncLock = false; }, 60);
  };
  serial.addEventListener("scroll", makeHandler(serial, sys));
  sys.addEventListener("scroll",    makeHandler(sys, serial));
}

/* ── AI frontend ── */
const aiState = {
  active: "none",
  downloading: false,
  sse: null,
};

function addAiLog(alias, data) {
  addLog("ai", alias, data);
}

async function loadAiStatus() {
  try {
    const { data } = await api("/api/ai/status");
    renderAiStatus(data);
  } catch (e) {
    $("aiBadge").textContent = "不可用";
    $("aiBadge").className = "badge badge-error";
  }
}

function renderAiStatus(s) {
  // Ollama
  const ollamaOk = s.ollama?.available;
  $("ollamaBadge").textContent  = ollamaOk ? "可用" : "未检测到";
  $("ollamaBadge").className    = `badge ${ollamaOk ? "badge-open" : "badge-closed"}`;
  $("ollamaDetail").textContent = ollamaOk
    ? `${s.ollama.url}  模型: ${s.ollama.model}`
    : `${s.ollama.url} 无响应`;
  $("ollamaHint").style.display = ollamaOk ? "none" : "block";

  // Transformers.js
  const libOk    = s.transformers?.available;
  const cached   = s.transformers?.cached;
  const loading  = s.transformers?.loading;
  $("transformersBadge").textContent = loading ? "加载中..." : (cached ? "已缓存" : (libOk ? "未下载" : "未安装"));
  $("transformersBadge").className   = `badge ${cached ? "badge-open" : (libOk ? "" : "badge-error")}`;
  $("transformersDetail").textContent = libOk
    ? (cached ? `模型已缓存: ${s.transformers.model}` : `已安装库，模型未下载: ${s.transformers.model}`)
    : "npm install @huggingface/transformers";

  // Download section
  const showDownload = libOk && !cached && !loading;
  $("aiDownloadSection").style.display = showDownload ? "block" : "none";

  // Global badge + enable analyze button
  aiState.active = s.active;
  const ready = s.active !== "none";
  $("aiBadge").textContent = ready
    ? ({ ollama: "Ollama", transformers: "Transformers.js" }[s.active] ?? s.active)
    : "无后端";
  $("aiBadge").className = `badge ${ready ? "badge-open" : "badge-closed"}`;
  $("analyzeBtn").disabled = !ready;
}

function startDownload() {
  if (aiState.downloading) return;
  aiState.downloading = true;
  $("downloadModelBtn").disabled = true;
  $("downloadModelBtn").textContent = "下载中...";
  $("aiProgressWrap").style.display = "block";
  $("aiProgressFill").style.width = "0%";
  $("aiProgressLabel").textContent = "正在连接...";

  // Fire download
  api("/api/ai/setup/download", { method: "POST", body: "{}" }).catch(() => {});

  // Connect SSE for progress
  if (aiState.sse) { aiState.sse.close(); }
  const es = new EventSource("/api/ai/setup/progress");
  aiState.sse = es;

  es.onmessage = (evt) => {
    let e;
    try { e = JSON.parse(evt.data); } catch { return; }

    if (e.status === "progress" && typeof e.progress === "number") {
      $("aiProgressFill").style.width = `${e.progress.toFixed(1)}%`;
      const mb = e.total ? ` (${(e.loaded / 1048576).toFixed(1)} / ${(e.total / 1048576).toFixed(0)} MB)` : "";
      $("aiProgressLabel").textContent = `${e.file || "下载中"}  ${e.progress.toFixed(1)}%${mb}`;
    } else if (e.status === "ready") {
      $("aiProgressFill").style.width = "100%";
      $("aiProgressLabel").textContent = "模型已就绪！";
      addLog("sys", "", "Transformers.js 模型下载完成，AI 分析已就绪");
      aiState.downloading = false;
      es.close();
      setTimeout(() => loadAiStatus(), 800);
    } else if (e.status === "error") {
      $("aiProgressLabel").textContent = `下载失败: ${e.error || "未知错误"}`;
      addLog("err", "", `模型下载失败: ${e.error}`);
      aiState.downloading = false;
      $("downloadModelBtn").disabled = false;
      $("downloadModelBtn").textContent = "重试下载";
      es.close();
    }
  };

  es.onerror = () => {
    if (aiState.downloading) {
      $("aiProgressLabel").textContent = "SSE 连接断开";
      aiState.downloading = false;
      $("downloadModelBtn").disabled = false;
      $("downloadModelBtn").textContent = "重试下载";
    }
  };
}

$("aiRefreshStatus").addEventListener("click", loadAiStatus);

$("downloadModelBtn").addEventListener("click", startDownload);

$("aiTailFill").addEventListener("click", async () => {
  const alias = $("ioAlias").value.trim();
  if (!alias) { addLog("err", "", "请先在 I/O Test 中填写 alias"); return; }
  try {
    const { data } = await api(`/api/devices/${encodeURIComponent(alias)}/tail?max_bytes=4096`);
    $("aiDataInput").value = data.text || "(缓冲区为空)";
    addLog("sys", alias, `已抓取 ${fmtBytes(data.bytes)} tail 数据填入 AI 分析框`);
  } catch (e) {
    addLog("err", alias, `Tail 失败: ${e.text || e.message || JSON.stringify(e)}`);
  }
});

$("analyzeBtn").addEventListener("click", async () => {
  const data = $("aiDataInput").value.trim();
  if (!data) { addLog("err", "", "请填写要分析的数据"); return; }
  const alias   = $("ioAlias").value.trim();
  const context = $("aiContext").value.trim();
  const btn = $("analyzeBtn");
  btn.disabled = true;
  btn.textContent = "分析中...";
  addLog("sys", alias || "", "发送 AI 分析请求...");
  try {
    const { data: res } = await api("/api/ai/analyze", {
      method: "POST",
      body: JSON.stringify({ data, alias, context: context || undefined }),
    });
    addAiLog(alias || "", `[${res.backend} · ${res.model} · ${res.durationMs}ms]\n${res.analysis}`);
  } catch (e) {
    addLog("err", "", `AI 分析失败: ${e.error?.message || e.text || JSON.stringify(e)}`);
  } finally {
    btn.disabled = aiState.active === "none";
    btn.textContent = "AI 分析";
  }
});

/* ── Init ── */
$("token").value = getToken();
initSyncScroll();
addLog("sys", "", "BaudBridge Admin UI 已就绪");
reloadAll().then(() => addLog("sys", "", "初始化完成")).catch(e => addLog("err", "", JSON.stringify(e)));
loadAiStatus();
