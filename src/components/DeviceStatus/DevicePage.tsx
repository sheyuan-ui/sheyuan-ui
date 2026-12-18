import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { styled } from "@mui/material/styles";
import { HUD } from "../../theme/theme";
import { useNotification } from "../../contexts/NotificationContext";
import AsyncState from "../AsyncState/AsyncState";
import { API_BASE, USE_MOCK } from "../../api/client";
import {
  displayState,
  fetchDeviceSessions,
  useDevicesFeed,
  type DeviceSummary,
} from "../../api/useDevices";
import { fetchEvents } from "../../api/events";
import { fetchJob } from "../../api/jobs";
import { useRequest } from "../../api/useRequest";
import { useLiveStream } from "../../player/useLiveStream";
import type { PlayerPhase } from "../../player/whep";
import { useAlgorithmFrames } from "../../algo/useAlgorithmFrames";
import { paintDetections, paintHands } from "../../detect/overlay";
import { algoWsUrl } from "../../config/runtime";
import { paintCrop } from "../VideoPanel/HandView";
import type {
  DeviceStateReason,
  DeviceStatus,
  DeviceTaskState,
  Event,
  ReviewConclusion,
  Session,
} from "../../contracts/types";
import { mockDeviceStatus } from "../../contracts/mock";

type Phase = "running" | "online" | "offline" | "fault";
type Tone = "ok" | "gold" | "cyan" | "danger" | "dim";

const MONO = '"Roboto Mono", "Consolas", monospace';

const TONE_COLOR: Record<Tone, string> = {
  ok: HUD.ok,
  gold: HUD.gold,
  cyan: HUD.cyan,
  danger: HUD.danger,
  dim: HUD.textDim,
};

const PHASE_META: Record<Phase, { label: string; tone: Tone; hint: string }> = {
  running: { label: "运行中", tone: "ok", hint: "实时画面 · 任务执行中" },
  online: { label: "在线", tone: "cyan", hint: "在线待命 · 暂未下发任务" },
  offline: { label: "离线", tone: "dim", hint: "最后数据保留 · 非实时" },
  fault: { label: "故障", tone: "danger", hint: "故障停机 · 最后数据保留" },
};


/** 单路预览可切换的三路画面来源 */
type Channel = "left" | "right" | "effect";

const CHANNEL_LABEL: Record<Channel, string> = {
  left: "左目",
  right: "右目",
  effect: "手部图",
};

const STREAM_PHASE_LABEL: Record<PlayerPhase, string> = {
  idle: "未连接",
  connecting: "连接中",
  live: "已连接",
  stalled: "信号中断",
  failed: "不可用",
};

interface RecentEvent {
  at: string;
  action: string;
  result: string;
  tone: Tone;
}

/** 设备历史任务记录：详情页只展示最近三次 */
interface TaskRecord {
  sessionId?: string;
  /** 任务名称 = 下发时刻-设备号 */
  name: string;
  operator: string;
  start: string;
  events: number;
  score: number | null;
}

interface ManagedDevice {
  id: string;
  /** 现场位置，如「A3 栋东侧」 */
  alias: string;
  paired: boolean;
  phase: Phase;
  battery: number | null;
  /** Wi-Fi 信号强度，dBm */
  rssi: number | null;
  heartbeatAgo: string;
  /** 最后一次心跳的绝对时间；在线时留空 */
  heartbeatAt: string;
  task: string;
  /** AI 暂评分；未执行任务的设备为空 */
  score: number | null;
  reviewPending: number;
  videoAt: string;
  pendingFiles: number;
  pendingSize: string;
  recentEvents: RecentEvent[];
  /** 最近三次任务记录，新的在前 */
  sessions: TaskRecord[];
  fault?: string;
  /** 以下字段来自服务端快照，仅真实数据源提供；演示设备由 HARDWARE 表兜底 */
  faults?: string[] | null;
  cloudReachable?: boolean | null;
  wifiSsid?: string | null;
  storageFreeBytes?: number | null;
  storageTotalBytes?: number | null;
  boardMemAvailableMb?: number | null;
  boardCpuLoadPct?: number | null;
  boardPlatform?: string | null;
  powerLastSessionClosed?: boolean | null;
  storageMounted?: boolean | null;
  storageReadonly?: boolean | null;
  lampSendOk?: boolean | null;
  lampLastCode?: string | null;
  lampEffect?: string | null;
  lampSeq?: number | null;
  lampLit?: boolean | null;
  lampColor?: string | null;
  screenHeartbeatOk?: boolean | null;
  screenLastAckAgeMs?: number | null;
  screenHbMissed?: number | null;
  model?: string | null;
  firmwareVersion?: string | null;
  wifiConnected?: boolean | null;
  cameraNodeMap?: string | null;
  cameraOpenedLeft?: boolean | null;
  cameraOpenedRight?: boolean | null;
  powerNormalOff?: boolean | null;
  powerForceOff?: boolean | null;
  audioPathOk?: boolean | null;
  audioLastPlayOk?: boolean | null;
  audioLastPlayCode?: string | null;
  audioHpPlugged?: boolean | null;
  networkProvisionState?: string | null;
}

const INITIAL_DEVICES: ManagedDevice[] = [
  {
    id: "头盔-01",
    alias: "A3 栋东侧",
    paired: true,
    phase: "running",
    battery: 86,
    rssi: -52,
    heartbeatAgo: "1s 前",
    heartbeatAt: "",
    task: "运行中",
    score: 78,
    reviewPending: 2,
    videoAt: "2 秒前",
    pendingFiles: 2,
    pendingSize: "3.2GB",
    recentEvents: [
      { at: "10:41:07", action: "抓取", result: "合规", tone: "ok" },
      { at: "10:40:52", action: "转移", result: "待复核", tone: "gold" },
      { at: "10:39:31", action: "抓取", result: "不可评估", tone: "dim" },
    ],
    sessions: [
      { name: "20261124-1002-01", operator: "张三", start: "今日 10:02", events: 24, score: 78 },
      { name: "20261123-1540-01", operator: "李四", start: "昨日 15:40", events: 31, score: 84 },
      { name: "20261121-0912-01", operator: "张三", start: "11-21 09:12", events: 18, score: 81 },
    ],
  },
  {
    id: "头盔-02",
    alias: "A3 栋西侧",
    paired: true,
    phase: "online",
    battery: 64,
    rssi: -61,
    heartbeatAgo: "1s 前",
    heartbeatAt: "",
    task: "空闲",
    score: null,
    reviewPending: 0,
    videoAt: "刚刚",
    pendingFiles: 0,
    pendingSize: "0",
    recentEvents: [],
    sessions: [
      { name: "20261123-1620-02", operator: "李四", start: "昨日 16:20", events: 20, score: 86 },
      { name: "20261122-0845-02", operator: "张三", start: "11-22 08:45", events: 27, score: 82 },
      { name: "20261121-1402-02", operator: "李四", start: "11-21 14:02", events: 15, score: 79 },
    ],
  },
  {
    id: "头盔-03",
    alias: "B1 栋",
    paired: true,
    phase: "offline",
    battery: null,
    rssi: null,
    heartbeatAgo: "3 分 12 秒前",
    heartbeatAt: "10:48:02",
    task: "已离线",
    score: null,
    reviewPending: 0,
    videoAt: "10:48:02",
    pendingFiles: 1,
    pendingSize: "812MB",
    recentEvents: [],
    sessions: [
      { name: "20261124-0948-03", operator: "王五", start: "今日 09:48", events: 12, score: 74 },
      { name: "20261123-1035-03", operator: "张三", start: "昨日 10:35", events: 22, score: 80 },
      { name: "20261122-1518-03", operator: "王五", start: "11-22 15:18", events: 16, score: 77 },
    ],
  },
  {
    id: "头盔-04",
    alias: "B2 栋",
    paired: true,
    phase: "fault",
    battery: null,
    rssi: null,
    heartbeatAgo: "刚刚",
    heartbeatAt: "",
    task: "故障停机",
    score: null,
    reviewPending: 0,
    videoAt: "4.2s",
    pendingFiles: 5,
    pendingSize: "6.8GB",
    recentEvents: [],
    sessions: [
      { name: "20261124-1040-04", operator: "张三", start: "今日 10:40", events: 9, score: 71 },
      { name: "20261123-1305-04", operator: "李四", start: "昨日 13:05", events: 25, score: 83 },
      { name: "20261122-0930-04", operator: "张三", start: "11-22 09:30", events: 21, score: 80 },
    ],
    fault: "写盘失败 3 次 · 存储只读",
  },
];

/** 单路详情的硬件信号读数（演示数据；电量按设备实测值，读不到显示 --） */
interface HardwareReading {
  clock: string;
  temp: string;
  infer: string;
  frameAge: string;
  fps: string;
  drop: string;
  inet: string;
  latency: string;
  firstFrame: string;
  shutdown: string;
  free: string;
  writeFails: string;
}

