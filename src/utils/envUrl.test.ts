import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEnvUrl } from "./envUrl";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveEnvUrl", () => {
  it("把 {host} 换成当前页面主机名", () => {
    vi.stubGlobal("window", { location: { hostname: "10.160.56.89" } });
    expect(resolveEnvUrl("http://{host}:8080")).toBe("http://10.160.56.89:8080");
  });

  it("换 IP 后跟随新主机名", () => {
    vi.stubGlobal("window", { location: { hostname: "192.168.43.86" } });
    expect(resolveEnvUrl("ws://{host}:1984/api/ws?src={deviceId}")).toBe(
      "ws://192.168.43.86:1984/api/ws?src={deviceId}",
    );
  });

  it("不含占位符时原样返回", () => {
    vi.stubGlobal("window", { location: { hostname: "10.160.56.89" } });
    expect(resolveEnvUrl("/api")).toBe("/api");
    expect(resolveEnvUrl("")).toBe("");
  });
});
