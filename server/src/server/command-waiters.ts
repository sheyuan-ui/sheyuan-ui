/**
 * 设备指令推送的进程内唤醒器。
 * 单实例部署够用；多实例时指令可能落库在其他进程，需要换成轮询或消息总线。
 */

type Listener = () => void;

const listeners = new Map<string, Set<Listener>>();

/** 长连接监听指令落库；返回取消订阅函数 */
export function onCommandAvailable(deviceId: string, listener: Listener): () => void {
  let group = listeners.get(deviceId);
  if (group === undefined) {
    group = new Set<Listener>();
    listeners.set(deviceId, group);
  }
  group.add(listener);
  return () => {
    const current = listeners.get(deviceId);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(deviceId);
  };
}

/** 指令落库后调用，唤醒该设备的长连接推送待执行指令 */
export function notifyCommandWaiters(deviceId: string): void {
  const group = listeners.get(deviceId);
  if (group === undefined) return;
  for (const listener of [...group]) {
    try {
      listener();
    } catch {
      // 单个连接推送失败不能影响其他订阅者
    }
  }
}
