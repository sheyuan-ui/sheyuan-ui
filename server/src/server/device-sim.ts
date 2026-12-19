/**
 * 手机设备模拟器：GET /device 返回。
 * 用手机浏览器打开，模拟一台头盔走完“注册（HTTP）→ 长连接 hello → 每秒心跳 → 接收指令 → 回执”。
 * 页面 JS 不使用反引号与 ${}，避免提前截断外层模板字符串。
 */
export const DEVICE_SIM_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>设备模拟器</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 0; background: #f5f6f8; color: #1c2430; }
  header { padding: 14px 16px; background: #14213d; color: #fff; font-size: 16px; }
  header small { display: block; margin-top: 4px; font-size: 12px; opacity: .7; }
  main { padding: 12px; max-width: 720px; margin: 0 auto; }
  section { background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 12px; margin-bottom: 12px; }
  h2 { font-size: 13px; margin: 0 0 10px; color: #33415c; }
  label { display: block; font-size: 12px; color: #6b7686; margin-bottom: 8px; }
  input { width: 100%; margin-top: 4px; font-size: 14px; padding: 10px; border: 1px solid #c6ccd6; border-radius: 8px; }
  button { font-size: 14px; padding: 10px 14px; border: 1px solid #c6ccd6; border-radius: 8px; background: #fff; cursor: pointer; }
  button:active { background: #eef2f7; }
  button.primary { background: #14213d; color: #fff; border-color: #14213d; }
  button.danger { color: #a12626; border-color: #e0b4b4; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .grid div { background: #f7f8fa; border-radius: 8px; padding: 8px 10px; }
  .grid span { display: block; font-size: 11px; color: #6b7686; }
  .grid b { font-size: 15px; font-weight: 600; }
  .muted { color: #6b7686; font-size: 12px; }
  .cmd { border: 1px solid #e3e6ea; border-radius: 8px; padding: 10px; margin-top: 8px; }
  .cmd b { font-size: 14px; }
  .cmd .meta { font-size: 13px; margin-top: 4px; }
  .cmd .btns { display: flex; gap: 8px; margin-top: 8px; }
  .cmd .btns button { flex: 1; padding: 8px; font-size: 13px; }
  .cmd.done { opacity: .55; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 12px; background: #eef0f3; }
  .badge.ok { background: #e2f4e8; color: #1d7a3d; }
  .badge.warn { background: #fdf0dc; color: #9a6a12; }
  .badge.bad { background: #fbe3e3; color: #a12626; }
  #log { font-family: ui-monospace, Consolas, monospace; font-size: 11px; background: #101418; color: #cfe3cf; padding: 10px; border-radius: 8px; max-height: 200px; overflow: auto; white-space: pre-wrap; margin: 0; }
</style>
</head>
<body>
<header>
  设备模拟器
  <small>注册走 HTTP，之后只有一条长连接：hello → 每秒心跳 → 收指令 → 回执</small>
</header>
<main>
  <section>
    <h2>连接</h2>
    <label>服务地址<input id="base" placeholder="留空＝当前地址"></label>
    <label>设备编号<input id="device" value="helmet-01"></label>
    <label>设备码<input id="code" type="password" autocomplete="off" placeholder="先由管理员在「设置」登记设备码"></label>
    <div class="row">
      <button class="primary" id="start">注册并连接</button>
      <button id="stop">断开</button>
      <span class="badge" id="conn">未连接</span>
    </div>
    <p class="muted" style="margin:10px 0 0">注册仍走 HTTP；随后连接 /device 长连接，设备码只放在 hello 报文里，不写进地址栏。</p>
  </section>

  <section>
    <h2>设备状态</h2>
    <div class="grid">
      <div><span>任务态</span><b id="s-task">idle</b></div>
      <div><span>状态版本</span><b id="s-version">0</b></div>
      <div><span>电量</span><b id="s-battery">88%</b></div>
      <div><span>在线</span><b id="s-online">否</b></div>
      <div><span>心跳间隔</span><b id="s-interval">1000 ms</b></div>
    </div>
    <div class="row" style="margin-top:8px">
      <button id="stopRecording" class="danger">停止录制（设备端）</button>
    </div>
    <label style="margin-top:8px">故障快照（逗号分隔，留空＝无故障）<input id="faults" placeholder="camera_lost, storage_fail"></label>
    <button id="applyFaults">上报故障快照</button>
    <p class="muted">本页模拟状态和算法报文，不调用手机摄像头；手机请保持前台、不要锁屏。</p>
  </section>

  <section>
    <h2>算法帧链路（模拟数据）</h2>
    <button id="sendFrame">发送一帧</button>
    <label style="margin-top:8px"><input type="checkbox" id="frames" style="width:auto"> 作业录制期间每秒发送 5 帧模拟结果</label>
    <p class="muted" id="frameStatus">已发送 0 帧；在电脑验证台订阅此设备可观察实时转发。此测试不含 HLS。</p>
  </section>

  <section>
    <h2>最终评分及断线补传</h2>
    <label>评分所属 job_id<input id="scoreJob" placeholder="收到开始指令后自动填写；断线后仍保留"></label>
    <label>模拟总分（0～100）<input id="score" type="number" min="0" max="100" step="0.1" value="86.5"></label>
    <button id="queueScore">保存并提交一份评分</button>
    <label style="margin-top:8px"><input type="checkbox" id="dropAck" style="width:auto"> 模拟丢弃下一次 summary_ack 并断开</label>
    <p class="muted" id="scoreStatus">待确认评分：0</p>
    <p class="muted">评分先保存在本机浏览器，匹配确认后才删除。重连或刷新后以原幂等键补传；隐私模式、清理网站数据或更换地址不保证保留。重复点击提交代表重新评分。</p>
  </section>

  <section>
    <h2>收到的指令</h2>
    <p class="muted">服务端经长连接推送；同一 command_id 只处理一次。</p>
    <label style="display:flex;gap:8px;align-items:center;color:#1c2430">
      <input type="checkbox" id="auto" checked style="width:auto;margin:0"> 收到后自动完成（模拟设备执行）
    </label>
    <div id="cmds"></div>
  </section>

  <section>
    <h2>日志</h2>
    <pre id="log"></pre>
  </section>
</main>
<script>
(function () {
  var baseInput = document.getElementById("base");
  var deviceInput = document.getElementById("device");
  var codeInput = document.getElementById("code");
  var autoInput = document.getElementById("auto");
  var conn = document.getElementById("conn");
  var cmdsEl = document.getElementById("cmds");
  var logEl = document.getElementById("log");

  var base = "";
  var wsBase = "";
  var deviceId = "";
  var deviceCode = "";
  var active = false;
  var socket = null;
  var connected = false;
  var kicked = false;
  var helloFailed = false;
  var stateVersion = 0;
  var taskStateVersion = 0;
  var taskState = "idle";
  var battery = 88;
  var heartbeatTimer = null;
  var heartbeatInterval = 1000;
  var reconnectTimer = null;
  var reconnectAttempt = 0;
  var handled = {};
  var cards = {};
  var faults = [];
  var currentJobId = null;
  var recordingOrigin = 0;
  var frameId = 0;
  var frameTimer = null;
  var summaryTimer = null;
  var summaryQueue = [];
  var summaryFlight = null;
  var summarySentAt = 0;
  var clockOffset = 0;
  var stopRecordingTimer = null;
  var lampSeq = 0;

  function storageKey() { return "helmet.sim.scores:" + base + ":" + deviceId; }
  function persistScores() {
    try { localStorage.setItem(storageKey(), JSON.stringify(summaryQueue)); return true; }
    catch (e) { log("本地评分保存失败，停止提交，请检查浏览器存储权限"); return false; }
  }
  function loadScores() {
    try {
      summaryQueue = JSON.parse(localStorage.getItem(storageKey()) || "[]");
      if (!Array.isArray(summaryQueue)) summaryQueue = [];
      var savedJob = localStorage.getItem(storageKey() + ":job");
      document.getElementById("scoreJob").value = savedJob || "";
    } catch (e) { summaryQueue = []; log("无法读取评分队列，请检查浏览器存储"); }
    renderScores();
  }
  function renderScores() {
    document.getElementById("scoreStatus").textContent = "本地保留评分：" + summaryQueue.length +
      "；待人工核对：" + summaryQueue.filter(function (x) { return x.review; }).length;
  }
  function pumpSummary() {
    if (!connected) return;
    var entry = summaryQueue.find(function (x) { return !x.review; });
    if (!entry || (summaryFlight && Date.now() - summarySentAt < 5000)) return;
    summaryFlight = entry.body;
    summarySentAt = Date.now();
    send(entry.body);
    log("提交评分，沿用幂等键 " + entry.body.idempotency_key);
  }
  function queueScore() {
    if (!base || !deviceId) { log("请先注册并连接一次以确定评分归属"); return; }
    var job = document.getElementById("scoreJob").value.trim();
    var raw = document.getElementById("score").value;
    var score = Number(raw);
    if (!job || raw.trim() === "" || !Number.isFinite(score) || score < 0 || score > 100) {
      log("job_id 必填，总分须为 0～100"); return;
    }
    var id = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = Math.floor(Math.random() * 16); return (c === "x" ? r : (r & 3) | 8).toString(16);
    });
    summaryQueue.push({ body: { type: "summary", job_id: job, total_score: score, idempotency_key: id } });
    if (!persistScores()) { summaryQueue.pop(); return; }
    renderScores(); pumpSummary();
  }
  function sendFrame() {
    if (!connected || taskState !== "recording" || !currentJobId) return;
    var body = { type: "frame", job_id: currentJobId, frame_id: frameId,
      frame_time_ms: Math.max(0, Math.floor(performance.now() - recordingOrigin)),
      models: [
        { model_id: "sim-chicken", result: { status: "ok", message: null, detections: [] } },
        { model_id: "sim-hand", result: { status: "ok", message: null, hands: [] } }
      ] };
    if (send(body)) frameId += 1;
    document.getElementById("frameStatus").textContent = "已发送 " + frameId + " 帧模拟空检测结果；非真实视频/算法。";
  }
  function idleAfterDisconnect() {
    if (stopRecordingTimer) clearTimeout(stopRecordingTimer);
    stopRecordingTimer = null;
    if (taskState !== "idle") { taskState = "idle"; stateVersion += 1; taskStateVersion += 1; }
    currentJobId = null;
    summaryFlight = null;
  }

  function log(text) {
    var line = new Date().toLocaleTimeString() + "  " + text;
    logEl.textContent = line + "\\n" + logEl.textContent;
  }

  function render() {
    document.getElementById("s-task").textContent = taskState;
    document.getElementById("s-version").textContent = String(stateVersion);
    document.getElementById("s-battery").textContent = battery + "%";
    document.getElementById("s-online").textContent = connected ? "是" : "否";
    document.getElementById("s-interval").textContent = heartbeatInterval + " ms";
    document.getElementById("stopRecording").disabled =
      !connected || taskState === "idle" || taskState === "stopping";
  }

  function setConn(text, tone) {
    conn.textContent = text;
    conn.className = "badge" + (tone ? " " + tone : "");
  }

  function trimSlashes(value) {
    var out = value;
    while (out.length > 0 && out.charAt(out.length - 1) === "/") {
      out = out.slice(0, out.length - 1);
    }
    return out;
  }

  function normalizeBase(raw) {
    var value = trimSlashes((raw || location.origin).trim());
    if (value.indexOf("http://") !== 0 && value.indexOf("https://") !== 0) {
      value = "http://" + value;
    }
    return value;
  }

  function toWsBase(value) {
    if (value.indexOf("https://") === 0) return "wss://" + value.slice(8);
    if (value.indexOf("http://") === 0) return "ws://" + value.slice(7);
    return value;
  }

  function heartbeatBody() {
    lampSeq += 1;
    return {
      type: "heartbeat",
      battery_pct: battery,
      wifi: { connected: true, ssid: "sim-wifi", rssi_dbm: -48 },
      hub_reachable: true,
      cloud_reachable: false,
      task_state: taskState,
      faults: faults,
      storage_free_bytes: 34359738368,
      storage_total_bytes: 68719476736,
      board_mem_available_mb: 5120,
      board_cpu_load_pct: 38.5,
      board_platform: "LubanCat5",
      power_last_session_closed: true,
      storage_mounted: true,
      storage_readonly: false,
      lamp_send_ok: true,
      lamp_last_code: "GREEN_SLOW",
      lamp_effect: "green_slow",
      lamp_seq: lampSeq,
      lamp_lit: true,
      lamp_color: "green",
      screen_heartbeat_ok: true,
      screen_last_ack_age_ms: 210,
      screen_hb_missed: 0,
      camera_node_map: "/dev/video0=左目,/dev/video2=右目",
      camera_opened_left: true,
      camera_opened_right: true,
      camera_frame_ts_mono_ns: String(Date.now()) + "000000",
      camera_ts_source: "monotonic",
      power_normal_off: false,
      power_force_off: null,
      audio_path_ok: true,
      audio_last_play_ok: true,
      audio_last_play_code: "OK",
      audio_hp_plugged: false,
      network_provision_state: "provisioned",
      state_version: stateVersion,
      task_state_version: taskStateVersion,
      last_seen: new Date().toISOString()
    };
  }

  function sendOn(sock, message) {
    if (!sock || sock.readyState !== 1) return false;
    try {
      sock.send(JSON.stringify(message));
      return true;
    } catch (e) {
      return false;
    }
  }

  function send(message) {
    return sendOn(socket, message);
  }

  function sendHeartbeat() {
    if (!connected) return;
    send(heartbeatBody());
  }

  function startHeartbeat(interval) {
    stopHeartbeat();
    if (interval > 0) heartbeatInterval = interval;
    heartbeatTimer = setInterval(sendHeartbeat, heartbeatInterval);
    render();
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function actionLabel(action) {
    var map = {
      start_job: "开始任务",
      pause_job: "暂停任务",
      resume_job: "继续任务",
      end_job: "结束任务",
      snapshot: "抓拍",
      sync_time: "校时",
      reboot: "重启",
      announce_score: "播报评分"
    };
    return map[action] || action;
  }

  function sceneLabel(scene) {
    return scene === "layer" ? "蛋鸡" : "肉鸡";
  }

  function applyAction(action, cmd) {
    if (action === "start_job") {
      currentJobId = cmd.job_id;
      document.getElementById("scoreJob").value = cmd.job_id;
      try { localStorage.setItem(storageKey() + ":job", cmd.job_id); } catch (e) {}
      recordingOrigin = performance.now(); frameId = 0;
      taskState = "recording"; stateVersion += 1; taskStateVersion += 1;
    }
    else if (action === "pause_job") { taskState = "paused"; stateVersion += 1; taskStateVersion += 1; }
    else if (action === "resume_job") { taskState = "recording"; stateVersion += 1; taskStateVersion += 1; }
    else if (action === "end_job") { taskState = "idle"; currentJobId = null; stateVersion += 1; taskStateVersion += 1; }
    render();
  }

  function mark(card, state) {
    card.className = "cmd done";
    var tag = card.querySelector(".result");
    if (tag) {
      tag.textContent = state;
      tag.className = "badge " + (state === "completed" ? "ok" : "bad");
    }
  }

  function sendResult(cmd, state, card) {
    if (!connected || cmd.originSocket !== socket) return;
    if (handled[cmd.command_id]) return;
    var code = state === "completed" ? null : "DEVICE_REJECTED";
    if (state === "completed") {
      if (Date.parse(cmd.expires_at) <= Date.now() + clockOffset) { state = "rejected"; code = "COMMAND_EXPIRED"; }
      else if (cmd.expected_task_state_version != null && cmd.expected_task_state_version !== taskStateVersion) { state = "rejected"; code = "CONFLICT"; }
      else if (cmd.action === "start_job" && taskState !== "idle") { state = "rejected"; code = "BUSY"; }
    }
    var ok = send({
      type: "command_result",
      command_id: cmd.command_id,
      state: state,
      code: code,
      message: state === "completed" ? null : "模拟设备未执行",
      finished_at: new Date().toISOString()
    });
    if (!ok) {
      log("回执发送失败：连接已断开");
      return;
    }
    handled[cmd.command_id] = true;
    mark(card, state);
    log("回执 " + state + "：" + cmd.command_id);
    if (state === "completed") {
      applyAction(cmd.action, cmd);
      // 状态已变，立即补一次心跳，不等下一个周期
      sendHeartbeat();
    }
  }

  function renderCommand(cmd) {
    var card = document.createElement("div");
    card.className = "cmd";

    var title = document.createElement("div");
    title.className = "row";
    var name = document.createElement("b");
    name.textContent = actionLabel(cmd.action);
    var result = document.createElement("span");
    result.className = "badge result";
    result.textContent = "accepted";
    title.appendChild(name);
    title.appendChild(result);
    card.appendChild(title);

    if (cmd.job) {
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = cmd.job.farm_name + " / " + cmd.job.house_name + " · 批次 " +
        cmd.job.batch_id + " · " + sceneLabel(cmd.job.scenario) + " · " + cmd.job.owner_name;
      card.appendChild(meta);
      var id = document.createElement("div");
      id.className = "muted";
      id.textContent = "任务 " + cmd.job.job_id + " · 下发 " + cmd.job.dispatched_at;
      card.appendChild(id);
    } else {
      var none = document.createElement("div");
      none.className = "muted";
      none.textContent = "不属于任务：" + cmd.command_id;
      card.appendChild(none);
    }

    var btns = document.createElement("div");
    btns.className = "btns";
    [["completed", "完成"], ["rejected", "拒绝"], ["failed", "失败"]].forEach(function (pair) {
      var b = document.createElement("button");
      b.textContent = pair[1];
      if (pair[0] === "completed") b.className = "primary";
      b.onclick = function () { sendResult(cmd, pair[0], card); };
      btns.appendChild(b);
    });
    card.appendChild(btns);
    cmdsEl.insertBefore(card, cmdsEl.firstChild);
    return card;
  }

  function handleCommand(cmd) {
    if (!cmd || !cmd.command_id) return;
    cmd.originSocket = socket;
    if (handled[cmd.command_id]) {
      log("忽略重复指令：" + cmd.command_id);
      return;
    }
    var card = cards[cmd.command_id];
    if (card) {
      // 断线后重推同一条且还没回执：补发回执
      log("重推未回执指令：" + cmd.command_id);
      if (autoInput.checked) sendResult(cmd, "completed", card);
      return;
    }
    log("收到指令：" + cmd.action + " " + cmd.command_id);
    card = renderCommand(cmd);
    cards[cmd.command_id] = card;
    if (autoInput.checked) {
      setTimeout(function () { sendResult(cmd, "completed", card); }, 600);
    }
  }

  function scheduleReconnect() {
    if (!active || reconnectTimer) return;
    var attempt = reconnectAttempt;
    reconnectAttempt += 1;
    var baseMs = Math.min(30000, 1000 * Math.pow(2, Math.min(attempt, 5)));
    var jitter = 0.8 + Math.random() * 0.4;
    var delay = Math.round(baseMs * jitter);
    setConn("重连中 " + Math.ceil(delay / 1000) + " 秒", "warn");
    log("将在 " + Math.ceil(delay / 1000) + " 秒后重连");
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleServerMessage(message) {
    if (!message || typeof message !== "object") return;
    var type = message.type;

    if (type === "hello_ok") {
      connected = true;
      reconnectAttempt = 0;
      helloFailed = false;
      if (typeof message.state_version === "number" && message.state_version >= 0) {
        stateVersion = Math.max(stateVersion, message.state_version) + 1;
      }
      if (typeof message.task_state_version === "number" && message.task_state_version >= 0) {
        taskStateVersion = Math.max(taskStateVersion, message.task_state_version) + 1;
      }
      clockOffset = Date.parse(message.server_time) - Date.now();
      setConn("在线", "ok");
      startHeartbeat(typeof message.heartbeat_interval_ms === "number" ? message.heartbeat_interval_ms : 1000);
      log("握手成功，心跳 " + heartbeatInterval + " ms，状态版本 " + stateVersion);
      sendHeartbeat();
      pumpSummary();
      return;
    }

    if (type === "hello_err") {
      helloFailed = true;
      active = false;
      setConn("失败", "bad");
      log("握手失败 " + (message.code || "") + "：" + (message.message || ""));
      return;
    }

    if (type === "command") {
      handleCommand(message);
      return;
    }

    if (type === "kick") {
      kicked = true;
      active = false;
      setConn("被替换", "bad");
      log("收到 kick：" + (message.reason || ""));
      return;
    }

    if (type === "error") {
      log("服务端错误 " + (message.code || "") + "：" + (message.message || ""));
      if (summaryFlight && ["CONFLICT", "NOT_FOUND", "INVALID_ARGUMENT"].indexOf(message.code) !== -1) {
        summaryQueue.forEach(function (entry) {
          if (entry.body.idempotency_key === summaryFlight.idempotency_key) entry.review = true;
        });
        persistScores(); summaryFlight = null; renderScores();
        log("错误未带请求关联信息，待确认评分保守保留并暂停，需人工核对");
      }
      return;
    }
    if (type === "summary_ack") {
      if (document.getElementById("dropAck").checked) {
        document.getElementById("dropAck").checked = false;
        log("测试：已丢弃 summary_ack，本地评分保留；请重新注册并连接");
        stop(); return;
      }
      summaryQueue = summaryQueue.filter(function (entry) {
        var b = entry.body;
        return !(b.idempotency_key === message.idempotency_key && b.job_id === message.job_id && b.total_score === message.total_score);
      });
      persistScores(); summaryFlight = null; renderScores();
      log("收到 summary_ack，总分 " + message.total_score + "，版本 " + message.score_version);
      return;
    }
  }

  function connect() {
    if (!active) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    setConn("连接中", "warn");
    var sock;
    try {
      sock = new WebSocket(wsBase + "/device");
    } catch (e) {
      log("无法建立长连接：" + e.message);
      scheduleReconnect();
      return;
    }
    socket = sock;

    sock.onopen = function () {
      log("长连接已建立，发送 hello");
      sendOn(sock, {
        type: "hello",
        device_id: deviceId,
        device_code: deviceCode,
        model: "sim-phone",
        firmware_version: "0.1.0"
      });
    };

    sock.onmessage = function (event) {
      if (socket !== sock) return;
      var message;
      try {
        message = JSON.parse(event.data);
      } catch (e) {
        log("收到无法解析的消息");
        return;
      }
      handleServerMessage(message);
    };

    sock.onclose = function () {
      if (socket !== sock) return;
      if (socket === sock) socket = null;
      connected = false;
      idleAfterDisconnect();
      stopHeartbeat();
      render();
      if (!active) {
        if (!kicked && !helloFailed) setConn("未连接");
        return;
      }
      setConn("断开", "bad");
      scheduleReconnect();
    };

    sock.onerror = function () {
      // 关闭事件统一处理重连
    };
  }

  function resetSessionState() {
    stateVersion = 0;
    taskStateVersion = 0;
    taskState = "idle";
    currentJobId = null;
    handled = {};
    cards = {};
    cmdsEl.innerHTML = "";
  }

  function start() {
    if (active) return;
    base = normalizeBase(baseInput.value);
    wsBase = toWsBase(base);
    deviceId = deviceInput.value.trim();
    deviceCode = codeInput.value.trim().toUpperCase();
    if (!deviceId) {
      log("请先填设备编号");
      return;
    }
    if (!deviceCode) {
      log("请先填设备码（先在「设置」登记）");
      return;
    }
    resetSessionState();
    loadScores();
    active = true;
    kicked = false;
    helloFailed = false;
    reconnectAttempt = 0;
    setConn("注册中", "warn");
    render();

    fetch(base + "/api/devices/register", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Device-Code": deviceCode },
      body: JSON.stringify({ device_id: deviceId, model: "sim-phone", firmware_version: "0.1.0" })
    }).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) {
          throw new Error(body && body.message ? body.message : "HTTP " + res.status);
        }
        return body.data;
      });
    }).then(function () {
      log("注册成功：" + deviceId);
      connect();
    }).catch(function (e) {
      log("注册失败：" + e.message);
      active = false;
      setConn("失败", "bad");
      render();
    });
  }

  function stopRecording() {
    if (!connected || taskState === "idle" || taskState === "stopping") return;
    taskState = "stopping";
    stateVersion += 1;
    taskStateVersion += 1;
    render();
    log("设备端停止录制");
    sendHeartbeat();
    stopRecordingTimer = setTimeout(function () {
      stopRecordingTimer = null;
      if (!connected) return;
      taskState = "idle";
      currentJobId = null;
      stateVersion += 1;
      taskStateVersion += 1;
      render();
      sendHeartbeat();
    }, 800);
  }

  function stop() {
    active = false;
    kicked = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    stopHeartbeat();
    connected = false;
    idleAfterDisconnect();
    if (socket) {
      try { socket.close(1000, "user stop"); } catch (e) {}
      socket = null;
    }
    render();
    setConn("未连接");
    log("已断开");
  }

  document.getElementById("start").onclick = start;
  document.getElementById("stop").onclick = stop;
  document.getElementById("stopRecording").onclick = stopRecording;
  document.getElementById("queueScore").onclick = queueScore;
  document.getElementById("sendFrame").onclick = sendFrame;
  document.getElementById("applyFaults").onclick = function () {
    faults = document.getElementById("faults").value.split(",").map(function (x) { return x.trim(); }).filter(Boolean);
    stateVersion += 1; sendHeartbeat(); render();
  };
  summaryTimer = setInterval(pumpSummary, 1000);
  frameTimer = setInterval(function () { if (document.getElementById("frames").checked) sendFrame(); }, 200);
  render();
})();
</script>
</body>
</html>`;
