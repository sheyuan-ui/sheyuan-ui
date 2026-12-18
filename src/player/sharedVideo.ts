/**
 * 主画面视频元素共享。
 *
 * 主视图只解码一条 SBS 流；右侧「手部图」需要同一帧的左目画面，
 * 直接复用这个 <video> 元素，避免为同一路流再建立第二个 WebRTC 会话。
 */
export const sharedVideo: { element: HTMLVideoElement | null } = { element: null };
