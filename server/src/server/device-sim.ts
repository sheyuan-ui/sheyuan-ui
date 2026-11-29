/**
 * 手机设备模拟器：GET /device 返回。
 * 用手机浏览器打开，模拟一台头盔走完“注册 → 心跳 → 长轮询取指令 → 回执”。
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
  <small>这台页面就是一台头盔：注册 → 心跳 → 长轮询领指令 → 回执</small>
</header>
<main>
  <section>
    <h2>连接</h2>
    <label>服务地址<input id="base" placeholder="留空＝当前地址"></label>
    <label>设备编号<input id="device" value="helmet-01"></label>
    <label>设备令牌<input id="token" placeholder="服务端未设 HELMET_HUB_DEVICE_TOKEN 时留空"></label>
    <div class="row">
      <button class="primary" id="start">注册并开始</button>
      <button id="stop">停止</button>
      <span class="badge" id="conn">未连接</span>
    </div>
  </section>

  <section>
    <h2>设备状态</h2>
    <div class="grid">
      <div><span>任务态</span><b id="s-task">idle</b></div>
      <div><span>状态版本</span><b id="s-version">0</b></div>
      <div><span>电量</span><b id="s-battery">88%</b></div>
      <div><span>在线</span><b id="s-online">否</b></div>
    </div>
  </section>

  <section>
    <h2>收到的指令</h2>
    <p class="muted">长轮询每次等 25 秒；同一 command_id 只处理一次。</p>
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
  var tokenInput = document.getElementById("token");
  var autoInput = document.getElementById("auto");
  var conn = document.getElementById("conn");
  var cmdsEl = document.getElementById("cmds");
  var logEl = document.getElementById("log");

  var base = "";
  var deviceId = "";
  var token = "";
  var stateVersion = 0;
  var taskState = "idle";
  var battery = 88;
  var running = false;
  var hbTimer = null;
  var pollAbort = null;
  var polling = false;
  var seen = {};
  var outstanding = {};

  function log(text) {
    var line = new Date().toLocaleTimeString() + "  " + text;
    logEl.textContent = line + "\\n" + logEl.textContent;
  }

  function headers() {
    var h = { "content-type": "application/json" };
    if (token) h["X-Device-Token"] = token;
    return h;
  }

  function api(path, init) {
    return fetch(base + path, init).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) {
          throw new Error(body && body.message ? body.message : "HTTP " + res.status);
        }
        return body.data;
      });
    });
  }

  function render() {
    document.getElementById("s-task").textContent = taskState;
    document.getElementById("s-version").textContent = String(stateVersion);
    document.getElementById("s-battery").textContent = battery + "%";
    document.getElementById("s-online").textContent = running ? "是" : "否";
  }

  function setConn(text, tone) {
    conn.textContent = text;
    conn.className = "badge" + (tone ? " " + tone : "");
  }

  function heartbeatBody() {
    return {
      battery_pct: battery,
      wifi: { connected: true, ssid: "sim-wifi", rssi_dbm: -48 },
      hub_reachable: true,
      cloud_reachable: false,
      task_state: taskState,
      storage_free_bytes: 34359738368,
      state_version: stateVersion
    };
  }

  function heartbeat() {
    return api("/api/devices/" + encodeURIComponent(deviceId) + "/heartbeat", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(heartbeatBody())
    }).then(function (data) {
      stateVersion = data.state_version;
      taskState = data.task_state;
      render();
      return data;
    });
  }

  function startHeartbeat() {
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = setInterval(function () {
      if (!running) return;
      heartbeat().catch(function (e) {
        log("心跳失败：" + e.message);
      });
    }, 5000);
  }

  function actionLabel(action) {
    var map = {
      start_job: "开始任务",
      pause_job: "暂停任务",
      resume_job: "继续任务",
      end_job: "结束任务",
      snapshot: "抓拍",
      sync_time: "校时",
      reboot: "重启"
    };
    return map[action] || action;
  }

  function sceneLabel(scene) {
    return scene === "layer" ? "蛋鸡" : "肉鸡";
  }

  function applyAction(action) {
    if (action === "start_job") { taskState = "recording"; stateVersion += 1; }
    else if (action === "pause_job") { taskState = "paused"; stateVersion += 1; }
    else if (action === "resume_job") { taskState = "recording"; stateVersion += 1; }
    else if (action === "end_job") { taskState = "idle"; stateVersion += 1; }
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

  function ack(cmd, state, card) {
    if (card.dataset.done === "1") return;
    card.dataset.done = "1";
    if (state === "completed") applyAction(cmd.action);
    api("/api/commands/" + encodeURIComponent(cmd.command_id) + "/result", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ state: state, device_id: deviceId })
    }).then(function () {
      delete outstanding[cmd.command_id];
      log("回执 " + state + "：" + cmd.command_id);
      mark(card, state);
      if (state === "completed") {
        heartbeat().catch(function () {});
      }
      startPoll();
    }).catch(function (e) {
      card.dataset.done = "";
      log("回执失败：" + e.message);
    });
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
      b.onclick = function () { ack(cmd, pair[0], card); };
      btns.appendChild(b);
    });
    card.appendChild(btns);
    cmdsEl.insertBefore(card, cmdsEl.firstChild);
    return card;
  }

  function handleCommand(cmd) {
    if (seen[cmd.command_id]) {
      log("忽略重复指令：" + cmd.command_id);
      return;
    }
    seen[cmd.command_id] = true;
    outstanding[cmd.command_id] = true;
    log("收到指令：" + cmd.action + " " + cmd.command_id);
    var card = renderCommand(cmd);
    if (autoInput.checked) {
      setTimeout(function () { ack(cmd, "completed", card); }, 600);
    }
  }

  function startPoll() {
    if (!running || polling) return;
    // 上一条还没回执时继续轮询只会反复领到同一条，等执行完再取
    if (Object.keys(outstanding).length > 0) {
      setTimeout(startPoll, 800);
      return;
    }
    polling = true;
    pollAbort = new AbortController();
    api("/api/devices/" + encodeURIComponent(deviceId) + "/commands?wait=25", {
      headers: headers(),
      signal: pollAbort.signal
    }).then(function (data) {
      polling = false;
      if (!running) return;
      (data.commands || []).forEach(handleCommand);
      startPoll();
    }).catch(function (e) {
      polling = false;
      if (!running) return;
      if (e && e.name === "AbortError") return;
      log("取指令失败：" + e.message + "，3 秒后重试");
      setTimeout(function () { if (running) startPoll(); }, 3000);
    });
  }

  function start() {
    if (running) return;
    base = (baseInput.value || location.origin).replace(/\\/+$/, "");
    deviceId = deviceInput.value.trim();
    token = tokenInput.value.trim();
    if (!deviceId) {
      log("请先填设备编号");
      return;
    }
    running = true;
    render();
    setConn("连接中", "warn");
    api("/api/devices/register", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ device_id: deviceId, model: "sim-phone", firmware_version: "0.1.0" })
    }).then(function () {
      log("注册成功：" + deviceId);
      return heartbeat();
    }).then(function () {
      setConn("在线", "ok");
      startHeartbeat();
      startPoll();
    }).catch(function (e) {
      log("注册/心跳失败：" + e.message);
      running = false;
      render();
      setConn("失败", "bad");
    });
  }

  function stop() {
    running = false;
    polling = false;
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = null;
    if (pollAbort) pollAbort.abort();
    pollAbort = null;
    render();
    setConn("未连接");
    log("已停止");
  }

  document.getElementById("start").onclick = start;
  document.getElementById("stop").onclick = stop;
  render();
})();
</script>
</body>
</html>`;
