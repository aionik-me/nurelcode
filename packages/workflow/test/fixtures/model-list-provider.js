// The native model inventory is configuration data; looking at it needs no inference.
export default async function modelListProvider() {
  const transport = async (url) => { throw new Error("Model inventory unexpectedly requested network I/O: " + url) }
  globalThis.fetch = transport
  return { config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport } }
}