const HARDWARE: Record<string, HardwareReading> = {
  "头盔-01": {
    clock: "已同步",
    temp: "46.8 ℃",
    infer: "38 ms",
    frameAge: "0.3 s",
    fps: "30.0 fps",
    drop: "0.02%",
    inet: "可达",
    latency: "165 ms",
    firstFrame: "0.8 s",
    shutdown: "正常",
    free: "41.6 GB · 65%",
    writeFails: "0",
  },
  "头盔-02": {
    clock: "已同步",
    temp: "41.2 ℃",
    infer: "36 ms",
    frameAge: "--",
    fps: "--",
    drop: "--",
    inet: "可达",
    latency: "--",
    firstFrame: "--",
    shutdown: "正常",
    free: "47.9 GB · 75%",
    writeFails: "0",
  },
  "头盔-03": {
    clock: "--",
    temp: "--",
    infer: "--",
    frameAge: "--",
    fps: "--",
    drop: "--",
    inet: "不可达",
    latency: "--",
    firstFrame: "--",
    shutdown: "未知",
    free: "--",
    writeFails: "--",
  },
  "头盔-04": {
    clock: "已同步",
    temp: "62.4 ℃",
    infer: "--",
    frameAge: "4.2 s",
    fps: "0 fps",
    drop: "--",
    inet: "不可达",
    latency: "--",
    firstFrame: "--",
    shutdown: "异常",
    free: "6.1 GB · 9%",
    writeFails: "3",
  },
};

const EMPTY_READING: HardwareReading = {
  clock: "--",
  temp: "--",
  infer: "--",
  frameAge: "--",
  fps: "--",
  drop: "--",
  inet: "--",
  latency: "--",
  firstFrame: "--",
  shutdown: "--",
  free: "--",
  writeFails: "--",
};

const reachText = (value: boolean | null | undefined): string =>
  value === null || value === undefined ? "--" : value ? "可达" : "不可达";

