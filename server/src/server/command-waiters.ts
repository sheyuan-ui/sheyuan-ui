/**
 * 设备取指令长轮询的进程内唤醒器。
 * 单实例部署够用；多实例时指令可能落库在其他进程，需要换成轮询或消息总线。
 */

type Waiter = () => void;

const waiters = new Map<string, Set<Waiter>>();

export interface CommandWait {
  /** 被唤醒、超时或主动释放时结束，不会 reject */
  promise: Promise<void>;
  /** 立即结束等待，可重复调用 */
  release: () => void;
}

export function waitForCommand(deviceId: string, timeoutMs: number): CommandWait {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let set: Set<Waiter> | undefined;

    function detach(): void {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (set === undefined) return;
      set.delete(onWake);
      if (set.size === 0) waiters.delete(deviceId);
      set = undefined;
    }

    function onWake(): void {
      detach();
      resolve();
    }

    release = onWake;
    set = waiters.get(deviceId);
    if (set === undefined) {
      set = new Set<Waiter>();
      waiters.set(deviceId, set);
    }
    set.add(onWake);
    timer = setTimeout(onWake, timeoutMs);
  });
  return { promise, release };
}

/** 指令落库后调用，唤醒正在等待该设备的取指令请求 */
export function notifyCommandWaiters(deviceId: string): void {
  const set = waiters.get(deviceId);
  if (set === undefined) return;
  for (const waiter of [...set]) waiter();
}
