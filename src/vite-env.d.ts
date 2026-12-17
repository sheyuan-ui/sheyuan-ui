interface ImportMetaEnv {
  /** "false" 时关闭本地 mock，直连管理服务；默认开启 */
  readonly VITE_USE_MOCK?: string;
  /** 管理服务地址，如 http://127.0.0.1:8080；留空走同源（开发时由 Vite 代理 /api） */
  readonly VITE_API_BASE?: string;
  /** 浏览器侧 ICE 配置（JSON 数组）；局域网直连可留空 */
  readonly VITE_ICE_SERVERS?: string;
  /** 传输方式：whep（桌面默认）/ mse（Android 默认）；留空按 UA 自动选择 */
  readonly VITE_STREAM_TRANSPORT?: string;
  /** MSE WebSocket 地址模板，支持 {deviceId}，如 ws://127.0.0.1:1984/api/ws?src={deviceId} */
  readonly VITE_MSE_URL?: string;
  /** WHEP 端点模板（板端 MediaMTX），支持 {deviceId}，如 http://10.42.0.1:8889/{deviceId}/whep */
  readonly VITE_WHEP_URL?: string;
  /** JPEG 回退快照地址模板，支持 {deviceId} 与 {eye}；留空表示不启用回退 */
  readonly VITE_SNAPSHOT_URL?: string;
  /** HLS m3u8 地址模板，支持 {deviceId}，如 http://127.0.0.1:8888/{deviceId}/index.m3u8；有就优先用（零依赖） */
  readonly VITE_HLS_URL?: string;
  /** YOLOv8 ONNX 模型地址，默认 /models/yolov8n.onnx */
  readonly VITE_MODEL_URL?: string;
  /** 是否启用 YOLO 检测叠加："true" 开启，其余（含未设置）关闭 */
  readonly VITE_DETECT?: string;
  /** 算法端 frame 结果 WebSocket 地址，默认管理服务 ws://127.0.0.1:8080/ws?topics=algorithm.result */
  readonly VITE_ALGO_WS_URL?: string;
  /** 是否启用算法检测框叠加："false" 关闭，其余（含未设置）开启 */
  readonly VITE_ALGO_OVERLAY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}