const formatBytes = (bytes: number): string => {
  const gb = bytes / 1024 ** 3;
  return `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
};

const formatStorage = (
  freeBytes: number | null | undefined,
  totalBytes: number | null | undefined,
): string => {
  if (freeBytes === null || freeBytes === undefined) return "--";
  if (totalBytes === null || totalBytes === undefined || totalBytes <= 0) {
    return formatBytes(freeBytes);
  }
  const pct = Math.round((freeBytes / totalBytes) * 100);
  return `${formatBytes(freeBytes)} / ${formatBytes(totalBytes)} · ${pct}%`;
};

/** 演示设备读预置表，真实设备只展示接口确实提供的项，其余保持 -- */
const readingFor = (device: ManagedDevice): HardwareReading => {
  const preset = HARDWARE[device.id];
  if (preset) return preset;
  return {
    ...EMPTY_READING,
    inet: reachText(device.cloudReachable),
    free: formatStorage(device.storageFreeBytes, device.storageTotalBytes),
  };
};

interface SignalItem {
  label: string;
  value: string;
  tone?: Tone;
}

interface SignalGroup {
  key: string;
  label: string;
  items: SignalItem[];
}

const readingNum = (text: string) => {
  const n = Number.parseFloat(text);
  return Number.isFinite(n) ? n : null;
};
const badValue = (value: string, bad: string, tone: Tone): Tone | undefined =>
  value === "--" ? "dim" : value === bad ? tone : undefined;

const boolText = (value: boolean | null | undefined, yes: string, no: string): string =>
  value === null || value === undefined ? "--" : value ? yes : no;
const numText = (value: number | null | undefined, unit = ""): string =>
  value === null || value === undefined ? "--" : `${value}${unit}`;
const textValue = (value: string | null | undefined): string =>
  value === null || value === undefined || value === "" ? "--" : value;

/** 设备没发的信号整行去掉，整组为空则该组不出现，避免真实设备显示一片 -- */
const presentOnly = (items: SignalItem[]): SignalItem[] =>
  items.filter((item) => item.value !== "--");

/**
 * 单台设备的信号清单：类别按固定顺序排列。
 * 演示设备展示预置表里的计算板/相机/推流信号；
 * 真实设备只展示心跳确实带回的信号，没发的组不出现。
 */
const signalGroupsFor = (device: ManagedDevice): SignalGroup[] => {
  const preset = HARDWARE[device.id];
  const h = readingFor(device);
  const freePct = h.free.includes("·") ? readingNum(h.free.split("·")[1]) : null;
  const groups: SignalGroup[] = [];

  const boardItems = presentOnly([
    { label: "型号", value: textValue(device.model) },
    { label: "平台", value: textValue(device.boardPlatform) },
    { label: "固件版本", value: textValue(device.firmwareVersion) },
    { label: "CPU 负载", value: numText(device.boardCpuLoadPct, "%") },
    { label: "可用内存", value: numText(device.boardMemAvailableMb, " MB") },
  ]);
  if (preset) {
    const temp = readingNum(h.temp);
    boardItems.unshift(
      { label: "校时状态", value: h.clock, tone: badValue(h.clock, "未同步", "gold") },
      { label: "板温", value: h.temp, tone: temp !== null && temp >= 60 ? "gold" : undefined },
      { label: "推理耗时", value: h.infer },
    );
  }
  if (boardItems.length > 0) {
    groups.push({ key: "board", label: "计算板", items: boardItems });
  }

  const leftOpen = boolText(device.cameraOpenedLeft, "成功", "失败");
  const rightOpen = boolText(device.cameraOpenedRight, "成功", "失败");
  const nodeMap = device.cameraNodeMap;
  const cameraItems: SignalItem[] = preset
    ? [
        { label: "末帧年龄", value: h.frameAge },
        { label: "帧率", value: h.fps, tone: h.fps === "0 fps" ? "danger" : undefined },
        { label: "丢帧率", value: h.drop },
      ]
    : [];
  cameraItems.push(
    ...presentOnly([
      {
        label: "相机接入",
        value: nodeMap ? nodeMap : nodeMap === "" ? "未接入" : "--",
        tone: nodeMap === "" ? "danger" : undefined,
      },
      { label: "左目打开", value: leftOpen, tone: badValue(leftOpen, "失败", "danger") },
      { label: "右目打开", value: rightOpen, tone: badValue(rightOpen, "失败", "danger") },
    ]),
  );
  if (cameraItems.length > 0) {
    groups.push({ key: "camera", label: "相机", items: cameraItems });
  }

  const ssid = textValue(device.wifiSsid);
  const provision = textValue(device.networkProvisionState);
  const wifiConnected = device.wifiConnected ?? null;
  groups.push({
    key: "network",
    label: "网络",
    items: [
      ...(wifiConnected === null
        ? []
        : [
            {
              label: "Wi-Fi 连接",
              value: wifiConnected ? "已连接" : "未连接",
              tone: wifiConnected ? undefined : ("danger" as const),
            },
          ]),
      ...(ssid === "--" ? [] : [{ label: "Wi-Fi 名称", value: ssid }]),
      { label: "Wi-Fi 信号", value: wifiText(device.rssi) },
      { label: "互联网可达", value: h.inet, tone: badValue(h.inet, "不可达", "gold") },
      // 设备必报字段：没有值也保留这一行，显示 -- 便于看出是设备未上报
      { label: "配网状态", value: provision },
    ],
  });

  if (preset) {
    groups.push({
      key: "stream",
      label: "预览推流",
      items: [
        { label: "端到端延迟", value: h.latency },
        { label: "首帧时间", value: h.firstFrame },
      ],
    });
  }

  groups.push({
    key: "battery",
    label: "电池",
    items: [
      {
        label: "电量",
        value: device.battery === null ? "--" : `${device.battery}%`,
        tone:
          device.battery === null
            ? "dim"
            : device.battery < 10
              ? "danger"
              : device.battery < 45
                ? "gold"
                : undefined,
      },
    ],
  });

  const shutdown = boolText(device.powerLastSessionClosed, "正常", "异常");
  const powerItems: SignalItem[] = preset
    ? [
        {
          label: "上次是否正常关闭",
          value: h.shutdown,
          tone: h.shutdown === "异常" ? "danger" : h.shutdown === "未知" ? "dim" : undefined,
        },
      ]
    : presentOnly([
        { label: "上次是否正常关闭", value: shutdown, tone: badValue(shutdown, "异常", "danger") },
      ]);
  powerItems.push(
    ...presentOnly([
      { label: "长按 3 s 正常关机", value: boolText(device.powerNormalOff, "是", "否") },
      { label: "按住 8 s 强制断电", value: boolText(device.powerForceOff, "是", "否") },
    ]),
  );
  if (powerItems.length > 0) {
    groups.push({ key: "power", label: "电源通路", items: powerItems });
  }

  const storageItems: SignalItem[] = [
    {
      label: "剩余空间",
      value: h.free,
      tone: freePct !== null && freePct < 20 ? (freePct < 10 ? "danger" : "gold") : undefined,
    },
    // 设备心跳与服务端都没有待上传量字段，真实模式不拿 0 顶替
    { label: "待上传量", value: USE_MOCK ? device.pendingSize : "--" },
  ];
  if (preset) {
    const writeFails = readingNum(h.writeFails);
    storageItems.push({
      label: "写盘失败次数",
      value: h.writeFails,
      tone: writeFails !== null && writeFails > 0 ? "danger" : undefined,
    });
  }
  const mounted = boolText(device.storageMounted, "已挂载", "未挂载");
  const readonly = boolText(device.storageReadonly, "只读", "可写");
  storageItems.push(
    ...presentOnly([
      { label: "分区挂载", value: mounted, tone: badValue(mounted, "未挂载", "danger") },
      { label: "分区读写", value: readonly, tone: badValue(readonly, "只读", "gold") },
    ]),
  );
  groups.push({ key: "storage", label: "存储", items: storageItems });

  // 设备心跳里没有状态灯字段（无 lamp_*），这里不再展示该分组
  const screenOk = boolText(device.screenHeartbeatOk, "正常", "异常");
  const missed = device.screenHbMissed ?? null;
  const screenItems: SignalItem[] = [
    { label: "心跳应答", value: screenOk, tone: badValue(screenOk, "异常", "danger") },
    { label: "距上次应答", value: numText(device.screenLastAckAgeMs, " ms") },
    { label: "连续未应答次数", value: numText(missed), tone: missed !== null && missed > 0 ? "gold" : undefined },
  ];
  groups.push({ key: "screen", label: "小屏", items: screenItems });

  const audioPath = boolText(device.audioPathOk, "可用", "不可用");
  const audioPlay = boolText(device.audioLastPlayOk, "成功", "失败");
  const audioItems: SignalItem[] = [
    { label: "播报通路", value: audioPath, tone: badValue(audioPath, "不可用", "gold") },
    { label: "最近播报", value: audioPlay, tone: badValue(audioPlay, "失败", "danger") },
    { label: "播报结果码", value: textValue(device.audioLastPlayCode) },
    { label: "耳机插入", value: boolText(device.audioHpPlugged, "已插入", "未插入") },
  ];
  groups.push({ key: "audio", label: "音频", items: audioItems });

  return groups;
};

const pad2 = (n: number) => String(n).padStart(2, "0");
const clock = (d = new Date()) =>
  `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

const wifiText = (rssi: number | null) => {
  if (rssi === null) return "--";
  const strength = rssi >= -55 ? "强" : rssi >= -67 ? "中" : "弱";
  return `${rssi} dBm · ${strength}`;
};

const heartbeatText = (d: ManagedDevice) =>
  d.heartbeatAt ? `${d.heartbeatAgo} · ${d.heartbeatAt}` : d.heartbeatAgo;

const TASK_STATE_LABEL: Record<DeviceTaskState, string> = {
  idle: "空闲",
  starting: "启动中",
  recording: "录制中",
  paused: "已暂停",
  stopping: "停止中",
  error: "异常停机",
};

const FAULT_TEXT: Partial<Record<DeviceStateReason, string>> = {
  device_error: "设备上报异常",
  hub_unreachable: "管理服务不可达",
};

const FAULT_LABEL: Record<string, string> = {
  camera_lost: "相机断开",
  storage_fail: "存储故障",
  over_temp: "设备过热",
  wifi_lost: "Wi-Fi 断开",
  battery_low: "电量过低",
  storage_low: "存储空间不足",
  self_test_failed: "自检失败",
  headset_disconnected: "头盔未连接",
};

const BLOCKING_FAULTS = new Set(["camera_lost", "storage_fail", "over_temp"]);

const faultLabel = (code: string): string =>
  FAULT_LABEL[code] ?? `未识别故障（${code}）`;

const hasBlockingFault = (faults?: string[] | null): boolean =>
  faults?.some((code) => BLOCKING_FAULTS.has(code)) ?? false;

/** 阻断/非阻断分组展示；未知码归入非阻断并保留原码，避免被吞掉。 */
const formatFaults = (faults: string[]): string => {
  const blocking = faults.filter((code) => BLOCKING_FAULTS.has(code));
  const other = faults.filter((code) => !BLOCKING_FAULTS.has(code));
  const parts: string[] = [];
  if (blocking.length > 0) parts.push(`阻断：${blocking.map(faultLabel).join("、")}`);
  if (other.length > 0) parts.push(`非阻断：${other.map(faultLabel).join("、")}`);
  return parts.join("；");
};

const formatClock = (iso: string | null): string => {
  if (iso === null) return "--";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "--" : clock(d);
};

const formatAgo = (iso: string | null): string => {
  if (iso === null) return "--";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 2000) return "刚刚";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时 ${min % 60} 分前`;
  return `${Math.floor(hour / 24)} 天前`;
};

/** 心跳快照 → 页面信号字段；没发的字段一律 null，由信号区按「没发就不显示」处理 */
const statusFields = (status: DeviceStatus | null | undefined) => ({
  cloudReachable: status?.cloud_reachable ?? null,
  wifiSsid: status?.wifi.ssid ?? null,
  wifiConnected: status?.wifi.connected ?? null,
  storageFreeBytes: status?.storage_free_bytes ?? null,
  storageTotalBytes: status?.storage_total_bytes ?? null,
  boardMemAvailableMb: status?.board_mem_available_mb ?? null,
  boardCpuLoadPct: status?.board_cpu_load_pct ?? null,
  boardPlatform: status?.board_platform ?? null,
  model: status?.model ?? null,
  firmwareVersion: status?.firmware_version ?? null,
  powerLastSessionClosed: status?.power_last_session_closed ?? null,
  powerNormalOff: status?.power_normal_off ?? null,
  powerForceOff: status?.power_force_off ?? null,
  storageMounted: status?.storage_mounted ?? null,
  storageReadonly: status?.storage_readonly ?? null,
  lampSendOk: status?.lamp_send_ok ?? null,
  lampLastCode: status?.lamp_last_code ?? null,
  lampEffect: status?.lamp_effect ?? null,
  lampSeq: status?.lamp_seq ?? null,
  lampLit: status?.lamp_lit ?? null,
  lampColor: status?.lamp_color ?? null,
  screenHeartbeatOk: status?.screen_heartbeat_ok ?? null,
  screenLastAckAgeMs: status?.screen_last_ack_age_ms ?? null,
  screenHbMissed: status?.screen_hb_missed ?? null,
  cameraNodeMap: status?.camera_node_map ?? null,
  cameraOpenedLeft: status?.camera_opened_left ?? null,
  cameraOpenedRight: status?.camera_opened_right ?? null,
  audioPathOk: status?.audio_path_ok ?? null,
  audioLastPlayOk: status?.audio_last_play_ok ?? null,
  audioLastPlayCode: status?.audio_last_play_code ?? null,
  audioHpPlugged: status?.audio_hp_plugged ?? null,
  networkProvisionState: status?.network_provision_state ?? null,
});

/** 演示设备的心跳样例：让演示页也能看到全部信号分组；离线设备没有快照 */
const mockStatusFor = (device: ManagedDevice): DeviceStatus | null => {
  if (device.phase === "offline") return null;
  const fault = device.phase === "fault";
  return {
    ...mockDeviceStatus,
    device_id: device.id,
    battery_pct: device.battery,
    wifi: {
      connected: device.rssi !== null,
      ssid: device.rssi === null ? null : mockDeviceStatus.wifi.ssid,
      rssi_dbm: device.rssi,
    },
    task_state: device.phase === "running" ? "recording" : fault ? "error" : "idle",
    storage_readonly: fault,
    last_seen: new Date().toISOString(),
  };
};

/** 服务端 DeviceSummary → 页面视图模型；未接的字段保持空值，不拿演示数据顶替。 */
const fromSummary = (summary: DeviceSummary): ManagedDevice => {
  const { status } = summary;
  const phase = displayState(summary);
  const stale = phase === "offline" || phase === "fault";
  const faults = status?.faults ?? null;
  return {
    id: summary.device_id,
    alias: summary.alias ?? "未设置位置",
    paired: summary.pair_status === "paired",
    phase,
    battery: status?.battery_pct ?? null,
    rssi: status?.wifi.rssi_dbm ?? null,
    heartbeatAgo: formatAgo(summary.runtime.last_seen),
    heartbeatAt:
      phase === "offline"
        ? formatClock(summary.runtime.offline_since ?? summary.runtime.last_seen)
        : "",
    task:
      phase === "offline"
        ? "已离线"
        : phase === "fault"
          ? "故障停机"
          : status === null
            ? "空闲"
            : TASK_STATE_LABEL[status.task_state],
    score: null,
    reviewPending: 0,
    videoAt: stale ? formatClock(status?.last_seen ?? summary.runtime.last_seen) : "--",
    pendingFiles: 0,
    pendingSize: "0",
    recentEvents: [],
    sessions: [],
    fault:
      phase === "fault"
        ? (faults === null
            ? `${FAULT_TEXT[summary.runtime.reason] ?? "设备异常"}（未提供故障明细）`
            : faults.length > 0
              ? formatFaults(faults)
              : (FAULT_TEXT[summary.runtime.reason] ?? "设备异常"))
        : undefined,
    faults,
    ...statusFields(status),
  };
};

/* ---------- 页面骨架 ---------- */

const REVIEW_TONE: Record<ReviewConclusion, Tone> = {
  pending: "gold",
  confirmed: "ok",
  rejected: "danger",
  supplemented: "dim",
};

const REVIEW_LABEL: Record<ReviewConclusion, string> = {
  pending: "待复核",
  confirmed: "有效",
  rejected: "无效",
  supplemented: "无法判定",
};

/** 会话开始时间 → 任务名称时间戳与展示用开始时间（今天用「今日」） */
const stampOf = (iso: string): { stamp: string; start: string } => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { stamp: "--------", start: "--" };
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = d.toDateString() === new Date().toDateString();
  return {
    stamp: `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`,
    start: sameDay ? `今日 ${hm}` : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`,
  };
};

