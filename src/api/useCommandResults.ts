import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API, WS_TOPICS } from "../contracts/api";
import type { Command } from "../contracts/types";
import { API_BASE, request } from "./client";

/** `command.result` 推送载荷（见 server/docs/API.md §6） */
export interface CommandResultEvent {
  command_id: string;
  device_id: string;
  session_id: string | null;
  action: Command["action"];
  result: Command["result"];
}

/** 页面下发后需要追踪的指令，用于推送丢失或刷新后回查 */
export interface TrackedCommand {
  command_id: string;
  device_id: string;
}

export interface CommandResultsFeed {
  /** command_id → 最近一次已知结果（含服务端超时改判） */
  results: Record<string, CommandResultEvent>;
}

const RECONNECT_MAX_MS = 30_000;

function wsUrl(): string {
  const base = API_BASE.length > 0 ? API_BASE : window.location.origin;
  const url = new URL(base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = `?topics=${WS_TOPICS.commandResult}`;
  return url.toString();
}

function toEvent(command: Command): CommandResultEvent {
  return {
    command_id: command.command_id,
    device_id: command.device_id,
    session_id: command.session_id,
    action: command.action,
    result: command.result,
  };
}

function parseMessage(raw: string): CommandResultEvent | null {
  let payload: unknown;
  try {
    payload = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object") return null;
  const { topic, data } = payload as { topic?: unknown; data?: unknown };
  if (topic !== WS_TOPICS.commandResult) return null;
  if (data === null || typeof data !== "object") return null;
  const event = data as Partial<CommandResultEvent>;
  const result = event.result;
  if (typeof event.command_id !== "string" || typeof event.device_id !== "string") return null;
  if (result === null || typeof result !== "object" || typeof result.state !== "string") return null;
  return event as CommandResultEvent;
}

function sameResult(a: Command["result"], b: Command["result"]): boolean {
  return (
    a.state === b.state &&
    a.code === b.code &&
    a.message === b.message &&
    a.finished_at === b.finished_at
  );
}

/**
 * 订阅 `command.result`：设备回执与服务端超时改判都会走同一个主题。
 * 断线按 1s→2s→4s… 上限 30s 退避重连，重连成功回查所有追踪中的指令，
 * 补上订阅断开期间漏掉的终态；刷新后由页面恢复的指令编号同样从这里补齐。
 */
export function useCommandResults(
  enabled: boolean,
  tracked: TrackedCommand[],
): CommandResultsFeed {
  const [results, setResults] = useState<Record<string, CommandResultEvent>>({});
  const trackedRef = useRef(tracked);
  useEffect(() => {
    trackedRef.current = tracked;
  }, [tracked]);
  const trackedKey = useMemo(
    () => tracked.map((item) => `${item.command_id}@${item.device_id}`).sort().join(","),
    [tracked],
  );

  const merge = useCallback((events: CommandResultEvent[]) => {
    if (events.length === 0) return;
    setResults((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const event of events) {
        const current = next[event.command_id];
        if (current && sameResult(current.result, event.result)) continue;
        next[event.command_id] = event;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, []);

  const reconcile = useCallback(
    async (list: TrackedCommand[]) => {
      if (list.length === 0) return;
      const settled = await Promise.allSettled(
        list.map((item) => request<Command>(API.command(item.command_id))),
      );
      const events: CommandResultEvent[] = [];
      settled.forEach((item) => {
        if (item.status === "fulfilled") events.push(toEvent(item.value));
      });
      merge(events);
    },
    [merge],
  );

  useEffect(() => {
    if (!enabled) return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempts = 0;

    const connect = () => {
      if (disposed) return;
      try {
        socket = new WebSocket(wsUrl());
      } catch {
        reconnectTimer = window.setTimeout(connect, 1000);
        attempts += 1;
        return;
      }
      socket.onopen = () => {
        attempts = 0;
        void reconcile(trackedRef.current);
      };
      socket.onmessage = (message) => {
        const event = parseMessage(String(message.data));
        if (event) merge([event]);
      };
      socket.onclose = () => {
        if (disposed) return;
        const delay = Math.min(1000 * 2 ** attempts, RECONNECT_MAX_MS);
        attempts += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      socket.onerror = () => socket?.close();
    };

    connect();

    return () => {
      disposed = true;
      socket?.close();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    };
  }, [enabled, merge, reconcile]);

  // 新下发或刷新恢复的指令先回查一次，避免 accepted 之后才连上、漏掉开连前的终态
  useEffect(() => {
    if (!enabled) return;
    void reconcile(trackedRef.current);
  }, [enabled, trackedKey, reconcile]);

  return { results };
}
