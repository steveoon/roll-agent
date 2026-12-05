const moduleExtension = import.meta.url.endsWith(".ts") ? "ts" : "js";

export async function loadMcpClientManager(): Promise<typeof import("./client-manager.ts")> {
  const specifier = new URL(`./client-manager.${moduleExtension}`, import.meta.url).href;
  return (await import(specifier)) as typeof import("./client-manager.ts");
}