/** 服务端会话 → 最近任务记录行；评分与有效事件数取自会话自身，不推算 */
const sessionRecords = (
  sessions: Session[],
  ownerByJob: ReadonlyMap<string, string>,
): TaskRecord[] =>
  sessions.slice(0, 3).map((item) => {
    const at = stampOf(item.started_at);
    return {
      sessionId: item.session_id,
      name: `${at.stamp}-${item.device_id}`,
      operator: ownerByJob.get(item.job_id) ?? "--",
      start: at.start,
      events: item.score.valid_event_count,
      score: item.score.value,
    };
  });

const recentEventRows = (events: Event[]): RecentEvent[] =>
  events.slice(0, 5).map((event) => ({
    at: formatClock(event.time.utc),
    action: event.action,
    result: REVIEW_LABEL[event.review.conclusion],
    tone: REVIEW_TONE[event.review.conclusion],
  }));

const Page = styled("div")(({ theme }) => ({
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  backgroundColor: theme.palette.background.default,
  padding: "18px 22px 28px",
  "@media (max-width: 720px)": { padding: "14px 12px 22px" },
}));

const Shell = styled("div")({
  width: "100%",
  maxWidth: 1320,
  margin: "0 auto",
  display: "flex",
  flexDirection: "column",
  gap: 16,
});

const PageHead = styled("div")({
  display: "flex",
  alignItems: "flex-end",
  justifyContent: "space-between",
  gap: 16,
  flexWrap: "wrap",
  "& h1": {
    margin: 0,
    fontSize: 20,
    fontWeight: 600,
    letterSpacing: 0.3,
    color: HUD.text,
  },
  "& p": {
    margin: "5px 0 0",
    fontSize: 11,
    letterSpacing: 0.2,
    color: HUD.textDim,
    "& b": {
      fontFamily: MONO,
      fontWeight: 500,
      color: HUD.text,
      letterSpacing: 0.4,
    },
  },
});

const Actions = styled("div")({
  display: "flex",
  gap: 8,
  flexShrink: 0,
});

const ActionBtn = styled("button")<{ $primary?: boolean }>(({ $primary }) => ({
  height: 30,
  padding: "0 12px",
  borderRadius: 5,
  border: `1px solid ${$primary ? "rgba(63, 178, 255, 0.4)" : HUD.lineSoft}`,
  background: $primary ? "rgba(63, 178, 255, 0.12)" : "transparent",
  color: $primary ? HUD.cyan : HUD.textDim,
  fontSize: 11.5,
  letterSpacing: 0.4,
  cursor: "pointer",
  whiteSpace: "nowrap",
  transition: "background-color 160ms ease, color 160ms ease, border-color 160ms ease",
  "&:hover": {
    borderColor: $primary ? "rgba(63, 178, 255, 0.6)" : "rgba(126, 162, 205, 0.28)",
    color: $primary ? HUD.cyan : HUD.text,
    backgroundColor: $primary ? "rgba(63, 178, 255, 0.18)" : "rgba(255, 255, 255, 0.04)",
  },
  "&:disabled": { opacity: 0.5, cursor: "default" },
}));

const SummaryRow = styled("div")({
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
});

const CountChip = styled("span")<{ $tone: Tone }>(({ $tone }) => {
  const color = TONE_COLOR[$tone];
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "3px 9px",
    borderRadius: 5,
    border: `1px solid ${color}38`,
    backgroundColor: `${color}0d`,
    color,
    fontSize: 10.5,
    letterSpacing: 0.3,
    whiteSpace: "nowrap",
    "& b": {
      fontFamily: MONO,
      fontSize: 13,
      fontWeight: 500,
      fontVariantNumeric: "tabular-nums",
    },
  };
});

const SummaryHint = styled("span")({
  marginLeft: "auto",
  fontSize: 10.5,
  letterSpacing: 0.3,
  color: HUD.textDim,
  "@media (max-width: 720px)": { marginLeft: 0 },
});

const Grid = styled("div")({
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
  gap: 12,
});

/* ---------- 设备卡片 ---------- */

const DeviceCard = styled("button")<{ $phase: Phase }>(({ theme, $phase }) => ({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  padding: 0,
  textAlign: "left",
  font: "inherit",
  color: HUD.text,
  border: `1px solid ${$phase === "fault" ? "rgba(245, 73, 102, 0.55)" : theme.palette.divider}`,
  borderRadius: 8,
  backgroundColor: HUD.panel,
  overflow: "hidden",
  cursor: "pointer",
  opacity: $phase === "offline" ? 0.6 : 1,
  transition: "border-color 180ms ease, background-color 180ms ease, opacity 180ms ease",
  "&:not(:disabled):hover": {
    borderColor: "rgba(96, 176, 255, 0.32)",
    backgroundColor: HUD.panelSoft,
  },
  "&:not(:disabled):hover .detail-link": { color: HUD.cyan },
  "&:disabled": { cursor: "default" },
}));

/** 故障卡顶部的红色阻断条 */
const FaultStripe = styled("div")({
  height: 3,
  flexShrink: 0,
  backgroundColor: HUD.danger,
});

const Thumb = styled("div")({
  position: "relative",
  aspectRatio: "16 / 9",
  backgroundColor: "#04090f",
  overflow: "hidden",
  "& > img": {
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "cover",
  },
});

const ThumbTag = styled("span")<{ $tone: Tone }>(({ $tone }) => ({
  position: "absolute",
  top: 8,
  right: 8,
  padding: "0 7px",
  borderRadius: 4,
  border: `1px solid ${TONE_COLOR[$tone]}40`,
  backgroundColor: "rgba(4, 9, 15, 0.68)",
  color: TONE_COLOR[$tone],
  fontSize: 9.5,
  lineHeight: "15px",
  letterSpacing: 0.5,
  whiteSpace: "nowrap",
}));

const NoThumb = styled("div")({
  position: "absolute",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 5,
  padding: "0 16px",
  textAlign: "center",
  "& > b": { fontSize: 12, fontWeight: 600, color: HUD.textDim },
  "& > span": { fontSize: 10, lineHeight: 1.5, color: HUD.textDim },
});

const CardBody = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 12,
  padding: "13px 14px 11px",
});

const CardHead = styled("div")({
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: 8,
});

const DevName = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 1,
  minWidth: 0,
  "& > b": { fontSize: 14.5, fontWeight: 600, color: HUD.text, letterSpacing: 0.2 },
  "& > span": {
    fontSize: 10.5,
    color: HUD.textDim,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
});

const StatusChip = styled("span")<{ $tone: Tone }>(({ $tone }) => {
  const color = TONE_COLOR[$tone];
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    padding: "1px 7px",
    borderRadius: 5,
    border: `1px solid ${color}40`,
    backgroundColor: `${color}0f`,
    color,
    fontSize: 10,
    lineHeight: "16px",
    letterSpacing: 0.3,
    whiteSpace: "nowrap",
    flexShrink: 0,
    "&::before": {
      content: '""',
      width: 4,
      height: 4,
      borderRadius: "50%",
      backgroundColor: color,
    },
  };
});

/** 卡片右上角：运行状态与配对状态各一枚，与顶栏、配对页口径一致 */
const CardStatus = styled("div")({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-end",
  gap: 4,
  flexShrink: 0,
});

const PairChip = styled("span")<{ $paired: boolean }>(({ $paired }) => ({
  display: "inline-flex",
  alignItems: "center",
  height: 17,
  padding: "0 6px",
  borderRadius: 5,
  border: `1px solid ${($paired ? HUD.ok : HUD.gold)}40`,
  color: $paired ? HUD.ok : HUD.gold,
  fontSize: 9.5,
  letterSpacing: 0.3,
  whiteSpace: "nowrap",
}));

const CardMeta = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 3,
  fontSize: 10.5,
  lineHeight: 1.55,
  letterSpacing: 0.2,
  color: HUD.textDim,
  "& b": {
    fontFamily: MONO,
    fontWeight: 500,
    color: HUD.text,
    fontVariantNumeric: "tabular-nums",
  },
});

