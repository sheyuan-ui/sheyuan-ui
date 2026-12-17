/** 地址模板里的 {host} 运行时替换成当前页面主机名，端口固定，这样换 IP / 换网段不必重新打包。 */
export function resolveEnvUrl(template: string): string {
  if (!template.includes("{host}")) return template;
  const host = typeof window === "undefined" ? "127.0.0.1" : window.location.hostname;
  return template.replace(/\{host\}/g, host);
}