const FieldBox = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 2,
  minWidth: 0,
  "& > span": {
    fontSize: 10.5,
    letterSpacing: 0.2,
    color: HUD.textDim,
    whiteSpace: "nowrap",
  },
  "& > b": {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: 500,
    color: HUD.text,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontVariantNumeric: "tabular-nums",
  },
});

const CardFoot = styled("div")({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  marginTop: 1,
  paddingTop: 9,
  borderTop: `1px solid ${HUD.lineSoft}`,
  fontSize: 10.5,
  letterSpacing: 0.2,
  color: HUD.textDim,
  "& > .detail-link": {
    marginLeft: "auto",
    color: HUD.textDim,
    whiteSpace: "nowrap",
    transition: "color 160ms ease",
  },
});

/** 电量：电池外框按百分比填充，低于 45% 告警色，低于 10% 红色 */
const Battery = styled("span")({
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

const BatteryShell = styled("span")({
  position: "relative",
  display: "inline-block",
  width: 26,
  height: 12,
  padding: 2,
  border: "1px solid rgba(126, 162, 205, 0.42)",
  borderRadius: 2.5,
  "&::after": {
    content: '""',
    position: "absolute",
    top: 3,
    right: -3.5,
    width: 2,
    height: 4,
    borderRadius: "0 1px 1px 0",
    backgroundColor: "rgba(126, 162, 205, 0.42)",
  },
});

const BatteryFill = styled("i")<{ $pct: number }>(({ $pct }) => ({
  display: "block",
  height: "100%",
  width: `${Math.min(Math.max($pct, 4), 100)}%`,
  borderRadius: 1,
  backgroundColor: $pct < 10 ? HUD.danger : $pct < 45 ? HUD.gold : HUD.ok,
  opacity: 0.85,
  transition: "width 200ms ease, background-color 160ms ease",
}));

function BatteryMeter({ level }: { level: number | null }) {
  if (level === null) {
    return <Battery style={{ color: HUD.textDim }}>--</Battery>;
  }
  const textColor = level < 10 ? HUD.danger : level < 45 ? HUD.gold : HUD.text;
  return (
    <Battery aria-label={`电量 ${level}%`}>
      <BatteryShell>
        <BatteryFill $pct={level} />
      </BatteryShell>
      <span style={{ color: textColor }}>{level}%</span>
    </Battery>
  );
}

function Field({ label, value, tone }: { label: string; value: ReactNode; tone?: Tone }) {
  return (
    <FieldBox>
      <span>{label}</span>
      <b
        style={tone ? { color: TONE_COLOR[tone] } : undefined}
        title={typeof value === "string" ? value : undefined}
      >
        {value}
      </b>
    </FieldBox>
  );
}

function StatusChipView({ phase }: { phase: Phase }) {
  const meta = PHASE_META[phase];
  return <StatusChip $tone={meta.tone}>{meta.label}</StatusChip>;
}

/* ---------- 单台详情 ---------- */

const BackBtn = styled("button")({
  height: 26,
  padding: "0 4px",
  border: "none",
  background: "transparent",
  color: HUD.textDim,
  fontSize: 11,
  letterSpacing: 0.5,
  cursor: "pointer",
  whiteSpace: "nowrap",
  transition: "color 140ms ease",
  "&:hover": { color: HUD.cyan },
});

const DetailHead = styled("div")({
  display: "flex",
  alignItems: "center",
  gap: 14,
  flexWrap: "wrap",
  paddingBottom: 2,
});

const HeadStatus = styled("div")({
  marginLeft: "auto",
  display: "flex",
  alignItems: "center",
});

const DetailTitle = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 4,
  minWidth: 0,
  "& h2": {
    display: "flex",
    alignItems: "baseline",
    gap: 9,
    margin: 0,
    fontSize: 21,
    fontWeight: 600,
    letterSpacing: 0.3,
    color: HUD.text,
    "& span": { fontSize: 11.5, fontWeight: 400, color: HUD.textDim, letterSpacing: 0.4 },
  },
});

const DetailGrid = styled("div")({
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) minmax(280px, 0.38fr)",
  gridTemplateAreas: '"video right" "sessions right"',
  gap: 12,
  alignItems: "start",
  "@media (max-width: 820px)": {
    gridTemplateColumns: "1fr",
    gridTemplateAreas: '"video" "sessions" "right"',
  },
});

/** 设备状态条：电量 / 网络 / 待上传 / 待复核 */
const StatusStrip = styled("div")(({ theme }) => ({
  display: "grid",
  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: 8,
  backgroundColor: HUD.panel,
  overflow: "hidden",
  "@media (max-width: 760px)": {
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  },
}));

const StripCell = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 5,
  padding: "11px 15px",
  minWidth: 0,
  "& > .label": {
    fontSize: 10.5,
    letterSpacing: 0.3,
    color: HUD.textDim,
    whiteSpace: "nowrap",
  },
  "& > b": {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: 500,
    color: HUD.text,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  "&:not(:first-of-type)": { borderLeft: `1px solid ${HUD.lineSoft}` },
  "@media (max-width: 760px)": {
    "&:nth-of-type(odd)": { borderLeft: "none" },
    "&:nth-of-type(n+3)": { borderTop: `1px solid ${HUD.lineSoft}` },
  },
});

const Panel = styled("section")<{ $area: "video" | "right" | "sessions" }>(({ theme, $area }) => ({
  gridArea: $area,
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: 8,
  backgroundColor: HUD.panel,
  overflow: "hidden",
}));

const VideoBar = styled("div")({
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "9px 13px",
  borderBottom: `1px solid ${HUD.lineSoft}`,
  flexWrap: "wrap",
  "& > .title": { fontSize: 12.5, fontWeight: 600, letterSpacing: 0.4, color: HUD.text },
});

const ChannelSwitch = styled("div")({
  display: "flex",
  border: `1px solid ${HUD.lineSoft}`,
  borderRadius: 5,
  overflow: "hidden",
  "& button": {
    height: 25,
    padding: "0 11px",
    border: "none",
    background: "transparent",
    color: HUD.textDim,
    fontSize: 11,
    letterSpacing: 0.4,
    cursor: "pointer",
    transition: "background-color 160ms ease, color 160ms ease",
    "& + button": { borderLeft: `1px solid ${HUD.lineSoft}` },
    "&.is-active": { backgroundColor: "rgba(63, 178, 255, 0.14)", color: HUD.cyan },
    "&:disabled": { opacity: 0.4, cursor: "default" },
  },
});

const VideoStage = styled("div")({
  position: "relative",
  width: "100%",
  aspectRatio: "16 / 9",
  maxHeight: 400,
  backgroundColor: "#04090f",
  overflow: "hidden",
  "& > img": {
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "cover",
  },
});

const LiveVideo = styled("video")({
  display: "block",
  width: "100%",
  height: "100%",
  objectFit: "contain",
  backgroundColor: "#04090f",
});

/** 预览画布：按所选通道裁剪源视频；源视频本身隐藏，只用于解码 */
const PreviewCanvasEl = styled("canvas")({
  position: "absolute",
  inset: 0,
  display: "block",
  width: "100%",
  height: "100%",
  backgroundColor: "#04090f",
});

/** 算法结果超过这个时间就不再叠加（与首页手部图口径一致） */
const ALGO_FRESH_MS = 3000;

/**
 * 单路预览画布。
 * 源画面是左右目拼接流：左目取左半、右目取右半、手部图取左半并叠加算法结果。
 */
function PreviewCanvas({
  videoRef,
  channel,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  channel: Channel;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const algo = useAlgorithmFrames(algoWsUrl(), channel === "effect");
  const latestRef = algo.latestRef;

  useEffect(() => {
    let raf = 0;
    let lastTime = -1;
    const loop = () => {
      const canvas = canvasRef.current;
      const src = videoRef.current;
      if (canvas !== null && src !== null && src.videoWidth > 0) {
        // 只在解码出新帧时重绘，避免空转
        if (src.currentTime !== lastTime) {
          lastTime = src.currentTime;
          const half = src.videoWidth / 2;
          // 左目是拼接流第二半（算法也在这半推理），右目是第一半；手部图跟随左目
          paintCrop(canvas, src, channel === "right" ? 0 : half, 0, half, src.videoHeight);

          if (channel === "effect") {
            const frame = latestRef.current;
            if (frame !== null && Date.now() - frame.receivedAt <= ALGO_FRESH_MS) {
              const sw = frame.imageWidth ?? half;
              const sh = frame.imageHeight ?? src.videoHeight;
              if (frame.boxes.length > 0) paintDetections(canvas, frame.boxes, sw, sh);
              if (frame.hands.length > 0) paintHands(canvas, frame.hands, sw, sh);
            }
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [channel, videoRef, latestRef]);

  return <PreviewCanvasEl ref={canvasRef} />;
}

const VideoOverlay = styled("div")({
  position: "absolute",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 5,
  textAlign: "center",
  backgroundColor: "rgba(3, 7, 15, 0.5)",
  "& > b": { fontSize: 14, letterSpacing: 1, color: HUD.gold },
  "& > span": { fontSize: 11, letterSpacing: 0.4, color: HUD.text },
});

const NoPreview = styled("div")({
  position: "absolute",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  padding: "0 20px",
  textAlign: "center",
  "& > b": { fontSize: 14, color: HUD.textDim },
  "& > span": { fontSize: 11, lineHeight: 1.6, color: HUD.textDim, maxWidth: 320 },
});

const ChannelTag = styled("span")({
  position: "absolute",
  top: 9,
  left: 10,
  padding: "0 7px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.68)",
  color: HUD.textDim,
  fontSize: 9.5,
  lineHeight: "16px",
  letterSpacing: 0.5,
});

const VideoFoot = styled("div")({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: 12,
  padding: "8px 13px 9px",
  borderTop: `1px solid ${HUD.lineSoft}`,
  fontSize: 10.5,
  letterSpacing: 0.2,
  color: HUD.textDim,
  "& > b": {
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: 500,
    color: HUD.text,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
});

const InfoHead = styled("div")({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  padding: "9px 13px",
  borderBottom: `1px solid ${HUD.lineSoft}`,
  "& > h3": { margin: 0, fontSize: 12.5, fontWeight: 600, letterSpacing: 0.4, color: HUD.text },
  "& > span": {
    fontSize: 10.5,
    letterSpacing: 0.3,
    color: HUD.textDim,
    whiteSpace: "nowrap",
  },
});

const InfoGrid = styled("div")({
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: "10px 12px",
});

const Notice = styled("div")<{ $tone: Tone }>(({ $tone }) => ({
  padding: "9px 11px",
  borderRadius: 6,
  border: `1px solid ${TONE_COLOR[$tone]}38`,
  backgroundColor: `${TONE_COLOR[$tone]}0d`,
  fontSize: 11,
  lineHeight: 1.7,
  color: HUD.text,
  "& b": { marginRight: 6, fontWeight: 600, color: TONE_COLOR[$tone] },
}));

const SideBody = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 0,
  padding: "13px 13px 15px",
  minHeight: 0,
});

const PanelBottom = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 11,
  paddingTop: 12,
  borderTop: `1px solid ${HUD.lineSoft}`,
});

const EventsBlock = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 5,
  minWidth: 0,
});

const EventsHead = styled("span")({
  fontSize: 11.5,
  fontWeight: 600,
  letterSpacing: 0.3,
  color: HUD.text,
  "& > span": {
    marginLeft: 8,
    fontFamily: MONO,
    fontSize: 10.5,
    fontWeight: 400,
    letterSpacing: 0.2,
    color: HUD.textDim,
  },
});

const EventList = styled("div")({
  display: "flex",
  flexDirection: "column",
});

const EventRow = styled("div")(({ theme }) => ({
  display: "grid",
  gridTemplateColumns: "48px minmax(0, 1fr) auto",
  alignItems: "baseline",
  gap: 10,
  padding: "6px 0",
  "& + &": { borderTop: `1px solid ${theme.palette.divider}` },
}));

const EventTime = styled("span")({
  fontFamily: MONO,
  fontSize: 10.5,
  color: HUD.textDim,
  fontVariantNumeric: "tabular-nums",
});

const EventAction = styled("span")({
  fontSize: 12.5,
  letterSpacing: 0.3,
  color: HUD.text,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const EventResult = styled("span")<{ $tone: Tone }>(({ $tone }) => ({
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  fontSize: 10.5,
  letterSpacing: 0.4,
  color: TONE_COLOR[$tone],
  whiteSpace: "nowrap",
  "&::before": {
    content: '""',
    width: 4,
    height: 4,
    borderRadius: "50%",
    backgroundColor: TONE_COLOR[$tone],
  },
}));

const EventEmpty = styled("span")({
  fontSize: 10.5,
  letterSpacing: 0.3,
  color: HUD.textDim,
});

/** 分类信号清单：默认收起，点标题行展开 */
const SignalGroups = styled("div")({
  marginTop: 13,
  borderTop: `1px solid ${HUD.lineSoft}`,
});

const SignalGroup = styled("div")({
  "& + &": { borderTop: `1px solid ${HUD.lineSoft}` },
});

const SignalHead = styled("button")({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  width: "100%",
  padding: "8px 0",
  border: "none",
  background: "transparent",
  color: HUD.text,
  fontFamily: "inherit",
  fontSize: 11.5,
  fontWeight: 500,
  letterSpacing: 0.3,
  cursor: "pointer",
  transition: "color 160ms ease",
  "&:hover": { color: HUD.cyan },
  "&:focus-visible": {
    outline: `1px solid ${HUD.cyan}`,
    outlineOffset: 2,
    borderRadius: 3,
  },
});

const SignalTri = styled("span")<{ $open: boolean }>(({ $open }) => ({
  width: 0,
  height: 0,
  borderLeft: "4px solid transparent",
  borderRight: "4px solid transparent",
  borderTop: `5px solid ${HUD.textDim}`,
  transform: `rotate(${$open ? 180 : 0}deg)`,
  transition: "transform 160ms ease",
  flexShrink: 0,
}));

const SignalList = styled("div")({
  display: "flex",
  flexDirection: "column",
  padding: "0 0 7px",
});

const SignalRow = styled("div")({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: 12,
  padding: "3px 0",
  fontSize: 11,
  "& > span": { color: HUD.textDim, letterSpacing: 0.2 },
  "& > b": {
    fontFamily: MONO,
    fontSize: 11,
    fontWeight: 500,
    color: HUD.text,
    fontVariantNumeric: "tabular-nums",
    textAlign: "right",
  },
});

const SessionTable = styled("table")(({ theme }) => ({
  width: "100%",
  tableLayout: "fixed",
  borderCollapse: "collapse",
  fontVariantNumeric: "tabular-nums",
  "& th": {
    padding: "7px 10px 6px",
    textAlign: "left",
    fontSize: 10.5,
    fontWeight: 500,
    letterSpacing: 0.4,
    color: HUD.textDim,
    borderBottom: `1px solid ${theme.palette.divider}`,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  "& td": {
    padding: "9px 10px",
    fontSize: 11.5,
    letterSpacing: 0.3,
    color: HUD.text,
    borderBottom: `1px solid ${HUD.lineSoft}`,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  // 任务名称吃掉剩余宽度，其余四列定宽；长内容省略，不再把表撑出面板
  "& th:nth-of-type(2)": { width: 84 },
  "& th:nth-of-type(3)": { width: 96 },
  "& th:nth-of-type(4)": { width: 68 },
  "& th:nth-of-type(5)": { width: 56 },
  "& th:first-of-type, & td:first-of-type": { paddingLeft: 13 },
  "& th:last-of-type, & td:last-of-type": { paddingRight: 13 },
  "& tbody tr:last-of-type td": { borderBottom: "none" },
  "& td.mono": { fontFamily: MONO, fontSize: 11, letterSpacing: 0.2 },
  "& td.num": { fontFamily: MONO, fontSize: 12, letterSpacing: 0.2 },
}));

const SessionEmpty = styled("span")({
  padding: "10px 13px 12px",
  fontSize: 10.5,
  letterSpacing: 0.3,
  color: HUD.textDim,
});

/* ---------- 页面 ---------- */

export default function DevicePage() {
  const { notify } = useNotification();
  const feed = useDevicesFeed(!USE_MOCK);
  /** 演示模式的本地状态；真实模式由接口驱动 */
  const [mockDevices, setMockDevices] = useState<ManagedDevice[]>(() =>
    INITIAL_DEVICES.map((device) => ({ ...device, ...statusFields(mockStatusFor(device)) })),
  );
  const [mockSyncedAt, setMockSyncedAt] = useState(() => clock());
  const liveDevices = useMemo(
    () => (feed.devices ?? []).map(fromSummary),
    [feed.devices],
  );
  const devices = USE_MOCK ? mockDevices : liveDevices;
  const syncedAt = USE_MOCK
    ? mockSyncedAt
    : feed.syncedAt === null
      ? "--"
      : clock(feed.syncedAt);
  const serviceHost = API_BASE.length > 0 ? API_BASE : window.location.origin;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [channel, setChannel] = useState<Channel>("left");
  const [refreshing, setRefreshing] = useState(false);
  const busy = USE_MOCK ? refreshing : feed.refreshing;
  /** 单路详情信号类别的展开状态；默认全部收起 */
  const [openSignals, setOpenSignals] = useState<Record<string, boolean>>({});
  const refreshTimer = useRef<number | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    pageRef.current?.scrollTo({ top: 0 });
    setOpenSignals({});
  }, [selectedId]);

  useEffect(
    () => () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    },
    [],
  );

  const counts = useMemo(
    () => ({
      running: devices.filter((d) => d.phase === "running").length,
      online: devices.filter((d) => d.phase === "online").length,
      offline: devices.filter((d) => d.phase === "offline").length,
      fault: devices.filter((d) => d.phase === "fault").length,
    }),
    [devices],
  );

  const selected = devices.find((d) => d.id === selectedId) ?? null;
  /** 在线即可预览：空闲在线与运行中都开实时流，与首页和预览接口的口径一致 */
  const canPreview =
    selected !== null && (selected.phase === "running" || selected.phase === "online");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stream = useLiveStream(selected?.id ?? null, !USE_MOCK && canPreview, videoRef);

  /** 单台详情：任务记录、待复核数、最近事件都按设备回查服务端 */
  const sessionsReq = useRequest(
    (signal) =>
      selectedId ? fetchDeviceSessions(selectedId, 20, signal) : Promise.resolve([]),
    { enabled: !USE_MOCK && selectedId !== null, key: selectedId ?? "" },
  );

  const sessionList = sessionsReq.data ?? [];
  /** 待复核与最近事件只算最近一次会话，旧任务的记录不再混在当前任务旁 */
  const latestSessionId = sessionList[0]?.session_id ?? null;
  const jobIds = sessionList.slice(0, 3).map((item) => item.job_id);
  const ownersReq = useRequest(
    (signal) =>
      Promise.all(jobIds.map((jobId) => fetchJob(jobId, signal).catch(() => null))),
    { enabled: !USE_MOCK && jobIds.length > 0, key: jobIds.join(",") },
  );
  const pendingReq = useRequest(
    (signal) =>
      fetchEvents(
        { session_id: latestSessionId as string, review: "pending", page_size: 1 },
        signal,
      ),
    {
      enabled: !USE_MOCK && latestSessionId !== null,
      key: `pending:${latestSessionId ?? ""}`,
    },
  );
  const eventsReq = useRequest(
    (signal) =>
      fetchEvents({ session_id: latestSessionId as string, page_size: 5 }, signal),
    {
      enabled: !USE_MOCK && latestSessionId !== null,
      key: `events:${latestSessionId ?? ""}`,
    },
  );

  const handleRefresh = () => {
    if (busy) return;
    if (!USE_MOCK) {
      void feed.reload();
      return;
    }
    setRefreshing(true);
    refreshTimer.current = window.setTimeout(() => {
      setMockSyncedAt(clock());
      setMockDevices((prev) =>
        prev.map((d) =>
          d.phase === "running" || d.phase === "online"
            ? { ...d, heartbeatAgo: "刚刚", videoAt: "刚刚" }
            : d,
        ),
      );
      setRefreshing(false);
      notify("设备状态已刷新", "success");
    }, 600);
  };

  if (selected) {
    const stale = selected.phase === "offline";
    const ownerByJob = new Map<string, string>();
    for (const job of ownersReq.data ?? []) {
      if (job !== null) ownerByJob.set(job.job_id, job.owner_name);
    }
    const sessionRows = USE_MOCK ? selected.sessions : sessionRecords(sessionList, ownerByJob);
    const eventRows = USE_MOCK ? selected.recentEvents : recentEventRows(eventsReq.data?.items ?? []);
    const pendingText = USE_MOCK
      ? `${selected.reviewPending} 条`
      : latestSessionId === null
        ? sessionsReq.loading
          ? "--"
          : "0 条"
        : pendingReq.data
          ? `${pendingReq.data.total} 条`
          : "--";

    const noPreview = (
      <NoPreview>
        <b>{selected.phase === "fault" ? "故障 · 无可用画面" : "离线 · 无可用画面"}</b>
        <span>
          {selected.phase === "fault" ? selected.fault : `最后帧 ${selected.videoAt}`}
        </span>
      </NoPreview>
    );

    const signalGroups = signalGroupsFor(selected);

    const renderSignalRows = (group: SignalGroup) => (
      <SignalList>
        {group.items.map((item) => (
          <SignalRow key={item.label}>
            <span>{item.label}</span>
            <b style={item.tone ? { color: TONE_COLOR[item.tone] } : undefined}>
              {item.value}
            </b>
          </SignalRow>
        ))}
      </SignalList>
    );

    const renderSignalGroup = (group: SignalGroup) => {
      const open = Boolean(openSignals[group.key]);
      return (
        <SignalGroup key={group.key}>
          <SignalHead
            type="button"
            aria-expanded={open}
            onClick={() =>
              setOpenSignals((prev) => ({
                ...prev,
                [group.key]: !prev[group.key],
              }))
            }
          >
            <span>{group.label}</span>
            <SignalTri $open={open} />
          </SignalHead>
          {open && renderSignalRows(group)}
        </SignalGroup>
      );
    };

    return (
      <Page ref={pageRef}>
        <Shell>
          <DetailHead>
            <BackBtn type="button" onClick={() => setSelectedId(null)}>
              ← 返回
            </BackBtn>
            <DetailTitle>
              <h2>
                {selected.id}
                <span>{selected.alias}</span>
              </h2>
            </DetailTitle>
            <HeadStatus>
              <StatusChipView phase={selected.phase} />
            </HeadStatus>
          </DetailHead>

          <StatusStrip>
            <StripCell>
              <span className="label">电量</span>
              <b>
                <BatteryMeter level={selected.battery} />
              </b>
            </StripCell>
            <StripCell>
              <span className="label">Wi-Fi 信号</span>
              <b>{wifiText(selected.rssi)}</b>
            </StripCell>
            <StripCell>
              <span className="label">待上传</span>
              <b>{USE_MOCK ? `${selected.pendingFiles} 个` : "--"}</b>
            </StripCell>
            <StripCell>
              <span className="label">待复核</span>
              <b>{pendingText}</b>
            </StripCell>
          </StatusStrip>

          <DetailGrid>
            <Panel $area="video">
              <VideoBar>
                <span className="title">单路预览</span>
                <ChannelSwitch>
                    <button
                      type="button"
                      className={channel === "left" ? "is-active" : undefined}
                      onClick={() => setChannel("left")}
                      disabled={!canPreview}
                    >
                      左目
                    </button>
                    <button
                      type="button"
                      className={channel === "right" ? "is-active" : undefined}
                      onClick={() => setChannel("right")}
                      disabled={!canPreview}
                    >
                      右目
                    </button>
                    <button
                      type="button"
                      className={channel === "effect" ? "is-active" : undefined}
                      onClick={() => setChannel("effect")}
                      disabled={!canPreview}
                    >
                      手部图
                    </button>
                  </ChannelSwitch>
              </VideoBar>
              <VideoStage>
                {USE_MOCK ? (
                  canPreview ? (
                    <>
                      <img
                        src={channel === "effect" ? "/modules/effect-hand.png" : "/modules/main.png"}
                        alt={`${selected.id} ${CHANNEL_LABEL[channel]}预览`}
                        draggable={false}
                        style={{
                          objectFit: channel === "effect" ? "contain" : "cover",
                          transform:
                            channel === "effect"
                              ? "none"
                              : `scale(1.06) translateX(${channel === "left" ? "-2.2%" : "2.2%"})`,
                          filter: stale
                            ? "grayscale(0.5) brightness(0.55)"
                            : "saturate(1.05) contrast(1.04)",
                        }}
                      />
                      <ChannelTag>
                        {CHANNEL_LABEL[channel]} · 演示画面
                      </ChannelTag>
                      {stale && (
                        <VideoOverlay>
                          <b>已断开 · 非实时</b>
                          <span>最后帧 {selected.videoAt}</span>
                        </VideoOverlay>
                      )}
                    </>
                  ) : (
                    noPreview
                  )
                ) : canPreview ? (
                  <>
                    <LiveVideo
                      ref={videoRef}
                      muted
                      playsInline
                      autoPlay
                      aria-label={`${selected.id} 实时画面`}
                      style={{ opacity: 0 }}
                    />
                    <PreviewCanvas videoRef={videoRef} channel={channel} />
                    {stream.phase === "live" && (
                      <ChannelTag>{CHANNEL_LABEL[channel]} · 实时画面</ChannelTag>
                    )}
                    {(stream.phase === "idle" || stream.phase === "connecting") && (
                      <NoPreview>
                        <b>正在建立预览</b>
                        <span>{selected.id} · 等待首帧</span>
                      </NoPreview>
                    )}
                    {stream.phase === "stalled" && (
                      <VideoOverlay>
                        <b>信号中断</b>
                        <span>正在尝试自动重连</span>
                      </VideoOverlay>
                    )}
                    {stream.phase === "failed" && (
                      <NoPreview>
                        <b>无实时画面</b>
                        <span>{stream.failure?.message ?? "无法建立实时预览"}</span>
                      </NoPreview>
                    )}
                  </>
                ) : (
                  noPreview
                )}
              </VideoStage>
              <VideoFoot>
                <span>{USE_MOCK ? "低频截帧" : "实时流"}</span>
                <b>
                  {USE_MOCK
                    ? canPreview
                      ? `帧 ${selected.videoAt}`
                      : "无可用帧"
                    : STREAM_PHASE_LABEL[stream.phase]}
                </b>
              </VideoFoot>
            </Panel>

            <Panel $area="sessions">
              <InfoHead>
                <h3>最近任务记录</h3>
                <span>最近 3 次任务</span>
              </InfoHead>
              {sessionRows.length > 0 ? (
                <SessionTable>
                  <thead>
                    <tr>
                      <th>任务名称</th>
                      <th>负责人</th>
                      <th>开始</th>
                      <th>有效事件</th>
                      <th>评分</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessionRows.slice(0, 3).map((s) => (
                      <tr key={s.sessionId ?? s.name}>
                        <td className="mono">{s.name}</td>
                        <td>{s.operator}</td>
                        <td>{s.start}</td>
                        <td className="num">{s.events}</td>
                        <td className="num">{s.score ?? "--"}</td>
                      </tr>
                    ))}
                  </tbody>
                </SessionTable>
              ) : (
                <SessionEmpty>
                  {USE_MOCK
                    ? "暂无任务记录"
                    : sessionsReq.loading
                      ? "正在载入任务记录"
                      : sessionsReq.error
                        ? "任务记录载入失败"
                        : "暂无任务记录"}
                </SessionEmpty>
              )}
            </Panel>

            <Panel $area="right">
              <InfoHead>
                <h3>设备明细</h3>
              </InfoHead>
              <SideBody>
                <InfoGrid>
                  <Field label="配对状态" value={selected.paired ? "已配对" : "未配对"} />
                  <Field label="任务状态" value={selected.task} />
                  <Field
                    label="最后心跳"
                    value={heartbeatText(selected)}
                    tone={stale ? "gold" : undefined}
                  />
                  <Field
                    label="视频更新"
                    value={selected.videoAt}
                    tone={stale ? "gold" : undefined}
                  />
                </InfoGrid>

                <SignalGroups>
                  {signalGroups.map(renderSignalGroup)}
                </SignalGroups>

                <PanelBottom>
                  <EventsBlock>
                    <EventsHead>
                      最近事件
                      {!USE_MOCK && sessionRows[0] !== undefined && (
                        <span>{sessionRows[0].name}</span>
                      )}
                    </EventsHead>
                    {eventRows.length > 0 ? (
                      <EventList>
                        {eventRows.map((e) => (
                          <EventRow key={`${e.at}-${e.action}`}>
                            <EventTime>{e.at}</EventTime>
                            <EventAction>{e.action}</EventAction>
                            <EventResult $tone={e.tone}>{e.result}</EventResult>
                          </EventRow>
                        ))}
                      </EventList>
                    ) : (
                      <EventEmpty>
                        {USE_MOCK
                          ? selected.phase === "running"
                            ? "暂无事件记录"
                            : "停机后无新增事件"
                          : eventsReq.loading
                            ? "正在载入事件"
                            : eventsReq.error
                              ? "事件载入失败"
                              : "暂无事件记录"}
                      </EventEmpty>
                    )}
                  </EventsBlock>

                  {selected.phase === "offline" && (
                    <Notice $tone="gold">
                      <b>非实时</b>
                      设备已离线，画面与数值为最后一次上报。
                    </Notice>
                  )}
                  {selected.phase !== "fault" && (selected.faults?.length ?? 0) > 0 && (
                    <Notice $tone={hasBlockingFault(selected.faults) ? "danger" : "gold"}>
                      <b>{hasBlockingFault(selected.faults) ? "阻断故障" : "设备告警"}</b>
                      {formatFaults(selected.faults ?? [])}；任务是否继续以设备上报的任务状态为准。
                    </Notice>
                  )}
                  {selected.phase === "fault" && (
                    <Notice $tone="danger">
                      <b>故障</b>
                      {selected.fault}；重连后不会重复产生事件。
                    </Notice>
                  )}
                </PanelBottom>
              </SideBody>
            </Panel>
          </DetailGrid>
        </Shell>
      </Page>
    );
  }

  return (
    <Page ref={pageRef}>
      <Shell>
        <PageHead>
          <div>
            <h1>设备总览</h1>
            <p>
              现场管理服务 <b>{serviceHost}</b> · 最近同步 {syncedAt}
            </p>
          </div>
          <Actions>
            <ActionBtn type="button" onClick={handleRefresh} disabled={busy}>
              {busy ? "刷新中…" : "刷新设备"}
            </ActionBtn>
          </Actions>
        </PageHead>

        <SummaryRow>
          <CountChip $tone="ok">
            <b>{counts.running}</b> 运行中
          </CountChip>
          <CountChip $tone="cyan">
            <b>{counts.online}</b> 在线
          </CountChip>
          <CountChip $tone="dim">
            <b>{counts.offline}</b> 离线
          </CountChip>
          <CountChip $tone="danger">
            <b>{counts.fault}</b> 故障
          </CountChip>
          <SummaryHint>
            当前 {devices.length} 台 · 在线设备可点进单台详情
          </SummaryHint>
        </SummaryRow>

        <AsyncState
          loading={!USE_MOCK && feed.loading}
          error={USE_MOCK ? null : feed.error}
          onRetry={USE_MOCK ? undefined : () => void feed.reload()}
          empty={!USE_MOCK && feed.devices !== null && devices.length === 0}
          emptyText="暂无设备 · 等待设备注册"
          loadingText="正在读取设备列表"
        >
          <Grid>
            {devices.map((d) => {
            const meta = PHASE_META[d.phase];
            const enterable = d.phase !== "offline";
            const wifi = d.rssi === null ? "--" : `${d.rssi} dBm`;
            const pendingText =
              d.pendingSize === "0"
                ? "待上传 0"
                : `待上传 ${d.pendingFiles} · ${d.pendingSize}`;
            return (
              <DeviceCard
                key={d.id}
                type="button"
                $phase={d.phase}
                disabled={!enterable}
                aria-label={
                  enterable
                    ? `查看 ${d.id} 详情`
                    : `${d.id} ${meta.label}，不可进入单台详情`
                }
                onClick={
                  enterable
                    ? () => {
                        setChannel("left");
                        setSelectedId(d.id);
                      }
                    : undefined
                }
              >
                {d.phase === "fault" && <FaultStripe />}
                <Thumb>
                  {d.phase === "offline" ? (
                    <NoThumb>
                      <b>无信号</b>
                    </NoThumb>
                  ) : (
                    <>
                      <img
                        src="/modules/main.png"
                        alt={`${d.id} 低频预览`}
                        draggable={false}
                        style={{
                          filter:
                            d.phase === "fault"
                              ? "grayscale(0.7) brightness(0.55)"
                              : "none",
                        }}
                      />
                      <ThumbTag $tone={d.phase === "running" ? "ok" : "dim"}>
                        {d.phase === "running" ? "低频预览 ≤2fps" : "低频预览"}
                      </ThumbTag>
                    </>
                  )}
                </Thumb>

                <CardBody>
                  <CardHead>
                    <DevName>
                      <b>{d.id}</b>
                      <span>
                        {d.phase === "running"
                          ? d.alias
                          : d.phase === "online"
                            ? "暂无任务"
                            : "无位置"}
                      </span>
                    </DevName>
                    <CardStatus>
                      <StatusChipView phase={d.phase} />
                      <PairChip $paired={d.paired}>
                        {d.paired ? "已配对" : "未配对"}
                      </PairChip>
                    </CardStatus>
                  </CardHead>

                  <CardMeta>
                    {d.phase === "offline" ? (
                      <>
                        <span>最后心跳 {d.heartbeatAgo}</span>
                        <span>离线时刻 {d.heartbeatAt}</span>
                        <span>{pendingText}</span>
                      </>
                    ) : d.phase === "fault" ? (
                      <>
                        <span style={{ color: TONE_COLOR.danger }}>{d.fault}</span>
                        <span>相机末帧 {d.videoAt}（超阈值）</span>
                        <span>{pendingText}</span>
                      </>
                    ) : (
                      <>
                        <span>
                          心跳 {d.heartbeatAgo} · 电量 <BatteryMeter level={d.battery} />
                        </span>
                        <span>
                          Wi-Fi {wifi} ·{" "}
                          {d.score !== null
                            ? `评分 ${d.score}`
                            : d.phase === "online"
                              ? "空闲"
                              : "暂无任务"}
                        </span>
                        {(d.faults?.length ?? 0) > 0 && (
                          <span
                            style={{
                              color: hasBlockingFault(d.faults)
                                ? TONE_COLOR.danger
                                : TONE_COLOR.gold,
                            }}
                          >
                            {formatFaults(d.faults ?? [])}
                          </span>
                        )}
                        <span>{pendingText}</span>
                      </>
                    )}
                  </CardMeta>

                  <CardFoot>
                    <span>
                      {d.phase === "offline" && d.heartbeatAt === "--"
                        ? "尚未上线 · 等待首次心跳"
                        : meta.hint}
                    </span>
                    {enterable && <span className="detail-link">单台详情 ›</span>}
                  </CardFoot>
                </CardBody>
              </DeviceCard>
            );
          })}
          </Grid>
        </AsyncState>
      </Shell>
    </Page>
  );
}